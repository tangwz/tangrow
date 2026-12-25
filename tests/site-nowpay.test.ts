import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

const { setupCheckout } = await import(new URL('../site/nowpay.js', import.meta.url).href);
const link = { qr: 'https://mobilecodec.alipay.com/show.htm?code=test', url: 'alipays://platformapi/startapp?test', expiresIn: 1_800_000 };
const pending = { state: 'pending', id: 'order', email: 'buyer@example.com', price: 99, link };

function fakePage(context: TestContext, clock = Date.now(), search = '') {
  const selected: string[] = [];
  const node = () => ({
    hidden: true, textContent: '', disabled: false, dataset: {} as Record<string, string>, children: {} as Record<string, any>,
    elements: { code: { value: '', focus() {}, select() { selected.push('code'); } }, email: { value: '', focus() {}, select() { selected.push('email'); } } },
    reset() {},
    removeAttribute(name: string) { delete (this as any)[name]; },
    querySelector(selector: string): any { return this.children[selector] ??= node(); },
  });
  const panel: any = {
    ...node(), open: false, scrollIntoView() {},
    querySelector(selector: string) {
      const key = /^\[data-key="(.+)"\]$/.exec(selector)?.[1];
      return this.children[selector] ??= Object.assign(node(), key ? { textContent: key } : {});
    },
    querySelectorAll: () => [],
  };
  const page: Record<string, () => void> = {};
  const replies: Array<object | number> = [];
  const requests: string[] = [];
  const globals: Record<string, unknown> = {
    document: { documentElement: { lang: 'en' }, hidden: false, addEventListener: (type: string, run: () => void) => { page[type] = run; } },
    location: { search },
    fetch: async (path: string) => {
      requests.push(path);
      if (path === '/nowpay/product') return { ok: true, json: async () => ({ price: 99 }) };
      const reply = replies.shift() ?? 503;
      return typeof reply === 'number' ? { ok: false, status: reply } : { ok: true, json: async () => reply };
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    context.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete (globalThis as any)[name]);
  }
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: clock });
  setupCheckout(panel, '¥99');
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  const part = (name: string) => panel.querySelector(`[data-${name}]`);
  return {
    replies, requests, page, panel, part, settle, selected,
    payment: part('payment'),
    message: () => part('message').textContent,
    async open() { panel.open = true; panel.ontoggle(); await settle(); },
    async wait(ms: number) { context.mock.timers.tick(ms); await settle(); },
  };
}

test('a failed background check keeps the payment code on screen and tries again', async context => {
  const view = fakePage(context);
  view.replies.push(pending, 503, 429, { state: 'ready', id: 'order', email: pending.email });
  await view.open();
  assert.equal(view.payment.hidden, false);
  assert.equal(view.payment.querySelector('img').src, link.qr);
  for (let i = 0; i < 2; i++) {
    await view.wait(6000);
    assert.equal(view.payment.hidden, false);
    assert.equal(view.payment.querySelector('img').src, link.qr);
    assert.equal(view.message(), 'pending');
  }
  await view.wait(6000);
  assert.equal(view.message(), 'ready');
  assert.equal(view.payment.hidden, true);
  assert.equal(view.requests.filter(path => path === '/nowpay/status').length, 4);
});

test('the page keeps checking after payment until the code has been sent', async context => {
  const view = fakePage(context);
  const order = { id: 'order', email: pending.email };
  view.replies.push(pending, { state: 'ready', ...order }, { state: 'assigned', ...order }, { state: 'sent', ...order });
  await view.open();
  for (const state of ['ready', 'assigned', 'sent']) {
    await view.wait(6000);
    assert.equal(view.message(), state);
    assert.equal(view.payment.hidden, true);
  }
  await view.wait(60_000);
  assert.equal(view.requests.filter(path => path === '/nowpay/status').length, 4);
});

