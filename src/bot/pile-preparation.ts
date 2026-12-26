import { dayKey, previousDayKey } from '../model';
import { revisionOfParts } from '../engine/revision';
import { exclusionReason } from '../engine/context';
import { allowedSource, LookupAccess } from './access';
import type { BotHost, PilePort } from './host';
import { withStore } from './threads';
import type { Permit } from './scheduler';
import type { Authorization } from './store';
import { cardDraftStatus } from './pile';

type Job = Parameters<PilePort['prepare']>[0];
const scope = (auth: Authorization) => ({ folders: auth.folders, channel: 'main' as const, memory: false, log: false });

export function candidates(host: BotHost, port: PilePort, auth: Authorization) {
  const { notes, exclusions } = host.index();
  const { cardFolder, inboxFolder, taskOverviewPath } = port.settings();
  const yesterday = previousDayKey(host.today());
  const marked = notes.filter(n => n.fields?.tangrow_kind === 'card' && n.fields.tangrow_origin === 'ai'
    && !exclusionReason(n.path, n.fields, exclusions));
  const jobs: Job[] = [];
  const filing: string[] = [];
  const full = cardDraftStatus(marked.length, false) === 'rewrite-first';
  for (const { path, modified, fields } of notes) {
    if (host.automatic!.now().getTime() - modified < 60_000 || dayKey(modified) !== yesterday || !allowedSource(path, fields, exclusions, scope(auth))
      || fields?.tangrow_capture_processing != null || fields?.tangrow_processed_at) continue;
    const kind = fields?.tangrow_kind;
    if (!full && !exclusionReason(cardFolder, null, exclusions) && (kind === 'capture' || kind === 'literature')) {
      jobs.push({ task: 'distill-cards', source: path, cardFolder });
    }
    if (kind === 'capture' || ((!kind || kind === 'note') && path.startsWith(inboxFolder + '/'))) filing.push(path);
  }
  if (filing.length) jobs.push({ task: 'para-file', candidates: filing, destinations: port.destinations(),
    inboxFolder, taskOverviewPath, avoidNames: port.avoidNames });
  // Reserve capacity for the final filing batch even with a full day of captures.
  if (jobs.length > 12 && filing.length) jobs.splice(11, jobs.length - 12);
  return { jobs, rewrite: full ? {
    count: marked.length,
    paths: marked.filter(n => allowedSource(n.path, n.fields, exclusions, scope(auth))).slice(0, 3).map(n => n.path)
  } : undefined };
}

export async function prepare(host: BotHost, port: PilePort, auth: Authorization, job: Job,
  permit: Permit, valid: () => boolean, reserve: () => Promise<void>) {
  const connection = host.connections().find(c => c.id === auth.connection && c.recipient === auth.recipient && c.model === auth.model);
  if (!connection || !auth.briefConsent) throw new Error('Connection changed.');
  const access = new LookupAccess(host, () => valid() ? scope(auth) : null, permit.signal);
  const epoch = auth.briefConsent;
  const versions: string[] = [];
  const prepared = await port.prepare(job, {
    current: () => valid() ? { epoch, connection: JSON.stringify([connection.id, connection.recipient, connection.model]),
      tasks: ['distill-cards', 'para-file'], tasksAndProjects: true, enabled: true, folders: auth.folders,
      exclusions: access.index.exclusions } : null,
    async open(path) {
      const source = await access.open(path);
      if (!source) return null;
      access.track(source);
      const note = await host.read(path);
      if (!note || note.body !== source.original) throw new Error('Source changed.');
      // A timestamp change or filing metadata edit must not resurrect a rejected
      // card. Keep only a digest per task/path/body, cleared with Bot on removal.
      if (job.task === 'distill-cards' ? path === job.source : job.candidates.includes(path)) {
        const version = revisionOfParts(null, '', JSON.stringify([job.task, path, note.body]));
        let seen!: IDBRequest;
        await withStore(host, 'readonly', store => { seen = store.getKey(['organizing-version', version]); });
        if (seen.result !== undefined) return null;
        versions.push(version);
      }
      return { path, filteredBody: source.body, fields: note.fields, revision: revisionOfParts(note.fields, note.body, note.body) };
    },
    verify: () => access.verify(), verifyNow: () => access.verifyNow(),
    async request(_, prompt, signal, check) {
      if (!host.request) throw new Error('Connection unavailable.');
      const reply = await host.request(connection, { ...prompt, signal }, async () => {
        check();
        await reserve();
        await access.verify();
        check();
        await permit.dispatch();
        check();
      }, true);
      return reply.json;
    },
    id: () => crypto.randomUUID(), locale: port.language(), exists: port.exists, resolveLink: port.resolveLink
  }, permit.signal);
  return { prepared, versions };
}
