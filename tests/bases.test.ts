import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { baseDefinitions, managedFileTranslations, matchingGeneratedVersion, legacySetupReadmes, setupReadme, upgradedBaseContent, type BaseDefinition } from '../src/bases';
import chinese from '../src/locales/bases.zh-CN.json';
import { DEFAULT_SETTINGS, type Settings } from '../src/types';
import { parseBlockYaml } from './yaml-block';

const EN_SETTINGS: Settings = { ...DEFAULT_SETTINGS, language: 'en' };
const LEGACY_EN_SETTINGS: Settings = { ...EN_SETTINGS, supportFolder: '10-Life(Meta)/Tangrow' };

function filters(content: string): string[] {
  return content.split('\n')
    .filter((line) => line.startsWith('    - '))
    .map((line) => JSON.parse(line.slice(6)) as string);
}

test('all database definitions restrict files to Markdown and have unique stable names', () => {
  const bases = baseDefinitions(EN_SETTINGS);
  assert.equal(bases.length, 13);
  assert.equal(new Set(bases.map((base) => base.id)).size, bases.length);
  assert.equal(new Set(bases.map((base) => base.filename)).size, bases.length);
  for (const base of bases) {
    assert.equal(filters(base.content)[0], 'file.ext == "md"');
    assert.match(base.content, /views:\n  - type: table/);
    assert.ok(base.filename.endsWith('.base'));
  }
});

test('folder expressions preserve quoted paths through YAML and expression escaping', () => {
  const folder = 'Projects/Research "A"/Back\\slash';
  const bases = baseDefinitions({ ...EN_SETTINGS, projectFolder: folder, supportFolder: 'Meta/"Tangrow"' });
  const project = bases.find((base) => base.id === 'projects');
  const notes = bases.find((base) => base.id === 'notes');
  assert.ok(project);
  assert.ok(notes);
  assert.ok(filters(project.content).includes(`file.inFolder(${JSON.stringify(folder)})`));
  assert.ok(filters(notes.content).includes(`!file.inFolder(${JSON.stringify('Meta/"Tangrow"')})`));
});

test('existing project and source conventions do not require metadata migrations', () => {
  const bases = baseDefinitions(EN_SETTINGS);
  const project = bases.find((base) => base.id === 'projects')!;
  assert.ok(filters(project.content).includes('file.inFolder("20-Project")'));
  assert.ok(!project.content.includes('note.status'));
  assert.ok(!project.content.includes('note.type'));
  const source = bases.find((base) => base.id === 'sources')!;
  assert.ok(source.content.includes('note.source'));
  const task = bases.find((base) => base.id === 'tasks')!;
  assert.match(task.description, /Body checkboxes/);
  assert.ok(filters(task.content).some((filter) => filter.includes('file.hasTag("task")')));
});

test('support README documents additive storage and body-task boundary', () => {
  const readme = setupReadme(EN_SETTINGS);
  assert.match(readme, /00-Inbox/);
  assert.match(readme, /never overwritten/);
  assert.match(readme, /not individual checkboxes/);
  for (const base of baseDefinitions(EN_SETTINGS)) assert.ok(readme.includes(base.filename));
});

test('generated guides explain purchase terms, license privacy and service continuity', () => {
  const en = setupReadme(EN_SETTINGS);
  const zh = setupReadme({ ...EN_SETTINGS, language: 'zh-CN' });
  assert.match(en, /Start 24-hour trial/);
  assert.match(en, /all local features, including future versions.*AI usage is billed by the provider/);
  assert.match(en, /up to 3 devices.*at least once every 30 days/);
  assert.match(en, /redemption code \(when activating\), a device digest, platform, plugin version, and lease/);
  assert.match(en, /Never note content, file names, folders, tags, or usage statistics/);
  assert.match(en, /until their lease expires.*needs no activation.*GitHub Releases/);
  assert.match(zh, /开始 24 小时试用/);
  assert.match(zh, /当前及以后所有版本的本地功能.*AI 的用量费用由你连接的服务商收取/);
  assert.match(zh, /最多同时激活 3 台设备.*每 30 天内至少联网一次续期/);
  assert.match(zh, /兑换码（仅激活时）、设备摘要、平台、插件版本和租约/);
  assert.match(zh, /不包括笔记正文、文件名、目录、标签或使用统计/);
  assert.match(zh, /租约到期前照常使用.*GitHub Releases.*不需要激活/);
});

