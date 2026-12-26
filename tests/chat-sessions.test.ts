import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { ChatSessions, matchesSearch, orderSessions, provisionalTitle, toRecord, type ChatSessionsDeps } from '../src/chat-sessions';
import { chatDatabaseName, indexedDbChatStore, memoryChatStore, readChatRecord, type ChatStore } from '../src/chat-store';
import { scopeKey, type ChatTurnOutcome, type ChatTurnRequest } from '../src/engine/chat';
import { translate } from '../src/i18n';

type Answer = (request: ChatTurnRequest) => Promise<ChatTurnOutcome>;

function answered(text: string, title: string | null = null, sent: Array<{ path: string; title: string }> = []): ChatTurnOutcome {
  return {
    state: 'answered', answer: { title, blocks: [{ text, evidence: sent.map((source, index) => ({ source: `S${index + 1}`, letter: 'A', path: source.path, title: source.title, quote: text.slice(0, 10), section: null })) }], dropped: 0 },
    sent: sent.map((source, index) => ({ letter: String.fromCharCode(65 + index), path: source.path, title: source.title, passage: false })),
    approval: null, sourceTokens: 10, usage: { input: 40, output: 8 }
  };
}

function sessions(options: { store?: () => ChatStore | null; forget?: ChatSessionsDeps['forget']; ask?: Answer; excluded?: Set<string>; missing?: Set<string>; kinds?: Record<string, string>; now?: () => number; contents?: Record<string, string>; read?: (path: string) => Promise<string | null> } = {}) {
  const asked: ChatTurnRequest[] = [];
  let clock = 1_000;
  const deps: ChatSessionsDeps = {
    store: options.store ?? (() => memoryChatStore()),
    forget: options.forget,
    read: options.read ?? (async (path) => options.contents?.[path] ?? null),
    askChat: (request) => { asked.push(request); request.onGenerating?.('Svc'); return (options.ask ?? (async () => answered('An answer.', 'Suggested title')))(request); },
    allowed: () => (path) => !(options.excluded ?? new Set()).has(path),
    exists: (path) => !(options.missing ?? new Set()).has(path),
    kind: (path) => options.kinds?.[path] ?? '',
    t: (source, values) => translate('en', source, values),
    describeError: (error) => error instanceof Error ? error.message : String(error),
    now: options.now ?? (() => (clock += 1_000)),
    id: (() => { let next = 0; return () => `s${++next}`; })()
  };
  return { manager: new ChatSessions(deps), asked };
}

const B = { path: 'Notes/随机退避压测.md', name: '随机退避压测' };
const A = { path: 'Notes/固定间隔压测.md', name: '固定间隔压测' };

test('conversations are stored in IndexedDB per vault and read back after a restart, with no note text', async () => {
  const factory = new IDBFactory();
  const store = () => indexedDbChatStore(factory, 'vault-1');
  const first = sessions({ store, ask: async () => answered('峰值从两个降为一个。', '两次压测的峰值差异', [{ path: B.path, title: B.name }]) });
  await first.manager.load();
  const session = first.manager.create([{ ...B, focus: '加入随机延迟后峰值降低' }]);
  session.addSource(A);
  await first.manager.ask(session, '两次实验有什么差别？');
  await first.manager.flush();
  first.manager.dispose();

  const other = sessions({ store: () => indexedDbChatStore(factory, 'vault-2') });
  await other.manager.load();
  assert.equal(other.manager.list().length, 0, 'another vault sees none of them');

  const again = sessions({ store });
  await again.manager.load();
  const [restored] = again.manager.list();
  assert.ok(restored);
  assert.equal(restored.title, '两次压测的峰值差异');
  assert.deepEqual(restored.anchor, { path: B.path, kind: 'selection' });
  assert.deepEqual(restored.sources.map((source) => source.path), [B.path, A.path]);
  assert.equal(restored.turns[0]!.answer!.blocks[0]!.text, '峰值从两个降为一个。');
  assert.deepEqual(restored.turns[0]!.usage, { input: 40, output: 8 });
  assert.deepEqual([restored.model, restored.effort], [null, null], 'room for the model picker of step 3');
  // Continuing after the restart sends the earlier turn as history.
  await again.manager.ask(restored, '能说明重试次数也少了吗？');
  assert.deepEqual(again.asked[0]!.history, [{ question: '两次实验有什么差别？', answer: '峰值从两个降为一个。' }]);
  assert.equal(again.asked[0]!.firstTurn, false);
  again.manager.dispose();
});

