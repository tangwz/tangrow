import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Draft } from '../src/bot/drafts';
import type { ViewHost } from '../src/bot/host';
import { assignments } from '../src/bot/view/assignments';
import { accessPanel, until } from './fixtures/bot-access-ui';
import { ViewElement } from './fixtures/bot-view';

test('switching to Results focuses the named group without adding a tab stop', async t => {
  const { root, button, click } = await accessPanel(t);
  click('Tasks');
  assert.notEqual(root.querySelector('.tangrow-bot-body')?.attributes.role, 'group');
  Object.assign(root.ownerDocument, { activeElement: button('Results') });
  const focus = t.mock.method(ViewElement.prototype, 'focus');
  click('Results');
  const body = root.querySelector('.tangrow-bot-body');
  assert.ok(body);
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(focus.mock.calls[0]!.this, body);
  assert.equal(body.attributes.tabindex, '-1');
  assert.equal(body.attributes.role, 'group');
  assert.equal(body.attributes['aria-label'], 'Results');
});

async function collect(t: TestContext) {
  const { bot, root, button, click, sent } = await accessPanel(t);
  const service = bot.delegate;
  const patch = { path: 'Work/Tasks.md', line: 0, tag: 'bot', original: '- [ ] Summary', after: '- [ ] Summary #bot' };
  const draft: Draft = { id: 'summary', at: Date.now(), goal: 'Summary', state: 'returned', opened: true, changes: [], patch };
  const output = { path: 'Inbox/Summary.md', body: 'Draft', sources: [], link: true, remove: true, done: false };
  const list: Draft[] = [];
  t.mock.getter(service, 'enabled', () => true);
  t.mock.getter(service, 'list', () => list);
  t.mock.method(service, 'collection', () => ({ patch, output, approve: async () => {
    list[0] = { ...draft, state: 'filed', filed: output.path, collected: output, collectionId: 'collection' };
    service.dispatchEvent(new Event('change'));
  } }));
  const unfile = t.mock.method(service, 'unfile', async () => { throw Error('Note edited'); });
  click('Results');
  // Empty disclosures inside a draft have their own hint. Check only the page-level message.
  const empty = () => root.querySelectorAll('.tangrow-bot-note').some(el => el.text === 'No results yet.');
  await until(empty, 'a genuinely empty Results page has a hint');
  list.push(draft);
  service.dispatchEvent(new Event('change'));
  assert.equal(empty(), false);
  click('Summary · Draft ready · Please review');
  click('Review before saving');
  click('Save to vault');
  await until(() => !!button('Review undo'), 'saved assignment detail');
  t.after(() => assert.deepEqual(sent, []));
  return { bot, click, empty, root, unfile };
}

test('06 · Results keeps the empty hint out of the collection undo preview', async t => {
  const { click, empty, root } = await collect(t);
  click('Review undo');
  assert.match(root.text, /Restore the task/);
  assert.equal(empty(), false);
});

test('06 · Results keeps the empty hint out of an undo conflict until returning to the list', async t => {
  const { bot, click, empty, root, unfile } = await collect(t);
  click('Review undo');
  click('Undo collection');
  await until(() => root.text.includes('A created note may remain.'), 'undo conflict');
  assert.equal(unfile.mock.callCount(), 1);
  bot.briefs.dispatchEvent(new Event('change'));
  assert.equal(empty(), false);
  click('Assignment drafts');
  assert.equal(bot.delegate.list[0]?.state, 'filed');
  assert.equal(empty(), true);
});

test('06 · Results shows the empty hint again after leaving a saved detail with no visible drafts', async t => {
  const { click, empty, unfile } = await collect(t);
  assert.equal(empty(), false);
  click('Review undo');
  click('Cancel');
  assert.equal(empty(), false);
  click('Assignment drafts');
  assert.equal(unfile.mock.callCount(), 0);
  assert.equal(empty(), true);
});

async function showNextStep(t: TestContext) {
  const { bot, click, empty, root } = await collect(t);
  const saved = bot.delegate.list[0]!;
  saved.relay = { row: saved.patch, next: { owner: 'done', text: '' }, version: 'one' };
  t.mock.getter(bot.relays, 'list', () => [saved]);
  click('Assignment drafts');
  assert.match(root.text, /Is this task done\?/);
  assert.equal(empty(), false);
  return { bot, root, empty, relay: saved.relay };
}

test('06 · only a visible next step keeps a saved assignment on the Results list', async t => {
  const { bot, root, empty, relay } = await showNextStep(t);
  relay.hidden = true;
  bot.delegate.dispatchEvent(new Event('change'));
  assert.doesNotMatch(root.text, /Is this task done\?/);
  assert.equal(empty(), true);
});

