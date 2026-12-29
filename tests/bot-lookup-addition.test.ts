import assert from 'node:assert/strict';
import test from 'node:test';
import { lookupAddition } from '../src/bot/gate';
import type { Authorization } from '../src/bot/store';

const briefConsent = crypto.randomUUID();
const change = crypto.randomUUID();
const base: Authorization = {
  version: 1, connection: 'local', recipient: 'here', model: 'one', questions: true,
  folders: [], memory: false, log: false, briefConsent, trialConsent: 'owner-v2:' + briefConsent
};
const writing = { id: 'prior', memory: true, log: false, first: true };
const briefing = { id: 'schedule', proactive: true, daily: false, time: '07:25', limit: 20 };
const scope = { folders: ['Work', 'Notes'], lookupFolders: ['Work', 'Notes', 'Archive/One'], pileFolders: ['Work/A', 'Notes/B'] };
const before: Authorization = {
  ...base, ...scope, memory: true, log: true, journal: true, autoMemory: true,
  automaticBrief: true, automaticPile: true, proactive: true, autoTag: true, followUps: true,
  pileFrom: '2026-12-24', pileConsent: briefConsent, memoryGrant: crypto.randomUUID(),
  journalGrant: crypto.randomUUID(), factConsent: 'facts-v2:' + briefConsent, legacySettings: { writing, briefing },
  scopeChange: crypto.randomUUID(), scopeBefore: { folders: scope.folders, pileFolders: scope.pileFolders }
};
const after: Authorization = structuredClone({
  ...before, lookupFolders: [...scope.lookupFolders, 'Extra'], scopeChange: change, scopeBefore: scope
});
const accepts = (prior: Authorization, next: Authorization, added = ['Extra']) =>
  lookupAddition(prior, next, added, change, false);

test('only the issued, nonempty, fresh receipt for a permanent lookup addition is recognized', () => {
  assert.ok(accepts(before, after));
  assert.equal(lookupAddition(before, after, ['Extra'], change, true), false);
  for (const id of [undefined, '', before.scopeChange]) {
    assert.equal(lookupAddition(before, { ...after, scopeChange: id }, ['Extra'], id, false), false);
  }
  assert.equal(accepts(before, { ...after, scopeChange: crypto.randomUUID() }), false);
  const previous = { ...before };
  const current = { ...after };
  delete previous.scopeBefore;
  delete current.scopeBefore;
  assert.equal(accepts(before, current), false);
  assert.equal(accepts(previous, after), false);
});

test('the lookup boundary follows the exact selected paths and the original folder order', () => {
  const original = scope.lookupFolders;
  for (const [added, result, ok] of [
    [['Extra', 'Extra', 'Extra/A'], [...original, 'Extra'], true],
    [['Extra/B', 'Archive', 'Extra'], ['Work', 'Notes', 'Archive', 'Extra'], true],
    [['Archive/Two'], ['Work', 'Notes', 'Archive'], false],
    [['Extra'], ['Work', 'Notes', 'Extra'], false],
    [['Extra'], ['Work', 'Notes', 'Archive/One/A', 'Extra'], false],
    [['Extra'], [...original, 'Extra', 'Unselected'], false],
    [['Extra'], ['Extra', ...original], false],
    [['Extra'], [...original, 'Extra', 'Extra'], false],
    [['Extra'], original, false],
    [[], original, false],
    [['Work'], original, false],
    [['Work/A'], original, false],
    [['Work/..', 'Extra'], [...original, 'Extra'], false]
  ] satisfies [string[], string[], boolean][]) {
    assert.equal(accepts(before, { ...after, lookupFolders: result }, added), ok, JSON.stringify({ added, result }));
  }
});

test('the new receipt captures all three prior scopes, including the absence of optional ones', () => {
  const next = { ...base, lookupFolders: ['Extra'], scopeChange: change, scopeBefore: { folders: [] } };
  assert.ok(accepts(base, next));
  for (const key of ['folders', 'lookupFolders', 'pileFolders'] as const) {
    assert.equal(accepts(before, { ...after, scopeBefore: { ...scope, [key]: [...scope[key]].reverse() } }), false, key);
    if (key === 'folders') continue;
    assert.equal(accepts(base, { ...next, scopeBefore: { folders: [], [key]: [] } }), false, key);
    const previous = { ...base, [key]: [] };
    assert.equal(accepts(previous, key === 'pileFolders' ? { ...next, pileFolders: [] } : next), false, key);
  }
  assert.equal(accepts(base, { ...next, pileFolders: [] }), false);
  assert.equal(accepts({ ...base, pileFolders: [] }, { ...next, scopeBefore: { folders: [], pileFolders: [] } }), false);
});