test('a turn saved while generating reads back as stopped; one still in the preview as cancelled', () => {
  const base = { v: 1, id: 'x', title: 't', titleEdited: false, anchor: null, created: 1, updated: 2, unread: false, sources: [], approval: null, sourceTokens: 0, model: null, effort: null };
  const record = readChatRecord({ ...base, turns: [
    { id: 1, question: 'q1', state: 'generating', started: 5, generating: 6 },
    { id: 2, question: 'q2', state: 'preparing', started: 7 }
  ] });
  assert.deepEqual(record?.turns.map((turn) => [turn.state, turn.ended]), [['stopped', 6], ['cancelled', 7]]);
  assert.equal(readChatRecord({ ...base, v: 2, turns: [] }), null, 'a record of another version is not read');
  assert.equal(readChatRecord({ ...base, turns: [{ id: 1, question: 5 }] }), null, 'a damaged record is not read');
});

test('a database this version cannot open, or one with damaged records, leaves the panel usable with a notice', async () => {
  const factory = new IDBFactory();
  // A newer Tangrow upgraded the database: this version cannot open it.
  await new Promise<void>((resolve) => {
    const open = factory.open(chatDatabaseName('vault'), 2);
    open.onupgradeneeded = () => open.result.createObjectStore('sessions', { keyPath: 'id' });
    open.onsuccess = () => { open.result.close(); resolve(); };
  });
  const newer = sessions({ store: () => indexedDbChatStore(factory, 'vault') });
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    await newer.manager.load();
    assert.equal(newer.manager.problem, 'load');
    const session = newer.manager.create();
    const turn = await newer.manager.ask(session, 'Still works?');
    assert.equal(turn?.state, 'answered', 'conversations go on in memory');
    await newer.manager.flush();
    assert.equal(newer.manager.problem, 'load', 'the notice stays: saved conversations were not read');
  } finally { console.error = original; }
  assert.ok(errors.length);

  // No IndexedDB at all.
  const missing = sessions({ store: () => null });
  await missing.manager.load();
  assert.equal(missing.manager.problem, 'load');

  // Damaged records are skipped and left in place; the readable ones load.
  const memory = memoryChatStore();
  const good = sessions({ store: () => memory });
  await good.manager.load();
  await good.manager.ask(good.manager.create(), 'Kept');
  await good.manager.flush();
  memory.records.set('bad', { id: 'bad', v: 1 } as never);
  const store: ChatStore = { ...memory, load: async () => { const { records } = await memory.load(); return { records: records.filter((record) => readChatRecord(record)), skipped: 1 }; } };
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const reread = sessions({ store: () => store });
    await reread.manager.load();
    assert.deepEqual(reread.manager.list().map((session) => session.title), ['Suggested title']);
    assert.equal(reread.manager.problem, null);
  } finally { console.warn = warn; }
});

test('a history retry cannot restore a conversation deleted while its snapshot was loading', async t => {
  const memory = memoryChatStore();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  const store: ChatStore = { ...memory, load: async () => {
    if (!reads++) throw Error('unavailable');
    const snapshot = await memory.load();
    started.resolve();
    await release.promise;
    return snapshot;
  } };
  t.mock.method(console, 'error', () => {});
  const { manager } = sessions({ store: () => store });
  await manager.load();
  const session = manager.create();
  await manager.ask(session, 'Remove me');
  await manager.flush();
  const refresh = manager.refreshHistory();
  await started.promise;
  const removed = manager.remove(session);
  release.resolve();
  await Promise.all([refresh, removed]);
  assert.equal(memory.records.size, 0);
  assert.deepEqual(manager.list(), []);
});

test('a failed write shows a notice that clears once a later write succeeds; a deleted database is written back', async () => {
  const memory = memoryChatStore();
  let failing = true;
  const flaky: ChatStore = { ...memory, put: async (record) => { if (failing) throw new Error('disk full'); await memory.put(record); } };
  const { manager } = sessions({ store: () => flaky });
  const original = console.error;
  console.error = () => undefined;
  try {
    await manager.load();
    const session = manager.create();
    await manager.ask(session, 'First');
    await manager.flush();
    assert.equal(manager.problem, 'save');
    failing = false;
    manager.rename(session, 'Renamed');
    await manager.flush();
    assert.equal(manager.problem, null);
    assert.equal(memory.records.get(session.id)?.title, 'Renamed');
  } finally { console.error = original; }

  const factory = new IDBFactory();
  let recreated = 0;
  const live = sessions({ store: () => indexedDbChatStore(factory, 'vault', { onRecreated: () => { recreated++; live.manager.restore(); } }) });
  await live.manager.load();
  await live.manager.ask(live.manager.create(), 'Before');
  await live.manager.ask(live.manager.create(), 'Other');
  await live.manager.flush();
  await new Promise<void>((resolve, reject) => {
    const remove = factory.deleteDatabase(chatDatabaseName('vault'));
    remove.onsuccess = () => resolve();
    remove.onerror = () => reject(remove.error);
  });
  live.manager.rename(live.manager.list()[0]!, 'After');
  await live.manager.flush();
  await live.manager.flush();
  assert.equal(recreated, 1);
  const check = sessions({ store: () => indexedDbChatStore(factory, 'vault') });
  await check.manager.load();
  assert.equal(check.manager.list().length, 2, 'every open conversation was written back');
});

