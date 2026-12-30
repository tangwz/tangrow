import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import { projectMarker } from '../src/bot/project-history';
import { sections } from '../src/engine/memory-patch';
import type { BotHost, ViewHost } from '../src/bot/host';
import { BotPanel } from '../src/bot/view/panel';
import { ViewElement } from './fixtures/bot-view';
import { app } from './fixtures/bot-app';

function fixture(vault = 'one', databases = new IDBFactory()) {
  const local = new Map<string, unknown>();
  const reads: string[] = [];
  const effects: string[] = [];
  const files = new Map([
    ['Projects/Atlas.md', '- [ ] Atlas 📅 2026-12-25 #bot'],
    ['Projects/Notes/Plan.md', 'Never read the body'],
    ['Private/Private.md', 'Private'],
    ['Archive/Old.md', 'Archive'],
    ['Projects/Hidden.md', 'Hidden'],
    ['Helper/Bot 记忆.md', '## 你定的\n- My rule\n## 关于你\n- A fact\n## 项目 · Atlas\n- A detail\n## 项目 · Other\n- Unrelated detail'],
    ['Helper/Bot 日志/2026-12-20.md', '## 今天发生的事\n- Older'],
    ['Helper/Bot 日志/2026-12-25.md', '## 今天发生的事\n' + Array.from({ length: 64 }, (_, i) => '- fact ' + i).join('\n') + '\n## 记下的\n- not an event'],
    ['Helper/Bot 日志/2026-12-26.md', '## 今天发生的事\n- From today']
  ]);
  const connection = { id: 'custom', model: 'local', label: 'My service', recipient: 'first', isDefault: true };
  const connections = [connection];
  const tasks = [
    { path: 'Projects/Atlas.md', line: 0, text: 'Atlas 📅 2026-12-25 #bot', done: false },
    { path: 'Projects/Notes/Plan.md', line: 0, text: 'Plan ⏳ 2026-12-27', done: false },
    { path: 'Projects/Hidden.md', line: 0, text: 'Hidden 📅 2026-12-26', done: false },
    { path: 'Private/Private.md', line: 0, text: 'Private ⏳ 2026-12-26', done: false }
  ];
  const excluded = ['Private'];
  const exclusions = { supportFolder: 'Helper', archiveFolder: 'Archive', aiExcludedFolders: excluded };
  const fields = (path: string) => path.endsWith('/Hidden.md') ? { tangrow_ai: false } : {};
  const host: BotHost = {
    loadLocal: key => structuredClone(local.get(key)),
    saveLocal: (key, value) => { effects.push('local'); if (value === null) local.delete(key); else local.set(key, structuredClone(value)); },
    vaultId: () => vault,
    databases: () => { effects.push('database'); return databases; },
    connections: () => connections,
    today: () => '2026-12-26',
    index: () => ({
      tasks, ready: true, laterTag: 'later',
      notes: [...files.keys()].map(path => ({ path, modified: 1798156800000, fields: fields(path) })),
      exclusions,
      projects: [{ name: 'Atlas', path: 'Projects/Atlas.md', notePath: 'Projects/Atlas.md', status: 'open',
        tasks: [tasks[0]!, tasks[2]!], notes: [{ path: 'Projects/Atlas.md' }] }],
      original: task => files.get(task.path)?.startsWith('- [') ? files.get(task.path) : undefined
    }),
    note: path => files.has(path) ? { exclusions, fields: fields(path) } : null,
    read: async path => { reads.push(path); return { body: files.get(path)!, fields: null }; }
  };
  return { bot: createBot(host)!, host, files, local, reads, effects, connections, tasks, excluded };
}

const choice = { connection: 'custom', folders: [], memory: false, log: true };

test('only a user opening setup reads the current task index and cancellation has no side effects', async () => {
  const { bot, host, effects, reads, tasks, files } = fixture();
  const before = [...files];
  assert.equal(bot.established, false);
  const index = host.index;
  host.index = () => ({ ...index(), ready: false });
  assert.equal(bot.preview().loading, true);
  host.index = index;
  const today = bot.preview();
  assert.deepEqual(today.tasks.map(t => [t.raw, t.due, t.overdue]), [['- [ ] Atlas 📅 2026-12-25 #bot', '2026-12-25', true]]);
  assert.deepEqual(reads, []);
  const review = await bot.review();
  assert.deepEqual(review.tasks.map(t => t.title), ['Atlas', 'Plan']);
  assert.deepEqual(review.projects.map(p => [p.name, p.open]), [['Atlas', 1]]);
  assert.deepEqual(review.folders.map(f => [f.path, f.count]), [['Projects', 2], ['Projects/Notes', 1]]);
  assert.match(review.memory.join(' '), /My rule.*A fact/);
  assert.doesNotMatch(review.memory.join(' '), /A detail|Unrelated detail/);
  assert.equal(review.log.length, 60);
  assert.equal(review.log.at(-1), '- fact 63');
  assert.deepEqual(reads.sort(), ['Helper/Bot 日志/2026-12-25.md', 'Helper/Bot 记忆.md'].sort());
  bot.cancel();
  assert.equal(await bot.confirm(review, choice), false);
  tasks.length = 0;
  assert.deepEqual(bot.preview(), { loading: false, tasks: [] });
  assert.deepEqual(effects, []);
  assert.deepEqual([...files], before);
});

test('setup previews the same visible log sections as lookup', async () => {
  const { bot, files } = fixture();
  files.set('Helper/Bot 日志/2026-12-25.md', ['## Private notes', '', '<!--', '## What happened today', '-->', '',
    'Confidential details', '## 今天发生的事', '%% 私有 %%', '<pre>私有</pre>', '<span>私有</span>', '示例 `<!--`', '~~~', '%%', '~~~',
    '- [ ] 公开任务', '## Private %% note %%', 'Confidential details', '<div>', '## 今天发生的事', 'Confidential details'].join('\n'));
  assert.deepEqual((await bot.review()).log, ['示例 `<!--`', '- [ ] 公开任务']);
});

