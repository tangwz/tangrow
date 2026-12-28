import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { TangrowEngineReview as ReviewClass, EngineReviewHost } from '../src/engine/review-view';
import type { StoredChangeSet, StoredProposal } from '../src/engine/runs';
import type { ApplySummary } from '../src/engine/apply';
import type { UsageTotals } from '../src/engine/usage';
import { formatManagedBlock } from '../src/engine/managed-block';
import { reviewItems, toggleSelection } from '../src/engine/review-model';
import { taskReview } from '../src/engine/task-review';
import type { EngineHost } from '../src/engine/types';

interface Options { cls?: string; text?: string; attr?: Record<string, string> }

class FakeDocument { activeElement: FakeElement | null = null; }

class FakeElement extends EventTarget {
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  readonly classes = new Set<string>();
  readonly attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  textContent = '';
  checked = false;
  disabled = false;
  value = '';
  constructor(readonly tag: string, readonly ownerDocument: FakeDocument, options: Options = {}) {
    super();
    options.cls?.split(' ').filter(Boolean).forEach((name) => this.classes.add(name));
    for (const [key, value] of Object.entries(options.attr ?? {})) this.attributes.set(key, value);
    this.textContent = options.text ?? '';
  }
  get tagName(): string { return this.tag.toUpperCase(); }
  get isConnected(): boolean { return !this.parent || this.parent.isConnected && this.parent.children.includes(this); }
  get type(): string { return this.attributes.get('type') ?? ''; }
  createEl(tag: string, options?: Options): FakeElement {
    const child = new FakeElement(tag, this.ownerDocument, options);
    child.parent = this;
    this.children.push(child);
    return child;
  }
  createDiv(options?: Options): FakeElement { return this.createEl('div', options); }
  createSpan(options?: Options): FakeElement { return this.createEl('span', options); }
  prepend(child: FakeElement): void { this.children.unshift(child); }
  empty(): void { this.children = []; }
  addClass(name: string): void { this.classes.add(name); }
  setAttribute(key: string, value: string): void { this.attributes.set(key, value); }
  getAttribute(key: string): string | null { return this.attributes.get(key) ?? null; }
  removeAttribute(key: string): void { this.attributes.delete(key); }
  focus(): void {
    this.ownerDocument.activeElement?.blur();
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(new Event('focus'));
  }
  blur(): void {
    if (this.ownerDocument.activeElement !== this) return;
    this.ownerDocument.activeElement = null;
    this.dispatchEvent(new Event('blur'));
  }
  click(): void { this.dispatchEvent(new Event('click')); }
  contains(other: FakeElement | null): boolean { return !!other && this.all().includes(other); }
  all(): FakeElement[] { return [this, ...this.children.flatMap((child) => child.all())]; }
  get text(): string { return [this.textContent, ...this.children.map((child) => child.text)].join(' ').replace(/\s+/gu, ' ').trim(); }
  private matches(selector: string): boolean {
    return selector.split(',').map((part) => part.trim()).some((part) => {
      const attribute = /^\[([a-z-]+)="([^"]+)"\]$/u.exec(part);
      if (attribute) return this.attributes.get(attribute[1]!) === attribute[2] || (attribute[1] === 'data-tangrow-action' && this.dataset.tangrowAction === attribute[2]);
      const [tag, cls] = part.replace(':not([disabled])', '').split('.');
      if (part.includes(':not([disabled])') && this.disabled) return false;
      return (!tag || this.tag === tag) && (!cls || this.classes.has(cls));
    });
  }
  querySelectorAll(selector: string): FakeElement[] { return this.all().slice(1).filter((element) => element.matches(selector)); }
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
}

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({
  absWorkingDir: repository,
  stdin: { contents: "export { TangrowEngineReview } from './src/engine/review-view'; export * from './tests/obsidian-mock';", resolveDir: repository, loader: 'ts' },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
  plugins: [{ name: 'mock-obsidian', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: path.join(repository, 'tests/obsidian-mock.ts') }));
  } }]
});
const moduleObject: { exports: unknown } = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(moduleObject, moduleObject.exports, createRequire(import.meta.url));
const { TangrowEngineReview, notices } = moduleObject.exports as { TangrowEngineReview: typeof ReviewClass; notices: string[] };

const JOURNAL = 'Journal/2026-12-09.md';
function proposal(): StoredProposal {
  const base = { reason: 'Worth keeping', sources: ['Notes/Idea.md'] };
  return {
    proposal: {
      id: 'p', taskId: 'dev-echo', taskVersion: 1, createdAt: new Date().toISOString(), revisions: { 'Notes/Idea.md': 'r:1' }, dropped: [],
      changes: [
        { ...base, id: 'journal', kind: 'create-note', target: JOURNAL, objectId: 'j', fields: {}, body: '# Today\n', confidence: 'high' },
        { ...base, id: 'echo', kind: 'append-section', target: JOURNAL, heading: 'Echo', text: 'Echoed.', confidence: 'high', dependsOn: 'journal', requires: ['journal'] },
        { ...base, id: 'prop', kind: 'set-property', target: 'Notes/Idea.md', key: 'tangrow_project', value: '[[P]]', confidence: 'high' }
      ]
    },
    sources: [{ path: 'Notes/Idea.md', revision: 'r:1' }],
    usage: { input: 1200, output: 300 },
    todayJournal: JOURNAL
  };
}

