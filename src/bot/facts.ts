import { exclusionReason } from '../engine/context';
import { revisionOfParts } from '../engine/revision';
import { statement, fromEntry, decisionText } from '../engine/memory-fact';
import { events, type JournalEvent } from '../engine/journal';
import type { MemoryChange } from '../engine/types';
import { memoryContent, projectReferences, sections, template, type MemoryEdit } from '../engine/memory-patch';
import { decisionSpans, revisedDecision } from '../engine/decision';
import { decision } from './intent';
import { accessibleProject } from './access';
import { archivedProjectNames, openProjectFields, projectFingerprint, projectMarker, projectReference, sameProjectId } from './project-history';
import type { Brief } from './brief';
import type { BotHost } from './host';
import type { JournalCapture } from './journal-log';
import { schedule } from './scheduler';
import { suspiciousTask } from './task-safety';
import { logFactLines, memoryProjects, ordinaryNotes } from './setup';
import { withStore } from './storage/database';

type Answer = { path: string; line: number; original: string };
type Candidate = NonNullable<ReturnType<typeof statement>>;
type Source = { day: string; time: string; id: string; event: 'statement' | 'decision' | 'decided' };
interface Pending { consent: string; quote: string; source: Source }
interface Position {
  id: string;
  line: number;
  // Legacy positions need a current engine receipt. New positions keep
  // only the source date and a digest, never a second copy of the note.
  day?: string;
  digest?: string;
  inserted?: boolean;
}
interface Ledger {
  pending: Pending[];
  days: Record<string, string[]>;
  proof?: {
    path: string;
    version: string;
    revision: string;
    device?: string;
    positions: Position[];
    undo?: string[];
    predecessors?: Record<string, Position>;
  };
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

// The model can point to a clause, but only the user's own text is parsed.
// Re-resolve both scope and task provenance after every asynchronous boundary.
function decisionScope(host: BotHost, input: string, quote: string) {
  const index = host.index();
  if (!index.ready || index.tasks.some(task => task.text.includes(quote)
    || task.text.includes(input.trim().replace(/[。.!！]+$/u, '')))) return;
  const mentions = (name: string, text: string) => {
    const words = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const start = /^[a-zA-Z0-9]/u.test(name) ? '(?:^|[^A-Za-z0-9])' : '';
    const end = /[a-zA-Z0-9]$/u.test(name) ? '(?:$|[^A-Za-z0-9])' : '';
    return new RegExp(start + words + end, name.length > 1 ? 'iu' : 'u').test(text);
  };
  const projects = index.projects.filter(p => p.name && mentions(p.name, input));
  if (!projects.length) return { name: undefined, path: undefined, note: null, revision: undefined };
  const project = projects[0]!;
  if (projects.length !== 1 || !mentions(project.name, quote) || !accessibleProject(index, project.path)
    || !/^[\p{L}0-9 _-]{1,48}$/u.test(project.name) || suspiciousTask(project.name)) return;
  const note = project.notePath;
  const file = note && host.note(note);
  if (note && (!file || exclusionReason(note, file.fields, file.exclusions))) return;
  return { name: project.name, path: project.path, note, revision: file ? file.revision : undefined };
}

// Ownership is checked by commit() against the local device proof before a
// previous line may be a target. A Markdown attribution alone never suffices.
function identity(section: string, raw: string, day: string) {
  const data = JSON.stringify([section, raw, day]);
  return revisionOfParts(null, data, data);
}

function plan(content: string, owned: Owned[], candidate: Candidate, source: Source, project?: string) {
  const groups = sections(content);
  const about = groups.filter(g => ['关于你', 'About you'].includes(g.title));
  if (about.length !== 1) return;
  const en = about[0]!.title === 'About you';
  const section = project ? (en ? 'Project · ' : '项目 · ') + project : about[0]!.title;
  const group = groups.find(g => g.title === section);
  const heading = !group && !!project;
  const render = (text: string) => '- ' + text + (en ? ' (You said · ' + source.day + ')' : '（你说的 · ' + source.day + '）');
  const rows = group?.rows.slice(group.start, group.end) ?? [];
  if (rows.some(line => line.trim() === '- ' + candidate.quote || decisionText(line.trimEnd()) === candidate.quote
    || fromEntry(line.trimEnd())?.value === candidate.value)) return;
  // Never relocate a receipt by text. Only our own verified insertions
  // can move an existing position in the local ledger.
  const eligible = owned.filter(o => group && o.section === section && o.day <= source.day
    && o.line >= group.start && o.line < group.end && group.rows[o.line]?.trimEnd() === o.raw
    && rows.filter(r => r.trimEnd() === o.raw).length === 1);
  const topic = (row: string) => fromEntry(row)?.topic;
  let raw = render(candidate.quote);
  let victim: Owned | undefined;
  const used = rows.reduce((n, r) => n + [...r.trim()].length, 0);
  const size = () => used + [...raw].length - (victim ? [...victim.raw].length : 0);
  const isDecision = source.event === 'decided';
  if (isDecision) {
    // Replace a unique exact subject, never an arbitrary comma-delimited
    // substring. A same-subject manual row or ambiguous duplicate blocks it.
    const matches = rows.flatMap((r, i) => {
      const before = decisionText(r.trimEnd()) ?? r.trim().replace(/^- /u, '');
      const text = revisedDecision(before, candidate.quote);
      return text ? [{ line: group!.start + i, before, text }] : [];
    });
    if (matches.length) {
      const match = matches[0]!;
      victim = eligible.find(o => o.line === match.line);
      if (!victim || matches.length !== 1 || match.before === match.text) return;
      raw = render(match.text);
    }
  } else {
    if (rows.some(line => line.includes(candidate.quote))) return;
    const related = rows.filter(r => r.startsWith('- ') && topic(r) === candidate.topic);
    victim = eligible.find(o => topic(o.raw) === candidate.topic);
    if (related.length && (!victim || related.length !== 1)) return;
  }
  let action: NonNullable<MemoryEdit['fact']>['action'] = victim ? 'corrected' : 'learned';
  if (!victim && size() > 1000) {
    const spans = isDecision ? decisionSpans(candidate.quote) : undefined;
    if (isDecision && !spans) return;
    const oldest = eligible.filter(o => {
      const text = decisionText(o.raw);
      return text && (fromEntry(o.raw) || decisionSpans(text)?.length);
    }).sort((a, b) => a.day.localeCompare(b.day) || a.line - b.line);
    // Preserve a related entry in the same exact, reversible row if doing
    // so fits. Never split a title or drop the tail of an earlier choice.
    if (spans?.length) for (const entry of oldest) {
      const text = decisionText(entry.raw)!;
      const previous = decisionSpans(text);
      if (!previous?.length || !previous.some(p => spans.some(s => p.schedule === s.schedule))) continue;
      const joined = text + (en ? ', ' : '，') + candidate.quote;
      if (decisionSpans(joined)?.length !== previous.length + spans.length) continue;
      victim = entry;
      raw = render(joined);
      if (size() <= 1000) break;
      victim = undefined;
      raw = render(candidate.quote);
    }
    action = victim ? 'corrected' : 'retired';
    victim ??= oldest[0];
    if (!victim) return;
  }
  if (size() > 1000) return;
  const line = victim?.line ?? group?.end ?? about[0]!.rows.length + 1;
  const old = victim && group?.rows[line];
  const prefix = !victim && !heading && line === group?.rows.length && !content.endsWith('\n');
  const edit: MemoryEdit = { section, original: victim?.raw ?? null, replacement: raw, line, prefix,
    ending: old ? old.endsWith('\r\n') ? '\r\n' : old.endsWith('\n') ? '\n' : ''
      : prefix ? '' : content.includes('\r\n') ? '\r\n' : '\n',
    fact: { day: source.day, action, id: source.id, heading } };
  return edit;
}

const key = ['memory', 'facts-v1'];
const queues = new WeakMap<IDBFactory, Promise<unknown>>();
export function serializeFacts<T>(host: BotHost, run: () => Promise<T>) {
  const name = 'tangrow:facts:' + host.vaultId();
  if (globalThis.navigator?.locks) return navigator.locks.request(name, run);
  const db = host.databases();
  if (!db) return Promise.reject(new Error('Storage unavailable'));
  const next = (queues.get(db) ?? Promise.resolve()).then(run, run);
  queues.set(db, next.catch(() => {}));
  return next;
}

function continuousProof(proof: Ledger['proof'], path: string, content: string | null, version?: string, device?: string) {
  if (content && version && proof?.path === path && proof.version === version
    && (!proof.device || proof.device === device)
    && proof.revision === revisionOfParts(null, content, content)) return proof;
}

function verifiedUndoSection(proof: NonNullable<Ledger['proof']>, content: string, edit: MemoryChange) {
  const { fact, line, original, replacement, ending } = edit;
  if (!fact || !replacement || edit.target !== proof.path || fact.id !== proof.undo?.[0] || !Array.isArray(proof.positions)
    || proof.revision !== revisionOfParts(null, content, content)) return;
  const matches = proof.positions.filter(p => !p || p.id === fact.id || p.line === line);
  const position = matches[0];
  if (matches.length !== 1 || !position || position.id !== fact.id || position.line !== line
    || position.day !== fact.day || position.inserted !== (original === null)) return;
  const group = sections(content).find(g => g.start <= line && line < g.end);
  if (!group || group.rows[line] !== replacement + ending || position.digest !== identity(group.title, replacement, fact.day)) return;
  const prior = proof.predecessors?.[fact.id];
  if (original !== null && (!prior?.day || prior.line !== line || prior.digest !== identity(edit.section, original, prior.day))) return;
  return group.title;
}

function verifiedRows(content: string, proof: Ledger['proof'], device: string | undefined, receipts: Owned[]) {
  const groups = sections(content);
  const entries = new Map(receipts.map(o => [o.id, o]));
  const owned: (Owned & { position: Position })[] = [];
  for (const position of proof?.positions ?? []) {
    const { id, line, day, digest } = position;
    const group = groups.find(g => g.start <= line && line < g.end);
    const raw = group?.rows[line]?.trimEnd();
    if (!raw || !group) continue;
    const section = group.title;
    if (digest && day && proof?.device && proof.device === device && device !== 'local') {
      if (digest === identity(section, raw, day)) owned.push({ id, section, raw, line, day, position });
    } else {
      const entry = entries.get(id);
      if (entry?.section !== section || entry.raw !== raw) continue;
      owned.push({ ...entry, line, position });
      position.day = entry.day;
      position.digest = identity(section, raw, entry.day);
    }
  }
  return owned;
}

export function headingGuard(host: BotHost, grant: string, valid: () => boolean) {
  const port = host.memory!;
  const path = port.path();
  const device = port.device?.();
  const version = port.fileVersion?.(path);
  const current = (expected: string | undefined) => valid() && device === port.device?.()
    && path === port.path() && expected === port.fileVersion?.(path);
  return {
    valid: () => current(version),
    async committed(body: string, edit: MemoryEdit, after?: string) {
      if (!version || !after || !device || !port.owned) return;
      const next = memoryContent(body, edit);
      if (!next) return;
      await port.settle?.();
      if (!current(after) || await port.read(path, grant) !== next || !current(after)) return;
      const receipts = port.owned(grant);
      const groups = sections(next);
      await withStore(host, 'readwrite', store => {
        const request = store.get(key);
        request.onsuccess = () => {
          const data: Ledger | undefined = request.result;
          const proof = continuousProof(data?.proof, path, body, version, device);
          if (!proof || !current(after)) return;
          const owned = verifiedRows(body, proof, device, receipts);
          proof.positions = owned.flatMap(({ position, line, raw, day }) => {
            const group = groups.find(g => g.start <= line && line < g.end);
            if (!group || group.rows[line]?.trimEnd() !== raw) return [];
            return [{ ...position, digest: identity(group.title, raw, day) }];
          });
          proof.device = device;
          proof.version = after;
          proof.revision = revisionOfParts(null, next, next);
          store.put(data, key);
        };
      }, 'strict', () => current(after));
    }
  };
}

export function facts(host: BotHost, consent: () => string | undefined, read: () => string | undefined,
  journal: () => JournalCapture) {
  let permit: { edit: MemoryEdit; valid: () => boolean; written?: string } | undefined;
  const port = host.memory;
  async function ledger() {
    let req!: IDBRequest<Ledger | undefined>;
    await withStore(host, 'readonly', store => { req = store.get(key); });
    return req.result ?? { pending: [], days: {} };
  }
  async function save(data: Ledger) {
    await withStore(host, 'readwrite', store => { store.put(data, key); }, 'strict');
  }
  async function commit(data: Ledger, candidate: Candidate, source: Source, valid: () => boolean, project?: string,
    marker?: ReturnType<typeof projectMarker>) {
    const token = read();
    const log = journal();
    if (!port?.owned || !token || !log || !valid()) return;
    const path = port.path();
    const today = host.today();
    const version = port.fileVersion?.(path);
    const current = await port.read(path, token);
    if (!valid() || path !== port.path()) return;
    const device = port.device?.();
    const proof = continuousProof(data.proof, path, current, version, device);
    const positions = proof?.positions ?? [];
    const content = current ?? template(path);
    const reference = marker?.fingerprint;
    let logReference: string | undefined;
    if (project) {
      const owners = projectReferences(content);
      logReference = owners.refs.get(project);
      const key = project.normalize().toLowerCase();
      if (owners.ambiguous.has(key) || logReference && logReference.slice(0, 64) !== reference
        || !logReference && marker?.pending && [...memoryProjects(owners.body)].some(name => name.normalize().toLowerCase() === key)) return;
    }
    const owned = verifiedRows(content, proof, device, port.owned(token));
    const edit = plan(content, owned, candidate, source, project);
    if (!edit) return;
    if (edit.fact?.heading && reference) edit.fact.reference = projectReference(host, reference);
    else if (edit.fact && logReference) edit.fact.logReference = logReference;
    const row: JournalEvent = { ...source, grant: log.token, path: port.path(source.day) };
    const expected = '- ' + row.time + ' ' + events[row.event][row.path.includes('/Bot log/') ? 0 : 1] + ' · ' + row.id;
    if (memoryContent(content, edit) === null) return;
    const note = await port.source?.(row);
    if (!note || !logFactLines(note).some(l => l.text === expected) || !valid()) return;
    const permitted = () => valid() && log.token === journal()?.token && row.path === port.path(source.day);
    if (!await port.persistSource?.(row, note, permitted)) return;
    await port.settle?.();
    const stamp = port.sourceStamp?.(row.path);
    if (!permitted() || !stamp || await port.source?.(row) !== note) return;
    // A durable reservation precedes the write. An ambiguous crash consumes
    // capacity instead of retrying a possibly applied or since undone change.
    const days = [...new Set([today, source.day])];
    if (days.some(d => (data.days[d]?.length ?? 0) >= 5 || data.days[d]?.includes(source.id))) return;
    for (const day of days) (data.days[day] ??= []).push(source.id);
    await save(data);
    if (!valid()) return;
    if (stamp !== port.sourceStamp?.(row.path) || await port.source?.(row) !== note) return;
    const active = () => device === port.device?.() && version === port.fileVersion?.(path)
      && stamp === port.sourceStamp?.(row.path) && permitted() && path === port.path()
      && today === host.today() && read() === token;
    if (!active()) return;
    permit = { edit, valid: active };
    try {
      const id = await port.submit(path, token, edit, current);
      await port.settle?.();
      if (!valid() || read() !== token) return;
      const after = permit.written;
      const next = memoryContent(content, edit);
      if (!after || !next || after !== port.fileVersion?.(path)
        || await port.read(path, token) !== next || after !== port.fileVersion?.(path)
        || !valid() || device !== port.device?.() || read() !== token) return;
      const remaining = positions.filter(p => edit.original === null || p.line !== edit.line);
      if (edit.original === null) {
        for (const p of remaining) if (p.line >= edit.line) p.line++;
      }
      const undo = [source.id, ...(proof?.undo ?? [])].slice(0, 200);
      const predecessors = { ...proof?.predecessors };
      for (const id of Object.keys(predecessors)) if (!undo.includes(id)) delete predecessors[id];
      const prior = edit.original !== null && positions.find(p => p.line === edit.line);
      if (prior && prior.digest) predecessors[source.id] = prior;
      data.proof = { path, device, version: after, revision: revisionOfParts(null, next, next), undo, predecessors,
        positions: [{ id: source.id, line: edit.line, day: source.day, inserted: edit.original === null,
          digest: identity(edit.section, edit.replacement!, source.day) }, ...remaining] };
      await save(data);
      if (valid() && read() === token && (reference || !marker?.pending || marker.release())) return { id, text: candidate.quote, previous: edit.original };
    } finally { permit = undefined; }
  }
  function capture() {
    const proof = consent();
    const day = host.today();
    const epoch = schedule(host).epoch;
    if (!proof || !port || !schedule(host).active) return;
    const valid = () => proof === consent() && day === host.today() && schedule(host).active && epoch === schedule(host).epoch;
    const learn = (text: string, answer?: Answer, hint?: string) => serializeFacts(host, async () => {
      const legacy = statement(text);
      const quote = !legacy && !answer && !suspiciousTask(text) ? decision(text, hint) : undefined;
      const candidate = legacy ?? (quote ? { quote, value: quote, topic: 'work-decision', defer: false } : undefined);
      if (candidate && valid()) await port.settle?.();
      if (!candidate || !valid() || !host.index().ready) return;
      const scope = quote ? decisionScope(host, text, quote) : undefined;
      if (quote && !scope) return;
      const project = answer ? projectFor(host, answer) : scope ? scope.name : undefined;
      if (answer && !project || candidate.topic === 'example' && !project) return;
      const marker = project ? projectMarker(host, project) : undefined;
      if (project && !marker) return;
      const note = scope?.note ?? (project && host.index().projects.find(p => p.name === project)?.notePath);
      const revision = note && host.note(note)?.revision;
      if (note) {
        const current = await (host.currentFields?.(note) ?? host.read(note)).catch(() => null);
        if (!valid() || !current || exclusionReason(note, current.fields, host.index().exclusions)
          || !sameProjectId(current.fields, host.index().notes.find(n => n.path === note)?.fields)
          || !openProjectFields(current.fields)) return;
      }
      const check = () => {
        if (!valid() || project && (!marker?.current() || !marker.fingerprint && archivedProjectNames(host.index())(project))
          || note && (!revision || host.note(note)?.revision !== revision || projectFingerprint(host.index(), note) !== marker?.fingerprint)) return false;
        if (!quote || !scope) return !answer || projectFor(host, answer) === project;
        const current = decisionScope(host, text, quote);
        return !!current && current.name === scope.name && current.path === scope.path
          && current.note === scope.note && current.revision === scope.revision;
      };
      const event = answer ? 'decision' : quote ? 'decided' : 'statement';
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
      if (!answer && !quote) {
        data.pending = data.pending.filter(p => statement(p.quote)?.topic !== candidate.topic);
        await save(data);
      }
      return commit(data, candidate, source, check, project, marker);
    });
    return Object.assign(learn, { valid });
  }
  async function settle(brief: Brief) {
    const batch = brief.factBatch;
    const proof = consent();
    if (!batch || !proof || !port) return;
    const valid = () => proof === consent() && host.today() === brief.day && schedule(host).active
      && schedule(host).epoch === batch.epoch && brief.consent === proof;
    return serializeFacts(host, async () => {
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
  async function undoGuard(path: string, id: string, revision: string, changed?: { content: string; edit: MemoryChange }) {
    const device = port?.device?.();
    const version = port?.fileVersion?.(path);
    const matches = (proof: Ledger['proof']) => proof?.path === path && proof.revision === revision
      && proof.undo?.[0] === id && proof.version === version
      && (changed ? !!device && device !== 'local' && proof.device === device : !proof.device || proof.device === device);
    if (!version || !port) return;
    const current = (stamp: string) => path === port.path() && device === port.device?.() && stamp === port.fileVersion?.(path);
    const proof = (await ledger()).proof;
    if (!proof || !matches(proof) || !current(version)) return;
    const section = changed && verifiedUndoSection(proof, changed.content, changed.edit);
    if (changed && !section) return;
    return {
      section,
      valid: () => current(version),
      committed: async (next: string, after: string) => {
        if (!after || !current(after)) return;
        // Only a successful exact inverse may restore the predecessor's
        // identity. Never infer it from text or create an undo receipt.
        await withStore(host, 'readwrite', store => {
          const request = store.get(key);
          request.onsuccess = () => {
            const data: Ledger | undefined = request.result;
            if (!data?.proof || !matches(data.proof) || !current(after)) return;
            if (changed && verifiedUndoSection(data.proof, changed.content, changed.edit) !== section) return;
            const removed = data.proof.positions.find(p => p.id === id);
            const positions = removed?.inserted === undefined ? [] : data.proof.positions.filter(p => p.id !== id);
            if (removed?.inserted) for (const p of positions) if (p.line > removed.line) p.line--;
            const prior = data.proof.predecessors?.[id];
            if (prior && removed?.inserted === false && prior.line === removed.line) {
              if (section && changed?.edit.original && prior.day) prior.digest = identity(section, changed.edit.original, prior.day);
              positions.push(prior);
            }
            if (data.proof.predecessors) delete data.proof.predecessors[id];
            data.proof = { ...data.proof, revision: next, version: after, positions, undo: data.proof.undo?.slice(1) };
            store.put(data, key);
          };
        }, 'strict');
      }
    };
  }
  function written(id: string, version: string) {
    if (permit?.edit.fact?.id === id) permit.written = version;
  }
  return { capture, settle, count, undoGuard, written, allows(edit: MemoryEdit & { target: string }) {
    if (!permit || edit.target !== port?.path() || !permit.valid()) return false;
    const expected = permit.edit;
    return edit.section === expected.section && edit.line === expected.line && edit.original === expected.original
      && edit.replacement === expected.replacement && edit.ending === expected.ending && edit.prefix === expected.prefix
      && !!edit.fact && edit.fact.id === expected.fact?.id && edit.fact.day === expected.fact.day
      && edit.fact.action === expected.fact.action && edit.fact.heading === expected.fact.heading
      && edit.fact.reference === expected.fact.reference && edit.fact.logReference === expected.fact.logReference;
  } };
}
