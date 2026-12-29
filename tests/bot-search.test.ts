import assert from 'node:assert/strict';
import test from 'node:test';
import { AccessChanged, LookupAccess, type LookupScope, type LookupVault } from '../src/bot/access';
import type { BotIndex } from '../src/bot/host';
import { ReadTools, SearchCache } from '../src/bot/tools';

const a = 'Work/A.md';
const b = 'Work/B.md';
const target = 'Work/Refs/Target.md';
const link = '[[Target|beacon]]';
const hidden = { tangrow_ai: false };
const day = new Date(2026, 11, 20).getTime();

interface Note {
  path: string;
  body: string;
  revision?: string;
  modified?: number;
  fields?: Record<string, unknown>;
  liveFields?: Record<string, unknown>;
}

function fixture(sources: Note[] = [{ path: a, body: link }, { path: b, body: link }]) {
  const ref: Note = { path: target, body: 'detail', revision: '1' };
  const files = new Map([ref, ...sources].map(file => [file.path, file]));
  const index: BotIndex = {
    ready: true, laterTag: '', projects: [], tasks: [], original: () => undefined, exclusions: {},
    notes: [...files.values()].map(({ path, modified = day }) => ({ path, modified }))
  };
  const scope: LookupScope = { folders: ['Work'], channel: 'main', memory: false, log: false };
  const reads: string[] = [];
  const count = (path: string) => reads.filter(p => p === path).length;
  const vault: LookupVault = {
    index: () => index,
    note: path => {
      const file = files.get(path);
      return file ? { fields: file.liveFields, revision: file.revision, exclusions: index.exclusions } : null;
    },
    read: async path => {
      reads.push(path);
      const file = files.get(path);
      return file ? { fields: file.fields ?? null, body: file.body } : null;
    }
  };
  const lookup = () => new LookupAccess(vault, () => scope, new AbortController().signal);
  const access = lookup();
  const tools = new ReadTools(access, new SearchCache());
  const search = (query: string, note = '') => tools.run({ tool: 'search', query, note, from: 0, before: '' });
  return { access, lookup, tools, search, ref, files, vault, scope, index, reads, count };
}

function failOnce(f: ReturnType<typeof fixture>, attempt: number, failure: 'error' | 'null') {
  const { read, note } = f.vault;
  let checks = 0;
  f.vault.note = path => {
    // A retry loop on the same settled promise would starve the test runner.
    if (path === target && f.count(target) === attempt) assert.ok(++checks <= 2 * f.files.size, 'expected a fresh read');
    return note(path);
  };
  f.vault.read = async path => {
    const text = read(path);
    if (path !== target || f.count(target) !== attempt) return text;
    if (failure === 'error') throw Error('read failed');
    return null;
  };
}

test('search ranks by score, date and path and returns only the exact title rows', async () => {
  const { search } = fixture([
    { path: b, body: link }, { path: a, body: link }, { path: 'Work/C.md', body: link, modified: day + 1 },
    { path: 'Work/Beacon.md', body: '' }, { path: 'Work/Beacon plan.md', body: link }
  ]);
  const hits = await search('beacon');
  assert.equal(hits.label, 'search beacon');
  assert.equal(hits.text, [
    'N1 | Beacon plan | Work | 2026-12-20', 'N2 | Beacon | Work | 2026-12-20',
    'N3 | C | Work | 2026-12-20', 'N4 | A | Work | 2026-12-20', 'N5 | B | Work | 2026-12-20'
  ].join('\n'));
  assert.deepEqual(hits.fragments.map(p => p.path), ['Work/Beacon plan.md', 'Work/Beacon.md', 'Work/C.md', a, b]);
  assert.ok(hits.fragments.every(p => p.how === 'title' && !p.text));
});