test('returning to the page checks again without removing a valid payment code on failure', async context => {
  const view = fakePage(context);
  view.replies.push(pending, 503);
  await view.open();
  view.page.visibilitychange!();
  await view.settle();
  assert.equal(view.payment.hidden, false);
  assert.equal(view.message(), 'pending');
});

test('a check the buyer asked for reports its failure, and an ended session returns to login', async context => {
  const view = fakePage(context);
  view.replies.push(pending, 503, pending, 401);
  await view.open();
  view.part('check').onclick();
  await view.settle();
  assert.equal(view.message(), 'error');
  assert.equal(view.payment.hidden, true);
  view.part('check').onclick();
  await view.settle();
  assert.equal(view.message(), 'pending');
  await view.wait(6000);
  assert.equal(view.message(), 'login');
  assert.equal(view.payment.hidden, true);
});

test('the payment code follows the time left, whatever the device clock says', async context => {
  const view = fakePage(context, Date.now() + 40 * 60_000);
  view.replies.push({ ...pending, link: { ...link, expiresIn: 5000 } });
  await view.open();
  assert.equal(view.message(), 'pending');
  assert.equal(view.payment.hidden, false);
  await view.wait(5000);
  assert.equal(view.message(), 'expired');
  assert.equal(view.payment.hidden, true);
});

test('the link from the plugin opens the checkout, ready to buy', async context => {
  const view = fakePage(context, Date.now(), '?nowpay=buy');
  const summary = view.panel.querySelector('summary');
  summary.dataset = { saleLabel: 'buy', lookupLabel: 'lookup' };
  view.replies.push({ state: 'login' });
  assert.equal(view.panel.open, true);
  await view.open();
  assert.equal(summary.textContent, 'buy');
  assert.equal(view.message(), 'login');
  assert.equal(view.part('email').hidden, false);
});

test('a rejected email or code stays selected, ready to be typed again', async context => {
  const view = fakePage(context);
  const submit = async (form: string) => { view.part(form).onsubmit({ preventDefault() {} }); await view.settle(); };
  view.replies.push({ state: 'login' }, 400, { challenge: 'challenge' }, 400);
  await view.open();
  view.part('code').hidden = true;
  await submit('email');
  assert.equal(view.message(), 'invalid');
  await submit('email');
  assert.equal(view.message(), 'code');
  await submit('code');
  assert.equal(view.message(), 'invalid');
  assert.deepEqual(view.selected, ['email', 'code', 'code']);
});

test('an existing order keeps its own price and status polling when the page shows a different offer', async context => {
  const view = fakePage(context);
  view.replies.push({ ...pending, price: 129 }, { state: 'sent', id: pending.id, email: pending.email });
  await view.open();
  assert.equal(view.message(), 'pending');
  assert.equal(view.part('order').textContent, 'order order · ¥129');
  assert.equal(view.payment.hidden, false);
  assert.equal(view.part('buy').hidden, true);
  await view.wait(6000);
  assert.equal(view.message(), 'sent');
  assert.equal(view.payment.hidden, true);
});

test('a stale page cannot offer a new purchase or retry at an unexpected price', async context => {
  const view = fakePage(context);
  for (const state of ['available', 'retry']) {
    view.replies.push({ state, price: 129, email: pending.email });
    await view.open();
    assert.equal(view.message(), 'closed');
    assert.equal(view.part('buy').hidden, true);
    assert.equal(view.payment.hidden, true);
  }
});

test('a session established in another tab replaces the login form when checkout reopens', async context => {
  const view = fakePage(context);
  view.replies.push({ state: 'login' }, pending);
  await view.open();
  assert.equal(view.part('email').hidden, false);
  view.panel.open = false;
  view.panel.ontoggle();
  await view.open();
  assert.equal(view.part('email').hidden, true);
  assert.equal(view.part('code').hidden, true);
  assert.equal(view.part('account').hidden, false);
  assert.equal(view.payment.hidden, false);
});
