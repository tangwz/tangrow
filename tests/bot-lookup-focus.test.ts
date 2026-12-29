import assert from 'node:assert/strict';
import test from 'node:test';
import { createBot } from '../src/bot/entry';
import { accessFixture, accessKey, question } from './fixtures/bot-access-brief';
import { accessPanel, until } from './fixtures/bot-access-ui';

for (const when of ['before', 'after', 'undo', 'background'] as const) {
  test('a priority draft cannot cross ' + when + ' changes to its sources or access', async t => {
    const panel = await accessPanel(t, { memory: true, calibrate: true });
    const { bot, task } = panel;
    const initial = bot.focus.initial()!;
    initial.editFocus('Submit invoice');
    panel.ask('Where is the invoice?');
    await until(() => !!panel.button('Always allow'), 'folder choices');
    panel.check('Work ·', true);
    if (when === 'before') task.text = 'Different task 📅 2026-12-27';
    if (when === 'background') panel.check('With Always allow', true);
    panel.click('Always allow');
    await until(() => panel.root.text.includes('Found the answer'), 'lookup');
    if (when === 'after') {
      assert.equal(bot.focus.initial(), initial);
      task.done = true;
    } else {
      if (when === 'undo') assert.ok(bot.questions.undo(bot.questions.folderChange!));
      assert.equal(bot.focus.initial(), undefined);
    }
    await assert.rejects(bot.focus.finish(initial, undefined, initial.draft.focus));
    assert.deepEqual(panel.writes, []);
  });
}

for (const when of ['before', 'after'] as const) {
  test('a retained draft requires the same memory file · ' + when, async t => {
    const f = await accessFixture(t);
    f.bot.stop();
    f.host.saveLocal(accessKey, null);
    let file: object | null = {};
    f.host.memory!.inspect = path => ({ file, note: file ? f.host.note(path) : null });
    const bot = createBot(f.host)!;
    t.after(() => bot.stop());
    const choice = { connection: f.connection.id, memory: true, log: true, folders: [] };
    assert.ok(await bot.confirm(await bot.review(choice), choice, false, false, { calibrate: true }));
    const initial = bot.focus.initial()!;
    initial.editFocus('Draft outline');
    const plan = await bot.questions.prepare(question);
    if (when === 'before') file = null;
    await bot.questions.send(plan, { folders: ['Journal'], remember: true });
    if (when === 'after') {
      assert.equal(bot.focus.initial(), initial);
      file = {};
    } else assert.equal(bot.focus.initial(), undefined);
    await assert.rejects(bot.focus.finish(initial, undefined, initial.draft.focus), /Access changed/);
  });
}
