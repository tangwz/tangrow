import { consume, type Queue } from './pile-queue';
import { revisionOfParts } from '../engine/revision';
import { exclusionReason } from '../engine/context';
import { allowedSource, LookupAccess } from './access';
import type { BotHost, PilePort } from './host';
import { withStore } from './storage/database';
import type { Permit } from './scheduler';
import { requestWithUsage } from './budget';
import type { Authorization } from './store';
import { cardDraftStatus } from './pile';

type Job = Parameters<PilePort['prepare']>[0];
const scope = (auth: Authorization) => ({ folders: auth.folders, channel: 'main' as const, memory: false, log: false });

export function candidates(host: BotHost, port: PilePort, auth: Authorization, queue: Queue) {
  const { notes, exclusions } = host.index();
  const { cardFolder, inboxFolder, taskOverviewPath } = port.settings();
  const marked = notes.filter(n => n.fields?.tangrow_kind === 'card' && n.fields.tangrow_origin === 'ai'
    && !exclusionReason(n.path, n.fields, exclusions));
  const jobs: Job[] = [];
  const filing: string[] = [];
  const full = cardDraftStatus(marked.length, false) === 'rewrite-first';
  for (const { path, modified, card, filing: needsFiling } of queue.items) {
    if (host.automatic!.now().getTime() - modified < 60_000) continue;
    if (!full && card && !exclusionReason(cardFolder, null, exclusions)) jobs.push({ task: 'distill-cards', source: path, cardFolder });
    if (needsFiling) filing.push(path);
  }
  if (filing.length) jobs.push({ task: 'para-file', candidates: filing, destinations: port.destinations(),
    inboxFolder, taskOverviewPath, avoidNames: port.avoidNames });
  return { jobs, rewrite: full ? {
    count: marked.length,
    paths: marked.filter(n => allowedSource(n.path, n.fields, exclusions, scope(auth))).slice(0, 3).map(n => n.path)
  } : undefined };
}

export async function prepare(host: BotHost, port: PilePort, auth: Authorization, job: Job,
  permit: Permit, reserved: ReadonlySet<string>, valid: () => boolean, queue: Queue, reserve: (versions: string[], paths: string[], dispatch: () => Promise<void>) => Promise<void>) {
  const connection = host.connections().find(c => c.id === auth.connection && c.recipient === auth.recipient && c.model === auth.model);
  if (!connection || !auth.briefConsent) throw new Error('Connection changed.');
  const access = new LookupAccess(host, () => valid() ? scope(auth) : null, permit.signal);
  const epoch = auth.briefConsent;
  const modified = new Map(access.index.notes.map(note => [note.path, note.modified]));
  const versions: string[] = [];
  const sources: string[] = [];
  const prepared = await port.prepare(job, {
    current: () => valid() ? { epoch, connection: JSON.stringify([connection.id, connection.recipient, connection.model]),
      tasks: ['distill-cards', 'para-file'], tasksAndProjects: true, enabled: true, folders: auth.folders,
      exclusions: access.index.exclusions } : null,
    async open(path) {
      const candidate = job.task === 'distill-cards' ? path === job.source : job.candidates.includes(path);
      if (candidate && !queue.items.some(item => item.path === path && item.modified === modified.get(path))) return null;
      const source = await access.open(path);
      if (!source) return null;
      access.track(source);
      const note = await host.read(path);
      if (!note || note.body !== source.original) throw new Error('Source changed.');
      // A timestamp change or filing metadata edit must not resurrect a rejected
      // card. Keep only a digest per task/path/body, cleared with Bot on removal.
      if (candidate) {
        const version = revisionOfParts(null, '', JSON.stringify([job.task, path, note.body]));
        let seen!: IDBRequest;
        await withStore(host, 'readonly', store => { seen = store.getKey(['organizing-version', version]); });
        if (seen.result !== undefined) { consume(queue, job.task, [path]); return null; }
        sources.push(path);
        versions.push(version);
      }
      return { path, filteredBody: source.body, fields: note.fields, revision: revisionOfParts(note.fields, note.body, note.body) };
    },
    verify: () => access.verify(), verifyNow: () => access.verifyNow(),
    async request(_, prompt, signal, check) {
      const request = requestWithUsage(host);
      if (!request) throw new Error('Connection unavailable.');
      const reply = await request(connection, { ...prompt, signal }, async () => {
        check();
        await reserve(versions, sources, async () => {
          await access.verify();
          check();
          await permit.dispatch();
          check();
          if (host.automatic?.quiet()) throw new Error('Delivery deferred.');
        });
      }, true);
      return reply.json;
    },
    id: () => crypto.randomUUID(), locale: port.language(), resolveLink: port.resolveLink,
    exists: path => reserved.has(path.toLowerCase()) || port.exists(path)
  }, permit.signal);
  return prepared;
}