test('body-only hits, nested and inline tags, and both directions of near use visible links', async () => {
  const { tools, search } = fixture([
    { path: a, body: 'cobalt ' + link }, { path: b, body: '[[A]] #weekly' },
    { path: 'Work/C.md', body: 'unrelated', fields: { tags: ['weekly/plan'] } }
  ]);
  const origin = await search('cobalt');
  assert.equal(origin.text, 'N1 | A | Work | 2026-12-20');
  tools.record([origin]);
  assert.deepEqual((await search('#weekly')).fragments.map(p => p.path), [b, 'Work/C.md']);
  assert.deepEqual((await search('', 'N1')).fragments.map(p => p.path), [b, target]);
  assert.equal((await search('unrelated', 'N1')).text, 'Nothing found.');
});

test('search stops at ten titles and preserves the limit message', async () => {
  const { search } = fixture(Array.from({ length: 13 }, (_, i) => ({ path: 'Work/P' + i + '.md', body: link, modified: day + i })));
  const hits = await search('beacon');
  assert.equal(hits.fragments.length, 10);
  assert.equal(hits.text, [...Array.from({ length: 10 }, (_, i) => 'N' + (i + 1) + ' | P' + (12 - i) + ' | Work | 2026-12-20'),
    'Result limit reached. Narrow the search.'].join('\n'));
});

test('excluded, out-of-scope and missing links are masked independently of paths with the same revision', async () => {
  const outside = 'Other/Outside.md';
  const f = fixture([{ path: a, body: link + ' [beacon](../Other/Outside.md) [[Missing|beacon]] [[B]] [[A]]' },
    { path: b, body: '', revision: '1' }, { path: outside, body: 'beacon' }]);
  f.ref.fields = hidden;
  const source = await f.access.require(a);
  assert.equal(source.body, '[…] […] […] [[B]] [[A]]');
  assert.deepEqual([...source.links], [b, a]);
  assert.equal(f.count(a), 1);
  assert.equal((await f.search('beacon')).text, 'Nothing found.');
  assert.equal(f.count(outside), 0);
});

for (const change of ['revoke', 'property', 'folder', 'revision', 'rename', 'delete']) {
  test('search rechecks links when reopening hits after ' + change, async () => {
    const f = fixture();
    const read = f.vault.read;
    f.vault.read = async path => {
      if (path === a && f.count(a) === 1) {
        if (change === 'revoke') f.scope.folders = [];
        if (change === 'property') f.ref.liveFields = hidden;
        if (change === 'folder') f.index.exclusions.aiExcludedFolders = ['Work/Refs'];
        if (change === 'revision') { f.ref.revision = '2'; f.ref.fields = hidden; }
        if (change === 'rename') f.files.set('Work/Renamed.md', f.ref);
        if (change === 'rename' || change === 'delete') f.files.delete(target);
      }
      return read(path);
    };
    if (change === 'revoke') await assert.rejects(f.search('beacon'), AccessChanged);
    else assert.equal((await f.search('beacon')).text, 'Nothing found.');
    assert.equal(f.count(a), 2);
  });
}

test('a failed target read hides only that occurrence during a concurrent search', async () => {
  const f = fixture();
  // The scan opens the target itself before the first link needs it.
  failOnce(f, 2, 'error');
  assert.equal((await f.search('beacon')).text, 'N1 | B | Work | 2026-12-20');
});

for (const revision of ['1', undefined]) {
  test('a null read can recover with revision ' + revision, async () => {
    const f = fixture();
    f.ref.revision = revision;
    failOnce(f, 1, 'null');
    assert.equal((await f.access.open(a))?.body, '[…]');
    assert.equal((await f.access.open(b))?.body, link);
    if (revision === undefined) {
      f.ref.fields = hidden;
      assert.equal((await f.access.open(a))?.body, '[…]');
      assert.equal(f.count(target), 3);
    }
  });
}

test('a concurrent edit masks a denied read but stops an allowed one immediately', async () => {
  const f = fixture();
  const read = f.vault.read;
  f.vault.read = path => {
    if (path === target) f.ref.revision += 'x';
    return read(path);
  };
  f.ref.fields = hidden;
  assert.equal((await f.access.open(a))?.body, '[…]');
  f.ref.fields = {};
  await assert.rejects(f.access.open(b), AccessChanged);
});

