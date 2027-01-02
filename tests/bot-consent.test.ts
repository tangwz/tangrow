import assert from 'node:assert/strict';
import test from 'node:test';
import { createBot } from '../src/bot/entry';
import { flomoFingerprint } from '../src/flomo';
import type { BotHost } from '../src/bot/host';
import { consent } from '../src/bot/view/consent';
import { translator } from '../src/bot/view/labels';
import { ViewElement } from './fixtures/bot-view';
import { IDBFactory } from 'fake-indexeddb';

function trial() {
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  let requests = 0;
  const host: BotHost = {
    ownerTrial: true, today: () => '2026-12-28', vaultId: () => 'isolated',
    databases: () => db,
    connections: () => [{ id: 'fixture', label: 'Local', recipient: 'offline', model: 'stub', isDefault: true }],
    loadLocal: key => structuredClone(local.get(key)),
    saveLocal: (key, value) => local.set(key, structuredClone(value)),
    automatic: { now: () => new Date(2026, 11, 28, 9), desktop: () => true, quiet: () => false, watch: () => () => {} },
    assignment: {} as NonNullable<BotHost['assignment']>, pile: {} as NonNullable<BotHost['pile']>,
    index: () => ({ ready: true, notes: [{ path: 'Work/A.md', modified: 1 }, { path: 'New/B.md', modified: 2 }],
      tasks: [], projects: [], laterTag: 'later', exclusions: {}, original: () => undefined }),
    note: () => ({ exclusions: {} }), read: async () => null, request: async () => { requests++; return assert.fail(); }
  };
  const bot = createBot(host)!;
  async function open(settings: () => void = assert.fail) {
    const root = new ViewElement();
    let review = await bot.review();
    let confirm: Promise<boolean> | undefined;
    consent(root as unknown as HTMLElement, translator(() => 'en'), review, bot.grants, {
      customAddressChanged: bot.customAddressChanged(review),
      automatic: bot.briefs.consentChoice, follow: bot.followUps.choice, pile: bot.piles.choice,
      work: bot.proactive.choices, limit: 20,
      recheck: async (scope, show) => { review = await bot.review(scope); show(review); },
      cancel: () => bot.cancel(review), settings, refresh: assert.fail,
      submit: async (grants, automatic, follow, pile, work) => { confirm = bot.confirm(review, grants, automatic, follow, { pile, ...work }); }
    });
    const input = (label: string) => {
      const item = root.querySelectorAll('label').find(el => el.text.startsWith(label));
      assert.ok(item, label);
      return item.querySelectorAll('input')[0]! as unknown as HTMLInputElement;
    };
    const check = (label: string, checked = true) => {
      const el = input(label);
      assert.equal(el.disabled, false);
      el.checked = checked;
      el.dispatchEvent(new Event('change'));
    };
    const save = async () => {
      root.querySelectorAll('button').find(el => el.text === (bot.established ? 'Save access' : 'Agree and set up'))!.click();
      assert.ok(await confirm);
    };
    return { root, input, check, save };
  }
  return { host, bot, local, open, requests: () => requests };
}

test('same-host custom address changes offer a private settings check before saving access', async () => {
  const { host, open, requests, bot } = trial();
  const origin = 'https://example.invalid:8443';
  const custom = { id: 'custom', label: 'Custom · stub · ' + origin, model: 'stub',
    recipient: flomoFingerprint(origin + '/a/v1'), isDefault: true };
  const other = host.connections()[0]!;
  host.connections = () => [custom, { ...other, isDefault: false }];
  const warning = /custom API base URL has changed/;
  const first = await open();
  assert.doesNotMatch(first.root.text, warning);
  await first.save();
  custom.model = 'another';
  assert.doesNotMatch((await open()).root.text, warning);
  custom.model = 'stub';
  custom.recipient = flomoFingerprint(origin + '/b/v1');
  let opened = 0;
  const { root, save } = await open(() => { opened++; });
  assert.match(root.text, warning);
  assert.ok(!root.text.includes(custom.recipient));
  root.querySelectorAll('button').find(el => el.text === 'Connection settings')!.click();
  assert.equal(opened, 1);
  assert.equal(bot.authorized(), false);
  const select = root.querySelectorAll('select')[0]!;
  select.value = other.id;
  select.dispatchEvent(new Event('change'));
  assert.doesNotMatch(root.text, warning);
  select.value = custom.id;
  select.dispatchEvent(new Event('change'));
  assert.match(root.text, warning);
  await save();
  assert.doesNotMatch((await open()).root.text, warning);
  assert.equal(requests(), 0);
});