test('titles: provisional "anchor · first 16 characters", replaced by the first answer, never after the user renames', async () => {
  assert.equal(provisionalTitle('随机退避压测', '两次实验有什么差别？请从峰值和重试次数两方面说明'), '随机退避压测 · 两次实验有什么差别？请从峰值和重');
  assert.equal(provisionalTitle(null, '  What   is idempotency?  '), 'What is idempote');
  let reply: ChatTurnOutcome | Promise<never> = answered('x', '两次压测的峰值差异');
  let release!: () => void;
  const { manager } = sessions({ ask: async () => { await new Promise<void>((resolve) => { release = resolve; }); return reply as ChatTurnOutcome; } });
  const session = manager.create([B]);
  const pending = manager.ask(session, '两次实验有什么差别？请从峰值和重试次数两方面说明');
  assert.equal(session.title, '随机退避压测 · 两次实验有什么差别？请从峰值和重', 'shown at once, before the answer');
  release();
  await pending;
  assert.equal(session.title, '两次压测的峰值差异');
  manager.rename(session, '  我的   标题 ');
  assert.equal(session.title, '我的 标题');
  manager.rename(session, '   ');
  assert.equal(session.title, '我的 标题', 'a blank title is ignored');
  // A later first-turn title (after a failed first turn, say) never overrides the user's.
  const renamed = manager.create();
  manager.rename(renamed, 'Mine');
  reply = answered('y', 'Model title');
  const next = manager.ask(renamed, 'Q');
  release();
  await next;
  assert.equal(renamed.title, 'Mine');
});

test('the list puts conversations about the open note first, then the newest; search covers titles, questions and note names', async () => {
  let reply = answered('a');
  const { manager } = sessions({ ask: async () => reply });
  const one = manager.create([B]);
  await manager.ask(one, '峰值为什么降了');
  const none = manager.create();
  await manager.ask(none, 'What is idempotency?');
  const two = manager.create([B]);
  reply = answered('b', null, [{ path: A.path, title: A.name }]);
  two.addSource(A);
  await manager.ask(two, '再问一次');
  reply = answered('c');
  const card = manager.create([{ path: 'Cards/重试会放大下游负载.md', name: '重试会放大下游负载' }]);
  await manager.ask(card, 'Newest');
  const order = (current: string | null) => orderSessions(manager.list(), current).map((session) => session.id);
  assert.deepEqual(order(null), [card.id, two.id, none.id, one.id]);
  assert.deepEqual(order(B.path), [two.id, one.id, card.id, none.id]);
  assert.deepEqual(order(A.path), [two.id, card.id, none.id, one.id], 'a note sent in a turn counts as a source');
  const found = (query: string) => manager.list().filter((session) => matchesSearch(session, query)).map((session) => session.id).sort();
  assert.deepEqual(found('峰值'), [one.id].sort());
  assert.deepEqual(found('IDEMPOTENCY'), [none.id]);
  assert.deepEqual(found('固定间隔'), [two.id], 'note names, also of notes sent in a turn');
  assert.deepEqual(found('随机退避 再问'), [two.id], 'every word must match');
  assert.deepEqual(found('下游负载'), [card.id], 'the anchor\'s name');
  assert.equal(found('').length, 4);
  assert.equal(two.otherNotes().length, 1, 'shown as "随机退避压测 +1"');
});

