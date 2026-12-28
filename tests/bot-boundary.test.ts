import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function violations(file: string, source: string): string[] {
  const inside = file.startsWith('bot/');
  const errors: string[] = [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)
      || ts.isExternalModuleReference(node.parent) || (ts.isLiteralTypeNode(node.parent) && ts.isImportTypeNode(node.parent.parent))
      || (ts.isCallExpression(node.parent) && ['require', 'import'].includes(node.parent.expression.getText())))) {
      const target = path.posix.normalize(node.text.startsWith('.') ? path.posix.join(path.posix.dirname(file), node.text) : node.text)
        .replace(/\.[cm]?[jt]s$/, '');
      if (!inside && /^(?:src\/)?bot\//.test(target) && !(file === 'main.ts' && target === 'bot/entry')) errors.push(target);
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
});

test('only main enters Bot and Bot cannot reach vault writes or engine internals', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).map(file => file.split(path.sep).join('/'));
  assert.ok(files.includes('bot/entry.ts'));
  for (const file of files.filter(file => /\.[cm]?tsx?$/.test(file))) {
    const source = readFileSync(path.join('src', file), 'utf8');
    if (file.startsWith('bot/') || source.includes('bot/')) assert.deepEqual(violations(file, source), [], file);
  }
});
