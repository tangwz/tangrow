import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bot } from '../src/bot/entry';
import type { ViewHost } from '../src/bot/host';
import { assignments } from '../src/bot/view/assignments';
import { translator } from '../src/bot/view/labels';
import { fixture, until } from './fixtures/bot-task10-memory';
import { ViewElement } from './fixtures/bot-view';

function assignment(bot: Bot, path: string) {
  const row = bot.delegate.candidates('').find(task => task.path === path);
  assert.ok(row);
  const root = Object.assign(new ViewElement(), { isConnected: true });
  const view: Partial<ViewHost> = { setIcon() {} };
  const close = assignments(root as unknown as HTMLElement, bot, view as ViewHost, translator(() => 'en'), '', row);
  const waitFor = (text: string) => until(() => root.text.includes(text), text);
  async function click(label: string) {
    await waitFor(label);
    const button = root.querySelectorAll('button').find(el => el.text === label);
    assert.ok(button && !button.disabled, root.text);
    button.click();
  }
  async function answer(text: string) {
    const field = root.querySelectorAll('textarea')[0]!;
    field.value = text;
    await click('Continue with fresh access');
    await waitFor('Your answer · ' + text);
  }
  return { root, close, click, waitFor, answer };
}

test('53: a typed assignment answer follows its project to another task next day, with correction and undo', async t => {
  const f = await fixture();
  const { host, files, write } = f;
  t.after(() => f.bot.stop());
  const outline = 'Work/Atlas/Outline.md';
  const details = 'Work/Atlas/Details.md';
  const other = 'Work/Harbor/Outline.md';
  write(outline, '- [ ] Prepare the chapter outline');
  write(details, '- [ ] Expand the chapter outline');
  write(other, '- [ ] Prepare a separate outline');
  const index = host.index;
  host.index = () => {
    const tasks = [outline, details, other].map(path => ({ path, line: 0, done: false, text: files.get(path)!.slice(6) }));
    const projects = ['Atlas', 'Harbor'].map(name => ({
      name, path: 'Work/' + name, notePath: null, status: 'open', notes: [],
      tasks: tasks.filter(task => task.path.startsWith('Work/' + name + '/'))
    }));
    return { ...index(), tasks, projects };
  };

  const sent: string[] = [];
  host.request = async (_, req, dispatch) => {
    await dispatch();
    sent.push(req.messages[0]!.content);
    const ask = sent.length === 1;
    return { usage: { input: 1, output: 1 }, json: {
      action: 'finish', complete: !ask, missing: ask ? '用哪次示例？' : '',
      options: ask ? ['一月', '二月'] : [], blocks: ask ? [] : [{ text: 'Draft', evidence: [] }]
    } };
  };
  const memory = () => files.get(host.memory!.path())!;
  const log = (day: string) => files.get(host.memory!.path(day))!;
  const initial = memory();
  const first = assignment(f.bot, outline);
  await first.click('Add tag and start');
  await first.waitFor('用哪次示例？');
  await first.answer('例子用 12 月那次');
  assert.equal(sent.length, 1);
  assert.equal(memory(), initial);
  await first.click('Start');
  await first.waitFor('Remembered · 例子用 12 月那次');
  first.close();
  const saved = memory();
  const original = '例子用 12 月那次 (You said · 2026-12-26)';
  assert.equal(saved, initial + '## Project · Atlas\n- ' + original + '\n');
  const source = log(f.clock.day);
  assert.match(source, /Answered an assignment question · ([a-f0-9]{32})\n[\s\S]*Added memory · 示例 · 12 月 .* · \1$/mu);

  f.clock.day = '2026-12-27';
  const bot = f.restart();
  const unrelated = assignment(bot, other);
  await unrelated.click('Add tag and start');
  await unrelated.waitFor('Draft ready');
  unrelated.close();
  assert.match(sent[2]!, /separate outline/);
  assert.doesNotMatch(sent[2]!, /12 月/);

  const next = assignment(bot, details);
  t.after(next.close);
  await next.click('Add tag and start');
  await next.waitFor('Draft ready');
  assert.match(sent[3]!, /Expand the chapter outline/);
  assert.ok(sent[3]!.includes('Project · Atlas\n- ' + original));
  await next.answer('例子换成 11 月那次');
  assert.equal(sent.length, 4);
  assert.equal(memory(), saved);
  await next.click('Start');
  await next.waitFor('Remembered · 例子换成 11 月那次');
  assert.equal(memory(), saved.replace(original, '例子换成 11 月那次 (You said · 2026-12-27)'));
  assert.match(log(f.clock.day), /Replaced memory · 示例 · 11 月 · Previously: 示例 · 12 月/);

  // Both the task tag and the memory receipt can offer Undo. Choose the latter.
  const card = next.root.querySelectorAll('.tangrow-bot-card').find(el => el.text.includes('Remembered'));
  assert.ok(card && card.text.includes('Previously') && card.text.includes(original));
  const undo = card.querySelectorAll('button').find(el => el.text === 'Undo');
  assert.ok(undo && !undo.disabled);
  undo.click();
  await next.waitFor('Memory change undone.');
  assert.equal(memory(), saved);
  assert.equal(log('2026-12-26'), source);
  assert.match(log(f.clock.day), /Undid recorded memory · 示例 · 11 月/);
  assert.match(files.get(details)!, /#bot/);
  assert.equal(sent.length, 5);
});
