// Offline account page and external checkout fixtures. No requests reach a payment service.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createAccountClient } from '../desktop/account.cjs';
import { createMembershipCache } from '../desktop/membership-cache.cjs';
import { createXhsAccess } from '../desktop/xhs/desktop/membership.js';

const script = (await Promise.all(['membership-contract.js', 'membership.js', 'account.js']
  .map(name => readFile(new URL('../web/' + name, import.meta.url), 'utf8')))).join('\n');
const html = await readFile(new URL('../cloudflare/src/account.html', import.meta.url), 'utf8');
const style = await readFile(new URL('../web/account.css', import.meta.url), 'utf8');
const bridge = await readFile(new URL('../web/bridge.js', import.meta.url), 'utf8');
const origin = 'https://tools.brclio.com';
const orderId = 'br_' + 'a'.repeat(43), secondId = 'br_' + 'b'.repeat(43);
const browser = await chromium.launch({ executablePath: process.env.BRCLIO_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
const desktopDirectory = await mkdtemp(join(tmpdir(), 'brclio-membership-ui-'));
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
page.setDefaultTimeout(6000);
await page.clock.install();
let userId = 'first', order, checkoutCount = 0, allowed = true, amount = '2.99';
const membershipExpirations = new Map();
const permissions = ['xhsOriginalVideo', 'xhsProfileBatch'];
let nextAction = '', heldRead, holdNext = false, reads = 0;
let holdMemberRead, releaseMemberRead;
let holdSessionRead, releaseSessionRead;
const entries = [], errors = [];
page.on('pageerror', error => errors.push(error.message));
const control = key => page.locator('[data-member="' + key + '"]');
const viewTab = name => page.locator(`[role="tab"][data-account-view="${name}"]`);
const memberStatus = page.locator('#account-meta-membership');
const notice = text => control('notice').filter({ hasText: text }).waitFor();
function memberFor(owner) {
  const expiresAt = membershipExpirations.get(owner) ?? null;
  const active = Date.parse(expiresAt) > Date.now();
  return { userId: owner, active, expiresAt,
    permissions: Object.fromEntries(permissions.map(feature => [feature, active])) };
}
function catalogFor(owner) {
  return { userId: owner, mode: 'live', currency: 'CNY', acceptingPayments: allowed,
    providers: ['alipay', 'wechat'], channels: { alipay: ['page', 'wap'], wechat: ['native'] },
    products: [{ sku: 'member_day', subject: '日会员', amount, entitlement: '24 小时' }] };
}
function observeMembership() {
  window.__memberUpdates = 0;
  window.addEventListener('brclio:membership-state', ({ detail }) => {
    window.__memberUpdates++;
    window.__memberState = detail;
  });
}
async function openDesktopAccount(owner) {
  const tab = await browser.newPage();
  const token = 'fixture-desktop-session-' + owner;
  let membershipReads = 0;
  const account = createAccountClient({
    store: { read: async () => token },
    membershipCache: createMembershipCache({ directory: join(desktopDirectory, owner) }),
    fetch: async (address, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.headers['X-Brclio-Client'], 'native');
      assert.equal(options.headers.Authorization, 'Bearer ' + token);
      const path = new URL(address).pathname;
      if (path === '/api/account/session') return Response.json({ user: { id: owner, username: owner }, passwordEnabled: true });
      if (path === '/api/account/data') return Response.json({ userId: owner, preferences: {} });
      if (path === '/api/account/membership') { membershipReads++; return Response.json(memberFor(owner)); }
      if (path === '/api/account/membership/catalog') return Response.json(catalogFor(owner));
      if (path === '/api/account/membership/orders') return Response.json({ userId: owner, orders: order?.userId === owner ? [order] : [] });
      if (order?.userId === owner && path === '/api/account/membership/orders/' + order.id) return Response.json({ userId: owner, order });
      throw new Error('Unexpected desktop fixture request: ' + path);
    },
  });
  await tab.exposeFunction('__nativeAccountRequest', input => account.request(input));
  await tab.addInitScript(observeMembership);
  await tab.addInitScript(() => { window.brclio = { accountRequest: window.__nativeAccountRequest }; });
  await tab.route('**/*', route => route.request().url() === 'https://desktop.example.test/'
    ? route.fulfill({ contentType: 'text/html', body: '<button id="account-button"><span>账号</span></button>' })
    : route.abort());
  await tab.goto('https://desktop.example.test/');
  await tab.addScriptTag({ content: bridge });
  await tab.addScriptTag({ content: script });
  await tab.locator('#account-button').click();
  await tab.locator('#account-membership > summary').click();
  const expectedBadge = memberFor(owner).active ? '会员有效至' : '普通账号';
  await tab.locator('[data-member="badge"]').filter({ hasText: expectedBadge }).waitFor();
  return { tab, access: createXhsAccess(account.readXhsMembership), membershipReads: () => membershipReads,
    async close() { await tab.close(); account.close(); } };
}
async function refreshDesktop(tab, manually = false) {
  const before = await tab.evaluate(() => window.__memberUpdates);
  if (manually) {
    await tab.locator('[data-member="refresh"]').click();
    await tab.waitForFunction(count => window.__memberUpdates > count, before);
  } else {
    await tab.evaluate(() => window.dispatchEvent(new Event('brclio:resume')));
  }
  return tab.evaluate(() => window.__memberState);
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
  if (url.pathname === '/account') return route.fulfill({ contentType: 'text/html', body: html });
  if (url.pathname === '/account.js') return route.fulfill({ contentType: 'text/javascript', body: script });
  if (url.pathname === '/account.css') return route.fulfill({ contentType: 'text/css', body: style });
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
  const other = await openDesktopAccount('other');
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
  }
  await control('buy').filter({ hasText: '¥2.99' }).waitFor();
  await control('providers').selectOption('wechat');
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
  assert.equal(entries[1].channel, 'native');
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
  assert.equal((await refreshDesktop(buyer.tab, true)).active, false);
  await buyer.tab.locator('[data-member="notice"]').filter({ hasText: '会员状态、价格与订单已刷新' }).waitFor();
  assert.equal(buyer.membershipReads(), 1, 'external checkout and ordinary refresh keep the launch decision');
  for (const feature of permissions) await assert.rejects(buyer.access.requireFeature(feature), { status: 403 });
  await buyer.close();
  buyer = await openDesktopAccount(order.userId);
  assert.deepEqual(await refreshDesktop(buyer.tab), { ...webState, validForLaunch: true });
  assert.equal(buyer.membershipReads(), 1);
  assert.equal(await buyer.tab.locator('[data-member="badge"]').innerText(), await memberStatus.innerText());
  assert.equal(await buyer.tab.locator('#account-button span').innerText(), order.userId + ' · 会员');
  assert.deepEqual(await refreshDesktop(other.tab, true), { ...memberFor('other'), validForLaunch: true });
  assert.equal(await other.tab.locator('#account-button span').innerText(), 'other');
  for (const feature of permissions) {
    const signal = await buyer.access.requireFeature(feature);
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    await assert.rejects(other.access.requireFeature(feature), { status: 403 });
  }
  // A committed order explicitly checked in this client refreshes the grant
  // immediately. A later check of an expired order keeps this launch authorized.
  const webOrder = order;
  order = { ...order, id: secondId, userId: 'other' };
  membershipExpirations.set('other', new Date(Date.now() + 24 * 3600000).toISOString());
  assert.equal((await refreshDesktop(other.tab, true)).active, false);
  const checkOrder = other.tab.locator('[data-member="check"]');
  await checkOrder.click();
  await other.tab.locator('[data-member="badge"]').filter({ hasText: '会员有效至' }).waitFor();
  assert.equal(other.membershipReads(), 2);
  assert.equal((await other.access.requireFeature('xhsProfileBatch')).aborted, false);
  membershipExpirations.set('other', new Date(Date.now() - 60000).toISOString());
  const previousUpdates = await other.tab.evaluate(() => window.__memberUpdates);
  await checkOrder.click();
  await other.tab.waitForFunction(previous => window.__memberUpdates > previous, previousUpdates);
  assert.equal(other.membershipReads(), 3);
  assert.equal((await other.access.requireFeature('xhsProfileBatch')).aborted, false);
  order = webOrder;
  await buyer.close(); await other.close();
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
  await page.locator('#account-login-form button').click();
  await page.locator('#account-profile-name').filter({ hasText: 'second' }).waitFor();
  heldRead();
  await viewTab('membership').click();
  await memberStatus.filter({ hasText: '普通账号' }).waitFor();
  assert.equal(await control('history').isHidden(), true);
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
  assert.deepEqual(errors, []);
  console.log('网页会员报价、收银台回跳、付款确认和账号切换通过。桌面客户端在前台恢复和普通刷新期间保持启动时的会员状态，重开后取得网页购买的权益，在客户端确认订单后立即更新。');
} finally { heldRead?.(); releaseMemberRead?.(); releaseSessionRead?.(); await browser.close(); await rm(desktopDirectory, { recursive: true, force: true }); }
