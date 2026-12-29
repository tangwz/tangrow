import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { build, type BuildOptions } from 'esbuild';
import type { Access } from '../src/access';
import { DAY_SECONDS, deviceDigest, signLease, type Lease } from '../src/license/format';
import * as mock from './obsidian-mock';
import { ViewElement } from './fixtures/bot-view';
import vector from './fixtures/license-vectors.json';

// Run the registered settings tab in two separate plugin instances. Only the
// simulated browser storage, clock, locks and test activation service are shared.
const { buildOptions }: { buildOptions: BuildOptions } = await import(new URL('../scripts/plugin-build.mjs', import.meta.url).href);
const bundle = await build({
  ...buildOptions, write: false, external: [...buildOptions.external!, './license/client.json']
});
const load = new Function('module', 'require', 'window', 'Date', 'fetch', bundle.outputFiles[0]!.text);
const requireModule = createRequire(import.meta.url);

class Element extends ViewElement {
  dataset: Record<string, string> = {};
  ownerDocument = {};
  hidden = false;
  placeholder = '';
  onclick?: () => void;
  override createEl(tag: string, options?: ConstructorParameters<typeof ViewElement>[1] & { placeholder?: string }): Element {
    const child = new Element(tag, options);
    child.parent = this;
    child.placeholder = options?.placeholder ?? '';
    this.children.push(child);
    return child;
  }
  querySelector(tag: string) { return this.querySelectorAll(tag)[0]; }
  override click() { if (!this.disabled) this.onclick?.(); }
  button(label: string) {
    const button = this.querySelectorAll('button').find(el => el.textContent === label || el.children.some(child => child.textContent === label));
    assert.ok(button instanceof Element, label);
    return button;
  }
  find(label: string) {
    const item = this.all().find(el => el.textContent === label);
    assert.ok(item instanceof Element, label);
    return item;
  }
}

class Setting {
  settingEl: Element;
  infoEl: Element;
  descEl: Element;
  controlEl: Element;
  constructor(root: Element) {
    this.settingEl = root.createEl('div');
    this.infoEl = this.settingEl.createEl('div');
    this.descEl = this.infoEl.createEl('div');
    this.controlEl = this.settingEl.createEl('div');
  }
  setName(name: string) { this.infoEl.textContent = name; return this; }
  setDesc(text: string) { this.descEl.textContent = text; return this; }
}

interface SettingsTab { containerEl: Element; display(): void; hide(): void }
interface Host extends mock.Plugin {
  access: Access;
  writes: Promise<unknown>;
  onload(): Promise<void>;
  onunload(): void;
}

