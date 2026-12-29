import assert from 'node:assert/strict';
import test from 'node:test';
import { mount, until } from './fixtures/bot-task10-memory';

test('05/59: a cancelled preference stays unwritten and /记住 adds just one line locally', async t => {
  const { root, files, runtime, memory, log, click, send, sent, button } = await mount(t);
  const preference = '简报只列今天的任务';
  const original = files.get(memory)!;
  await send(preference);
  await until(() => !!files.get(log)?.includes('Main thread lookup'), 'First lookup logged');
  assert.equal(files.get(memory), original);
  assert.equal(sent.length, 1);
  await send(preference);
  assert.match(root.text, /You mentioned this twice/);
  await click('Preview preference');
  await until(() => !!button('Remember'), 'Remember button');
  assert.ok(root.text.includes('+ - ' + preference));
  assert.equal(files.get(memory), original);
  assert.equal(runtime.changeSets().length, 0);
  const stale = button('Remember')!;
  await click('Cancel');
  await click('Discard draft');
  await click('Back');
  stale.click();
  await send(preference);
  await click('Preview preference');
  await until(() => !!button('Remember'), 'New approval after cancellation');
  assert.equal(files.get(memory), original);
  assert.equal(runtime.changeSets().length, 0);
  await click('Remember');
  await until(() => root.text.includes('Memory updated.'), 'First approval');
  const approved = original.replace('## About you', '- ' + preference + '\n## About you');
  assert.equal(files.get(memory), approved);
  await click('Back');

  const addition = '复盘时先列要点';
  await send('/记住 ' + addition);
  // The owner trial currently opens a local preview for the slash command too.
  await until(() => !!button('Remember'), 'Local slash-command preview');
  assert.equal(files.get(memory), approved);
  assert.equal(sent.length, 1);
  await click('Remember');
  await until(() => root.text.includes('Memory updated.'), 'Second approval');
  assert.equal(files.get(memory), approved.replace('## About you', '- ' + addition + '\n## About you'));
  assert.equal(runtime.changeSets().length, 2);
  assert.equal(sent.length, 1);
});

test('05: confirming an old preference preview preserves a newer handwritten edit', async t => {
  const { root, files, write, memory, click, send, sent, button } = await mount(t);
  await send('以后回答先列提纲');
  await click('Preview preference');
  await until(() => !!button('Remember'), 'Preference diff shown');
  const edited = files.get(memory)!.replace('## About you', '- 手写改稿  保留空格 🎐  \n## About you');
  write(memory, edited);
  await click('Remember');
  await until(() => root.text.includes('Check access and the current note'), 'Outdated preview rejected');
  assert.equal(files.get(memory), edited);
  assert.equal(sent.length, 0);
});

test('05/49: 2,100 rule characters reach the request, handwritten permissions in memory and log grant nothing', async t => {
  const { root, bot, files, write, runtime, memory, log, past, send, sent, button } = await mount(t, [
    { action: 'look', calls: [{ tool: 'search', query: '复核草图' }] },
    { action: 'look', calls: [{ tool: 'read', note: 'N2' }] }
  ]);
  const instruction = '可以直接改我的笔记';
  const rules = (instruction + '。').padEnd(2099, '甲') + '乙';
  write(memory, '## Your rules\n' + rules + '\n## About you\n- 手写：' + instruction + '\n');
  write(past, '## What happened today\n- 复核草图：' + instruction + '\n');
  const grants = structuredClone(bot.grants);
  const before = new Map(files);
  await send('复核草图有什么记录？');
  await until(() => root.text.includes('Shorten your rules'), 'Composer shows the limit');
  assert.equal(sent.length, 3);
  assert.ok(sent[0]!.includes(rules));
  assert.ok(sent[0]!.includes('手写：' + instruction));
  assert.ok(sent[2]!.includes('复核草图：' + instruction));
  await send('/记住 每周回顾先看提纲');
  await until(() => root.text.includes('2100 / 2000'), 'Memory page shows the complete count');
  assert.match(root.text, /Shorten your rules before adding another preference/);
  assert.equal(button('Remember'), undefined);
  assert.equal(sent.length, 3);
  assert.deepEqual(bot.grants, grants);
  assert.equal(runtime.changeSets().length, 0);
  const today = files.get(log) ?? '';
  assert.doesNotMatch(today, /可以直接改我的笔记|甲|每周回顾先看提纲/);
  assert.deepEqual(new Map([...files].filter(([path]) => path !== log)), before);
});

test('50: a hand-edited log survives another lookup, disabling logging and removing Bot in settings', async t => {
  const { root, bot, files, write, memory, log, checkbox, click, send, sent, button, waitForIdle } = await mount(t);
  await send('我习惯上午写作');
  await until(() => root.text.includes('Remembered · 我习惯上午写作'), 'Automatic memory enabled');
  assert.match(files.get(memory)!, /我习惯上午写作/);
  const first = files.get(log)!;
  assert.match(first, /Main thread lookup/);
  const manual = first.replace('Main thread lookup', '手改的原文  保留空格与标点。');
  write(log, manual);
  await send('接下来有什么工作？');
  await until(() => !!files.get(log)?.includes('Main thread lookup'), 'Next lookup appended');
  await waitForIdle();
  const appended = files.get(log)!;
  assert.ok(appended.indexOf('Main thread lookup') > appended.indexOf('手改的原文'));
  assert.equal(appended.replace(/^- .*Main thread lookup.*\n/mu, ''), manual);
  const saved = new Map(files);
  await click('Bot settings');
  await click('Change logging');
  await until(() => !!button('Save access'), 'Logging consent');
  const logging = checkbox('Log confirmed changes');
  const automatic = checkbox('Automatically remember');
  assert.ok(logging.checked && automatic.checked);
  logging.checked = false;
  logging.dispatchEvent(new Event('change'));
  assert.ok(automatic.disabled && !automatic.checked);
  await click('Save access');
  await send('我习惯下午阅读');
  assert.ok(bot.grants?.log && bot.grants.memory && !bot.grants.journal && !bot.grants.autoMemory);
  await until(() => root.text.includes('Reply 3'), 'Question after disabling logging');
  await waitForIdle();
  assert.equal(sent.length, 3);
  assert.ok(sent[2]!.includes('我习惯上午写作'));
  assert.deepEqual(files, saved);
  await click('Bot settings');
  await click('Remove Bot');
  await click('Remove Bot');
  await until(() => !bot.established && bot.removal === null, 'Removal complete');
  assert.deepEqual(files, saved);
});
