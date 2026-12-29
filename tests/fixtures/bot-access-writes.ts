import assert from 'node:assert/strict';
import test from 'node:test';
import { manualTaskRows } from '../../src/bot/entry';
import { load } from '../../src/bot/store';
import { exclusionReason } from '../../src/engine/context';
import { memoryWrites } from '../../src/engine/memory-writes';
import { EngineRuntime } from '../../src/engine/runtime';
import { taskReview } from '../../src/engine/task-review';
import type { EngineHost } from '../../src/engine/types';
import type { ValidationHost } from '../../src/engine/validate';
import { fixture } from './bot-task10-memory';

const work = ['manual memory', 'auto memory', 'memory undo', 'journal', 'manual task', 'brief task', 'task undo'] as const;
type Work = typeof work[number];

// Renewing a brief changes its plan and fact consent. Manual approvals and
// undo use their own scope, independent of ordinary lookup folders.
const independent: Work[] = ['manual memory', 'memory undo', 'journal', 'manual task', 'task undo'];
const changes = {
  unchanged: work, revoke: [], reconfirm: independent, id: [], model: [], recipient: [],
  narrow: independent, exclude: [], pause: work.filter(w => w !== 'auto memory'), stop: [], remove: [], vault: [],
  'memory off': ['journal', 'manual task', 'task undo'],
  'journal off': ['manual memory', 'memory undo', 'manual task', 'task undo']
} satisfies Record<string, readonly Work[]>;