function setup(canUse = true, stored = proposal()) {
  const document = new FakeDocument();
  const root = new FakeElement('div', document);
  let current: StoredProposal | undefined = stored;
  let note: string | null = null;
  const applied: Array<Set<string>> = [];
  const edits: unknown[] = [];
  const listeners = new Set<() => void>();
  let monthly: UsageTotals = { runs: 2, input: 5000, output: 1000, costUsd: null, unknownRuns: 0 };
  let detached = 0;
  let changeSet: StoredChangeSet | undefined;
  // Checked items live in the runtime, shared with the conversation that holds the proposal (docs/AI-WORKSPACE.md 4.5).
  const checked = new Map<string, Set<string>>();
  // Rejected edits live in the runtime too, so every place that applies the proposal refuses them (#142).
  const rejected = new Map<string, { error: unknown; refused: boolean }>();
  let editImpl = async (_id: string, change: string, patch: unknown): Promise<void> => { edits.push([change, patch]); };
  const engine = {
    editRejection: (id: string, change: string) => rejected.get(`${id}/${change}`)?.error,
    editUnsaved: () => false,
    refusedEdits: (id: string, selected: Iterable<string>) => {
      const refused = [...selected].filter((change) => rejected.has(`${id}/${change}`));
      for (const change of refused) rejected.get(`${id}/${change}`)!.refused = true;
      return refused;
    },
    keepSaved: (id: string, change: string) => rejected.get(`${id}/${change}`)?.refused ? rejected.delete(`${id}/${change}`) : false,
    get edit() {
      return (id: string, change: string, patch: unknown) => editImpl(id, change, patch).then(
        () => { rejected.delete(`${id}/${change}`); },
        (error: unknown) => { rejected.set(`${id}/${change}`, { error, refused: false }); throw error; });
    },
    set edit(next: (id: string, change: string, patch: unknown) => Promise<void>) { editImpl = next; },
    checkedItems: (id: string) => checked.get(id),
    check: (id: string, selected: ReadonlySet<string>) => { checked.set(id, new Set(selected)); },
    working: false,
    proposals: () => current ? [structuredClone(current)] : [],
    proposal: (id: string) => current?.proposal.id === id ? structuredClone(current) : undefined,
    expired: () => false,
    usage: () => monthly,
    changeSets: () => changeSet ? [changeSet] : [],
    changeSet: () => changeSet,
    ownDevice: () => true,
    undoable: () => changeSet?.record.state === 'applied',
    retryable: () => false,
    staleTargets: async () => new Set<string>(),
    whenIdle: async () => {},
    dismiss: async (id: string) => { current = undefined; checked.delete(id); },
    undo: async () => { changeSet!.record.state = 'undone'; return { undone: ['echo', 'journal'], skipped: [] }; },
    apply: async (id: string, selected: Set<string>) => {
      applied.push(new Set(selected));
      checked.delete(id);
      const summary: ApplySummary = { done: ['journal'], paused: [{ id: 'echo', reason: 'conflict' }] };
      changeSet = { device: 'd', proposalId: 'p', record: { sources: {},
        version: 1, id: 'cs', taskId: 'dev-echo', taskVersion: 1, appliedAt: new Date().toISOString(), state: 'applied', broken: [], chain: {},
        changes: proposal().proposal.changes.slice(0, 2), items: { journal: { status: 'done' }, echo: { status: 'paused', pause: 'conflict' } }
      } };
      current = undefined;
      return { changeSetId: 'cs', summary };
    }
  };
  const host = {
    app: {}, settings: { language: 'en' as const }, engine, access: { canUse: () => canUse },
    engineHost: { read: async () => note, split: (content: string) => ({ fields: { tangrow_kind: 'wiki' }, body: content }) },
    requireAccess: () => canUse,
    openNote: async () => {},
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); }
  } as unknown as EngineReviewHost;
  const view = new TangrowEngineReview({} as never, host);
  Object.assign(view, {
    contentEl: root,
    leaf: { detach: () => { detached++; } },
    registerDomEvent: (element: FakeElement, type: string, callback: (event: Event) => void) => element.addEventListener(type, callback)
  });
  const notify = () => listeners.forEach((listener) => listener());
  const setUsage = (run: StoredProposal['usage'], month: UsageTotals) => {
    current!.usage = run;
    monthly = month;
    notify();
  };
  // A new proposal or read-only result reaching the queue, as a task run elsewhere would add it.
  const arrive = (next: StoredProposal) => { current = next; notify(); };
  // The proposal applied or dismissed elsewhere, as the conversation's "Apply checked" does.
  const vanish = () => { current = undefined; notify(); };
  return { view, root, document, host, engine, applied, detached: () => detached, edits, notify, setUsage, arrive, vanish, setNote: (content: string) => { note = content; } };
}

function key(target: FakeElement, name: string, extra: Partial<KeyboardEvent> = {}): void {
  const event = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: name, isComposing: false, keyCode: 0, metaKey: false, ctrlKey: false, altKey: false, ...extra });
  Object.defineProperty(event, 'target', { value: target });
  // The view listens on its content element; events from inner controls bubble there.
  (target.parent ? rootOf(target) : target).dispatchEvent(event);
}
function rootOf(element: FakeElement): FakeElement { let node = element; while (node.parent) node = node.parent; return node; }
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('the review shows scale, usage and groups, and checks by risk with dependency linkage', async () => {
  const { view, root } = setup();
  await view.onOpen();
  await settle();
  assert.match(root.text, /Proposals to confirm/u);
  assert.match(root.text, /Create 1 · modify 0/u);
  assert.match(root.text, /This run · 1,200 in, 300 out tokens/u);
  assert.match(root.text, /This month · 6,000 tokens/u);
  assert.match(root.text, /Needs your call/u);
  const boxes = () => root.querySelectorAll('input.tangrow-engine-check');
  assert.deepEqual(boxes().map((box) => [box.dataset.changeId, box.checked]), [['journal', true], ['echo', true], ['prop', false]]);
  assert.match(root.text, /New section “Echo” at the end/u, 'appends into a new note preview against its proposed body');

  // Unchecking the new Journal unchecks the append that needs it; checking the append brings the Journal back.
  const journal = boxes()[0]!;
  journal.checked = false;
  journal.dispatchEvent(new Event('change'));
  assert.deepEqual(boxes().map((box) => box.checked), [false, false, false]);
  const echo = boxes()[1]!;
  echo.checked = true;
  echo.dispatchEvent(new Event('change'));
  assert.deepEqual(boxes().map((box) => box.checked), [true, true, false]);
  assert.match(root.text, /Create 1 · modify 0/u);
});

test('an open review redraws its boxes when the checks change in the conversation or another window, and applies what it shows', async () => {
  const { view, root, engine, notify, applied } = setup();
  await view.onOpen();
  await settle();
  const boxes = () => root.querySelectorAll('input.tangrow-engine-check');
  assert.deepEqual(boxes().map((box) => box.checked), [true, true, false]);
  // The conversation panel unchecks the append; the runtime tells every view.
  engine.check(proposal().proposal.id, new Set(['journal']));
  notify();
  assert.deepEqual(boxes().map((box) => [box.dataset.changeId, box.checked]), [['journal', true], ['echo', false], ['prop', false]]);
  const apply = root.querySelectorAll('button').find((button) => /Apply/u.test(button.text));
  assert.ok(apply);
  apply.click();
  await settle();
  assert.deepEqual([...applied[0] ?? []], ['journal'], 'what is applied is what the boxes show');
});

