import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { translate } from '../src/i18n';
import { singleTab } from '../src/bot/view/tab';
import { registerTab } from '../src/bot/view';
import { watchStatusBar } from '../src/bot/view/panel';
import type { ViewHost } from '../src/bot/host';
import { createBot, type Bot } from '../src/bot/entry';
import { memoryPage } from '../src/bot/view/memory';
import { sourceDate } from '../src/bot/memory';
import { sections } from '../src/engine/memory-patch';
import { ViewElement } from './fixtures/bot-view';
import { distinctFolders } from '../src/bot/setup';
import { registerLabels } from '../src/bot/view/labels';
import labels from '../src/locales/bot.zh-CN.json';

test('Bot controls clear the status bar in their own window', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const root = styles.match(/\.workspace-leaf-content \.view-content\.tangrow-bot-view\s*\{([^}]+)\}/u);
  assert.match(root?.[1] ?? '', /padding-bottom:\s*max\(var\(--safe-area-inset-bottom, 0px\), var\(--status-bar-scroll-padding, var\(--tangrow-status-bar-height, 0px\)\)\)/u);
});

test('the Bot input grows with wrapped text from one to four lines and then scrolls inside', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const input = styles.match(/\.tangrow-bot-view \.tangrow-bot-input textarea\s*\{([^}]+)\}/u)?.[1] ?? '';
  assert.match(input, /field-sizing:\s*content;/u);
  assert.match(input, /min-height:\s*calc\(1lh \+ 8px\)/u);
  assert.match(input, /max-height:\s*calc\(4lh \+ 8px\)/u);
  assert.match(input, /overflow-y:\s*auto;/u);
});

test('repeated commands share an opening leaf and reveal it wherever the user moved it', async () => {
  let created = 0;
  let revealed = 0;
  let leaf: { side: string } | undefined;
  const open = singleTab({
    existing: () => leaf,
    create: async () => { created++; await Promise.resolve(); return leaf = { side: 'right' }; },
    reveal: async item => { assert.equal(item, leaf); revealed++; }
  });
  const [first, second] = await Promise.all([open(), open()]);
  assert.equal(first, second);
  assert.equal(created, 1);
  first.side = 'left';
  assert.equal((await open()).side, 'left');
  assert.equal(created, 1);
  assert.equal(revealed, 2);
  leaf = undefined;
  assert.notEqual(await open(), first);
  assert.equal(created, 2);
});

test('a failed view creation releases the next command', async () => {
  let attempted = false;
  const open = singleTab({
    existing: () => undefined,
    create: async () => { if (attempted) return 1; attempted = true; throw new Error('interrupted'); },
    reveal: async () => {}
  });
  await assert.rejects(open(), /interrupted/);
  assert.equal(await open(), 1);
});

test('plugin unload leaves workspace placement to Obsidian and ignores stale open requests', async () => {
  const calls: string[] = [];
  const host = {
    ItemView: class {}, registerIcon() {}, registerView() {}, language: () => 'en',
    leaves: () => [{ detach: () => calls.push('detach') }],
    reveal: async () => { calls.push('reveal'); }
  } as unknown as ViewHost;
  const tab = registerTab(host, {} as Bot);
  tab.dispose();
  await tab.open();
  assert.deepEqual(calls, []);
});

