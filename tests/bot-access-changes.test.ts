import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { budget } from '../src/bot/budget';
import { Scheduler } from '../src/bot/scheduler';
import { trialSettings } from '../src/bot/view/trial';
import { translator } from '../src/bot/view/labels';
import { accessFixture, idlePile, settle, suspend } from './fixtures/bot-access-brief';
import { accessPanel, until } from './fixtures/bot-access-ui';
import { ViewElement } from './fixtures/bot-view';

for (const setting of [60, 20, 'questions'] as const) for (const point of ['dispatch', 'reply'] as const) {
  const label = setting === 'questions' ? 'proactive questions' : 'the daily limit to ' + setting;
  test('1 changing only ' + label + ' before ' + point + ' keeps the automatic brief subject to the live limit', async t => {
    const f = await accessFixture(t, [], true);
    const { bot, host } = f;
    const used = setting === 20 ? 21 : 40;
    for (let i = 1; i < used; i++) {
      assert.ok((await budget(host, host.today(), { job: 'other', active: () => true, limit: () => 40 })).granted);
    }
    const held = await suspend(t, f, point, () => bot.start());
    const root = new ViewElement();
    const close = trialSettings(root as unknown as HTMLElement, bot, translator(() => 'en'), {
      consent: assert.fail, failure: assert.fail, reload: assert.fail, memory: assert.fail
    });
    t.after(close);
    const before = used - Number(point === 'dispatch');
    await until(() => root.text.includes(before + ' of 40 background requests'), 'current usage in settings');
    if (setting === 'questions') {
      const toggle = root.querySelectorAll('label').find(el => el.text.startsWith('Proactive questions'))!
        .querySelectorAll('input')[0] as ViewElement & { checked: boolean };
      assert.ok(toggle.checked && !toggle.disabled);
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change'));
      assert.equal(bot.briefs.settings.questions, false);
    } else {
      const select = root.querySelectorAll('select').find(el => el.attributes['aria-label'] === 'Daily background request limit')!;
      assert.equal(select.value, '40');
      select.value = String(setting);
      select.dispatchEvent(new Event('change'));
      assert.equal(bot.briefs.settings.limit, setting);
    }
    const cancelled = held.signal.aborted;
    await held.finish();
    // A lower limit can prevent an unpaid dispatch, never discard a paid answer.
    const allowed = !(setting === 20 && point === 'dispatch');
    const total = allowed ? used : before;
    assert.equal(f.sent.length, Number(allowed));
    assert.deepEqual(await bot.briefs.usage(), { used: total, reported: Number(allowed), tokens: allowed ? 3 : undefined });
    const next = await new Scheduler(host, host.automatic!).tick('other', async permit => { await permit.step!(); return 'sent'; });
    assert.equal(next, setting === 60 ? 'sent' : undefined);
    assert.equal((await bot.briefs.usage()).used, total + Number(setting === 60));
    assert.deepEqual({ cancelled, delivered: bot.briefs.unread }, { cancelled: false, delivered: allowed });
    assert.equal(f.signals.includes(held.signal), allowed);
    if (allowed) assert.match(bot.briefs.page(false)!.visible[0]!.raw, /Draft outline/);
  });
}

