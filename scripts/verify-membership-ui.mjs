// Offline account page and external checkout fixtures. No requests reach a payment service.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { accountPage } from './site-account-fixture.mjs';
import { chromium } from '@playwright/test';
import { createAccountClient } from '../desktop/account.cjs';
import { createMembershipCache } from '../desktop/membership-cache.cjs';
import { createXhsAccess } from '../desktop/xhs/desktop/membership.js';

const script = (await Promise.all(['membership-contract.js', 'membership.js', 'account.js']
  .map(name => readFile(new URL('../web/' + name, import.meta.url), 'utf8')))).join('\n');
const desktopStyles = (await Promise.all(['design-tokens', 'account', 'app-shell', 'account-dialog', 'account-panels', 'account-membership']
  .map(name => readFile(new URL('../web/' + name + '.css', import.meta.url), 'utf8')))).join('\n');
const bridge = await readFile(new URL('../web/bridge.js', import.meta.url), 'utf8');
const accountPanels = await readFile(new URL('../web/account-panels.js', import.meta.url), 'utf8');
const origin = 'https://tools.brclio.com';
const orderId = 'br_' + 'a'.repeat(43), secondId = 'br_' + 'b'.repeat(43);
const browser = await chromium.launch({ executablePath: process.env.BRCLIO_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
const desktopDirectory = await mkdtemp(join(tmpdir(), 'brclio-membership-ui-'));
let userId = 'first', order, checkoutCount = 0, allowed = true, amount = '2.99';
const legacyKey = 'brclio.membership.order.v1.' + userId;
const legacyDraft = { expectedUserId: userId, requestId: crypto.randomUUID(), sku: 'member_day', amount,
  provider: 'alipay', channel: 'page' };
const page = await browser.newPage({ viewport: { width: 390, height: 844 },
  storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: legacyKey, value: JSON.stringify(legacyDraft) }] }] } });
