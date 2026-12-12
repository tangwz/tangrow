import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { reportCaptureCoverage } from '../src/card-report-data';
import type { WorkbenchArea, WorkbenchProject } from '../src/project-workbench-data';
import type { ReportRange, ReportSnapshot } from '../src/report-contract';
import type { CaptureRequest, Settings, Snapshot } from '../src/types';
import type { MockApp, Plugin as MockPlugin, TFile as MockFile, createMockApp as MockAppFactory } from './obsidian-mock';

interface TestPlugin extends MockPlugin {
  settings: Settings;
  snapshot(): Snapshot;
  processCapture(path: string, request: CaptureRequest): Promise<string | null>;
  loadReport(range: ReportRange): Promise<ReportSnapshot>;
  workbenchProjects(): WorkbenchProject[];
  workbenchAreas(): WorkbenchArea[];
}
interface Harness {
  TangrowPlugin: new (app: MockApp) => TestPlugin;
  createMockApp: typeof MockAppFactory;
  parseYaml(content: string): Record<string, unknown>;
  getFrontMatterInfo(content: string): { frontmatter: string; contentStart: number };
}
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({
  absWorkingDir: repository,
  stdin: { contents: "export { default as TangrowPlugin } from './src/main'; export * from './tests/obsidian-mock';", resolveDir: repository, loader: 'ts' },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
  plugins: [{ name: 'mock-capture-processing', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: path.join(repository, 'tests/obsidian-mock.ts') }));
  } }]
});
const moduleObject: { exports: unknown } = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(moduleObject, moduleObject.exports, createRequire(import.meta.url));
const harness = moduleObject.exports as Harness;

function setup() {
  const app = harness.createMockApp();
  const plugin = new harness.TangrowPlugin(app);
  plugin.settings.language = 'en';
  const source = app.vault.seedFile('00-Inbox/Capture.md', '---\ntangrow_kind: "capture"\ntangrow_status: "active"\ncustom: ["preserve", "these"]\n---\n\n# Original thought\r\n\r\nKeep **all** of this text and [[Existing]].\r\n');
  return { app, plugin, source };
}
function fields(file: MockFile): Record<string, unknown> {
  return harness.parseYaml(harness.getFrontMatterInfo(file.content).frontmatter);
}
function body(file: MockFile): string { return file.content.slice(harness.getFrontMatterInfo(file.content).contentStart); }
function notes(app: MockApp): MockFile[] { return app.vault.getMarkdownFiles().filter((file) => fields(file).tangrow_capture_action_id); }
function wikiLink(path: string): string { return `[[${path.replace(/\.md$/u, '')}]]`; }

async function assertTaskOwnershipAndProvenance(
  app: MockApp, plugin: TestPlugin, overview: MockFile, source: MockFile, association: MockFile, role: 'project' | 'area'
): Promise<void> {
  const lines = overview.content.split('\n');
  const line = lines.findIndex((text) => text.startsWith('- [ ]'));
  const offset = lines.slice(0, line).reduce((sum, text) => sum + text.length + 1, 0);
  const links = [...lines[line]!.matchAll(/\[\[([^\]]+)\]\]/gu)].map((match) => {
    const start = match.index!;
    const end = start + match[0].length;
    return { link: match[1]!, original: match[0], position: { start: { line, col: start, offset: offset + start }, end: { line, col: end, offset: offset + end } } };
  });
  const readCache = app.metadataCache.getFileCache;
  app.metadataCache.getFileCache = (file) => ({ ...readCache(file), ...(file === overview ? { links } : {}) });
  app.metadataCache.getFirstLinkpathDest = (path) => app.vault.getMarkdownFiles().find((file) => file.path === path || file.path === `${path}.md`) ?? null;
  Object.assign(app.metadataCache, { resolvedLinks: {} });

  const report = await plugin.loadReport(90);
  assert.deepEqual(report.records.find((record) => record.path === overview.path)?.captureTaskSources, [source.path]);
  assert.equal(reportCaptureCoverage(report).withResult, 1);
  plugin.snapshot();
  await new Promise((resolve) => setImmediate(resolve));
  const entities = role === 'project' ? plugin.workbenchProjects() : plugin.workbenchAreas();
  const owner = entities.find((entity) => entity.notePath === association.path);
  assert.deepEqual(owner?.tasks.map((task) => [task.path, task.line, task.sourceKind]), [[overview.path, line, 'overview']]);
}