test('anchors: the note, passage, topic page or card it started from; they follow renames and report deletion', async () => {
  const { manager } = sessions({ kinds: { 'Wiki/重试策略.md': 'wiki', 'Cards/D.md': 'card' }, missing: new Set(['Gone.md']) });
  assert.equal(manager.create([{ ...B, focus: 'x' }]).anchor?.kind, 'selection');
  assert.equal(manager.create([{ path: 'Wiki/重试策略.md', name: '重试策略' }]).anchor?.kind, 'topic');
  assert.equal(manager.create([{ path: 'Cards/D.md', name: 'D' }]).anchor?.kind, 'card');
  assert.equal(manager.create().anchor, null);
  // Without a source at the start, the first source at the first question becomes the anchor.
  const later = manager.create();
  later.addSource(A);
  await manager.ask(later, 'Q');
  assert.deepEqual(later.anchor, { path: A.path, kind: 'note' });
  const plain = manager.create();
  await manager.ask(plain, 'No notes');
  assert.equal(plain.anchor, null);
  manager.renamed('Notes', 'Archive/Notes');
  assert.equal(later.anchor?.path, 'Archive/Notes/固定间隔压测.md');
  assert.equal(later.sources[0]!.path, 'Archive/Notes/固定间隔压测.md');
  const gone = manager.create([{ path: 'Gone.md', name: 'Gone' }]);
  assert.equal(manager.anchorMissing(gone), true);
  assert.equal(manager.anchorMissing(later), false);
});

test('an excluded source still locks the conversation after a restart, judged from the note as it is now', async () => {
  const memory = memoryChatStore();
  const first = sessions({ store: () => memory, ask: async () => answered('x', null, [{ path: B.path, title: B.name }]) });
  await first.manager.load();
  const session = first.manager.create([B]);
  await first.manager.ask(session, 'Q');
  await first.manager.flush();
  assert.equal(first.manager.locked(session), false);
  assert.equal('locked' in (memory.records.get(session.id) ?? {}), false, 'no lock flag is stored');
  // Obsidian closed; meanwhile the note gained `tangrow_ai: false`.
  const excluded = new Set([B.path]);
  const again = sessions({ store: () => memory, excluded });
  await again.manager.load();
  const restored = again.manager.get(session.id)!;
  assert.equal(again.manager.locked(restored), true);
  // Removing the chip does not unlock it: the note went out in an earlier turn.
  restored.removeSource(B.path);
  assert.equal(again.manager.locked(restored), true);
  excluded.clear();
  assert.equal(again.manager.locked(restored), false, 'allowed again, the conversation may go on');
});

test('deleting a conversation leaves no trace of it in IndexedDB; clearing removes all of this vault\'s', async () => {
  const factory = new IDBFactory();
  const { manager } = sessions({ store: () => indexedDbChatStore(factory, 'vault'), ask: async (request) => request.question === 'Keep me' ? answered('Fine') : answered('秘密的回答', null, [{ path: B.path, title: B.name }]) });
  await manager.load();
  const doomed = manager.create([B]);
  await manager.ask(doomed, '这个问题必须删干净');
  const kept = manager.create();
  await manager.ask(kept, 'Keep me');
  await manager.flush();
  await manager.remove(doomed);
  const dump = async (name: string): Promise<string> => new Promise((resolve) => {
    const open = factory.open(name);
    open.onsuccess = () => {
      const db = open.result;
      const all = db.transaction('sessions', 'readonly').objectStore('sessions').getAll();
      all.onsuccess = () => { db.close(); resolve(JSON.stringify(all.result)); };
    };
  });
  const after = await dump(chatDatabaseName('vault'));
  assert.doesNotMatch(after, /必须删干净|秘密的回答|随机退避/u);
  assert.match(after, /Keep me/u);
  assert.equal(manager.get(doomed.id), undefined);
  await manager.clear();
  assert.equal(await dump(chatDatabaseName('vault')), '[]');
  assert.equal(manager.list().length, 0);
});

test('a generating conversation keeps going while another is open, marks a new answer, and only one request runs', async () => {
  let release!: () => void;
  const { manager, asked } = sessions({ ask: async () => { await new Promise<void>((resolve) => { release = resolve; }); return answered('Late answer'); } });
  const panel = {};
  const first = manager.create();
  manager.view(panel, first);
  const pending = manager.ask(first, 'Slow one');
  assert.equal(manager.inFlight?.session, first);
  const second = manager.create();
  manager.view(panel, second);
  assert.equal(await manager.ask(second, 'Blocked'), null, 'one foreground request at a time');
  assert.equal(asked.length, 1);
  release();
  await pending;
  assert.equal(first.unread, true, 'answered while not shown');
  assert.equal(first.turns[0]!.state, 'answered');
  manager.view(panel, first);
  assert.equal(first.unread, false);
  // Deleting a conversation mid-turn stops the turn; the late reply never brings it back.
  const third = manager.create();
  const doomed = manager.ask(third, 'Delete me');
  await manager.remove(third);
  release();
  await doomed;
  assert.equal(manager.get(third.id), undefined);
  assert.equal(manager.inFlight, null);
});

