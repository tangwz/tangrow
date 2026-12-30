import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { budget } from '../src/bot/budget';
import { createBot } from '../src/bot/entry';
import { changeSchedule } from '../src/bot/scheduler';
import { results } from '../src/bot/view/brief';
import { registerLabels, translator } from '../src/bot/view/labels';
import { trialSettings } from '../src/bot/view/trial';
import { AgentSetupBlocked, ProviderError } from '../src/engine/providers/types';
import { dayKey } from '../src/model';
import { accessFixture, accessKey, idlePile, settle } from './fixtures/bot-access-brief';
import { ViewElement } from './fixtures/bot-view';

const failure = () => new ProviderError('network', 'connection lost');

async function fixture(t: TestContext, errors: Error[] = [failure()]) {
  const f = await accessFixture(t);
  const { host, bot } = f;
  const now = host.automatic!.now();
  const network = { online: false as boolean | undefined, restored: undefined as number | undefined };
  host.today = () => dayKey(now.getTime());
  Object.assign(host.automatic!, { now: () => now, online: () => network.online, reconnectedAt: () => network.restored });
  const request = host.request!;
  host.request = async (...args) => {
    const result = await request(...args);
    const error = errors.shift();
    if (error) throw error;
    return result;
  };
  const advance = (ms = 60_000) => now.setTime(now.getTime() + ms);
  const usage = () => budget(host, host.today());
  const start = async () => { bot.briefs.start(); await settle(); };
  const tick = async () => { f.pulse(); await settle(); };
  const reopen = () => {
    const next = createBot({ ...host })!;
    t.after(() => next.stop());
    next.briefs.start();
    return next;
  };
  return { ...f, now, network, advance, usage, start, tick, reopen };
}

test('a disconnected brief waits without reading sources, then retries only when online and idle', async t => {
  const f = await fixture(t);
  await f.start();
  assert.equal(f.bot.briefs.retryReason, 'network');
  const reads = f.reads.length;
  for (const delay of [60_000, 60_000, 3_600_000]) {
    f.advance(delay);
    await f.tick();
    assert.equal((await f.usage()).pending?.reason, 'network');
  }
  f.network.online = undefined;
  await f.tick();
  f.network.online = true;
  f.state.quiet = true;
  await f.tick();
  assert.deepEqual([f.reads.length, f.sent.length, (await f.usage()).used], [reads, 1, 1]);
  f.state.quiet = false;
  await f.tick();
  await f.tick();
  assert.ok(f.bot.briefs.page(true));
  assert.deepEqual([f.sent.length, (await f.usage()).used, f.bot.briefs.retryPending], [2, 2, false]);
});

test('a brief can recover in under a minute, including the last minute of the day', async t => {
  const f = await fixture(t);
  f.now.setHours(23, 59, 50);
  await f.start();
  f.advance(100);
  f.network.online = true;
  await f.tick();
  assert.deepEqual([f.sent.length, (await f.usage()).used], [2, 2]);
});

test('restarting the watcher while quiet never announces a pending retry as terminal', async t => {
  const f = await fixture(t);
  await f.start();
  assert.ok(f.bot.briefs.retryPending);
  f.state.quiet = true;
  f.bot.briefs.configure({ limit: 20 });
  await settle();
  assert.ok(!f.bot.briefs.unfinished || f.bot.briefs.retryPending);
  f.state.quiet = false;
  await f.tick();
  assert.ok(f.bot.briefs.retryPending);
});

test('a continuously online flag and a stale online event cannot spend the retry', async t => {
  const f = await fixture(t);
  f.network.online = true;
  f.network.restored = f.now.getTime() - 1;
  await f.start();
  f.advance();
  await f.tick();
  f.bot.stop();
  const other = f.reopen();
  await settle();
  assert.equal(other.briefs.retryReason, 'network');
  assert.equal(f.sent.length, 1);
  f.network.restored = f.now.getTime();
  await f.tick();
  assert.equal(f.sent.length, 2);
  assert.ok(other.briefs.page(true));
});

for (const locks of [false, true]) test('only one window retries after an offline restart · web locks ' + locks, async t => {
  const f = await fixture(t);
  if (locks) f.host.pile = idlePile(() => ({}), () => false, 'Work/Overview.md');
  f.network.online = true;
  await f.start();
  f.network.online = false;
  await f.tick();
  assert.ok((await f.usage()).pending?.offline);
  f.bot.stop();
  const first = f.reopen();
  await settle();
  assert.equal(first.briefs.retryReason, 'network');
  first.stop();
  f.network.online = true;
  const a = f.reopen(), b = f.reopen();
  await settle();
  await f.tick();
  assert.deepEqual([f.sent.length, (await f.usage()).used, (await f.usage()).pending], [2, 2, undefined]);
  assert.ok(a.briefs.unread && b.briefs.unread);
  assert.equal(a.briefs.unreadItem?.planId, b.briefs.unreadItem?.planId);
});

for (const sequence of ['network twice', 'local then network', 'network then local']) {
  test('one shared retry even on a second failure · ' + sequence, async t => {
    const local = new AgentSetupBlocked();
    const f = await fixture(t, [sequence.startsWith('local') ? local : failure(), sequence.endsWith('local') ? local : failure()]);
    if (sequence.includes('local')) {
      f.connection.id = 'codex';
      await f.confirm({ connection: 'codex' });
    }
    await f.start();
    assert.ok(f.bot.briefs.retryPending);
    f.advance();
    f.network.online = true;
    await f.tick();
    assert.ok(f.bot.briefs.unfinished && !f.bot.briefs.retryPending);
    f.bot.stop();
    f.reopen();
    f.advance();
    f.network.restored = f.now.getTime();
    await f.tick();
    assert.deepEqual([f.sent.length, (await f.usage()).used, (await f.usage()).pending], [2, 2, undefined]);
  });
}

