import { revisionOfParts } from '../engine/revision';
import { statement, fromEntry } from '../engine/memory-fact';
import { events, type JournalEvent } from '../engine/journal';
import { memoryContent, sections, template, type MemoryEdit } from '../engine/memory-patch';
import { accessibleProject } from './access';
import type { Brief } from './brief';
import type { BotHost } from './host';
import type { JournalCapture } from './journal-log';
import { schedule } from './scheduler';
import { suspiciousTask } from './task-safety';
import { logFactLines, ordinaryNotes } from './setup';
import { withStore } from './threads';

type Answer = { path: string; line: number; original: string };
type Candidate = NonNullable<ReturnType<typeof statement>>;
type Source = { day: string; time: string; id: string; event: 'statement' | 'decision' };
interface Pending { consent: string; quote: string; source: Source }
interface Ledger {
  pending: Pending[];
  days: Record<string, string[]>;
  proof?: { path: string; version: string; revision: string; undo?: string[]; positions: { id: string; line: number }[] };
}
export interface Owned { section: string; line: number; raw: string; day: string; id: string }

// Repetition can offer a preview. It never authorizes changing a rule.
export function suggestRule(text: string) {
  return /^(?:简报(?:请)?(?:不要|别|只)(?:列|显示)(?:已完成|过期|逾期|今天|明天)的?任务|(?:Only show|Hide) (?:completed|overdue) tasks in the brief)[。.]?$/u.test(text.trim());
}

function projectFor(host: BotHost, row: Answer) {
  const index = host.index();
  if (!index.ready || !ordinaryNotes(index).has(row.path)) return;
  const matches = index.projects.filter(p => p.tasks.some(r => r.path === row.path && r.line === row.line
    && !r.done && index.original(r) === row.original));
  const project = matches[0];
  if (matches.length !== 1 || !project || !accessibleProject(index, project.path)
    || index.projects.filter(p => p.name === project.name).length !== 1
    || suspiciousTask(project.name) || !/^[\p{L}0-9 _-]{1,48}$/u.test(project.name) || /健康|医疗|家庭|财务|证件|health|medical|family|finance|passport/iu.test(project.name)) return;
  return project.name;
}

function plan(content: string, owned: Owned[], candidate: Candidate, source: Source, project?: string) {
  const groups = sections(content);
  const about = groups.filter(g => ['关于你', 'About you'].includes(g.title));
  if (about.length !== 1) return;
  const en = about[0]!.title === 'About you';
  const section = project ? (en ? 'Project · ' : '项目 · ') + project : about[0]!.title;
  const group = groups.find(g => g.title === section);
  const heading = !group && !!project;
  const raw = '- ' + candidate.quote + (en ? ' (You said · ' + source.day + ')' : '（你说的 · ' + source.day + '）');
  const rows = group?.rows.slice(group.start, group.end) ?? [];
  if (rows.some(line => line.includes(candidate.quote) || fromEntry(line.trimEnd())?.value === candidate.value)) return;
  // Never relocate a receipt by text. Only our own verified insertions
  // can move an existing position in the local ledger.
  const eligible = owned.filter(o => group && fromEntry(o.raw) && o.section === section && o.day <= source.day
    && o.line >= group.start && o.line < group.end && group.rows[o.line]?.trimEnd() === o.raw
    && rows.filter(r => r.trimEnd() === o.raw).length === 1);
  const topic = (row: string) => fromEntry(row)?.topic;
  const related = rows.filter(r => r.startsWith('- ') && topic(r) === candidate.topic);
  let victim = eligible.find(o => topic(o.raw) === candidate.topic);
  if (related.length && (!victim || related.length !== 1)) return;
  const size = rows.reduce((n, r) => n + [...r.trim()].length, [...raw].length);
  let action: NonNullable<MemoryEdit['fact']>['action'] = victim ? 'corrected' : 'learned';
  if (!victim && size > 1000) {
    victim = eligible.sort((a, b) => a.day.localeCompare(b.day) || a.line - b.line)[0];
    if (!victim) return;
    action = 'retired';
  }
  const line = victim?.line ?? group?.end ?? about[0]!.rows.length + 1;
  const old = victim && group?.rows[line];
  const prefix = !victim && !heading && line === group?.rows.length && !content.endsWith('\n');
  const edit: MemoryEdit = { section, original: victim?.raw ?? null, replacement: raw, line, prefix,
    ending: old ? old.endsWith('\r\n') ? '\r\n' : old.endsWith('\n') ? '\n' : ''
      : prefix ? '' : content.includes('\r\n') ? '\r\n' : '\n',
    fact: { day: source.day, action, id: source.id, heading } };
  if (memoryContent(content, edit) !== null) return edit;
}