async function writeCase(job: Work, change: keyof typeof changes, allowed: boolean) {
  const { host, bot, files, write } = await fixture();
  const port = host.memory!;
  const memory = port.path();
  const log = port.path(host.today());
  const task = manualTaskRows(host.index())[0]!;
  assert.deepEqual(bot.grants?.folders, ['Work']);
  assert.ok(task.path.startsWith('Work/'));
  const path = job === 'journal' ? log : job.includes('task') ? task.path : memory;
  const connection = host.connections()[0]!;
  const originalVault = host.vaultId;
  let requests = 0;
  host.request = async () => { requests++; assert.fail('Local action called the model'); };
  async function changeAccess() {
    switch (change) {
      case 'unchanged': return;
      case 'revoke': return host.saveLocal('tangrow-bot-v1', null);
      case 'id': case 'model': case 'recipient':
        host.connections = () => [{ ...connection, [change]: 'other' }];
        return;
      case 'exclude':
        host.index().exclusions.aiExcludedFolders = [path.slice(0, path.lastIndexOf('/'))];
        return;
      case 'pause': bot.briefs.setActive(false); return;
      case 'stop': return bot.stop();
      case 'remove': return bot.remove();
      case 'vault': host.vaultId = () => 'other'; return;
      default: {
        const choice = bot.grants!;
        if (change === 'narrow') choice.folders = [];
        if (change === 'memory off') choice.memory = false;
        if (change === 'journal off') choice.journal = false;
        assert.ok(await bot.confirm(await bot.review(), choice));
      }
    }
  }

  // Interleave at the final host callback, after the operation has passed
  // its initial checks. Set up successful writes for undo before arming it.
  let armed = false;
  const checks: boolean[] = [];
  async function commit(file: string, expected: string | null, next: string, guard?: () => boolean) {
    const target = armed && file === path;
    if (target) {
      checks.push(guard?.() === true);
      await changeAccess();
    }
    const current = guard?.() === true;
    if (target) checks.push(current);
    if (!current || (files.get(file) ?? null) !== expected) return false;
    write(file, next);
    return true;
  }
  let serial = 0;
  const now = () => Date.parse(host.today());
  const readable = (file: string, consent?: string) => bot.taskAccess(consent)
    && !exclusionReason(file, null, host.index().exclusions);
  const engine: EngineHost & ValidationHost = {
    read: async file => files.get(file) ?? null,
    exists: file => files.has(file), resolveLink: () => null,
    split: raw => {
      const match = /^---\ntangrow_bot_log: (.+)\n---\n/u.exec(raw);
      return match ? { fields: { tangrow_bot_log: match[1] }, body: raw.slice(match[0].length) } : { fields: null, body: raw };
    },
    serialize: (_, body) => body,
    create: async (file, next, guard) => { if (!await commit(file, null, next, guard)) throw Error('Conflict'); },
    replace: commit, processFrontMatter: async () => assert.fail(), trash: async () => assert.fail(),
    saveRecord: record => runtime.saveRecord(record),
    saveTask: async (file, expected, valid) => files.get(file) === expected && valid(),
    allowTaskEdit: file => readable(file),
    allowBriefPlan: (consent, edit) => edit.kind === 'date' && edit.marker === '⏳' && !!edit.date && bot.allowsPlan(edit.date, consent),
    allowMemory: (file, _, token, journal) => token === bot.access(journal) && file === (journal ? log : memory)
      && !exclusionReason(file, null, { ...host.index().exclusions, supportFolder: undefined }),
    memoryUndoGrant: () => bot.access(false),
    journal: () => bot.memory.logs.capture(),
    allowFact: edit => bot.facts.allows(edit),
    factWritten: (id, stamp) => bot.facts.written(id, stamp),
    writeFact: async (file, before, next, valid, permitted) =>
      await commit(file, before, next, valid) && permitted() ? port.fileVersion!(file) : undefined
  };
  const runtime = new EngineRuntime({ host: engine, id: () => 'op' + ++serial, canUse: () => true,
    now, device: () => 'fixture', locale: () => 'en', persist: async () => {}, notify() {} });
  runtime.taskScope = taskReview(runtime, engine, readable);
  Object.assign(port, memoryWrites(runtime, engine, () => bot.memory.scope(), now));
  port.undo = async id => !!(await runtime.undo(id)).undone.length;
  port.log = row => runtime.appendJournal(row);

  async function prepare() {
    if (job === 'journal') return async () => {
      await bot.memory.logs.record('brief');
      assert.equal(bot.memory.logs.failure, change === 'exclude' ? 'write' : undefined);
    };
    if (job === 'manual memory' || job === 'auto memory') {
      const run = job === 'manual memory' ? (await bot.memory.page())!.preview('Prefer plain text')!.confirm
        : () => bot.facts.capture()!('我习惯上午写作');
      return async () => {
        if (allowed) assert.ok(await run());
        else await assert.rejects(run(), /Memory changed/);
      };
    }
    if (job === 'memory undo') {
      const id = await (await bot.memory.page())!.preview('Prefer plain text')!.confirm();
      const page = (await bot.memory.page())!;
      return async () => {
        if (allowed) assert.ok(await page.undo(id));
        else await assert.rejects(page.undo(id), /Allow memory/);
      };
    }
    const auth = load(host);
    assert.ok(auth && auth !== 'removing' && auth.briefConsent);
    const { proposal } = await runtime.submitBot([{ ...task,
      edit: { kind: 'date', marker: '⏳', date: host.today() } }], job === 'manual task' ? undefined : auth.briefConsent);
    const edit = proposal.changes[0];
    assert.ok(edit?.kind === 'edit-task');
    assert.equal(edit.briefConsent, job === 'manual task' ? undefined : auth.briefConsent);
    const ids = proposal.changes.map(c => c.id);
    const apply = () => runtime.apply(proposal.id, new Set(ids));
    if (job === 'task undo') {
      const { changeSetId, summary } = await apply();
      assert.deepEqual(summary.done, ids);
      return async () => {
        const result = await runtime.undo(changeSetId);
        assert.deepEqual(result.undone, allowed ? ids : []);
        assert.deepEqual(result.skipped, allowed ? [] : ids);
      };
    }
    return async () => {
      const { summary } = await apply();
      assert.deepEqual(summary.done, allowed ? ids : []);
      assert.deepEqual(summary.paused.map(p => p.reason), allowed ? [] : ['conflict']);
    };
  }
  const initial = files.get(path);
  const run = await prepare();
  const before = files.get(path);
  const priorLog = files.get(log);
  armed = true;
  await run();
  assert.deepEqual(checks, [true, allowed]);
  if (change === 'narrow') assert.deepEqual(bot.grants?.folders, []);
  if (change === 'exclude') assert.equal(exclusionReason(path, null, { ...host.index().exclusions, supportFolder: undefined }), 'ai-excluded');
  if (change === 'pause') assert.equal(bot.briefs.active, false);
  if (job === 'auto memory') {
    assert.match(files.get(log)!, /Confirmed a work habit/);
    assert.equal(files.get(log)!.includes('Added memory'), allowed);
  } else if (!allowed) assert.equal(files.get(log), priorLog);
  if (!allowed) assert.equal(files.get(path), before);
  else if (job.includes('undo')) assert.equal(files.get(path), initial);
  else if (job === 'journal') assert.match(files.get(path)!, /Prepared a brief/);
  else if (job.includes('task')) assert.equal(files.get(path), before + ' ⏳ ' + host.today());
  else assert.ok(files.get(path)!.includes(job === 'manual memory' ? 'Prefer plain text' : '我习惯上午写作'));
  assert.equal(requests, 0);
  host.vaultId = originalVault;
  assert.equal((await bot.briefs.usage()).used, 0);
  bot.stop();
}

export function registerWriteCases() {
  for (const change of Object.keys(changes) as (keyof typeof changes)[]) {
    const permitted: readonly Work[] = changes[change];
    for (const job of work) {
      const allowed = permitted.includes(job);
      test(job + ' · ' + change + ' at atomic write · ' + (allowed ? 'commit' : 'retain original') + ', no quota',
        () => writeCase(job, change, allowed));
    }
  }
}