test('log review hides inline markup, split references and private sections without reading linked notes', async () => {
  const { bot, files, reads } = fixture();
  files.set('Helper/Bot 日志/2026-12-25.md', ['## What happened today', 'Read [HiddenAlias', '%% annotation', '%%',
    'plan](../../Private/Client.md)', '- [ ] Prepare <span hidden>Confidential</span>', 'Keep [public](../../Projects/Atlas.md)',
    '', 'Private notes <!--', 'internal -->', '---', 'Confidential details', '## 今天发生的事', '- [ ] Visible action'].join('\n'));
  const { log } = await bot.review();
  assert.match(log.join(' '), /Keep \[public\].*Visible action/);
  assert.doesNotMatch(log.join(' '), /HiddenAlias|Client\.md|Confidential|Prepare/);
  assert.ok(reads.every(path => path.startsWith('Helper/')));
});

test('log preview keeps public entries around hidden headings, comments and angle destinations', async () => {
  const { bot, files, reads } = fixture();
  files.set('Project Files/Agenda.md', 'Do not read');
  files.set('Helper/Bot 日志/2026-12-25.md', ['## What happened today', 'Before', 'Done <em>today', '', '## Recorded',
    'First item</em>', 'Confidential details', '## 今天发生的事', 'Done <!-- today', '', '## Personal', '-->',
    'Confidential comment tail', '## 今天发生的事', '<!--', '~~~', '-->', 'Read [memory',
    'plan](../../Private/Private.md)', 'Keep nearby', '', '[Agenda](<Project Files/Agenda.md>)', '',
    '[Agenda]: <Project Files/Agenda.md>', '- [ ] First action', '## Personal', 'Confidential tail',
    '## What happened today', '- [ ] Last action'].join('\r\n'));
  const preview = (await bot.review()).log.join('\n');
  assert.match(preview, /Before.*Keep nearby.*\[Agenda\]\(<Project Files\/Agenda.md>\).*\[Agenda\]: <Project Files\/Agenda.md>.*First action.*Last action/s);
  assert.doesNotMatch(preview, /Confidential|Private|plan\]/);
  assert.ok(reads.every(path => path.startsWith('Helper/')));
});

test('log preview accepts definitions after standalone HTML comments and still filters private targets and headings', async () => {
  const { bot, files, reads, excluded } = fixture();
  files.set('Team Files/Plan.md', 'Do not read');
  for (const eol of ['\n', '\r\n']) for (const comment of ['<!-- references -->', '  <!-- references --> \t']) {
    files.set('Helper/Bot 日志/2026-12-25.md', ['# Log', '## What happened today', '- [ ] Before task', '', comment,
      '[plan]: <Team Files/Plan.md>', '', '- [ ] Middle task [Work plan][plan]', '## Personal', '- [ ] Confidential task',
      '', '## 今天发生的事', '- [ ] After task', '## Personal', '<!--', '## Private -->', '[label]: <Project Files/Agenda.md>',
      '## What happened today', '- [ ] Confidential tail', '</Project>'].join(eol));
    assert.deepEqual((await bot.review()).log, ['- [ ] Before task', '[plan]: <Team Files/Plan.md>',
      '- [ ] Middle task [Work plan][plan]', '- [ ] After task']);
    excluded.push('Team Files');
    assert.deepEqual((await bot.review()).log, ['- [ ] Before task', '[…]', '- [ ] Middle task […]', '- [ ] After task']);
    excluded.pop();
  }
  assert.ok(reads.every(path => path.startsWith('Helper/')));
});

test('log preview distinguishes filename punctuation from tags in paragraph continuations', async () => {
  const { bot, files, reads } = fixture();
  const target = "Team Files/Pat's Plan.md";
  files.set(target, 'Do not read');
  for (const eol of ['\n', '\r\n']) {
    files.set('Helper/Bot 日志/2026-12-25.md', ['## 今天发生的事', 'Before', '## Personal', 'Regular prose',
      '[label]: <div hidden section.md>', '## What happened today', '- [ ] ConfidentialMarker', '</div>',
      '## 今天发生的事', '[Plan](<' + target + '>)', '', '[Plan]: <' + target + '>', '- [ ] After'].join(eol));
    assert.deepEqual((await bot.review()).log, ['Before', '[Plan](<' + target + '>)', '[Plan]: <' + target + '>', '- [ ] After']);
  }
  assert.ok(reads.every(path => path.startsWith('Helper/')));
});

test('missing or unsupported connections, stale recipients and widened folders cannot be confirmed', async () => {
  const { bot, connections, local } = fixture();
  const saved = connections.pop()!;
  const none = await bot.review();
  assert.deepEqual(none.connections, []);
  assert.equal(await bot.confirm(none, choice), false);
  connections.push({ ...saved, id: 'doubao-cli' }, { ...saved, isDefault: false });
  const review = await bot.review();
  assert.deepEqual(review.connections.map(c => c.id), ['custom']);
  assert.equal(review.connections.some(c => c.isDefault), false);
  connections[1]!.recipient = 'changed';
  assert.equal(await bot.confirm(review, choice), false);
  assert.equal(await bot.confirm(await bot.review(), { ...choice, folders: ['Private'] }), false);
  assert.equal(local.size, 0);
});