const key = ['memory', 'facts-v1'];
const queues = new WeakMap<IDBFactory, Promise<unknown>>();
function serialize<T>(host: BotHost, run: () => Promise<T>) {
  const name = 'tangrow:facts:' + host.vaultId();
  if (globalThis.navigator?.locks) return navigator.locks.request(name, run);
  const db = host.databases()!;
  const next = (queues.get(db) ?? Promise.resolve()).then(run, run);
  queues.set(db, next.catch(() => {}));
  return next;
}

export function facts(host: BotHost, consent: () => string | undefined, read: () => string | undefined,
  journal: () => JournalCapture) {
  let permit: { edit: MemoryEdit; valid: () => boolean } | undefined;
  const port = host.memory;
  async function ledger() {
    let req!: IDBRequest<Ledger | undefined>;
    await withStore(host, 'readonly', store => { req = store.get(key); });
    return req.result ?? { pending: [], days: {} };
  }
  async function save(data: Ledger) {
    await withStore(host, 'readwrite', store => { store.put(data, key); }, 'strict');
  }
  async function commit(data: Ledger, candidate: Candidate, source: Source, valid: () => boolean, project?: string) {
    const token = read();
    const log = journal();
    if (!port?.owned || !token || !log || !valid()) return;
    const path = port.path();
    const today = host.today();
    const version = port.fileVersion?.(path);
    const current = await port.read(path, token);
    if (!valid() || path !== port.path()) return;
    const proof = data.proof;
    const continuous = current && version && proof?.path === path && proof.version === version
      && proof.revision === revisionOfParts(null, current, current);
    const positions = continuous ? proof.positions : [];
    const owned = port.owned(token).flatMap(o => {
      const position = positions.find(p => p.id === o.id);
      return position ? [{ ...o, line: position.line }] : [];
    });
    const content = current ?? template(path);
    const edit = plan(content, owned, candidate, source, project);
    if (!edit) return;
    const row: JournalEvent = { ...source, grant: log.token, path: port.path(source.day) };
    const expected = '- ' + row.time + ' ' + events[row.event][row.path.includes('/Bot log/') ? 0 : 1] + ' · ' + row.id;
    const note = await port.source?.(row);
    if (!note || !logFactLines(note).some(l => l.text === expected) || !valid()) return;
    // A durable reservation precedes the write. An ambiguous crash consumes
    // capacity instead of retrying a possibly applied or since undone change.
    const days = [...new Set([today, source.day])];
    if (days.some(d => (data.days[d]?.length ?? 0) >= 5 || data.days[d]?.includes(source.id))) return;
    for (const day of days) (data.days[day] ??= []).push(source.id);
    await save(data);
    if (!valid()) return;
    const stamp = port.sourceStamp?.(row.path);
    if (!stamp || await port.source?.(row) !== note) return;
    const active = () => version === port.fileVersion?.(path) && stamp === port.sourceStamp?.(row.path) && valid() && path === port.path() && today === host.today() && read() === token
      && log.token === journal()?.token && row.path === port.path(source.day);
    if (!active()) return;
    permit = { edit, valid: active };
    try {
      const id = await port.submit(path, token, edit, current);
      await port.settle?.();
      if (!valid() || read() !== token) return;
      const after = port.fileVersion?.(path);
      const next = memoryContent(content, edit);
      if (after && next) {
        const remaining = positions.filter(p => edit.original === null || p.line !== edit.line);
        if (edit.original === null) {
          for (const p of remaining) if (p.line >= edit.line) p.line++;
        }
        data.proof = { path, version: after, revision: revisionOfParts(null, next, next),
          undo: [source.id, ...(continuous ? proof.undo ?? [] : [])].slice(0, 200),
          positions: [{ id: source.id, line: edit.line }, ...remaining].slice(0, 200) };
        await save(data);
      }
      if (valid() && read() === token) return { id, text: candidate.quote, previous: edit.original };
    } finally { permit = undefined; }
  }
  function capture() {
    const proof = consent();
    const day = host.today();
    const epoch = schedule(host).epoch;
    if (!proof || !port || !schedule(host).active) return;
    const valid = () => proof === consent() && day === host.today() && schedule(host).active && epoch === schedule(host).epoch;
    return (text: string, answer?: Answer) => serialize(host, async () => {
      const candidate = statement(text);
      if (candidate && valid()) await port.settle?.();
      if (!candidate || !valid() || !host.index().ready) return;
      const project = answer && projectFor(host, answer);
      if (answer && !project || candidate.topic === 'example' && !project) return;
      const check = () => valid() && (!answer || projectFor(host, answer) === project);
      const event = answer ? 'decision' : 'statement';
      const row = journal()?.make(event, { id: crypto.randomUUID().replaceAll('-', ''), day });
      if (!row || !check()) return;
      const source: Source = { id: row.id, time: row.time, day, event };
      const data = await ledger();
      if (!check()) return;
      await port.log(row);
      await port.settle?.();
      if (!check()) return;
      if (!answer && candidate.defer) {
        data.pending = data.pending.filter(p => p.consent === proof && statement(p.quote)?.topic !== candidate.topic);
        data.pending.push({ consent: proof, quote: candidate.quote, source });
        await save(data);
        return;
      }
      if (!answer) {
        data.pending = data.pending.filter(p => statement(p.quote)?.topic !== candidate.topic);
        await save(data);
      }
      return commit(data, candidate, source, check, project);
    });
  }
  async function settle(brief: Brief) {
    const batch = brief.factBatch;
    const proof = consent();
    if (!batch || !proof || !port) return;
    const valid = () => proof === consent() && host.today() === brief.day && schedule(host).active
      && schedule(host).epoch === batch.epoch && brief.consent === proof;
    return serialize(host, async () => {
      if (!valid()) return;
      const data = await ledger();
      for (const item of [...data.pending]) {
        if (item.consent !== proof || item.source.day !== batch.day || !batch.ids.includes(item.source.id)) continue;
        const candidate = statement(item.quote);
        if (!candidate?.defer || !valid()) return;
        await commit(data, candidate, item.source, valid);
        if (!valid()) return;
        data.pending = data.pending.filter(p => p !== item);
        await save(data);
      }
    });
  }
  function count(batch?: Brief['factBatch']) {
    const token = read();
    if (!batch || !token || !consent()) return 0;
    return port?.owned?.(token).filter(o => o.day === batch.day && batch.ids.includes(o.id)).length ?? 0;
  }
  async function undoGuard(path: string, id: string, revision: string) {
    const matches = (proof: Ledger['proof']) => proof?.path === path && proof.revision === revision
      && proof.undo?.[0] === id && proof.version === version;
    const version = port?.fileVersion?.(path);
    if (!version || !port || !matches((await ledger()).proof)) return;
    return {
      valid: () => version === port.fileVersion?.(path),
      committed: async (next: string) => {
        const after = port.fileVersion?.(path);
        if (!after) return;
        // Preserve only the earlier undo chain, never re-adopt a replaced
        // row. Do not overwrite concurrent reservations or pending facts.
        await withStore(host, 'readwrite', store => {
          const request = store.get(key);
          request.onsuccess = () => {
            const data: Ledger | undefined = request.result;
            if (!data?.proof || !matches(data.proof)) return;
            data.proof = { path, revision: next, version: after, positions: [], undo: data.proof.undo?.slice(1) };
            store.put(data, key);
          };
        }, 'strict');
      }
    };
  }
  return { capture, settle, count, undoGuard, allows(edit: MemoryEdit & { target: string }) {
    if (!permit || edit.target !== port?.path() || !permit.valid()) return false;
    const expected = permit.edit;
    return edit.section === expected.section && edit.line === expected.line && edit.original === expected.original
      && edit.replacement === expected.replacement && edit.ending === expected.ending && edit.prefix === expected.prefix
      && !!edit.fact && edit.fact.id === expected.fact?.id && edit.fact.day === expected.fact.day
      && edit.fact.action === expected.fact.action && edit.fact.heading === expected.fact.heading;
  } };
}
