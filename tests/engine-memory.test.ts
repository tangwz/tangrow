import assert from 'node:assert/strict';
import test from 'node:test';
import { readMemoryChange, validateChanges } from '../src/engine/validate';
import { readChangeSetRecord } from '../src/engine/record';
import { UNDO_WINDOW_MS } from '../src/engine/expiry';
import { memoryFile } from '../src/memory-format';
import { logPath, memoryPath, memoryVault } from './fixtures/bot-memory';

const rules = { type: 'rules' as const, lines: ['- Ask before writing.'] };
const fact = '- 12:10 User decision · About you: Use the December example.';
const log = { type: 'log' as const, day: '2026-12-27', facts: [fact], changes: [] };
const entry = '- Use the December example. (You said · 2026-12-27)';
const learn = { type: 'learn' as const, heading: 'About you', rows: [{ at: 0, before: null, after: entry }], proof: { path: logPath, line: fact } };

test('internal changes are not admitted by ordinary validation, external intake or stored proposals', async () => {
  const f = memoryVault();
  await f.submit(rules);
  const stored = f.engine.toJSON().changeSets[0]!;
  const change = stored.record.changes[0]!;
  const plan = { taskId: 'bot-memory', taskVersion: 1, sources: [], targets: [{ path: memoryPath, revision: null }], createFolders: [] };
  assert.deepEqual(validateChanges([change], { ...plan, allowedChanges: ['update-bot-memory'] }, f.host).changes, []);
  const external = { id: 'foreign', source: 'external' as const, taskId: 'external', taskVersion: 1, changes: [change],
    createdAt: stored.record.appliedAt, dropped: [], revisions: { [memoryPath]: null } };
  assert.equal(await f.engine.importExternal({ key: 'in', digest: 'd', path: 'in.json', submissionId: null }, external, []), false);
  assert.equal(readChangeSetRecord({ ...stored.record, taskId: 'external' }), null);
  assert.equal(readChangeSetRecord({ ...stored.record, changes: [{ ...change, target: 'Work/Note.md' }] }), null);
  f.engine.load({ ...f.engine.toJSON(), changeSets: [{ ...stored, source: undefined }], proposals: [{ proposal: external, sources: [], usage: null }] });
  assert.deepEqual(f.engine.changeSets(), []);
  assert.deepEqual(f.engine.proposals(), []);
});

test('memory and daily log names are exact and tied to the active companion folder and a real local date', async () => {
  const f = memoryVault();
  for (const path of ['Bot memory.md', '/Helper/Bot memory.md', 'Helper/../Bot memory.md', 'Helper/Bot Memory.md',
    'Helper//Bot memory.md', 'Helper\\Bot memory.md', 'Helper/Bot log/2026-02-29.md', 'Helper/Bot 日志/2026-12-27.md/other.md']) {
    assert.equal(memoryFile(path), undefined);
  }
  for (const path of ['Notes/Bot memory.md', 'Helper/Bot memory.md ', 'Helper/Sub/Bot memory.md', logPath]) {
    await assert.rejects(f.submit(rules, path));
  }
  for (const path of ['Outside/Bot log/2026-12-27.md', 'Helper/Bot 日志/2026-12-26.md', memoryPath]) await assert.rejects(f.submit(log, path));
  for (const value of ['- a\n## Your rules', '- [[Private]]', '- #tag', '- <!-- id -->', '- [link](note.md)', '- ' + 'x'.repeat(2001)]) {
    await assert.rejects(f.submit({ ...rules, lines: [value] }));
    if (value.length < 2000) await assert.rejects(f.submit({ ...log, facts: ['- 12:00 ' + value] }));
  }
  assert.equal(await f.host.read(memoryPath), null);
  await f.submit({ type: 'rules', lines: ['- 先核对日期'] }, 'Helper/Bot 记忆.md');
  assert.equal(await f.host.read('Helper/Bot 记忆.md'), '## 你定的\n- 先核对日期\n\n## 关于你\n');
});

