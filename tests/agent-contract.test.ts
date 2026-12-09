import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AGENT_CONTRACT_PATH, buildAgentContract } from '../src/engine/agent-contract';
import { AGENT_PROPERTIES, AGENT_PROPERTY_TABLE_MARKERS, renderAgentPropertyTable } from '../src/engine/agent-properties';
import { EXTERNAL_CHANGE_KINDS, EXTERNAL_MAX_CHANGES, EXTERNAL_MAX_NOTES, EXTERNAL_PROPOSAL_VERSION } from '../src/engine/external-proposal';
import { CHANGE_KINDS } from '../src/engine/types';
import { readSettings } from '../src/model';

test('the collaboration contract exposes the current paths and only public settings', () => {
  const settings = readSettings({
    inboxFolder: 'First Inbox', cardFolder: 'Knowledge/Cards', taskOverviewPath: 'Schedule/Tasks.md', supportFolder: 'Auxiliary',
    aiApiKey: 'test-private-setting'
  });
  const first = buildAgentContract(settings);
  assert.equal(AGENT_CONTRACT_PATH, 'tangrow-agent-contract.json');
  assert.equal(first.version, 1);
  assert.equal(first.paths.inboxFolder, 'First Inbox');
  assert.equal(first.paths.cardFolder, 'Knowledge/Cards');
  assert.equal(first.paths.taskOverviewPath, 'Schedule/Tasks.md');
  assert.equal(first.proposal.inbox, 'Auxiliary/proposals');
  assert.equal(first.proposal.done, 'Auxiliary/proposals/done');
  assert.doesNotMatch(JSON.stringify(first), /test-private-setting|aiApiKey|aiProvider|engineTrustedRuns/);

  const second = buildAgentContract({ ...settings, supportFolder: 'Other Companion', inboxFolder: 'Second Inbox' });
  assert.equal(second.paths.inboxFolder, 'Second Inbox');
  assert.equal(second.proposal.inbox, 'Other Companion/proposals');
  assert.equal(first.paths.inboxFolder, 'First Inbox');
  assert.deepEqual(second.properties, first.properties);
});

test('the contract publishes every engine kind and describes the external intake subset', () => {
  const contract = buildAgentContract(readSettings({}));
  const { schema } = contract.proposal;
  assert.deepEqual(Object.keys(contract.changes), [...CHANGE_KINDS]);
  assert.deepEqual(schema.properties.changes.items.oneOf, EXTERNAL_CHANGE_KINDS.map((kind) => ({ $ref: `#/$defs/${kind}` })));
  assert.equal(schema.properties.taskVersion.const, EXTERNAL_PROPOSAL_VERSION);
  assert.equal(schema.properties.changes.maxItems, EXTERNAL_MAX_CHANGES);
  assert.equal(schema.properties.linkNotes.maxItems, EXTERNAL_MAX_NOTES);
  assert.equal(contract.changes['update-managed-block']?.external, false);
  for (const kind of EXTERNAL_CHANGE_KINDS) {
    assert.equal(contract.changes[kind]?.external, true);
    assert.deepEqual(contract.changes[kind]?.schema, schema.$defs[kind]);
  }
});

test('the exported properties and ZETTELKASTEN §6.2 use the same definitions', () => {
  const contract = buildAgentContract(readSettings({}));
  assert.deepEqual(contract.properties, AGENT_PROPERTIES);
  assert.notEqual(contract.properties, AGENT_PROPERTIES, 'callers receive independent contract data');
  for (const key of ['tangrow_kind', 'tangrow_project', 'tangrow_sources', 'tangrow_stage', 'tangrow_ai']) {
    assert.ok(contract.properties[key]?.meaning['zh-CN']);
    assert.ok(contract.properties[key]?.meaning.en);
  }
  const doc = readFileSync(new URL('../docs/ZETTELKASTEN.md', import.meta.url), 'utf8');
  const [start, end] = AGENT_PROPERTY_TABLE_MARKERS;
  assert.ok(doc.includes(`${start}\n${renderAgentPropertyTable()}\n${end}`), 'run npx tsx scripts/update-agent-property-table.ts');
});