test('zero folders and independent grants persist only in this vault, without caching titles or bodies', async () => {
  const { bot, host, local, effects, connections } = fixture();
  assert.equal(await bot.confirm(await bot.review(), choice), true);
  assert.equal(bot.established, true);
  assert.deepEqual(effects, ['local']);
  assert.doesNotMatch(JSON.stringify([...local]), /Atlas|My rule|fact 63/);
  bot.stop();
  const restart = createBot(host)!;
  assert.deepEqual(restart.grants, choice);
  assert.equal(fixture('two').bot.established, false);
  const update = { ...choice, folders: ['Projects'], memory: true, log: false };
  assert.equal(await restart.confirm(await restart.review(update), update), true);
  assert.deepEqual(createBot(host)!.grants, update);
  connections[0]!.recipient = 'different';
  assert.equal(restart.authorized(), false);
  assert.equal(createBot(host)!.authorized(), false);
});

test('other exclusions still win over Bot-specific exceptions and cancel wins during a slow confirmation', async () => {
  const { host, bot, excluded, local, reads } = fixture();
  excluded.push('Helper/Bot 日志');
  host.read = async path => { reads.push(path); return { body: '## 你定的\n- Private', fields: { tangrow_ai: false } }; };
  const review = await bot.review();
  assert.deepEqual(review.memory, []);
  assert.deepEqual(review.log, []);
  assert.equal(review.memoryPath, undefined);
  assert.equal(review.logPath, undefined);
  assert.deepEqual(reads, ['Helper/Bot 记忆.md']);
  const pending = bot.confirm(review, choice);
  bot.cancel();
  assert.equal(await pending, false);
  assert.equal(local.size, 0);
});

test('remove clears only this vault’s Bot state, keeps ordinary chats and notes and requires fresh setup', async () => {
  const databases = new IDBFactory();
  for (const name of ['tangrow:bot:v1:one', 'tangrow:bot:v1:two', 'tangrow:chat:v1:one']) {
    await new Promise<void>((resolve, reject) => {
      const open = databases.open(name);
      open.onsuccess = () => { open.result.close(); resolve(); };
      open.onerror = () => reject(open.error);
    });
  }
  const { bot, host, files, local } = fixture('one', databases);
  const original = [...files];
  const review = await bot.review();
  assert.equal(await bot.confirm(review, choice), true);
  await bot.remove();
  assert.equal(local.size, 0);
  assert.deepEqual((await databases.databases()).map(db => db.name).sort(), ['tangrow:bot:v1:two', 'tangrow:chat:v1:one']);
  assert.deepEqual([...files], original);
  assert.equal(createBot(host)!.established, false);
  assert.equal(await bot.confirm(review, choice), false);
  files.set('Helper/Bot 记忆.md', '## 你定的\n- Fresh');
  const next = await bot.review();
  assert.match(next.memory.join(' '), /Fresh/);
  assert.equal(await bot.confirm(next, { ...choice, memory: true, log: false }), true);
});

test('manual scope never grants implicit sources and disabling memory also excludes its copies from logs and history', async () => {
  const { bot, files } = fixture();
  files.set('Helper/Bot 日志/2026-12-25.md', '## 今天发生的事\n- 08:10 Filed a draft\n- 09:12 「你定的」里加了一行：Old rule\n## 记下的\n- 顶掉 · 关于你：New rule。原来是：Old rule');
  const review = await bot.review();
  assert.deepEqual(review.log, ['- 08:10 Filed a draft']);
  assert.equal(await bot.confirm(review, { ...choice, folders: ['Projects'] }), true);
  assert.equal(await bot.permits(log), true);
  assert.equal(await bot.permits(memory), false);
  assert.equal(await bot.permits({ ...log, fromMemory: true, memoryPath: memory.path }), false);
  assert.equal(await bot.permits(log, ['Projects/Atlas.md']), false);
  assert.equal(await bot.permits({ kind: 'note', path: 'Projects/Notes/Plan.md' }, ['Projects/Atlas.md']), false);
  assert.equal(await bot.permits({ kind: 'note', path: 'Projects/Atlas.md' }, ['Projects/Atlas.md']), true);
  assert.equal(await bot.permits({ kind: 'note', path: 'Projects/Hidden.md' }), false);
  assert.equal(await bot.permits({ kind: 'note', path: 'Helper/Bot 记忆.md' }, ['Helper/Bot 记忆.md']), false);
  assert.equal(await bot.confirm(await bot.review({ memory: true, log: true }), { ...choice, memory: true }), true);
  assert.equal(await bot.permits(memory, ['Projects/Atlas.md']), false);
  assert.equal(await bot.permits(memory), true);
  assert.equal(await bot.permits({ kind: 'note', path: 'Projects/Atlas.md' }), false);
});

test('a corrupt grant or unavailable storage fails closed without affecting the panel', async () => {
  const { bot, local, host } = fixture();
  const review = await bot.review();
  host.saveLocal = () => { throw new Error('storage unavailable'); };
  await assert.rejects(bot.confirm(review, choice));
  assert.equal(bot.established, false);
  local.set('tangrow-bot-v1', { ...choice, version: 1, folders: ['..'], recipient: 'first', model: 'local' });
  assert.equal(createBot(host)!.established, false);
  host.loadLocal = () => { throw new Error('storage unavailable'); };
  assert.equal(createBot(host)!.established, false);
});

const memory = { kind: 'memory', path: 'Helper/Bot 记忆.md' } as const;
const log = { kind: 'log', path: 'Helper/Bot 日志/2026-12-25.md' } as const;