const LEGACY_ENGLISH_HASHES: Record<string, string> = {
  'Tangrow Notes.base': '4225d665eee65a54b609fb0c1584cffb772cd7e1ae0b431af8f4ecfdc8c59004',
  'Tangrow Recent.base': '6eadcd0eb6e960b5e4ac641926cdeedb704f53160a24ef44091c97cf5f3a9c7f',
  'Tangrow Projects.base': 'c2105f414c2f059ae0f053e8227ba5f12d31788da567f4c6dfca715c805293dc',
  'Tangrow Areas.base': '515dea26f90352b398b1b2122043e5c893a1e8c0eef23433f4bcc53c9f6e58c2',
  'Tangrow Resources.base': '966aa1206cd924c70cddf227892731166dd8c556d683cfc8edbca1ec2c28a245',
  'Tangrow Inbox.base': '18a1a6592384693e6dc0f5a660b347b5245d03cda0b09bdfd1c0500bc43084d7',
  'Tangrow Sources.base': '3eb6ed7897a8edd96618e24d80601fe076c708da66d4d02aa85487593a62139b',
  'Tangrow Captures.base': '314fc4a1411db0b6f8fed4cffff924f45f6efe68fcce8cbfc95e953db6db2ab3',
  'Tangrow Pins.base': '4a58b1524b337bc283620f1cca0185896ff6200d807cd0a88195e81b25383ae7',
  'Tangrow Drafts.base': '574af633d22cb977586bc919ed4f54bcbb87521fbc1dfb6fbd854b851f87e7ac',
  'Tangrow Focus.base': '88b1ff90a2c1f452148836dc47cb0cd9126ec83cc3685b7fd81477f5a300357d',
  'Tangrow Habits.base': 'fbfb166c5192e77d1d1a9d5dabdfc1c5f104e1023ed501e493f8f9a8138843b3',
  'Tangrow Task notes.base': '29c9f11d1cc9a09d05cdbfea39437bc044374338b93d0f13f379215c090257ae',
  'README.md': 'd8c6e0657b9d3c952f5cceafc49d2b6f805801fa6820f43a7cd795517e940c03'
};

// Released output changes only by adding a version: move the old output into the spec's `legacy` list and pin the new hash here.
const CURRENT_ENGLISH_HASHES: Record<string, string> = {
  ...LEGACY_ENGLISH_HASHES,
  'Tangrow Inbox.base': 'c85d17a97cdeb6e632e79ce261ea5cdcee9d3cd0026beeb4df5a13658747be8b',
  'README.md': 'ff1f09169d6563055343b7c59efe4ba71c415d4e08031929b414734bd5120e7c'
};

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

test('previous English and Chinese guides remain recognizable after the purchase update', () => {
  assert.equal(sha256(legacySetupReadmes(LEGACY_EN_SETTINGS)[0]!), 'bf84c6d0371517e048aeb5545cf878d9cfca163f82bfead7ca0fd7f8abbd08bd');
  assert.equal(sha256(legacySetupReadmes({ ...LEGACY_EN_SETTINGS, language: 'zh-CN' })[0]!), '4e2d39412b85a5f830665b0917677867bc6b45d12d0bfb6972eef56756c32ab6');
});

function knownVersions(settings: Settings): Map<string, string[]> {
  return new Map<string, string[]>([
    ...baseDefinitions(settings).map((base): [string, string[]] => [base.filename, [base.content, ...base.legacyContents]]),
    ['README.md', [setupReadme(settings), ...legacySetupReadmes(settings)]]
  ]);
}

test('the initial-release English output is still recognized as generated', () => {
  const versions = knownVersions(LEGACY_EN_SETTINGS);
  assert.deepEqual([...versions.keys()].sort(), Object.keys(LEGACY_ENGLISH_HASHES).sort());
  for (const [filename, contents] of versions) {
    const hashes = contents.map(sha256);
    assert.ok(hashes.includes(LEGACY_ENGLISH_HASHES[filename]!), filename);
    assert.equal(hashes[0], CURRENT_ENGLISH_HASHES[filename], filename);
    assert.equal(new Set(hashes).size, hashes.length, filename);
  }
  const inbox = baseDefinitions(LEGACY_EN_SETTINGS).find((base) => base.id === 'inbox')!;
  assert.deepEqual(inbox.legacyContents.map(sha256), [LEGACY_ENGLISH_HASHES['Tangrow Inbox.base']]);
  for (const base of baseDefinitions(LEGACY_EN_SETTINGS)) {
    if (base.id !== 'inbox') assert.deepEqual(base.legacyContents, [], base.filename);
  }
});