function device(t: TestContext) {
  const storage = mock.memoryStorage();
  const locks = mock.testWebLocks();
  const requests: string[] = [];
  let now = vector.payload.iat;
  class Clock extends Date { static override now() { return now * 1000; } }
  const endpoint = 'https://fixture.invalid';
  const requestUrl = async ({ url, body }: { url: string; body: string }) => {
    if (!url.startsWith(endpoint + '/v1/')) { requests.push('unexpected'); throw Error('Unexpected request'); }
    const action = url.slice(endpoint.length);
    requests.push(action);
    const dev = JSON.parse(storage.getItem('tangrow:device:v1')!);
    const submitted = JSON.parse(body);
    if (action === '/v1/activate') assert.equal(submitted.dev, deviceDigest(dev));
    else assert.equal(submitted.lease, JSON.parse(storage.getItem('tangrow:lease:v1')!));
    const common = { ...vector.payload, dev: deviceDigest(dev), iat: now, rnb: now + 7 * DAY_SECONDS };
    const release = action === '/v1/release';
    const payload = release ? { ...common, st: 'released', exp: undefined } : { ...common, exp: now + 30 * DAY_SECONDS };
    const lease = signLease(payload as Lease, Buffer.from(vector.seedHex, 'hex'));
    const devices = release ? [] : [{ platform: 'Windows', isCurrent: true, lastRenewedAt: now }];
    return { status: 200, text: JSON.stringify({ lease, devices, deviceLimit: 3 }) };
  };
  const fetch = async () => { requests.push('unexpected fetch'); throw Error('Unexpected request'); };
  async function open(version: string, savedData: unknown = null) {
    const win = Object.assign(new EventTarget(), {
      localStorage: storage, fetch, navigator: { locks }, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}
    });
    const dialog = new Element();
    class Modal {
      contentEl = dialog;
      open() { this.onOpen(); }
      onOpen() {}
      setTitle() {}
      close() { dialog.empty(); }
    }
    const obsidian = { ...mock, requestUrl, Setting, Modal, PluginSettingTab: class { containerEl = new Element(); } };
    const module = { exports: {} as { default: new (app: mock.MockApp) => Host } };
    load(module, (name: string) => {
      if (name === 'obsidian') return obsidian;
      if (name === './license/client.json') return { endpoint, keys: { [vector.payload.kid]: vector.publicKey } };
      return requireModule(name);
    }, win, Clock, fetch);
    let tab!: SettingsTab;
    const commands = new Map<string, { name: string; callback(): void }>();
    const views: string[] = [], reads: string[] = [];
    const app = Object.assign(mock.createMockApp(), {
      loadLocalStorage(key: string) {
        reads.push(key);
        if (key === 'tangrow-bot-v1') return {
          version: 1, questions: true, memory: false, log: true, connection: 'fixture', model: 'fixture', recipient: 'local',
          folders: ['Notes'], briefConsent: 'existing', trialConsent: 'owner-v2:existing', automaticBrief: true
        };
        return null;
      }
    });
    const plugin = new module.exports.default(app);
    Object.assign(plugin.manifest, { version });
    Object.assign(plugin, {
      savedData: savedData ?? { settings: { language: 'en' } },
      registerView: (type: string) => views.push(type),
      addCommand: (command: { id: string; name: string; callback(): void }) => commands.set(command.id, command),
      addSettingTab: (settings: SettingsTab) => { tab = settings; },
      registerDomEvent: (target: EventTarget, name: string, handler: EventListener) => target.addEventListener(name, handler)
    });
    await plugin.onload();
    tab.display();
    const page = tab.containerEl;
    page.button('Activation and updates').click();
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      tab.hide();
      plugin.onunload();
      await plugin.writes;
      assert.ok(plugin.saveCalls > 0);
      return plugin.savedData;
    }
    t.after(close);
    return {
      page, dialog, close, access: plugin.access, app, views, commands, reads,
      get input() {
        const field = page.querySelectorAll('input').find(el => el.attributes['aria-label'] === 'Redemption code');
        assert.ok(field instanceof Element);
        return field;
      },
      get hint() { return page.find('Format: TGRW-XXXX-XXXX-XXXX-XXXX'); },
      changed: (key: string) => win.dispatchEvent(Object.assign(new Event('storage'), { key: `tangrow:${key}:v1` }))
    };
  }
  return { open, storage, requests, advance: () => { now += 3600; } };
}

test('one trial survives a simulated version change and a copied vault carries no entitlement (#28)', async t => {
  const host = device(t);
  const [a, b] = await Promise.all([host.open('1.0.0'), host.open('1.0.0')]);
  // Separate trial start from the unrelated activity counter's startedAt.
  host.advance();
  assert.equal(b.access.snapshot().state, 'not_started');
  a.page.button('Start 24-hour trial').click();
  await settle();
  b.changed('trial');
  const trialRow = b.page.all().find(el => el instanceof Element && el.dataset.settingId === 'trial');
  assert.ok(trialRow instanceof Element && trialRow.hidden);
  const start = (vector.payload.iat + 3600) * 1000;
  const end = start + DAY_SECONDS * 1000;
  assert.equal(a.access.snapshot().expiresAt, end);
  assert.equal(b.access.snapshot().expiresAt, end);
  host.advance();
  const saved = await b.close();
  assert.ok(saved);
  assert.ok(!JSON.stringify(saved).includes(String(start)), 'trial start leaked into vault settings');
  assert.doesNotMatch(JSON.stringify(saved), /"maxSeenAt"|tangrow:trial:v1/);
  const updated = await host.open('1.0.1', saved);
  assert.equal(updated.access.snapshot().expiresAt, end);
  updated.page.find('Trial remaining: 23 h 0 min');
  assert.deepEqual(updated.access.startTrial(), { ok: false, error: 'unavailable' });
  const other = await device(t).open('1.0.1', saved);
  assert.equal(other.access.snapshot().state, 'not_started');
  assert.deepEqual(host.requests, []);
});