test('checking only "mark processed" shows the task and receipts it writes with it, and the count matches what is applied', async () => {
  // PARA filing: the receipts and the processed marker need the task they record (src/engine/tasks/para-file.ts).
  const stored = proposal();
  stored.proposal.taskId = 'para-file';
  const capture = 'Notes/A.md';
  const common = { reason: '', sources: [capture] };
  stored.proposal.changes = [
    { ...common, id: 'task-1', kind: 'add-task', target: 'Tasks.md', text: 'Buy seeds', confidence: 'high' },
    { ...common, id: 'result-1', kind: 'set-property', target: capture, key: 'tangrow_capture_results', value: ['[[Tasks]]'], merge: 'list', confidence: 'high' },
    { ...common, id: 'processed-1', kind: 'mark-processed', target: capture, at: '2026-12-09T00:00:00Z', confidence: 'high' }
  ] as StoredProposal['proposal']['changes'];
  stored.hints = { 'result-1': { needs: ['task-1'] }, 'processed-1': { needs: ['task-1'] } };
  const { view, root, applied } = setup(true, stored);
  await view.onOpen();
  await settle();
  const box = (id: string) => root.querySelectorAll('input.tangrow-engine-check').find((input) => input.dataset.changeId === id)!;
  const toggle = (id: string, on: boolean) => { const input = box(id); input.checked = on; input.dispatchEvent(new Event('change')); };
  assert.match(root.text, /Unchecking it also unchecks Set property · A, Mark processed · A, which need it\./u);
  toggle('task-1', false);
  assert.deepEqual(['task-1', 'result-1', 'processed-1'].map((id) => box(id).checked), [false, false, false], 'unchecking the task unchecks what records it');
  assert.match(root.text, /Writes 0 items/u);
  toggle('processed-1', true);
  assert.deepEqual(['task-1', 'result-1', 'processed-1'].map((id) => box(id).checked), [true, false, true], 'the task comes along and stays visible');
  assert.match(root.text, /Also writes: Add task · Tasks/u);
  assert.match(root.text, /Writes 2 items/u);
  root.querySelectorAll('button').find((button) => button.dataset.tangrowAction === 'engine-apply')!.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual([...applied[0]!].sort(), ['processed-1', 'task-1'], 'exactly the items counted are applied');
});

test('unchecking the task in the conversation redraws an open review: "mark processed" goes with it and the count follows', async () => {
  const stored = proposal();
  stored.proposal.taskId = 'para-file';
  const capture = 'Notes/A.md';
  const common = { reason: '', sources: [capture] };
  stored.proposal.changes = [
    { ...common, id: 'task-1', kind: 'add-task', target: 'Tasks.md', text: 'Buy seeds', confidence: 'high' },
    { ...common, id: 'processed-1', kind: 'mark-processed', target: capture, at: '2026-12-09T00:00:00Z', confidence: 'high' }
  ] as StoredProposal['proposal']['changes'];
  stored.hints = { 'processed-1': { needs: ['task-1'] } };
  const { view, root, engine, notify, applied } = setup(true, stored);
  await view.onOpen();
  await settle();
  const box = (id: string) => root.querySelectorAll('input.tangrow-engine-check').find((input) => input.dataset.changeId === id)!;
  assert.deepEqual(['task-1', 'processed-1'].map((id) => box(id).checked), [true, true]);
  assert.match(root.text, /Writes 2 items/u);
  // The conversation's run block unchecks the task, the way it does (src/ai-panel.ts): linked items go with it.
  const items = reviewItems({ proposal: stored.proposal, sources: stored.sources, hints: stored.hints });
  engine.check(stored.proposal.id, toggleSelection(items, new Set(['task-1', 'processed-1']), 'task-1', false));
  notify();
  assert.deepEqual(['task-1', 'processed-1'].map((id) => box(id).checked), [false, false], 'the open review shows the shared checks');
  assert.match(root.text, /Writes 0 items/u);
  // Checking the marker again there brings the task back; the review and what it applies agree.
  engine.check(stored.proposal.id, toggleSelection(items, new Set(), 'processed-1', true));
  notify();
  assert.deepEqual(['task-1', 'processed-1'].map((id) => box(id).checked), [true, true]);
  assert.match(root.text, /Also writes: Add task · Tasks/u);
  assert.match(root.text, /Writes 2 items/u);
  root.querySelectorAll('button').find((button) => button.dataset.tangrowAction === 'engine-apply')!.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual([...applied[0]!].sort(), ['processed-1', 'task-1']);
});

test('wiki review refreshes the diff after a manual edit and protects the edited block', async () => {
  const stored = proposal();
  stored.proposal.taskId = 'wiki-compile';
  stored.proposal.changes = [{ id: 'wiki', kind: 'update-managed-block', target: 'Resources/Wiki/Topic.md',
    reason: '', sources: [], confidence: 'high', content: 'Proposed synthesis' }];
  const { view, root, setNote, notify } = setup(true, stored);
  const block = formatManagedBlock('Previous synthesis');
  setNote(`# Topic\n\n${block}\n\nMy private note`);
  await view.onOpen();
  await settle();
  const checkbox = () => root.querySelector('input.tangrow-engine-check')!;
  assert.equal(checkbox().disabled, false);
  assert.match(root.text, /− Previous synthesis \+ Proposed synthesis/u);
  checkbox().checked = true;
  checkbox().dispatchEvent(new Event('change'));
  setNote(`# Topic\n\n${block.replace('Previous synthesis', 'Hand-edited synthesis')}\n\nMy private note`);
  notify();
  await settle();
  assert.equal(checkbox().disabled, true);
  assert.equal(checkbox().checked, false);
  assert.match(root.text, /− Hand-edited synthesis \+ Proposed synthesis/u);
  assert.doesNotMatch(root.text, /My private note/u);
  assert.ok(root.querySelectorAll('button').some((button) => button.text === 'Resources/Wiki/Topic.md'));
});

test('external proposals explain rejected changes in the shared review pane', async () => {
  const incoming = proposal();
  incoming.proposal = { ...incoming.proposal, taskId: 'external', source: 'external',
    dropped: [{ id: 'foreign', kind: 'set-property', reason: 'property-not-allowed' }] };
  incoming.usage = null;
  const { view, root } = setup(true, incoming);
  await view.onOpen();
  await settle();
  assert.match(root.text, /External proposal/u);
  assert.match(root.text, /Rejected changes foreign · Property is outside the collaboration contract/u);
  assert.doesNotMatch(root.text, /This run/u);
  assert.deepEqual(root.querySelectorAll('input.tangrow-engine-check').map((box) => box.dataset.changeId), ['journal', 'echo', 'prop']);
});