test('the desktop menu opens pending assignments using only their current decision count', async () => {
  const { ViewElement } = await import('./fixtures/bot-view');
  const bar = new ViewElement();
  Object.assign(bar, { querySelector: (selector: string) => bar.querySelectorAll(selector)[0] });
  const delegate = Object.assign(new EventTarget(), { count: 2, unread: 7 });
  const briefs = Object.assign(new EventTarget(), { started: true, active: true, unread: true });
  const bot = { established: true, delegate, briefs } as unknown as Bot;
  const opened: string[] = [];
  let items: Parameters<NonNullable<ViewHost['menu']>>[1] = [];
  let view: unknown;
  let language = 'en';
  let changed: (() => void) | undefined;
  const icons = new Map<string, string>();
  const host = {
    ItemView: class {}, language: () => language,
    registerIcon(id: string, svg: string) { icons.set(id, svg); },
    setIcon(el: HTMLElement, id: string) { el.setAttribute('data-icon', id); },
    subscribe(listener: () => void) { changed = listener; return () => { changed = undefined; }; },
    registerView(_: string, create: () => object) {
      view = Object.assign(create(), { panel: { openDecisions() { opened.push('assigned'); }, openResults() { opened.push('results'); } } });
    },
    leaves: () => [{ view }], reveal: async () => {},
    status: () => bar, menu(_: unknown, actions: typeof items) { items = actions; }
  } as unknown as ViewHost;
  const tab = registerTab(host, bot);
  briefs.dispatchEvent(new Event('change'));
  const button = bar.querySelectorAll('button')[0]! as ViewElement & { title: string };
  const badge = bar.querySelectorAll('.tangrow-bot-decisions')[0]!;
  assert.equal(tab.icon, 'tangrow-bot-candy');
  assert.match(icons.get(tab.icon)!, /stroke="currentColor"/);
  assert.equal((view as { getIcon(): string }).getIcon(), tab.icon);
  assert.equal(button.attributes['data-icon'], tab.icon);
  assert.equal(badge.textContent, '2');
  assert.equal(button.attributes['aria-label'], 'Open Bot · Waiting for my decision · 2');
  language = 'zh-CN';
  changed!();
  assert.equal(button.attributes['aria-label'], translate('zh-CN', 'Open Bot') + ' · ' + translate('zh-CN', 'Waiting for my decision · {count}', { count: 2 }));
  language = 'en';
  changed!();
  button.click();
  assert.deepEqual(items.map(i => i.label), ['Waiting for my decision · 2', 'Open Bot', 'Results', 'Pause proactive help']);
  const stale = items[0]!;
  stale.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, ['assigned']);
  briefs.active = false;
  briefs.dispatchEvent(new Event('change'));
  assert.equal(button.title, 'Open Bot · Proactive help paused · Waiting for my decision · 2');
  assert.equal(button.attributes['aria-label'], button.title);
  assert.equal(badge.textContent, '2');
  language = 'zh-CN';
  changed!();
  assert.equal(button.title, '\u6253\u5f00\u7cd6\u679c · \u4e3b\u52a8\u5e2e\u5fd9\u5df2\u6682\u505c · \u7b49\u6211\u51b3\u5b9a · 2');
  assert.equal(button.attributes['aria-label'], button.title);
  delegate.count = 0;
  delegate.dispatchEvent(new Event('change'));
  assert.equal(badge.textContent, '');
  assert.equal(button.title, '\u6253\u5f00\u7cd6\u679c · \u4e3b\u52a8\u5e2e\u5fd9\u5df2\u6682\u505c');
  assert.equal(button.attributes['aria-label'], button.title);
  language = 'en';
  changed!();
  assert.equal(button.title, 'Open Bot · Proactive help paused');
  button.click();
  assert.deepEqual(items.map(i => i.label), ['Open Bot', 'Results', 'Resume proactive help']);
  stale.run();
  items[1]!.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, ['assigned', 'results']);
  briefs.active = true;
  briefs.dispatchEvent(new Event('change'));
  assert.equal(button.title, 'Open Bot');
  assert.equal(button.attributes['aria-label'], button.title);
  tab.dispose();
  assert.equal(changed, undefined);
});

test('status bar observation follows a migrated view until close, including a window with no bar', () => {
  let moved: (() => void) | undefined;
  const root = {
    onWindowMigrated(callback: () => void) {
      moved = callback;
      return () => { moved = undefined; };
    }
  } as unknown as HTMLElement;
  const events: string[] = [];
  let bar = 'left';
  const observe = () => {
    const name = bar;
    events.push('visit ' + name);
    if (!name) return;
    return { disconnect: () => events.push('stop ' + name) } as unknown as ResizeObserver;
  };
  const stop = watchStatusBar(root, observe);
  bar = '';
  moved!();
  bar = 'right';
  moved!();
  stop();
  assert.equal(moved, undefined);
  assert.deepEqual(events, ['visit left', 'stop left', 'visit ', 'visit right', 'stop right']);
  watchStatusBar({} as HTMLElement, observe)();
  assert.deepEqual(events.slice(-2), ['visit right', 'stop right']);
});

