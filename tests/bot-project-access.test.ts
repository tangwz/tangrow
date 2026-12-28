import test from 'node:test';
import assert from 'node:assert/strict';
import { AccessChanged, LookupAccess, specialSource, type LookupScope } from '../src/bot/access';
import { ReadTools, SearchCache } from '../src/bot/tools';
import { review, specialPaths } from '../src/bot/setup';
import { projectFingerprint, projectMarker } from '../src/bot/project-history';
import { journalTag } from '../src/engine/journal';
import { memoryContent, projectHeadingEdit, sections } from '../src/engine/memory-patch';
import { projectRenames } from '../src/bot/project-rename';
import { buildWorkbenchPara } from '../src/project-workbench-data';
import { DEFAULT_SETTINGS } from '../src/types';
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
    [log, "## Today's events\n- Delivered\n## Recorded\n- 12:00:00.000 Project · Atlas: kept\n- 项目 · Willow → 项目 · Atlas"],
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
  const storage = new Map<string, unknown>();
  const fields: Record<string, unknown> = {};
  const host: BotHost = {
    today: () => '2026-03-03', vaultId: () => 'test', index: () => index, connections: () => [],
    loadLocal: key => storage.get(key), saveLocal: (key, value) => { storage.set(key, value); }, databases: () => undefined,
    note: path => files.has(path) ? { exclusions: index.exclusions, revision: '1' } : null,
    currentFields: async path => ({ fields: path === page ? fields : {} }),
    read: async path => { reads.push(path); return { fields: { tags: 'internal' }, body: files.get(path)! }; }
  };
  const scope: LookupScope = { folders: [], historyFolder: 'Support', channel: 'main', memory: true, log: true };
  assert.ok(projectMarker({ ...host, today: () => '2026-02-01' }, 'Atlas')?.release());
  const access = () => new LookupAccess(host, () => scope, new AbortController().signal);
  return { host, scope, access, index, fields, project, files, reads };
}

function boundFixture() {
  const f = fixture();
  f.fields.tangrow_id = crypto.randomUUID();
  f.index.notes = f.index.notes.map(note => note.path === page ? { ...note, fields: f.fields } : note);
  const lookup = f.host.note;
  f.host.note = path => path === page ? { ...lookup(path)!, fields: f.fields } : lookup(path);
  const fingerprint = projectFingerprint(f.index, page);
  assert.ok(fingerprint);
  const reference = fingerprint + ':2026-02-01T08:00:00.000';
  const body = f.files.get(memory)!.replace('~~~\n## Your rules\n~~~\n', '');
  f.files.set(memory, memoryContent(body, projectHeadingEdit(body, 'Atlas', 'Atlas', reference)!)!);
  const bind = (line: string) => line + journalTag(reference, '2026-03-02', line);
  f.files.set(log, f.files.get(log)!.replace(/^- .*Atlas: kept$/mu, bind));
  return { ...f, bind };
}

test('an open project can offer to identify its plain main note when a second canonical note supplies the status', () => {
  const f = fixture();
  const folder = DEFAULT_SETTINGS.projectFolder + '/Atlas';
  const main = folder + '/Atlas.md';
  const records = [
    { path: main, name: 'Atlas', created: 1, modified: 1 },
    { path: folder + '/index.md', name: 'index', created: 1, modified: 1, frontmatter: { status: 'open' } }
  ];
  f.files.set(main, '# Atlas');
  f.index.notes = records.map(record => ({ ...record, fields: record.frontmatter }));
  const unexpected = async () => assert.fail('Review must not touch project files');
  f.host.memory = { path: () => memory, identify: unexpected, read: unexpected, log: unexpected,
    submit: unexpected, undo: unexpected, folder: unexpected, receipts: () => [] };
  const body = '## Project · Atlas\n- Review';
  const review = () => projectRenames(f.host).review('grant', body, sections(body), () => true).unconfirmed.get('Project · Atlas');
  f.index.projects = buildWorkbenchPara(records.slice(0, 1), [], [folder], DEFAULT_SETTINGS).projects;
  assert.equal(review(), undefined);
  f.index.projects = buildWorkbenchPara(records, [], [folder], DEFAULT_SETTINGS).projects;
  assert.equal(review()?.identify, main);
});

test('project sections and log renames require unambiguous open projects, including explicit reads', async () => {
  for (const mode of ['open', 'local only', 'closed', 'ambiguous', 'excluded', 'optout', 'archived on disk']) {
    const f = mode === 'local only' ? fixture() : boundFixture();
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
    assert.equal(note.body.includes('Current decision'), mode === 'open' || mode === 'local only');
    assert.equal(daily.body.includes('kept'), mode === 'open');
    assert.ok(!f.reads.includes(page));
    assert.equal(f.files.size, 5);
  }
});

