import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { applyAssignment } from '../src/engine/assignment';
import type { EngineHost } from '../src/engine/types';
import { mount, until } from './fixtures/bot-task10-memory';
import { assignments } from '../src/bot/view/assignments';
import { ViewElement } from './fixtures/bot-view';
import type { ViewHost } from '../src/bot/host';

async function main(t: TestContext) {
  const f = await mount(t);
  await until(() => !!f.root.querySelectorAll('.tangrow-bot-feed').length, 'Main thread mounted');
  const feed = () => f.root.querySelectorAll('.tangrow-bot-feed')[0]!;
  const action = (label: string) => feed()?.querySelectorAll('button').find(b => b.text === label);
  return { ...f, feed, action };
}

const path = 'Work/Outline.md';
const overview = 'Work/Tasks.md';
const retention = 'Undo removes only this task and keeps the empty overview file.';

test('36 · first assignment explains the empty file in preview and both undo surfaces', async t => {
  const { bot, files, feed, action } = await main(t);
  assert.equal(files.has(overview), false);
  const card = new ViewElement();
  const ui = { setIcon() {}, language: () => 'en' } as unknown as ViewHost;
  const close = assignments(card as unknown as HTMLElement, bot, ui, key => key, 'Prepare outline');
  t.after(() => close());
  const button = (label: string) => card.querySelectorAll('button').find(b => b.text === label);
  button('None of these · Add a new task')!.click();
  await until(() => !!button('Create and start'), 'New task preview');
  assert.ok(card.text.includes(retention));
  button('Create and start')!.click();
  await until(() => !!button('Undo') && !!action('Undo'), 'Assignment detail and main receipt');
  assert.ok(card.text.includes(retention));
  assert.ok(feed().text.includes(retention));
  action('Undo')!.click();
  await until(() => !bot.delegate.list.length, 'Undo finished');
  assert.equal(files.get(overview), '');
});

for (const append of [false, true]) test('36 · main thread can reverse ' + (append ? 'a new task' : 'an added tag'), async t => {
  const { bot, write, files, action, feed, sent } = await main(t);
  write(overview, 'Heading\r\n');
  const target = append ? overview : path;
  const original = files.get(target);
  const service = bot.delegate;
  const plan = await service.preview('Prepare outline', append ? undefined : service.candidates('outline')[0]);
  assert.equal(action('Undo'), undefined);
  await plan.decide('once', []);
  assert.ok(files.get(target)?.includes('#bot'));
  await until(() => !!action('Undo'), 'Main thread offers undo for the committed assignment');
  assert.ok(feed().text.includes(target) && feed().text.includes(append ? 'Added to task overview' : '#bot'));
  assert.ok(!feed().text.includes(retention));
  const undo = action('Undo')!;
  undo.click();
  undo.click();
  await until(() => !service.busy && !service.list.length, 'Assignment reverted');
  assert.equal(files.get(target), original);
  assert.equal(action('Undo'), undefined);
  assert.equal(sent.length, 1);
});

test('36 · undoing a collection requires confirmation, then the original assignment can be undone', async t => {
  const { bot, host, files, write, action, feed, sent } = await main(t);
  const port = host.assignment!;
  const apply = port.apply;
  const engine: EngineHost = {
    processFrontMatter: async () => assert.fail(), saveRecord: async () => assert.fail(),
    allowTaskEdit: () => true, read: async key => files.get(key) ?? null,
    split: text => ({ fields: null, body: text }), serialize: (_, text) => text,
    create: async (key, text, valid) => { assert.ok(valid?.() && !files.has(key)); write(key, text); },
    replace: async (key, old, next, valid) => {
      if (!valid?.() || files.get(key) !== old) return false;
      write(key, next);
      return true;
    },
    trash: async (key, old, valid) => !!valid?.() && files.get(key) === old && files.delete(key)
  };
  port.apply = (a, d, valid) => 'output' in a ? applyAssignment(engine, a, d, valid) : apply(a, d, valid);
  const service = bot.delegate;
  const { draft } = await (await service.preview('Prepare outline', service.candidates('')[0])).decide('once', []);
  assert.ok(draft);
  const tagged = files.get(path);
  const preview = service.collection(draft);
  await preview.approve();
  const saved = preview.output.path;
  assert.ok(files.has(saved));
  // Newer backup paths containing the result name can fill all 12 @ suggestions.
  for (let i = 0; i < 12; i++) {
    write('Copy' + i + '/' + saved, 'old copy');
    write('Copy' + i + '/' + saved, 'newer copy');
  }
  assert.ok(!bot.questions.candidates(saved).includes(saved));
  service.dispatchEvent(new Event('change'));
  await setImmediate();
  await until(() => !!action('Review undo'), 'The main thread shows the filed result');
  assert.ok(feed().text.includes(saved));
  assert.equal(action('Undo'), undefined);
  action('Review undo')!.click();
  await until(() => !!action('Cancel'), 'Review the collection undo');
  // Cancellation during the local permission read also invalidates the click.
  action('Undo collection')!.click();
  action('Cancel')!.click();
  await setImmediate();
  await until(() => !service.busy, 'Cancelled collection undo settled');
  assert.ok(files.has(saved));
  action('Review undo')!.click();
  await until(() => !!action('Undo collection'), 'Confirm the collection undo');
  action('Undo collection')!.click();
  await until(() => !service.busy && !!action('Undo'), 'Can undo the earlier tag again');
  assert.equal(files.get(path), tagged);
  assert.ok(!files.has(saved));
  assert.equal(sent.length, 1);
});

