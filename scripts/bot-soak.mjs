// Run from a clean checkout after npm ci, with no credentials or Obsidian.
import { spawnSync } from 'node:child_process';
import { root } from './plugin-build.mjs';

const suites = ['assignment', 'proactive', 'pile-host', 'pile', 'background', 'view', 'pile-input', 'undo-quota'];
for (const TZ of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai']) {
  console.log('Synthetic Bot host / ' + TZ);
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test',
    ...(TZ === 'UTC' ? [] : ['--test-name-pattern=soak:']),
    ...(TZ === 'UTC' ? suites : suites.slice(0, 3)).map(name => 'tests/bot-' + name + '.test.ts')], {
    cwd: root, env: { ...process.env, TZ }, stdio: 'inherit'
  });
  if (run.error) throw run.error;
  if (run.status !== 0) process.exit(run.status ?? 1);
}