function taskProposal(): StoredProposal {
  const stored = proposal();
  stored.proposal.source = 'bot';
  stored.proposal.taskId = 'edit-task';
  stored.proposal.changes = ['A', 'B'].map((id, line) => ({
    id, line, kind: 'edit-task', target: JOURNAL, confidence: 'high', reason: '', sources: [],
    original: '- [ ] ' + id, replacement: '- [x] ' + id, edit: { kind: 'status', done: true }
  }));
  return stored;
}

test('manual task review: E and Edit open the same focused task without selecting or applying it', async () => {
  const { host, engine, root, view, applied, edits } = setup(true, taskProposal());
  const opened: string[] = [];
  host.editTaskDialog = (id, change) => { opened.push(id + '/' + change.id); };
  await view.onOpen();
  await settle();
  const boxes = root.querySelectorAll('input.tangrow-engine-check');
  assert.deepEqual(boxes.map(box => box.checked), [false, false]);
  assert.ok(root.querySelector('[data-tangrow-action="engine-apply"]')!.disabled);
  assert.match(root.text, /E to edit/u);
  const second = boxes[1]!;
  second.focus();
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
    key(second, 'e', extra);
  }
  key(root, 'e');
  key(root.querySelector('button.tangrow-engine-edit')!, 'e');
  await settle();
  assert.deepEqual(opened, []);
  key(second, 'E');
  key(second, 'e'); // A second key press while the button is busy must not open a second editor.
  await settle();
  assert.deepEqual(opened, ['p/B']);
  root.querySelectorAll('button.tangrow-engine-edit')[1]!.click();
  await settle();
  assert.deepEqual(opened, ['p/B', 'p/B']);
  engine.expired = () => true;
  key(second, 'e');
  await settle();
  assert.equal(opened.length, 2);
  assert.equal(engine.checkedItems('p'), undefined);
  assert.deepEqual([applied, edits], [[], []]);
});

test('task review offers E only on editable rows, including in mixed proposals', async () => {
  const stored = taskProposal();
  const change = stored.proposal.changes[1]!;
  assert.ok(change.kind === 'edit-task');
  stored.proposal.changes = [stored.proposal.changes[0]!, { ...change, briefConsent: 'day' },
    { ...change, id: 'C', relaySchedule: true }, { ...change, id: 'D', edit: { kind: 'link', path: 'Result.md' } }];
  const { host, root, view, engine } = setup(true, stored);
  const opened: string[] = [];
  await view.onOpen();
  await settle();
  assert.doesNotMatch(root.text, /E to edit/u, 'no task dialog is available');
  host.editTaskDialog = (_id, task) => { opened.push(task.id); };
  host.engine.taskDraft = 'p';
  view.render();
  assert.doesNotMatch(root.text, /E to edit/u, 'the task is already being edited');
  delete host.engine.taskDraft;
  view.render();
  assert.equal(root.querySelectorAll('button.tangrow-engine-edit').length, 1);
  const boxes = root.querySelectorAll('input.tangrow-engine-check');
  assert.deepEqual(boxes.map(box => box.getAttribute('aria-keyshortcuts')), ['E', null, null, null]);
  boxes[0]!.focus();
  assert.match(root.text, /E to edit/u);
  for (const box of boxes.slice(1)) {
    box.focus();
    assert.doesNotMatch(root.text, /E to edit/u);
    key(box, 'e');
  }
  await settle();
  assert.deepEqual(opened, []);
  engine.expired = () => true;
  view.render();
  assert.doesNotMatch(root.text, /E to edit/u);
  assert.equal(root.querySelector('button.tangrow-engine-edit'), null);
});

test('keyboard: J/K move between items, E edits, Esc closes the view and keeps the proposal', async () => {
  const { view, root, document, detached, notify, edits } = setup();
  await view.onOpen();
  await settle();
  key(root, 'j');
  const boxes = root.querySelectorAll('input.tangrow-engine-check');
  assert.equal(document.activeElement, boxes[0]);
  // Unrelated plugin refreshes leave the list, and the keyboard focus in it, alone.
  notify();
  assert.equal(root.querySelectorAll('input.tangrow-engine-check')[0], boxes[0]);
  key(boxes[0]!, 'j');
  assert.equal(document.activeElement, boxes[1]);
  key(boxes[1]!, 'k');
  assert.equal(document.activeElement, boxes[0]);
  // IME composition never triggers shortcuts.
  key(boxes[0]!, 'j', { isComposing: true });
  assert.equal(document.activeElement, boxes[0]);
  key(root, 'Escape');
  assert.equal(detached(), 1, 'Esc closes the pane; the proposal stays in the run records');
  key(boxes[0]!, 'e');
  const body = root.querySelector('textarea');
  assert.ok(body, 'the new note opens for editing');
  // Saving an edit notifies every view; while editing, the form and its buttons are not rebuilt under the click.
  const done = root.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === 'Done');
  notify();
  assert.equal(root.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === 'Done'), done);
  // Closing the pane while the field still has focus keeps what was typed.
  body.value = '# Typed\n';
  body.focus();
  await view.onClose();
  assert.deepEqual(edits, [['journal', { body: '# Typed\n' }]]);
});

test('review distinguishes unknown and zero token counts and refreshes when usage is cleared', async () => {
  const { view, root, setUsage } = setup();
  await view.onOpen();
  await settle();
  setUsage({ input: 0, output: 0, inputReported: false, costUsd: 0.00123 }, {
    runs: 2, input: 12, output: 0, costUsd: 0.00123, unknownRuns: 1
  });
  assert.match(root.text, /This run · Unknown in, 0 out tokens/u);
  assert.match(root.text, /This month · 12\+ tokens/u);
  assert.match(root.text, /Reported cost · USD 0\.00123/u);

  setUsage(null, { runs: 0, input: null, output: null, costUsd: null, unknownRuns: 0 });
  assert.match(root.text, /This run · Unknown usage/u);
  assert.match(root.text, /This month · No runs/u);
  assert.doesNotMatch(root.text, /Reported cost/u);
  assert.ok(root.querySelectorAll('input.tangrow-engine-check').length, 'the proposal remains in the review');
});

