import assert from 'node:assert/strict';
import test from 'node:test';
import { allowsCompletion, emptyProjects } from '../src/bot/project-completion';
import type { BotIndex } from '../src/bot/host';
import type { Authorization } from '../src/bot/store';

test('only authorized open canonical project notes without outstanding tasks are writable', () => {
  const grants: Authorization = { version: 1, connection: 'demo', model: 'demo', recipient: 'demo', folders: ['Work'],
    log: false, memory: false, followUps: true };
  const path = 'Work/Demo/Demo.md';
  const fields = { tangrow_status: 'open' };
  const project = { name: 'Demo', path: 'Work/Demo', notes: [], notePath: path, status: 'open', tasks: [] };
  const index: BotIndex = { ready: true, projects: [project], notes: [{ path, fields, modified: 1 }],
    tasks: [], original: () => undefined, exclusions: { aiExcludedFolders: [] }, laterTag: '' };
  assert.ok(allowsCompletion(index, grants, path, fields));
  assert.equal(emptyProjects(index, { ...grants, folders: [] })[0]?.blocked, 'access');
  assert.equal(emptyProjects(index, { ...grants, followUps: undefined }).length, 0);
  for (const value of [null, { status: 'open' }, { ...fields, status: 'open' }, { ...fields, tangrow_ai: false },
    { tangrow_status: 'done' }]) assert.equal(allowsCompletion(index, grants, path, value), false);
  for (const patch of [
    { ready: false }, { exclusions: { aiExcludedFolders: ['Work'] } },
    { projects: [{ ...project, tasks: [{ path, text: 'unfinished', line: 2, done: false }] }] },
    { notes: [...index.notes, { path: 'Work/Demo/README.md', fields, modified: 2 }] },
    { notes: [{ path, fields: { ...fields, tangrow_ai: false }, modified: 3 }] }
  ]) assert.equal(allowsCompletion({ ...index, ...patch }, grants, path), false);
});
