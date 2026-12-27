import assert from 'node:assert/strict';
import test from 'node:test';
import { LookupAccess } from '../src/bot/access';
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

test('a returned write has a durable event even before the next turn, and busy undo never repeats the addition', async t => {
  const f = notebook();
  t.after(() => f.bot.stop());
  assert.ok(await f.confirm());
  const { memory, log } = f.memory.paths();
  const id = await f.host.memory!.submit({ target: memory, authority: f.memory.settings!.id,
    edit: { type: 'rules', lines: ['- Keep links separate.'] } });
  assert.ok(id);
  f.restart();
  assert.ok(await f.journal.flush());
  assert.ok(await f.journal.flush());
  const body = (await f.host.read(log))!.body;
  assert.equal(body.match(/Keep links separate/gu)?.length, 1);
  f.vault.open(memory).editor.setValue('busy');
  assert.equal(await f.host.memory!.undo(id), false);
  await f.journal.flush();
  assert.equal((await f.host.read(log))!.body, body);
  f.vault.app.workspace.rootLeaves.length = 0;
  assert.ok(await f.host.memory!.undo(id));
  f.restart();
  await f.journal.flush();
  assert.equal((await f.host.read(log))!.body.match(/撤销/gu)?.length, 1);
});

test('a failed target defers only its own ordered events, including after a companion folder change', async t => {
  for (const mode of ['draft', 'private', 'moved']) {
    const f = notebook();
    t.after(() => f.bot.stop());
    assert.ok(await f.confirm());
    const path = f.memory.paths().log;
    if (mode === 'private') f.vault.app.vault.seedFile(path, '# Private\nMy note');
    else {
      await f.journal.fact('原有', 'First');
      f.vault.open(path).editor.setValue('My draft');
    }
    assert.equal(await f.journal.fact('第一条', 'Pending 1'), undefined);
    assert.equal(await f.journal.fact('第二条', 'Pending 2'), undefined);
    if (mode === 'moved') f.exclusions.supportFolder = 'Later';
    else f.flags.now += 86400000;
    assert.ok(await f.journal.fact('新文件', 'New'));
    assert.match((await f.host.read(f.memory.paths().log))!.body, /新文件/u);
    assert.ok(f.journal.failed);
    f.vault.app.workspace.rootLeaves.length = 0;
    assert.doesNotMatch((await f.host.read(path))!.body, /第一条|第二条|新文件/u);
    if (mode === 'private') {
      assert.equal((await f.host.read(path))!.body, '# Private\nMy note');
      continue;
    }
    f.exclusions.supportFolder = 'Helper';
    assert.ok(await f.journal.flush());
    assert.match((await f.host.read(path))!.body, /原有.*第一条.*第二条/su);
    assert.ok(!f.journal.failed);
  }
});

test('partial task completion, retry and partial undo record just each new success, even if a receipt is replayed', async t => {
  const f = notebook();
  t.after(() => f.bot.stop());
  assert.ok(await f.confirm());
  const write = (status: string, undo?: string) => ({ status, undo });
  const record = (a: object, b: object) => ({
    id: 'set', appliedAt: '2026-12-27T10:00:00Z', items: { a, b },
    changes: [{ id: 'a', kind: 'edit-task', action: { kind: 'plan' } }, { id: 'b', kind: 'edit-task', action: { kind: 'due' } }]
  }) as unknown as Parameters<typeof f.memory.recorded>[0];
  const first = record(write('done'), write('paused'));
  const initial = record(write('writing'), write('pending'));
  await f.memory.recorded(first, initial);
  await f.journal.flush();
  await f.memory.recorded(first, initial);
  const second = record(write('done'), write('done'));
  await f.memory.recorded(second, first);
  await f.memory.recorded(record(write('done', 'done'), write('done', 'skipped')), second);
  await f.journal.flush();
  const text = (await f.host.read(f.memory.paths().log))!.body;
  assert.equal(text.match(/改了任务的计划日期/gu)?.length, 1);
  assert.equal(text.match(/改了任务的截止日期/gu)?.length, 1);
  assert.equal(text.match(/撤销了任务改动/gu)?.length, 1);
});

