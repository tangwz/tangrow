import assert from 'node:assert/strict';
import test from 'node:test';
import { applyChangeSet, canUndo, prepareChangeSet } from '../src/engine/apply';
import {
  factInSection, memoryContent, projectHeadingEdit, projectMove, projectReferences, readMemoryEdit, sections, unlinkedProject, type MemoryEdit
} from '../src/engine/memory-patch';
import { revisionOf } from '../src/engine/revision';
import type { EngineHost, MemoryChange } from '../src/engine/types';
import { readChange } from '../src/engine/validate';

const reference = 'a1'.repeat(32) + ':2026-12-28T13:44:02.123';
const updated = reference.replace('.123', '.456');
const other = 'b'.repeat(64) + reference.slice(64);
const mark = (value: string) => ' <!-- tangrow_bot_project:v1:' + value + ' -->';
const localized = '\u9879\u76ee';
const atlas = '## Project · Atlas';
const before = '## Your rules\r\n- Keep  \r\n## About you\r\n';
const fact: MemoryEdit = {
  section: 'Project · Atlas', line: 4, original: null, replacement: '- Review the outline (You said · 2026-12-28)',
  prefix: false, ending: '\r\n', fact: { id: 'a'.repeat(32), action: 'learned', day: '2026-12-28', heading: true, reference }
};

test('localized project references preserve row positions, raw bytes and trailing whitespace', () => {
  const body = before + atlas + '  \t\r\n- One\n## ' + localized + ' · Birch\t \n- Two';
  const content = body.replace('Atlas', 'Atlas' + mark(reference)).replace('Birch', 'Birch' + mark(other));
  assert.deepEqual(projectReferences(content), {
    body, refs: new Map([['Atlas', reference], ['Birch', other]]), ambiguous: new Set(),
    occupied: new Set([reference.slice(0, 64), other.slice(0, 64)])
  });
  const groups = sections(content);
  assert.deepEqual(groups.map(g => [g.title, g.start, g.end]), [
    ['Your rules', 1, 2], ['About you', 3, 3], ['Project · Atlas', 4, 5], [localized + ' · Birch', 6, 7]
  ]);
  assert.equal(groups[2]!.rows.join(''), content);
  const edit: MemoryEdit = { section: 'Project · Atlas', line: 4, original: '- One', replacement: '- Three', ending: '\n', prefix: false };
  const next = memoryContent(content, edit)!;
  assert.equal(next, content.replace('- One', '- Three'));
  assert.equal(memoryContent(next, edit, true), content);
});

test('malformed references never grant a project or become ordinary comments', () => {
  const token = mark(reference);
  for (const suffix of [
    mark(reference.toUpperCase()), mark(reference.slice(1)), mark(reference + 'Z'), mark(reference.replace('12-28', '02-30')),
    mark(reference.replace('13:', '24:')), token.replace(':v1:', ':v2:'), token.replace(' -->', '-->'), token.trimStart(),
    ' ' + token, token + token, token + ' tail', ' <!-- another comment -->'
  ]) {
    const content = before + atlas + suffix;
    assert.deepEqual(projectReferences(content), { body: content, refs: new Map(), ambiguous: new Set(['atlas']), occupied: new Set() });
    assert.deepEqual(sections(content), []);
    assert.equal(projectHeadingEdit(content, 'Atlas', 'Harbor'), null);
  }
  for (const raw of ['## About you', '- ' + atlas, '### Project · Atlas', '> ' + atlas, '  ' + atlas]) {
    const content = raw + token;
    assert.equal(projectReferences(content).body, content);
    assert.equal(projectReferences(content).refs.size, 0);
    assert.deepEqual(sections(content), []);
  }
  for (const prefix of ['<!--\n', '%%\n', '~~~\n', '---\n', 'Hidden\n===\n', 'bad\r', '\x00']) {
    const content = prefix + atlas + token;
    assert.equal(projectReferences(content).refs.size, 0);
    assert.deepEqual(sections(content), []);
  }
});

test('case, normalization and language variants never resolve duplicate project headings', () => {
  const source = '## Project · Caf\u00e9';
  const duplicate = '## ' + localized + ' · CAFE\u0301';
  for (const second of [source, duplicate, duplicate + mark(other), duplicate.replace(' · ', '·')]) {
    const body = before + source + mark(reference) + '\n' + second;
    const result = projectReferences(body);
    assert.equal(result.refs.size, 0);
    assert.deepEqual(result.ambiguous, new Set(['caf\u00e9']));
    assert.deepEqual(sections(body).map(g => g.title), ['Your rules', 'About you']);
    assert.equal(projectHeadingEdit(body, 'Caf\u00e9', 'Harbor'), null);
  }
  assert.equal(projectHeadingEdit(atlas + mark(reference) + '\n' + duplicate, 'Atlas', 'Caf\u00e9'), null);
});