test('previously previewed memory and log sources lose access on exclusion, opt-out or disappearance', async () => {
  const { host, bot, excluded, files } = fixture();
  const optOut = new Set<string>();
  const index = host.index;
  host.index = () => {
    const current = index();
    return { ...current, notes: current.notes.map(n => optOut.has(n.path) ? { ...n, fields: { tangrow_ai: 'false' } } : n) };
  };
  const derived = { ...log, fromMemory: true, memoryPath: memory.path };
  assert.ok(await bot.confirm(await bot.review(), { ...choice, memory: true }));
  const check = async (access: boolean[]) => {
    for (const active of [bot, createBot(host)!]) {
      assert.deepEqual(await Promise.all([memory, log, derived].map(source => active.permits(source))), access);
    }
  };
  await check([true, true, true]);
  excluded.push('Helper');
  const hidden = await bot.review();
  assert.deepEqual([hidden.memory, hidden.log], [[], []]);
  await check([false, false, false]);
  excluded.pop();
  optOut.add(memory.path);
  await check([false, true, false]);
  optOut.clear();
  optOut.add(log.path);
  await check([true, false, false]);
  optOut.clear();
  await check([true, true, true]);
  assert.equal(await bot.permits({ ...memory, path: 'Helper/Other.md' }), false);
  assert.equal(await bot.permits({ ...log, path: 'Helper/Bot 日志/2026-12-26.md' }), false);
  files.delete(memory.path);
  files.delete(log.path);
  await check([false, false, false]);
});

test('confirmation persists only the exact grants at the time of the click', async () => {
  const { bot, host } = fixture();
  const offered = { ...choice, folders: [] as string[] };
  const result = bot.confirm(await bot.review(), offered);
  offered.memory = true;
  offered.log = false;
  offered.folders.push('NotOffered');
  assert.equal(await result, true);
  assert.deepEqual(bot.grants, choice);
  bot.stop();
  assert.deepEqual(createBot(host)!.grants, choice);
});

test('a blocked removal revokes access through restart until the existing connection closes', async () => {
  const databases = new IDBFactory();
  const { bot, host, local } = fixture('one', databases);
  assert.ok(await bot.confirm(await bot.review(), choice));
  const open = databases.open('tangrow:bot:v1:one');
  const db = await new Promise<IDBDatabase>(resolve => { open.onsuccess = () => resolve(open.result); });
  const blocked = Promise.withResolvers<void>();
  const remove = databases.deleteDatabase.bind(databases);
  databases.deleteDatabase = name => {
    const request = remove(name);
    request.addEventListener('blocked', () => blocked.resolve());
    return request;
  };
  let outcome = 'pending';
  let notified = false;
  const removal = bot.remove(() => { notified = true; }).then(() => { outcome = 'done'; }, () => { outcome = 'failed'; });
  try {
    await blocked.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(outcome, 'pending');
    assert.equal(bot.removal, 'blocked');
    assert.ok(notified);
    for (const instance of [bot, createBot(host)!]) {
      assert.equal(instance.authorized(), false);
      assert.equal(await instance.permits(log), false);
      assert.equal(instance.grants, null);
      assert.equal(await instance.confirm(await instance.review(), choice), false);
    }
  } finally {
    db.close();
    await removal;
  }
  assert.equal(outcome, 'done');
  assert.equal(bot.removal, null);
  assert.equal(local.size, 0);
  assert.deepEqual(await databases.databases(), []);
  assert.equal(createBot(host)!.established, false);
});

test('a failed removal stays revoked and can be retried on restart', async () => {
  const { bot, host, local } = fixture();
  assert.ok(await bot.confirm(await bot.review(), choice));
  const factory = host.databases;
  host.databases = () => { throw new Error('unavailable'); };
  await assert.rejects(bot.remove(), /unavailable/);
  assert.equal(bot.authorized(), false);
  const retry = createBot(host)!;
  assert.equal(retry.authorized(), false);
  assert.equal(retry.removal, 'retry');
  assert.equal(await retry.confirm(await retry.review(), choice), false);
  host.databases = factory;
  await retry.remove();
  assert.equal(local.size, 0);
  assert.equal(createBot(host)!.removal, null);
});

test('live exclusions, missing files and failed reads block both sources and their dependencies', async () => {
  const { bot, host, reads } = fixture();
  const derived = { ...log, fromMemory: true, memoryPath: memory.path };
  assert.ok(await bot.confirm(await bot.review(), { ...choice, memory: true }));
  const original = host.read;
  let blocked: string = memory.path;
  host.read = async path => path === blocked || blocked === '*'
    ? { fields: { tangrow_ai: false }, body: '## About you\n- Private' } : original(path);
  assert.equal(await bot.permits(memory), false);
  assert.equal(await bot.permits(log), true);
  assert.equal(await bot.permits(derived), false);
  blocked = log.path;
  assert.equal(await bot.permits(memory), true);
  assert.equal(await bot.permits(log), false);
  assert.equal(await bot.permits(derived), false);
  blocked = '*';
  const preview = await bot.review();
  assert.deepEqual([preview.memory, preview.log], [[], []]);
  for (const source of [memory, log, derived]) assert.equal(await createBot(host)!.permits(source), false);
  host.read = async () => null;
  assert.equal(await bot.permits(derived), false);
  host.read = async () => { throw new Error('read failed'); };
  for (const source of [memory, log, derived]) assert.equal(await bot.permits(source), false);
  host.read = original;
  reads.length = 0;
  assert.equal(await bot.permits(derived), true);
  assert.deepEqual(reads.sort(), [memory.path, log.path].sort());
});

test('scope and both grants are checked before reading, and ordinary notes use only a direct lookup', async () => {
  const { bot, host, reads } = fixture();
  assert.ok(await bot.confirm(await bot.review(), choice));
  reads.length = 0;
  assert.equal(await bot.permits(memory), false);
  assert.equal(await bot.permits({ ...log, fromMemory: true, memoryPath: memory.path }), false);
  assert.equal(await bot.permits(log, ['Projects/Atlas.md']), false);
  assert.equal(await bot.permits({ ...log, path: 'Helper/Other.md' }), false);
  assert.deepEqual(reads, []);
  assert.ok(await bot.confirm(await bot.review({ memory: true, log: true }), { ...choice, memory: true }));
  reads.length = 0;
  assert.equal(await bot.permits({ ...log, fromMemory: true }), false);
  assert.equal(await bot.permits({ ...log, fromMemory: true, memoryPath: 'Helper/Other.md' }), false);
  assert.equal(await bot.permits(memory, ['Projects/Atlas.md']), false);
  assert.deepEqual(reads, []);
  assert.equal(await bot.permits(log), true);
  assert.deepEqual(reads, [log.path]);
  reads.length = 0;
  const path = 'Projects/Atlas.md';
  let scans = 0;
  const index = host.index;
  host.index = () => { scans++; return index(); };
  assert.equal(await bot.permits({ kind: 'note', path }), false);
  assert.deepEqual(reads, []);
  assert.equal(await bot.permits({ kind: 'note', path }, [path]), true);
  assert.equal(scans, 0);
  host.read = async () => ({ fields: { tangrow_ai: false }, body: '' });
  assert.equal(await bot.permits({ kind: 'note', path }, [path]), false);
});