test('manual edits, deletions and undo do not flatten excluded links or labels into program logs', async t => {
  for (const raw of ['- See [[Secret/ExcludedTitle671|PrivateAlias903]]', '- See [PrivateAlias903](../Secret/ExcludedTitle671.md)',
    '- ![[Secret/ExcludedTitle671|PrivateAlias903]]', '- ![PrivateAlias903](../Secret/ExcludedTitle671.md)']) {
    const f = notebook();
    t.after(() => f.bot.stop());
    f.exclusions.aiExcludedFolders.push('Secret');
    f.vault.app.vault.seedFile('Secret/ExcludedTitle671.md', 'Secret');
    const file = f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n' + raw + '\n');
    assert.ok(await f.confirm());
    for (const next of ['New', null]) {
      const id = await f.memory.edit(file.path, 'Your rules', { raw, at: 0 }, next);
      assert.ok(id);
      assert.ok(await f.memory.undo(id));
      assert.ok(file.content.includes(raw));
      assert.ok(await f.journal.flush());
      const access = new LookupAccess(f.host, () => ({ folders: ['Work'], channel: 'main', memory: true, log: true }), new AbortController().signal);
      const log = await access.require(f.memory.paths().log);
      assert.match(log.body, /撤销/u);
      assert.doesNotMatch(log.original + log.body, /ExcludedTitle671|PrivateAlias903|Secret|\.md|\[|#tag/u);
    }
  }
});

test('events awaiting their first database transaction survive a read grant change only in their own vault and grant', async t => {
  for (const mode of ['renew', 'remove', 'other']) {
    const f = notebook();
    t.after(() => f.bot.stop());
    await f.confirm();
    const db = f.host.databases;
    f.host.databases = () => undefined;
    assert.equal(await f.journal.fact('未保存', 'Not saved'), undefined);
    assert.ok(f.journal.failed);
    f.host.databases = db;
    if (mode === 'other') {
      f.flags.vault = 'other';
      assert.equal(await f.journal.flush(), false);
      assert.equal(f.files().length, 0);
      f.flags.vault = 'main';
    }
    if (mode === 'remove') await f.bot.remove();
    assert.ok(await f.confirm(true, false, true));
    assert.ok(await f.journal.flush());
    f.restart();
    assert.ok(await f.journal.flush());
    assert.equal(f.files().length, Number(mode !== 'remove'));
    if (mode !== 'remove') assert.equal(f.files()[0]!.content.match(/未保存/gu)?.length, 1);
  }
});

test('failed first log transaction is recoverable from the item receipt across restart, but not removal or another vault', async t => {
  for (const mode of ['restore', 'remove', 'other']) {
    const f = notebook();
    t.after(() => f.bot.stop());
    assert.ok(await f.confirm());
    const db = f.host.databases;
    const { memory, log } = f.memory.paths();
    f.host.databases = () => undefined;
    const id = await f.host.memory!.submit({ authority: f.memory.settings!.id, target: memory,
      edit: { type: 'rules', lines: ['- Keep links separate.'] } });
    assert.ok(id);
    const item = () => Object.values(f.vault.engine.toJSON().changeSets[0]!.record.items)[0]!;
    assert.equal(item().status, 'done');
    assert.equal(item().logIntents?.length, 1);
    f.host.databases = db;
    if (mode === 'remove') { await f.bot.remove(); assert.ok(await f.confirm()); }
    f.flags.now += 86400000;
    f.restart();
    if (mode === 'other') {
      f.flags.vault = 'other';
      await f.vault.engine.recover();
      assert.equal(await f.journal.flush(), false);
      assert.equal(await f.host.read(log), null);
      f.flags.vault = 'main';
    }
    for (let i = 0; i < 2; i++) {
      await f.vault.engine.recover();
      await f.journal.flush();
    }
    assert.equal(await f.host.read(f.memory.paths().log), null);
    const result = await f.host.read(log);
    if (mode === 'remove') assert.equal(result, null);
    else {
      assert.equal(result!.body.match(/Keep links separate/gu)?.length, 1);
      assert.match(result!.body, /11:22:33\.123/u);
      assert.equal(item().logIntents, undefined);
    }
  }
});

test('one failed log replay neither drops its intent nor prevents a subsequent interrupted undo from recovering', async t => {
  const f = notebook();
  t.after(() => f.bot.stop());
  assert.ok(await f.confirm());
  const db = f.host.databases;
  f.host.databases = () => undefined;
  await f.memory.remember('One');
  await f.memory.remember('Two');
  const undo = f.memory.receipts[0]!.record.id;
  f.flags.persist = data => {
    const item = Object.values(data.changeSets.find(entry => entry.record.id === undo)!.record.items)[0]!;
    if (item.undo === 'writing') throw Error('Interrupted');
  };
  await assert.rejects(async () => f.memory.undo(undo));
  f.host.databases = db;
  f.flags.persist = () => {};
  f.restart();
  const engine = f.vault.engine;
  const replay = f.vault.host.botRecorded!;
  let failed = false;
  f.vault.host.botRecorded = async (record, previous) => {
    if (!failed && record.id !== undo) {
      failed = true;
      delete Object.values(record.items)[0]!.logIntents;
      throw Error('Temporary log store error');
    }
    return replay(record, previous);
  };
  assert.deepEqual(await engine.recover(), [undo]);
  assert.ok(failed);
  assert.equal(Object.values(engine.toJSON().changeSets[0]!.record.items)[0]!.logIntents?.length, 1);
  assert.doesNotMatch((await f.host.read(f.memory.paths().memory))!.body, /Two/u);
  await engine.recover();
  await f.journal.flush();
  assert.equal((await f.host.read(f.memory.paths().log))!.body.match(/One/gu)?.length, 1);
});
