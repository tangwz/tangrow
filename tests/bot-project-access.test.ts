import test from 'node:test';
import assert from 'node:assert/strict';
import { AccessChanged, LookupAccess, specialSource, type LookupScope } from '../src/bot/access';
import { ReadTools, SearchCache } from '../src/bot/tools';
import { review, specialPaths } from '../src/bot/setup';
import type { BotHost, BotIndex } from '../src/bot/host';

const memory = 'Support/Bot memory.md';
const log = 'Support/Bot log/2026-03-02.md';
const older = 'Support/Bot 日志/2026-03-01.md';
const invalid = 'Support/Bot 日志/2026-02-30.md';
const page = 'Work/Atlas.md';

function fixture() {
  const files = new Map([
    [page, 'Project page body'],
    [memory, ['# Bot memory', 'Introduction', '## About you', 'Weekly plan', '## Project · Atlas',
      'Current decision', '## 项目 · Willow', 'Archived decision', '~~~', '## Your rules', '~~~',
      'Archived example', '### Project · Atlas', 'Nested detail', '## Your rules', 'Public rule'].join('\n')],
    [log, "## Today's events\n- Delivered\n## Recorded\n- Project · Atlas: kept\n- 项目 · Willow → 项目 · Atlas"],
    [older, '## 今天发生的事\n- Delivered'],
    [invalid, '## 今天发生的事\n- Delivered']
  ]);
  const project = { path: 'Work/Atlas', name: 'Atlas', notePath: page, status: 'open', tasks: [], notes: [] };
  const index: BotIndex = {
    ready: true, tasks: [], projects: [project, { ...project, path: 'Work/Willow', name: 'Willow', status: 'archived' }],
    exclusions: { supportFolder: 'Support' }, laterTag: '', original: () => undefined,
    notes: [...files.keys()].map(path => ({ path, modified: path === older ? Date.now() : 1 }))
  };
  const reads: string[] = [];
  const fields: Record<string, unknown> = {};
  const host: BotHost = {
    today: () => '2026-03-03', vaultId: () => 'test', index: () => index, connections: () => [],
    loadLocal() {}, saveLocal() {}, databases: () => undefined,
    note: path => files.has(path) ? { exclusions: index.exclusions, revision: '1' } : null,
    currentFields: async path => ({ fields: path === page ? fields : {} }),
    read: async path => { reads.push(path); return { fields: { tags: 'internal' }, body: files.get(path)! }; }
  };
  const scope: LookupScope = { folders: [], historyFolder: 'Support', channel: 'main', memory: true, log: true };
  const access = () => new LookupAccess(host, () => scope, new AbortController().signal);
  return { host, scope, access, index, fields, project, files, reads };
}

test('project sections and log renames require unambiguous open projects, including explicit reads', async () => {
  for (const mode of ['open', 'closed', 'ambiguous', 'excluded', 'optout', 'archived on disk']) {
    const f = fixture();
    if (mode === 'closed') f.project.status = 'closed';
    if (mode === 'ambiguous') f.index.projects = [...f.index.projects, { ...f.project, path: 'Work/B' }];
    if (mode === 'excluded') f.index.exclusions.aiExcludedFolders = ['Work'];
    if (mode === 'optout') f.fields.tangrow_ai = false;
    if (mode === 'archived on disk') f.fields.tangrow_status = 'archived';
    f.scope.historyFolder = undefined;
    f.scope.selected = [memory, log];
    const access = f.access();
    const note = await access.require(memory);
    const daily = await access.require(log);
    assert.equal(note.tags, '');
    assert.match(note.body, /Weekly plan.*Public rule/s);
    assert.doesNotMatch(note.body + daily.body, /Willow|Archived|Nested detail|Project page body/);
    assert.equal(note.body.includes('Current decision'), mode === 'open');
    assert.equal(daily.body.includes('kept'), mode === 'open');
    assert.ok(!f.reads.includes(page));
    assert.equal(f.files.size, 5);
  }
});

test('archiving, changing live fields or disabling memory stops an assembled answer before dispatch', async () => {
  for (const mode of ['archive', 'optout', 'revoke']) {
    const f = fixture();
    const access = f.access();
    await access.require(memory);
    if (mode === 'archive') f.project.status = 'archived';
    if (mode === 'optout') f.fields.tangrow_ai = false;
    if (mode === 'revoke') f.scope.memory = false;
    await assert.rejects(access.verify(), AccessChanged);
  }
});

test('historical search uses the actual file day, never mtime or an impossible calendar date', async () => {
  const f = fixture();
  f.scope.memory = false;
  const access = f.access();
  const tools = new ReadTools(access, new SearchCache());
  const results = await tools.run({ tool: 'search', query: 'Delivered', note: '', before: '', from: 0 });
  assert.deepEqual(results.fragments.map(part => part.path), [log, older]);
  assert.match(results.text, /2026-03-02.*2026-03-02.*2026-03-01.*2026-03-01/s);
  assert.equal(specialSource(invalid, f.index.exclusions), null);
  assert.equal(specialPaths(f.index, '2026-03-01').logPath, undefined);
  assert.doesNotMatch((await access.require(log)).body, /Atlas|Willow/);
  assert.ok(!f.reads.includes(memory));
});

test('permission preview honors current link target fields without following or disclosing excluded text', async () => {
  const f = fixture();
  f.fields.tangrow_ai = false;
  f.files.set(memory, '## Your rules\n- See [[Work/Atlas|private alias]]\n- Safe');
  f.files.set(log, '## What happened today\n- [[Work/Atlas|private alias]]\n- Safe');
  const preview = await review(f.host);
  for (const lines of [preview.memory, preview.log]) {
    assert.match(lines.join(' '), /Safe/);
    assert.doesNotMatch(lines.join(' '), /Atlas|private alias/);
  }
  assert.ok(!f.reads.includes(page));
});

test('a retained journal callback cannot switch grants or reuse its receipt in another vault', async () => {
  const { journal } = await import('../src/bot/journal-log');
  const { host } = fixture();
  let token = 'first';
  host.memory = { path: () => log } as NonNullable<BotHost['memory']>;
  const logs = journal(host, () => token);
  const pending = logs.capture()!;
  const row = pending.make('brief')!;
  assert.equal(row.grant, 'first');
  token = 'second';
  assert.equal(pending.make('brief'), undefined);
  await assert.rejects(pending.send(row), /Log access changed/);
  const latest = logs.capture()!;
  assert.equal(latest.make('brief')!.grant, 'second');
  host.vaultId = () => 'elsewhere';
  assert.equal(latest.make('brief'), undefined);
  assert.equal(logs.capture(), undefined);
});

test('a recorded event requires its memory dependency through the final synchronous check', async () => {
  const f = fixture();
  const access = f.access();
  assert.match((await access.require(log)).body, /kept/);
  f.host.note = path => ({ exclusions: f.index.exclusions, revision: path === memory ? '2' : '1' });
  assert.throws(() => access.verifyNow(), AccessChanged);
});