function inbox(settings: Settings): BaseDefinition {
  return baseDefinitions(settings).find((base) => base.id === 'inbox')!;
}

interface ParsedView { type: string; name: string; filters?: { and: string[] }; order: string[] }
interface ParsedBase { filters: { and: string[] }; properties: Record<string, { displayName: string }>; views: ParsedView[] }

test('the Inbox Base keeps its first view and adds a view of captures still to process', () => {
  for (const language of ['en', 'zh-CN'] as const) {
    const definition = inbox({ ...EN_SETTINGS, language });
    const current = parseBlockYaml(definition.content) as unknown as ParsedBase;
    const initial = parseBlockYaml(definition.legacyContents[0]!) as unknown as ParsedBase;
    assert.deepEqual(current.filters, initial.filters);
    assert.deepEqual(current.filters.and, ['file.ext == "md"', 'file.inFolder("00-Inbox")', '!file.inFolder("99-Tangrow")']);
    assert.equal(current.views.length, 2);
    assert.deepEqual(current.views[0], initial.views[0]);
    assert.deepEqual(initial.views.length, 1);
    const pending = current.views[1]!;
    assert.equal(pending.type, 'table');
    assert.equal(pending.name, language === 'en' ? 'Captures to process' : '待处理速记');
    assert.deepEqual(pending.filters, { and: ['note.tangrow_kind == "capture"', '(note.tangrow_processed_at == null || note.tangrow_processed_at == "")'] });
    assert.deepEqual(pending.order, ['file.name', 'file.ctime', 'note.tangrow_source', 'file.folder']);
    for (const column of [...current.views[0]!.order, ...pending.order]) assert.ok(current.properties[column]?.displayName, column);
    for (const [key, value] of Object.entries(initial.properties)) assert.deepEqual(current.properties[key], value, key);
  }
  assert.equal(chinese['Captures to process'], '待处理速记');
  const custom = inbox({ ...EN_SETTINGS, inboxFolder: 'Inbox "Mine"' });
  assert.ok(filters(custom.content).includes(`file.inFolder(${JSON.stringify('Inbox "Mine"')})`));
});

test('only an untouched earlier Inbox Base is upgraded, whatever formatting the host applied', () => {
  const definition = inbox(EN_SETTINGS);
  const legacy = definition.legacyContents[0]!;
  const parsed = parseBlockYaml(legacy) as unknown as ParsedBase;
  const reformatted = [
    'views:',
    '- type: table',
    `  name: ${parsed.views[0]!.name}`,
    '  order:',
    ...parsed.views[0]!.order.map((column) => `  - ${column}`),
    'properties:',
    ...Object.entries(parsed.properties).flatMap(([key, value]) => [`  ${key}:`, `    displayName: '${value.displayName}'`]),
    'filters:',
    '  and:',
    ...parsed.filters.and.map((filter) => `  - '${filter}'`),
    ''
  ].join('\n');
  assert.deepEqual(parseBlockYaml(reformatted), parseBlockYaml(legacy));
  assert.equal(upgradedBaseContent(definition, legacy, parseBlockYaml), definition.content);
  assert.equal(upgradedBaseContent(definition, reformatted, parseBlockYaml), definition.content);
  assert.equal(upgradedBaseContent(definition, definition.content, parseBlockYaml), undefined);
  const customized = [
    legacy.replace('file.inFolder(\\"00-Inbox\\")', 'file.inFolder(\\"00-Inbox/Today\\")'),
    legacy.replace('    name: "Inbox"', '    name: "My inbox"'),
    `${legacy}  - type: cards\n    name: "Gallery"\n`,
    legacy.replace('      - "file.mtime"\n', ''),
    `# Keep my notes\n${legacy}`,
    `${legacy}formulas:\n  age: "now() - file.ctime"\n`,
    'views: []\n',
    'not: [valid\n'
  ];
  for (const content of customized) {
    assert.notEqual(content, legacy);
    assert.equal(upgradedBaseContent(definition, content, parseBlockYaml), undefined, content);
  }
  // Another language, inbox or companion folder means a different generated file, left to its own setting.
  for (const other of [{ language: 'zh-CN' as const }, { inboxFolder: 'Inbox' }, { supportFolder: 'Meta/Tangrow' }]) {
    const otherLegacy = inbox({ ...EN_SETTINGS, ...other }).legacyContents[0]!;
    assert.equal(upgradedBaseContent(definition, otherLegacy, parseBlockYaml), undefined, JSON.stringify(other));
  }
  for (const base of baseDefinitions(EN_SETTINGS)) {
    if (base.id !== 'inbox') assert.equal(upgradedBaseContent(base, base.content, parseBlockYaml), undefined, base.filename);
  }
});