test('overlapping selections count a nested note only once', () => {
  assert.deepEqual(distinctFolders(['Work/Notes', 'Work', 'Workshop', 'Work']), ['Work', 'Workshop']);
});

async function projectMemoryView(options: {
  linked: boolean; synced?: boolean; restore?: string; day?: string;
  result?: boolean | 'retained' | 'check';
}) {
  const path = 'Support/Bot memory.md';
  const file = {};
  const access = { version: 1, questions: true, memory: true, log: true, folders: [],
    connection: 'local', recipient: 'local', model: 'test', memoryGrant: crypto.randomUUID() };
  const bot = createBot({
    vaultId: () => 'test', databases: () => undefined, today: () => '2026-12-26',
    loadLocal: key => key === 'tangrow-bot-v1' ? access : null, saveLocal: () => assert.fail(),
    connections: () => [], index: () => assert.fail(), note: () => null, read: async () => assert.fail()
  })!;
  const calls: boolean[] = [];
  const state = { ...options, allowed: true, reads: 0, confirmations: 0, title: 'Project · Atlas', revision: 'v1', project: {} };
  const active = () => state.allowed;
  bot.memory.scope = () => ({ path, grant: access.memoryGrant, active,
    inspect: () => active() ? { file, revision: state.revision } : undefined });
  bot.memory.page = async day => {
    state.reads++;
    const { title, project } = state;
    return {
      path, exists: true, groups: sections('## ' + title + '\n- Outline (You said · 2026-12-26)\n'),
      dateUnavailable: false, recordedOn: (section, raw) => !!day && sourceDate(section, raw) === day,
      receipts: [], history: () => [], preview: () => undefined, undo: async () => assert.fail(), authorized: active,
      batchLimit: 1, failures: () => [], retry: async () => assert.fail(), previewMany: () => undefined,
      unconfirmed: new Map(state.linked ? [] : [[title, { path: 'Work/Atlas.md', synced: true,
        confirm: async () => { state.confirmations++; return true; } }]]),
      disconnects: new Map([[title, {
        linked: state.linked, synced: state.synced ?? true, restore: state.restore,
        sameProject: () => project === state.project,
        disconnect: async (restore: boolean) => {
          calls.push(restore);
          const result = state.result ?? true;
          if (result === true || result === 'retained') state.linked = false;
          if (result === true && restore) state.restore = undefined;
          return result;
        }
      }]])
    };
  };
  const view = Object.assign(new ViewElement(), { isConnected: true });
  const editing = memoryPage(view as unknown as HTMLElement, bot, {} as ViewHost,
    (key, values) => translate('en', key, values), () => {}, '', undefined, options.day);
  const get = (text: string) => view.querySelectorAll('button').find(item => item.text === text);
  const checkbox = () => view.querySelectorAll('input').find(item => item.attributes.type === 'checkbox');
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  await tick();
  return { calls, state, view, editing, get, checkbox, tick };
}

test('unlink requires confirmation, keeps the ID by default and offers separate recovery after refresh', async () => {
  const restore = 'Work/Atlas.md';
  const { calls, state, view, get, checkbox, tick } = await projectMemoryView({ linked: true, restore });
  get('Unlink')!.click();
  assert.match(view.text, /stop using this section and its matching log entries/);
  assert.match(view.text, /syncs with the memory note/);
  assert.match(checkbox()!.parent!.text, /Work\/Atlas\.md/);
  assert.equal(Reflect.get(checkbox()!, 'checked'), false);
  const cancelled = get('Confirm unlink')!;
  get('Cancel')!.click();
  get('Unlink')!.click();
  cancelled.click();
  assert.deepEqual(calls, []);
  const confirm = get('Confirm unlink')!;
  confirm.click();
  confirm.dispatchEvent(new Event('click'));
  await tick();
  assert.deepEqual(calls, [false]);
  assert.match(view.text, /Project memory unlinked\./);
  assert.equal(get('Unlink'), undefined);
  assert.ok(get('Use this memory for this project'));
  get('Undo adding the project ID')!.click();
  assert.match(view.text, /restore Work\/Atlas\.md without linking any memory/);
  assert.equal(checkbox(), undefined);
  assert.ok(get('Use this memory for this project')!.disabled);
  get('Use this memory for this project')!.dispatchEvent(new Event('click'));
  get('Confirm ID removal')!.click();
  await tick();
  assert.deepEqual(calls, [false, true]);
  assert.equal(state.confirmations, 0);
  assert.equal(get('Undo adding the project ID'), undefined);
  assert.match(view.text, /Project note restored\./);
});