test('each other grant field stays identical and cannot appear or disappear', () => {
  const changes = {
    version: 2, connection: 'other', recipient: 'elsewhere', model: 'two', questions: false,
    folders: ['Notes', 'Work'], pileFolders: ['Notes/B', 'Work/A'], memory: false, log: false, journal: false,
    autoMemory: false, automaticBrief: false, automaticPile: false, proactive: false, autoTag: false, followUps: false,
    pileFrom: '2026-12-23', briefConsent: crypto.randomUUID(), trialConsent: 'owner-v2:other', pileConsent: crypto.randomUUID(),
    memoryGrant: crypto.randomUUID(), journalGrant: crypto.randomUUID(), factConsent: 'facts-v2:other',
    legacySettings: { writing, briefing: { ...briefing, daily: true } }
  } satisfies Record<Exclude<keyof Authorization, 'lookupFolders' | 'scopeBefore' | 'scopeChange'>, unknown>;
  for (const [key, value] of Object.entries(changes)) {
    assert.equal(accepts(before, { ...after, [key]: value }), false, key);
    if (['version', 'connection', 'recipient', 'model', 'memory', 'log', 'folders'].includes(key)) continue;
    const prior = { ...before };
    const next = { ...after };
    delete prior[key as keyof Authorization];
    delete next[key as keyof Authorization];
    assert.equal(accepts(prior, after), false, 'added ' + key);
    assert.equal(accepts(before, next), false, 'removed ' + key);
  }
});

test('unknown fields in either snapshot or either receipt cannot prove a lookup addition', () => {
  const extra = { futureChoice: true };
  for (const fields of [extra, { writing }, { briefing }, { constructor: true }]) {
    assert.equal(accepts({ ...before, ...fields }, after), false);
    assert.equal(accepts(before, { ...after, ...fields }), false);
    assert.equal(accepts({ ...before, ...fields }, { ...after, ...fields }), false);
  }
  assert.equal(accepts({ ...before, scopeBefore: { ...before.scopeBefore!, ...extra } }, after), false);
  assert.equal(accepts(before, { ...after, scopeBefore: { ...scope, ...extra } }), false);
});

test('optional worker flags and consent fields must still have their known shapes', () => {
  for (const key of ['questions', 'automaticBrief', 'automaticPile', 'proactive', 'autoTag', 'followUps',
    'pileFrom', 'trialConsent', 'factConsent']) {
    assert.equal(accepts({ ...before, [key]: 1 }, { ...after, [key]: 1 }), false, key);
  }
});

test('only recognized legacy settings can accompany a lookup addition, even when unchanged', () => {
  for (const legacySettings of [{ writing }, { briefing }, { writing: { id: 'prior', memory: true, log: false } }]) {
    assert.ok(accepts({ ...before, legacySettings }, { ...after, legacySettings }));
  }
  const future = { futureChoice: true };
  const invalid = [
    null, [], { ...future, writing }, { writing: null }, { briefing: null },
    ...[future, { id: '' }, { id: 'x'.repeat(65) }, { id: 'bad/id' }, { first: false }, { memory: 1 }, { log: 'false' }]
      .map(patch => ({ writing: { ...writing, ...patch } })),
    ...[future, { id: '' }, { proactive: 1 }, { daily: 'false' }, { time: '24:00' }, { time: '08:60' }, { limit: 50 }]
      .map(patch => ({ briefing: { ...briefing, ...patch } }))
  ];
  for (const legacySettings of invalid) {
    const patch = { legacySettings } as Partial<Authorization>;
    assert.equal(accepts({ ...before, ...patch }, { ...after, ...patch }), false, JSON.stringify(patch));
  }
});

test('a missing receipt on both sides of the id check cannot count as issued', () => {
  const next = { ...after };
  delete next.scopeChange;
  assert.equal(lookupAddition(before, next, ['Extra'], undefined, false), false);
});

test('unchanged malformed values still fail closed', () => {
  for (const patch of [
    { version: 2 }, { connection: '' }, { model: 1 }, { trialConsent: ['unexpected'] },
    { pileFrom: 'yesterday' }, { pileFrom: ['2026-12-24'] },
    { legacySettings: {} }, { legacySettings: { briefing: { ...briefing, id: 12 } } },
    { legacySettings: { briefing: { ...briefing, time: ['07:25'] } } }
  ] as unknown as Partial<Authorization>[]) {
    assert.equal(accepts({ ...before, ...patch }, { ...after, ...patch }), false, JSON.stringify(patch));
  }
  const malformed = { folders: ['Work'], pileFolders: ['Other'] };
  assert.equal(accepts({ ...before, scopeBefore: malformed }, after), false);
  assert.equal(accepts({ ...before, scopeBefore: null } as unknown as Authorization, after), false);
  assert.equal(accepts({ ...base, ...malformed }, { ...after, ...malformed, lookupFolders: ['Work', 'Extra'], scopeBefore: malformed }), false);
});