test('renewing brief consent hides paused history without removing undo for completed edits', async () => {
  const { engine, root, view, notify } = setup();
  const runtime = engine as unknown as EngineReviewHost['engine'];
  let grant = 'first';
  runtime.taskScope = taskReview(runtime, {} as EngineHost, (_, consent) => !consent || consent === grant);
  await engine.apply('p', new Set(['journal', 'echo']));
  const { record } = engine.changeSet()!;
  record.taskId = 'edit-task';
  record.changes = ['journal', 'echo'].map((id, line) => ({
    id, line, target: JOURNAL, kind: 'edit-task', reason: 'Schedule', sources: [], confidence: 'high',
    briefConsent: 'first', original: '- [ ] Plan', replacement: '- [ ] Plan ⏳ 2026-12-09',
    edit: { kind: 'date', marker: '⏳', date: '2026-12-09' }
  }));
  await view.onOpen();
  await settle();
  const row = () => root.querySelector('.tangrow-engine-history-row');
  assert.match(row()!.text, /Paused · 1/u);
  grant = 'other';
  notify();
  assert.match(row()!.text, /Written · 1/u);
  assert.doesNotMatch(row()!.text, /Paused/u);
  assert.ok(row()!.querySelector('[aria-label="Undo these changes"]'));
  record.items.journal = { status: 'paused', pause: 'conflict' };
  notify();
  assert.ok(!row());
  grant = 'first';
  notify();
  assert.match(row()!.text, /Paused · 2/u);
  await view.onClose();
});

test('applying shows done and paused items with "Undo these changes"', async () => {
  const { view, root, applied } = setup();
  await view.onOpen();
  await settle();
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied.map((set) => [...set].sort()), [['echo', 'journal']]);
  assert.match(root.text, /Applied 1, paused 1\./u);
  assert.match(root.text, /Append to section · 2026-12-09 — The note changed after the proposal was made\./u);
  assert.equal(notices.at(-1), 'Applied 1, paused 1.');
  const undo = root.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === 'Undo these changes');
  assert.ok(undo);
  undo.click();
  await settle();
  assert.match(root.text, /Undone · 2/u);
});

test('a new read-only result clears the last apply and its unnamed undo, while undo stays under recent changes (#115)', async () => {
  const { view, root, notify, arrive } = setup();
  await view.onOpen();
  await settle();
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  const outcome = () => root.querySelector('.tangrow-engine-outcome');
  const historyUndo = () => root.querySelectorAll('.tangrow-engine-section').flatMap((section) => section.querySelectorAll('.tangrow-engine-undo'));
  // Right after applying, the queue is empty: the result and its undo stay, also across unrelated redraws.
  notify();
  await settle();
  assert.match(outcome()?.text ?? '', /Applied 1, paused 1\./u);
  assert.ok(outcome()!.querySelectorAll('button').some((button) => button.getAttribute('aria-label') === 'Undo these changes'));

  // A read-only task finishes and its result is picked on its own, then opened again by the same id.
  arrive({ proposal: { id: 'r', taskId: 'project-brief', taskVersion: 1, createdAt: new Date().toISOString(), revisions: {}, dropped: [], changes: [] },
    sources: [], usage: { input: 10, output: 5 }, report: { sections: [{ id: 'status', items: [{ text: 'On track', notes: [] }] }] } } as unknown as StoredProposal);
  await settle();
  assert.match(root.text, /Read-only result/u);
  assert.equal(outcome(), null);
  assert.doesNotMatch(root.text, /Applied 1/u);
  await view.setState({ proposal: 'r' }, {} as never);
  await settle();
  assert.equal(outcome(), null);
  // The applied change set can still be undone where it is named, under recent changes.
  assert.equal(historyUndo().length, 1);
});

test('without access the review stays readable but apply asks for activation', async () => {
  const { view, root, applied } = setup(false);
  await view.onOpen();
  await settle();
  assert.match(root.text, /Activate Tangrow to apply proposals\. Undo and recovery stay available\./u);
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, []);
});

test('a rejected edit stops "Apply checked" instead of writing the original content, until the edit is fixed', async () => {
  const stored = proposal();
  stored.proposal.changes = stored.proposal.changes.slice(0, 1);
  const { view, root, engine, applied, edits } = setup(true, stored);
  // The runtime rejects an unsafe title before changing anything (src/engine/runtime.ts renamedTarget).
  engine.edit = async (_id: string, change: string, patch: unknown) => {
    if ((patch as { title?: string }).title?.includes('/')) throw new Error('Use a title without / \\ : * ? " < > | # ^ [ ].');
    edits.push([change, patch]);
  };
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  assert.ok(title, 'the new note opens for editing');
  // Pressing "Apply checked" leaves the field first; its change event saves the invalid title.
  title.value = 'A/B';
  title.dispatchEvent(new Event('change'));
  const apply = () => root.querySelector('[data-tangrow-action="engine-apply"]')!;
  apply().click();
  await settle();
  assert.deepEqual(applied, [], 'nothing is written while the edit is rejected');
  assert.equal(notices.at(-2), 'Use a title without / \\ : * ? " < > | # ^ [ ].');
  assert.equal(root.querySelector('input.tangrow-engine-title-input'), title, 'the edit stays open to fix');
  // Fixed, the edit saves and applying goes ahead with it.
  title.value = 'Today';
  title.dispatchEvent(new Event('change'));
  apply().click();
  await settle();
  assert.deepEqual(edits, [['journal', { title: 'Today' }]]);
  assert.deepEqual(applied.map((set) => [...set]), [['journal']]);
});

test('a rejected edit still stops "Apply checked" after the editor closes or another proposal opens, and reopens it to fix', async () => {
  const stored = proposal();
  stored.proposal.changes = stored.proposal.changes.slice(0, 1);
  const { view, root, engine, applied, edits } = setup(true, stored);
  engine.edit = async (_id: string, change: string, patch: unknown) => {
    if ((patch as { title?: string }).title?.includes('/')) throw new Error('Use a title without / \\ : * ? " < > | # ^ [ ].');
    edits.push([change, patch]);
  };
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  title.value = 'A/B';
  title.dispatchEvent(new Event('change'));
  await settle();
  key(title, 'Escape');
  await settle();
  assert.equal(root.querySelector('input.tangrow-engine-title-input'), null, 'Escape closed the editor');
  // Another proposal opening in this pane (a background task finishing) and coming back keeps the rejection.
  await view.setState({ proposal: 'other' }, {} as never);
  await view.setState({ proposal: stored.proposal.id }, {} as never);
  await settle();
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, [], 'the original title is not written behind the rejected edit');
  assert.ok(notices.includes('Use a title without / \\ : * ? " < > | # ^ [ ].'));
  const reopened = root.querySelector('input.tangrow-engine-title-input');
  assert.ok(reopened, 'the change opens again so the title can be fixed');
  reopened.value = 'Today';
  reopened.dispatchEvent(new Event('change'));
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(edits, [['journal', { title: 'Today' }]]);
  assert.deepEqual(applied.map((set) => [...set]), [['journal']]);
});