test('36 · a confirmed preference survives navigation and is reversible from the main thread', async t => {
  const { files, memory, click, send, action, feed, sent, root } = await main(t);
  const original = files.get(memory);
  await send('/记住 只列三点');
  await click('Remember');
  await until(() => root.text.includes('Memory updated.'), 'Preference saved');
  await click('Back');
  await until(() => !!action('Undo latest memory change'), 'Main thread offers the existing memory undo');
  assert.match(feed().text, /只列三点/u);
  action('Undo latest memory change')!.click();
  await until(() => files.get(memory) === original, 'Original memory restored');
  assert.equal(sent.length, 0);
});

test('36 · a project association in the main thread uses the same explicit unlink confirmation', async t => {
  const { bot, files, memory, write, click, action, feed, sent } = await main(t);
  const before = files.get(memory)! + '## Project · Atlas\n- Keep this text\n';
  write(memory, before);
  const link = (await bot.memory.page())!.unconfirmed.get('Project · Atlas');
  assert.ok(link);
  assert.equal(await link.confirm(), true);
  await click('Bot settings');
  await click('Back');
  await until(() => !!action('Unlink'), 'Main thread offers unlink for the active project');
  assert.match(feed().text, /Project · Atlas/u);
  action('Unlink')!.click();
  action('Cancel')!.click();
  assert.ok((await bot.memory.page())!.disconnects.get('Project · Atlas')?.linked);
  action('Unlink')!.click();
  action('Confirm unlink')!.click();
  await until(() => !action('Unlink'), 'Project disconnected');
  assert.ok(!(await bot.memory.page())!.disconnects.has('Project · Atlas'));
  assert.equal(files.get(memory), before);
  assert.equal(sent.length, 0);
});

