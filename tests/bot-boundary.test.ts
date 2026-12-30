import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function violations(file: string, source: string): string[] {
  const inside = file.startsWith('bot/');
  const adapter = file.startsWith('bot-host/');
  const errors: string[] = [];
  if (adapter && source.split('\n').length - Number(source.endsWith('\n')) > MAX_LINES) errors.push('R12 adapter length');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)
      || ts.isExternalModuleReference(node.parent) || (ts.isLiteralTypeNode(node.parent) && ts.isImportTypeNode(node.parent.parent))
      || (ts.isCallExpression(node.parent) && ['require', 'import'].includes(node.parent.expression.getText())))) {
      const target = path.posix.normalize(node.text.startsWith('.') ? path.posix.join('src', path.posix.dirname(file), node.text) : node.text)
        .replace(/^src\//, '').replace(/\.[cm]?[jt]sx?$/, '');
      if (!inside && /^(?:src\/)?bot\//.test(target) && !(file === 'main.ts' && target === 'bot/entry')) errors.push(target);
      // R12. The public build drops ownerBot blocks, including the adapter's only entry point.
      if (!adapter && /^bot-host(?:\/|$)/.test(target)
        && !(file === 'main.ts' && ts.findAncestor(node, parent => ts.isLabeledStatement(parent) && parent.label.text === 'ownerBot'))) {
        errors.push('R12 ' + target);
      }
      if (adapter && target === 'main') errors.push('R12 ' + target);
      if (inside && /(?:^|\/)(?:runtime|apply|runs|record|markdown-edit|obsidian-host|main)$/.test(target)) errors.push(target);
    }
    if (inside && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
      const name = ts.isPropertyAccessExpression(node) ? node.name.text
        : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : '';
      const base = node.expression.getText();
      if (name === 'processFrontMatter' || (name === 'renameFile' && base.endsWith('fileManager'))
        || (base.endsWith('vault') && ['create', 'modify', 'process', 'append', 'trash', 'adapter'].includes(name))) {
        errors.push(node.getText());
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return errors;
}

test('the boundary catches re-exports, lazy loading, optional and indexed access', () => {
  assert.equal(violations('bot/view/item.ts', `
    export * from '../../engine/apply'; import('../../engine/runtime');
    app.vault?.modify(file); vault['append'](file); app.fileManager.processFrontMatter(file);
  `).length, 5);
  assert.deepEqual(violations('sidebar.ts', "import { createBot } from './bot/entry'"), ['bot/entry']);
  assert.deepEqual(violations('bot/a.ts', "export * from '../bot-host/notes';"), ['R12 bot-host/notes']);
  assert.deepEqual(violations('engine/a.ts', "import type { X } from '../bot-host/notes.js';"), ['R12 bot-host/notes']);
  assert.deepEqual(violations('engine/a.ts', "import '../../src/bot-host/notes';"), ['R12 bot-host/notes']);
  assert.deepEqual(violations('main.ts', "import('./bot-host'); require('./bot-host/notes');"), ['R12 bot-host', 'R12 bot-host/notes']);
  assert.deepEqual(violations('main.ts', "ownerBot: { const n: typeof import('./bot-host/notes') = require('./bot-host/notes'); }"), []);
  assert.deepEqual(violations('bot-host/a.ts', "import '../main'; import './notes';"), ['R12 main']);
  assert.deepEqual(violations('bot-host/a.ts', 'x;\n'.repeat(MAX_LINES + 1)), ['R12 adapter length']);
});

test('only main enters Bot and Bot cannot reach vault writes or engine internals', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).map(file => file.split(path.sep).join('/'));
  assert.ok(files.includes('bot/entry.ts'));
  for (const file of files.filter(file => /\.[cm]?tsx?$/.test(file))) {
    const source = readFileSync(path.join('src', file), 'utf8');
    assert.deepEqual(violations(file, source), [], file);
  }
});

// Architecture ratchet. Each limit below records what main had on 2026-12-28.
// New code may not exceed it. When a cleanup lowers a number, lower it here too
// (the test prints which ones). Raise a limit only with a reason in the review.
const MAX_LINES = 400;

interface Shape {
  /** src-relative targets of imports that survive compilation, and of type-only ones. */
  runtime: string[];
  types: string[];
  database: boolean;
  transactions: boolean;
  hostUi: number;
  accessChecks: number;
  keys: string[];
  browser: string[];
  lines: number;
}

const BROWSER = new Set(['window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'indexedDB',
  'setTimeout', 'setInterval', 'requestAnimationFrame', 'requestIdleCallback']);

function shape(file: string, source: string): Shape {
  const out: Shape = { runtime: [], types: [], database: false, transactions: false, hostUi: 0, accessChecks: 0, keys: [], browser: [],
    lines: source.split('\n').length - 1 };
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const target = (name: string) => name.startsWith('.') ? path.posix.join(path.posix.dirname(file), name) : name;
  const erased = (node: ts.ImportDeclaration | ts.ExportDeclaration) => {
    if (ts.isExportDeclaration(node)) return node.isTypeOnly;
    const clause = node.importClause;
    const named = clause?.namedBindings;
    return !!clause && (clause.isTypeOnly || (!clause.name && !!named && ts.isNamedImports(named)
      && named.elements.length > 0 && named.elements.every(item => item.isTypeOnly)));
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      (erased(node) ? out.types : out.runtime).push(target(node.moduleSpecifier.text));
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      out.types.push(target(node.argument.literal.text));
    } else if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword && first && ts.isStringLiteral(first)) out.runtime.push(target(first.text));
      if (callee.getText() === 'JSON.stringify' && first && ts.isCallExpression(first) && first.expression.getText() === 'load') out.accessChecks++;
      if (ts.isPropertyAccessExpression(callee) && /^(?:load|save)Local$/.test(callee.name.text) && first) out.keys.push(first.getText());
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'ui' && /(?:^|\.)host$/.test(node.expression.getText())) out.hostUi++;
    if (ts.isIdentifier(node)) {
      if (node.text === 'withStore' || node.text === 'databases' || node.text.startsWith('IDB')) out.database = true;
      if (['withStore', 'storeOf', 'IDBObjectStore', 'IDBRequest', 'IDBTransaction'].includes(node.text)) out.transactions = true;
      const parent = node.parent;
      const property = ts.isPropertyAccessExpression(parent) && parent.name === node && parent.expression.getText() !== 'globalThis';
      const named = (ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isMethodSignature(parent)
        || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node;
      if (BROWSER.has(node.text) && !property && !named) out.browser.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return out;
}

/** Groups of files that import each other at run time, directly or through others. */
function cycles(files: Map<string, Shape>): string[] {
  const resolve = (name: string) => [name + '.ts', name + '/index.ts'].find(file => files.has(file));
  const next = new Map([...files].map(([file, { runtime }]) => [file, runtime.flatMap(name => resolve(name) ?? [])]));
  const reach = (from: string) => {
    const seen = new Set<string>();
    const queue = [...next.get(from)!];
    for (let file = queue.pop(); file; file = queue.pop()) {
      if (!seen.has(file)) { seen.add(file); queue.push(...next.get(file)!); }
    }
    return seen;
  };
  const reached = new Map([...files.keys()].map(file => [file, reach(file)]));
  const groups = [...files.keys()].filter(file => reached.get(file)!.has(file))
    .map(file => [...files.keys()].filter(other => reached.get(file)!.has(other) && reached.get(other)!.has(file)).sort().join(' '));
  return [...new Set(groups)].sort();
}

/** Lines of main.ts that exist only for Bot. */
function wiring(source: string): number {
  const tree = ts.createSourceFile('main.ts', source, ts.ScriptTarget.Latest, true);
  const lines = new Set<number>();
  const visit = (node: ts.Node): void => {
    if ((ts.isLabeledStatement(node) && node.label.text === 'ownerBot')
      || (ts.isConditionalExpression(node) && node.condition.getText() === 'OWNER_BUILD')) {
      const last = tree.getLineAndCharacterOfPosition(node.end).line;
      for (let line = tree.getLineAndCharacterOfPosition(node.getStart()).line; line <= last; line++) lines.add(line);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return lines.size;
}

// R1. These four already import each other. Do not add files or new groups.
const KNOWN_CYCLE = ['bot/brief.ts', 'bot/first.ts', 'bot/follow-up.ts', 'bot/relay.ts'];
// R3. navigator.locks and one yield while searching. Everything else goes through BotHost.
const BROWSER_USES: Record<string, number> = { 'bot/facts.ts': 2, 'bot/split.ts': 2, 'bot/tools.ts': 1 };
// R4. BotHost should describe what the core needs without knowing the core's own modules.
const HOST_TYPES = ['bot/delegate', 'bot/memory', 'bot/pile', 'bot/pile-queue'];
// R5. The storage layer. A new group of records gets its own file here.
const STORAGE = ['briefs', 'budget', 'database', 'drafts', 'facts', 'first', 'focus', 'follow-up', 'journal', 'piles', 'splits', 'threads'].map(name => 'bot/storage/' + name + '.ts');
// Move these behind the storage layer. Do not add another direct user.
const DATABASE_USERS = ['host', 'store'].map(name => 'bot/' + name + '.ts');
// These only use the database object to keep one queue per database. They may not open a transaction.
const QUEUE_OWNERS = ['bot/facts.ts', 'bot/split.ts'];
// R6. The core reaching for host.ui.
const HOST_UI: Record<string, number> = { 'bot/briefs.ts': 5, 'bot/delegate.ts': 1, 'bot/drafts.ts': 1, 'bot/entry.ts': 2,
  'bot/follow-up.ts': 2, 'bot/project-rename.ts': 1, 'bot/questions.ts': 2, 'bot/relay.ts': 3, 'bot/split.ts': 8,
  'bot/store.ts': 1, 'bot/task-approval.ts': 1 };
// R7. Hand-written comparisons with the stored authorization.
const ACCESS_CHECKS = 0;
// R8. Engine modules the core may run. All are read-only helpers. Explain an addition in the review.
const ENGINE_MODULES = ['assignment', 'chat', 'context', 'context-rules', 'decision', 'injection', 'journal', 'knowledge-query',
  'memory-fact', 'memory-patch', 'providers/types', 'providers/usage', 'revision', 'risk', 'validate'].map(name => 'engine/' + name);
// R9. What removing Bot does with each device-local key.
// The engine's IndexedDB tangrow:history:v1:<vault> is outside loadLocal/saveLocal.
// Removal replaces local/current with an empty generation. Its database name,
// sole key and removal contract are checked in bot-local-history.test.ts.
const LOCAL_KEYS: Record<string, string> = {
  'bot/store.ts KEY': 'cleared last by clear()',
  'bot/store.ts SCHEDULE_KEY': 'cleared by clear()',
  'bot/scheduler.ts SCHEDULE_KEY': 'cleared by clear()',
  "bot/store.ts 'tangrow-pause-override'": 'cleared by clear()',
  "bot/piles.ts 'tangrow-pause-override'": 'cleared by clear()',
  'bot/delegate.ts tagKey': 'left behind today, to be settled in the cleanup step',
  'bot/project-history.ts key(name)': 'left behind today, to be settled in the cleanup step'
};
// R10. Files already over MAX_LINES may shrink but not grow.
const LONG_FILES: Record<string, number> = { 'bot/delegate.ts': 629, 'bot/facts.ts': 477, 'bot/setup.ts': 451,
  'bot/view/memory.ts': 542, 'bot/view/panel.ts': 529,
  'bot/view/question.ts': 740 };
// R11. Bot wiring in main.ts, to be moved into an adapter.
const MAIN_WIRING = 299;

function audit(files: Map<string, Shape>, wired: number) {
  const worse: string[] = [];
  const better: string[] = [];
  const capped = (rule: string, file: string, count: number, limit: number) => {
    if (count > limit) worse.push(`${rule} ${file}: ${count}, limit ${limit}`);
    else if (count < limit) better.push(`${rule} ${file}: ${count}, limit ${limit}`);
  };
  const listed = (rule: string, file: string, names: string[], allowed: readonly string[]) => {
    for (const name of new Set(names)) if (!allowed.includes(name)) worse.push(`${rule} ${file}: ${name}`);
  };
  for (const group of cycles(files)) {
    if (group.split(' ').some(file => !KNOWN_CYCLE.includes(file))) worse.push('R1 import cycle: ' + group);
  }
  for (const [file, item] of files) {
    capped('R7', file, item.accessChecks, ACCESS_CHECKS);
    listed('R9', file, item.keys.map(key => file + ' ' + key), Object.keys(LOCAL_KEYS));
    if ((item.transactions || (item.database && !QUEUE_OWNERS.includes(file))) && ![...STORAGE, ...DATABASE_USERS].includes(file)) {
      worse.push('R5 database use: ' + file);
    }
    if (item.lines > MAX_LINES || LONG_FILES[file]) capped('R10', file, item.lines, LONG_FILES[file] ?? MAX_LINES);
    if (file.startsWith('bot/view/')) continue;
    const imports = [...item.runtime, ...item.types];
    if (file !== 'bot/entry.ts') listed('R2', file, imports.filter(name => /^bot\/view(?:\/|$)/.test(name)), []);
    listed('R3', file, file === 'bot/host.ts' ? item.runtime.filter(name => name === 'obsidian') : imports.filter(name => name === 'obsidian'), []);
    capped('R3', file, item.browser.length, BROWSER_USES[file] ?? 0);
    if (file === 'bot/host.ts') listed('R4', file, imports.filter(name => name.startsWith('bot/')), HOST_TYPES);
    capped('R6', file, item.hostUi, HOST_UI[file] ?? 0);
    listed('R8', file, item.runtime.filter(name => name.startsWith('engine/')), ENGINE_MODULES);
  }
  capped('R11', 'main.ts', wired, MAIN_WIRING);
  return { worse, better };
}

test('the architecture ratchet reports each rule once and ignores lookalikes', () => {
  const check = (sources: Record<string, string>, main = '') =>
    audit(new Map(Object.entries(sources).map(([file, source]) => [file, shape(file, source)])), wiring(main)).worse.map(line => line.split(' ')[0]);
  assert.deepEqual(check({ 'bot/a.ts': "import { b } from './b';", 'bot/b.ts': "export { a } from './a';" }), ['R1']);
  assert.deepEqual(check({ 'bot/a.ts': "import { b } from './view/b';" }), ['R2']);
  assert.deepEqual(check({ 'bot/a.ts': "import type { App } from 'obsidian';" }), ['R3']);
  assert.deepEqual(check({ 'bot/a.ts': 'globalThis.navigator.locks; setTimeout(run);' }), ['R3']);
  assert.deepEqual(check({ 'bot/host.ts': "import { App } from 'obsidian';" }), ['R3']);
  assert.deepEqual(check({ 'bot/host.ts': "type A = import('./facts').A;" }), ['R4']);
  assert.deepEqual(check({ 'bot/a.ts': 'const store: IDBObjectStore = open();' }), ['R5']);
  assert.deepEqual(check({ 'bot/storage/other.ts': "import { withStore } from './database';" }), ['R5']);
  assert.deepEqual(check({ 'bot/split.ts': 'const queues = new WeakMap<IDBFactory, 1>(); host.databases();' }), []);
  assert.deepEqual(check({ 'bot/split.ts': 'let read: IDBRequest;' }), ['R5']);
  assert.deepEqual(check({ 'bot/a.ts': "import { storeOf } from './storage/database';" }), ['R5']);
  assert.deepEqual(check({ 'bot/a.ts': 'this.host.ui?.language(); host.ui.open();' }), ['R6']);
  assert.deepEqual(check({ 'bot/view/a.ts': 'JSON.stringify(load(host)) === saved;' }), ['R7']);
  assert.deepEqual(check({ 'bot/a.ts': "import { x } from '../engine/other';" }), ['R8']);
  assert.deepEqual(check({ 'bot/a.ts': "host.saveLocal('new-key', 1);" }), ['R9']);
  assert.deepEqual(check({ 'bot/a.ts': 'x;\n'.repeat(MAX_LINES + 1) }), ['R10']);
  assert.deepEqual(check({}, 'function f() {\n  ownerBot: {\n' + 'x();\n'.repeat(MAIN_WIRING) + '}\n}'), ['R11']);
  assert.deepEqual(check({
    'bot/a.ts': "import type { B } from './b'; import { type C } from '../engine/other'; item.document; ({ window: 1 }); // host.ui",
    'bot/b.ts': "import { a } from './a'; import type { A } from './a';", 'bot/view/c.ts': 'host.ui; setTimeout(run);'
  }), []);
});

test('Bot code does not exceed its architecture limits', t => {
  const files = readdirSync('src/bot', { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts'))
    .map(file => 'bot/' + file.split(path.sep).join('/')).sort();
  const { worse, better } = audit(new Map(files.map(file => [file, shape(file, readFileSync(path.join('src', file), 'utf8'))])),
    wiring(readFileSync('src/main.ts', 'utf8')));
  for (const line of better) t.diagnostic('This limit can be lowered: ' + line);
  assert.deepEqual(worse, [], 'New code exceeds a Bot architecture limit. See the rules in tests/bot-boundary.test.ts.');
});