test('unlink is an explicit metadata transition, never a rename or an automatic fact', () => {
  const unmarked = before + atlas + '  \r\n- Keep';
  const old = unmarked.replace(atlas, atlas + mark(reference));
  const edit = projectHeadingEdit(old, 'Atlas', 'Atlas', unlinkedProject)!;
  const unlinked = memoryContent(old, edit)!;
  assert.deepEqual(readMemoryEdit({ ...edit }), edit);
  assert.equal(projectReferences(unlinked).body, unmarked);
  assert.equal(projectReferences(unlinked).refs.get('Atlas'), unlinkedProject);
  assert.equal(memoryContent(unlinked, edit, true), null);
  assert.equal(projectHeadingEdit(old, 'Atlas', 'Harbor', unlinkedProject), null);
  assert.equal(projectHeadingEdit(unmarked, 'Atlas', 'Atlas', unlinkedProject), null);
  assert.equal(projectHeadingEdit(unlinked, 'Atlas', 'Harbor', other), null);
  assert.equal(projectHeadingEdit(unlinked, 'Atlas', 'Harbor'), null);
  assert.equal(readMemoryEdit({ ...fact, fact: { ...fact.fact!, reference: unlinkedProject } }), null);
  const link = projectHeadingEdit(unlinked, 'Atlas', 'Atlas', other)!;
  assert.equal(memoryContent(unlinked, link), old.replace(reference, other));
  assert.equal(memoryContent(old, link), null);
});

test('one project fingerprint cannot authorize two names, even with different binding times', () => {
  const first = atlas + mark(reference);
  const second = '## ' + localized + ' · Harbor';
  const third = '## Project · Birch' + mark(other);
  const body = [first, second + mark(updated), third].join('\n');
  const owners = projectReferences(body);
  assert.deepEqual(owners.ambiguous, new Set(['atlas', 'harbor']));
  assert.deepEqual(owners.refs, new Map([['Birch', other]]));
  assert.deepEqual(owners.occupied, new Set([reference.slice(0, 64), other.slice(0, 64)]));
  assert.deepEqual(sections(body).map(s => s.title), ['Project · Birch']);
  assert.equal(projectHeadingEdit(body, 'Harbor', 'Bay'), null);
  assert.equal(projectHeadingEdit(first + '\n' + second, 'Harbor', 'Harbor', updated), null);
  assert.ok(projectHeadingEdit(first + '\n' + second, 'Harbor', 'Harbor', other));
});

test('binding, refreshing and renaming a project are exact heading edits without standalone undo', () => {
  const body = before + '## ' + localized + ' · Atlas \t\r\n- Keep Atlas';
  const bound = body.replace('Atlas', 'Atlas' + mark(reference));
  const bind = projectHeadingEdit(body, 'Atlas', 'Atlas', reference)!;
  assert.deepEqual(projectMove(bind), { from: 'Atlas', to: 'Atlas' });
  assert.equal(memoryContent(body, bind), bound);
  assert.equal(projectHeadingEdit(bound, 'Atlas', 'Atlas', reference), null);
  assert.equal(projectHeadingEdit(body, 'Atlas', 'Atlas'), null);
  assert.equal(projectHeadingEdit(body, 'Atlas', 'Atlas', 'bad'), null);
  const refresh = projectHeadingEdit(bound, 'Atlas', 'Atlas', updated)!;
  assert.equal(memoryContent(bound, refresh), bound.replace(reference, updated));
  const rename = projectHeadingEdit(bound, 'Atlas', 'Harbor')!;
  assert.equal(memoryContent(bound, rename), bound.replace('Atlas', 'Harbor'));
  assert.equal(memoryContent(bound.replace(reference, updated), rename), null);
  for (const [content, edit] of [[body, bind], [bound, refresh], [bound, rename]] as const) {
    assert.deepEqual(readMemoryEdit({ ...edit }), edit);
    assert.equal(memoryContent(memoryContent(content, edit)!, edit, true), null);
  }
  for (const to of ['Atlas', 'Harbor']) {
    assert.equal(projectHeadingEdit(bound, 'Atlas', to, other), null);
    for (const suffix of ['', mark(other), mark(reference) + ' extra']) {
      const forged = { ...rename, section: localized + ' · ' + to, replacement: '## ' + localized + ' · ' + to + suffix + ' \t' };
      assert.equal(projectMove(forged), undefined);
      assert.equal(readMemoryEdit(forged), null);
      assert.equal(memoryContent(bound, forged), null);
    }
  }
});