test('only an explicit choice removes the ID and partial or refused changes prompt a fresh review', async () => {
  for (const result of [true, 'retained', 'check', false] as const) {
    const { calls, state, get, view, checkbox, tick } = await projectMemoryView({ linked: true, restore: 'Work/Atlas.md', result });
    get('Unlink')!.click();
    const choice = Object.assign(checkbox()!, { checked: true });
    choice.dispatchEvent(new Event('change'));
    get('Confirm unlink')!.click();
    await tick();
    assert.deepEqual(calls, [true]);
    assert.equal(state.reads, 2);
    assert.equal(!!get('Unlink'), result === 'check' || result === false);
    if (result === true) assert.match(view.text, /Project memory unlinked and project note restored/);
    else if (result === 'retained') assert.match(view.text, /Project memory unlinked\. The project ID was kept/);
    else if (result === 'check') assert.match(view.text, /Check the project note and Bot memory/);
    else assert.match(view.text, /Check access and the current note/);
  }
});

test('a moved project or revised memory closes only the old unlink review before any write', async () => {
  for (const change of ['heading', 'project', 'before notice']) {
    const { state, view, get, editing, checkbox, calls, tick } = await projectMemoryView({ linked: true, restore: 'Work/Atlas.md' });
    get('Unlink')!.click();
    const stale = get('Confirm unlink')!;
    const choice = Object.assign(checkbox()!, { checked: true });
    choice.dispatchEvent(new Event('change'));
    editing.checkAccess();
    assert.equal(get('Confirm unlink'), stale);
    assert.equal(state.reads, 1);
    if (change === 'heading') {
      state.title = 'Project · Harbor';
      state.revision = 'v2';
    } else state.project = {};
    if (change === 'before notice') stale.click();
    else editing.checkAccess();
    assert.equal(get('Confirm unlink'), undefined);
    assert.match(view.text, /Project or access changed/);
    stale.dispatchEvent(new Event('click'));
    await tick();
    assert.equal(state.reads, 2);
    assert.ok(view.text.includes(state.title));
    if (change === 'heading') assert.doesNotMatch(view.text, /Atlas/);
    get('Unlink')!.click();
    assert.equal(Reflect.get(checkbox()!, 'checked'), false);
    stale.dispatchEvent(new Event('click'));
    assert.deepEqual(calls, []);
    get('Confirm unlink')!.click();
    await tick();
    assert.deepEqual(calls, [false]);
  }
});

test('day reviews omit project actions and stale confirmations cannot affect edits or another scope', async () => {
  for (const linked of [true, false]) {
    const day = await projectMemoryView({ linked, day: '2026-12-26', restore: 'Work/Atlas.md' });
    assert.match(day.view.text, /Outline/);
    assert.equal(day.get('Unlink'), undefined);
    assert.equal(day.get('Undo adding the project ID'), undefined);
  }
  const { calls, state, view, get, editing, checkbox, tick } = await projectMemoryView({ linked: true, synced: false });
  get('Unlink')!.click();
  assert.match(view.text, /only the current session/);
  assert.equal(checkbox(), undefined);
  const stale = get('Confirm unlink')!;
  const row = view.querySelectorAll('input')[1]!;
  row.value = '- Unfinished';
  row.dispatchEvent(new Event('input'));
  assert.ok(get('Unlink')!.disabled);
  stale.click();
  assert.equal(row.value, '- Unfinished');
  get('Discard edit')!.click();
  get('Unlink')!.click();
  const revoked = get('Confirm unlink')!;
  state.allowed = false;
  assert.equal(editing.checkAccess(), false);
  assert.doesNotMatch(view.text, /Atlas|Unlink|Outline/);
  state.allowed = true;
  editing.checkAccess();
  await tick();
  revoked.click();
  assert.deepEqual(calls, []);
  get('Unlink')!.click();
  view.isConnected = false;
  get('Confirm unlink')!.click();
  assert.deepEqual(calls, []);
  view.isConnected = true;
  get('Confirm unlink')!.click();
  await tick();
  assert.deepEqual(calls, [false]);
});