test('a read already in flight cannot outlive consent, its recipient or current exclusions', async () => {
  for (const change of ['remove', 'stop', 'reconfirm', 'recipient', 'exclude']) {
    const { bot, host, connections, excluded } = fixture();
    assert.ok(await bot.confirm(await bot.review(), { ...choice, memory: true }));
    const read = host.read;
    const barrier = Promise.withResolvers<void>();
    host.read = async path => { await barrier.promise; return read(path); };
    const pending = bot.permits(memory);
    host.read = read;
    if (change === 'remove') await bot.remove();
    if (change === 'stop') bot.stop();
    if (change === 'reconfirm') assert.ok(await bot.confirm(await bot.review(), choice));
    if (change === 'recipient') connections[0]!.recipient = 'changed';
    if (change === 'exclude') excluded.push('Helper');
    barrier.resolve();
    assert.equal(await pending, false, change);
  }
});

test('an open consent preview expires across panes and reauthorizing a source requires a fresh local preview', async () => {
  const { bot, files, reads } = fixture();
  const both = { ...choice, memory: true };
  assert.ok(await bot.confirm(await bot.review(), both));
  const first = await bot.review();
  const second = await bot.review();
  assert.ok(bot.previewCurrent(first));
  assert.ok(await bot.confirm(second, choice));
  assert.equal(bot.previewCurrent(first), false);
  reads.length = 0;
  const denied = await bot.review();
  assert.deepEqual(denied.memory, []);
  assert.equal(denied.memoryPath, undefined);
  assert.ok(denied.log.length);
  files.set(memory.path, '## 你定的\n- Fresh');
  const update = { ...both, log: false };
  assert.equal(await bot.confirm(denied, update), false);
  assert.equal(reads.includes(memory.path), false);
  reads.length = 0;
  const fresh = await bot.review(update);
  assert.ok(bot.previewCurrent(fresh));
  assert.deepEqual(fresh.memory, ['你定的', '- Fresh']);
  assert.deepEqual(fresh.log, []);
  assert.equal(fresh.logPath, undefined);
  assert.deepEqual(reads, [memory.path]);
  assert.deepEqual(bot.grants, choice);
  assert.ok(await bot.confirm(fresh, update));
  assert.deepEqual(reads, [memory.path, memory.path]);
  assert.deepEqual(bot.grants, update);
  assert.equal(bot.previewCurrent(first), false);
});

test('a delayed consent preview cannot display excluded or opted-out notes', async () => {
  const { bot, host, excluded } = fixture();
  assert.ok(await bot.confirm(await bot.review(), { ...choice, memory: true }));
  const index = host.index;
  host.index = () => {
    const snapshot = index();
    return { ...snapshot, exclusions: { ...snapshot.exclusions, aiExcludedFolders: [...excluded] } };
  };
  const delayed = bot.review();
  excluded.push('Helper');
  const seen = await delayed;
  assert.equal(seen.memoryPath, memory.path);
  assert.equal(bot.previewCurrent(seen), false);
  const hidden = await bot.review();
  assert.equal(hidden.memoryPath, undefined);
  assert.equal(hidden.logPath, undefined);
  excluded.pop();
  const fresh = await bot.review();
  assert.ok(bot.previewCurrent(fresh));
  const original = host.note;
  host.note = path => path === memory.path ? { ...original(path)!, fields: { tangrow_ai: false } } : original(path);
  assert.equal(bot.previewCurrent(fresh), false);
  assert.equal(await bot.confirm(fresh, { ...choice, memory: true }), false);
});

const neither = { ...choice, log: false };
const nextFrame = () => new Promise<void>(resolve => setImmediate(resolve));

async function consentPanel(f = fixture()) {
  const { bot, host, reads, effects } = f;
  host.request = async () => { effects.push('model'); return assert.fail('preview must stay local'); };
  assert.ok(await bot.confirm(await bot.review(), neither));
  const root = Object.assign(new ViewElement(), { ownerDocument: { activeElement: null }, contains: () => false,
    querySelector: () => null, removeClass() {} });
  let notify!: () => void;
  const view: Partial<ViewHost> = {
    language: () => 'en', observeStatusBar: () => undefined, setIcon() {},
    subscribe(listener) { notify = listener; return () => {}; },
    chat: (_, actions) => ({ mount: actions.sessions, destroy() {}, refresh() {}, showConversations() {}, startConversation() {} })
  };
  const panel = new BotPanel({ contentEl: root } as unknown as ConstructorParameters<typeof BotPanel>[0],
    view as ViewHost, bot, new EventTarget());
  panel.mount();
  panel.openSettings();
  const button = (text: string) => root.all().find(el => el.tag === 'button' && el.text === text)!;
  const field = (text: string) => root.querySelectorAll('label').find(el => el.text.startsWith(text))!.querySelectorAll('input')[0]!;
  const check = (input: ViewElement, checked: boolean) => Object.assign(input, { checked }).dispatchEvent(new Event('change'));
  reads.length = 0;
  effects.length = 0;
  button('Manage read access').click();
  await nextFrame();
  assert.deepEqual(reads, []);
  assert.doesNotMatch(root.text, /My rule|fact 63/);
  return { ...f, root, panel, notify, button, field, check };
}

