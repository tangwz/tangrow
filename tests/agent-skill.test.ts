import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'integrations', 'agent-skill', 'tangrow-vault', 'scripts', 'tangrow.mjs');
const NOW = '2026-12-08T01:41:07Z';

interface Result { ok: boolean; code?: string; error?: string; [key: string]: unknown }

function vault(settings: Record<string, unknown> | null = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'tangrow-skill-'));
  if (settings) {
    mkdirSync(join(root, '.obsidian', 'plugins', 'tangrow'), { recursive: true });
    writeFileSync(join(root, '.obsidian', 'plugins', 'tangrow', 'data.json'), JSON.stringify({
      settings: { inboxFolder: 'Inbox', projectFolder: 'Projects', areaFolder: 'Areas', resourcesFolder: 'Resources', archiveFolder: 'Archive', supportFolder: 'Tangrow', taskOverviewPath: 'Tasks.md', ...settings },
      license: { token: 'must-not-leak' },
      aiApiKey: 'sk-must-not-leak'
    }));
  }
  return root;
}

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

function run(root: string, args: string[], input?: string, env: Record<string, string> = {}): Result {
  const child = spawnSync(process.execPath, [SCRIPT, ...args], {
    input,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', TANGROW_VAULT: root, TANGROW_TZ: 'Asia/Shanghai', TANGROW_NOW: NOW, TANGROW_VIA: 'openclaw', ...env }
  });
  const result = JSON.parse(child.stdout) as Result;
  assert.equal(child.status, result.ok ? 0 : 1, child.stderr);
  return result;
}

function sampleVault(): string {
  const root = vault();
  write(root, 'Tasks.md', '# Tasks\n\n```tasks\nnot done\n```\n');
  write(root, 'Projects/Retry and idempotency/Retry and idempotency.md', '---\ntangrow_kind: project\ntangrow_status: open\ntangrow_project_type: 写作\n---\n# Retry\n');
  write(root, 'Projects/Retry and idempotency/draft.md', 'body');
  write(root, 'Projects/Home network.md', '---\ntangrow_kind: project\nstatus: done\n---\n');
  write(root, 'Projects/Private/README.md', '---\ntangrow_ai: false\n---\n');
  write(root, 'Areas/Health/Health.md', '---\ntangrow_kind: area\n---\n');
  write(root, 'Areas/Sleep log.md', '---\ntangrow_kind: note\ntangrow_area_member: "[[Health]]"\n---\n');
  write(root, 'Resources/Distributed systems/index.md', 'notes');
  write(root, 'Archive/Old project/Old project.md', '---\ntangrow_kind: project\n---\n');
  return root;
}