test('owner labels follow language changes without losing values or overriding existing translations', () => {
  registerLabels();
  for (const [source, zh] of Object.entries(labels)) {
    assert.equal(translate('zh-CN', source), zh, source);
    assert.equal(translate('en', source), source);
    assert.deepEqual(zh.match(/\{\w+\}/g)?.sort(), source.match(/\{\w+\}/g)?.sort(), source);
  }
  assert.equal(translate('zh-CN', 'Bot'), '糖果');
  assert.equal(translate('zh-CN', 'Assign to Bot…'), '交给糖果…');
  assert.equal(translate('en', 'Open Bot'), 'Open Bot');
  for (const text of Object.values(labels)) assert.doesNotMatch(text, /\bBot\b|助手/u);
  assert.equal(translate('zh-CN', 'Set up Bot'), '建立糖果');
  assert.equal(translate('zh-CN', 'Agree and set up'), '同意并建立');
});

test('the empty task page uses the same name as its navigation control', async () => {
  const { assignments } = await import('../src/bot/view/assignments');
  const { ViewElement } = await import('./fixtures/bot-view');
  const parent = new ViewElement();
  const delegate = Object.assign(new EventTarget(), { list: [], restore: async () => {} });
  const close = assignments(parent as unknown as HTMLElement, { delegate } as unknown as Bot, {} as ViewHost, key => key);
  await Promise.resolve();
  assert.equal(parent.all().find(el => el.tag === 'h3')?.text, 'Tasks');
  assert.equal(parent.all().find(el => el.tag === 'p')?.text, 'No tasks for Bot yet.');
  close();
});

test('open waiting details deliver the draft and mark it read while busy without replacing later edits', async () => {
  const { assignments } = await import('../src/bot/view/assignments');
  class Element extends EventTarget {
    isConnected = true;
    ownerDocument = { activeElement: null };
    children: Element[] = [];
    textContent = '';
    value = '';
    kind = '';
    dataset = {};
    addClass() {}
    setAttribute() {}
    createSpan(opts?: { text?: string }) { return this.createEl('span', opts); }
    empty() { this.children = []; }
    contains() { return false; }
    createEl(kind: string, opts?: { text?: string }) {
      const child = new Element();
      child.kind = kind;
      child.textContent = opts?.text ?? '';
      this.children.push(child);
      return child;
    }
  }
  for (const working of [true, false]) {
    const root = new Element();
    const row = { path: 'Work/Plan.md', line: 1, original: '- [ ] Research #bot' };
    const item = { id: 'draft', patch: { ...row, after: row.original, tag: 'bot' }, changes: [], opened: false,
      state: working ? 'working' : 'returned' };
    let reads = 0;
    const service = Object.assign(new EventTarget(), { tag: 'bot', busy: true, needsReview: () => false, list: [item], mark: async () => { reads++; item.opened = true; } });
    const inResults = !working;
    const release = assignments(root as unknown as HTMLElement,
      { delegate: service, relays: { completed: () => false } } as unknown as Bot, { setIcon() {} } as unknown as ViewHost,
      s => s, '', inResults ? undefined : row, inResults, undefined, inResults ? item.id : undefined);
    assert.equal(reads, working ? 0 : 1);
    assert.equal(root.children.some(c => c.textContent === 'Stop'), working);
    item.state = 'returned';
    service.busy = false;
    service.dispatchEvent(new Event('change'));
    assert.equal(reads, 1);
    assert.ok(root.children.some(c => c.textContent === 'Review before saving'));
    const input = root.children.find(c => c.kind === 'textarea')!;
    input.value = 'Preserve my edits';
    service.dispatchEvent(new Event('change'));
    assert.equal(root.children.find(c => c.kind === 'textarea'), input);
    assert.equal(input.value, 'Preserve my edits');
    const back = root.children.find(c => c.kind === 'button')!;
    assert.equal(back.textContent, inResults ? 'Assignment drafts' : 'Tasks');
    back.dispatchEvent(new Event('click'));
    assert.equal(root.children.find(c => c.kind === 'h3')?.textContent, back.textContent);
    release();
  }
});