test('a shared lease survives reload and renewal, then releasing restores the linked format hint and original trial (#28, #158)', async t => {
  const host = device(t);
  const a = await host.open('1.0.0');
  const b = await host.open('1.0.0');
  a.page.button('Start 24-hour trial').click();
  await settle();
  const trial = a.access.snapshot();
  assert.equal(trial.state, 'trial');
  assert.equal(b.hint.hidden, false);
  a.input.value = vector.code;
  a.page.button('Activate this device').click();
  await settle();
  b.changed('lease');
  assert.equal(b.hint.hidden, true);
  assert.equal(b.input.disabled, true);
  a.page.find('1/3');
  const deviceId = host.storage.getItem('tangrow:device:v1');
  const binding = host.storage.getItem('tangrow:binding:v1');
  const lease = host.storage.getItem('tangrow:lease:v1');
  const saved = await b.close();
  assert.ok(saved);
  for (const record of [deviceId, binding, lease]) {
    assert.ok(record);
    assert.ok(!JSON.stringify(saved).includes(JSON.parse(record)), 'access record leaked into vault settings');
  }
  host.advance();
  const updated = await host.open('1.0.1', saved);
  assert.equal(updated.access.snapshot().state, 'active');
  assert.equal(host.storage.getItem('tangrow:lease:v1'), lease);
  assert.equal(updated.hint.hidden, true);
  updated.page.button('Refresh linked devices').click();
  await settle();
  a.changed('lease');
  assert.equal(a.access.snapshot().expiresAt, (vector.payload.exp + 3600) * 1000);
  assert.equal(host.storage.getItem('tangrow:device:v1'), deviceId);
  assert.equal(host.storage.getItem('tangrow:binding:v1'), binding);
  a.page.button('Release this device').click();
  assert.equal(host.requests.length, 2);
  a.dialog.button('Release this device').click();
  await settle();
  updated.changed('lease');
  assert.deepEqual(host.requests, ['/v1/activate', '/v1/renew', '/v1/release']);
  assert.equal(host.storage.getItem('tangrow:lease:v1'), null);
  for (const vault of [a, updated]) {
    assert.equal(vault.access.snapshot().state, 'trial');
    assert.equal(vault.access.snapshot().expiresAt, trial.expiresAt);
    assert.equal(vault.input.disabled, false);
    assert.equal(vault.input.value, '');
    assert.equal(vault.hint.hidden, false);
    assert.ok(vault.hint.attributes.id);
    assert.equal(vault.input.attributes['aria-describedby'], vault.hint.attributes.id);
    assert.equal(vault.page.querySelectorAll('.tangrow-redemption-format').length, 1);
  }
});

test('release startup ignores earlier owner authorization and registers the ordinary assistant (#222)', async t => {
  const host = device(t);
  const vault = await host.open('1.0.1', {
    onboardingCompleted: true, settings: { language: 'en', aiEnabled: true, autoOpen: false, prepareDailyReview: false }
  });
  vault.page.button('Start 24-hour trial').click();
  await settle();
  assert.equal(vault.access.snapshot().state, 'trial');
  vault.app.workspace.emitLayoutReady();
  await settle();
  const assistant = vault.commands.get('open-assistant');
  assert.ok(assistant);
  assert.equal(assistant.name, 'Open assistant');
  const open = t.mock.method(vault.app.workspace, 'ensureSideLeaf');
  assistant.callback();
  await settle();
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(open.mock.calls[0]!.arguments.slice(0, 2), ['tangrow-sidebar', 'right']);
  assert.ok(!vault.views.includes('tangrow-bot'));
  assert.ok(!vault.reads.includes('tangrow-bot-v1'));
  assert.deepEqual(host.requests, []);
});
