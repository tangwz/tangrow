// Watches the external proposal inbox through host-supplied vault operations. The runtime owns all decisions.
import { externalSubmissionId, type ExternalProposalIntake } from './external-proposal';
import { revisionOfParts } from './revision';
import type { EngineRuntime } from './runtime';
import type { ExternalSubmission } from './runs';

export type { ExternalSubmission } from './runs';

export const MAX_EXTERNAL_PROPOSAL_SIZE = 256 * 1024;

export interface ExternalOutcome {
  version: 1;
  source: 'external';
  submissionId: string | null;
  proposalId: string;
  status: NonNullable<ExternalSubmission['decision']>;
  batches: ExternalSubmission['batches'];
  dropped: ExternalSubmission['dropped'];
}

export interface ExternalInboxDeps {
  runtime: EngineRuntime;
  /** Current proposals directory. Null when unavailable or after unloading. */
  folder(): string | null;
  /** Local settings fingerprint. Must use the same calculation as the runtime. */
  scope?(): string;
  list(directory: string): Promise<readonly string[]>;
  read(path: string): Promise<string | null>;
  validate(raw: unknown): Promise<ExternalProposalIntake>;
  /** Idempotently archive only the matching bytes. A receipt can also account for a missing or replaced source. */
  archive(submission: ExternalSubmission, outcome: ExternalOutcome): Promise<boolean>;
  onError?(error: unknown): void;
}

export function externalDigest(content: string): string {
  return revisionOfParts(null, '', content);
}

export function isExternalProposalPath(directory: string, path: string): boolean {
  const prefix = `${directory}/`;
  return path.startsWith(prefix) && /^[^./\\\u0000-\u001f][^/\\\u0000-\u001f]*\.json$/iu.test(path.slice(prefix.length));
}

export class ExternalInbox {
  private queued = false;
  private disposed = false;
  private running?: Promise<void>;

  constructor(private readonly deps: ExternalInboxDeps) {}

  /** Coalesces concurrent notifications into one scanner. A change during a scan requests another pass. */
  scan(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.queued = true;
    return this.running ??= this.drain().finally(() => {
      this.running = undefined;
      if (this.queued && !this.disposed) return this.scan();
    });
  }

  dispose(): void { this.disposed = true; this.queued = false; }

  private async drain(): Promise<void> {
    while (this.queued && !this.disposed) {
      this.queued = false;
      try { await this.scanCurrent(); }
      catch (error) { this.deps.onError?.(error); }
    }
  }

  private async scanCurrent(): Promise<void> {
    const { runtime, scope } = this.deps;
    const directory = this.deps.folder();
    const fingerprint = scope?.();
    if (!directory) return;
    const current = () => !this.disposed && this.deps.folder() === directory && scope?.() === fingerprint;
    await runtime.expireExternal();
    if (!current()) return;
    for (const path of await this.deps.list(directory)) {
      if (!current()) return;
      if (!isExternalProposalPath(directory, path)) continue;
      try {
        const content = await this.deps.read(path);
        if (!current()) return;
        if (content === null || content.length > MAX_EXTERNAL_PROPOSAL_SIZE
          || new TextEncoder().encode(content).byteLength > MAX_EXTERNAL_PROPOSAL_SIZE) continue;
        let raw: unknown;
        // The assistant may still be writing. Keep incomplete JSON in the inbox until it is readable.
        try { raw = JSON.parse(content.replace(/^\uFEFF/u, '')); } catch { continue; }
        const digest = externalDigest(content);
        const submissionId = externalSubmissionId(raw);
        const key = externalDigest(submissionId === null ? `file\0${path}\0${digest}` : `id\0${submissionId}`);
        if (runtime.knowsExternal(key)) continue;
        const validated = await this.deps.validate(raw);
        if (!current()) return;
        await runtime.importExternal({ key, digest, path, submissionId, scope: fingerprint }, validated.proposal, validated.sources, validated.hints);
      } catch (error) { this.deps.onError?.(error); }
    }
    for (const submission of runtime.externalForArchive()) {
      if (!current()) return;
      if (!submission.decision || !isExternalProposalPath(directory, submission.path)) continue;
      const outcome: ExternalOutcome = { version: 1, source: 'external', submissionId: submission.submissionId,
        proposalId: submission.proposalId, status: submission.decision, batches: submission.batches, dropped: submission.dropped };
      try {
        if (await this.deps.archive(submission, outcome)) await runtime.externalArchived(submission.key);
      } catch (error) { this.deps.onError?.(error); }
    }
  }
}