test('36 · a failed write with a reserved credential must not appear as a finished assignment', async t => {
  const { bot, host, files, action, feed, sent } = await main(t);
  const port = host.assignment!;
  const before = files.get(path);
  let reserved = false;
  port.retained = () => reserved;
  const apply = port.apply;
  port.apply = async (operation, destination, valid) => {
    if (operation.kind === 'verify' && !reserved) return apply(operation, destination, valid);
    if (operation.kind === 'start') reserved = true;
    throw Error('No saved task');
  };
  const plan = await bot.delegate.preview('Prepare outline', bot.delegate.candidates('')[0]);
  await assert.rejects(plan.decide('once', []));
  assert.ok(reserved && bot.delegate.list[0]?.starting);
  assert.equal(files.get(path), before);
  assert.equal(action('Undo'), undefined);
  assert.doesNotMatch(feed().text, /#bot|Saved to vault/u);
  assert.equal(sent.length, 0);
});

test('36 · a stale or retired assignment receipt cannot overwrite a later edit', async t => {
  const { bot, host, write, files, action, feed } = await main(t);
  const service = bot.delegate;
  const plan = await service.preview('Prepare outline', service.candidates('')[0]);
  await plan.decide('once', []);
  await until(() => !!action('Undo'), 'Tag saved');
  const undo = action('Undo')!;
  assert.ok(undo);
  host.assignment!.retained = () => false;
  service.dispatchEvent(new Event('change'));
  assert.ok(!action('Undo'));
  undo.click();
  const edited = '- [ ] Edited #bot';
  write(path, edited);
  host.assignment!.retained = () => true;
  service.dispatchEvent(new Event('change'));
  await until(() => !!action('Undo'), 'Tag receipt available again');
  action('Undo')!.click();
  await until(() => !service.busy && feed().text.includes('Check the task'), 'Handwritten line protected');
  assert.equal(files.get(path), edited);
});

test('36 · a manual edit keeping a dated source can be undone, but exclusion clears it immediately', async t => {
  const { bot, host, memory, files, write, feed, action } = await main(t);
  const original = files.get(memory)! + '- Previous (You said · 2026-12-26)\n';
  write(memory, original);
  const page = (await bot.memory.page())!;
  const group = page.groups.find(section => section.title === 'About you')!;
  const replacement = '- Corrected (You said · 2026-12-26)';
  await page.preview(replacement, { title: group.title, line: group.start })!.confirm();
  const refresh = () => bot.delegate.dispatchEvent(new Event('change'));
  refresh();
  await until(() => !!action('Undo latest memory change'), 'Manual edit has a receipt');
  const stale = action('Undo latest memory change')!;
  const saved = files.get(memory);
  assert.ok(feed().text.includes(replacement));
  const note = host.note;
  host.note = key => key === memory ? null : note(key);
  host.memory!.inspect = key => key === memory ? undefined : { file: null, note: note(key) };
  refresh();
  assert.ok(!feed().text.includes(replacement));
  stale.click();
  await setImmediate();
  assert.equal(files.get(memory), saved);
  delete host.memory!.inspect;
  host.note = note;
  refresh();
  await until(() => !!action('Undo latest memory change'), 'Access restored');
  action('Undo latest memory change')!.click();
  await until(() => files.get(memory) === original, 'Dated original restored');
});

test('36 · session-only links update in an already open thread without a memory file revision', async t => {
  const { bot, files, write, memory, action } = await main(t);
  const body = files.get(memory)! + '## Project · Atlas\n- Keep this text\n';
  write(memory, body);
  const refresh = () => bot.delegate.dispatchEvent(new Event('change'));
  refresh();
  await setImmediate();
  const title = 'Project · Atlas';
  assert.equal(await (await bot.memory.page())!.unconfirmed.get(title)!.confirm(), true);
  refresh();
  await until(() => !!action('Unlink'), 'New local association is visible');
  action('Unlink')!.click();
  const stale = action('Confirm unlink')!;
  assert.ok(await (await bot.memory.page())!.disconnects.get(title)!.disconnect(false));
  refresh();
  await until(() => !action('Unlink'), 'Old local association is gone');
  stale.click();
  assert.equal(files.get(memory), body);
  assert.equal((await bot.memory.page())!.disconnects.size, 0);
});

test('36 · unlink freezes the choice made at confirmation while the write is in flight', async t => {
  const { bot, write, files, memory, feed, action } = await main(t);
  write(memory, files.get(memory)! + '## Project · Atlas\n- One line\n');
  const page = (await bot.memory.page())!;
  const choices: boolean[] = [];
  let finish!: (ok: boolean) => void;
  page.disconnects.set('Project · Atlas', {
    synced: true, linked: true, restore: path, sameProject: () => true,
    disconnect: restore => { choices.push(restore); return new Promise(resolve => { finish = resolve; }); }
  });
  bot.memory.page = async () => page;
  bot.delegate.dispatchEvent(new Event('change'));
  await until(() => !!action('Unlink'), 'Association with ID');
  action('Unlink')!.click();
  const remove = feed().querySelectorAll('input')[0]! as unknown as HTMLInputElement;
  const confirm = action('Confirm unlink')!;
  confirm.click();
  confirm.click();
  assert.deepEqual(choices, [false]);
  assert.ok(remove.disabled && confirm.disabled && action('Cancel')?.disabled);
  remove.checked = true;
  remove.dispatchEvent(new Event('change'));
  finish(true);
  await until(() => feed().text.includes('Project memory unlinked.'), 'Report the original choice');
  assert.doesNotMatch(feed().text, /project note restored/u);
});

test('36 · excluding a task note hides its receipt and invalidates the earlier undo button', async t => {
  const { bot, host, files, write, action, feed } = await main(t);
  write(overview, 'Task list\n');
  await (await bot.delegate.preview('Private outline')).decide('once', []);
  await until(() => !!action('Undo'), 'New task saved');
  const saved = files.get(overview);
  const undo = action('Undo')!;
  assert.ok(undo && feed().text.includes('Private outline'));
  const note = host.note;
  host.note = key => key === overview ? { ...note(key)!, fields: { tangrow_ai: false } } : note(key);
  const index = host.index;
  host.index = () => {
    const data = index();
    return { ...data, notes: data.notes.map(n => n.path === overview ? { ...n, fields: { tangrow_ai: false } } : n) };
  };
  bot.delegate.dispatchEvent(new Event('change'));
  await until(() => !feed().text.includes('Private outline'), 'No task content after exclusion');
  undo.click();
  await setImmediate();
  assert.equal(files.get(overview), saved);
});
