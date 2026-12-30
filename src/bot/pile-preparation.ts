import { consume, type Queue } from './pile-queue';
import { revisionOfParts } from '../engine/revision';
import { exclusionReason } from '../engine/context';
import { allowedSource, LookupAccess } from './access';
import type { BotHost, PilePort } from './host';
import { readBatches, releaseBatches, usedVersion } from './storage/piles';
import type { Schedule } from './scheduler';
import { requestWithUsage, type budget } from './budget';
import { retryDue } from './brief-access';
import { plan, type PlanInput } from './work-plan';
import type { Batch } from './piles';
import { matchesRoute } from './connections';
import { readGrant } from './gate';
import type { Authorization } from './store';
import { cardDraftStatus, type Prepared } from './pile';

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

export function permitted(host: BotHost, item: Prepared, port: PilePort) {
  return item.readPaths.every(path => {
    const note = host.note(path);
    return note && !exclusionReason(path, note.fields, note.exclusions);
  }) && item.proposal.changes.every(c => !exclusionReason(c.target, null, port.exclusions()));
}

export function reservedTargets(batches: Batch[]) {
  const reserved = new Set<string>();
  function reserveTargets(item: Prepared) {
    for (const change of item.proposal.changes) {
      if (change.kind === 'create-note') reserved.add(change.target.toLowerCase());
    }
  }
  for (const batch of batches) batch.prepared.forEach(reserveTargets);
  return { reserved, reserveTargets };
}

// Offer one source at a time to keep the queue's oldest-first order. The
// rewrite reminder uses the same time window but needs no request slot.
export function pilePlan(clock: NonNullable<BotHost['automatic']>, settings: Schedule, batch: Batch, queue: Queue,
  name = batch.id, usage?: Awaited<ReturnType<typeof budget>>, brief = false) {
  const { day } = batch;
  const now = clock.now().getTime();
  const retry = retryDue(clock, usage?.pending);
  const pile = { id: name, kind: 'pile' as const, sourceDay: queue.through };
  const desktop = clock.desktop(), quiet = !!usage && clock.quiet();
  const empty = { used: 0, knowledge: 0 };
  const pick = (withBrief: boolean, quota: PlanInput['usage'] = usage ?? empty) => plan({
    now, settings, desktop, quiet, usage: quota, running: new Set(),
    records: new Map([
      [name, { kind: 'pile', day, state: batch.attempted.includes(name) ? 'sent' : 'todo' }],
      ['brief', { kind: 'brief', day, state: usage?.brief && !retry ? 'done' : 'todo', due: retry }]
    ]),
    candidates: withBrief ? [pile, { id: 'brief', kind: 'brief', day }] : [pile]
  });
  // The existing brief scheduler honors the exact retry time even after a clock rollback.
  const selected = pick(brief && (!retry || retry <= now));
  const due = selected.model === 'brief' ? retry ?? new Date(day + 'T' + settings.time).getTime() : undefined;
  const allowed = (due === undefined ? selected : pick(false)).model === name;
  // Filing gets the last slot if a card would leave it no turn.
  const last = allowed && usage && !pick(false, { used: usage.used + 1, knowledge: usage.knowledge + 1 }).model;
  const deferred = !allowed && !pick(false, empty).model;
  return { due: allowed ? due : undefined, skip: selected.unknown.includes(name), allowed, deferred, last };
}

// The producer lock still owns this attempt. Reload decisions under the review lock
// and subtract only our slot from the original day's live counters.
export async function takeBack(host: BotHost, vault: string, auth: Authorization, batch: Batch,
  name: string, versions: string[], queue: Queue) {
  const allowed = () => {
    const live = readGrant(host);
    return host.vaultId() === vault && !!live && live.briefConsent === auth.briefConsent && live.pileConsent === auth.pileConsent;
  };
  if (!allowed()) return;
  const latest = await readBatches(host);
  const staged = latest.find(b => b.id === batch.id && b.scope === batch.scope && b.day === batch.day);
  if (staged?.attempted.at(-1) !== name) return;
  staged.attempted.pop();
  return releaseBatches(host, batch.day, latest, allowed, versions, queue);
}

export async function prepare(host: BotHost, port: PilePort, auth: Authorization, job: Job,
  signal: AbortSignal, reserved: ReadonlySet<string>, valid: () => boolean, queue: Queue, reserve: (versions: string[], paths: string[], dispatch: () => Promise<void>) => Promise<void>) {
  const connection = host.connections().find(c => matchesRoute(c, auth));
  if (!connection || !auth.briefConsent) throw new Error('Connection changed.');
  const access = new LookupAccess(host, () => valid() ? scope(auth) : null, signal);
  let attempted = false, sent = false;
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
        if (await usedVersion(host, version)) { consume(queue, job.task, [path]); return null; }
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
        if (attempted) throw new Error('Delivery deferred.');
        attempted = true;
        await reserve(versions, sources, async () => {
          await access.verify();
          check();
          if (!valid() || host.automatic?.quiet()) throw new Error('Delivery deferred.');
        });
        sent = true;
      }, true);
      return reply.json;
    },
    id: () => crypto.randomUUID(), locale: port.language(), resolveLink: port.resolveLink,
    exists: path => reserved.has(path.toLowerCase()) || port.exists(path)
  }, signal);
  if (sent && valid()) return prepared;
}