test('config reads only the folder settings and reports the user\'s date', () => {
  const root = sampleVault();
  try {
    const result = run(root, ['config']);
    assert.equal(result.ok, true);
    assert.deepEqual(result.settings, {
      language: 'zh-CN', supportFolder: 'Tangrow', inboxFolder: 'Inbox', projectFolder: 'Projects', areaFolder: 'Areas', resourcesFolder: 'Resources',
      archiveFolder: 'Archive', journalFolder: '10-Life(Meta)/13-Journal', cardFolder: '50-Zettel', taskOverviewPath: 'Tasks.md'
    });
    assert.equal(result.today, '2026-12-08');
    assert.equal(result.now, '2026-12-08T09:41:07+08:00');
    assert.equal(result.mode, 'suggest');
    assert.doesNotMatch(JSON.stringify(result), /must-not-leak/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('config falls back to the default folders and warns when Tangrow settings are missing or invalid', () => {
  const missing = vault(null);
  const invalid = vault({ inboxFolder: '../outside', taskOverviewPath: 'Tasks.txt' });
  try {
    const fallback = run(missing, ['config']);
    assert.equal((fallback.settings as Record<string, string>).inboxFolder, '00-Inbox');
    assert.match(String((fallback.warnings as string[])[0]), /not found/);
    const repaired = run(invalid, ['config']);
    assert.equal((repaired.settings as Record<string, string>).inboxFolder, '00-Inbox');
    assert.equal((repaired.settings as Record<string, string>).taskOverviewPath, '10-Life(Meta)/12-Tasks.md');
    assert.equal((repaired.warnings as string[]).length, 2);
  } finally {
    rmSync(missing, { recursive: true, force: true });
    rmSync(invalid, { recursive: true, force: true });
  }
});

test('context lists PARA entries with the plugin\'s entity rules and skips archived and opted-out notes', () => {
  const root = sampleVault();
  try {
    const result = run(root, ['context']);
    assert.deepEqual(result.projects, [
      { name: 'Home network', path: 'Projects/Home network.md', note: 'Projects/Home network.md', status: 'done' },
      { name: 'Retry and idempotency', path: 'Projects/Retry and idempotency', note: 'Projects/Retry and idempotency/Retry and idempotency.md', status: 'open', type: '写作' }
    ]);
    assert.deepEqual(result.projectTypes, ['写作']);
    assert.deepEqual(result.areas, [{ name: 'Health', path: 'Areas/Health', note: 'Areas/Health/Health.md' }]);
    assert.deepEqual(result.resources, [{ name: 'Distributed systems', path: 'Resources/Distributed systems' }]);
    assert.deepEqual(result.taskOverview, { path: 'Tasks.md', exists: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('capture writes a capture note like the plugin and is idempotent per message id', () => {
  const root = sampleVault();
  try {
    const text = '重试必须绑定操作身份\n\nhttps://example.com/a "quoted" #tag';
    const first = run(root, ['capture', '--id', 'tg-5531-88172', '--stdin'], text);
    assert.deepEqual(first, { ok: true, created: true, kind: 'capture', path: 'Inbox/速记 2026-12-08 094107.md' });
    assert.equal(readFileSync(join(root, 'Inbox/速记 2026-12-08 094107.md'), 'utf8'), [
      '---', 'tangrow_kind: capture', 'created: 2026-12-08T09:41:07+08:00', 'tangrow_via: openclaw', 'tangrow_external_id: tg-5531-88172', '---', '',
      '# 速记 2026-12-08 094107', '', text, ''
    ].join('\n'));
    const again = run(root, ['capture', '--id', 'tg-5531-88172', '--text', 'rephrased']);
    assert.deepEqual(again, { ok: true, created: false, kind: 'capture', path: first.path });
    const second = run(root, ['capture', '--id', 'tg-5531-88173', '--text', 'another']);
    assert.equal(second.path, 'Inbox/速记 2026-12-08 094107 (2).md');
    assert.deepEqual(readdirSync(join(root, 'Inbox')).sort(), ['速记 2026-12-08 094107 (2).md', '速记 2026-12-08 094107.md']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('capture uses the English title in an English vault and quotes ids that YAML would misread', () => {
  const root = vault({ language: 'en' });
  try {
    const result = run(root, ['capture', '--id', '12345', '--text', 'idea']);
    assert.equal(result.path, 'Inbox/Capture 2026-12-08 094107.md');
    assert.match(readFileSync(join(root, String(result.path)), 'utf8'), /^tangrow_external_id: "12345"$/m);
    assert.equal(run(root, ['capture', '--id', '12345', '--text', 'idea']).created, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('add-task appends one plugin-format line, links an existing project, and never duplicates', () => {
  const root = sampleVault();
  try {
    const before = readFileSync(join(root, 'Tasks.md'), 'utf8');
    const result = run(root, ['add-task', '--id', 'tg-1-2#1', '--text', '给张三回电话', '--due', '2026-12-09', '--project', 'retry and idempotency']);
    assert.equal(result.ok, true);
    assert.equal(result.created, true);
    const line = String(result.line);
    assert.match(line, /^- \[ \] 给张三回电话 📅 2026-12-09 \[\[Retry and idempotency\]\] <!-- tangrow-agent:[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12} -->$/);
    assert.equal(readFileSync(join(root, 'Tasks.md'), 'utf8'), `${before}${line}\n`);
    assert.equal(run(root, ['add-task', '--id', 'tg-1-2#1', '--text', '给张三回电话']).created, false);
    assert.equal(readFileSync(join(root, 'Tasks.md'), 'utf8'), `${before}${line}\n`);
    const area = run(root, ['add-task', '--id', 'tg-1-2#2', '--text', 'Book a checkup', '--area', 'Health']);
    assert.match(String(area.line), /^- \[ \] Book a checkup \[\[Health\]\] <!-- tangrow-agent:/);
    assert.deepEqual(readdirSync(root).filter((name) => name.includes('tangrow-tmp')), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('add-task refuses projects that do not exist, archived projects, and a missing task overview', () => {
  const root = sampleVault();
  try {
    const missing = run(root, ['add-task', '--id', 'a', '--text', 'x', '--project', 'Quantum computing']);
    assert.equal(missing.code, 'project_not_found');
    assert.deepEqual(missing.projects, ['Home network', 'Retry and idempotency']);
    assert.equal(run(root, ['add-task', '--id', 'a', '--text', 'x', '--project', 'Old project']).code, 'project_not_found');
    assert.equal(run(root, ['add-task', '--id', 'a', '--text', 'x', '--due', '2026-02-30']).code, 'invalid');
    assert.equal(run(root, ['add-task', '--id', 'a', '--text', 'x <!-- y -->']).code, 'invalid');
    rmSync(join(root, 'Tasks.md'));
    assert.equal(run(root, ['add-task', '--id', 'a', '--text', 'x']).code, 'no_task_overview');
    assert.equal(existsSync(join(root, 'Tasks.md')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('new-project creates the folder and note, links an area, and never takes over an existing folder', () => {
  const root = sampleVault();
  try {
    const result = run(root, ['new-project', '--id', 'tg-9', '--name', '家里的网络改造', '--type', 'DIY', '--area', 'Health', '--body', '年底前完成']);
    assert.deepEqual(result, { ok: true, created: true, kind: 'project', path: 'Projects/家里的网络改造/家里的网络改造.md', area: 'Areas/Health/Health.md' });
    assert.equal(readFileSync(join(root, String(result.path)), 'utf8'), [
      '---', 'tangrow_kind: project', 'tangrow_status: open', 'created: 2026-12-08T09:41:07+08:00', 'tangrow_project_type: DIY', 'tangrow_area: "[[Health]]"',
      'tangrow_via: openclaw', 'tangrow_external_id: tg-9', '---', '', '# 家里的网络改造', '', '年底前完成', ''
    ].join('\n'));
    assert.equal(run(root, ['new-project', '--id', 'tg-9', '--name', '家里的网络改造']).created, false);
    const clash = run(root, ['new-project', '--id', 'tg-10', '--name', 'Retry and idempotency']);
    assert.equal(clash.code, 'project_exists');
    assert.equal(readFileSync(join(root, 'Projects/Retry and idempotency/draft.md'), 'utf8'), 'body');
    assert.equal(run(root, ['new-project', '--id', 'tg-11', '--name', '../escape']).code, 'invalid');
    assert.equal(run(root, ['new-project', '--id', 'tg-9', '--name', 'Other']).created, false);
    assert.equal(run(root, ['capture', '--id', 'tg-9', '--text', 'x']).code, 'id_in_use');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('new-project finishes an interrupted attempt that left an empty folder', () => {
  const root = sampleVault();
  try {
    mkdirSync(join(root, 'Projects', 'Garden'));
    const result = run(root, ['new-project', '--id', 'tg-12', '--name', 'Garden']);
    assert.equal(result.created, true);
    assert.ok(existsSync(join(root, 'Projects/Garden/Garden.md')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('dry runs report the target without writing anything', () => {
  const root = sampleVault();
  try {
    const before = readFileSync(join(root, 'Tasks.md'), 'utf8');
    assert.equal(run(root, ['capture', '--id', 'd1', '--text', 'x', '--dry-run']).path, 'Inbox/速记 2026-12-08 094107.md');
    assert.equal(run(root, ['add-task', '--id', 'd2', '--text', 'x', '--dry-run']).dryRun, true);
    assert.equal(run(root, ['new-project', '--id', 'd3', '--name', 'P', '--dry-run']).path, 'Projects/P/P.md');
    assert.equal(existsSync(join(root, 'Inbox')), false);
    assert.equal(existsSync(join(root, 'Projects/P')), false);
    assert.equal(readFileSync(join(root, 'Tasks.md'), 'utf8'), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('writes refuse folders that lead outside the vault or into the archive and companion folders', () => {
  const root = sampleVault();
  const outside = mkdtempSync(join(tmpdir(), 'tangrow-outside-'));
  try {
    symlinkSync(outside, join(root, 'Inbox'));
    assert.equal(run(root, ['capture', '--id', 'x1', '--text', 'x']).code, 'outside');
    assert.deepEqual(readdirSync(outside), []);
    const archived = vault({ inboxFolder: 'Archive/Inbox' });
    try { assert.equal(run(archived, ['capture', '--id', 'x2', '--text', 'x']).code, 'config_conflict'); }
    finally { rmSync(archived, { recursive: true, force: true }); }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('writes refuse links inside the vault that alias the archive, companion or config folders', () => {
  const root = sampleVault();
  try {
    mkdirSync(join(root, 'Tangrow'), { recursive: true });
    symlinkSync(join(root, 'Tangrow'), join(root, 'Inbox'));
    assert.equal(run(root, ['capture', '--id', 'x1', '--text', 'x']).code, 'config_conflict');
    assert.deepEqual(readdirSync(join(root, 'Tangrow')), []);
    symlinkSync(join(root, '.obsidian'), join(root, 'Hidden'));
    write(root, '.obsidian/Tasks.md', '# Tasks\n');
    const data = join(root, '.obsidian', 'plugins', 'tangrow', 'data.json');
    const json = JSON.parse(readFileSync(data, 'utf8'));
    json.settings.taskOverviewPath = 'Hidden/Tasks.md';
    writeFileSync(data, JSON.stringify(json));
    assert.equal(run(root, ['add-task', '--id', 'x2', '--text', 'x']).code, 'config_conflict');
    assert.equal(readFileSync(join(root, '.obsidian', 'Tasks.md'), 'utf8'), '# Tasks\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('concurrent add-task runs keep every line, and a stale lock from a crashed run is taken over', async () => {
  const root = sampleVault();
  try {
    const runAsync = (id: string) => new Promise<Result>((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT, 'add-task', '--id', id, '--text', `Task ${id}`], {
        env: { PATH: process.env.PATH ?? '', TANGROW_VAULT: root, TANGROW_TZ: 'Asia/Shanghai', TANGROW_NOW: NOW }
      });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', reject);
      child.on('close', () => { try { resolve(JSON.parse(out) as Result); } catch (error) { reject(error); } });
    });
    const ids = Array.from({ length: 8 }, (_, index) => `m-${index}#1`);
    const results = await Promise.all(ids.map(runAsync));
    assert.ok(results.every((result) => result.ok && result.created === true), JSON.stringify(results));
    const content = readFileSync(join(root, 'Tasks.md'), 'utf8');
    for (const id of ids) assert.ok(content.includes(`- [ ] Task ${id}`), `missing ${id}`);
    assert.ok(!readdirSync(root).some((name) => name.includes('tangrow-lock') || name.includes('tangrow-tmp')));

    // Locks live outside the vault, so a sync client or git never carries one left by a crashed run.
    const locks = mkdtempSync(join(tmpdir(), 'tangrow-locks-'));
    const lock = join(locks, `${createHash('sha256').update(`note\0${realpathSync(root)}/Tasks.md`).digest('hex').slice(0, 32)}.lock`);
    writeFileSync(lock, '1');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const fresh = new Date();
    writeFileSync(join(locks, 'unrelated.lock'), '1');
    utimesSync(join(locks, 'unrelated.lock'), fresh, fresh);
    assert.equal(run(root, ['add-task', '--id', 'after-crash', '--text', 'After crash'], undefined, { TANGROW_LOCK_DIR: locks }).created, true);
    assert.ok(!existsSync(lock));
    rmSync(locks, { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('usage errors explain the missing id and the vault', () => {
  const root = sampleVault();
  try {
    assert.equal(run(root, ['capture', '--text', 'x']).code, 'usage');
    assert.equal(run(root, ['capture', '--id', 'bad id', '--text', 'x']).code, 'usage');
    assert.equal(run(root, ['delete', '--id', 'x']).code, 'usage');
    assert.equal(run(root, ['config'], undefined, { TANGROW_VAULT: join(root, 'missing') }).code, 'no_vault');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('concurrent runs with the same message id write one capture and one project', async () => {
  const root = sampleVault();
  try {
    const runAsync = (args: string[]) => new Promise<Result>((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], {
        env: { PATH: process.env.PATH ?? '', TANGROW_VAULT: root, TANGROW_TZ: 'Asia/Shanghai', TANGROW_NOW: NOW }
      });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', reject);
      child.on('close', () => { try { resolve(JSON.parse(out) as Result); } catch (error) { reject(error); } });
    });
    // An agent that times out and retries while the first run is still writing sends the same id again.
    const captures = await Promise.all(Array.from({ length: 6 }, () => runAsync(['capture', '--id', 'tg-1-retry', '--text', '同一条消息'])));
    assert.ok(captures.every((result) => result.ok), JSON.stringify(captures));
    assert.equal(captures.filter((result) => result.created === true).length, 1, JSON.stringify(captures));
    assert.equal(new Set(captures.map((result) => result.path)).size, 1);
    assert.equal(readdirSync(join(root, 'Inbox')).filter((name) => name.endsWith('.md')).length, 1);

    const projects = await Promise.all(Array.from({ length: 4 }, () => runAsync(['new-project', '--id', 'tg-2-retry', '--name', 'Garden'])));
    assert.ok(projects.every((result) => result.ok), JSON.stringify(projects));
    assert.equal(projects.filter((result) => result.created === true).length, 1, JSON.stringify(projects));
    assert.ok(projects.every((result) => result.path === 'Projects/Garden/Garden.md'));
    assert.ok(!readdirSync(root).some((name) => name.includes('tangrow-lock')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('add-task appends in place, keeping a save that lands in between and the note itself', () => {
  const root = sampleVault();
  try {
    const file = join(root, 'Tasks.md');
    const inode = statSync(file).ino;
    assert.equal(run(root, ['add-task', '--id', 'p-1', '--text', 'First']).created, true);
    // Obsidian saves the note between two runs without a trailing newline.
    appendFileSync(file, '- [ ] Typed in Obsidian');
    assert.equal(run(root, ['add-task', '--id', 'p-2', '--text', 'Second']).created, true);
    const content = readFileSync(file, 'utf8');
    assert.match(content, /- \[ \] Typed in Obsidian\n- \[ \] Second /);
    assert.equal(statSync(file).ino, inode, 'the note is appended to, not replaced');
    assert.ok(!readdirSync(root).some((name) => name.includes('tangrow-tmp') || name.includes('tangrow-lock')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('add-task keeps one due date and never links a done project', () => {
  const root = sampleVault();
  try {
    const same = run(root, ['add-task', '--id', 'd-1', '--text', 'Pay rent 📅 2026-12-20', '--due', '2026-12-20']);
    assert.equal((String(same.line).match(/📅/gu) ?? []).length, 1);
    assert.equal(run(root, ['add-task', '--id', 'd-2', '--text', 'Pay rent 📅 2026-12-20', '--due', '2026-12-21']).code, 'invalid');
    // A date shown as inline code is an example, not the task's deadline, as in Tangrow's task display.
    const example = run(root, ['add-task', '--id', 'd-4', '--text', 'Document `📅 2026-12-20` syntax', '--due', '2026-12-20']);
    assert.match(String(example.line), /syntax 📅 2026-12-20 /u);
    assert.equal(run(root, ['add-task', '--id', 'd-5', '--text', 'Explain `📅 2026-12-20` dates', '--due', '2026-12-22']).code, undefined);
    const closed = run(root, ['add-task', '--id', 'd-3', '--text', 'Replace the router', '--project', 'Home network']);
    assert.equal(closed.code, 'project_closed');
    assert.equal(closed.status, 'done');
    assert.ok(!readFileSync(join(root, 'Tasks.md'), 'utf8').includes('Replace the router'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a capture expanded past the scan size is still found by its id', () => {
  const root = sampleVault();
  try {
    const first = run(root, ['capture', '--id', 'big-1', '--text', 'Seed']);
    appendFileSync(join(root, String(first.path)), `\n${'长文'.repeat(200_000)}\n`);
    const again = run(root, ['capture', '--id', 'big-1', '--text', 'Seed']);
    assert.deepEqual([again.created, again.path], [false, first.path]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('every status Tangrow reads as closed keeps a project from taking new tasks', () => {
  const root = sampleVault();
  try {
    for (const status of ['completed', 'Complete', ' archive ', 'archived']) {
      write(root, 'Projects/Finished.md', `---\ntangrow_kind: project\nstatus: "${status}"\n---\n`);
      assert.equal(run(root, ['add-task', '--id', `c-${status.trim()}`, '--text', 'x', '--project', 'Finished']).code, 'project_closed', status);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a linked archive folder protects where it points', () => {
  const root = sampleVault();
  try {
    // Archive is a link to Store; Inbox inside Store is the archive's content and must stay untouched.
    rmSync(join(root, 'Archive'), { recursive: true, force: true });
    mkdirSync(join(root, 'Store', 'Inbox'), { recursive: true });
    symlinkSync(join(root, 'Store'), join(root, 'Archive'));
    writeFileSync(join(root, '.obsidian', 'plugins', 'tangrow', 'data.json'), JSON.stringify({
      settings: { inboxFolder: 'Store/Inbox', projectFolder: 'Projects', areaFolder: 'Areas', resourcesFolder: 'Resources', archiveFolder: 'Archive', supportFolder: 'Tangrow', taskOverviewPath: 'Tasks.md' }
    }));
    assert.equal(run(root, ['capture', '--id', 'l-1', '--text', 'x']).code, 'config_conflict');
    assert.deepEqual(readdirSync(join(root, 'Store', 'Inbox')), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a linked archive folder keeps the folder it points to out of context and project lookup', () => {
  const root = sampleVault();
  try {
    rmSync(join(root, 'Archive'), { recursive: true, force: true });
    mkdirSync(join(root, 'Projects', 'Retired'), { recursive: true });
    write(root, 'Projects/Retired/Retired.md', '---\ntangrow_kind: project\n---\nOld work.\n');
    symlinkSync(join(root, 'Projects', 'Retired'), join(root, 'Archive'));
    const context = run(root, ['context']);
    assert.ok(!JSON.stringify(context).includes('Retired'), JSON.stringify(context));
    assert.equal(run(root, ['add-task', '--id', 'r-1', '--text', 'x', '--project', 'Retired']).code, 'project_not_found');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a project folder without its own note takes no status from an ordinary child note', () => {
  const root = sampleVault();
  try {
    write(root, 'Projects/Garden/Meeting.md', '---\nstatus: done\n---\nNotes.\n');
    const projects = run(root, ['context']).projects as Array<{ name: string; status?: string }>;
    const garden = projects.find((project) => project.name === 'Garden');
    assert.ok(garden, JSON.stringify(projects));
    assert.equal(garden.status, undefined);
    assert.equal(run(root, ['add-task', '--id', 'g-1', '--text', 'Water the beds', '--project', 'Garden']).ok, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a project root that is a link inside the vault still finds its projects and their notes', () => {
  const root = sampleVault();
  try {
    rmSync(join(root, 'Projects'), { recursive: true, force: true });
    mkdirSync(join(root, 'StoredProjects', 'Garden'), { recursive: true });
    write(root, 'StoredProjects/Garden/Garden.md', '---\ntangrow_kind: project\n---\nBeds.\n');
    symlinkSync(join(root, 'StoredProjects'), join(root, 'Projects'));
    const projects = run(root, ['context']).projects as Array<{ name: string; note: string | null }>;
    assert.deepEqual(projects.find((project) => project.name === 'Garden')?.note, 'Projects/Garden/Garden.md');
    assert.equal(run(root, ['add-task', '--id', 'sp-1', '--text', 'Water the beds', '--project', 'Garden']).ok, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('project type and area come from whichever of the project\'s own notes sets them', () => {
  const root = sampleVault();
  try {
    write(root, 'Projects/Book/Book.md', '---\ntangrow_kind: project\n---\nChapters.\n');
    write(root, 'Projects/Book/README.md', '---\ntangrow_project_type: Writing\ntangrow_area: "[[Areas/Work]]"\n---\n');
    write(root, 'Projects/Essay/Essay.md', '---\ntangrow_kind: project\ntangrow_project_type:\n---\n');
    write(root, 'Projects/Essay/README.md', '---\ntangrow_project_type: Writing\n---\n');
    const projects = run(root, ['context']).projects as Array<{ name: string; type?: string; area?: string }>;
    const book = projects.find((project) => project.name === 'Book');
    assert.deepEqual([book?.type, book?.area], ['Writing', '[[Areas/Work]]']);
    // A cleared value on the main note owns the property even though the README still has one.
    assert.equal(projects.find((project) => project.name === 'Essay')?.type, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('plain YAML null and booleans are read as YAML: a null status falls back, False opts out', () => {
  const root = sampleVault();
  try {
    write(root, 'Projects/Shipped.md', '---\ntangrow_kind: project\ntangrow_status: null\nstatus: done\n---\n');
    write(root, 'Projects/Quiet.md', '---\ntangrow_kind: project\ntangrow_ai: False\n---\n');
    write(root, 'Projects/Named.md', '---\ntangrow_kind: project\ntangrow_status: "null"\n---\n');
    assert.equal(run(root, ['add-task', '--id', 'y-1', '--text', 'x', '--project', 'Shipped']).code, 'project_closed');
    const names = (run(root, ['context']).projects as Array<{ name: string }>).map((project) => project.name);
    assert.ok(!names.includes('Quiet'), names.join(', '));
    assert.ok(names.includes('Named'), 'a quoted "null" is a string');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a project root that links into a hidden folder lists nothing from it', () => {
  const root = sampleVault();
  try {
    rmSync(join(root, 'Projects'), { recursive: true, force: true });
    writeFileSync(join(root, '.obsidian', 'Private.md'), '---\ntangrow_kind: project\n---\nSecret.\n');
    symlinkSync(join(root, '.obsidian'), join(root, 'Projects'));
    const context = run(root, ['context']);
    assert.ok(!JSON.stringify(context).includes('Private'), JSON.stringify(context));
    assert.equal(run(root, ['add-task', '--id', 'h-1', '--text', 'x', '--project', 'Private']).code, 'project_not_found');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an area link stays unambiguous when the new project has the area\'s name', () => {
  const root = sampleVault();
  try {
    const result = run(root, ['new-project', '--id', 'same-name', '--name', 'Health', '--area', 'Health']);
    assert.equal(result.created, true);
    assert.match(readFileSync(join(root, String(result.path)), 'utf8'), /tangrow_area: "\[\[Areas\/Health\/Health\]\]"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a task overview in a missing folder answers no_task_overview', () => {
  const root = sampleVault();
  try {
    writeFileSync(join(root, '.obsidian', 'plugins', 'tangrow', 'data.json'), JSON.stringify({ settings: { taskOverviewPath: 'Life/Tasks.md' } }));
    assert.equal(run(root, ['add-task', '--id', 'm-1', '--text', 'x']).code, 'no_task_overview');
    assert.equal(existsSync(join(root, 'Life')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a project folder is closed when its own notes agree on a closed status, as in Tangrow\'s reports', () => {
  const root = sampleVault();
  try {
    write(root, 'Projects/Finished/Finished.md', '---\ntangrow_kind: project\n---\n# Finished\n');
    write(root, 'Projects/Finished/README.md', '---\nstatus: done\n---\n');
    assert.equal(run(root, ['add-task', '--id', 'agg-1', '--text', 'x', '--project', 'Finished']).code, 'project_closed');
    const projects = run(root, ['context']).projects as Array<{ name: string; status?: string }>;
    assert.equal(projects.find((project) => project.name === 'Finished')?.status, 'done');
    // Disagreeing notes leave the status unknown, so the project still takes tasks.
    write(root, 'Projects/Finished/Finished.md', '---\ntangrow_kind: project\ntangrow_status: open\n---\n# Finished\n');
    assert.equal(run(root, ['add-task', '--id', 'agg-2', '--text', 'x', '--project', 'Finished']).created, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('quoted property values may be followed by a YAML comment', () => {
  const root = sampleVault();
  try {
    write(root, 'Projects/Quoted.md', '---\ntangrow_kind: project\nstatus: "done" # finished project\n---\n');
    write(root, 'Projects/Single.md', "---\ntangrow_kind: project\nstatus: 'archived' # moved\n---\n");
    write(root, 'Projects/Hidden.md', '---\ntangrow_kind: project\ntangrow_ai: "false" # no agent access\n---\n');
    assert.equal(run(root, ['add-task', '--id', 'q-1', '--text', 'x', '--project', 'Quoted']).code, 'project_closed');
    assert.equal(run(root, ['add-task', '--id', 'q-2', '--text', 'x', '--project', 'Single']).code, 'project_closed');
    const names = (run(root, ['context']).projects as Array<{ name: string }>).map((project) => project.name);
    assert.ok(!names.includes('Hidden'), JSON.stringify(names));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