test('a project log label cannot authorize a longer name with a colon, a rename or a second project', async () => {
  const f = boundFixture();
  f.files.set(log, f.files.get(log)! + '\n' + [
    'Atlas\uFF1AQ4: hidden',
    'Atlas: Q4: hidden',
    'Atlas \u2192 Willow: hidden',
    'Atlas: Project · Willow: hidden',
    'Atlas\uFF1Avisible'
  ].map(row => f.bind('- 13:00:00.000 Project · ' + row)).join('\n'));
  const daily = await f.access().require(log);
  assert.doesNotMatch(daily.body, /hidden/);
  assert.match(daily.body, /visible/);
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

test('a notes-only device excludes retired names using archive paths without reading archived files', async () => {
  for (const archived of ['Archive/Atlas.md', 'Archive/Atlas/index.md', 'Archive/2026/Projects/ATLAS/Brief.md', 'Archives/Atlas.md']) {
    const f = fixture();
    f.index.exclusions.archiveFolder = '/Archive/';
    f.index.projectFolder = 'Projects';
    const before = f.access();
    assert.match((await before.require(memory)).body, /Current decision/);
    assert.doesNotMatch((await before.require(log)).body, /kept/);
    f.index.notes = [...f.index.notes, { path: archived, modified: 0 }];
    const blocked = archived.startsWith('Archive/');
    if (blocked) assert.throws(() => before.verifyNow(), AccessChanged);
    else before.verifyNow();
    const second = f.access();
    const note = await second.require(memory);
    const journal = await second.require(log);
    await second.verify();
    assert.equal(note.body.includes('Current decision'), !blocked);
    assert.doesNotMatch(journal.body, /kept/);
    assert.equal((await review(f.host)).memory.some(line => line.includes('Atlas')), !blocked);
    assert.match(note.body, /Public rule/);
    assert.match(journal.body, /Delivered/);
    assert.ok(!f.reads.includes(archived));
  }
});

test('an archived project does not retire its attached notes or container names', async () => {
  for (const name of ['Brief', '2026', 'Projects', 'Atlas']) {
    const f = fixture();
    f.index.exclusions.archiveFolder = 'Archive';
    f.index.projectFolder = 'Projects';
    f.index.notes = [...f.index.notes, { path: 'Archive/2026/Projects/Atlas/Brief.md', modified: 0 }];
    f.project.name = name;
    assert.ok(projectMarker(f.host, name)?.release());
    f.files.set(memory, '## Project · ' + name + '\n- Current decision');
    const note = await f.access().require(memory);
    assert.equal(note.body.includes('Current decision'), name !== 'Atlas', name);
  }
});

test('project logs cannot borrow a renamed, hidden or missing memory section on an independent device', async () => {
  for (const mode of ['renamed', 'hidden', 'missing']) {
    const f = boundFixture();
    const atlas = f.files.get(memory)!.split('\n').find(line => line.startsWith('## Project · Atlas'))!;
    const heading = mode === 'renamed' ? atlas.replace('Atlas', 'Harbor') : mode === 'hidden' ? '# Private\n' + atlas : '## About you';
    f.files.set(memory, '# Bot memory\n' + heading + '\n- Earlier decision');
    f.files.set(log, '## Recorded\n' + f.bind('- 11:00:00.000 Added memory · Project · Atlas: Old context') + '\n## Today\'s events\n- Delivered');
    const second = f.access();
    const entry = await second.require(log);
    await second.verify();
    assert.doesNotMatch(entry.body, /Atlas|Old context/);
    assert.match(entry.body, /Delivered/);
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
  const f = boundFixture();
  const access = f.access();
  assert.match((await access.require(log)).body, /kept/);
  const lookup = f.host.note;
  f.host.note = path => path === memory ? { ...lookup(path)!, revision: '2' } : lookup(path);
  assert.throws(() => access.verifyNow(), AccessChanged);
});

test('a search checks each project once, however many log lines name it, and the next verification checks it again', async () => {
  const f = boundFixture();
  const lines = Array.from({ length: 40 }, (_, i) => f.bind('- 12:00:' + String(i).padStart(2, '0') + '.000 Project · Atlas: kept ' + i));
  f.files.set(log, "## Today's events\n" + lines.join('\n'));
  let indexed = 0;
  const { index } = f.host;
  f.host.index = () => { indexed++; return index(); };
  const access = f.access();
  indexed = 0;
  const source = await access.require(log);
  assert.equal(source.body.match(/kept/gu)?.length, 40);
  assert.ok(indexed <= 2, 'index reads: ' + indexed);
  await access.verify();
  f.fields.tangrow_ai = false;
  await assert.rejects(access.verify(), AccessChanged);
});