test('version matching prefers exact text so a loose parser cannot pick the wrong release', () => {
  const definition = inbox(EN_SETTINGS);
  const legacy = definition.legacyContents[0]!;
  const versions = [definition.content, legacy];
  const everythingEqual = (): unknown => ({});
  assert.equal(matchingGeneratedVersion(definition.filename, legacy, versions, everythingEqual), legacy);
  assert.equal(matchingGeneratedVersion(definition.filename, definition.content, versions, everythingEqual), definition.content);
  assert.equal(upgradedBaseContent(definition, legacy, everythingEqual), definition.content);
  assert.equal(matchingGeneratedVersion(definition.filename, `# note\n${legacy}`, versions, everythingEqual), undefined);
});

function withoutPresentation(content: string): string {
  return content.split('\n').filter((line) => !/^    (?:displayName|name): /.test(line)).join('\n');
}

test('Chinese Bases translate presentation while retaining filenames, expressions and property keys', () => {
  const english = baseDefinitions(EN_SETTINGS);
  const localized = baseDefinitions({ ...EN_SETTINGS, language: 'zh-CN' });
  assert.equal(localized[0]?.name, chinese.Notes);
  assert.ok(localized[0]?.content.includes(`    displayName: ${JSON.stringify(chinese.Note)}`));
  assert.ok(localized[0]?.content.includes(`    name: ${JSON.stringify(chinese.Notes)}`));
  for (const [index, base] of localized.entries()) {
    const original = english[index]!;
    assert.equal(base.id, original.id);
    assert.equal(base.filename, original.filename);
    assert.match(base.description, /\p{Script=Han}/u);
    assert.deepEqual(filters(base.content), filters(original.content));
    assert.equal(withoutPresentation(base.content), withoutPresentation(original.content));
  }
});

test('Chinese README keeps stable file links with localized aliases and original folder paths', () => {
  const settings: Settings = { ...EN_SETTINGS, language: 'zh-CN' };
  const readme = setupReadme(settings);
  assert.match(readme, /\p{Script=Han}/u);
  assert.ok(readme.includes(`[[Tangrow Notes.base|${chinese.Notes}]]`));
  for (const key of ['inboxFolder', 'projectFolder', 'supportFolder'] as const) assert.ok(readme.includes(settings[key]));
  for (const base of baseDefinitions(settings)) assert.ok(readme.includes(base.filename));
});

test('translation migration plans are reversible and change only generated presentation', () => {
  const settings: Settings = { ...LEGACY_EN_SETTINGS, language: 'zh-CN' };
  const forward = managedFileTranslations(settings, 'en');
  const reverse = new Map(managedFileTranslations(LEGACY_EN_SETTINGS, 'zh-CN').map((file) => [file.filename, file]));
  assert.equal(forward.length, 14);
  assert.equal(new Set(forward.map((file) => file.filename)).size, 14);
  for (const file of forward) {
    assert.equal(sha256(file.previous), CURRENT_ENGLISH_HASHES[file.filename]);
    assert.ok([file.previous, ...file.legacy].map(sha256).includes(LEGACY_ENGLISH_HASHES[file.filename]!), file.filename);
    assert.notEqual(file.previous, file.next);
    assert.equal(reverse.get(file.filename)?.next, file.previous);
    assert.equal(reverse.get(file.filename)?.previous, file.next);
    assert.deepEqual(file.legacy.length, reverse.get(file.filename)?.legacy.length);
    if (file.filename.endsWith('.base')) {
      assert.equal(withoutPresentation(file.previous), withoutPresentation(file.next));
      for (const [index, legacy] of file.legacy.entries()) assert.equal(withoutPresentation(legacy), withoutPresentation(reverse.get(file.filename)!.legacy[index]!));
    }
  }
  assert.ok(managedFileTranslations(settings, 'zh-CN').every((file) => file.previous === file.next));
});
