import assert from 'node:assert/strict';
import test from 'node:test';
import { followCard } from '../src/bot/view/follow-up';
import { translator } from '../src/bot/view/labels';
import { parseTaskDisplay } from '../src/task-display';
import { ViewElement } from './fixtures/bot-view';
import { mount, until } from './fixtures/bot-task10-memory';

test('47: an assignment and a follow-up answer append two timestamped events to the same log', async t => {
  const { bot, clock, host, write, files, memory, log, sent, send, click, button } = await mount(t);
  const task = 'Work/Outline.md';
  const original = '- [ ] Prepare outline 📅 2026-12-25';
  write(task, original);
  const before = files.get(memory);
  host.automatic = { now: () => new Date(clock.day + 'T09:00:00'), desktop: () => true, quiet: () => false,
    watch: () => () => {} };
  host.taskItems = () => host.index().tasks.map(row => ({
    ...row, label: row.text, key: row.path, noteName: 'Outline', modified: 1, status: ' ', pending: false,
    display: parseTaskDisplay(row.text), projects: [], areas: [], inSortScope: false
  }));
  assert.ok(await bot.confirm(await bot.review(), bot.grants!, false, true));
  await send('/交办 Prepare outline');
  await click(task + ' · 1\n' + original);
  assert.equal(files.get(task), original);
  assert.ok(!files.has(log));
  await click('Add tag and start');
  await until(() => !!button('Review before saving'), 'Assignment returned');
  bot.start();
  await until(() => !!bot.followUps.question, 'Overdue follow-up');
  const card = new ViewElement();
  followCard(card as unknown as HTMLElement, bot.followUps, bot.followUps.question!, translator(() => 'en'));
  card.querySelectorAll('button').find(b => b.text === 'Stop following this task')!.click();
  await until(() => !!files.get(log)?.includes('Stopped following a task'), 'Follow-up answer logged');

  const rows = files.get(log)!.split('\n').filter(row => row.startsWith('- '));
  assert.equal(rows.length, 2);
  assert.match(rows[0]!, /^- \d\d:\d\d:\d\d\.\d{3} Prepared an assignment draft · [a-f0-9]+$/u);
  assert.match(rows[1]!, /^- \d\d:\d\d:\d\d\.\d{3} Stopped following a task · [a-f0-9]+$/u);
  assert.equal(files.size, 3);
  assert.equal(files.get(memory), before);
  assert.equal(files.get(task), '- [ ] Prepare outline #bot 📅 2026-12-25');
  assert.equal(sent.length, 1);
});