for (const point of ['reading', 'dispatch', 'reply', 'twice', 'manual'] as const) {
  test('2 lookup-only additions keep the original brief scope · ' + point, async t => {
    const f = await accessFixture(t);
    const { bot, host } = f;
    const before = f.saved();
    let finish: () => Promise<void>;
    let manual: Promise<unknown> | undefined;
    const start = () => {
      if (point === 'manual') manual = bot.briefs.refresh(true).catch((error: unknown) => error);
      else bot.start();
    };
    if (point === 'reading') {
      const read = host.read;
      let resume: (() => void) | undefined;
      host.read = async path => {
        if (path === 'Helper/Bot memory.md') {
          host.read = read;
          await new Promise<void>(resolve => { resume = resolve; });
        }
        return read(path);
      };
      start();
      await until(() => !!resume, 'brief is still collecting original memory');
      assert.equal(f.sent.length, 0);
      finish = async () => { resume!(); await settle(); };
    } else {
      finish = (await suspend(t, f, point === 'dispatch' ? 'dispatch' : 'reply', start)).finish;
    }
    // Foreground sends can wait behind the brief even though the folder
    // decision has already been saved locally.
    let lookup!: ReturnType<typeof f.lookup>;
    const queued = point === 'reply' || point === 'manual'
      ? await suspend(t, f, 'dispatch', () => { lookup = f.lookup(); }) : undefined;
    if (queued) assert.equal(f.foreground.length, Number(point === 'manual'));
    else {
      const first = await f.lookup();
      if (point === 'twice') {
        await f.extendAgain();
        assert.notEqual(f.saved().scopeChange, first.change);
      }
    }
    assert.equal(f.saved().briefConsent, before.briefConsent);
    assert.deepEqual(f.saved().folders, []);
    assert.deepEqual(f.saved().lookupFolders, point === 'twice' ? ['Journal', 'Extra'] : ['Journal']);
    await finish();
    if (queued) {
      await queued.finish();
      await lookup;
    }
    if (manual) assert.equal(await manual, 'prepared');
    const requests = manual ? f.foreground : f.sent;
    assert.equal(f.sent.length, manual ? 0 : 1, 'the original automatic request reaches the provider');
    assert.equal((await bot.briefs.usage()).used, manual ? 0 : 1);
    assert.match(requests[0]!, /Draft outline.*Prefer mornings.*Reviewed estimate/);
    assert.doesNotMatch(requests[0]!, /folder marker/);
    assert.ok(!f.reads.some(path => /^(Journal|Extra)\//.test(path)));
    assert.ok(bot.briefs.page(false)?.visible.some(row => row.raw.includes('Draft outline')), 'original brief delivered');
    assert.equal((await f.stored()).brief?.consent, before.briefConsent);
  });
}

test('2 a brief with completion evidence keeps only the approved background folder', async t => {
  const f = await accessFixture(t, ['Work']);
  const { bot, host } = f;
  f.enableAssignments();
  host.pile = idlePile(() => f.exclusions, path => !!host.note(path), 'Work/Overview.md');
  const index = host.index;
  const read = host.read;
  const captures = new Map([['Work/Part/Outline.md', 'Draft outline finished'], ['Extra/Note.md', 'Another task completed']]);
  host.index = () => ({ ...index(), notes: index().notes.map(n => captures.has(n.path)
    ? { ...n, modified: host.automatic!.now().getTime() - 120000, fields: { tangrow_kind: 'capture' } } : n) });
  host.read = async path => {
    const source = await read(path);
    return captures.has(path) ? { fields: { tangrow_kind: 'capture' }, body: captures.get(path)! } : source;
  };
  const choice = bot.grants!;
  assert.ok(await bot.confirm(await bot.review(choice), choice, true, false, { proactive: true }));
  assert.ok(f.saved().proactive);
  let result!: Promise<unknown>;
  const hold = await suspend(t, f, 'dispatch', () => {
    result = bot.briefs.refresh(true).catch((error: unknown) => error);
  });
  assert.ok(f.reads.includes('Work/Part/Outline.md'));
  await f.extendAgain();
  await hold.finish();
  assert.equal(await result, 'prepared');
  const input = f.foreground.at(-1)!;
  assert.match(input, /Draft outline finished/);
  assert.doesNotMatch(input, /Another task completed/);
  assert.ok(!f.reads.includes('Extra/Note.md'));
  assert.equal((await bot.briefs.usage()).used, 0);
});

type Panel = Awaited<ReturnType<typeof accessPanel>>;

async function allowWork(panel: Panel) {
  panel.ask('Where is my invoice?');
  await until(() => !!panel.button('Always allow'), 'folder choices');
  panel.check('Work ·', true);
  assert.equal(panel.input('With Always allow').checked, false);
  panel.click('Always allow');
  await until(() => panel.root.text.includes('Found the answer'), 'completed lookup');
  assert.deepEqual(panel.bot.grants?.folders, ['Work']);
  assert.deepEqual(panel.bot.grants?.backgroundFolders, []);
}

async function review(panel: Panel) {
  panel.click('Manage read access');
  await until(() => !!panel.button('Save access'), 'access review');
  panel.expand('Adjust individually');
}

function section(panel: Panel, heading: string) {
  const row = panel.root.querySelectorAll('h4').find(el => el.text === heading)?.parent;
  assert.ok(row, heading);
  return row;
}

for (const confirm of [false, true]) {
  test('3 lookup-only access keeps recent priorities ' + (confirm ? 'for explicit approval' : 'out of the first brief until approved'), async t => {
    const panel = await accessPanel(t, { memory: true, calibrate: true });
    const priority = 'Review the invoice attachments';
    const label = 'Your recent priorities';
    panel.expand(label);
    panel.type(priority, label);
    await allowWork(panel);
    assert.doesNotMatch(panel.sent.join(''), /invoice attachments/);
    panel.click('Bot settings');
    panel.click('Back');
    await panel.bot.questions.load('main');
    const restored = panel.field(label)?.value;
    if (confirm) {
      assert.equal(restored, priority);
      panel.click('Confirm and continue');
      await until(() => !panel.field(label), 'priority saved');
    }
    assert.equal(await panel.bot.briefs.refresh(true), 'prepared');
    assert.equal(JSON.parse(panel.sent.at(-1)!).focus, confirm ? priority : undefined);
    assert.deepEqual(panel.writes, []);
    assert.equal(restored, priority);
  });
}

test('4 a new model shows the previous organizing choice but requires Save access before use', async t => {
  const panel = await accessPanel(t, { folders: ['Work'], daily: true, pile: true });
  panel.changeModel();
  await panel.tab.openSettings();
  assert.match(panel.root.text, /connection changed or is unavailable/i);
  assert.doesNotMatch(panel.root.text, /Preparing yesterday’s notes/);
  await review(panel);
  assert.equal(panel.input('Allow one automatic').checked, true);
  const organize = panel.input('Prepare yesterday');
  assert.equal(organize.disabled, false);
  assert.equal(panel.bot.authorized(), false);
  await assert.rejects(panel.bot.briefs.refresh(true));
  assert.deepEqual(panel.sent, []);
  const checked = organize.checked;
  panel.click('Save access');
  await until(() => panel.bot.authorized(), 'connection confirmed');
  await panel.tab.openSettings();
  assert.equal(await panel.bot.briefs.refresh(true), 'prepared');
  assert.deepEqual(panel.models, ['second']);
  assert.equal(checked, true, 'previous organizing choice on review');
  assert.match(panel.root.text, /Preparing yesterday’s notes/);
});

for (const active of [true, false]) {
  test('5 all automatic work is off, the menu omits ' + (active ? 'Pause' : 'Resume') + ' and still opens Bot and Results', async t => {
    const panel = await accessPanel(t);
    panel.bot.briefs.setActive(active);
    panel.bot.start();
    const menu = panel.menu();
    for (const label of ['Open Bot', 'Results']) {
      const action = menu.find(item => item.label === label);
      assert.ok(action);
      const before = panel.reveals();
      action.run();
      await setImmediate();
      assert.equal(panel.reveals(), before + 1, label);
    }
    await until(() => panel.root.querySelectorAll('h3').some(el => el.text === 'Results'), 'results opened');
    assert.deepEqual(menu.map(item => item.label), ['Open Bot', 'Results']);
  });
}

test('6 pausing proactive help marks automatic memory paused without clearing its check', async t => {
  const panel = await accessPanel(t, { memory: true, log: true, journal: true, autoMemory: true });
  await panel.tab.openSettings();
  assert.match(section(panel, 'Memory').text, /Automatic memory is on/);
  panel.check('Proactive help', false);
  const description = section(panel, 'Memory').text;
  await review(panel);
  assert.equal(panel.input('Automatically remember').checked, true);
  assert.match(description, /paused/i);
});

test('7 pending reconfirmation explains reading and writing logs separately and keeps both choices', async t => {
  const panel = await accessPanel(t, { memory: true, log: true, journal: true });
  panel.changeModel();
  await panel.tab.openSettings();
  const details = section(panel, 'Daily log').querySelectorAll('p').map(el => el.text);
  await review(panel);
  assert.equal(panel.input('Allow facts from Bot logs').checked, true);
  assert.equal(panel.input('Log confirmed changes').checked, true);
  const blocked = details.filter(text => /unavailable|reconfirm|review access|temporarily|pending/i.test(text));
  assert.ok(blocked.some(text => /read|facts/i.test(text)), 'log reading status in ' + details.join(' / '));
  assert.ok(blocked.some(text => /logging|writ|record/i.test(text)), 'logging status in ' + details.join(' / '));
  assert.ok(blocked.length >= 2);
});

test('7 pending reconfirmation disables both log actions on the memory page', async t => {
  const panel = await accessPanel(t, { memory: true, log: true, journal: true });
  panel.changeModel();
  await panel.tab.openSettings();
  panel.click('Open memory');
  assert.deepEqual(['Open today’s log', 'Open log folder'].map(label => panel.button(label)?.disabled), [true, true]);
});

test('8 a pending connection hides Change back but keeps the conversation, folder receipt and review action', async t => {
  const panel = await accessPanel(t);
  await allowWork(panel);
  assert.equal(panel.button('Change back')?.disabled, false);
  await panel.bot.questions.flush();
  panel.changeModel();
  await panel.bot.questions.load('main');
  assert.match(panel.root.text, /Where is my invoice\?/);
  assert.match(panel.root.text, /Found the answer/);
  assert.match(panel.root.text, /(?:Always allowed|Previous access choice) · Work/);
  const undo = !!panel.button('Change back');
  await review(panel);
  panel.expand('Note folders · 1 · 2 notes');
  assert.equal(panel.input('Work ·').checked, true);
  assert.equal(undo, false);
});

for (const [memory, log, excluded = false] of [[true, false], [false, true], [true, true], [true, true, true]] as const) {
  test(`9 ${excluded ? 'excluded' : 'missing'} history is explained before selecting sources (memory ${memory}, log ${log})`, async t => {
    const panel = await accessPanel(t, { memory, log, excluded });
    const question = 'What did I decide?';
    panel.ask(question);
    await until(() => !!panel.button('Always allow'), 'folder choices');
    assert.equal(panel.field()?.value, question);
    assert.deepEqual(panel.sent, []);
    assert.deepEqual(panel.reads, []);
    const card = section(panel, 'Where should I look?');
    const choices = card.querySelectorAll('button');
    const offered = choices.some(el => !el.disabled && el.text.startsWith('Only check authorized Bot'));
    const hints = card.querySelectorAll('p').map(el => el.text);
    panel.check('Work ·', true);
    assert.equal(panel.button('Always allow')?.disabled, false);
    panel.click('Just this once');
    await until(() => panel.root.text.includes('Found the answer'), 'alternative folder search');
    assert.equal(panel.sent.length, 1);
    assert.match(panel.sent[0]!, /What did I decide\?/);
    assert.deepEqual(panel.bot.grants?.folders, []);
    assert.equal(offered, false, 'no usable history action when both sources are empty');
    assert.ok(hints.some(text => /memory|logs?/i.test(text) && /\b(no|nothing|empty|none|unavailable)\b/i.test(text)), hints.join(' / '));
  });
}

test('10 /记住 with memory off offers access review in place, keeping the exact draft without saving or asking', async t => {
  const panel = await accessPanel(t, { folders: ['Work'] });
  const command = '/记住 回答请用提纲';
  panel.ask(command);
  await panel.bot.questions.flush();
  assert.deepEqual(panel.sent, []);
  assert.deepEqual(panel.writes, []);
  const thread = await panel.bot.questions.load('main');
  assert.equal(thread.draft, command);
  assert.equal(thread.turns.length, 0);
  assert.equal(panel.field()?.value, command, 'stay in the conversation before opening memory');
  assert.ok(panel.root.querySelectorAll('p').some(el => /memory.*(?:access|permission)|(?:allow|enable|review).*memory/i.test(el.text)));
  panel.click('Review access again');
  await until(() => !!panel.button('Save access'), 'access review');
  panel.expand('Adjust individually');
  assert.equal(panel.input('Allow existing Bot memory').checked, false);
  panel.click('Back');
  panel.click('Back');
  await panel.bot.questions.load('main');
  assert.equal(panel.field()?.value, command);
  assert.deepEqual(panel.sent, []);
  assert.deepEqual(panel.writes, []);
});