test('opening the target still reads its body and another lookup reads its own link decision', async () => {
  const f = fixture();
  assert.equal((await f.access.open(a))?.body, link);
  assert.equal((await f.access.open(target))?.body, 'detail');
  f.ref.body = 'edited';
  assert.equal((await f.access.open(target))?.body, 'edited');
  f.ref.fields = hidden;
  assert.equal((await f.lookup().open(b))?.body, '[…]');
  assert.equal(f.count(target), 4);
});

for (const phase of ['before reuse', 'during read']) {
  test('revocation ' + phase + ' stops the lookup before the next target inspection', async () => {
    const f = fixture();
    if (phase === 'before reuse') await f.access.open(a);
    const { note, read } = f.vault;
    f.vault.note = path => {
      if (phase === 'before reuse' && path === b && f.count(b)) f.scope.folders = [];
      if (path === target) assert.ok(f.scope.folders.length);
      return note(path);
    };
    f.vault.read = path => {
      if (path === target) f.scope.folders = [];
      return read(path);
    };
    await assert.rejects(f.access.open(b), AccessChanged);
  });
}

for (const change of ['revision', 'revocation', 'property']) {
  test('each concurrent caller checks ' + change + ' after the target read', async () => {
    const f = fixture();
    const note = f.vault.note;
    let checks = 0;
    f.vault.note = path => {
      const snapshot = note(path);
      // Both callers have started. Only the first sees the original post-read snapshot.
      if (path === target && ++checks === 3) {
        if (change === 'revision') f.ref.revision = '2';
        if (change === 'revocation') f.scope.folders = [];
        if (change === 'property') f.ref.liveFields = hidden;
      }
      return snapshot;
    };
    const first = f.access.open(a);
    const second = f.access.open(b);
    if (change === 'revocation') {
      await Promise.all([assert.rejects(first, AccessChanged), assert.rejects(second, AccessChanged)]);
      assert.equal(checks, 3);
    } else {
      assert.equal((await first)?.body, link);
      if (change === 'revision') await assert.rejects(second, AccessChanged);
      else assert.equal((await second)?.body, '[…]');
    }
  });
}

test('verify and beforeEdit reread target fields even when metadata and revision have not caught up', async () => {
  const f = fixture();
  await f.access.require(a);
  await f.access.verify();
  f.ref.fields = hidden;
  const before = await f.access.beforeEdit(a, 0, link, link);
  assert.ok(before);
  assert.notEqual(before, f.access.fingerprint(a));
  await assert.rejects(f.access.verify(), AccessChanged);
  assert.equal(f.count(target), 4);
});

test('a cold search reads each target revision once for links across batches and reopened hits', async () => {
  const f = fixture(Array.from({ length: 24 }, (_, i) => ({ path: 'Work/P' + i + '.md', body: link })));
  const hits = await f.search('beacon');
  assert.equal(hits.fragments.length, 10);
  assert.deepEqual({ target: f.count(target), total: f.reads.length }, { target: 2, total: 25 + 10 + 1 });
  f.ref.revision = '2';
  f.ref.fields = hidden;
  failOnce(f, 3, 'error');
  // Multiple waiters should share the successful retry, including a denial.
  const sources = await Promise.all([0, 1, 2, 3].map(i => f.access.open('Work/P' + i + '.md')));
  assert.deepEqual(sources.map(source => source?.body), ['[…]', '[…]', '[…]', '[…]']);
  assert.equal(f.count(target), 4);
});

const hit = 'Work/Hits/A.md';