test('plain daily events append under the right headings without data.json, rewrites or duplicates', async () => {
  const f = memoryVault();
  await f.submit(log);
  const file = f.app.vault.getMarkdownFiles()[0]!;
  assert.match(file.content, /^---\ntangrow_bot_log: 2026-12-27\n---\n## What happened today\n- 12:10 .*\n\n## Recorded\n$/u);
  file.content = file.content.replace('## Recorded', 'Hand edit\n\n## Recorded').replaceAll('\n', '\r\n');
  const original = file.content;
  await f.submit(log);
  assert.equal(file.content, original);
  const event = '- 12:40 Changed a planned date.';
  await f.submit({ ...log, facts: [event] });
  assert.equal(file.content, original.replace('Hand edit', 'Hand edit\r\n' + event));
  await f.submit({ ...log, facts: [], review: true });
  const result = file.content;
  assert.match(result, /tangrow_bot_log_reviewed: true\r\n/u);
  assert.match(result, /## Recorded\r\n- Nothing new was recorded that day\.\r\n$/u);
  await f.submit({ ...log, facts: [], review: true });
  assert.equal(file.content, result);
  assert.equal(f.flags.saves, 0);
  assert.deepEqual(f.engine.changeSets(), []);
});

test('automatic edits require a current same-day fact and cannot touch Your rules or arbitrary lines', async () => {
  const f = memoryVault();
  await f.submit(rules);
  const original = await f.host.read(memoryPath);
  await assert.rejects(f.submit(learn));
  await f.submit(log);
  for (const heading of ['Your rules', 'Other', 'Project · ']) await assert.rejects(f.submit({ ...learn, heading }));
  for (const change of [{ proof: { path: 'Private.md', line: fact } }, { proof: { path: logPath, line: 'Other' } },
    { rows: [{ at: 0, before: null, after: entry.replace('27', '26') }] },
    { rows: [{ at: 0, before: '- Manual', after: entry }] },
    { rows: [{ at: 0, before: null, after: entry.replace('Use', 'o'.repeat(1000)) }] }]) await assert.rejects(f.submit({ ...learn, ...change }));
  assert.equal(await f.host.read(memoryPath), original);
  const id = await f.submit(learn);
  assert.ok(id);
  assert.match((await f.host.read(memoryPath))!, /Ask before writing\.[\s\S]+About you\n- Use/u);
  await f.restart().undo(id);
  assert.equal(await f.host.read(memoryPath), original);
  await f.submit({ ...log, facts: [], review: true });
  await assert.rejects(f.submit(learn));
});

test('memory receipts survive the dormant build, preserve unrelated edits and refuse later changes to the line', async () => {
  const f = memoryVault();
  const original = '## Your rules\r\n- Existing\r\n\r\n## About you\r\n- Manual\r\n';
  const file = f.app.vault.seedFile(memoryPath, original);
  const id = (await f.submit(rules))!;
  assert.equal(file.content, original.replace('Existing', 'Existing\r\n' + rules.lines[0]));
  f.flags.allowed = false;
  assert.deepEqual(f.restart().changeSets(), []);
  assert.equal(f.engine.toJSON().changeSets.length, 1);
  await assert.rejects(f.engine.undo(id));
  f.flags.allowed = true;
  f.flags.device = 'other';
  await assert.rejects(f.engine.undo(id));
  f.flags.device = 'local';
  file.content += 'another line\r\n';
  assert.equal((await f.engine.undo(id)).undone.length, 1);
  assert.equal(file.content, original + 'another line\r\n');
  const next = (await f.submit(rules))!;
  file.content = file.content.replace('Ask before writing.', 'Hand edit');
  assert.equal((await f.engine.undo(next)).skipped.length, 1);
  assert.match(file.content, /Hand edit/u);
  const del = (await f.submit({ type: 'manual', heading: 'Your rules', row: { at: 1, before: '- Hand edit', after: null } }))!;
  assert.doesNotMatch(file.content, /Hand edit/u);
  assert.equal((await f.engine.undo(del)).undone.length, 1);
  assert.match(file.content, /Hand edit/u);
  f.flags.now += UNDO_WINDOW_MS + 1;
  await assert.rejects(f.engine.undo(id));
  assert.deepEqual(f.restart().changeSets(), []);
});

test('a changed editor, day, grant or note between intent and commit is never overwritten', async () => {
  for (const mode of ['busy', 'access', 'vault', 'file', 'expired']) {
    const f = memoryVault();
    const file = f.app.vault.seedFile(memoryPath, '## Your rules\n');
    const view = f.open(memoryPath);
    f.flags.persist = data => {
      const set = data.changeSets.at(-1)?.record;
      if (!set || !Object.values(set.items).some(i => i.status === 'writing')) return;
      if (mode === 'busy') view.editor.setValue('draft');
      if (mode === 'access') f.flags.allowed = false;
      if (mode === 'vault') f.flags.vault = 'other';
      if (mode === 'file') file.content = 'hand edit';
      if (mode === 'expired') f.flags.now += UNDO_WINDOW_MS + 1;
    };
    await assert.rejects(f.submit(rules));
    assert.equal(file.content, mode === 'file' ? 'hand edit' : '## Your rules\n');
    if (mode === 'busy') assert.equal(view.editor.getValue(), 'draft');
  }
});

test('memory persistence recovers an interrupted success once and never replays after removal', async () => {
  for (const removed of [false, true]) {
    const f = memoryVault();
    f.flags.persist = data => {
      const item = Object.values(data.changeSets[0]!.record.items)[0]!;
      if (item.status === (removed ? 'writing' : 'done')) throw Error('power loss');
    };
    await assert.rejects(f.submit(rules));
    f.flags.persist = () => {};
    f.flags.allowed = !removed;
    await f.restart().recover();
    assert.equal(await f.host.read(memoryPath), removed ? null : '## Your rules\n- Ask before writing.\n\n## About you\n');
    assert.equal(f.engine.changeSets().length, removed ? 0 : 1);
    if (!removed) {
      const change = f.engine.changeSets()[0]!.record.changes[0]!;
      assert.ok(readMemoryChange(change));
      assert.equal(f.engine.undoable(f.engine.changeSets()[0]!), true);
    }
  }
});

test('interrupted undo recognizes only its saved result, even with new sections or unrelated hand edits', async () => {
  for (const mode of ['new', 'existing', 'learn', 'changed']) {
    const f = memoryVault();
    if (mode === 'existing') f.app.vault.seedFile(memoryPath, '## Your rules\n- Original\n');
    if (mode === 'learn') await f.submit(log);
    const id = (await f.submit(mode === 'learn' ? learn : rules))!;
    const file = f.app.vault.getMarkdownFiles().find(note => note.path === memoryPath)!;
    if (mode === 'existing') file.content += '- Unrelated\n';
    f.flags.persist = data => {
      if (Object.values(data.changeSets[0]!.record.items)[0]!.undo === 'done') throw Error('Interrupted');
    };
    await assert.rejects(f.engine.undo(id), /Interrupted/u);
    f.flags.persist = () => {};
    if (mode === 'changed') file.content += '- A different edit\n';
    const expected = file.content;
    const mtime = file.stat.mtime;
    if (mode === 'existing') assert.equal(expected, '## Your rules\n- Original\n- Unrelated\n');
    assert.doesNotMatch(expected, /Ask before writing|December example/u);
    await f.restart().recover();
    assert.equal(file.content, expected);
    assert.equal(file.stat.mtime, mtime);
    assert.equal(Object.values(f.engine.changeSets()[0]!.record.items)[0]!.undo, mode === 'changed' ? 'skipped' : 'done');
  }
});

test('a four-row consolidation restores exact positions in order without overwriting later sections', async () => {
  const f = memoryVault();
  await f.submit(log);
  const original = ['A', 'B', 'C', 'D'].map(value => '- ' + value + ' (You said · 2026-12-26)');
  const before = ['## About you', ...original, ''].join('\n');
  const file = f.app.vault.seedFile(memoryPath, before);
  const id = (await f.submit({ ...learn, rows: original.map((line, at) => ({ at, before: line, after: at === 0 ? entry : null })) }))!;
  assert.equal(file.content, '## About you\n' + entry + '\n');
  assert.equal((await f.restart().undo(id)).undone.length, 1);
  assert.equal(file.content, before);
});

test('restoring a deleted item relies on the affected section, not unrelated edits or a duplicate line', async () => {
  for (const mode of ['other', 'automatic', 'insert', 'duplicate', 'move']) {
    const f = memoryVault();
    const before = '## Your rules\n- First\n- Deleted\n- Last\n\n## About you\n';
    const file = f.app.vault.seedFile(memoryPath, before);
    const id = (await f.submit({ type: 'manual', heading: 'Your rules', row: { at: 1, before: '- Deleted', after: null } }))!;
    if (mode === 'automatic') { await f.submit(log); await f.submit(learn); }
    if (mode === 'other') file.content += '- Other\n';
    if (mode === 'move') file.content = file.content.replace('- First\n- Last', '- Last\n- First');
    if (mode === 'insert') file.content = file.content.replace('- Last', '- New\n- Last');
    if (mode === 'duplicate') file.content = file.content.replace('- First', '- Deleted\n- First');
    const expected = file.content;
    const allowed = mode === 'automatic' || mode === 'other';
    assert.equal((await f.restart().undo(id)).undone.length, Number(allowed));
    assert.equal(file.content, allowed ? expected.replace('- Last', '- Deleted\n- Last') : expected);
  }
});

test('generic reads, different decisions, invented observations and mismatched project facts are not proof', async () => {
  const f = memoryVault();
  const facts = ['- 12:10 Read 3 notes in 2 steps.', '- 13:20 User decision · About you: Use the November example.',
    '- 14:00 User decision · Project · Atlas: Use the December example.', '- 14:45 Changed task planned date'];
  await f.submit({ ...log, facts });
  for (const line of facts) await assert.rejects(f.submit({ ...learn, proof: { path: logPath, line } }));
  const observation = { ...learn, proof: { path: logPath, line: facts[3]! },
    rows: [{ at: 0, before: null, after: '- Adjusted task plans (I noticed · seen 2 times · 2026-12-27)' }] };
  await assert.rejects(f.submit(observation));
  assert.equal(await f.host.read(memoryPath), null);
  await f.submit({ ...log, facts: ['- 14:46 Changed task planned date'] });
  assert.ok(await f.submit(observation));
});

test('Setext boundaries cannot capture an append or supply a decision under a private heading', async () => {
  for (const divider of ['----', '====', '-', '  ===  ']) {
    const f = memoryVault();
    const body = '\nPrivate\n' + divider + '\n' + fact + '\n';
    const diary = '## What happened today' + body;
    const memo = '## Your rules' + body;
    f.app.vault.seedFile(logPath, diary);
    await assert.rejects(f.submit(log));
    await assert.rejects(f.submit(learn));
    f.app.vault.seedFile(memoryPath, memo);
    await assert.rejects(f.submit(rules));
    assert.equal(await f.host.read(memoryPath), memo);
    assert.equal(await f.host.read(logPath), diary);
  }
});

test('same-name personal files remain untouched and recognizable legacy files keep their properties and line endings', async () => {
  for (const newline of ['\n', '\r\n']) {
    for (const content of ['# Smoke test\nPrivate body', '---\nkind: private\n---', '---\nkind: private\n---\n# User document', '']) {
      const f = memoryVault();
      const raw = content.replaceAll('\n', newline);
      for (const path of [logPath, memoryPath]) f.app.vault.seedFile(path, raw);
      await assert.rejects(f.submit(log));
      await assert.rejects(f.submit(rules));
      assert.equal(await f.host.read(memoryPath), raw);
      assert.equal(await f.host.read(logPath), raw);
    }
    const f = memoryVault();
    const header = ['---', 'tangrow_bot_log: 2026-12-27', '---'].join(newline);
    const file = f.app.vault.seedFile(logPath, header);
    await f.submit(log);
    assert.ok(file.content.startsWith(header + newline + '## What happened today' + newline + fact));
    const g = memoryVault();
    const old = g.app.vault.seedFile(logPath, "## Today's events" + newline + '- Previous' + newline);
    await g.submit(log);
    assert.ok(old.content.includes('- Previous' + newline + fact));
    assert.doesNotMatch(old.content, /What happened today/u);
  }
});

test('the recognized legacy English section supplies the same grounded decision proof as the current heading', async () => {
  const f = memoryVault();
  const file = f.app.vault.seedFile(logPath, "## Today's events\n- First\n\n## Recorded\n");
  await f.submit(log);
  assert.ok(await f.submit(learn));
  assert.match((await f.host.read(memoryPath))!, /Use the December example/u);
  assert.equal(file.content.match(/Today's events/gu)?.length, 1);
  assert.doesNotMatch(file.content, /What happened today/u);
});

test('a decision proof only permits changing the named subject within its exact boundaries', async () => {
  const meeting = 'the meeting is scheduled for Monday, May 4 at 9 AM';
  const writing = 'writing is scheduled for Tuesday';
  const next = 'writing is scheduled for Thursday';
  const tail = 'and I chose a train as the example';
  const before = '- ' + [meeting, writing, tail].join(', ') + ' (You said · 2026-12-26)';
  const line = '- 10:30 User decision · About you: ' + next;
  const extra = '- Independent note (You said · 2026-12-26)';
  const body = '## Your rules\n\n## About you\n' + before + '\n' + extra + '\n';
  const f = memoryVault();
  f.app.vault.seedFile(memoryPath, body);
  await f.submit({ ...log, facts: [line] });
  const revise = (value: string) => f.submit({ ...learn, proof: { path: logPath, line },
    rows: [{ at: 0, before, after: '- ' + value + ' (You said · 2026-12-27)' }] });
  for (const value of [next, [meeting, next].join(', '), [meeting.replace('Monday', 'Friday'), next, tail].join(', ')]) {
    await assert.rejects(revise(value));
    assert.equal(await f.host.read(memoryPath), body);
  }
  await assert.rejects(f.submit({ ...learn, proof: { path: logPath, line }, rows: [
    { at: 0, before, after: '- ' + next + ' (You said · 2026-12-27)' },
    { at: 1, before: extra, after: null }
  ] }));
  assert.equal(await f.host.read(memoryPath), body);
  assert.ok(await revise([meeting, next, tail].join(', ')));
  assert.equal(await f.host.read(memoryPath), body.replace(writing, next).replace('2026-12-26', '2026-12-27'));
});

test('a saved correction cannot mix a new decision with part of an old phrase', async () => {
  for (const [subject, first, next, remainder] of [
    ['the meeting is scheduled for ', 'Monday, 9 AM', 'Friday at 2 PM', ', 9 AM'],
    ['the meeting is scheduled for ', 'Monday, near the east entrance', 'Friday', ', near the east entrance'],
    ['第二章的例子用', '《你好，世界》', '《春天》', '，世界》']
  ] as const) {
    const f = memoryVault();
    const line = '- 10:30 User decision · About you: ' + subject + next;
    const before = '- ' + subject + first + ' (You said · 2026-12-26)';
    const after = '- ' + subject + next + remainder + ' (You said · 2026-12-27)';
    const original = '## Your rules\n\n## About you\n' + before + '\n';
    f.app.vault.seedFile(memoryPath, original);
    await f.submit({ ...log, facts: [line] });
    await assert.rejects(f.submit({ ...learn, proof: { path: logPath, line }, rows: [{ at: 0, before, after }] }));
    assert.equal(await f.host.read(memoryPath), original);
  }
});
