import assert from 'node:assert/strict';
import test from 'node:test';
import { notebook } from './fixtures/bot-notebook';

test('a legacy authorization gains no writes until confirmed and no idle day is created', async t => {
  const f = notebook();
  t.after(() => f.bot.stop());
  assert.ok(await f.confirm(false));
  await f.journal.fact('测试', 'Test');
  f.restart();
  assert.equal(f.memory.settings, undefined);
  assert.ok(await f.confirm());
  assert.equal(f.memory.automatic, true);
  assert.equal(await f.journal.flush(), true);
  assert.deepEqual(f.files(), []);
  f.memory.update('log', false);
  assert.equal(f.memory.automatic, false);
  f.restart();
  assert.deepEqual(f.bot.grants, { connection: 'local', folders: [], memory: true, log: true });
  const id = await f.host.memory!.submit({ target: f.memory.paths().memory, authority: f.memory.settings!.id,
    edit: { type: 'rules', lines: ['- Confirmed'] } });
  assert.ok(id);
  assert.equal(await f.journal.flush(), false);
  assert.equal(f.files().length, 1);
  f.memory.update('log', true);
  f.memory.update('memory', false);
  assert.equal(f.memory.automatic, false);
  assert.ok(await f.host.memory!.undo(id));
  assert.ok(await f.journal.flush());
  assert.match((await f.host.read(f.memory.paths().log))!.body, /撤销.*Confirmed/u);
});

test('a queued fact follows its event date across a midnight restart with edited markdown and a second device', async t => {
  const f = notebook();
  const other = notebook(f.vault.app, 'other');
  t.after(() => { f.bot.stop(); other.bot.stop(); });
  assert.ok(await f.confirm());
  assert.ok(await other.confirm());
  const path = f.memory.paths().log;
  f.vault.app.vault.failCreates = 1;
  assert.equal(await f.journal.fact('设备甲', 'A'), undefined);
  assert.equal(f.journal.failed, true);
  assert.ok(await other.journal.fact('设备乙', 'B'));
  const file = f.files()[0]!;
  file.content = file.content.replace('设备乙', '手改').replaceAll('\n', '\r\n');
  f.flags.now += 86400000;
  f.restart();
  assert.ok(await f.journal.flush());
  assert.ok(await f.journal.fact('跨日', 'Today'));
  assert.equal(file.path, path);
  assert.match(file.content, /手改\r\n- 11:22:33.123 设备甲\r\n/u);
  assert.doesNotMatch(file.content, /跨日/u);
  assert.match((await f.host.read(f.memory.paths().log))!.body, /跨日/u);
  assert.equal(f.files().length, 2);
});

test('two identical events are kept once each even if the process stops after the second append', async t => {
  const f = notebook();
  t.after(() => f.bot.stop());
  assert.ok(await f.confirm());
  const event = () => f.journal.fact('打开 [[Notes/Title|label]] #tag [link](https://example.org) %%', 'Read');
  assert.ok(await event());
  const submit = f.host.memory!.submit;
  f.host.memory!.submit = async request => { await submit(request); throw Error('Interrupted'); };
  assert.equal(await event(), undefined);
  f.restart();
  assert.ok(await f.journal.flush());
  assert.ok(await f.journal.flush());
  const file = f.files()[0]!;
  assert.equal(file.content.match(/打开 Title/gu)?.length, 2);
  assert.doesNotMatch(file.content, /Notes|#tag|\[|%|https|label/u);
  assert.deepEqual(f.vault.engine.changeSets(), []);
});

test('pending logs stay in their own vault, respect open edits and are discarded on removal without deleting notes', async t => {
  const f = notebook();
  t.after(() => f.bot.stop());
  assert.ok(await f.confirm(true, false, false));
  assert.ok(await f.journal.fact('第一行', 'One'));
  const file = f.files()[0]!;
  const editor = f.vault.open(file.path).editor;
  editor.setValue(file.content + 'Draft');
  assert.equal(await f.journal.fact('第二行', 'Two'), undefined);
  assert.match(editor.getValue(), /Draft/u);
  f.vault.app.workspace.rootLeaves.length = 0;
  f.flags.vault = 'other';
  assert.equal(await f.journal.flush(), false);
  f.flags.vault = 'main';
  await f.bot.remove();
  assert.ok(await f.confirm());
  await f.journal.flush();
  assert.match(file.content, /第一行/u);
  assert.doesNotMatch(file.content, /第二行/u);
});