test('selecting a previously excluded source previews it locally, preserves other choices and rejects changed content', async () => {
  for (const memoryOnly of [true, false]) {
    const { root, bot, files, panel, reads, effects, button, field, check } = await consentPanel();
    const path = memoryOnly ? memory.path : log.path;
    const name = memoryOnly ? 'Allow existing Bot memory' : 'Allow facts from Bot logs';
    const title = memoryOnly ? '## Your rules' : '## What happened today';
    files.set(path, title + '\n- Rechecked');
    check(field('Projects · Notes'), true);
    check(field(name), true);
    const save = button('Save access');
    assert.ok(save.disabled);
    save.click();
    await nextFrame();
    assert.equal(save.disabled, false);
    const preview = root.querySelectorAll('details').find(el => el.text.includes('Rechecked'));
    assert.ok(preview && 'open' in preview && preview.open);
    assert.deepEqual(reads, [path]);
    assert.deepEqual(bot.grants, neither);
    assert.ok(!effects.includes('local'));
    files.set(path, title + '\n- Changed');
    save.click();
    await nextFrame();
    assert.deepEqual(reads, [path, path]);
    assert.ok(button('Review again'));
    assert.doesNotMatch(root.text, /Rechecked|Changed/);
    assert.deepEqual(bot.grants, neither);
    button('Review again').click();
    await nextFrame();
    assert.deepEqual(reads, [path, path]);
    check(field('Projects · Notes'), true);
    check(field(name), true);
    await nextFrame();
    assert.match(root.text, /Changed/);
    button('Save access').click();
    await nextFrame();
    assert.deepEqual(bot.grants, { ...neither, folders: ['Projects'], backgroundFolders: [], memory: memoryOnly, log: !memoryOnly });
    assert.deepEqual(reads, [path, path, path, path]);
    assert.deepEqual(effects.filter(effect => effect !== 'database'), ['local']);
    panel.destroy();
  }
});

test('cancel, uncheck and another window revoking access invalidate delayed reauthorization previews', async () => {
  for (const change of ['uncheck', 'back', 'revoke', 'exclude']) {
    const { root, bot, host, local, panel, notify, button, field, check, reads, excluded } = await consentPanel();
    const barrier = Promise.withResolvers<void>();
    const read = host.read;
    const index = host.index;
    host.index = () => {
      const snapshot = index();
      return { ...snapshot, exclusions: { ...snapshot.exclusions, aiExcludedFolders: [...excluded] } };
    };
    host.read = async path => { const result = await read(path); await barrier.promise; return result; };
    const input = field('Allow existing Bot memory');
    const save = button('Save access');
    check(input, true);
    assert.ok(save.disabled);
    host.read = read;
    if (change === 'uncheck') check(input, false);
    if (change === 'back') button('Back').click();
    if (change === 'revoke') { local.clear(); notify(); }
    if (change === 'exclude') { excluded.push('Helper'); notify(); }
    await nextFrame();
    barrier.resolve();
    await nextFrame();
    assert.doesNotMatch(root.text, /My rule|fact 63/);
    if (change === 'uncheck') {
      assert.equal(save.disabled, false);
      save.click();
    } else {
      if (change !== 'back') assert.ok(button('Review again'), change);
      check(input, true);
      save.click();
    }
    await nextFrame();
    assert.deepEqual(reads, [memory.path], change);
    assert.deepEqual(bot.grants, change === 'revoke' ? null : neither);
    panel.destroy();
  }
});

test('memory can be toggled independently while the log preview stays limited to ordinary facts', async () => {
  for (const enable of [true, false]) {
    const { root, bot, files, panel, effects, button, field, check } = await consentPanel();
    files.set(log.path, '## What happened today\n- Ordinary fact\n- Memory: private habit\n## Recorded\n- Another private habit');
    check(field('Allow facts from Bot logs'), true);
    await nextFrame();
    const toggle = field('Allow existing Bot memory');
    check(toggle, true);
    await nextFrame();
    assert.match(root.text, /My rule/);
    if (!enable) {
      check(toggle, false);
      await nextFrame();
      assert.doesNotMatch(root.text, /My rule/);
    }
    assert.match(root.text, /Ordinary fact/);
    assert.doesNotMatch(root.text, /private habit|Review again/);
    assert.deepEqual(bot.grants, neither);
    button('Save access').click();
    await nextFrame();
    assert.deepEqual(bot.grants, { ...choice, memory: enable });
    assert.ok(!effects.includes('model'));
    panel.destroy();
  }
});

test('confirming rechecks only selected sources and cannot grant a source absent from the chosen scope', async () => {
  const { bot, reads, files } = fixture();
  files.delete(memory.path);
  assert.ok(await bot.confirm(await bot.review(), neither));
  const requested = { memory: false, log: true };
  const pending = bot.review(requested);
  requested.memory = true;
  const seen = await pending;
  reads.length = 0;
  assert.equal(await bot.confirm(seen, { ...choice, memory: true }), false);
  assert.ok(await bot.confirm(seen, neither));
  assert.deepEqual(reads, []);
});