test('only a new project section can carry a fact reference and undo restores the exact original', () => {
  const legacy = { ...fact, fact: { ...fact.fact!, reference: undefined } };
  for (const edit of [fact, legacy]) {
    const restored = readMemoryEdit(JSON.parse(JSON.stringify(edit)))!;
    const heading = atlas + (edit.fact?.reference ? mark(reference) : '') + '\r\n';
    const next = before + heading + edit.replacement + edit.ending;
    assert.equal(memoryContent(before, restored), next);
    assert.equal(memoryContent(next, restored, true), before);
    assert.equal(memoryContent(before + heading, { ...edit, line: 5 }), null);
    const moved = memoryContent(next, projectHeadingEdit(next, 'Atlas', 'Harbor', updated)!)!;
    const current = factInSection(restored, 'Project · Harbor', moved)!;
    assert.equal(current.fact?.reference, undefined);
    assert.equal(current.fact?.heading, false);
    assert.equal(memoryContent(moved, current, true), before + '## Project · Harbor' + mark(updated) + '\r\n');
    const returned = memoryContent(moved, projectHeadingEdit(moved, 'Harbor', 'Atlas')!)!;
    const restoredSection = factInSection(restored, restored.section, returned)!;
    assert.equal(memoryContent(returned, restoredSection, true), before + atlas + mark(updated) + '\r\n');
    assert.equal(factInSection(restored, restored.section, next), restored);
  }
  const next = memoryContent(before, fact)!;
  assert.equal(memoryContent(next.replace(reference, other), fact, true), null);
  assert.equal(factInSection(fact, fact.section, next.replace(reference, other)), undefined);
  assert.equal(factInSection(fact, fact.section, next.replace(mark(reference), '')), undefined);
  for (const invalid of [
    { ...fact, section: 'About you' }, { ...fact, section: 'Project · A/B' }, { ...fact, section: 'Project · Atlas ' },
    { ...fact, prefix: true, ending: '' as const },
    { ...fact, fact: { ...fact.fact!, heading: false } }, { ...fact, fact: { ...fact.fact!, reference: 'bad' } },
    { ...fact, original: '- Earlier', fact: { ...fact.fact!, action: 'corrected' as const } }
  ]) {
    assert.equal(readMemoryEdit(invalid), null);
    assert.equal(memoryContent(before, invalid), null);
  }
  assert.equal(readMemoryEdit({ ...fact, fact: { ...fact.fact!, reference: null } }), null);
});

test('journal ownership on an existing fact must match the exact current heading', () => {
  const content = before + atlas + mark(reference) + '\r\n';
  const existing = { ...fact, fact: { ...fact.fact!, heading: false, reference: undefined, logReference: reference } };
  const restored = readMemoryEdit(JSON.parse(JSON.stringify(existing)))!;
  assert.equal(restored.fact?.logReference, reference);
  assert.equal(memoryContent(content, restored), content + fact.replacement + fact.ending);
  for (const changed of [content.replace(reference, other), content.replace(reference, updated), content.replace(mark(reference), '')]) {
    assert.equal(memoryContent(changed, restored), null);
  }
  assert.equal(readMemoryEdit({ ...existing, section: 'About you' }), null);
  assert.equal(readMemoryEdit({ ...fact, fact: { ...fact.fact!, logReference: reference } }), null);
  assert.equal(readMemoryEdit({ ...existing, fact: { ...existing.fact, logReference: 'personal' } }), null);
});

test('only the matching live host grant can apply a reference and no heading edit can be undone', async () => {
  const target = 'Support/Bot memory.md';
  const now = '2026-12-28T14:00:00.000Z';
  const bind = projectHeadingEdit(atlas, 'Atlas', 'Atlas', reference)!;
  for (const edit of [bind, fact]) for (const access of ['missing', 'revoked', 'allowed']) {
    const change: MemoryChange = { ...edit, kind: 'update-bot-memory', grant: 'token',
      id: 'edit', target, sources: [], reason: '', confidence: 'high' };
    assert.deepEqual(readChange(JSON.parse(JSON.stringify(change))), change);
    const initial = edit.fact ? before : atlas;
    let content = initial;
    let live = access !== 'missing';
    const host: EngineHost = {
      allowMemory: () => true,
      allowFact: () => !edit.fact || live,
      allowProjectRename: () => !!edit.fact || live,
      saveRecord: async record => { if (record.items.edit?.status === 'writing' && access === 'revoked') live = false; },
      split: body => ({ fields: null, body }), serialize: () => assert.fail(),
      read: async () => content, create: async () => assert.fail(), replace: async () => assert.fail(),
      processFrontMatter: async () => assert.fail(), trash: async () => assert.fail(),
      writeFact: async (_, expected, next, valid, permitted) => {
        assert.ok(valid() && permitted() && expected === content);
        content = next;
        return 'written';
      }
    };
    const record = prepareChangeSet({
      id: 'proposal', taskId: change.kind, taskVersion: 1, source: 'bot', createdAt: now, changes: [change],
      revisions: { [target]: revisionOf(host, initial) }, dropped: []
    }, new Set([change.id]), { id: 'set', now, locale: 'en' });
    const result = await applyChangeSet(record, host);
    assert.equal(content, access === 'allowed' ? memoryContent(initial, edit) : initial);
    assert.equal(result.done.length, access === 'allowed' ? 1 : 0);
    assert.equal(canUndo(record, Date.parse(now)), !!edit.fact && access === 'allowed');
  }
});
