import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const matrix = readFileSync('docs/BOT-TRIAL-MATRIX.md', 'utf8');
const acceptance = readFileSync('docs/PERSONAL-AGENT.md', 'utf8').split('## 12. 验收草案')[1]!.split('\n## ')[0]!;
const table = matrix.split('## 当前逐项结论')[1]!.split('\n## ')[0]!;
const rows = table.split('\n').filter(line => /^\| \d+ \| /.test(line)).map(line => {
  const [id, scope, result, evidence, links] = line.slice(1, -1).split('|').map(cell => cell.trim());
  return { id, scope, result, evidence, links };
});
const second = new Set('15 16 22 23 28 29 33 34 45 60 61'.split(' '));
const outcomes = ['宿主通过', '部分覆盖', '发现问题', '未验证'];

test('the trial matrix separates all 65 first-release results from implementation scope and deferred work', () => {
  const ids = Array.from(acceptance.matchAll(/^\| (\d+) \| /gm), match => match[1]);
  assert.deepEqual(rows.map(row => row.id), ids);
  assert.deepEqual(ids, Array.from({ length: 77 }, (_, i) => String(i + 1).padStart(2, '0')));
  for (const { id, scope, result } of rows) {
    assert.ok(id);
    const deferred = second.has(id) ? '第二批未实现' : id === '27' ? '试用后待定' : undefined;
    if (deferred) {
      assert.equal(scope, deferred, id);
      assert.equal(result, '不计入', id);
    } else {
      assert.ok(scope === '有实现' || scope === '部分', id);
      assert.ok(result && outcomes.includes(result), `${id} needs an acceptance result independent of implementation`);
    }
  }
  assert.equal(rows.filter(row => row.result !== '不计入').length, 65);
});

test('the current tally comes from the rows, excluding historical and supplementary tables', () => {
  const summary = matrix.split('## ')[0]!;
  const count = (scope: string) => rows.filter(row => row.scope === scope).length;
  assert.ok(summary.includes(`首版中 ${count('有实现')} 项有对应实现，${count('部分')} 项实现部分目标`));
  assert.ok(summary.includes(`首版 ${rows.filter(row => row.result !== '不计入').length} 项`));
  for (const outcome of outcomes) {
    const actual = rows.filter(row => row.result === outcome).length;
    assert.match(summary, new RegExp(`${outcome} ${actual} 项`));
  }
});

test('each result identifies the same fixed product version and points to verifiable evidence', () => {
  const sha = matrix.match(/^\[base\]: https:\/\/github\.com\/tangwz\/tangrow\/commit\/([0-9a-f]{40})$/m)?.[1];
  assert.ok(sha);
  const ref = `[${sha.slice(0, 7)}][base]`;
  assert.ok(matrix.split('## ')[0]!.includes(ref));
  for (const [label] of matrix.matchAll(/\[[0-9a-f]{7}\]\[base\]/g)) assert.equal(label, ref);
  for (const { id, result, evidence, links } of rows) {
    assert.ok(id && evidence && links && links.includes(ref), id);
    if (result === '不计入') continue;
    const tests = Array.from(links.matchAll(/\]\(\.\.\/(tests\/[\w-]+\.test\.ts)\)/g));
    assert.ok(tests.length && tests.every(match => existsSync(match[1]!)), id);
    if (result === '宿主通过' || result === '发现问题' || ['02', '03', '10', '13', '14', '20', '31', '73'].includes(id)) {
      assert.ok(evidence.includes(`(#实测-${id})`) && matrix.includes(`\n### 实测 ${id}\n`), id);
    }
  }
});
