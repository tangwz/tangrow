import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

const { setupCheckout } = await import(new URL('../site/nowpay.js', import.meta.url).href);
const link = { qr: 'https://mobilecodec.alipay.com/show.htm?code=test', url: 'alipays://platformapi/startapp?test', expiresIn: 1_800_000 };
const pending = { state: 'pending', id: 'order', email: 'buyer@example.com', price: 99, link };

function fakePage(context: TestContext, clock = Date.now(), search = '', offer: number | null | Promise<number | null> = 99) {
  const selected: string[] = [];
  const node = () => ({
    hidden: true, textContent: '', disabled: false, attributes: {} as Record<string, string>, children: {} as Record<string, any>,
    elements: { code: { value: '', focus() {}, select() { selected.push('code'); } }, email: { value: '', focus() {}, select() { selected.push('email'); } } },
    reset() {},
    setAttribute(key: string, value: string) { this.attributes[key] = value; },
    querySelectorAll: () => [],
    removeAttribute(name: string) { delete (this as any)[name]; },
    querySelector(selector: string): any { return this.children[selector] ??= node(); },
  });
  const panel: any = {
    ...node(), scrollIntoView() {},
    querySelector(selector: string) {
      const key = /^\[data-key="(.+)"\]$/.exec(selector)?.[1];
      return this.children[selector] ??= Object.assign(node(), key ? { textContent: key } : {});
    },
  };
  const page: Record<string, () => void> = {};
  const replies: Array<object | number> = [];
  const requests: string[] = [];
  const globals: Record<string, unknown> = {
    document: { documentElement: { lang: 'en' }, hidden: false, addEventListener: (type: string, run: () => void) => { page[type] = run; } },
    location: { search },
    fetch: async (path: string) => {
      requests.push(path);
      if (path === '/nowpay/product') return { ok: true, json: async () => ({ price: await offer }) };
      await Promise.resolve();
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
    async open(action = 'purchase') { part(action).onclick(); await settle(); },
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
    assert.equal(view.part('guide').hidden, state !== 'sent', 'the install steps come once the code is on its way');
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
  view.replies.push({ state: 'login' });
  await view.settle();
  assert.equal(view.part('panel').hidden, false);
  assert.equal(view.part('purchase').attributes['aria-expanded'], 'true');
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
    if (view.part('panel').hidden) await view.open();
    else {
      view.part('check').onclick();
      await view.settle();
    }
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
  await view.open();
  assert.equal(view.part('panel').hidden, true);
  await view.open();
  assert.equal(view.part('email').hidden, true);
  assert.equal(view.part('code').hidden, true);
  assert.equal(view.part('account').hidden, false);
  assert.equal(view.payment.hidden, false);
});

test('lookup never offers a new order or retry and switching to purchase requires an explicit confirmation', async context => {
  const view = fakePage(context);
  const available = { state: 'available', email: pending.email, price: 99 };
  view.replies.push({ state: 'login' }, available, { ...available, state: 'retry', id: 'existing' }, available);
  await view.open('lookup');
  assert.equal(view.message(), 'lookup');
  assert.equal(view.part('lookup').attributes['aria-expanded'], 'true');
  assert.equal(view.part('purchase').attributes['aria-expanded'], 'false');
  for (const state of ['noOrder', 'unfinished']) {
    view.part('check').onclick();
    await view.settle();
    assert.equal(view.message(), state);
    assert.equal(view.part('buy').hidden, true);
  }
  await view.open();
  assert.equal(view.part('buy').hidden, false);
  assert.equal(view.part('lookup').attributes['aria-expanded'], 'false');
  assert.ok(!view.requests.includes('/nowpay/buy'));
});

test('lookup removes the payment link immediately and keeps tracking the existing order', async context => {
  const view = fakePage(context);
  view.replies.push(pending, pending, { state: 'sent', id: pending.id, email: pending.email });
  await view.open();
  assert.equal(view.payment.hidden, false);
  view.part('lookup').onclick();
  assert.equal(view.payment.hidden, true);
  assert.equal(view.payment.querySelector('a').href, undefined);
  assert.equal(view.payment.querySelector('img').src, undefined);
  await view.settle();
  assert.equal(view.message(), 'unpaid');
  assert.equal(view.payment.hidden, true);
  await view.wait(6000);
  assert.equal(view.message(), 'sent');
  assert.ok(!view.requests.includes('/nowpay/buy'));
});

test('returning from Alipay opens order status without presenting another payment', async context => {
  const view = fakePage(context, Date.now(), '?nowpay=return');
  view.replies.push(pending);
  await view.settle();
  assert.equal(view.part('lookup').attributes['aria-expanded'], 'true');
  assert.equal(view.message(), 'unpaid');
  assert.equal(view.payment.hidden, true);
  assert.equal(view.part('buy').hidden, true);
});

test('a paused offer leaves the plugin link open for lookup and allows it to collapse', async context => {
  const view = fakePage(context, Date.now(), '?nowpay=buy', null);
  view.replies.push({ state: 'login' });
  await view.settle();
  assert.equal(view.part('purchase').hidden, true);
  assert.equal(view.message(), 'lookup');
  assert.equal(view.part('lookup').attributes['aria-expanded'], 'true');
  await view.open('lookup');
  assert.equal(view.part('panel').hidden, true);
});

test('switching actions keeps a pending email challenge and verifies it in the selected mode', async context => {
  const view = fakePage(context);
  view.replies.push({ state: 'login' }, { challenge: 'challenge' }, { email: pending.email }, { state: 'available', email: pending.email, price: 99 });
  await view.open();
  view.part('email').onsubmit({ preventDefault() {} });
  await view.settle();
  await view.open('lookup');
  assert.equal(view.part('code').hidden, false);
  view.part('code').onsubmit({ preventDefault() {} });
  await view.settle();
  assert.equal(view.message(), 'noOrder');
  assert.equal(view.part('buy').hidden, true);
  assert.deepEqual(view.requests.filter(path => path !== '/nowpay/product'), ['/nowpay/status', '/nowpay/code', '/nowpay/verify', '/nowpay/status']);
});

test('a late matching preview restores the purchase toggle for an existing order opened by the plugin', async context => {
  const offer = Promise.withResolvers<number>();
  const view = fakePage(context, Date.now(), '?nowpay=buy', offer.promise);
  view.replies.push(pending);
  await view.settle();
  offer.resolve(99);
  await view.settle();
  assert.equal(view.part('purchase').hidden, false);
  assert.equal(view.payment.hidden, false);
  await view.open();
  assert.equal(view.part('panel').hidden, true);
});

test('paused sales allow resuming the verified pending order without making a purchase', async context => {
  const view = fakePage(context, Date.now(), '', null);
  view.replies.push(pending, pending, pending, { state: 'ready', id: pending.id, email: pending.email });
  await view.open('lookup');
  assert.equal(view.part('purchase').hidden, true);
  assert.equal(view.part('buy').hidden, true);
  assert.equal(view.part('resume').hidden, false);
  assert.equal(view.payment.hidden, true);
  assert.equal(view.payment.querySelector('a').href, undefined);
  await view.open('resume');
  assert.equal(view.part('resume').hidden, true);
  assert.equal(view.payment.querySelector('a').href, link.url);
  assert.equal(view.payment.querySelector('img').src, link.qr);
  await view.wait(6000);
  assert.equal(view.payment.hidden, false);
  await view.wait(6000);
  assert.equal(view.message(), 'ready');
  assert.equal(view.part('resume').hidden, true);
  assert.equal(view.payment.hidden, true);
  assert.deepEqual(view.requests, ['/nowpay/product', ...Array(4).fill('/nowpay/status')]);
});

test('resuming rechecks the original order and does not expose a replacement or expired link', async context => {
  const view = fakePage(context, Date.now(), '?nowpay=return', null);
  const replacement = { ...pending, id: 'other', link: { ...link, expiresIn: 2000 } };
  view.replies.push(pending, replacement, { ...pending, link: { ...link, expiresIn: 0 } }, { state: 'ready', id: pending.id, email: pending.email });
  await view.settle();
  await view.open('resume');
  assert.equal(view.message(), 'unpaid');
  assert.equal(view.payment.hidden, true);
  assert.equal(view.part('resume').hidden, false);
  await view.wait(2000);
  assert.equal(view.part('resume').hidden, true);
  await view.open('check');
  assert.equal(view.message(), 'expired');
  assert.equal(view.part('resume').hidden, true);
  assert.equal(view.payment.hidden, true);
  await view.wait(6000);
  assert.equal(view.message(), 'ready');
  assert.ok(!view.requests.includes('/nowpay/buy'));
});

test('a late pause retains the old order and its original expiration in lookup', async context => {
  const offer = Promise.withResolvers<null>();
  const view = fakePage(context, Date.now(), '?nowpay=buy', offer.promise);
  view.replies.push({ ...pending, link: { ...link, expiresIn: 2000 } });
  await view.settle();
  assert.equal(view.payment.hidden, false);
  await view.wait(1000);
  offer.resolve(null);
  await view.settle();
  assert.equal(view.part('lookup').attributes['aria-expanded'], 'true');
  assert.equal(view.payment.hidden, true);
  assert.equal(view.part('resume').hidden, false);
  await view.wait(1000);
  assert.equal(view.part('resume').hidden, true);
  assert.equal(view.message(), 'expired');
});
