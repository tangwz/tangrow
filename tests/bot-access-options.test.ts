import assert from 'node:assert/strict';
import test from 'node:test';
import { accessFixture, question } from './fixtures/bot-access-brief';
import { accessPanel, until } from './fixtures/bot-access-ui';

for (const choice of ['daily', 'follow', 'pile', 'proactive', 'autoTag', 'autoMemory'] as const) {
  test('the status menu still offers pause and resume for ' + choice + ' alone', async t => {
    const panel = await accessPanel(t, { folders: ['Work'], [choice]: true, proactive: choice === 'autoTag' || choice === 'proactive',
      memory: true, log: true, journal: true });
    const { bot } = panel;
    if (choice === 'autoTag') assert.ok(await bot.confirm(await bot.review(), bot.grants!, false, false, { autoTag: true }));
    bot.start();
    const pause = panel.menu().find(item => item.label === 'Pause proactive help');
    assert.ok(pause);
    pause.run();
    assert.equal(bot.briefs.active, false);
    const resume = panel.menu().find(item => item.label === 'Resume proactive help');
    assert.ok(resume);
    resume.run();
    assert.equal(bot.briefs.active, true);
  });
}

test('a pending connection disables the open log controls on the current page', async t => {
  const panel = await accessPanel(t, { log: true });
  await panel.tab.openSettings();
  panel.click('Open memory');
  const disabled = () => ['Open today’s log', 'Open log folder'].map(label => panel.button(label)?.disabled);
  assert.deepEqual(disabled(), [false, false]);
  panel.changeModel();
  assert.deepEqual(disabled(), [true, true]);
});

for (const log of [true, false]) {
  test('a pending connection keeps an unselected log permission off · read ' + log, async t => {
    const panel = await accessPanel(t, { log, journal: !log });
    panel.changeModel();
    await panel.tab.openSettings();
    const section = panel.root.querySelectorAll('h4').find(el => el.text === 'Daily log')!.parent!;
    assert.match(section.text, log ? /Log reading is temporarily unavailable.*Logging is off/ : /Reading is off.*Logging is temporarily unavailable/);
  });
}

test('an empty history hint only uses indexed, permitted sources', async t => {
  const f = await accessFixture(t);
  const index = f.host.index;
  let available = '';
  f.host.index = () => ({ ...index(), notes: index().notes.map(n => n.path.startsWith('Helper/') && n.path !== available
    ? { ...n, fields: { tangrow_ai: false } } : n) });
  for (available of ['', 'Helper/Bot memory.md', 'Helper/Bot log/2026-12-24.md']) {
    const plan = await f.bot.questions.prepare(question);
    assert.equal(plan.history?.empty, !available);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.foreground, []);
  }
});

for (const command of ['/记住', '  /remember  Always use outlines.  ', '/记住 回答请用提纲']) {
  test('a memory command stays a draft through cancellation and permission changes · ' + command, async t => {
    const panel = await accessPanel(t);
    panel.ask(command);
    assert.equal(panel.button('Continue asking'), undefined);
    assert.equal(panel.button('Send as a question'), undefined);
    assert.equal(panel.button('Always allow'), undefined);
    panel.click('Cancel');
    assert.equal(panel.field()?.value, command);
    panel.click('Send question');
    panel.click('Review access again');
    await until(() => !!panel.button('Save access'), 'access review');
    panel.expand('Adjust individually');
    panel.check('Allow existing Bot memory', true);
    await until(() => !panel.button('Save access')?.disabled, 'access preview');
    panel.click('Save access');
    await until(() => !!panel.field(), 'conversation');
    const thread = await panel.bot.questions.load('main');
    assert.equal(thread.draft, command);
    assert.deepEqual(thread.turns, []);
    assert.equal(panel.field()?.value, command);
    assert.deepEqual(panel.sent, []);
    assert.deepEqual(panel.writes, []);
  });
}
