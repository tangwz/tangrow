import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './bot-host-fixture';

test('a failed label read leaves no duplicate map, even when the task remains in the snapshot', async t => {
  const { app: { vault }, host } = await setup(t);
  const file = vault.seedFile('Work/A.md', '- [ ] task');
  const read = t.mock.method(vault, 'read', async () => { throw Error('read failed'); });
  const index = host.index();
  await Promise.resolve();
  assert.equal(read.mock.calls[0]?.arguments[0], file);
  assert.equal(index.tasks[0]?.path, file.path);
  assert.equal(index.duplicateRevision!(index.tasks[0]!), undefined);
  assert.equal(host.followFile!(file.path), undefined);
});

test('followFile loses the file while its metadata is absent even with a current label read', async t => {
  const { app: { vault }, cache, host } = await setup(t);
  const file = vault.seedFile('Work/B.md', '- [ ] task');
  host.index();
  await Promise.resolve();
  const current = host.followFile!(file.path);
  assert.equal(current?.file, file);
  const cached = t.mock.method(cache, 'getFileCache', () => null);
  assert.equal(host.followFile!(file.path), undefined);
  cached.mock.restore();
  assert.deepEqual(host.followFile!(file.path), current);
});