test('after Apply reopens a rejected edit, Escape keeps it rejected and only Done gives it up (#141)', async () => {
  const stored = proposal();
  stored.proposal.changes = stored.proposal.changes.slice(0, 1);
  const { view, root, engine, applied, edits } = setup(true, stored);
  engine.edit = async (_id: string, change: string, patch: unknown) => {
    if ((patch as { title?: string }).title?.includes('/')) throw new Error('bad title');
    edits.push([change, patch]);
  };
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  title.value = 'A/B';
  title.dispatchEvent(new Event('change'));
  await settle();
  key(title, 'Escape');
  await settle();
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, []);
  assert.equal(notices.at(-1), 'Fix this change, or choose Done to keep its saved content.');
  // Escape only closes the editor: applying again is still refused and the change reopens.
  key(root.querySelector('input.tangrow-engine-title-input')!, 'Escape');
  await settle();
  assert.equal(root.querySelector('input.tangrow-engine-title-input'), null, 'Escape closed the editor');
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, [], 'Escape does not give up the rejected edit');
  assert.ok(root.querySelector('input.tangrow-engine-title-input'), 'the change opens again');
  // Done is the explicit choice to keep the saved content.
  root.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === 'Done')!.click();
  await settle();
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(edits, [], 'the rejected title was never saved');
  assert.deepEqual(applied.map((set) => [...set]), [['journal']]);
});

test('when Apply is refused with the editor still open, Escape there does not give the rejection up either (#141)', async () => {
  const stored = proposal();
  stored.proposal.changes = stored.proposal.changes.slice(0, 1);
  const { view, root, engine, applied } = setup(true, stored);
  engine.edit = async (_id: string, _change: string, patch: unknown) => {
    if ((patch as { title?: string }).title?.includes('/')) throw new Error('bad title');
  };
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  title.value = 'C10/A';
  title.dispatchEvent(new Event('change'));
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, []);
  const field = root.querySelector('input.tangrow-engine-title-input')!;
  field.focus();
  key(field, 'Escape');
  await settle();
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, [], 'the original title is not written after Escape');
  assert.ok(root.querySelector('input.tangrow-engine-title-input'), 'the change opens again to fix');
});

test('after the conversation refused to apply a rejected edit, Done in the review keeps the saved content (#144)', async () => {
  const stored = proposal();
  stored.proposal.changes = stored.proposal.changes.slice(0, 1);
  const { view, root, engine, applied } = setup(true, stored);
  engine.edit = async (_id: string, _change: string, patch: unknown) => {
    if ((patch as { title?: string }).title?.includes('/')) throw new Error('bad title');
  };
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  title.value = 'C11/G';
  title.dispatchEvent(new Event('change'));
  await settle();
  // Done before any apply was refused keeps the rejection: a typo is not slipped through.
  root.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === 'Done')!.click();
  await settle();
  assert.equal(engine.editRejection('p', 'journal') !== undefined, true, 'Done right after the rejection keeps it');
  // The conversation's "Apply checked" is refused by the runtime, which marks the rejection as refused.
  assert.deepEqual(engine.refusedEdits('p', ['journal']), ['journal']);
  // Back in the review, Done (with the editor reopened by the user) keeps the saved content.
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  root.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === 'Done')!.click();
  await settle();
  assert.equal(engine.editRejection('p', 'journal'), undefined);
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied.map((set) => [...set]), [['journal']]);
});

test('a proposal applied in the conversation while its change is being edited leaves the review at once (#145)', async () => {
  const { view, root, vanish } = setup();
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  assert.ok(root.querySelector('input.tangrow-engine-title-input'));
  vanish();
  await settle();
  assert.equal(root.querySelector('input.tangrow-engine-title-input'), null, 'the editor of the gone proposal closed');
  assert.equal(root.querySelector('[data-tangrow-action="engine-apply"]'), null, 'nothing is left to apply');
});

test('an edit saving into a proposal that is still there keeps the editor open', async () => {
  const { view, root, notify } = setup();
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  notify();
  await settle();
  assert.equal(root.querySelector('input.tangrow-engine-title-input'), title);
});

test('a saved title shows the renamed heading in the open body field, unless the body was already edited (#146)', async () => {
  const stored = proposal();
  stored.proposal.changes = stored.proposal.changes.slice(0, 1);
  const { view, root, engine } = setup(true, stored);
  const renamed = structuredClone(stored);
  Object.assign(renamed.proposal.changes[0]!, { target: 'Journal/Better.md', body: '# Better\n' });
  engine.proposal = () => structuredClone(renamed);
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  const body = root.querySelector('textarea')!;
  assert.equal(body.value, '# Today\n');
  title.value = 'Better';
  title.dispatchEvent(new Event('change'));
  await settle();
  assert.equal(body.value, '# Better\n', 'the heading the engine renamed shows in the field');
  // Paragraphs typed while the title saves stay; only the heading line follows.
  Object.assign(renamed.proposal.changes[0]!, { target: 'Journal/Best.md', body: '# Best\n' });
  body.value = '# Better\nMy paragraph.\n';
  title.value = 'Best';
  title.dispatchEvent(new Event('change'));
  await settle();
  assert.equal(body.value, '# Best\nMy paragraph.\n');
  // A heading line the user changed stays.
  body.value = '# Mine\n';
  title.value = 'Better again';
  title.dispatchEvent(new Event('change'));
  await settle();
  assert.equal(body.value, '# Mine\n');
});

test('a body edited before the title changes keeps the renamed heading when both are saved together (#146)', async () => {
  const stored = proposal();
  stored.proposal.changes = stored.proposal.changes.slice(0, 1);
  const { view, root, engine, edits, applied } = setup(true, stored);
  const renamed = structuredClone(stored);
  Object.assign(renamed.proposal.changes[0]!, { target: 'Journal/Better.md', body: '# Better\n' });
  let titled = false;
  engine.proposal = () => structuredClone(titled ? renamed : stored);
  engine.edit = async (_id: string, change: string, patch: unknown) => {
    // The runtime takes a title at once and renames the generated heading.
    if ((patch as { title?: string }).title) titled = true;
    edits.push([change, patch]);
  };
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  const body = root.querySelector('textarea')!;
  // Neither field has been left yet: another proposal opening in the pane saves both, title first.
  body.value = '# Today\nMy paragraph.\n';
  title.value = 'Better';
  await view.setState({ proposal: 'other' }, {} as never);
  await settle();
  assert.deepEqual(edits, [['journal', { title: 'Better' }], ['journal', { body: '# Better\nMy paragraph.\n' }]]);
  assert.equal(applied.length, 0);
});