test('turning a capture into a note preserves the source body and unknown properties with two-way links', async () => {
  const { app, plugin, source } = setup();
  const originalBody = body(source);
  assert.equal(plugin.snapshot().captures[0]?.processed, false);
  const destination = await plugin.processCapture(source.path, { action: 'note', title: 'A lasting idea' });
  const result = notes(app)[0]!;
  assert.equal(result.path, '00-Inbox/A lasting idea.md');
  assert.equal(destination, result.path);
  assert.ok(body(result).includes(originalBody.trim()));
  assert.equal(body(source), originalBody);
  assert.deepEqual(fields(source).custom, ['preserve', 'these']);
  assert.equal(fields(source).tangrow_status, 'active');
  assert.equal(fields(result).tangrow_source, wikiLink(source.path));
  assert.equal(fields(source).tangrow_capture_result, wikiLink(result.path));
  assert.equal(fields(source).tangrow_capture_processing, undefined);
  assert.ok(Number.isFinite(Date.parse(String(fields(source).tangrow_processed_at))));
  assert.equal(plugin.snapshot().captures[0]?.processed, true);
  await plugin.processCapture(source.path, { action: 'note', title: 'A lasting idea' });
  assert.equal(notes(app).length, 1);
});

test('a converted note can use an existing project directory without changing the project or moving the source', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile('20-Project/Launch/Launch.md', '# Project content stays.\n');
  await plugin.processCapture(source.path, { action: 'note', title: 'Launch insight', projectPath: project.path });
  const result = notes(app)[0]!;
  assert.equal(result.path, '20-Project/Launch/Launch insight.md');
  assert.equal(fields(result).tangrow_project, wikiLink(project.path));
  assert.equal(project.content, '# Project content stays.\n');
  assert.equal(source.path, '00-Inbox/Capture.md');
});

test('a converted note filed with a root-level project note stays in the inbox instead of becoming another project', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile('20-Project/Solo.md', '# Solo project.\n');
  await plugin.processCapture(source.path, { action: 'note', title: 'Solo insight', projectPath: project.path });
  const result = notes(app)[0]!;
  assert.equal(result.path, '00-Inbox/Solo insight.md');
  assert.equal(fields(result).tangrow_project, wikiLink(project.path));
  assert.equal(fields(source).tangrow_capture_result, wikiLink(result.path));
  assert.equal(project.content, '# Solo project.\n');
  assert.deepEqual(app.vault.getMarkdownFiles().map((file) => file.path).filter((path) => path.startsWith('20-Project/')), [project.path]);
});

test('a converted note in a project or area folder never takes a name that would make it the canonical note', async () => {
  const cases: Array<{ title: string; seed: string[]; project?: string; area?: string; resource?: string; expected: string }> = [
    { title: 'README', seed: ['20-Project/Launch/Launch.md'], project: '20-Project/Launch/Launch.md', expected: '20-Project/Launch/README (2).md' },
    { title: 'index', seed: ['20-Project/Launch/Launch.md'], project: '20-Project/Launch/Launch.md', expected: '20-Project/Launch/index (2).md' },
    { title: 'Overview', seed: ['20-Project/Launch/Launch.md'], project: '20-Project/Launch/Launch.md', expected: '20-Project/Launch/Overview (2).md' },
    // No `Launch.md` exists yet; the folder's own name is reserved anyway, and an existing numbered note is still skipped.
    { title: 'launch', seed: ['20-Project/Launch/README.md', '20-Project/Launch/launch (2).md'], project: '20-Project/Launch/README.md', expected: '20-Project/Launch/launch (3).md' },
    { title: 'Health', seed: ['30-Area/Health/Routine.md'], area: '30-Area/Health', expected: '30-Area/Health/Health (2).md' },
    { title: 'ReadMe', seed: ['30-Area/Health/Health.md'], area: '30-Area/Health', expected: '30-Area/Health/ReadMe (2).md' },
    { title: 'Launch insight', seed: ['20-Project/Launch/Launch.md'], project: '20-Project/Launch/Launch.md', expected: '20-Project/Launch/Launch insight.md' },
    { title: 'README (2)', seed: ['20-Project/Launch/Launch.md'], project: '20-Project/Launch/Launch.md', expected: '20-Project/Launch/README (2).md' },
    // Only a project's or area's own folder has a canonical note: a deeper folder, a resource and the inbox keep the title.
    { title: 'README', seed: ['20-Project/Launch/Launch.md', '20-Project/Launch/Docs/Spec.md'], project: '20-Project/Launch/Docs/Spec.md', expected: '20-Project/Launch/Docs/README.md' },
    { title: 'README', seed: ['40-Resources/Rust/Book.md'], resource: '40-Resources/Rust', expected: '40-Resources/Rust/README.md' },
    { title: 'Index', seed: [], expected: '00-Inbox/Index.md' }
  ];
  for (const { title, seed, project, area, resource, expected } of cases) {
    const { app, plugin, source } = setup();
    for (const path of seed) app.vault.seedFile(path, '# Existing\n');
    const destination = area ? { kind: 'area' as const, path: area } : resource ? { kind: 'resource' as const, path: resource } : undefined;
    const result = await plugin.processCapture(source.path, { action: 'note', title, ...(project ? { projectPath: project } : {}), ...(destination ? { destination } : {}) });
    assert.equal(result, expected, title);
    assert.deepEqual(app.vault.createdPaths, [expected], title);
  }
});