test('a pending save cannot outlive a changed source, an unchecked box or an expired form', async () => {
  for (const change of ['revision', 'uncheck', 'exclude', 'back']) {
    const { root, bot, files, host, panel, notify, button, field, check, excluded, effects } = await consentPanel();
    const note = host.note;
    host.note = path => ({ ...note(path)!, revision: files.get(path) });
    const input = field('Allow existing Bot memory');
    check(input, true);
    await nextFrame();
    assert.match(root.text, /My rule/);
    const barrier = Promise.withResolvers<void>();
    const read = host.read;
    host.read = async path => { const result = await read(path); await barrier.promise; return result; };
    const save = button('Save access');
    save.click();
    assert.ok(save.disabled);
    if (change === 'revision') files.set(memory.path, '## Your rules\n- New');
    if (change === 'back') button('Back').click();
    if (change === 'uncheck') check(input, false);
    if (change === 'exclude') { excluded.push('Helper'); notify(); excluded.pop(); }
    barrier.resolve();
    await nextFrame();
    assert.deepEqual(bot.grants, neither, change);
    assert.ok(!effects.includes('local'), change);
    assert.doesNotMatch(root.text, /My rule/);
    if (change === 'uncheck') assert.equal(save.disabled, false);
    if (change === 'exclude' || change === 'revision') assert.ok(button('Review again'));
    panel.destroy();
  }
});

test('an open consent preview forgets changed memory and log bodies independently, including during a delayed read', async () => {
  for (const path of [memory.path, log.path]) for (const delayed of [true, false]) {
    const { root, host, files, reads, check, field, button, notify, panel } = await consentPanel();
    const note = host.note;
    host.note = file => ({ ...note(file)!, revision: files.get(file) });
    const read = host.read;
    const barrier = Promise.withResolvers<void>();
    host.read = async file => { const result = await read(file); if (delayed) await barrier.promise; return result; };
    const onlyMemory = path === memory.path;
    check(field(onlyMemory ? 'Allow existing Bot memory' : 'Allow facts from Bot logs'), true);
    await nextFrame();
    if (!delayed) {
      files.set(onlyMemory ? log.path : memory.path, 'Unselected change');
      notify();
      assert.match(root.text, onlyMemory ? /My rule/ : /fact 63/);
    }
    files.set(path, 'Replaced source');
    notify();
    barrier.resolve();
    await nextFrame();
    assert.ok(button('Review again'));
    assert.doesNotMatch(root.text, /My rule|fact 63|Replaced source/);
    assert.deepEqual(reads, [path]);
    panel.destroy();
  }
});

test('excluding the project during the final metadata read cancels consent even before a UI refresh', async () => {
  const { bot, host, excluded, effects } = fixture();
  const index = host.index;
  host.index = () => {
    const current = index();
    return { ...current, exclusions: { ...current.exclusions, aiExcludedFolders: [...excluded] } };
  };
  assert.ok(projectMarker(host, 'Atlas')?.release());
  const seen = await bot.review();
  assert.ok(seen.memory.some(line => line.includes('A detail')));
  const read = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  host.currentFields = async file => {
    assert.equal(file, 'Projects/Atlas.md');
    read.resolve();
    await resume.promise;
    return { fields: {} };
  };
  effects.length = 0;
  const saving = bot.confirm(seen, { ...choice, memory: true });
  await read.promise;
  excluded.push('Projects');
  resume.resolve();
  assert.equal(await saving, false);
  assert.equal(bot.grants, null);
  assert.deepEqual(effects, []);
});

test('a local unlink in another pane expires the open consent preview without a memory file change', async () => {
  const { bot, root, host, files, reads, check, field, button, notify, panel } = await consentPanel();
  const body = '## Project · Atlas\n- Confirmed project decision';
  files.set(memory.path, body);
  let refreshes = 0;
  Object.assign(host, app({ refresh() { refreshes++; notify(); } } as ViewHost));
  const unexpected = async () => assert.fail('Local unlink must not write a note');
  host.memory = { path: () => memory.path, read: async file => files.get(file) ?? null, receipts: () => [],
    folder: unexpected, submit: unexpected, undo: unexpected, log: unexpected };
  assert.ok(projectMarker(host, 'Atlas')?.release());
  check(field('Allow existing Bot memory'), true);
  await nextFrame();
  assert.match(root.text, /Confirmed project decision/);
  const other = bot.renames.review('grant', body, sections(body), () => true);
  const link = other.disconnects.get('Project · Atlas')!;
  assert.equal(link.synced, false);
  assert.equal(await link.disconnect(false), true);
  assert.equal(refreshes, 1);
  assert.ok(button('Review again'));
  assert.doesNotMatch(root.text, /Confirmed project decision/);
  assert.equal(files.get(memory.path), body);
  assert.deepEqual(reads, [memory.path]);
  panel.destroy();
});

function projectFolderFixture(id?: string) {
  const f = fixture();
  const { host, files } = f;
  const folder = 'Projects/Atlas';
  const note = folder + '/Atlas.md';
  files.set(note, '# Atlas');
  const fields = id ? { tangrow_id: id } : {};
  const inspect = host.note;
  host.note = path => path === note ? { ...inspect(path)!, fields } : inspect(path);
  const directory = {};
  let file = {};
  const index = host.index;
  host.indexRevision = () => 'stable';
  host.index = () => {
    const next = index();
    return { ...next, projectObject: path => path === folder ? directory : path === note ? file : null,
      notes: next.notes.map(item => item.path === note ? { ...item, fields } : item),
      projects: [{ ...next.projects[0]!, path: folder, notePath: note }] };
  };
  return { ...f, replace() { file = {}; } };
}

test('replacing a project note expires an open memory preview even when the folder and cached metadata match', async () => {
  const { bot, host, reads, replace } = projectFolderFixture();
  assert.ok(projectMarker(host, 'Atlas')?.release());
  const seen = await bot.review({ memory: true, log: false });
  assert.ok(seen.memory.some(line => line.includes('A detail')));
  assert.ok(bot.previewCurrent(seen));
  replace();
  assert.equal(bot.previewCurrent(seen), false);
  assert.deepEqual(reads, [memory.path]);
});