test('a CRLF body still shows the renamed heading in the field, which reports LF (#146)', async () => {
  const stored = proposal();
  stored.proposal.changes = stored.proposal.changes.slice(0, 1);
  Object.assign(stored.proposal.changes[0]!, { body: '# Today\r\nText.\r\n' });
  const { view, root, engine } = setup(true, stored);
  const renamed = structuredClone(stored);
  Object.assign(renamed.proposal.changes[0]!, { target: 'Journal/Better.md', body: '# Better\r\nText.\r\n' });
  let titled = false;
  engine.proposal = () => structuredClone(titled ? renamed : stored);
  engine.edit = async (_id: string, _change: string, patch: unknown) => { if ((patch as { title?: string }).title) titled = true; };
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  const body = root.querySelector('textarea')!;
  body.value = '# Today\nText.\n';
  title.value = 'Better';
  title.dispatchEvent(new Event('change'));
  await settle();
  assert.equal(body.value, '# Better\nText.\n');
});

test('checks changed in the conversation while a change is edited stop this page from applying what it does not show (#147)', async () => {
  const { view, root, engine, applied, notify } = setup();
  await view.onOpen();
  await settle();
  const shown = () => root.querySelectorAll('input.tangrow-engine-check').filter((box) => box.checked).map((box) => box.dataset.changeId).sort();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const before = shown();
  // The conversation checks something else; the page waits to redraw while the change is edited.
  engine.check('p', new Set(['prop']));
  notify();
  await settle();
  assert.deepEqual(shown(), before, 'the page was not redrawn meanwhile');
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, [], 'nothing the page did not show is written');
  assert.equal(notices.at(-1), 'This proposal changed elsewhere. Check the items again, then apply.');
  assert.deepEqual(shown(), ['prop'], 'the page now shows the shared checks');
  // Checked again as shown, applying goes ahead.
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied.map((set) => [...set]), [['prop']]);
});

test('part of the proposal applied in the conversation while a change is edited stops this page from applying (#147)', async () => {
  const stored = proposal();
  const take = { ...structuredClone(stored.proposal.changes[0]!), id: 'take', target: 'Cards/C12 Take.md', objectId: 't' };
  stored.proposal.changes = [{ ...stored.proposal.changes[0]!, id: 'skip', target: 'Cards/C12 Skip.md' }, take];
  const { view, root, engine, applied, arrive } = setup(true, stored);
  await view.onOpen();
  await settle();
  // Unchecks "skip" and edits it, as in the report.
  const skip = () => root.querySelectorAll('input.tangrow-engine-check').find((box) => box.dataset.changeId === 'skip')!;
  skip().checked = false;
  skip().dispatchEvent(new Event('change'));
  await settle();
  assert.equal(skip().checked, false);
  key(skip(), 'e');
  assert.ok(root.querySelector('input.tangrow-engine-title-input'));
  // The conversation applies "take"; what is left starts again from the defaults, so "skip" is checked there.
  const rest = structuredClone(stored);
  rest.proposal.changes = [stored.proposal.changes[0]!];
  engine.check('p', new Set(['skip']));
  arrive(rest);
  await settle();
  assert.ok(root.querySelector('input.tangrow-engine-title-input'), 'the edited change is still there, so the editor stays');
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, [], 'the card the page showed unchecked is not written');
  assert.equal(notices.at(-1), 'This proposal changed elsewhere. Check the items again, then apply.');
  assert.equal(skip().checked, true, 'the page now shows what applying would write');
});

test('content changed elsewhere while a change is edited stops applying, while edits made here do not (#147)', async () => {
  const { view, root, engine, applied, arrive } = setup();
  const live = proposal();
  // The runtime takes an edit at once; here it updates the shared proposal the same way.
  engine.edit = async (_id: string, change: string, patch: unknown) => {
    const edited = structuredClone(live);
    const target = edited.proposal.changes.find((item) => item.id === change)!;
    if ((patch as { body?: string }).body !== undefined && target.kind === 'create-note') target.body = (patch as { body: string }).body;
    Object.assign(live, edited);
    arrive(edited);
  };
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const body = root.querySelector('textarea')!;
  body.value = '# Mine\n';
  body.dispatchEvent(new Event('change'));
  await settle();
  // Another window changes the text of a checked item meanwhile.
  const other = structuredClone(live);
  const echo = other.proposal.changes.find((item) => item.id === 'echo')!;
  if (echo.kind === 'append-section') echo.text = 'Changed in another window.';
  Object.assign(live, other);
  arrive(other);
  await settle();
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, [], 'what the page did not show is not written');
  assert.equal(notices.at(-1), 'This proposal changed elsewhere. Check the items again, then apply.');
  // Drawn again, applying goes ahead.
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.equal(applied.length, 1);
});

test('an edit made on this page does not count as a change elsewhere (#147)', async () => {
  const { view, root, engine, applied, arrive } = setup();
  const live = proposal();
  engine.edit = async (_id: string, change: string, patch: unknown) => {
    const edited = structuredClone(live);
    const target = edited.proposal.changes.find((item) => item.id === change)!;
    if ((patch as { body?: string }).body !== undefined && target.kind === 'create-note') target.body = (patch as { body: string }).body;
    Object.assign(live, edited);
    arrive(edited);
  };
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const body = root.querySelector('textarea')!;
  body.value = '# Mine\n';
  body.dispatchEvent(new Event('change'));
  await settle();
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.equal(applied.length, 1);
});

for (const what of ['checks', 'content'] as const) {
  test(`${what} changed while Apply waits for a save are not applied without asking again (#151)`, async () => {
    const { view, root, engine, applied, arrive, notify } = setup();
    await view.onOpen();
    await settle();
    engine.check('p', new Set(['journal']));
    notify();
    await settle();
    let release = (): void => {};
    engine.whenIdle = () => new Promise<void>((resolve) => { release = resolve; });
    root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
    await settle();
    // No editor is open, so the page redraws with the new state while the click is still waiting.
    if (what === 'checks') { engine.check('p', new Set(['prop'])); notify(); }
    else {
      const other = proposal();
      const journal = other.proposal.changes.find((item) => item.id === 'journal')!;
      if (journal.kind === 'create-note') journal.body = '# Changed in another window\n';
      arrive(other);
    }
    await settle();
    release();
    await settle();
    assert.deepEqual(applied, [], 'the click confirmed something else');
    assert.equal(notices.at(-1), 'This proposal changed elsewhere. Check the items again, then apply.');
    engine.whenIdle = async () => {};
    root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
    await settle();
    assert.deepEqual(applied.map((set) => [...set]), [[what === 'checks' ? 'prop' : 'journal']]);
  });
}