test('a stored record carries no abort controller and round-trips', () => {
  const { manager } = sessions();
  const session = manager.create([B]);
  session.turns.push({ id: 1, question: 'q', state: 'answered', started: 1, ended: 2, controller: new AbortController() });
  const record = toRecord(session);
  assert.equal('controller' in record.turns[0]!, false);
  assert.ok(readChatRecord(record));
});

test('clear rechecks the store for newer records even after a successful load', async t => {
  const store = indexedDbChatStore(new IDBFactory(), 'future');
  const { manager } = sessions({ store: () => store });
  await manager.load();
  const session = manager.create();
  await manager.ask(session, 'Current version');
  await manager.flush();
  await store.put({ ...toRecord(session), id: 'future', v: 2 } as never);
  t.mock.method(console, 'error', () => {});
  await assert.rejects(manager.clear());
  assert.equal(manager.get(session.id), session);
  const result = await store.load();
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.records.map(record => record.id), [session.id]);
  await store.delete('future');
  await manager.clear();
  assert.deepEqual(await store.load(), { records: [], skipped: 0 });
  manager.dispose();
});

test('a confirmed clear only removes the listed IDs even if another writer saves after the last read', async () => {
  const store = indexedDbChatStore(new IDBFactory(), 'confirmed');
  const { manager } = sessions({ store: () => store });
  await manager.load();
  const session = manager.create();
  await manager.ask(session, 'In the list');
  await manager.flush();
  const read = store.load;
  store.load = async () => {
    const result = await read();
    await store.put({ ...toRecord(session), id: 'later' });
    return result;
  };
  await manager.clear(new Set([session.id]));
  assert.deepEqual((await read()).records.map(record => record.id), ['later']);
  manager.dispose();
});

test('two confirmations cannot consume each other or include a new conversation sent while clearing', async () => {
  const memory = memoryChatStore();
  const removed: string[] = [];
  const { manager } = sessions({ store: () => memory, forget: async id => { removed.push(id); } });
  await manager.load();
  const first = manager.create();
  await manager.ask(first, 'Confirmed');
  await manager.flush();
  const before = manager.clear(new Set([first.id]));
  const later = manager.create();
  await manager.ask(later, 'After confirmation');
  const after = manager.clear(new Set([first.id, later.id]));
  assert.deepEqual(await Promise.all([before, after]), ['deleted', 'changed']);
  await manager.flush();
  assert.deepEqual(removed, [first.id]);
  assert.deepEqual([...memory.records.keys()], [later.id]);
});

test('concurrent clear requests report the same failure and a later retry removes just the failed pair', async () => {
  const removed: string[] = [];
  let fail = true;
  const { manager } = sessions({ forget: async id => {
    removed.push(id);
    if (fail) throw Error('cleanup failed');
  } });
  await manager.load();
  const session = manager.create();
  await manager.ask(session, 'Keep until retry');
  await manager.flush();
  const attempts = await Promise.allSettled([manager.clear(), manager.clear()]);
  assert.deepEqual(attempts.map(item => item.status), ['rejected', 'rejected']);
  assert.deepEqual(removed, [session.id]);
  fail = false;
  await manager.clear();
  assert.deepEqual(removed, [session.id, session.id]);
  assert.deepEqual(manager.list(), []);
});

test('a store that throws on open is retried before clear, while memory-only conversations can still be cleared', async t => {
  const memory = memoryChatStore();
  const initial = sessions({ store: () => memory }).manager;
  await initial.ask(initial.create(), 'Saved');
  await initial.flush();
  initial.dispose();
  t.mock.method(console, 'error', () => {});
  let offline = true;
  const { manager } = sessions({ store: () => {
    if (offline) throw Error('unavailable');
    return memory;
  } });
  await manager.load();
  await assert.rejects(manager.clear());
  assert.equal(memory.records.size, 1);
  offline = false;
  await manager.clear();
  assert.equal(memory.records.size, 0);
  assert.equal(manager.problem, null);
  const bare = sessions({ store: () => null }).manager;
  await bare.ask(bare.create(), 'In memory');
  await bare.clear();
  assert.deepEqual(bare.list(), []);
});