test('daily help is opt-in, scope previews precede setup and the four-way choice is individually adjustable', async () => {
  const { bot, open, local, requests } = trial();
  const { root, input, check, save } = await open();
  assert.equal(input('Help me every day').checked, false);
  assert.match(root.text, /20 background requests/);
  for (const label of ['Task lines', 'Active projects', 'Memory', 'Log facts', 'Adjust individually']) {
    const summary = root.querySelectorAll('summary').find(el => el.text.startsWith(label));
    assert.equal(summary?.parent?.tag, 'details', label);
  }
  check('Work ·');
  check('Help me every day');
  for (const label of ['Allow one automatic', 'Check tasks locally', 'Prepare yesterday', 'Let the brief select']) assert.ok(input(label).checked, label);
  for (const label of ['Start tasks', 'Automatically remember', 'Log confirmed changes']) assert.equal(input(label).checked, false);
  check('Prepare yesterday', false);
  assert.equal(input('Help me every day').indeterminate, true);
  assert.equal(local.size, 0);
  assert.equal(requests(), 0);
  await save();
  const again = await open();
  assert.equal(again.input('Work ·').checked, true);
  assert.equal(again.input('Prepare yesterday').checked, false);
  assert.equal(again.input('Allow one automatic').checked, true);
  assert.equal(again.input('Let the brief select').checked, true);
  assert.equal(again.input('Check tasks locally').checked, true);
  assert.equal(again.input('Start tasks').checked, false);
  assert.equal(again.input('Help me every day').indeterminate, true);
  again.check('Help me every day', false);
  await again.save();
  assert.equal(bot.followUps.choice, false);
  assert.equal(bot.briefs.consentChoice, false);
  assert.equal(bot.piles.choice, false);
  assert.equal(bot.proactive.choices?.proactive, false);
  assert.equal(requests(), 0);
});

test('saving unchanged access never promotes a foreground-only folder, including after consent is reopened', async () => {
  const { bot, open } = trial();
  assert.ok(await bot.confirm(await bot.review(), {
    connection: 'fixture', folders: ['Work', 'New'], backgroundFolders: ['Work'], memory: false, log: false
  }, true, true, { pile: true, proactive: true }));
  const form = await open();
  assert.equal(form.input('New ·').checked, true);
  assert.equal(form.input('Background · New').checked, false);
  await form.save();
  assert.deepEqual(bot.grants?.backgroundFolders, ['Work']);
  const next = await open();
  next.check('Background · New');
  await next.save();
  assert.equal(bot.grants?.backgroundFolders, undefined);
  assert.deepEqual(bot.grants?.folders, ['Work', 'New']);
});

test('an unchecked daily bundle creates no worker grants, even with folders, and no folder means no pile or preparation', async () => {
  for (const enabled of [false, true]) {
    const { bot, open, requests } = trial();
    const { input, check, save } = await open();
    check(enabled ? 'Help me every day' : 'Work ·');
    if (enabled) {
      assert.equal(input('Prepare yesterday').disabled, true);
      assert.equal(input('Let the brief select').disabled, true);
    }
    await save();
    assert.equal(bot.followUps.choice, enabled);
    assert.equal(bot.briefs.consentChoice, enabled);
    assert.equal(bot.piles.choice, false);
    assert.deepEqual(bot.proactive.choices, { proactive: false, autoTag: false });
    assert.equal(requests(), 0);
  }
});

test('a disabled individual choice survives an empty scope between two folder choices', async () => {
  const { bot, open } = trial();
  const { input, check, save } = await open();
  check('Work ·');
  check('Help me every day');
  check('Prepare yesterday', false);
  check('Work ·', false);
  check('New ·');
  assert.equal(input('Prepare yesterday').checked, false);
  assert.equal(input('Let the brief select').checked, true);
  await save();
  assert.equal(bot.piles.choice, false);
  assert.equal(bot.proactive.choices?.proactive, true);
});