for (const leave of ['apply', 'close'] as const) {
  for (const kind of ['body', 'text'] as const) {
    test(`an older window does not put its saved ${kind} back over a newer edit on ${leave} (#152)`, async () => {
      const id = kind === 'body' ? 'journal' : 'echo';
      const { view, root, engine, applied, arrive } = setup();
      const live = proposal();
      const write = (value: string): void => {
        const target = live.proposal.changes.find((item) => item.id === id)!;
        if (target.kind === 'create-note') target.body = value;
        else if (target.kind === 'append-section') target.text = value;
        arrive(structuredClone(live));
      };
      const saved: string[] = [];
      engine.edit = async (_id: string, _change: string, patch: unknown) => {
        const value = (patch as Record<string, string>)[kind]!;
        saved.push(value);
        write(value);
      };
      await view.onOpen();
      await settle();
      key(root.querySelectorAll('input.tangrow-engine-check').find((box) => box.dataset.changeId === id)!, 'e');
      const field = root.querySelector('textarea')!;
      field.value = 'Earlier.';
      field.dispatchEvent(new Event('change'));
      await settle();
      write('Later.');
      await settle();
      if (leave === 'apply') root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
      else await view.onClose();
      await settle();
      assert.deepEqual(saved, ['Earlier.'], 'nothing new was typed here, so nothing is saved again');
      assert.deepEqual(applied, []);
    });
  }
}

test('a change that could not be saved says Done applies it as edited (#149)', async () => {
  const stored = proposal();
  stored.proposal.changes = stored.proposal.changes.slice(0, 1);
  const { view, root, engine, applied } = setup(true, stored);
  engine.edit = async () => { throw new Error('Simulated settings write failure'); };
  engine.editUnsaved = () => true;
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const title = root.querySelector('input.tangrow-engine-title-input')!;
  title.value = 'C12 Failed';
  title.dispatchEvent(new Event('change'));
  await settle();
  root.querySelector('[data-tangrow-action="engine-apply"]')!.click();
  await settle();
  assert.deepEqual(applied, []);
  assert.equal(notices.at(-1), 'This change could not be saved. Choose Done to apply it as edited, or edit it again.');
});

test('opening another proposal while a field has focus keeps what was typed', async () => {
  const { view, root, edits } = setup();
  await view.onOpen();
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const body = root.querySelector('textarea')!;
  body.value = '# Typed\n';
  body.focus();
  // A task finishing in the background opens its own proposal in this pane (src/main.ts openEngineReview).
  await view.setState({ proposal: 'other' }, {} as never);
  assert.deepEqual(edits, [['journal', { body: '# Typed\n' }]]);
});

async function memoryReview() {
  const review = setup();
  const { engine } = review;
  await engine.apply('p', new Set(['journal']));
  const entry = engine.changeSet()!;
  entry.source = 'bot';
  entry.record.taskId = 'update-bot-memory';
  const target = 'Support/Bot memory.md';
  entry.record.changes = [{ id: 'journal', kind: 'update-bot-memory', target, sources: [], confidence: 'high',
    reason: 'Local', grant: 'initial', section: 'Your rules', line: 1, original: '- Private', replacement: '- Edited',
    ending: '\n', prefix: false }];
  return { ...review, entry, target };
}

for (const state of ['undone', 'expired', 'pruned']) {
  test('shared memory undo during proposal editing follows a receipt that is ' + state, async () => {
    const { engine, root, view, notify, arrive, entry, target } = await memoryReview();
    let undoCalls = 0;
    Object.assign(engine, { memoryUndoTarget: () => target });
    engine.undo = async () => { undoCalls++; return { undone: [], skipped: [] }; };
    await view.onOpen();
    arrive(proposal());
    await settle();
    key(root.querySelector('input.tangrow-engine-check')!, 'e');
    const editor = root.querySelector('textarea')!;
    editor.value = '# Pending draft';
    editor.focus();
    const undo = () => root.querySelector('.tangrow-engine-undo');
    const stale = undo()!;
    assert.ok(stale);
    notify();
    assert.equal(undo(), stale);
    if (state === 'undone') entry.record.state = 'undone';
    if (state === 'expired') engine.undoable = () => false;
    if (state === 'pruned') {
      engine.changeSet = () => undefined;
      engine.changeSets = () => [];
    }
    stale.click();
    await settle();
    assert.equal(undoCalls, 0);
    notify();
    assert.ok(!undo());
    assert.equal(root.querySelector('textarea'), editor);
    assert.equal(editor.ownerDocument.activeElement, editor);
    assert.equal(editor.value, '# Pending draft');
    if (state === 'undone') assert.match(root.text, /Undone/);
    if (state === 'pruned') assert.ok(!root.querySelector('.tangrow-engine-history-row'));
    stale.click();
    await settle();
    assert.equal(undoCalls, 0);
    await view.onClose();
  });
}

test('shared review updates memory access during another edit and retires stale undo buttons', async () => {
  const { engine, root, view, notify, arrive, entry, target } = await memoryReview();
  let grant: string | undefined = 'initial';
  let excluded = false;
  Object.assign(engine, { memoryUndoTarget: () => grant && !excluded ? target : undefined });
  await view.onOpen();
  await settle();
  const row = () => root.querySelector('.tangrow-engine-history-row')!;
  const undo = () => row().querySelector('[aria-label="Undo these changes"]');
  assert.ok(undo());
  grant = undefined;
  notify();
  assert.ok(!undo());
  assert.doesNotMatch(row().text, /Support|Private|Edited|Activate/);
  grant = 'renewed';
  excluded = true;
  notify();
  assert.ok(!undo());
  excluded = false;
  notify();
  assert.ok(undo());
  arrive(proposal());
  await settle();
  key(root.querySelector('input.tangrow-engine-check')!, 'e');
  const editor = root.querySelector('textarea')!;
  editor.value = '# Still typing';
  editor.focus();
  const stale = undo()!;
  grant = undefined;
  notify();
  assert.ok(!undo());
  assert.equal(root.querySelector('textarea'), editor);
  assert.equal(editor.ownerDocument.activeElement, editor);
  assert.equal(editor.value, '# Still typing');
  assert.doesNotMatch(row().text, /Support|Private|Edited/);
  grant = 'again';
  notify();
  assert.ok(undo());
  assert.notEqual(undo(), stale);
  stale.click();
  await settle();
  assert.equal(entry.record.state, 'applied');
  assert.equal(root.querySelector('textarea'), editor);
  undo()!.click();
  await settle();
  assert.equal(entry.record.state, 'undone');
  await view.onClose();
});
