import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('audit captures include system text and the complete exchange without changing request counts', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'tangrow-audit-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  const run = (script: string, ...args: string[]) => execFileSync(process.execPath, [script, ...args], {
    cwd, encoding: 'utf8', stdio: 'pipe'
  });
  const instrument = resolve('scripts/owner-audit/requests.mjs');
  const script = 'scripts/qa-probe.mjs';
  const request = { system: 'SYSTEM_SENTINEL', messages: ['first', 'middle', 'last'].map(content => ({ content })) };
  for (const original of ['sent.push(req.messages[0].content);', 'sent.push(req.messages.map(m=>m.content));']) {
    writeFileSync(join(cwd, script), [
      'const sent=[];',
      'const req=' + JSON.stringify(request) + ';',
      original,
      'console.log(JSON.stringify(sent));'
    ].join('\n'));
    run(instrument, script);
    assert.deepEqual(JSON.parse(run(script)), [JSON.stringify(request)]);
    assert.throws(() => run(instrument, script));
  }
});