page.setDefaultTimeout(6000);
await page.clock.install();
const membershipExpirations = new Map();
const permanentExpiry = '9999-12-31T09:59:59.999Z';
const permissions = ['xhsOriginalVideo', 'xhsProfileBatch'];
let nextAction = '', heldRead, holdNext = false, reads = 0;
let holdMemberRead, releaseMemberRead;
let holdSessionRead, releaseSessionRead;
const entries = [], errors = [];
const protectedKeys = new Map();
const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  async encryptStringAsync(key) {
    const ref = crypto.randomUUID(); protectedKeys.set(ref, key); return Buffer.from(ref);
  },
  async decryptStringAsync(ref) { return { result: protectedKeys.get(ref.toString()) }; },
};
page.on('pageerror', error => errors.push(error.message));
page.on('dialog', dialog => { errors.push(dialog.message()); return dialog.dismiss(); });
const control = key => page.locator('[data-member="' + key + '"]');
const viewTab = name => page.locator(`[role="tab"][data-account-view="${name}"]`);
const memberStatus = page.locator('#account-meta-membership');
const notice = text => control('notice').filter({ hasText: text }).waitFor();
function memberFor(owner) {
  const expiresAt = membershipExpirations.get(owner) ?? null;
  const active = Date.parse(expiresAt) > Date.now();
  return { userId: owner, active, expiresAt, ...(expiresAt === permanentExpiry ? { permanent: true } : {}),
    permissions: Object.fromEntries(permissions.map(feature => [feature, active])) };
}
function catalogFor(owner) {
  return { userId: owner, mode: 'live', currency: 'CNY', acceptingPayments: allowed,
    providers: ['alipay', 'wechat'], channels: { alipay: ['page', 'wap'], wechat: ['native'] },
    products: [{ sku: 'member_day', subject: '日会员', amount, entitlement: '24 小时' }] };
}
function observeMembership() {
  window.__memberUpdates = 0;
  window.addEventListener('brclio:account-state', ({ detail }) => {
    if (Number.isSafeInteger(detail?.suggestionUnreadCount)) window.__unread = detail.suggestionUnreadCount;
  });
  window.addEventListener('brclio:membership-state', ({ detail }) => {
    window.__memberUpdates++;
    window.__memberState = detail;
  });
}
async function openDesktopAccount(owner, { products, orders, purchase, storageState, openPanel = true,
  membershipStatus = () => 200, orderStatus = () => 200, beforeMemberReply = () => {}, beforeOrderReply = () => {}, readUnread } = {}) {
  const tab = await browser.newPage({ storageState });
  await tab.clock.install();
  tab.setDefaultTimeout(6000);
  tab.on('pageerror', error => errors.push(error.message));
  const token = 'fixture-desktop-session-' + owner;
  let nativeToken = token;
  let membershipReads = 0, historyReads = 0, catalogReads = 0;
  const account = createAccountClient({
    store: { read: async () => nativeToken, write: async next => { nativeToken = next; } },
    membershipCache: createMembershipCache({ directory: join(desktopDirectory, owner), safeStorage }),
    fetch: async (address, options) => {
      assert.equal(options.headers['X-Brclio-Client'], 'native');
      const path = new URL(address).pathname;
      if (!options.headers.Authorization && path === '/api/account/session') return Response.json({user: null});
      assert.equal(options.headers.Authorization, 'Bearer ' + token);
      if (path === '/api/account/membership/orders' && options.method === 'POST' && purchase) {
        return Response.json(await purchase(JSON.parse(options.body)));
      }
      assert.equal(options.method, 'GET');
      if (path === '/api/account/session') {
        const counted = new URL(address).searchParams.get('include') === 'suggestionUnreadCount';
        return Response.json({ user: { id: owner, username: owner }, passwordEnabled: true, githubEnabled: true,
          ...(counted && readUnread ? {suggestionUnreadCount: await readUnread()} : {}) });
      }
      if (path === '/api/account/data') return Response.json({ userId: owner, preferences: {} });
      if (path === '/api/account/membership') {
        membershipReads++;
        const status = membershipStatus(), snapshot = memberFor(owner);
        await beforeMemberReply();
        return Response.json(status === 200 ? snapshot : {error: '暂时无法同步'}, {status});
      }
      if (path === '/api/account/membership/catalog') {
        catalogReads++;
        const catalog = catalogFor(owner);
        return Response.json({ ...catalog, products: products ?? catalog.products });
      }
      const history = orders ?? (order?.userId === owner ? [order] : []);
      if (path === '/api/account/membership/orders') {
        historyReads++;
        return Response.json({ userId: owner, orders: history });
      }
      const match = history.find(item => path === '/api/account/membership/orders/' + item.id);
      if (match) {
        beforeOrderReply();
        const status = orderStatus();
        return Response.json(status === 200 ? {userId: owner, order: match} : {error: '请先登录。'}, {status});
      }
      throw new Error('Unexpected desktop fixture request: ' + path);
    },
  });
  await tab.exposeFunction('__nativeAccountRequest', input => account.request(input));
  await tab.addInitScript(observeMembership);
  await tab.addInitScript(() => {
    window.brclio = {
      accountRequest: async input => {
        try { return await window.__nativeAccountRequest(input); }
        finally { if (input.startupMembershipSync) window.__startupRead = true; }
      },
      accountOAuth: async () => { throw new Error('Unexpected sign-in in the authenticated fixture'); },
      accountLinkOAuth: async provider => ({ linkReady: true, provider, email: 'provider@fixture.example' }),
      accountCancelOAuth: async () => ({ canceled: true }),
      copyText: async text => { window.__copied = text; },
      openMembershipCheckout: async url => { window.__checkout = url; },
    };
  });
  await tab.route('**/*', route => route.request().url() === 'https://desktop.example.test/'
    ? route.fulfill({ contentType: 'text/html', body: '<button id="account-button"><span>账号</span></button>' +
        (readUnread ? '<button id="notification-button">消息通知</button>' : '') })
    : route.abort());
  async function loadRenderer() {
    await tab.goto('https://desktop.example.test/');
    await tab.addStyleTag({ content: desktopStyles });
    await tab.addScriptTag({ content: bridge });
    await tab.addScriptTag({ content: accountPanels });
    await tab.addScriptTag({ content: script });
    await tab.waitForFunction(id => window.__memberState?.userId === id, owner);
  }
  await loadRenderer();
  assert.equal(historyReads, 0, 'ordinary native startup does not fetch order history');
  assert.equal(catalogReads, 0, 'native startup does not fetch prices');
  if (openPanel) {
    await tab.locator('#account-button').click();
    await tab.getByRole('tab', { name: 'Brclio 会员' }).click();
    await tab.getByRole('radio', { name: /日会员/ }).waitFor();
  }
  return { tab, loadRenderer, access: createXhsAccess(account.readXhsMembership), membershipReads: () => membershipReads,
    async close() { await tab.close(); await account.close(); } };
}
async function refreshDesktop(tab, manually = false) {
  const before = await tab.evaluate(() => window.__memberUpdates);
  if (manually) {
    await tab.locator('[data-member="refresh"]').click();
    await tab.locator('[data-member="notice"]').filter({hasText: '会员状态、价格与订单已刷新'}).waitFor();
    await tab.waitForFunction(count => window.__memberUpdates > count, before);
  } else {
    await tab.evaluate(() => window.dispatchEvent(new Event('brclio:resume')));
    await tab.waitForFunction(count => window.__memberUpdates > count, before);
  }
  return tab.evaluate(() => window.__memberState);
}
async function verifyPausedAlipay(tab) {
  const methods = tab.locator('[data-member="providers"]').getByRole('radio');
  assert.deepEqual(await methods.evaluateAll(inputs => inputs.map(input => input.value)), ['wechat', 'alipay']);
  const wechat = methods.first(), alipay = methods.last();
  assert.equal(await wechat.isChecked(), true);
  assert.equal(await alipay.evaluate(input => input.disabled), true);
  assert.equal(await alipay.getAttribute('aria-disabled'), 'true');
  const disabledMethod = tab.locator('.member-method').filter({ has: tab.locator('input[value="alipay"]') });
  const tooltip = disabledMethod.getByRole('tooltip');
  await disabledMethod.getByText('暂不可用', { exact: true }).hover();
  assert.equal(await tooltip.innerText(), '支付宝通道暂不可用，请先使用微信支付');
  assert.equal(await disabledMethod.evaluate(el => getComputedStyle(el).cursor), 'not-allowed');
  assert.deepEqual(await disabledMethod.evaluate(label => {
    const pill = getComputedStyle(label.querySelector('input + span'));
    const icon = getComputedStyle(label.querySelector('.member-provider-mark'));
    const tag = getComputedStyle(label.querySelector('.member-method-tag'));
    return [pill.borderTopStyle, pill.boxShadow, icon.filter, icon.opacity, tag.fontSize];
  }), ['dashed', 'none', 'grayscale(1)', '0.45', '11px']);
  const pill = await disabledMethod.boundingBox(), bubble = await tooltip.boundingBox();
  assert(bubble.y + bubble.height < pill.y && Math.abs(bubble.x + bubble.width / 2 - pill.x - pill.width / 2) <= 1);
  await tab.mouse.click(pill.x + pill.width / 2, pill.y + pill.height / 2);
  assert.equal(await wechat.isChecked(), true);
  assert.equal(await alipay.isChecked(), false);
  assert.equal(await tab.locator('[data-member="scan"]').isVisible(), true);
  return { wechat, alipay };
}
async function verifySitePaymentLayout(width) {
  await control('buy').filter({ hasText: '¥2.99' }).waitFor();
  const group = page.locator('.site-membership .member-payment');
  const wide = width === 1440;
  const parts = wide ? 'legend, .member-method > span, .member-buy' : '.member-method > span';
  const boxes = await group.locator(parts).evaluateAll(nodes => nodes.map(node => {
    const { y, height } = node.getBoundingClientRect();
    return { center: y + height / 2, height, overflow: node.scrollWidth - node.clientWidth };
  }));
  assert.equal(boxes.length, wide ? 4 : 2);
  assert(boxes.every(box => Math.abs(box.center - boxes[0].center) <= 1 && box.overflow <= 1),
    'Payment controls should fit and align at ' + width + 'px: ' + JSON.stringify(boxes));
  const [wechat, alipay] = wide ? boxes.slice(1, 3) : boxes;
  assert.equal(wechat.height, alipay.height);
}
async function verifyRestoredAlipay() {
  // Flip only the feature flag in the in-memory web bundle. All APIs and the checkout remain intercepted.
  const asset = accountPage['/account.js'];
  const body = asset.body.replace(/(id: 'alipay', label: '支付宝', enabled: )false/, '$1true');
  assert(body !== asset.body, 'fixture must find the Alipay configuration');
  await page.route(origin + '/account.js', route => route.fulfill({ ...asset, body }));
  await page.goto(origin + '/account');
  await viewTab('membership').click();
  const methods = control('providers');
  await methods.locator('input[value="alipay"]:enabled').waitFor();
  assert.equal(await methods.locator('input:checked').inputValue(), 'wechat');
  assert.equal(await methods.locator('.member-method-tag, [role="tooltip"], [aria-disabled="true"]').count(), 0);
  await methods.getByText('支付宝', { exact: true }).click();
  assert.equal(await methods.locator('input:checked').inputValue(), 'alipay');
  assert.equal(await control('scan').isHidden(), true);
  await control('buy').click();
  await page.waitForURL('https://pay.bornforthis.cn/**');
  assert.equal(entries.at(-1).provider, 'alipay');
  assert.equal(entries.at(-1).channel, 'page');
}
async function verifyPendingCheckout() {
  const future = '2090-01-01T00:00:00Z';
  const checkoutUrl = 'https://pay.bornforthis.cn/checkout/replacement#token=offline-fixture';
  // Only an unbound, unpaid order on a disabled provider may stop blocking a new checkout.
  for (const [owner, patch] of [
    ['alipay-bound', { paymentBound: true, expiresAt: future }],
    ['alipay-paid', { paymentStatus: 'PAID' }],
    ['wechat-pending', { provider: 'wechat', channel: 'native' }],
    ['alipay-recent', { createdAt: new Date(Date.now() - 8 * 60000).toISOString() }],
    ['alipay-stale', {}],
  ]) {
    const legacy = { userId: owner, id: secondId, requestId: crypto.randomUUID(), mode: 'live',
      sku: 'member_day', subject: '日会员', amount, quotedAmount: amount, provider: 'alipay', channel: 'page',
      paymentStatus: 'PENDING', entitlementStatus: 'pending', paymentBound: false, expiresAt: null,
      createdAt: new Date(Date.now() - 3600000).toISOString(), ...patch };
    const key = 'brclio.membership.order.v1.' + owner;
    const draft = { expectedUserId: owner, orderId: legacy.id, requestId: legacy.requestId, sku: legacy.sku,
      amount, provider: legacy.provider, channel: legacy.channel };
    const orders = [legacy], purchases = [];
    const account = await openDesktopAccount(owner, {
      orders, storageState: { cookies: [], origins: [{ origin: 'https://desktop.example.test',
        localStorage: [{ name: key, value: JSON.stringify(draft) }] }] },
      purchase(input) {
        purchases.push(input);
        const created = { ...legacy, ...input, id: orderId, paymentBound: true, expiresAt: future };
        orders.unshift(created);
        return { userId: owner, order: created, checkoutUrl };
      },
    });
    const { tab } = account;
    const member = name => tab.locator('[data-member="' + name + '"]');
    const saved = () => tab.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
    try {
      await member('history').locator('summary').click();
      await member('singleOrder').filter({ hasText: '日会员' }).waitFor();
      assert.equal(await member('providers').locator('input:checked').inputValue(), 'wechat', owner);
      if (legacy.provider === 'alipay') {
        assert(await member('reopen').isHidden() || await member('reopen').isDisabled(), owner);
        await member('reopen').evaluate(button => button.click());
      } else assert.equal(await member('reopen').isEnabled(), true, owner);
      if (owner !== 'alipay-stale') {
        assert.equal(await member('buy').isDisabled(), true, owner);
        assert.equal((await saved()).requestId, legacy.requestId, owner);
        assert.equal(purchases.length, 0, owner);
        if (owner !== 'alipay-recent') continue;
        await tab.clock.fastForward(125000);
      }
      assert.equal(await member('buy').isEnabled(), true, 'expired unbound order must release without refresh: ' + owner);
      assert.equal(await saved(), null, owner);
      assert.equal(await member('reopen').isHidden(), true, owner);
      legacy.subject = '原日会员订单';
      await member('check').click();
      await member('singleOrder').filter({ hasText: legacy.subject }).waitFor();
      assert.equal(await member('buy').isEnabled(), true, owner);
      await member('buy').click();
      await tab.waitForFunction(url => window.__checkout === url, checkoutUrl);
      assert.equal(purchases.length, 1, owner);
      assert.notEqual(purchases[0].requestId, legacy.requestId, owner);
      assert.equal(purchases[0].provider, 'wechat');
      assert.equal(purchases[0].channel, 'native');
      assert.equal((await saved()).requestId, purchases[0].requestId);
      assert.equal(await member('buy').isDisabled(), true, 'the new WeChat order blocks duplicate payment');
    } finally { await account.close(); }
  }
}
async function mutateThenResume(patch) {
  Object.assign(order, patch);
  const count = reads;
  await page.evaluate(() => window.dispatchEvent(new Event('brclio:resume')));
  await page.waitForFunction(() => true);
  for (let i = 0; reads <= count && i < 60; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(reads > count, 'resume should query this order');
}
await page.route('**/*', async route => {
  const req = route.request(), url = new URL(req.url());
  const respond = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (url.origin === 'https://pay.bornforthis.cn') {
    checkoutCount++; return route.fulfill({ contentType: 'text/html', body: '<title>Fixture checkout</title>' });
  }
  if (url.origin !== origin) return route.abort();
  if (Object.hasOwn(accountPage, url.pathname)) return route.fulfill(accountPage[url.pathname]);
  if (url.pathname === '/api/account/session') {
    const snapshot = { user: userId && { id: userId, username: userId }, csrf: userId ? 'fixture-' + userId : null, passwordEnabled: true };
    if (holdSessionRead) {
      const notify = holdSessionRead; holdSessionRead = null;
      await new Promise(resolve => { releaseSessionRead = resolve; notify(); });
    }
    return respond(snapshot);
  }
  if (url.pathname === '/api/account/data') return respond({ userId, preferences: {} });
  if (url.pathname === '/api/account/logout') { userId = null; return respond({}); }
  if (url.pathname === '/api/account/login') { userId = 'second'; return respond({}); }
  const base = '/api/account/membership';
  if (url.pathname === base) {
    const snapshot = memberFor(userId);
    if (holdMemberRead) {
      const notify = holdMemberRead; holdMemberRead = null;
      await new Promise(resolve => { releaseMemberRead = resolve; notify(); });
    }
    return respond(snapshot);
  }
  if (url.pathname === base + '/catalog') return respond(catalogFor(userId));
  if (url.pathname === base + '/orders' && req.method() === 'GET') return respond({ userId, orders: order?.userId === userId ? [order] : [] });
  if (url.pathname === base + '/orders' && req.method() === 'POST') {
    const input = req.postDataJSON();
    entries.push(input);
    assert.equal(input.expectedUserId, userId);
    assert.equal(req.headers()['x-csrf-token'], 'fixture-' + userId);
    if (nextAction === 'reprice') { amount = '3.10'; nextAction = ''; return respond({ code: 'QUOTE_CHANGED', error: '报价变化' }, 409); }
    order = { id: userId === 'first' ? orderId : secondId, userId, requestId: input.requestId, mode: 'live',
      sku: input.sku, amount: input.amount, quotedAmount: input.amount, provider: input.provider, channel: input.channel,
      paymentStatus: 'PENDING', entitlementStatus: 'pending', paymentBound: true, expiresAt: '2090-01-01T00:00:00Z' };
    if (nextAction === 'disabled') {
      allowed = false; nextAction = ''; order.paymentBound = false; order.expiresAt = null;
      return respond({ order, code: 'PAYMENTS_DISABLED', error: '暂时停收' }, 503);
    }
    return respond({ userId, order, checkoutUrl: 'https://pay.bornforthis.cn/checkout/example#token=fixture-only' });
  }
  if (url.pathname.startsWith(base + '/orders/')) {
    reads++;
    const snapshot = order && { ...order }, owner = userId;
    if (holdNext) {
      holdNext = false;
      await new Promise(resolve => { heldRead = resolve; });
    }
    if (!snapshot || snapshot.userId !== owner || !url.pathname.endsWith('/' + snapshot.id)) return respond({ error: '找不到订单' }, 404);
    return respond({ userId: owner, order: snapshot });
  }
  return route.fulfill({ status: 404, body: '' });
});
try {
  await page.addInitScript(observeMembership);
  let buyer = await openDesktopAccount(userId);
  await buyer.tab.getByRole('radio', { name: /日会员/ }).waitFor();
  assert.equal(await buyer.tab.getByRole('radio', { name: /日会员/ }).isChecked(), true);
  assert.equal(await buyer.tab.locator('.member-plan').count(), 1);
  const profileTab = buyer.tab.getByRole('tab', { name: '个人资料' });
  const openMembership = () => buyer.tab.evaluate(() => window.dispatchEvent(new Event('brclio:open-membership')));
  await profileTab.click();
  await buyer.tab.locator('#account-link-github').click();
  await buyer.tab.locator('#account-confirm-link').waitFor();
  await openMembership();
  assert.equal(await profileTab.getAttribute('aria-selected'), 'true', 'an external membership entry preserves an in-progress identity review');
  await buyer.tab.locator('#account-cancel-link').click();
  assert.equal(await buyer.tab.locator('#account-password-choice button:disabled').count(), 0, 'identity review must not disable a later password confirmation');
  await openMembership();
  await buyer.tab.locator('#account-panel-membership').waitFor();
  assert.equal(await buyer.tab.locator('[data-member="refresh"]').isEnabled(), true, 'membership actions recover after canceling a link');
  let holdOtherMember, otherOrderRead;
  const other = await openDesktopAccount('other', {
    beforeMemberReply: () => holdOtherMember?.(),
    beforeOrderReply: () => otherOrderRead?.(),
  });
  for (const feature of permissions) await assert.rejects(buyer.access.requireFeature(feature), { status: 403 });
  await page.goto(origin + '/account');
  await page.locator('.account-root[aria-busy="false"] #account-nickname').waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  const nickname = await page.locator('#account-nickname').boundingBox();
  const username = await page.locator('#account-edit-username').boundingBox();
  assert.ok(Math.abs(nickname.y - username.y) < nickname.height && nickname.x + nickname.width <= username.x,
    'desktop nickname and username fields should share a row');
  const surface = await page.locator('#account-controls').boundingBox();
  assert.ok(surface.width > 1440 * 0.65, 'desktop account controls should occupy most of the viewport width');
  await viewTab('profile').focus();
  await page.keyboard.press('End');
  assert.equal(await viewTab('preferences').evaluate(tab => tab === document.activeElement && tab.getAttribute('aria-selected') === 'true'), true);
  await page.keyboard.press('Home');
  assert.equal(await viewTab('profile').evaluate(tab => tab === document.activeElement && tab.getAttribute('aria-selected') === 'true'), true);
  const orientation = await page.getByRole('tablist').getAttribute('aria-orientation');
  await page.keyboard.press(orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight');
  assert.equal(await viewTab('security').evaluate(tab => tab === document.activeElement && tab.getAttribute('aria-selected') === 'true'), true);
  await viewTab('membership').click();
  await verifySitePaymentLayout(1440);
  const site = await verifyPausedAlipay(page);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), legacyKey), null);
  await site.alipay.evaluate(input => { input.checked = true; });
  await control('buy').click();
  await control('refresh').click();
  await notice('会员状态、价格与订单已刷新');
  assert.equal(entries.length, 0);
  assert.equal(await site.wechat.isChecked(), true);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const name of ['profile', 'security', 'preferences', 'membership']) {
      const tab = viewTab(name);
      await tab.click();
      const panel = page.locator('#' + await tab.getAttribute('aria-controls'));
      assert.equal(await tab.getAttribute('aria-selected'), 'true');
      assert.equal(await panel.isVisible(), true);
      assert.equal(await panel.getAttribute('aria-labelledby'), await tab.getAttribute('id'));
      assert.equal(await page.getByRole('tabpanel').count(), 1, 'only the selected account section should be exposed');
      assert.equal(await page.locator('#account-logout').isVisible(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true,
        `${name} should fit at ${width}px`);
    }
    await verifySitePaymentLayout(width);
  }
  await control('scan').waitFor();
  // A changed quote needs an explicit second purchase with a different business id.
  nextAction = 'reprice'; await control('buy').click();
  await notice('价格已变化');
  assert.equal(checkoutCount, 0);
  nextAction = 'disabled'; await control('buy').click();
  await notice('收款尚未开放');
  assert.equal(checkoutCount, 0); assert.equal(await control('buy').isDisabled(), true);
  assert.notEqual(entries[0].requestId, entries[1].requestId);
  assert.equal(entries[1].amount, '3.10');
  assert.notEqual(entries[0].requestId, legacyDraft.requestId);
  allowed = true; await control('refresh').click();
  await control('reopen').click();
  await page.waitForURL('https://pay.bornforthis.cn/**');
  assert.equal(checkoutCount, 1);
  assert.equal(entries[1].requestId, entries[2].requestId);
  await page.goto(origin + '/account?order=' + order.id + '&paid=true');
  await control('orderDetail').filter({ hasText: '等待付款' }).waitFor();
  assert.equal(await viewTab('membership').getAttribute('aria-selected'), 'true');
  const storage = await page.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!storage.includes('token=') && !storage.includes('checkout'));
  assert.ok(!(await memberStatus.innerText()).includes('有效至'));
  await notice('正在等待付款结果');
  const beforeHidden = reads;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus'));
  });
  await page.clock.fastForward(16000);
  assert.equal(reads, beforeHidden);
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/' + order.id)),
    page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); }),
  ]);
  assert.ok(reads > beforeHidden);
  await mutateThenResume({ paymentStatus: 'PAID' });
  await notice('正在等待本单权益开通');
  assert.ok(!(await memberStatus.innerText()).includes('有效至'));
  assert.equal((await refreshDesktop(buyer.tab)).active, false, 'payment alone does not grant client permissions');
  membershipExpirations.set(order.userId, new Date(Date.now() + 24 * 3600000).toISOString());
  await mutateThenResume({ entitlementStatus: 'committed' });
  await notice('本单会员权益已生效'); await memberStatus.filter({ hasText: '会员有效至' }).waitFor();
  const webState = await page.evaluate(() => window.__memberState);
  assert.deepEqual(webState, memberFor(order.userId));
  assert.equal((await refreshDesktop(buyer.tab)).active, false);
  assert.equal(buyer.membershipReads(), 1, 'foreground and feature checks use the local credential');
  assert.equal((await refreshDesktop(buyer.tab, true)).active, true);
  await buyer.tab.locator('[data-member="notice"]').filter({ hasText: '会员状态、价格与订单已刷新' }).waitFor();
  assert.equal(buyer.membershipReads(), 2, 'explicit sync discovers an external purchase');
  for (const feature of permissions) await buyer.access.requireFeature(feature);
  await buyer.close();
  buyer = await openDesktopAccount(order.userId);
  assert.deepEqual(await refreshDesktop(buyer.tab), { ...webState, localCredential: true });
  assert.equal(buyer.membershipReads(), 1, 'full restart runs a single background synchronization');
  assert.equal(await buyer.tab.locator('[data-member="badge"]').innerText(), await memberStatus.innerText());
  assert.equal(await buyer.tab.locator('#account-button span').innerText(), order.userId + ' · 会员');
  assert.deepEqual(await refreshDesktop(other.tab), { ...memberFor('other'), localCredential: true });
  assert.equal(await other.tab.locator('#account-button span').innerText(), 'other');
  for (const feature of permissions) {
    const signal = await buyer.access.requireFeature(feature);
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    await assert.rejects(other.access.requireFeature(feature), { status: 403 });
  }
  // Explicit synchronization applies both a cross-device upgrade and a later loss of access.
  const webOrder = order;
  order = { ...order, id: secondId, userId: 'other', paymentStatus: 'PENDING', entitlementStatus: 'pending' };
  const started = Promise.withResolvers(), proceed = Promise.withResolvers(), orderChecked = Promise.withResolvers();
  holdOtherMember = () => { holdOtherMember = null; started.resolve(); return proceed.promise; };
  await other.tab.locator('[data-member="refresh"]').click();
  await started.promise;
  const entitlementExpiresAt = new Date(Date.now() + 24 * 3600000).toISOString();
  membershipExpirations.set('other', entitlementExpiresAt);
  Object.assign(order, {paymentStatus: 'PAID', entitlementStatus: 'committed', entitlementExpiresAt});
  const checkOrder = other.tab.locator('[data-member="check"]');
  await other.tab.locator('[data-member="history"] > summary').click();
  otherOrderRead = orderChecked.resolve;
  await checkOrder.click(); await orderChecked.promise;
  await other.tab.locator('[data-member="orderDetail"]').filter({hasText: '已付款'}).waitFor();
  proceed.resolve();
  await other.tab.locator('[data-member="badge"]').filter({ hasText: '会员有效至' }).waitFor();
  await other.tab.locator('[data-member="notice"]').filter({ hasText: '本单会员权益已生效' }).waitFor();
  assert.equal(await other.tab.locator('[data-member="availability"]').textContent(), '');
  assert.equal(await other.tab.locator('[data-member="buy"]').isEnabled(), true, 'a synced payment releases the purchase controls');
  assert.equal(other.membershipReads(), 3);
  assert.equal((await other.access.requireFeature('xhsProfileBatch')).aborted, false);
  order.entitlementExpiresAt = new Date(Date.now() - 60000).toISOString();
  membershipExpirations.set('other', order.entitlementExpiresAt);
  const previousUpdates = await other.tab.evaluate(() => window.__memberUpdates);
  await checkOrder.click();
  await other.tab.waitForFunction(previous => window.__memberUpdates > previous, previousUpdates);
  assert.equal(other.membershipReads(), 4);
  await assert.rejects(other.access.requireFeature('xhsProfileBatch'), { status: 403 });
  order = webOrder;
  await buyer.close(); await other.close();
  const inbox = Promise.withResolvers(), startup = Promise.withResolvers();
  membershipExpirations.set(order.userId, new Date(Date.now() - 60000).toISOString());
  const withBell = await openDesktopAccount(order.userId, {openPanel: false, readUnread: () => inbox.promise,
    beforeMemberReply: () => startup.promise});
  assert.equal(await withBell.tab.evaluate(() => window.__memberState?.active), true, 'cached membership appears while inbox service is delayed');
  assert.equal((await refreshDesktop(withBell.tab)).active, true, 'resuming uses local rights while the startup request is pending');
  await withBell.access.requireFeature('xhsOriginalVideo');
  inbox.resolve(3);
  await withBell.tab.waitForFunction(() => window.__unread === 3);
  startup.resolve();
  await withBell.tab.waitForFunction(() => window.__memberState?.active === false);
  await assert.rejects(withBell.access.requireFeature('xhsOriginalVideo'), {status: 403});
  await withBell.loadRenderer();
  await refreshDesktop(withBell.tab);
  assert.equal(withBell.membershipReads(), 1, 'focus, feature checks and renderer reload share the single process-start check');
  await withBell.close();
  const renewal = Promise.withResolvers();
  membershipExpirations.set(order.userId, new Date(Date.now() + 24 * 3600000).toISOString());
  const renewed = await openDesktopAccount(order.userId, {openPanel: false, beforeMemberReply: () => renewal.promise});
  assert.equal(await renewed.tab.evaluate(() => window.__memberState?.active), false);
  renewal.resolve();
  await renewed.tab.waitForFunction(() => window.__memberState?.active === true);
  assert.equal(renewed.membershipReads(), 1);
  await renewed.close();
  const offline = await openDesktopAccount(order.userId, {openPanel: false, membershipStatus: () => 503});
  await offline.tab.waitForFunction(() => window.__startupRead);
  assert.equal((await refreshDesktop(offline.tab)).active, true);
  await offline.access.requireFeature('xhsProfileBatch');
  assert.equal(offline.membershipReads(), 1, 'failed startup sync preserves the credential without polling');
  await offline.close();
  const revocation = Promise.withResolvers();
  const revoked = await openDesktopAccount(order.userId, {openPanel: false, membershipStatus: () => 401,
    beforeMemberReply: () => revocation.promise});
  assert.equal(await revoked.tab.evaluate(() => window.__memberState?.active), true);
  revocation.resolve();
  await revoked.tab.waitForFunction(() => window.__memberState === null && window.BrclioAccountSession.currentUserId() === null);
  assert.equal(revoked.membershipReads(), 1);
  await revoked.close();
  // Restore the outstanding order from the authenticated backend on a new visit.
  Object.assign(order, { entitlementStatus: 'pending', paymentStatus: 'PENDING', expiresAt: '2000-01-01T00:00:00Z' });
  await page.goto(origin + '/account');
  await viewTab('membership').click();
  await control('orderDetail').filter({ hasText: '付款时间已过' }).waitFor();
  assert.equal(await control('reopen').isHidden(), true);
  // History renders the order before the other reload requests finish and
  // start its five-minute watcher. Wait for the watcher's first order check.
  await notice('正在等待付款结果');
  await page.waitForLoadState('networkidle');
  await page.clock.fastForward(301000);
  await notice('自动查询已暂停');
  await page.waitForLoadState('networkidle');
  const stopped = reads;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(reads, stopped);
  Object.assign(order, { paymentStatus: 'CLOSED' }); await control('check').click();
  await control('orderDetail').filter({ hasText: '订单已关闭' }).waitFor();
  assert.equal(await control('buy').isDisabled(), false);
  // A valid late payment on a closed order becomes visible through manual lookup.
  Object.assign(order, { paymentStatus: 'PAID', entitlementStatus: 'committed' });
  await control('check').click(); await notice('本单会员权益已生效');
  // The previous account's pending response cannot re-enable its member badge after logout.
  holdNext = true;
  await control('check').click();
  for (let i = 0; !heldRead && i < 60; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(heldRead);
  await page.locator('#account-logout').click();
  await page.locator('#account-login-form').waitFor();
  await page.locator('#account-identifier').fill('second');
  await page.locator('#account-login-password').fill('fixture-password');
  await page.locator('#account-login-form button[type=submit]').click();
  await page.locator('#account-profile-name').filter({ hasText: 'second' }).waitFor();
  heldRead();
  await viewTab('membership').click();
  await memberStatus.filter({ hasText: '普通账号' }).waitFor();
  await control('orderDetail').filter({hasText: '暂无会员订单'}).waitFor();
  assert.equal(await control('orderRef').isHidden(), true);
  assert.equal(await control('orderRef').locator('code').textContent(), '');
  assert.equal(await control('orderList').locator('[role=option]').count(), 0);
  // Another tab changes the cookie while the previous foreground membership read is delayed.
  await viewTab('profile').click();
  await page.locator('#account-nickname').fill('昵称草稿');
  await viewTab('security').click();
  await page.locator('#account-new-password').fill('unsaved-fixture-password');
  membershipExpirations.set(userId, new Date(Date.now() + 24 * 3600000).toISOString());
  const foregroundRead = new Promise(resolve => { holdMemberRead = resolve; });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await foregroundRead;
  assert.equal(await page.locator('#account-nickname').inputValue(), '昵称草稿');
  assert.equal(await page.locator('#account-new-password').inputValue(), 'unsaved-fixture-password');
  userId = 'third';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#account-profile-name').filter({ hasText: 'third' }).waitFor();
  releaseMemberRead();
  await memberStatus.filter({ hasText: '普通账号' }).waitFor();
  assert.equal(await page.locator('#account-nickname').inputValue(), '');
  assert.equal(await page.locator('#account-new-password').inputValue(), '');
  // Recover an anonymous tab after a login elsewhere and reject an older session response.
  userId = null;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#account-login-form').waitFor();
  userId = 'fourth';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#account-profile-name').filter({ hasText: 'fourth' }).waitFor();
  const slowSession = new Promise(resolve => { holdSessionRead = resolve; });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await slowSession;
  userId = 'fifth';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#account-profile-name').filter({ hasText: 'fifth' }).waitFor();
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/account/session'),
    Promise.resolve().then(() => releaseSessionRead()),
  ]);
  await viewTab('membership').click();
  await control('buy').filter({ hasText: '¥3.10' }).waitFor();
  nextAction = 'reprice';
  await control('buy').click();
  await notice('价格已变化');
  assert.equal(entries.at(-1).expectedUserId, 'fifth');
  assert.equal(await page.locator('#account-profile-name').textContent(), 'fifth');

  const owner = 'card-purchase';
  const previousOrder = { ...order, userId: owner, id: secondId, sku: 'member_day', subject: '日会员',
    createdAt: '2026-11-03T10:15:00Z', paymentStatus: 'CLOSED', entitlementStatus: 'pending' };
  const orders = [previousOrder], purchases = [];
  const checkoutUrl = 'https://pay.bornforthis.cn/checkout/cards#token=offline-fixture';
  const products = [
    { sku: 'member_day', subject: 'Brclio 日会员', entitlement: '24 小时', amount: '2.99' },
    { sku: 'member_month', subject: 'Brclio 月会员', entitlement: '30 天 Brclio 会员。', amount: '29.90', description: '测试计费规则' },
    { sku: 'member_week', subject: 'Brclio 周会员', entitlement: '7 天', amount: '16.80' },
    { sku: 'member_year', subject: 'Brclio 年会员', entitlement: '365 天', amount: '73.00' },
  ];
  const payment = Promise.withResolvers();
  let memberStatusCode = 200, statusReads = 0;
  const cards = await openDesktopAccount(owner, {
    membershipStatus: () => memberStatusCode,
    beforeOrderReply: () => { statusReads++; },
    products, orders,
    async purchase(input) {
      purchases.push(input);
      await payment.promise;
      const created = { ...previousOrder, ...input, quotedAmount: input.amount, id: orderId, subject: '月会员',
        paymentBound: true, paymentStatus: 'PENDING', expiresAt: '2090-01-01T00:00:00Z' };
      orders.unshift(created);
      return { userId: owner, order: created, checkoutUrl };
    },
  });
  const cardControl = key => cards.tab.locator('[data-member="' + key + '"]');
  const disclosure = cardControl('history');
  assert.equal(await disclosure.evaluate(el => el.open), false);
  assert.equal(await cards.tab.locator('#account-panel-membership select').count(), 0);
  await disclosure.locator('summary').click();
  assert.equal(await cardControl('orders').isHidden(), true, 'only one order is a static row');
  await cardControl('singleOrder').filter({hasText: '已关闭'}).waitFor();
  Object.assign(previousOrder, { paymentStatus: 'PENDING', quoteChanged: true });
  await cardControl('check').click();
  await cardControl('singleOrder').filter({hasText: '报价已变更'}).waitFor();
  assert.equal(await cardControl('reopen').isHidden(), true);
  Object.assign(previousOrder, { paymentStatus: 'CLOSED', quoteChanged: false });
  await cardControl('check').click();
  await cardControl('orderDetail').filter({hasText: '订单已关闭'}).waitFor();
  assert.equal(statusReads, 2);
  await disclosure.locator('summary').click();
  const plans = cards.tab.locator('.member-plan');
  assert.deepEqual(await plans.locator('strong').allTextContents(), ['日会员', '周会员', '月会员', '年会员']);
  assert.deepEqual(await plans.locator('.member-period').allTextContents(), ['24 小时', '7 天', '30 天', '365 天']);
  assert.deepEqual(await plans.locator('.member-value').allTextContents(), ['短期尝鲜', '约 ¥2.40/天', '约 ¥1.00/天', '约 ¥0.20/天']);
  assert.equal(await plans.filter({ hasText: '推荐' }).locator('input').inputValue(), 'member_year');
  for (const product of products) {
    const card = plans.filter({hasText: product.subject.replace('Brclio ', '')});
    await card.click();
    assert.equal(await cardControl('buy').innerText(), '确认支付 ¥' + product.amount);
    assert.equal(await card.locator('input').isChecked(), true);
  }
  await plans.filter({ hasText: '月会员' }).click();
  assert.equal(await plans.filter({ hasText: '测试计费规则' }).count(), 0);
  await cards.tab.locator('.member-info button').hover();
  await cards.tab.getByRole('tooltip').filter({hasText: '测试计费规则'}).waitFor();
  const { wechat, alipay } = await verifyPausedAlipay(cards.tab);
  // Stale selection must neither submit a disabled provider nor survive catalog refresh.
  await alipay.evaluate(input => { input.checked = true; });
  await cardControl('buy').click();
  assert.equal(await cardControl('buy').getAttribute('aria-busy'), 'false');
  assert.equal(purchases.length, 0);
  products[1].amount = '31.20';
  await refreshDesktop(cards.tab, true);
  assert.equal(await wechat.isChecked(), true);
  assert.equal(await cardControl('buy').innerText(), '确认支付 ¥31.20');
  assert.equal(await cardControl('scan').isVisible(), true);
  products[1].amount = '29.90';
  await refreshDesktop(cards.tab, true);
  await cards.tab.getByRole('button', { name: '确认支付 ¥29.90' }).click();
  await cardControl('buy').filter({hasText: '支付处理中'}).waitFor();
  assert.equal(await cardControl('buy').isDisabled(), true);
  payment.resolve();
  await cards.tab.waitForFunction(url => window.__checkout === url, checkoutUrl);
  assert.equal(purchases.length, 1);
  assert.deepEqual(purchases[0], {
    expectedUserId: owner, sku: 'member_month', amount: '29.90', provider: 'wechat', channel: 'native',
    requestId: purchases[0].requestId,
  });
  assert.match(purchases[0].requestId, /^[\da-f-]{36}$/i);
  assert.equal(await disclosure.evaluate(el => el.open), true);
  assert.equal(await cardControl('orderCount').textContent(), '会员订单 (2)');
  assert.match(await cardControl('availability').textContent(), /1 笔待核实订单/);
  await cardControl('currentOrder').filter({hasText: '待支付'}).waitFor();
  assert.equal(await cardControl('buy').isDisabled(), true);
  await cardControl('copyOrder').click();
  assert.equal(await cards.tab.evaluate(() => window.__copied), orderId);
  assert.equal(await cardControl('copyOrder').getAttribute('data-copied'), 'true');
  const list = cards.tab.getByRole('listbox', { name: '会员订单' });
  await cardControl('orders').click();
  await list.getByRole('option', {selected: true}).filter({hasText: '月会员'}).waitFor();
  await cards.tab.keyboard.press('ArrowDown');
  const priorReads = statusReads;
  orders[0].paymentStatus = 'PAID';
  await cards.tab.clock.fastForward(16000);
  await list.getByRole('option', { selected: true }).filter({ hasText: '已支付' }).waitFor();
  assert(statusReads > priorReads);
  assert.equal(await list.getByRole('option').filter({hasText: '日会员'}).evaluate(el => el === document.activeElement), true);
  await cards.tab.keyboard.press('Escape');
  assert.equal(await list.isVisible(), false);
  assert.equal(await cards.tab.locator('#account-dialog').isVisible(), true);
  await cardControl('orders').click();
  await list.getByRole('option').filter({ hasText: '日会员' }).click();
  await cardControl('orderDetail').filter({ hasText: '订单已关闭' }).waitFor();
  assert.equal(await cardControl('copyOrder').getAttribute('data-copied'), null);
  await cardControl('copyOrder').click();
  assert.equal(await cards.tab.evaluate(() => window.__copied), secondId);
  // A committed payment survives an unavailable entitlement service and a closed renderer.
  memberStatusCode = 503;
  Object.assign(orders[0], {paymentStatus: 'PAID', entitlementStatus: 'committed'});
  membershipExpirations.set(owner, new Date(Date.now() + 24 * 3600000).toISOString());
  await cardControl('orders').click();
  await cards.tab.keyboard.press('ArrowDown');
  await cards.tab.keyboard.press('Enter');
  await cardControl('currentOrder').filter({hasText: '已支付'}).waitFor();
  await cardControl('notice').filter({hasText: '暂未取得本单状态'}).waitFor();
  const storageState = await cards.tab.context().storageState();
  assert.ok(storageState.origins[0].localStorage.some(item => item.value.includes(orderId)));
  await cards.close();
  memberStatusCode = 200;
  const restored = await openDesktopAccount(owner, {orders, storageState, openPanel: false, membershipStatus: () => memberStatusCode});
  await restored.tab.waitForFunction(() => window.__memberState?.active === true);
  await restored.tab.waitForFunction(() => localStorage.getItem('brclio.membership.order.v1.card-purchase') === null);
  const recoveryReads = restored.membershipReads();
  assert.ok(recoveryReads >= 1 && recoveryReads <= 2, 'recovery only queries membership for startup and the committed payment');
  await restored.tab.clock.fastForward(24 * 3600000 + 500);
  await restored.tab.waitForFunction(() => window.__memberState?.active === false && !window.__memberState.permissions.xhsOriginalVideo);
  assert.equal(restored.membershipReads(), recoveryReads, 'timer expires the renderer grant locally');
  const revokedTab = restored.tab;
  await revokedTab.locator('#account-button').click();
  await revokedTab.getByRole('tab', {name: 'Brclio 会员'}).click();
  membershipExpirations.set(owner, new Date(Date.now() + 72 * 3600000).toISOString());
  assert.equal((await refreshDesktop(revokedTab, true)).active, true);
  memberStatusCode = 503;
  await revokedTab.locator('[data-member="refresh"]').click();
  await revokedTab.locator('[data-member="notice"]').filter({hasText: '部分会员信息未能同步'}).waitFor();
  assert.equal(await revokedTab.evaluate(() => window.__memberState.active), true);
  memberStatusCode = 401;
  await revokedTab.locator('[data-member="refresh"]').click();
  await revokedTab.locator('#account-login-form').waitFor();
  assert.equal(await revokedTab.evaluate(() => window.__memberState), null);
  await restored.close();
  const orderOwner = 'revoked-order';
  membershipExpirations.set(orderOwner, new Date(Date.now() + 86400000).toISOString());
  const badOrderSession = await openDesktopAccount(orderOwner, {
    orders: [{...previousOrder, userId: orderOwner}], orderStatus: () => 401,
  });
  await badOrderSession.tab.waitForFunction(() => window.__startupRead && window.__memberState?.active);
  await badOrderSession.tab.locator('[data-member="history"] > summary').click();
  await badOrderSession.tab.locator('[data-member="check"]').click();
  await badOrderSession.tab.locator('#account-login-form').waitFor();
  assert.equal(await badOrderSession.tab.evaluate(() => window.__memberState), null);
  await badOrderSession.close();
  await verifyPendingCheckout();
  // An administrator can grant permanent access while a checkout is pending.
  // Preserve lookup and the original order, but never offer another payment.
  const previousUser = userId, savedOrder = order;
  userId = 'permanent-buyer';
  membershipExpirations.set(userId, permanentExpiry);
  order = {...previousOrder, userId, paymentStatus: 'PENDING', paymentBound: true,
    expiresAt: '2090-01-01T00:00:00Z', quoteChanged: false};
  await page.goto(origin + '/account?order=' + order.id);
  await memberStatus.filter({hasText: '永久会员'}).waitFor();
  await control('orderDetail').filter({hasText: '无需付款'}).waitFor();
  assert.equal(await control('check').isEnabled(), true);
  assert.equal(await control('orderRef').locator('code').textContent(), order.id);
  for (const key of ['reopen', 'buy']) {
    assert.equal(await control(key).isHidden(), true);
    assert.equal(await control(key).isDisabled(), true);
  }
  Object.assign(order, {paymentStatus: 'CLOSED'});
  await control('check').click();
  await control('orderDetail').filter({hasText: '订单已关闭'}).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /9999|10000|重新选择套餐/);
  userId = previousUser;
  order = savedOrder;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await memberStatus.filter({hasText: '普通账号'}).waitFor();
  await viewTab('membership').click();
  await control('buy').waitFor();
  assert.equal(await page.locator('#account-tier').textContent(), '普通会员');
  assert(entries.every(input => input.provider === 'wechat' && input.channel === 'native'));
  await verifyRestoredAlipay();
  assert.deepEqual(errors, []);
  console.log('网页会员支付、订单和账号切换通过。客户端本地授权、启动时单次后台同步、跨端续费、会话撤销、支付恢复和离线到期通过。');
} finally { heldRead?.(); releaseMemberRead?.(); releaseSessionRead?.(); await browser.close(); await rm(desktopDirectory, { recursive: true, force: true }); }