test('another suggestion changing progress keeps the active replacement field and its selection', async () => {
  const { reconcileCards } = await import('../src/bot/view/question');
  const children: HTMLElement[] = [];
  const root = {
    createDiv() {
      const el = { remove() { children.splice(children.indexOf(el), 1); } } as HTMLElement;
      children.push(el);
      return el;
    },
    insertBefore(el: HTMLElement, before: HTMLElement) {
      el.remove();
      children.splice(children.indexOf(before), 0, el);
    }
  } as unknown as HTMLElement;
  const mounted = new Map<string, HTMLElement>();
  const field = { value: 'my unfinished step', selectionStart: 7 };
  let mounts = 0;
  const render = (slot: HTMLElement) => { mounts++; Object.assign(slot, { field }); };
  reconcileCards(root, mounted, new Map([['progress:0', () => {}], ['editing', render]]));
  const active = children[1];
  reconcileCards(root, mounted, new Map([['progress:1', () => {}], ['editing', render]]));
  assert.equal(mounts, 1);
  assert.equal(children[1], active);
  assert.equal(Reflect.get(active!, 'field'), field);
  reconcileCards(root, mounted, new Map());
  assert.equal(children.length, 0);
});

test('assignment detail explains a capped round without sending or discarding partial work', async () => {
  const { assignments } = await import('../src/bot/view/assignments');
  const { ViewElement } = await import('./fixtures/bot-view');
  const row = { path: 'Work/Plan.md', line: 1, original: '- [ ] Research #bot' };
  for (const steps of [6, 12]) {
    const root = new ViewElement();
    const outcome = {
      state: 'step-limit', requests: steps, steps: [], listed: [], read: [{ path: 'A.md' }, { path: 'A.md' }],
      blocks: steps === 6 ? [{ text: 'An outline', evidence: [] }] : [], missing: steps === 6 ? 'Missing dates' : ''
    };
    const item = { id: 'draft', patch: { ...row, after: row.original, tag: 'bot' }, changes: [], state: 'decision', outcome };
    const service = Object.assign(new EventTarget(), { tag: 'bot', busy: false, needsReview: () => false, list: [item] });
    const release = assignments(root as unknown as HTMLElement, { delegate: service, relays: { completed: () => false } } as unknown as Bot,
      {} as ViewHost, (k, values) => translate('en', k, values), '', row);
    assert.ok(root.text.includes('Stopped after ' + steps + ' steps. Notes read: 1.'));
    assert.ok(root.text.includes('Review access for another round'));
    assert.ok(root.text.includes(steps === 6 ? 'Missing dates' : 'No draft was returned.'));
    if (steps === 6) assert.ok(root.text.includes('An outline'));
    release();
  }
});

test('Results stops claiming to be empty while an opened returned draft is visible outside the brief', async () => {
  const { results } = await import('../src/bot/view/brief');
  const ownerDocument = Object.assign(new EventTarget(), {
    defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }, hidden: true
  });
  const root = Object.assign(new ViewElement(), { ownerDocument });
  const delegate = Object.assign(new EventTarget(), { enabled: true, list: [] as { state: string; opened: boolean }[] });
  const briefs = Object.assign(new EventTarget(), { approved: true, active: true, busy: false,
    restore: async () => {}, page: () => undefined });
  const bot = { briefs, delegate, authorized: () => true, preview: () => ({ loading: false }),
    followUps: { highlights: [], projects: [] } } as unknown as Bot;
  const view = results(root as unknown as HTMLElement, bot, s => s, assert.fail, false);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.match(root.text, /No results yet\./);
    delegate.list = [{ state: 'returned', opened: true }];
    delegate.dispatchEvent(new Event('change'));
    assert.doesNotMatch(root.text, /No results yet\./);
    assert.match(root.text, /Prepare today’s brief/);
    delegate.enabled = false;
    delegate.dispatchEvent(new Event('change'));
    assert.match(root.text, /No results yet\./);
    delegate.enabled = true;
    delegate.dispatchEvent(new Event('change'));
    assert.doesNotMatch(root.text, /No results yet\./);
    delegate.list = [{ state: 'working', opened: false }];
    delegate.dispatchEvent(new Event('change'));
    assert.match(root.text, /No results yet\./);
  } finally { view.destroy(); }
});
