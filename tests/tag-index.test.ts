import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTagTree, findTag, flattenTags, suggestTags, tagMatches, tagQueryAt } from '../src/tag-index';

test('the tree counts each note once per level and merges spellings without case', () => {
  const tree = buildTagTree([
    ['#写作/选题/AI', '#写作/初稿', '#写作/选题/AI'],
    ['#写作'],
    ['#Reading', '#reading'],
    ['#reading/notes'],
    ['#以后', '#以后/有空'],
    ['#a//b', '#/']
  ], ['以后']);
  const summary = (nodes: ReturnType<typeof buildTagTree>): unknown => nodes.map((node) => [node.name, node.count, summary(node.children)]);
  assert.deepEqual(summary(tree), [
    ['reading', 2, [['reading/notes', 1, []]]],
    ['写作', 2, [['写作/初稿', 1, []], ['写作/选题', 1, [['写作/选题/AI', 1, []]]]]],
    ['a', 1, [['a/b', 1, []]]],
    // Only the later tag itself is hidden; its child tags do not put a task in Later and stay in the tree.
    ['以后', 1, [['以后/有空', 1, []]]]
  ]);
  assert.equal(findTag(tree, '#写作/选题')?.segment, '选题');
  assert.equal(flattenTags(tree).length, 10);
});

test('children follow the spelling their parent shows', () => {
  const tree = buildTagTree([['#work/plan'], ['#work/plan'], ['#Work'], ['#Work'], ['#Work']]);
  assert.equal(tree[0]?.name, 'Work');
  assert.equal(tree[0]?.children[0]?.name, 'Work/plan');
});

test('suggestions offer descendants after a slash and rank prefixes before contained text', () => {
  const tree = buildTagTree([['#写作/选题/AI'], ['#写作/选题'], ['#写作/初稿'], ['#写作/初稿'], ['#读书/写作法'], ['#读书']]);
  assert.deepEqual(suggestTags(tree, '写作/').map((node) => node.name), ['写作/初稿', '写作/选题', '写作/选题/AI']);
  assert.deepEqual(suggestTags(tree, '写作/选').map((node) => node.name), ['写作/选题', '写作/选题/AI']);
  assert.deepEqual(suggestTags(tree, '写作').map((node) => node.name).slice(0, 2), ['写作/初稿', '写作/选题']);
  assert.ok(suggestTags(tree, '写作').some((node) => node.name === '读书/写作法'));
  assert.ok(!suggestTags(tree, '写作').some((node) => node.name === '写作'));
  assert.deepEqual(suggestTags(tree, 'zzz'), []);
  assert.equal(suggestTags(tree, '', 2).length, 2);
});

test('the typed tag is found only right after # at a word start', () => {
  assert.deepEqual(tagQueryAt('记一下 #写作/', 8), { start: 4, end: 8, query: '写作/' });
  assert.deepEqual(tagQueryAt('#', 1), { start: 0, end: 1, query: '' });
  // A caret inside a tag still covers the whole tag, so a pick replaces it all.
  assert.deepEqual(tagQueryAt('Note #work done', 8), { start: 5, end: 10, query: 'wo' });
  assert.equal(tagQueryAt('a#b', 3), null);
  assert.equal(tagQueryAt('#写作 done', 9), null);
});

test('tag filters include descendants but not similarly named tags', () => {
  assert.ok(tagMatches(['#写作/初稿'], '写作'));
  assert.ok(tagMatches(['#Writing'], '#writing'));
  assert.ok(!tagMatches(['#写作法'], '写作'));
});
