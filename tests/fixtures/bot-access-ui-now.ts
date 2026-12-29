import assert from 'node:assert/strict';
import test from 'node:test';
import { accessPanel, until } from './bot-access-ui';

export function registerUiCases() {
  test('disabled daily briefs lock the time field but still allow a confirmed local time change', async t => {
    const panel = await accessPanel(t, { daily: true });
    await panel.tab.openSettings();
    panel.check('Daily brief', false);
    assert.equal(panel.input('Prepare at').disabled, true);
    assert.equal(panel.input('Prepare at').value, '08:30');
    panel.click('Back');
    await panel.bot.questions.load('main');
    panel.ask('简报改到 9 点');
    assert.match(panel.root.text, /The automatic brief switch will stay unchanged/);
    panel.click('Confirm setting');
    await panel.tab.openSettings();
    assert.equal(panel.input('Daily brief').checked, false);
    assert.equal(panel.input('Prepare at').disabled, true);
    assert.equal(panel.input('Prepare at').value, '09:00');
    assert.deepEqual(panel.sent, []);
  });

  test('brief evidence can still ask on the main thread without local follow-up consent', async t => {
    const panel = await accessPanel(t, { folders: ['Work'], proactive: true });
    await panel.tab.openSettings();
    assert.equal(panel.input('Proactive questions').checked, false);
    assert.match(panel.root.text, /Preparing drafts from the brief/);
    panel.click('Back');
    await panel.bot.questions.load('main');
    assert.equal(await panel.bot.briefs.refresh(true), 'prepared');
    assert.match(panel.root.text, /Is this task finished\?/);
    assert.match(panel.root.text, /Invoice submitted · Work\/Report.md/);
    panel.click('Ask later');
    assert.doesNotMatch(panel.root.text, /Is this task finished\?/);
    panel.click('Results');
    await until(() => panel.root.text.includes('Is this task finished?'), 'completion evidence in results');
    assert.match(panel.root.text, /Invoice submitted · Work\/Report.md/);
    assert.equal(panel.sent.length, 1);
  });

  test('a pending connection keeps a delivered brief shortcut and unread badge but gates the main thread and results', async t => {
    const panel = await accessPanel(t, { daily: true });
    panel.bot.start();
    await until(() => !!panel.button('See brief'), 'automatic delivery');
    panel.changeModel();
    await panel.bot.questions.load('main');
    assert.equal(panel.button('See brief'), undefined);
    assert.ok(panel.button('Results 1'));
    const shortcut = panel.tab.today();
    assert.equal(shortcut?.label, 'Today’s brief · 1 important');
    await shortcut.open();
    assert.match(panel.root.text, /Review access before preparing a brief/);
    assert.doesNotMatch(panel.root.text, /Submit invoice/);
    assert.ok(panel.button('Results 1'));
  });

  test('local follow-ups remain on task details while results require a live connection', async t => {
    const panel = await accessPanel(t, { follow: true });
    panel.bot.start();
    await until(() => panel.root.text.includes('Still overdue'), 'local follow-up');
    panel.click('Results');
    await until(() => panel.root.text.includes('Local follow-ups · 1'), 'local results');
    panel.changeModel();
    assert.match(panel.root.text, /Review access before preparing a brief/);
    assert.doesNotMatch(panel.root.text, /Local follow-ups/);
    const detail = panel.root.createDiv();
    panel.tab.taskActions(detail as unknown as HTMLElement,
      { path: panel.task.path, line: 0, label: panel.task.text, status: ' ' }, 'later');
    assert.match(detail.text, /Still overdue/);
    assert.match(detail.text, /Decisions and updates/);
    assert.deepEqual(panel.sent, []);
  });
}