for (const [role, path] of [['hit', hit], ['link target', target]] as const) {
  for (const change of ['revoke', 'scope', 'property', 'folder', 'rename', 'delete', 'revision']) {
    test(`search handles ${change} during the ${role} read`, async () => {
      const f = fixture([{ path: hit, body: link, revision: '1' }]);
      const { read, note } = f.vault;
      const grantChanged = change === 'revoke' || change === 'scope';
      f.vault.read = async file => {
        const pending = read(file);
        if (file !== path || f.count(path) !== 2) return pending;
        // Let the independent scan of the target finish before changing its link visibility.
        await new Promise(resolve => setImmediate(resolve));
        const source = f.files.get(path)!;
        f.vault.note = next => {
          assert.ok(!grantChanged, 'check the grant before inspecting another note');
          if (path === hit) assert.notEqual(next, target, 'reject a stale hit before following links');
          return note(next);
        };
        if (grantChanged) f.scope.folders = change === 'revoke' ? [] : ['Work', 'Other'];
        if (change === 'property') source.liveFields = hidden;
        if (change === 'folder') f.index.exclusions = { aiExcludedFolders: [path.slice(0, path.lastIndexOf('/'))] };
        if (change === 'rename') f.files.set('Work/Renamed.md', source);
        if (change === 'rename' || change === 'delete') f.files.delete(path);
        if (change === 'revision') source.revision = '2';
        return pending;
      };
      if (grantChanged || change === 'revision') await assert.rejects(f.search('beacon'), AccessChanged);
      else assert.equal((await f.search('beacon')).text, 'Nothing found.');
      assert.equal(f.count(hit), path === hit ? 2 : 1);
    });
  }

  test(`search verifies the ${role} again before dispatch with unchanged metadata`, async () => {
    const f = fixture([{ path: hit, body: link, revision: '1' }]);
    assert.deepEqual((await f.search('beacon')).fragments.map(p => p.path), [hit]);
    if (path === target) {
      // Only the visibility of this link was used, not the target's body.
      f.ref.body = 'edited';
      await f.access.verify();
      assert.equal(f.count(target), 3);
      f.ref.fields = hidden;
    } else f.files.get(hit)!.body += ' edited';
    await assert.rejects(f.access.verify(), AccessChanged);
  });

  test(`the final synchronous check rejects a newly excluded ${role} after search`, async () => {
    const f = fixture([{ path: hit, body: link, revision: '1' }]);
    await f.search('beacon');
    await f.access.verify();
    f.files.get(path)!.liveFields = hidden;
    assert.throws(() => f.access.verifyNow(), AccessChanged);
  });
}

for (const change of ['opt-out', 'read failure']) {
  test('search drops a reopened hit after a one-time ' + change + ' and retries on the next search', async () => {
    const f = fixture([{ path: a, body: 'beacon', revision: '1' }]);
    const { read } = f.vault;
    f.vault.read = async path => {
      const pending = read(path);
      if (path !== a || f.count(a) !== 2) return pending;
      if (change === 'read failure') throw Error('read failed');
      return { body: 'beacon', fields: hidden };
    };
    assert.equal((await f.search('beacon')).text, 'Nothing found.');
    assert.equal((await f.search('beacon')).text, 'N1 | A | Work | 2026-12-20');
    assert.equal(f.count(a), 4);
  });
}

for (const change of ['revision', 'property']) {
  test('search stops if the hit changes ' + change + ' while checking its link', async () => {
    const source: Note = { path: a, body: link, revision: '1' };
    const f = fixture([source]);
    const { read } = f.vault;
    f.vault.read = path => {
      const pending = read(path);
      if (path === target && f.count(target) === 2) {
        if (change === 'revision') source.revision = '2';
        else source.liveFields = hidden;
      }
      return pending;
    };
    await assert.rejects(f.search('beacon'), AccessChanged);
    assert.equal(f.count(a), 1);
  });
}

test('bare links keep local precedence and mask ambiguous normalized names', async () => {
  const local = 'Work/Hits/Target.md';
  const f = fixture([
    { path: hit, body: '[[ target.MD |local]] [ambiguous](Café.md) [[Tea%20leaf]]' },
    { path: local, body: '' }, { path: 'Target.md', body: '' },
    { path: 'Work/Hits/CAFÉ.md', body: '' }, { path: 'Work/Hits/Cafe\u0301.md', body: '' },
    { path: 'Work/Hits/Tea leaf.md', body: '' }, { path: 'Work/Hits/Tea%20leaf.md', body: '' }
  ]);
  const source = await f.access.require(hit);
  assert.equal(source.body, '[[ target.MD |local]] […] [[Tea%20leaf]]');
  assert.deepEqual([...source.links], [local, 'Work/Hits/Tea leaf.md']);
  assert.equal((await f.search('ambiguous')).text, 'Nothing found.');
});
