import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { translate } from '../src/i18n';
import { singleTab } from '../src/bot/view/tab';
import { registerTab } from '../src/bot/view';
import { watchStatusBar } from '../src/bot/view/panel';
import type { ViewHost } from '../src/bot/host';
import type { Bot } from '../src/bot/entry';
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
  const host = {
    ItemView: class {}, registerIcon() {}, setIcon() {}, language: () => language,
    subscribe(listener: () => void) { changed = listener; return () => { changed = undefined; }; },
    registerView(_: string, create: () => object) {
      view = Object.assign(create(), { panel: { openDecisions() { opened.push('assigned'); }, openResults() { opened.push('results'); } } });
    },
    leaves: () => [{ view }], reveal: async () => {},
    status: () => bar, menu(_: unknown, actions: typeof items) { items = actions; }
  } as unknown as ViewHost;
  const tab = registerTab(host, bot);
  briefs.dispatchEvent(new Event('change'));
  const button = bar.querySelectorAll('button')[0]!;
  const badge = bar.querySelectorAll('.tangrow-bot-decisions')[0]!;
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
  delegate.count = 0;
  briefs.active = false;
  delegate.dispatchEvent(new Event('change'));
  assert.equal(badge.textContent, '');
  assert.equal(button.attributes['aria-label'], 'Open Bot');
  button.click();
  assert.deepEqual(items.map(i => i.label), ['Open Bot', 'Results', 'Resume proactive help']);
  stale.run();
  items[1]!.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, ['assigned', 'results']);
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
