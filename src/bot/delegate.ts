import type { JournalCapture } from './journal-log';
import { appendPatch, collected, tagged, type AssignmentAction, type AssignmentPatch, type Collect, type Destination, type Row } from '../engine/assignment';
import { exclusionReason } from '../engine/context';
import { normalizeTag } from '../task-edit';
import { sendableTask } from './brief';
import { VaultLinks } from './links';
import { AccessChanged, accessibleProject, LookupAccess, specialSource } from './access';
import { drafts, persist, type Draft } from './drafts';
import type { BotHost, Connection } from './host';
import { runLoop } from './loop';
import { connections, folderOptions, ordinaryNotes } from './setup';
import { load, validFolder, type Authorization } from './store';

export interface AssignmentPort {
  retained?(id: string): boolean;
  destination(tag: string): Destination;
  overview(path: string): Promise<string | null>;
  apply(action: AssignmentAction, destination: Destination, guard: () => boolean): Promise<void>;
}

const tagKey = 'tangrow-assignment-tag-v1';
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const fail = (): never => { throw new AccessChanged(); };
export class Delegate extends EventTarget {
  private items: Draft[] = [];
  private version = '';
  private pending?: AbortController;
  private epoch = 0;
  private loading?: Promise<void>;
  constructor(private host: BotHost, private grants: () => Authorization | null,
    private extend: (connection: Connection, folders: string[]) => Authorization,
    private capture: () => JournalCapture) { super(); }