for (const success of [false, true]) test('a manual attempt in another window cancels the retry · success ' + success, async t => {
  const f = await fixture(t, success ? [failure()] : [failure(), failure()]);
  await f.start();
  const other = createBot({ ...f.host })!;
  try {
    if (success) assert.equal(await other.briefs.refresh(true), 'prepared');
    else await assert.rejects(other.briefs.refresh(true), ProviderError);
  } finally { other.stop(); }
  f.network.online = true;
  f.advance();
  await f.tick();
  assert.deepEqual([f.sent.length, f.foreground.length, (await f.usage()).used, (await f.usage()).pending], [1, 1, 1, undefined]);
  assert.equal(f.bot.briefs.retryPending, false);
});

test('a manual brief can still win after reconnect and claim, before the second handoff', async t => {
  const f = await fixture(t);
  await f.start();
  const other = createBot({ ...f.host })!;
  t.after(() => other.stop());
  const request = f.host.request!;
  f.host.request = async (...args) => {
    f.host.request = request;
    assert.equal(await other.briefs.refresh(true), 'prepared');
    return request(...args);
  };
  f.network.online = true;
  await f.tick();
  await f.tick();
  assert.deepEqual([f.sent.length, f.foreground.length, (await f.usage()).used], [1, 1, 1]);
  assert.ok(f.bot.briefs.page(true));
});

for (const action of ['pause', 'disable', 'revoke', 'reconfirm', 'change model', 'exclude', 'next day', 'full']) {
  test('a reconnect cannot bypass ' + action, async t => {
    const f = await fixture(t);
    await f.start();
    const { host } = f;
    const today = host.today();
    assert.ok((await f.usage()).pending);
    if (action === 'pause') { changeSchedule(host, { active: false }); changeSchedule(host, { active: true }); }
    if (action === 'disable') changeSchedule(host, { brief: false });
    if (action === 'revoke') host.saveLocal(accessKey, null);
    if (action === 'reconfirm') await f.confirm();
    if (action === 'change model') f.connection.model = 'changed';
    if (action === 'exclude') f.exclusions.aiExcludedFolders.push('Work');
    if (action === 'next day') f.now.setHours(24, 1);
    if (action === 'full') {
      changeSchedule(host, { limit: 20 });
      for (let i = 1; i < 20; i++) assert.ok((await budget(host, today, { job: 'other', limit: () => 20, active: () => true })).granted);
    }
    f.network.online = true;
    await f.tick();
    assert.equal(f.sent.length, 1);
    assert.equal((await budget(host, today)).used, action === 'full' ? 20 : 1);
    if (action === 'next day') {
      assert.equal((await f.usage()).used, 0);
      f.now.setHours(8, 30);
      await f.tick();
      assert.deepEqual([f.sent.length, (await f.usage()).used], [2, 1]);
    }
    if (action === 'full') {
      changeSchedule(host, { limit: 40 });
      await f.tick();
      assert.equal(f.sent.length, 1);
    }
  });
}

test('reconnection cannot replay other provider errors, HTTP responses, local exits or a lookalike error', async t => {
  const codes = ['auth', 'rate-limit', 'timeout', 'aborted', 'invalid-output', 'missing-key', 'agent-missing',
    'unsupported-model', 'invalid-endpoint'] as const;
  for (const error of [...codes.map(code => new ProviderError(code, 'offline', true)),
    new ProviderError('network', 'offline', true, 'agent'), new ProviderError('network', 'offline', true, 'http'),
    new ProviderError('network', 'offline', false, 'unknown'), Object.assign(Error('offline'), { code: 'network' })]) {
    const f = await fixture(t, [error]);
    await f.start();
    assert.equal((await f.usage()).pending, undefined);
    f.network.online = true;
    f.network.restored = f.advance();
    await f.tick();
    assert.deepEqual([f.sent.length, (await f.usage()).used], [1, 1]);
    f.bot.stop();
  }
});

test('Results and settings explain the network retry and manual cancellation in both languages', async t => {
  registerLabels();
  const f = await fixture(t);
  await f.start();
  for (const locale of ['en', 'zh-CN'] as const) {
    const translate = translator(() => locale);
    const root = Object.assign(new ViewElement(), { ownerDocument: Object.assign(new EventTarget(), {
      defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
    }) });
    const view = results(root as unknown as HTMLElement, f.bot, translate, assert.fail, false);
    const settings = new ViewElement();
    const close = trialSettings(settings as unknown as HTMLElement, f.bot, translate, {
      reload() {}, consent() {}, memory() {}, failure: assert.fail
    });
    try {
      await settle();
      assert.match(root.text, locale === 'en' ? /reconnect today.*manually cancels/ : /今天恢复联网.*手动准备会取消/);
      assert.doesNotMatch(root.text, /won’t run again|今天不会再自动准备|Nothing was sent|没有发送内容/);
      assert.match(settings.text, locale === 'en' ? /reconnect.*one retry.*daily limit/ : /联网后再试.*重试一次.*每日上限/);
    } finally { view.destroy(); close(); }
  }
});