test('a capture titled like the project note stays in the project content list and leaves its canonical note alone', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile('20-Project/Launch/README.md', '---\ntangrow_kind: project\ntangrow_status: done\n---\n# Launch\n');
  const result = await plugin.processCapture(source.path, { action: 'note', title: 'Launch', projectPath: project.path });
  assert.equal(result, '20-Project/Launch/Launch (2).md');
  plugin.snapshot();
  await new Promise((resolve) => setImmediate(resolve));
  const launch = plugin.workbenchProjects().find((entry) => entry.path === '20-Project/Launch');
  assert.equal(launch?.notePath, project.path);
  assert.equal(launch?.status, 'done');
  assert.deepEqual(launch?.notes.map((note) => note.path), [result]);
});

test('note and project actions use property wikilinks when the host prefers Markdown links', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile('20-Project/Launch/Launch.md', '# Launch');
  app.fileManager.generateMarkdownLink = (file) => `[${file.basename}](${file.path})`;
  await plugin.processCapture(source.path, { action: 'note', title: 'Launch insight', projectPath: project.path });
  const result = notes(app)[0]!;
  assert.equal(fields(result).tangrow_project, '[[20-Project/Launch/Launch]]');
  assert.equal(fields(result).tangrow_source, '[[00-Inbox/Capture]]');
  assert.equal(fields(source).tangrow_capture_result, '[[20-Project/Launch/Launch insight]]');

  await plugin.processCapture(source.path, { action: 'pending' });
  await plugin.processCapture(source.path, { action: 'project', projectPath: project.path });
  assert.equal(fields(source).tangrow_project, '[[20-Project/Launch/Launch]]');
  assert.equal(fields(source).tangrow_capture_result, '[[20-Project/Launch/Launch insight]]');
});