for (const unreadable of ['skipped', 'fromRecord']) {
  test('clear leaves all records alone until it can read a complete list after ' + unreadable, async t => {
    const memory = memoryChatStore();
    const initial = sessions({ store: () => memory }).manager;
    const first = initial.create();
    const second = initial.create();
    for (const parent of [first, second]) await initial.ask(parent, parent.id);
    await initial.flush();
    const before = structuredClone(memory.records);
    initial.dispose();
    let damaged = true;
    const store: ChatStore = { ...memory, load: async () => {
      const result = await memory.load();
      if (damaged && unreadable === 'skipped') return { records: result.records.slice(1), skipped: 1 };
      if (damaged) result.records[0]!.turns = null as never;
      return result;
    } };
    const removed: string[] = [];
    const manager = sessions({ store: () => store, forget: async id => { removed.push(id); } }).manager;
    t.mock.method(console, 'warn', () => {});
    await manager.load();
    assert.deepEqual(manager.list().map(s => s.id), [second.id]);
    await assert.rejects(manager.clear(), /could not be deleted/);
    assert.deepEqual(removed, []);
    assert.deepEqual(memory.records, before);
    assert.equal(manager.problem, 'load');
    damaged = false;
    await manager.clear();
    assert.deepEqual(removed.sort(), [first.id, second.id]);
    assert.equal(memory.records.size, 0);
    assert.equal(manager.problem, null);
  });
}

test('a deletion that storage refuses is not reported done: the conversation comes back to be deleted again', async () => {
  const memory = memoryChatStore();
  let refuse = true;
  const store: ChatStore = { ...memory, delete: async (id) => { if (refuse) throw new Error('locked'); await memory.delete(id); }, clear: async ids => { if (refuse) throw new Error('locked'); await memory.clear(ids); } };
  const { manager } = sessions({ store: () => store });
  const original = console.error;
  console.error = () => undefined;
  try {
    await manager.load();
    const session = manager.create();
    await manager.ask(session, 'Private question');
    await assert.rejects(manager.remove(session), /could not be deleted/u);
    assert.equal(manager.get(session.id), session);
    assert.ok(memory.records.has(session.id));
    await assert.rejects(manager.clear(), /could not be deleted/u);
    assert.equal(manager.list().length, 1);
    refuse = false;
    await manager.remove(session);
    assert.equal(memory.records.size, 0);
  } finally { console.error = original; }
  // Without any store, conversations only lived in memory: deleting them is done.
  const bare = sessions({ store: () => null });
  const only = bare.manager.create();
  await bare.manager.ask(only, 'Q');
  await bare.manager.remove(only);
  assert.equal(bare.manager.get(only.id), undefined);
});

test('partial cleanup keeps only failed parents for retry without losing ordinary turns or newer conversations', async () => {
  const memory = memoryChatStore();
  const writes: string[] = [];
  const store = () => ({ ...memory, put: async (record: Parameters<ChatStore['put']>[0]) => {
    writes.push(record.id);
    await memory.put(record);
  } });
  let start!: () => void;
  const entered = new Promise<void>(resolve => { start = resolve; });
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let blocked = '';
  const { manager } = sessions({ store, forget: async id => {
    if (id === blocked) { start(); await wait; throw Error('temporary failure'); }
  } });
  await manager.load();
  const before = manager.create();
  const failed = manager.create([B]);
  const after = manager.create();
  for (const session of [before, failed, after]) await manager.ask(session, 'Question ' + session.id);
  await manager.flush();
  const original = structuredClone(memory.records.get(failed.id));
  blocked = failed.id;
  writes.length = 0;
  const clearing = manager.clear();
  await entered;
  const newer = manager.create();
  await manager.ask(newer, 'Later');
  release();
  await assert.rejects(clearing);
  await manager.flush();
  assert.equal(manager.get(failed.id), failed);
  assert.deepEqual(memory.records.get(failed.id), original);
  for (const deleted of [before, after]) {
    assert.equal(manager.get(deleted.id), undefined);
    assert.equal(memory.records.has(deleted.id), false);
    assert.equal(writes.includes(deleted.id), false);
  }
  manager.dispose();
  const retried: string[] = [];
  const again = sessions({ store, forget: async id => { retried.push(id); } }).manager;
  await again.load();
  assert.deepEqual(again.get(failed.id)?.history(), failed.history());
  await again.remove(again.get(failed.id)!);
  assert.deepEqual(retried, [failed.id]);
  assert.deepEqual([...memory.records.keys()], [newer.id]);
});

test('a failed parent repair stays visible until a retry and never restores a successful sibling', async t => {
  const memory = memoryChatStore();
  let broken = '';
  const store: ChatStore = { ...memory, put: async record => {
    if (record.id === broken) throw Error('repair failed');
    await memory.put(record);
  } };
  const { manager } = sessions({ store: () => store, forget: async id => {
    if (id === broken) throw Error('cleanup failed');
  } });
  await manager.load();
  const first = manager.create();
  const second = manager.create();
  await manager.ask(first, 'First');
  await manager.ask(second, 'Second');
  await manager.flush();
  broken = first.id;
  t.mock.method(console, 'error', () => {});
  await assert.rejects(manager.clear());
  assert.equal(manager.problem, 'save');
  assert.deepEqual(manager.list(), [first]);
  assert.equal(memory.records.size, 0);
  broken = '';
  await manager.remove(first);
  assert.equal(manager.problem, null);
  assert.deepEqual(manager.list(), []);
  assert.equal(memory.records.size, 0);
});