test('saving access rejects a project note replaced during the final memory read until reviewed again', async () => {
  const f = projectFolderFixture(crypto.randomUUID());
  const { bot, host, root, button, field, check, panel, effects } = await consentPanel(f);
  assert.ok(projectMarker(host, 'Atlas')?.release());
  effects.length = 0;
  const select = async () => {
    check(field('Allow existing Bot memory'), true);
    await nextFrame();
    assert.match(root.text, /A detail/);
  };
  await select();
  const read = host.read;
  host.read = async path => {
    const result = await read(path);
    if (path === memory.path) f.replace();
    return result;
  };
  button('Save access').click();
  await nextFrame();
  assert.deepEqual(bot.grants, neither);
  assert.deepEqual(createBot(host)!.grants, neither);
  assert.equal(effects.length, 0);
  assert.doesNotMatch(root.text, /A detail/);
  host.read = read;
  button('Review again').click();
  await nextFrame();
  await select();
  button('Save access').click();
  await nextFrame();
  assert.equal(bot.grants?.memory, true);
  assert.ok(!effects.includes('model'));
  panel.destroy();
});

test('turning memory off does not require the old project preview to stay current', async () => {
  const { bot, host, reads, replace } = projectFolderFixture(crypto.randomUUID());
  assert.ok(await bot.confirm(await bot.review(), { ...neither, memory: true }));
  assert.ok(projectMarker(host, 'Atlas')?.release());
  const seen = await bot.review();
  assert.ok(seen.memory.some(line => line.includes('A detail')));
  replace();
  assert.equal(bot.previewCurrent(seen), false);
  reads.length = 0;
  assert.ok(await bot.confirm(seen, neither));
  assert.deepEqual(bot.grants, neither);
  assert.deepEqual(reads, []);
});

test('only changes affecting a visible project or link expire consent, with no polling or body rereads', async () => {
  for (const change of ['excluded', 'id', 'closed', 'replaced', 'duplicate', 'linked']) {
    const { root, host, files, reads, check, field, button, notify, panel, excluded } = await consentPanel();
    files.set(memory.path, '## Project · Atlas\n- Project fact [[Projects/Notes/Plan]]');
    let scans = 0;
    let revision = 0;
    let duplicate = false;
    let object = {};
    const index = host.index;
    host.indexRevision = () => String(revision);
    host.index = () => {
      scans++;
      const next = index();
      return { ...next, projectObject: () => object, projects: duplicate
        ? [...next.projects, { ...next.projects[0]!, path: 'Duplicate' }] : next.projects };
    };
    assert.ok(projectMarker(host, 'Atlas')?.release());
    check(field('Allow existing Bot memory'), true);
    await nextFrame();
    const before = scans;
    for (let i = 0; i < 5; i++) notify();
    assert.equal(scans, before);
    files.set('Private/Private.md', 'Unrelated');
    revision++;
    notify();
    notify();
    assert.equal(scans, before + 1);
    assert.match(root.text, /Project fact .*Plan/);
    const note = host.note;
    if (change === 'excluded') excluded.push('Projects');
    if (change === 'linked') excluded.push('Projects/Notes');
    if (change === 'id' || change === 'closed') host.note = path => path === 'Projects/Atlas.md'
      ? { ...note(path)!, fields: change === 'id' ? { tangrow_id: crypto.randomUUID() } : { status: 'closed' } } : note(path);
    if (change === 'replaced') object = {};
    if (change === 'duplicate') { duplicate = true; revision++; }
    notify();
    assert.ok(button('Review again'), change);
    assert.doesNotMatch(root.text, /Project fact|Atlas|Plan/);
    assert.deepEqual(reads, [memory.path]);
    panel.destroy();
  }
});

test('task lines, linked targets and active project names expire without any project memory or log access', async () => {
  for (const source of ['task', 'link', 'project', 'folder', 'folder without revision']) {
    const { host, files, tasks, root, panel, button, reads, notify, excluded, bot } = await consentPanel();
    files.set('Actions/Today.md', '- [ ] Check [[Links/Source]]');
    files.set('Links/Source.md', 'Reference');
    tasks[1]!.path = 'Actions/Today.md';
    const index = host.index;
    let revision = 0;
    if (source !== 'folder without revision') host.indexRevision = () => String(revision);
    host.index = () => {
      const current = index();
      const project = { ...current.projects[0]!, name: 'Board', path: 'Work/Board',
        notePath: source.startsWith('folder') ? null : 'Projects/Atlas.md' };
      return { ...current, projects: [project] };
    };
    panel.openSettings();
    button('Manage read access').click();
    await nextFrame();
    assert.match(root.text, /Check .*Source/);
    assert.match(root.text, /Board/);
    const note = host.note;
    if (source.startsWith('folder')) { excluded.push('Work'); revision++; }
    else {
      const target = source === 'task' ? 'Actions/Today.md' : source === 'link' ? 'Links/Source.md' : 'Projects/Atlas.md';
      host.note = path => path === target ? { ...note(path)!, fields: { tangrow_ai: false } } : note(path);
    }
    notify();
    assert.ok(button('Review again'), source);
    assert.doesNotMatch(root.text, /Board|Source\]\]|Projects\/Atlas/);
    assert.deepEqual(reads, []);
    assert.deepEqual(bot.grants, neither);
    panel.destroy();
  }
});

test('excluding a separate task folder clears project memory that was only relevant through that task', async () => {
  const { root, host, files, tasks, reads, check, field, button, notify, panel, excluded } = await consentPanel();
  const path = 'Actions/Today.md';
  files.set(path, files.get('Projects/Atlas.md')!);
  tasks[0]!.path = path;
  assert.ok(projectMarker(host, 'Atlas')?.release());
  panel.openSettings();
  button('Manage read access').click();
  await nextFrame();
  check(field('Allow existing Bot memory'), true);
  await nextFrame();
  assert.match(root.text, /A detail/);
  excluded.push('Actions');
  notify();
  assert.ok(button('Review again'));
  assert.doesNotMatch(root.text, /A detail/);
  assert.deepEqual(reads, [memory.path]);
  panel.destroy();
});