test('project conversion rebases relative Markdown links and images without changing the source body', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile('20-Project/Launch/Launch.md', '# Project content stays.\n');
  source.content += '\r\n![sketch](./assets/sketch.png)\r\n[Plan](./Plan.md#Next "The plan")\r\n[Guide](../40-Resources/Guide.md)\r\n[ref]: <./assets/my sketch.png>\r\n';
  const original = body(source);
  await plugin.processCapture(source.path, { action: 'note', title: 'Launch insight', projectPath: project.path });
  const result = notes(app)[0]!;
  assert.match(body(result), /!\[sketch\]\(\.\.\/\.\.\/00-Inbox\/assets\/sketch\.png\)/);
  assert.match(body(result), /\[Plan\]\(\.\.\/\.\.\/00-Inbox\/Plan\.md#Next "The plan"\)/);
  assert.match(body(result), /\[Guide\]\(\.\.\/\.\.\/40-Resources\/Guide\.md\)/);
  assert.match(body(result), /\[ref\]: <\.\.\/\.\.\/00-Inbox\/assets\/my sketch\.png>/);
  assert.equal(body(source), original);
  assert.equal(project.content, '# Project content stays.\n');
});

test('a resumed project conversion rebases the current body only once', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile('20-Project/Launch/Launch.md', '# Launch');
  source.content += '\n![sketch](./assets/first.png)\n';
  app.vault.failCreates = 1;
  await assert.rejects(plugin.processCapture(source.path, { action: 'note', title: 'Retry insight', projectPath: project.path }), /write failure/);
  source.content += '\n[Later](./Plan.md#Next)\n';
  const original = body(source);
  await plugin.processCapture(source.path, { action: 'resume' });
  const result = notes(app)[0]!;
  assert.match(body(result), /!\[sketch\]\(\.\.\/\.\.\/00-Inbox\/assets\/first\.png\)/);
  assert.match(body(result), /\[Later\]\(\.\.\/\.\.\/00-Inbox\/Plan\.md#Next\)/);
  assert.equal(body(source), original);
  await plugin.processCapture(source.path, { action: 'resume' });
  assert.equal(notes(app).length, 1);
});

test('a matching retry continues an older note receipt with a Markdown project link', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile('20-Project/Launch/Launch.md', '# Launch');
  const legacyLink = '[Launch](Launch.md)';
  app.fileManager.generateMarkdownLink = (file) => `[${file.basename}](${file.name})`;
  const request: CaptureRequest = { action: 'note', title: 'Retry insight', projectPath: project.path };
  app.vault.failCreates = 1;
  await assert.rejects(plugin.processCapture(source.path, request), /write failure/);
  await app.fileManager.processFrontMatter(source, (fields) => {
    (fields.tangrow_capture_processing as { project: string }).project = legacyLink;
  });

  await plugin.processCapture(source.path, request);
  const result = notes(app)[0]!;
  assert.equal(fields(result).tangrow_project, legacyLink);
  assert.equal(fields(result).tangrow_source, wikiLink(source.path));
  assert.equal(fields(source).tangrow_capture_result, wikiLink(result.path));
  assert.equal(fields(source).tangrow_capture_processing, undefined);
});

test('project conversion respects Obsidian vault-root and shortest-path resolution', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile('20-Project/Launch/Launch.md', '# Launch');
  const root = app.vault.seedFile('40-Resources/Guide.md', '# Guide');
  const near = app.vault.seedFile('00-Inbox/Plan.md', '# Inbox plan');
  const other = app.vault.seedFile('20-Project/Launch/Plan.md', '# Project plan');
  app.metadataCache.getFirstLinkpathDest = (linkpath, sourcePath) => linkpath === root.path ? root
    : linkpath === 'Plan.md' ? sourcePath === source.path ? near : other : null;
  source.content += '\n[Guide](40-Resources/Guide.md)\n[Plan](Plan.md#Next)\n';
  const original = body(source);
  await plugin.processCapture(source.path, { action: 'note', title: 'Linked insight', projectPath: project.path });
  const result = notes(app)[0]!;
  assert.match(body(result), /\[Guide\]\(40-Resources\/Guide\.md\)/);
  assert.match(body(result), /\[Plan\]\(\.\.\/\.\.\/00-Inbox\/Plan\.md#Next\)/);
  assert.equal(body(source), original);
});

test('project conversion preserves wiki link and embed targets despite duplicate names', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile('20-Project/Launch/Launch.md', '# Launch');
  const near = app.vault.seedFile('00-Inbox/Plan.md', '# Inbox plan');
  const other = app.vault.seedFile('20-Project/Launch/Plan.md', '# Project plan');
  app.metadataCache.getFirstLinkpathDest = (linkpath, sourcePath) => linkpath === 'Plan'
    ? sourcePath === source.path ? near : other
    : app.vault.getAbstractFileByPath(linkpath) as MockFile | null;
  source.content += '\r\n[[Plan#Next|The plan]]\r\n![[Plan#^block]]\r\n';
  const original = body(source);
  await plugin.processCapture(source.path, { action: 'note', title: 'Linked insight', projectPath: project.path });
  const result = notes(app)[0]!;
  assert.match(body(result), /\[\[00-Inbox\/Plan.md#Next\|The plan\]\]/);
  assert.match(body(result), /!\[\[00-Inbox\/Plan.md#\^block\]\]/);
  assert.equal(app.metadataCache.getFirstLinkpathDest('00-Inbox/Plan.md', result.path), near);
  assert.equal(body(source), original);
  assert.equal(near.content, '# Inbox plan');
  assert.equal(other.content, '# Project plan');
});

test('task conversion appends a single checkbox and source link without rewriting existing queries', async () => {
  const { app, plugin, source } = setup();
  const content = '---\ncustom: "keep"\n---\n\n# Existing tasks\n\n```tasks\nnot done\n```\n';
  const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, content);
  const request: CaptureRequest = { action: 'task', title: 'Follow up on the idea' };
  await Promise.all([plugin.processCapture(source.path, request), plugin.processCapture(source.path, request)]);
  assert.ok(overview.content.startsWith(content));
  assert.equal((overview.content.match(/^- \[ \]/gm) ?? []).length, 1);
  assert.ok(overview.content.includes(`Follow up on the idea [[${source.path}]]`));
  assert.match(overview.content, /<!-- tangrow-capture:[\da-f-]+ -->/);
  assert.equal(fields(source).tangrow_capture_result, wikiLink(overview.path));
  assert.equal(app.vault.getMarkdownFiles().length, 2);
});

test('a task body honors the Markdown link preference while its result property uses a wikilink', async () => {
  const { app, plugin, source } = setup();
  const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, '# Existing tasks\n');
  app.fileManager.generateMarkdownLink = (file) => `[${file.basename}](${file.path})`;
  await plugin.processCapture(source.path, { action: 'task', title: 'Follow up' });
  assert.ok(overview.content.includes(`- [ ] Follow up [Capture](${source.path}) <!-- tangrow-capture:`));
  assert.equal(fields(source).tangrow_capture_result, '[[10-Life(Meta)/12-Tasks]]');
});

test('task conversion keeps the selected project link through an interrupted operation', async () => {
  const { app, plugin, source } = setup();
  const content = '# Existing tasks\n\n```tasks\nnot done\n```\n';
  const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, content);
  const project = app.vault.seedFile('20-Project/Launch/Launch.md', '# Launch');
  const apply = app.vault.process.bind(app.vault);
  app.vault.process = async (file, transform) => {
    if (file === overview) throw new Error('Task write failed');
    return apply(file, transform);
  };
  const request: CaptureRequest = { action: 'task', title: 'Follow up', projectPath: project.path };
  await assert.rejects(plugin.processCapture(source.path, request), /Task write failed/);
  assert.equal(overview.content, content);
  await assert.rejects(plugin.processCapture(source.path, { action: 'task', title: request.title }), /unfinished/);

  app.vault.process = apply;
  await plugin.processCapture(source.path, { action: 'resume' });
  assert.ok(overview.content.startsWith(content));
  assert.equal((overview.content.match(/^- \[ \]/gm) ?? []).length, 1);
  const projectLink = `[[${app.metadataCache.fileToLinktext(project, overview.path)}]]`;
  assert.ok(overview.content.includes(`Follow up ${projectLink} [[${source.path}]] <!-- tangrow-capture:`));
  assert.equal(project.content, '# Launch');
  assert.equal(fields(source).tangrow_capture_processing, undefined);
  await assertTaskOwnershipAndProvenance(app, plugin, overview, source, project, 'project');
});

test('PARA filing creates only a new note in an existing area or resource folder', async () => {
  for (const kind of ['area', 'resource'] as const) {
    const { app, plugin, source } = setup();
    const original = body(source);
    const root = kind === 'area' ? plugin.settings.areaFolder : plugin.settings.resourcesFolder;
    const entry = kind === 'area' ? app.vault.seedFolder(`${root}/Health`) : app.vault.seedFile(`${root}/Sources.md`, '# Reference entry');
    const folder = kind === 'area' ? entry.path : root;
    const destination = { kind, path: entry.path };
    const path = await plugin.processCapture(source.path, { action: 'note', title: 'Keep this', destination });
    assert.equal(path, `${folder}/Keep this.md`);
    assert.deepEqual(app.vault.createdPaths, [path]);
    assert.equal(body(source), original);
    assert.equal(fields(source).tangrow_capture_result, wikiLink(`${folder}/Keep this.md`));
    assert.equal(fields(notes(app)[0]!).tangrow_source, wikiLink(source.path));
    assert.equal(fields(notes(app)[0]!).tangrow_project, undefined);
  }
});

test('filing a capture at a standalone area creates a member and excludes it from area destinations', async () => {
  const { app, plugin, source } = setup();
  const originalBody = body(source);
  const area = app.vault.seedFile('30-Area/Health.md', '# Health');
  app.metadataCache.getFirstLinkpathDest = (link) => link === '30-Area/Health' ? area : null;
  const result = await plugin.processCapture(source.path, { action: 'note', title: 'Update', destination: { kind: 'area', path: area.path } });
  assert.equal(result, '30-Area/Update.md');
  assert.equal(fields(notes(app)[0]!).tangrow_area_member, wikiLink(area.path));
  assert.equal(fields(notes(app)[0]!).tangrow_source, wikiLink(source.path));
  assert.equal(area.content, '# Health');
  assert.equal(body(source), originalBody);
  assert.deepEqual(plugin.workbenchAreas().map(area => [area.path, area.noteCount]), [[area.path, 2]]);
  await plugin.processCapture(source.path, { action: 'pending' });
  await assert.rejects(plugin.processCapture(source.path, { action: 'note', title: 'Other', destination: { kind: 'area', path: result! } }), /existing area or resource/);
});

test('same-title PARA filing links the result back to the original capture', async () => {
  const { app, plugin, source } = setup();
  const original = body(source);
  const folder = app.vault.seedFolder(`${plugin.settings.resourcesFolder}/Research`);
  const resultPath = `${folder.path}/${source.basename}.md`;
  const hostLink = app.metadataCache.fileToLinktext;
  app.metadataCache.fileToLinktext = (file, from) => file === source && from === resultPath
    ? file.basename : hostLink(file, from);

  const path = await plugin.processCapture(source.path, {
    action: 'note', title: source.basename, destination: { kind: 'resource', path: folder.path }
  });

  const result = notes(app)[0]!;
  assert.equal(path, resultPath);
  assert.equal(result.path, resultPath);
  assert.equal(fields(result).tangrow_source, '[[00-Inbox/Capture]]');
  assert.equal(fields(source).tangrow_capture_result, wikiLink(resultPath));
  assert.equal(fields(source).tangrow_capture_processing, undefined);
  assert.equal(body(source), original);
  assert.deepEqual(app.vault.createdPaths, [resultPath]);
});

test('invalid PARA selections cannot prepare an action or create a destination folder', async () => {
  const { app, plugin, source } = setup();
  const nested = app.vault.seedFolder(`${plugin.settings.areaFolder}/Work/Nested`);
  const outside = app.vault.seedFolder('Unrelated');
  const original = source.content;
  for (const path of [nested.path, outside.path, `${plugin.settings.areaFolder}/Missing`, '../escape']) {
    await assert.rejects(plugin.processCapture(source.path, { action: 'note', title: 'Keep this', destination: { kind: 'area', path } }));
    assert.equal(source.content, original);
    assert.deepEqual(app.vault.createdPaths, []);
  }
});

test('PARA filing resumes the saved destination and does not recreate a missing selected folder', async () => {
  const { app, plugin, source } = setup();
  const folder = app.vault.seedFolder(`${plugin.settings.resourcesFolder}/Systems`);
  const request: CaptureRequest = { action: 'note', title: 'Reliability', destination: { kind: 'resource', path: folder.path } };
  app.vault.failCreates = 1;
  await assert.rejects(plugin.processCapture(source.path, request), /write failure/);
  await assert.rejects(plugin.processCapture(source.path, { action: 'note', title: request.title }), /unfinished/);
  app.vault.entries.delete(folder.path);
  await assert.rejects(plugin.processCapture(source.path, { action: 'resume' }), /existing area or resource/);
  assert.deepEqual(app.vault.createdPaths, []);
  app.vault.seedFolder(folder.path);
  plugin.settings.resourcesFolder = 'New resource root';
  const path = await plugin.processCapture(source.path, { action: 'resume' });
  assert.equal(path, `${folder.path}/Reliability.md`);
  assert.deepEqual(app.vault.createdPaths, [path]);
});

test('PARA filing rejects a saved target in a different existing folder', async () => {
  const { app, plugin, source } = setup();
  const area = app.vault.seedFolder(`${plugin.settings.areaFolder}/Health.md`);
  const unrelated = app.vault.seedFolder('Unrelated');
  app.vault.failCreates = 1;
  await assert.rejects(plugin.processCapture(source.path, { action: 'note', title: 'Keep this', destination: { kind: 'area', path: area.path } }), /write failure/);
  const receipt = fields(source).tangrow_capture_processing as { target: string };
  for (const folder of [plugin.settings.areaFolder, unrelated.path]) {
    await app.fileManager.processFrontMatter(source, (fields) => {
      fields.tangrow_capture_processing = { ...receipt, target: `${folder}/Keep this.md` };
    });
    const beforeResume = source.content;
    await assert.rejects(plugin.processCapture(source.path, { action: 'resume' }), /saved capture action is invalid/);
    assert.equal(source.content, beforeResume);
    assert.deepEqual(app.vault.createdPaths, []);
  }
});

test('task conversion appends the chosen area link from the saved action after a failure', async () => {
  const { app, plugin, source } = setup();
  const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, '# Existing tasks\n');
  const area = app.vault.seedFile(`${plugin.settings.areaFolder}/Work/README.md`, '# Work');
  const request: CaptureRequest = { action: 'task', title: 'Follow up', areaPath: area.path };
  const apply = app.vault.process.bind(app.vault);
  app.vault.process = async (file, transform) => {
    if (file === overview) throw new Error('Task write failed');
    return apply(file, transform);
  };
  await assert.rejects(plugin.processCapture(source.path, request), /Task write failed/);
  await assert.rejects(plugin.processCapture(source.path, { action: 'task', title: request.title }), /unfinished/);
  app.vault.process = apply;
  await plugin.processCapture(source.path, { action: 'resume' });
  assert.equal((overview.content.match(/^- \[ \]/gm) ?? []).length, 1);
  const areaLink = `[[${app.metadataCache.fileToLinktext(area, overview.path)}]]`;
  assert.ok(overview.content.includes(`Follow up ${areaLink} [[${source.path}]] <!-- tangrow-capture:`));
  assert.equal(area.content, '# Work');
  assert.equal(fields(source).tangrow_capture_processing, undefined);
  await assertTaskOwnershipAndProvenance(app, plugin, overview, source, area, 'area');
});

test('linking a project and marking processed only update the selected capture properties', async () => {
  for (const action of ['project', 'done'] as const) {
    const { app, plugin, source } = setup();
    const original = body(source);
    const project = app.vault.seedFile('20-Project/Existing.md', '# Existing project.');
    await plugin.processCapture(source.path, action === 'project' ? { action, projectPath: project.path } : { action });
    assert.equal(body(source), original);
    assert.equal(project.content, '# Existing project.');
    assert.deepEqual(fields(source).custom, ['preserve', 'these']);
    assert.equal(fields(source).tangrow_project, action === 'project' ? wikiLink(project.path) : undefined);
    assert.equal(plugin.snapshot().captures[0]?.processed, true);
    assert.deepEqual(app.vault.createdPaths, []);
  }
});

test('invalid destinations and titles cannot prepare an action or create a parallel task note', async () => {
  const { app, plugin, source } = setup();
  const outside = app.vault.seedFile('40-Resources/Not a project.md', '# Resource.');
  const original = source.content;
  for (const request of [
    { action: 'task', title: 'Missing existing task overview' },
    { action: 'task', title: 'Invalid\nsecond line' },
    { action: 'note', title: '../escape' },
    { action: 'project', projectPath: outside.path },
    { action: 'resume' }
  ] as CaptureRequest[]) {
    await assert.rejects(plugin.processCapture(source.path, request));
    assert.equal(source.content, original);
    assert.deepEqual(app.vault.createdPaths, []);
  }
  plugin.settings.taskOverviewPath = source.path;
  await assert.rejects(plugin.processCapture(source.path, { action: 'task', title: 'Self target' }), /different/);
  await assert.rejects(plugin.processCapture(outside.path, { action: 'done' }), /no longer exists/);
  assert.equal(source.content, original);
});

test('excluded project notes cannot receive new capture results or associations', async () => {
  const { app, plugin, source } = setup();
  const { projectFolder } = plugin.settings;
  plugin.settings.archiveFolder = `${projectFolder}/Archive`;
  plugin.settings.supportFolder = `${projectFolder}/Companion`;
  const taskOverview = app.vault.seedFile(plugin.settings.taskOverviewPath, '# Tasks\n');
  const original = source.content;
  for (const root of [plugin.settings.archiveFolder, plugin.settings.supportFolder]) {
    const { path: projectPath } = app.vault.seedFile(`${root}/Hidden/Project.md`, '# Project');
    const requests: CaptureRequest[] = [
      { action: 'note', title: 'A note', projectPath },
      { action: 'task', title: 'A task', projectPath },
      { action: 'project', projectPath }
    ];
    for (const request of requests) {
      await assert.rejects(plugin.processCapture(source.path, request), /existing project note/);
      assert.equal(source.content, original);
      assert.equal(taskOverview.content, '# Tasks\n');
      assert.deepEqual(app.vault.createdPaths, []);
    }
  }
});

test('capture processing can resume a saved project destination after an archive setting change', async () => {
  const { app, plugin, source } = setup();
  const project = app.vault.seedFile(`${plugin.settings.projectFolder}/Launch/Launch.md`, '# Launch');
  const request: CaptureRequest = { action: 'note', title: 'Keep this', projectPath: project.path };
  app.vault.failCreates = 1;
  await assert.rejects(plugin.processCapture(source.path, request), /write failure/);
  const { target } = fields(source).tangrow_capture_processing as { target: string };
  plugin.settings.archiveFolder = project.parent!.path;

  assert.equal(await plugin.processCapture(source.path, { action: 'resume' }), target);
  assert.deepEqual(app.vault.createdPaths, [target]);
  assert.equal(fields(source).tangrow_capture_processing, undefined);
});

test('restoring pending status preserves the converted note and source provenance', async () => {
  const { app, plugin, source } = setup();
  await plugin.processCapture(source.path, { action: 'note', title: 'Keep this saved result' });
  const result = notes(app)[0]!;
  const content = result.content;
  const sourceBody = body(source);
  await plugin.processCapture(source.path, { action: 'pending' });
  assert.equal(plugin.snapshot().captures[0]?.processed, false);
  assert.equal(result.content, content);
  assert.equal(body(source), sourceBody);
  assert.equal(fields(source).tangrow_capture_result, wikiLink(result.path));
  assert.equal(notes(app).length, 1);
});

test('processing again accumulates results and preserves the original result through project linking', async () => {
  const { app, plugin, source } = setup();
  app.fileManager.generateMarkdownLink = (file) => `[${file.basename}](${file.path})`;
  const sourceBody = body(source);
  const first = await plugin.processCapture(source.path, { action: 'note', title: 'First idea' });
  await plugin.processCapture(source.path, { action: 'pending' });
  const second = await plugin.processCapture(source.path, { action: 'note', title: 'Second idea' });
  await plugin.processCapture(source.path, { action: 'pending' });
  const project = app.vault.seedFile('20-Project/Existing.md', '# Existing project');
  assert.equal(await plugin.processCapture(source.path, { action: 'project', projectPath: project.path }), project.path);

  assert.equal(fields(source).tangrow_capture_result, '[[00-Inbox/First idea]]');
  assert.deepEqual(fields(source).tangrow_capture_results, ['[[00-Inbox/First idea]]', '[[00-Inbox/Second idea]]']);
  assert.equal(fields(source).tangrow_project, wikiLink(project.path));
  assert.equal(body(source), sourceBody);
  assert.deepEqual(notes(app).map((note) => note.path), [first, second]);
});

test('capture result writes retain imported values and deduplicate tasks in one overview', async () => {
  const { app, plugin, source } = setup();
  app.fileManager.generateMarkdownLink = (file) => `[${file.basename}](${file.path})`;
  const legacy = '[[Legacy.md]]';
  const imported = '[[Imported note.md]]';
  await app.fileManager.processFrontMatter(source, (fields) => {
    fields.tangrow_capture_result = legacy;
    fields.tangrow_capture_results = imported;
  });
  const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, '# Tasks\n');
  const taskLink = wikiLink(overview.path);

  assert.equal(await plugin.processCapture(source.path, { action: 'task', title: 'First task' }), overview.path);
  await plugin.processCapture(source.path, { action: 'pending' });
  assert.equal(await plugin.processCapture(source.path, { action: 'task', title: 'Second task' }), overview.path);

  assert.equal(fields(source).tangrow_capture_result, legacy);
  assert.deepEqual(fields(source).tangrow_capture_results, [imported, taskLink]);
  assert.deepEqual(fields(source).tangrow_capture_task_results, [taskLink]);
  assert.equal(overview.content.match(/^- \[ \] /gm)?.length, 2);
});

test('failed preparation cannot create a result or change the original capture', async () => {
  const { app, plugin, source } = setup();
  const original = source.content;
  const update = app.fileManager.processFrontMatter;
  app.fileManager.processFrontMatter = async () => { throw new Error('Preparation failed'); };
  await assert.rejects(plugin.processCapture(source.path, { action: 'note', title: 'Prepared safely' }), /Preparation failed/);
  assert.equal(source.content, original);
  assert.equal(notes(app).length, 0);
  app.fileManager.processFrontMatter = update;
  await plugin.processCapture(source.path, { action: 'note', title: 'Prepared safely' });
  assert.equal(notes(app).length, 1);
});

test('a failed result write retains the durable action and resumes it after a fresh plugin instance', async () => {
  const { app, plugin, source } = setup();
  app.vault.failCreates = 1;
  await assert.rejects(plugin.processCapture(source.path, { action: 'note', title: 'A retryable note' }), /write failure/);
  const receipt = fields(source).tangrow_capture_processing as { id: string; target: string };
  assert.ok(receipt.id);
  assert.equal(plugin.snapshot().captures[0]?.processing, true);
  assert.equal(plugin.snapshot().captures[0]?.processed, false);
  await assert.rejects(plugin.processCapture(source.path, { action: 'task', title: 'A conflicting action' }), /unfinished/);
  const restarted = new harness.TangrowPlugin(app);
  await restarted.processCapture(source.path, { action: 'resume' });
  assert.equal(notes(app).length, 1);
  assert.equal(notes(app)[0]!.path, receipt.target);
  assert.equal(fields(notes(app)[0]!).tangrow_capture_action_id, receipt.id);
});

for (const action of ['note', 'task', 'filing'] as const) {
  test(`${action}: failed completion can find a moved result without a metadata index or duplicate writes`, async () => {
    const { app, plugin, source } = setup();
    const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, '# Existing tasks.\n');
    const update = app.fileManager.processFrontMatter;
    let calls = 0;
    app.fileManager.processFrontMatter = async (file, change) => {
      if (++calls === 2) throw new Error('Completion state failed');
      await update(file, change);
    };
    const original = body(source);
    const request: CaptureRequest = action === 'filing' ? {
      action: 'note', title: 'Write once', destination: { kind: 'area', path: app.vault.seedFolder(`${plugin.settings.areaFolder}/Work`).path }
    } : { action, title: 'Write once' };
    await assert.rejects(plugin.processCapture(source.path, request), /Completion state failed/);
    assert.ok(fields(source).tangrow_capture_processing);
    assert.equal(body(source), original);
    const result = action === 'task' ? overview : notes(app)[0]!;
    const savedContent = result.content;
    const freshApp = harness.createMockApp();
    for (const file of app.vault.getMarkdownFiles()) freshApp.vault.seedFile(file === result ? `Moved/${file.name}` : file.path, file.content);
    freshApp.metadataCache.getFileCache = () => ({ frontmatter: undefined, listItems: [] });
    const restarted = new harness.TangrowPlugin(freshApp);
    await restarted.processCapture(source.path, { action: 'resume' });
    const recoveredSource = freshApp.vault.getAbstractFileByPath(source.path) as MockFile;
    const recoveredResult = freshApp.vault.getAbstractFileByPath(`Moved/${result.name}`) as MockFile;
    assert.equal(recoveredResult.content, savedContent);
    assert.equal(fields(recoveredSource).tangrow_capture_result, wikiLink(recoveredResult.path));
    assert.equal(fields(recoveredSource).tangrow_capture_processing, undefined);
    assert.equal(freshApp.vault.getMarkdownFiles().length, app.vault.getMarkdownFiles().length);
  });
}

test('a create error after writing cannot produce a duplicate converted note', async () => {
  const { app, plugin, source } = setup();
  const create = app.vault.create.bind(app.vault);
  app.vault.create = async (path, content) => { await create(path, content); throw new Error('Error after creating the result'); };
  await plugin.processCapture(source.path, { action: 'note', title: 'Created once' });
  assert.equal(notes(app).length, 1);
  assert.ok(fields(source).tangrow_processed_at);
});

test('occupied retry destinations preserve unrelated content and the pending source action', async () => {
  const { app, plugin, source } = setup();
  app.vault.failCreates = 1;
  await assert.rejects(plugin.processCapture(source.path, { action: 'note', title: 'Occupied destination' }));
  const job = fields(source).tangrow_capture_processing as { target: string };
  const unrelated = app.vault.seedFile(job.target, '# User content.');
  await assert.rejects(plugin.processCapture(source.path, { action: 'resume' }), /Occupied/);
  assert.equal(unrelated.content, '# User content.');
  assert.ok(fields(source).tangrow_capture_processing);
  assert.equal(fields(source).tangrow_processed_at, undefined);
  assert.equal(notes(app).length, 0);
});