test('06 · hiding a next step leaves unrelated follow-up controls mounted', async t => {
  const { bot, root, empty, relay } = await showNextStep(t);
  const day = '2026-12-28';
  t.mock.getter(bot.followUps, 'highlights', () => [{
    path: 'Work/Tasks.md', line: 1, raw: '- [ ] Review', title: 'Review', list: 'today', linked: 0, id: 'review',
    first: day, changed: day, since: day, moves: 0, reminder: day, history: []
  }]);
  bot.briefs.dispatchEvent(new Event('change'));
  const follow = root.querySelectorAll('summary').find(el => el.text.startsWith('Local follow-ups'));
  assert.ok(follow);
  relay.hidden = true;
  bot.delegate.dispatchEvent(new Event('change'));
  assert.doesNotMatch(root.text, /Is this task done\?/);
  assert.equal(empty(), false);
  assert.ok(root.querySelectorAll('summary').includes(follow));
});

test('06 · an index-only refresh reports when a saved next step disappears or returns', async t => {
  const { bot, root, relay } = await showNextStep(t);
  const parent = root.createDiv() as unknown as HTMLElement;
  let visible: boolean | undefined;
  const release = assignments(parent, bot, {} as ViewHost, key => key, '', undefined, true, undefined, undefined,
    undefined, value => { visible = value; });
  t.after(release);
  assert.equal(visible, true);
  relay.hidden = true;
  release.refresh();
  assert.equal(visible, false);
  relay.hidden = false;
  release.refresh();
  assert.equal(visible, true);
});

for (const page of ['Tasks', 'Results']) {
  test('assignment announces only the new saved draft on ' + page, async t => {
    const { bot, host, root, click, button } = await accessPanel(t, { folders: ['Work'], proactive: true });
    const pending = Promise.withResolvers<void>();
    host.assignment!.apply = async () => {};
    host.request = async (_, _req, dispatch) => {
      await dispatch();
      await pending.promise;
      return { usage: { input: 1, output: 1 }, json: {
        action: 'finish', complete: true, missing: '', blocks: [{ text: 'Private answer', evidence: [] }]
      } };
    };
    click('Tasks');
    await bot.delegate.restore();
    click('Assign to Bot…');
    click('Work/Tasks.md · 1\n- [ ] Submit invoice 📅 2026-12-27');
    await until(() => !!button('Add tag and start'), 'assignment preview');
    click('Add tag and start');
    await until(() => bot.delegate.list[0]?.state === 'working', 'assignment started');
    if (page === 'Results') click(page);
    const regions = () => root.all().filter(el => el.attributes['aria-live'] === 'polite' && el.attributes.role === 'status');
    const mounted = regions();
    const ready = 'Draft ready · Please review';
    const writes: string[] = [];
    for (const region of mounted) {
      let value = region.textContent;
      Object.defineProperty(region, 'textContent', {
        get: () => value,
        set: text => { value = text; if (text) writes.push(text); }
      });
    }
    pending.resolve();
    await until(() => page === 'Tasks' ? !!button('Review before saving')
      : root.querySelectorAll('button').some(el => el.text.includes(ready)), 'draft displayed');
    const announcements = () => regions().filter(el => el.text === ready);
    assert.equal(announcements().length, 1);
    assert.ok(mounted.includes(announcements()[0]!));
    assert.equal(announcements()[0]!.attributes['aria-atomic'], 'true');
    if (page === 'Tasks') await until(() => !bot.delegate.unread, 'detail marks the draft read');
    else assert.equal(bot.delegate.unread, 1);
    bot.delegate.dispatchEvent(new Event('change'));
    assert.deepEqual(writes, [ready]);
    if (page === 'Results') {
      root.querySelectorAll('button').find(el => el.text.includes(ready))!.click();
      await until(() => !bot.delegate.unread, 'opened draft');
    }
    click('Undo');
    await until(() => !bot.delegate.busy && !bot.delegate.list.length, 'draft withdrawn');
    assert.equal(announcements().length, 0);
    assert.deepEqual(writes, [ready]);
  });
}

test('withdrawing an older assignment leaves the latest return announcement intact', async t => {
  const { bot, host, task, click, root } = await accessPanel(t, { folders: ['Work'], proactive: true });
  const index = host.index();
  host.index = () => ({ ...index, tasks: [task, { ...task, text: 'Second task', line: 1 }] });
  host.assignment!.apply = async () => {};
  host.request = async (_, _req, dispatch) => {
    await dispatch();
    return { usage: { input: 1, output: 1 }, json: {
      action: 'finish', complete: true, missing: '', blocks: [{ text: 'Draft', evidence: [] }]
    } };
  };
  click('Results');
  const service = bot.delegate;
  const [first, second] = service.candidates('');
  const { draft } = await (await service.preview('First', first)).decide('once', []);
  const ready = () => root.querySelectorAll('.tangrow-bot-task-status').filter(el => el.text === 'Draft ready · Please review');
  assert.equal(ready().length, 1);
  const { draft: latest } = await (await service.preview('Second', second)).decide('once', []);
  assert.equal(ready().length, 1);
  await service.undo(draft!);
  assert.deepEqual(service.list, [latest]);
  assert.equal(ready().length, 1);
  click('Chats');
  click('Results 1');
  assert.equal(ready().length, 0);
});