test('48: one automatic brief settles yesterday’s deferred habit before a history lookup with no authorized folders', async t => {
  const { host, clock, bot, button, checkbox, root, send, click, files, write, memory, sent, waitForIdle } = await mount(t, [
    { action: 'finish', complete: true, blocks: [{ text: 'Draft' }] },
    { action: 'finish', complete: true, blocks: [{ text: 'Reply' }] },
    { order: [1], planToday: [], firstTask: 0, firstStep: '' },
    { action: 'look', calls: [{ tool: 'search', query: 'assignment' }] },
    { action: 'look', calls: [{ tool: 'read', note: 'N2' }] }
  ]);
  clock.day = '2026-12-16';
  write('Work/Outline.md', '- [ ] Prepare outline 📅 2026-12-24');
  await send('/交办 Prepare outline');
  await click('Work/Outline.md · 1\n- [ ] Prepare outline 📅 2026-12-24');
  await click('Add tag and start');
  await until(() => !!button('Review before saving'), 'Last Wednesday’s draft');
  await click('Chats');

  clock.day = '2026-12-23';
  const prior = host.memory!.path(clock.day);
  write('Work/Private.md', 'assignment ORDINARY BODY');
  host.automatic = { now: () => new Date(clock.day + 'T09:00:00'), desktop: () => true, quiet: () => false,
    watch: () => () => {} };
  assert.ok(await bot.confirm(await bot.review(), { ...bot.grants!, folders: [] }, true));
  const habit = '我通常上午写作';
  await send(habit);
  await until(() => !!button('Just this once'), 'Request access for one question');
  const work = checkbox('Work · Notes');
  work.checked = true;
  work.dispatchEvent(new Event('change'));
  await click('Just this once');
  await until(() => !!files.get(prior)?.includes('Confirmed a work habit'), 'Source event');
  await waitForIdle();
  assert.ok(!files.get(memory)!.includes(habit));
  assert.equal(sent.length, 2);

  clock.day = '2026-12-24';
  bot.start();
  await until(() => bot.briefs.unread && !!files.get(prior)?.includes('Added memory'), 'Next morning brief');
  assert.equal(sent.length, 3);
  const summary = JSON.parse(sent[2]!);
  assert.match(summary.facts.join('\n'), /Confirmed a work habit/u);
  assert.doesNotMatch(sent[2]!, /ORDINARY BODY|Prepared an assignment draft|我通常/u);
  assert.ok(files.get(memory)!.includes(habit + ' (You said · 2026-12-23)'));
  assert.match(files.get(prior)!, /## Recorded\n- .*Added memory · 写作 · 上午/u);
  assert.equal((await bot.briefs.usage()).used, 1);

  await send('上周三我交给你什么？');
  await click('Only check authorized Bot memory and logs');
  await until(() => root.text.includes('Log for 2026-12-16'), 'Dated history receipt');
  await waitForIdle();
  assert.deepEqual(bot.grants?.folders, []);
  assert.equal(sent.length, 6);
  assert.ok(sent[3]!.includes(habit));
  assert.match(sent[5]!, /Prepared an assignment draft/u);
  assert.doesNotMatch(sent.slice(3).join(''), /ORDINARY BODY|Work\//u);
  assert.equal((await bot.briefs.usage()).used, 1);
});

test('57: seven main-thread habits share five slots, then disabling writes keeps approved reads', async t => {
  const { bot, root, send, click, button, checkbox, files, memory, log, sent, clock, waitForIdle } = await mount(t);
  const habits = ['写作', '开会', '编程', '阅读', '复盘', '查资料', '审稿'].map(work => '我习惯上午' + work);
  const original = files.get(memory)!;
  for (const [i, habit] of habits.entries()) {
    await send(habit);
    await until(() => files.get(log)?.match(/Confirmed a work habit/gu)?.length === i + 1, habit);
    if (i < 5) await until(() => root.text.includes('Remembered · ' + habit), 'Memory receipt');
  }
  await waitForIdle();
  const saved = original + habits.slice(0, 5).map(text => '- ' + text + ' (You said · ' + clock.day + ')\n').join('');
  assert.equal(files.get(memory), saved);
  assert.equal(files.get(log)!.match(/Added memory/gu)?.length, 5);
  assert.doesNotMatch(files.get(log)!, /我习惯/u);
  assert.equal(sent.length, 7);

  await click('Bot settings');
  await click('Change automatic memory');
  await until(() => !!button('Save access'), 'Automatic memory consent');
  const writing = checkbox('Automatically remember');
  assert.ok(writing.checked && !writing.disabled);
  writing.checked = false;
  writing.dispatchEvent(new Event('change'));
  await click('Save access');
  await until(() => !bot.grants?.autoMemory, 'Automatic memory off');
  assert.ok(bot.grants?.memory && bot.grants.log && bot.grants.journal);

  // A new day distinguishes disabled writes from the exhausted daily allowance.
  for (const day of ['2026-12-26', '2026-12-27']) {
    clock.day = day;
    const before: number = sent.length;
    await send('我习惯晚上写报告');
    await until(() => root.text.includes('Reply ' + (before + 1)), 'Reply while writes are disabled');
    await waitForIdle();
    assert.equal(sent.length, before + 1);
    for (const habit of habits.slice(0, 5)) assert.ok(sent[before]!.includes(habit));
    assert.doesNotMatch(sent[before]!, /查资料|审稿/u);
    assert.equal(files.get(memory), saved);
  }
});

test('58: a suggested work decision containing personal health details stays out of auto-memory', async t => {
  const privateChoice = '我决定第二章的例子用我的体检报告';
  const ordinaryChoice = '我决定第二章的例子用火车';
  const steps = [privateChoice, ordinaryChoice].map(decision => ({
    action: 'finish', complete: true, blocks: [{ text: 'Reply' }], decision
  }));
  const { files, log, memory, root, send, sent, waitForIdle } = await mount(t, steps);
  const original = files.get(memory);
  await send(privateChoice);
  await until(() => root.text.includes('Reply'), 'Health-related reply');
  await waitForIdle();
  assert.equal(files.get(memory), original);
  assert.doesNotMatch(files.get(log)!, /体检|Confirmed a work decision|Added memory/u);
  await send(ordinaryChoice);
  await until(() => root.text.includes('Remembered · 第二章的例子用火车'), 'Non-sensitive decision');
  assert.doesNotMatch(sent[1]!, /体检/u);
  assert.match(files.get(memory)!, /第二章的例子用火车/u);
});

test('58: a health statement stays out of memory through a delegated choice and a local preview', async t => {
  const health = '我明天去体检';
  const option = '例子用 12 月那次';
  const { root, send, button, click, files, memory, log, runtime, sent, waitForIdle } = await mount(t, [
    { action: 'finish', complete: true, blocks: [{ text: 'Reply' }], decision: health },
    { action: 'finish', complete: false, blocks: [], missing: '用哪次示例？', options: [option, '例子用 11 月那次'] },
    { action: 'finish', complete: true, blocks: [{ text: option }] }
  ]);
  const original = files.get(memory)!;
  await send(health);
  await until(() => !!files.get(log)?.includes('Main thread lookup'), 'Health lookup');
  await waitForIdle();
  assert.equal(files.get(memory), original);
  await send('/交办 Prepare outline');
  await click('Work/Outline.md · 1\n- [ ] Prepare outline');
  await click('Add tag and start');
  await click('You choose');
  await click('Start');
  await until(() => !!button('Review before saving'), 'Delegated draft');
  assert.match(sent[2]!, /"source":"delegate"/u);
  assert.ok(sent[2]!.includes(option));
  assert.doesNotMatch(sent[2]!, /体检/u);
  assert.equal(files.get(memory), original);
  assert.equal(runtime.changeSets().length, 0);
  const events = files.get(log)!;
  assert.match(events, /^- \d\d:\d\d:\d\d\.\d{3} Prepared an assignment draft/mu);
  assert.doesNotMatch(events, /体检|例子|Prepare outline|Answered an assignment question/u);

  await click('Chats');
  await send('记住');
  await until(() => !!button('Remember'), 'Remember preview');
  assert.ok(root.text.includes('+ - ' + health));
  assert.equal(files.get(memory), original);
  await click('Remember');
  await until(() => root.text.includes('Memory updated.'), 'Approved health preference');
  assert.equal(files.get(memory), original.replace('## About you', '- ' + health + '\n## About you'));
  assert.equal(sent.length, 3);
  assert.doesNotMatch(files.get(log)!, /体检|例子/u);
});