test('an excluded subfolder is dropped, never widened to its parent, when revoking another permission', async () => {
  for (const narrow of ['backgroundFolders', 'organizingFolders']) {
    const { host, bot, open } = trial();
    const index = host.index;
    host.index = () => ({ ...index(), notes: [...index().notes, { path: 'Work/Part/C.md', modified: 3 }] });
    assert.ok(await bot.confirm(await bot.review(), {
      connection: 'fixture', folders: ['Work'], [narrow]: ['Work/Part'], memory: true, log: false
    }, true, true, { pile: true, proactive: true }));
    host.index = index;
    const { check, save } = await open();
    check('Allow existing Bot memory', false);
    await new Promise(resolve => setImmediate(resolve));
    await save();
    assert.equal(bot.grants?.memory, false);
    assert.deepEqual(bot.grants?.folders, ['Work']);
    assert.equal(bot.piles.choice, false);
    if (narrow === 'backgroundFolders') assert.deepEqual(bot.grants?.backgroundFolders, []);
  }
});

test('legacy organizing folders survive switching off and back on until explicitly widened', async () => {
  const { bot, open } = trial();
  assert.ok(await bot.confirm(await bot.review(), {
    connection: 'fixture', folders: ['Work', 'New'], organizingFolders: ['Work'], memory: false, log: false
  }, true, false, { pile: true }));
  for (const on of [false, true]) {
    const { check, save } = await open();
    check('Prepare yesterday', on);
    await save();
    assert.equal(bot.piles.choice, on);
    assert.deepEqual(bot.grants?.organizingFolders, ['Work']);
  }
  const { check, save } = await open();
  check('Also organize all approved');
  await save();
  assert.equal(bot.grants?.organizingFolders, undefined);
  assert.ok(bot.piles.choice);
});

test('a consent screen cannot silently accept a new daily limit after review', async () => {
  const { host, bot, requests } = trial();
  const choice = { connection: 'fixture', folders: ['Work'], memory: false, log: false };
  assert.ok(await bot.confirm(await bot.review(), choice, false));
  const original = host.loadLocal('tangrow-bot-v1');
  const seen = await bot.review();
  const limit = bot.briefs.settings.limit;
  bot.briefs.configure({ limit: 60 });
  assert.notEqual(bot.briefs.settings.limit, limit);
  assert.equal(await bot.confirm(seen, choice, true, true, { limit }), false);
  assert.deepEqual(host.loadLocal('tangrow-bot-v1'), original);
  assert.ok(await bot.confirm(await bot.review(), choice, true, true, { limit: 60 }));
  assert.equal(requests(), 0);
});

test('stale scope receipts cannot undo a different folder change or a fresh access review', async () => {
  const { host, bot, requests } = trial();
  const choice = { connection: 'fixture', folders: [], memory: false, log: false };
  const connection = host.connections()[0]!;
  assert.ok(await bot.confirm(await bot.review(), choice, true, false));
  const { save, load } = await import('../src/bot/store');
  const first = save(host, connection, { ...choice, folders: ['Work'] }, false);
  const previous = createBot(host)!;
  const receipt = previous.questions.folderChange!;
  assert.ok(receipt && first.scopeChange);
  save(host, connection, { ...choice, folders: ['New'] }, false);
  assert.equal(previous.questions.undo(receipt), false);
  const current = createBot(host)!;
  const latest = current.questions.folderChange!;
  assert.deepEqual(latest.previous, ['Work']);
  assert.deepEqual(latest.background, []);
  assert.equal(current.questions.undo(receipt), false);
  host.connections = () => [{ ...connection, model: 'changed' }];
  assert.equal(current.questions.undo(latest), false);
  assert.equal(current.questions.ready(), false);
  host.connections = () => [{ ...connection, recipient: 'elsewhere' }];
  assert.equal(current.questions.undo(latest), false);
  host.connections = () => [connection];
  assert.ok(await current.confirm(await current.review(), choice, false, false));
  assert.equal(current.questions.undo(latest), false);
  const grant = load(host);
  assert.ok(grant && grant !== 'removing' && !grant.lookupFolders && !grant.folders.length && !grant.automaticBrief);
  assert.equal(requests(), 0);
});