test('the save notice stays until the conversation that failed is saved, not when another write succeeds', async () => {
  const memory = memoryChatStore();
  const failing = new Set<string>();
  const store: ChatStore = { ...memory, put: async (record) => { if (failing.has(record.id)) throw new Error('quota'); await memory.put(record); } };
  const { manager } = sessions({ store: () => store });
  const original = console.error;
  console.error = () => undefined;
  try {
    await manager.load();
    const big = manager.create();
    const small = manager.create();
    failing.add(big.id);
    await manager.ask(big, 'Large');
    await manager.ask(small, 'Small');
    await manager.flush();
    assert.equal(manager.problem, 'save', 'another conversation saving does not clear it');
    manager.rename(small, 'Still small');
    await manager.flush();
    assert.equal(manager.problem, 'save');
    failing.clear();
    manager.rename(big, 'Saved now');
    await manager.flush();
    assert.equal(manager.problem, null);
  } finally { console.error = original; }
});

test('a long selected passage is stored as its start and end only, found again in the note before the next turn', async () => {
  const passage = `${'第一段讲固定间隔的结果。'.repeat(6)}中间部分不会被保存。${'最后一段讲随机退避的结果。'.repeat(6)}`;
  const note = `# 随机退避压测\n\n## 结果\n\n${passage}\n`;
  const memory = memoryChatStore();
  const first = sessions({ store: () => memory });
  await first.manager.load();
  const session = first.manager.create([{ ...B, focus: passage, section: '结果' }]);
  await first.manager.ask(session, 'Q');
  await first.manager.flush();
  const stored = JSON.stringify(memory.records.get(session.id));
  assert.doesNotMatch(stored, /中间部分不会被保存/u, 'the full selection is not stored');
  assert.equal(first.manager.get(session.id)!.sources[0]!.focus, passage, 'the open conversation keeps it in memory');

  const contents: Record<string, string> = { [B.path]: note };
  const again = sessions({ store: () => memory, contents });
  await again.manager.load();
  const restored = again.manager.get(session.id)!;
  assert.equal(restored.sources[0]!.focus, undefined);
  await again.manager.ask(restored, 'Again');
  assert.equal(again.asked[0]!.sources[0]!.focus, passage, 'the same passage is sent, not the whole note');

  // The passage changed while Obsidian was closed, even keeping its ends and length: nothing is sent.
  const changed = sessions({ store: () => memory, contents: { [B.path]: note.replace('中间部分', '改过部分') } });
  await changed.manager.load();
  const turn = await changed.manager.ask(changed.manager.get(session.id)!, 'Once more');
  assert.equal(turn?.state, 'error');
  assert.equal(changed.asked.length, 0);
});

for (const withCleanup of [false, true]) {
  test('clear protects conversations started while the initial read is pending, with cleanup ' + withCleanup, async () => {
    const memory = memoryChatStore();
    const initial = sessions({ store: () => memory }).manager;
    await initial.ask(initial.create(), 'Old');
    await initial.flush();
    const original = memory.records.get('s1')!;
    memory.records.delete(original.id);
    await memory.put({ ...original, id: 'old' });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const slow: ChatStore = { ...memory, load: async () => { await pending; return memory.load(); } };
    const removed: string[] = [];
    const { manager } = sessions({ store: () => slow, forget: withCleanup ? async id => { removed.push(id); } : undefined });
    void manager.load();
    const clearing = manager.clear();
    const later = manager.create();
    await manager.ask(later, 'New');
    release();
    await clearing;
    await manager.flush();
    assert.deepEqual(manager.list(), [later]);
    assert.deepEqual([...memory.records.keys()], [later.id]);
    assert.deepEqual(removed, withCleanup ? ['old'] : []);
  });
}

test('clearing waits for saved conversations still loading, so none come back', async () => {
  const memory = memoryChatStore();
  const first = sessions({ store: () => memory });
  await first.manager.ask(first.manager.create(), 'Old one');
  await first.manager.flush();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slow: ChatStore = { ...memory, load: async () => { await gate; return memory.load(); } };
  const { manager } = sessions({ store: () => slow });
  void manager.load();
  await manager.ask(manager.create(), 'New one');
  const cleared = manager.clear();
  release();
  await cleared;
  assert.equal(manager.list().length, 0);
  assert.equal(memory.records.size, 0);
});