  get enabled() { return !!this.host.assignment; }
  get tag() {
    const tag = this.host.loadLocal(tagKey);
    try { return typeof tag === 'string' ? normalizeTag(tag) : 'bot'; }
    catch { return 'bot'; }
  }
  rename(value: string) {
    const tag = normalizeTag(value);
    if (tag.normalize().toLowerCase() === this.host.index().laterTag.normalize().toLowerCase()) fail();
    this.host.saveLocal(tagKey, tag);
    this.cancel();
    this.changed();
  }
  private changed() { this.dispatchEvent(new Event('change')); }
  get list() { return this.items.slice(); }
  get count() { return this.list.filter(item => item.patch.tag === this.tag && item.state === 'decision').length; }
  get busy() { return !!this.pending; }
  cancel(clear = false) {
    this.pending?.abort();
    this.epoch++;
    this.loading = undefined;
    for (const d of this.items) if (d.state === 'working') d.state = 'decision';
    this.changed();
    if (clear) { this.items = []; this.loading = undefined; this.changed(); }
  }
  canUndo(item: Draft) {
    const id = item.filed ? item.collectionId : item.id;
    const retained = this.host.assignment?.retained;
    return !!id && (retained ? retained(id) : Date.now() - item.at <= 7 * 86400000);
  }
  private locate(patch: AssignmentPatch, expected = patch.after) {
    const index = this.host.index();
    const matches = index.tasks.filter(task => task.path === patch.path && index.original(task) === expected);
    if (matches.length > 1) fail();
    return matches.length ? { ...patch, line: matches[0]!.line } : patch;
  }
  restore() {
    if (!this.host.assignment || !this.grants()) return Promise.resolve();
    const epoch = this.epoch;
    return this.loading ??= drafts(this.host).then(async ({ items, version }) => {
      if (epoch !== this.epoch) return;
      this.version = version;
      const pending = items.filter(d => d.starting || d.collecting || d.undoing || d.unfiling);
      if (pending.length) {
        const { port, grants, destination } = this.context();
        const valid = () => epoch === this.epoch && this.context().grants === grants;
        const retired = new Set<Draft>();
        const facts: import('../engine/journal').JournalEvent[] = [];
        let changed = false;
        for (const draft of pending) {
          // No task, note or model operation is replayed. A completed write
          // must match the approved task row and, for collection, the file.
          const { patch, collecting } = draft;
          try {
            if (draft.unfiling && draft.collected) {
              await port.apply({ kind: 'check-unfile', patch, output: draft.collected }, { ...destination, tag: patch.tag }, valid);
              if (!valid()) return;
              Object.assign(draft, this.returned(draft));
              changed = true;
              if (draft.pendingFact) facts.push(draft.pendingFact);
              delete draft.pendingFact;
              continue;
            }
            if (draft.undoing) {
              await port.apply({ kind: 'check-undo', patch }, { ...destination, tag: patch.tag }, valid);
              if (!valid()) return;
              if (draft.pendingFact) facts.push(draft.pendingFact);
              retired.add(draft);
              continue;
            }
            await port.apply(collecting ? { kind: 'check-collection', patch, output: collecting }
              : { kind: 'verify', patch }, { ...destination, tag: patch.tag }, valid);
            if (!valid()) return;
            if (collecting) {
              draft.state = 'filed';
              draft.filed = collecting.path;
              draft.collected = collecting;
              if (draft.pendingFact) facts.push(draft.pendingFact);
              delete draft.pendingFact;
              delete draft.collecting;
            }
            changed = true;
            draft.starting = false;
          } catch { /* Preserve an uncertain attempt for explicit review. */ }
        }
        if ((changed || retired.size) && valid()) {
          await this.save(items.filter(item => !retired.has(item)), this.capture(), undefined, facts);
          return;
        }
      }
      if (epoch === this.epoch) { this.items = items; this.changed(); }
    }).catch(e => { this.loading = undefined; throw e; });
  }
  private async save(items: Draft[], log?: JournalCapture, event?: 'returned' | 'collected' | 'assignmentUndo', facts: import('../engine/journal').JournalEvent[] = []) {
    const epoch = this.epoch;
    const valid = () => epoch === this.epoch && !!this.grants();
    try { this.version = await persist(this.host, this.version, items, valid, log ? store => {
      if (event) log.stage(store, event);
      for (const fact of facts) log.retry(store, fact);
    } : undefined); }
    catch (error) { this.loading = undefined; throw error; }
    if (!valid()) fail();
    this.items = items;
    this.changed();
    if (event || facts.length) await log?.flush().catch(() => {});
  }
  private async exclusive<T>(job: (signal: AbortSignal) => Promise<T>) {
    if (this.pending) fail();
    const active = this.pending = new AbortController();
    try { return await job(active.signal); }
    finally {
      this.pending = undefined;
      for (const d of this.items) if (d.state === 'working') d.state = 'decision';
      this.changed();
    }
  }
  candidates(goal: string) {
    const index = this.host.index();
    const notes = ordinaryNotes(index);
    const links = new VaultLinks(index.notes);
    const terms = goal.toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]/gu) ?? [];
    if (!index.ready) return [];
    return index.tasks.flatMap(task => {
      const original = index.original(task);
      if (task.done || task.labelPending || original && /<!--|%%/u.test(original) || !notes.has(task.path) || !original || !sendableTask(links, notes, task.path, original)) return [];
      const score = terms.filter(term => task.text.toLowerCase().includes(term)).length;
      return [{ path: task.path, line: task.line, original, score }];
    }).sort((a, b) => b.score - a.score);
  }
  private context() {
    const grants = this.grants() ?? fail();
    const index = this.host.index();
    const port = this.host.assignment ?? fail();
    const connection = connections(this.host).find(c => c.id === grants.connection && c.model === grants.model && c.recipient === grants.recipient) ?? fail();
    if (!index.ready || !grants.questions || !same(grants, load(this.host)) || this.tag.toLowerCase() === index.laterTag.toLowerCase()) fail();
    return { port, grants, connection, destination: port.destination(this.tag), folders: folderOptions(ordinaryNotes(index)) };
  }
  async preview(goal: string, row?: Row, resume?: Draft, kind?: 'relay' | 'proactive') {
    await this.restore();
    const host = this.host;
    const epoch = this.epoch;
    const ctx = this.context();
    const { port, destination, connection, folders } = ctx;
    let grants = ctx.grants;
    const { tag, overview } = destination;
    const target = resume ? { ...destination, tag: resume.patch.tag } : destination;
    if (!goal.trim() || goal.length > 2000 || (resume && (!this.list.includes(resume) || resume.state === 'filed'))) fail();
    let patch: AssignmentPatch;
    let snapshot: string | null | undefined;
    if (resume) patch = this.locate(resume.patch);
    else if (row) {
      if (!this.candidates('').some(r => r.path === row.path && r.line === row.line && r.original === row.original)) fail();
      const after = tagged(row.original, tag);
      if (kind === 'relay' && after !== row.original) fail();
      patch = { path: row.path, line: row.line, original: row.original, tag, after: kind ? row.original : after,
        ...(kind === 'proactive' ? { unchanged: true as const } : {}) };
    } else {
      snapshot = await port.overview(overview);
      patch = appendPatch(overview, snapshot, goal.trim().replace(/[\r\n\u2028\u2029]+/gu, ' '), tag);
    }
    const index = host.index();
    const notes = ordinaryNotes(index);
    const project = index.projects.find(p => accessibleProject(index, p.path) === p && p.tasks.some(task =>
      task.path === patch.path && task.line === patch.line) && folders.some(f => f.path === p.path));
    const linked = new VaultLinks(index.notes).references(patch.path, patch.after).flatMap(ref =>
      ref.target && notes.has(ref.target) ? [ref.target.slice(0, ref.target.lastIndexOf('/'))] : []);
    const suggestions = project ? [project.path] : folders.filter(f => linked.includes(f.path)).map(f => f.path);
    const started = Date.now();
    const previous = resume?.outcome;
    const priorText = previous?.blocks.map(block => block.text).join('\n\n');
    const priorPaths = previous ? [...new Set([...previous.read, ...previous.listed].map(part => part.path))] : [];
    let used = false;
    const valid = () => {
      try {
        const current = this.context();
        if (epoch !== this.epoch || !same(current.destination, destination) || current.grants !== grants) return false;
        const index = host.index();
        const notes = ordinaryNotes(index);
        return (patch.append || notes.has(patch.path)) && sendableTask(new VaultLinks(index.notes), notes, patch.path, patch.after);
      } catch { return false; }
    };
    const allowed = folders.filter(f => grants.folders.some(p => f.path === p || f.path.startsWith(p + '/')));
    const fresh = () => valid() && Date.now() >= started && Date.now() - started < 300000
      && same(this.context().folders, folders);
    const decide = (mode: 'lookup' | 'once' | 'always', selection: string[], includeDraft = false) => this.exclusive(async signal => {
      const log = this.capture();
      const chosen = [...new Set(selection)];
      if (used || (resume && !this.list.includes(resume)) || !fresh() || !['lookup', 'once', 'always'].includes(mode)
        || (!chosen.length && !allowed.length) || chosen.some(path => !folders.some(f => f.path === path))) fail();
      used = true;
      const request = host.request ?? fail();
      const selectedFolders = [...new Set([...grants.folders, ...chosen])];
      const scope = { channel: 'main' as const, memory: grants.memory, log: grants.log, folders: selectedFolders,
        memoryProject: grants.memory && project && selectedFolders.some(f => project.path === f || project.path.startsWith(f + '/'))
          ? project.path : undefined };
      const history = includeDraft && priorText && mode !== 'lookup'
        ? new LookupAccess(host, () => valid() ? scope : null, signal) : undefined;
      if (history) {
        if (!resume || !same(resume.recipient, [connection.id, connection.model, connection.recipient])) fail();
        for (const path of priorPaths) {
          await history.require(path);
          // A narrower scope cannot reuse a draft based on a now-hidden linked note.
          const fingerprint = history.fingerprint(path);
          if (!fingerprint || fingerprint !== resume?.revisions?.[path]) fail();
        }
      }
      const before = resume ? patch.after : patch.original;
      if (snapshot !== undefined) {
        if (await port.overview(overview) !== snapshot) fail();
      } else await port.apply({ kind: 'verify', patch: { ...patch, append: undefined, original: before, after: before } }, target, fresh);
      if (!fresh()) fail();
      const lookup = mode === 'lookup';
      const active = this.list.find(d => d.patch.path === patch.path && (d.patch.line === patch.line
        || (patch.append && d.patch.append && d.state === 'decision' && d.goal === goal))
        && d.patch.after === patch.after && d.state !== 'filed');
      if (!lookup && active && !active.starting && !resume) {
        await port.apply({ kind: 'verify', patch: active.patch }, { ...destination, tag: active.patch.tag }, fresh);
        return { draft: active };
      }
      const item: Draft = { id: resume?.id ?? crypto.randomUUID(), at: resume?.at ?? Date.now(), patch,
        resultId: resume?.collecting ? crypto.randomUUID() : resume?.resultId,
        state: 'working', starting: !resume, goal, outcome: previous, recipient: resume?.recipient, revisions: resume?.revisions, changes: [new Date().toISOString() + ' · ' + goal, ...(resume?.changes ?? [])] };
      const update = (event?: 'returned') => this.save([item, ...this.items.filter(d => d.id !== item.id && !(active?.starting && d === active))], log, event);
      if (!lookup) {
        const prior = this.items;
        await update();
        try {
          if (!resume) {
            if (snapshot !== undefined && await port.overview(overview) !== snapshot) fail();
            await port.apply({ kind: 'start', patch, snapshot, receipt: item.id }, destination, fresh);
          }
        } catch (error) {
          if (valid()) await this.save(prior);
          throw error;
        }
        if (!valid()) fail();
        item.starting = false;
        await update();
        if (!valid()) fail();
        if (mode === 'always' && chosen.length) grants = this.extend(connection, scope.folders);
      }
      const verify = async () => {
        if (!valid()) fail();
        if (lookup && snapshot !== undefined) {
          if (await port.overview(overview) !== snapshot) fail();
        } else await port.apply({ kind: 'verify', patch: lookup ? { ...patch, original: before, after: before, append: undefined } : patch }, target, valid);
        if (!valid()) fail();
      };
      // Approval to edit a row never expands permission to send linked titles.
      const access = new LookupAccess(host, () => valid() ? scope : null, signal);
      const links = new VaultLinks(access.index.notes);
      const linked = new Set<string>();
      const filtered = async (text: string) => (await links.filter(patch.path, text, async path => {
        if (specialSource(path, access.index.exclusions) || !access.entries.has(path)) return false;
        const source = await access.open(path);
        if (!source) return false;
        access.track(source);
        linked.add(path);
        return true;
      })).body;
      const instruction = goal.startsWith(patch.original || '\u0000')
        ? 'Prepare a draft for the selected task. ' + goal.slice(patch.original.length) : goal;
      const prompt = await filtered(instruction);
      const data = await filtered(lookup ? before : patch.after);
      let tools: LookupAccess | undefined;
      const outcome = await runLoop({
        onAccess: active => { tools = active; },
        vault: host, today: host.today(), locale: host.ui?.language() ?? 'zh-CN', signal, authorized: valid,
        goal: prompt,
        taskData: data + (history ? '\nPrevious draft for revision\n' + priorText : ''), scope: () => valid() ? scope : null,
        request: (req, dispatch) => request(connection, req, async () => {
          await access.verify();
          await history?.verify();
          await verify();
          access.verifyNow();
          history?.verifyNow();
          await dispatch();
        })
      });
      await verify();
      await access.verify();
      await history?.verify();
      for (const path of linked) outcome.listed.push({ path, how: 'title' });
      if (lookup) return { answer: outcome };
      if (outcome.blocks.length || !item.outcome) {
        if (history && previous) {
          outcome.read.push(...previous.read);
          outcome.listed.push(...previous.listed);
        }
        item.outcome = outcome;
        item.recipient = [connection.id, connection.model, connection.recipient];
        item.revisions = Object.fromEntries([...outcome.read, ...outcome.listed].map(part => [part.path, tools?.fingerprint(part.path) ?? access.fingerprint(part.path) ?? history?.fingerprint(part.path)]));
      }
      item.state = outcome.state === 'done' && !outcome.missing && outcome.blocks.length ? 'returned' : 'decision';
      if (item.state === 'returned') item.returnedAt = Date.now();
      await update(item.state === 'returned' ? 'returned' : undefined);
      return { draft: item };
    });
    return { ...structuredClone({ patch, connection, folders, allowed, priorText, priorPaths, suggestions }), decide };
  }
  needsReview(item: Draft) {
    return item.state === 'returned' && !item.kept && !item.collecting && !item.undoing
      && Date.now() - (item.returnedAt ?? item.at) >= 30 * 86400000;
  }
  async reviewDraft(item: Draft, decision: 'keep' | 'clear') {
    await this.exclusive(async () => {
      this.context();
      if (!this.list.includes(item) || !this.needsReview(item)) fail();
      await this.save(decision === 'clear' ? this.items.filter(d => d !== item)
        : this.items.map(d => d === item ? { ...d, kept: true } : d));
    });
  }
  async discardStart(item: Draft) {
    await this.exclusive(async () => {
      if (!(item.starting || item.undoing) || !this.list.includes(item)) fail();
      await this.save(this.items.filter(d => d !== item));
    });
  }
  async acceptPartial(item: Draft) {
    await this.exclusive(async () => {
      if (!this.list.includes(item) || item.state !== 'decision' || !item.outcome?.blocks.length) fail();
      const { destination, port, grants } = this.context();
      await port.apply({ kind: 'verify', patch: item.patch }, { ...destination, tag: item.patch.tag }, () => this.context().grants === grants);
      await this.save([{ ...item, state: 'returned', returnedAt: Date.now() }, ...this.items.filter(d => d !== item)], this.capture(), 'returned');
    });
  }
  async undo(item: Draft) {
    await this.exclusive(async signal => {
      const { destination, port, grants } = this.context();
      const log = this.capture();
      if (item.starting || !this.list.includes(item) || item.state === 'filed' || Date.now() - item.at > 7 * 86400000) fail();
      if (!this.canUndo(item)) fail();
      item.patch = this.locate(item.patch);
      item.pendingFact = log?.make('assignmentUndo');
      item.undoing = true;
      await this.save(this.items);
      await port.apply({ kind: 'undo', patch: item.patch, receipt: item.id }, { ...destination, tag: item.patch.tag }, () => !signal.aborted
        && this.context().grants === grants && this.tag === destination.tag && Date.now() - item.at <= 7 * 86400000);
      if (signal.aborted) fail();
      await this.save(this.items.filter(d => d !== item), log, undefined, item.pendingFact ? [item.pendingFact] : []);
    });
  }
  private returned(item: Draft): Draft {
    return { ...item, state: 'returned', filed: undefined, collected: undefined, unfiling: undefined,
      resultId: crypto.randomUUID(), collectionId: undefined };
  }
  async unfile(item: Draft) {
    await this.exclusive(async signal => {
      const { port, grants, destination } = this.context();
      const valid = () => !signal.aborted && this.list.includes(item) && this.context().grants === grants && this.canUndo(item);
      const output = item.collected;
      if (!output || item.state !== 'filed' || item.filed !== output.path || !valid()) return fail();
      const log = this.capture();
      item.patch = this.locate(item.patch, collected(item.patch, output));
      item.unfiling = true;
      item.pendingFact = log?.make('assignmentUndo');
      await this.save(this.items);
      await port.apply({ kind: 'unfile', patch: item.patch, output, receipt: item.collectionId },
        { ...destination, tag: item.patch.tag }, valid);
      if (!valid()) fail();
      await this.save([{ ...this.returned(item), pendingFact: undefined }, ...this.items.filter(d => d !== item)],
        log, undefined, item.pendingFact ? [item.pendingFact] : []);
    });
  }
  collection(item: Draft) {
    const patch = this.locate(item.patch);
    const { port, destination, grants } = this.context();
    const outcome = item.outcome ?? fail();
    const path = destination.inbox + '/Bot-' + (item.resultId ?? item.id) + '.md';
    const rules = this.host.index().exclusions;
    const seen = [...new Set(outcome.read.concat(outcome.listed).map(r => r.path))];
    const sources = [...new Set(outcome.read.filter(r => (r.how === 'full' || r.how === 'part')
      && !specialSource(r.path, rules)).map(r => r.path))];
    const output: Collect = { path, sources, body: outcome.blocks.map(b => b.text).join('\n\n'), link: true, remove: !item.patch.unchanged, done: false };
    const start = Date.now();
    const approved = structuredClone(output);
    return { output, patch: structuredClone(patch), approve: () => this.exclusive(async signal => {
      const valid = () => {
        if (signal.aborted) return false;
        const current = this.context();
        const notes = ordinaryNotes(this.host.index());
        return this.list.includes(item) && item.state === 'returned' && grants === current.grants && same(destination, current.destination)
          && Date.now() >= start && Date.now() - start < 300000 && seen.every(s => {
            const special = specialSource(s, rules);
            return validFolder(s) && (special ? grants[special.kind] && same(special, specialSource(s, this.host.index().exclusions))
              && this.host.index().notes.some(n => n.path === s && !exclusionReason(s, n.fields, { ...this.host.index().exclusions, supportFolder: undefined }))
              : notes.has(s));
          });
      };
      if (!valid()) fail();
      const log = this.capture();
      const exact = { ...approved, link: output.link === true, remove: !item.patch.unchanged && output.remove === true, done: output.done === true };
      item.patch = patch;
      item.collectionId ??= crypto.randomUUID();
      item.collecting = exact;
      item.undoing = false;
      item.pendingFact = log?.make('collected');
      await this.save(this.items);
      await port.apply({ kind: 'collect', patch, output: exact, receipt: item.collectionId }, { ...destination, tag: item.patch.tag }, valid);
      if (signal.aborted) fail();
      await this.save([{ ...item, state: 'filed', filed: path, collecting: undefined, collected: exact, pendingFact: undefined },
        ...this.items.filter(d => d !== item)], log, undefined, item.pendingFact ? [item.pendingFact] : []);
    }) };
  }
}