test('a request that was sent is saved as generating, so a crash reopens it as stopped', async () => {
  const memory = memoryChatStore();
  const { manager } = sessions({ store: () => memory, ask: () => new Promise(() => {}) });
  void manager.ask(manager.create([B]), 'Still answering');
  await manager.flush();
  const [record] = [...memory.records.values()];
  assert.equal(record?.turns[0]?.state, 'generating');
  assert.equal(readChatRecord(JSON.parse(JSON.stringify(record)))?.turns[0]?.state, 'stopped');
});

test('the saved approval names a long passage by its digest, never by its text', async () => {
  const passage = `${'第一段讲固定间隔的结果。'.repeat(6)}中间部分不会被保存。${'最后一段讲随机退避的结果。'.repeat(6)}`;
  const memory = memoryChatStore();
  const { manager, asked } = sessions({
    store: () => memory,
    ask: async (request) => ({ ...answered('An answer.'), approval: { scope: scopeKey(request.sources), connection: 'c', service: 's', suspicious: [] } } as ChatTurnOutcome)
  });
  const session = manager.create([{ ...B, focus: passage }]);
  await manager.ask(session, 'Q');
  await manager.flush();
  assert.doesNotMatch(JSON.stringify(memory.records.get(session.id)), /中间部分不会被保存/u);
  // The approval still matches the same passage when it is asked about again.
  assert.equal(session.approval?.scope, scopeKey(asked[0]!.sources));
});

test('a passage whose note is renamed while it is found again is read at the new path, never sent as the whole note', async () => {
  const passage = `${'第一段讲固定间隔的结果。'.repeat(6)}中间部分不会被保存。${'最后一段讲随机退避的结果。'.repeat(6)}`;
  const memory = memoryChatStore();
  const first = sessions({ store: () => memory });
  const session = first.manager.create([{ ...B, focus: passage, section: '结果' }]);
  await first.manager.ask(session, 'Q');
  await first.manager.flush();

  const moved = 'Notes/改名后.md';
  const note = `# 随机退避压测\n\n## 结果\n\n${passage}\n`;
  let renamed = false;
  const again = sessions({
    store: () => memory,
    read: async (path) => {
      // The note is renamed while its first read is still pending.
      if (!renamed) { renamed = true; again.manager.renamed(B.path, moved); return note; }
      return path === moved ? note : null;
    }
  });
  await again.manager.load();
  await again.manager.ask(again.manager.get(session.id)!, 'Again');
  assert.equal(again.asked.length, 1);
  assert.equal(again.asked[0]!.sources[0]!.path, moved);
  assert.equal(again.asked[0]!.sources[0]!.focus, passage, 'the passage is sent, not the whole note');

  // When the passage cannot be found at the new path either, nothing is sent.
  let firstRead = true;
  const lost = sessions({
    store: () => memory,
    read: async () => { if (firstRead) { firstRead = false; lost.manager.renamed(moved, 'Notes/又改名.md'); return note; } return null; }
  });
  await lost.manager.load();
  const turn = await lost.manager.ask(lost.manager.get(session.id)!, 'Once more');
  assert.equal(turn?.state, 'error');
  assert.equal(lost.asked.length, 0);
});


test('failed paired requests cannot commit just the conversation or just its removal', async t => {
  const store = indexedDbChatStore(new IDBFactory(), 'pair');
  const { manager } = sessions();
  const record = toRecord(manager.create());
  const put = IDBObjectStore.prototype.put;
  const blocked = t.mock.method(IDBObjectStore.prototype, 'put', function (this: IDBObjectStore, value: { id: unknown }) {
    if (Array.isArray(value.id)) throw Error('proof unavailable');
    return put.call(this, value);
  });
  await assert.rejects(store.put(record, true), /proof unavailable/);
  blocked.mock.restore();
  assert.deepEqual(await store.load(), { records: [], skipped: 0 });
  await store.put(record, true);
  const before = await store.load();
  assert.deepEqual(before.savedParents, [record.id]);
  assert.equal(before.records.length, 1);
  const del = IDBObjectStore.prototype.delete;
  const fault = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
    if (Array.isArray(key)) throw Error('proof retained');
    return del.call(this, key);
  });
  await assert.rejects(store.delete(record.id, true), /proof retained/);
  fault.mock.restore();
  assert.deepEqual(await store.load(), before);
  await store.delete(record.id, true);
  assert.deepEqual(await store.load(), { records: [], skipped: 0 });
  store.close();
  manager.dispose();
});
