// One desktop inviter and a separate web session share a local account service.
// Mail, the repository and the catalog are fixtures. No external requests.
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from '@playwright/test';
import {handleAccount} from '../cloudflare/src/accounts.js';
import {repositoryFixture} from '../cloudflare/test/fixtures/private-record-store.js';
import {createAccountClient} from '../desktop/account.cjs';
import {createMembershipCache} from '../desktop/membership-cache.cjs';
import {accountPage} from './site-account-fixture.mjs';

const origin = 'https://tools.brclio.com';
const env = {SESSION_SECRET: crypto.randomUUID(), SMTP_EMAIL: 'test@example.org', SMTP_APP_PASSWORD: 'fixture',
  GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'fixture', GITHUB_OAUTH_CLIENT_ID: 'test', GITHUB_OAUTH_CLIENT_SECRET: 'fixture',
  BRCLIO_PAY_CLIENT_ID: 'brclio', BRCLIO_PAY_API_SECRET: crypto.randomUUID(),
  BRCLIO_PAY_WEBHOOK_SECRET: crypto.randomUUID(), BRCLIO_PAY_PURCHASES_ENABLED: 'true'};
const codes = new Map(), repo = repositoryFixture();
const service = request => handleAccount(request, env, {
  accountStore: repo.store, sendRegistrationCode: async (_, email, code) => codes.set(email, code),
  paymentFetch: async url => {
    assert.equal(new URL(url).pathname, '/api/v1/catalog');
    return Response.json({clientId: 'brclio', currency: 'CNY', mode: 'live', enabled: true, acceptingPayments: true,
      providers: ['wechat'], channels: {wechat: ['native']}, skus: Object.fromEntries([
        ['day', '日', '24 小时', '2.99'], ['week', '周', '7 天', '9.99'],
        ['month', '月', '30 天', '29.99'], ['year', '年', '365 天', '99.99'],
      ].map(([term, name, entitlement, amount]) => ['member_' + term, {subject: name + '会员', entitlement, amount, enabled: true}]))});
  },
});
const directory = await mkdtemp(join(tmpdir(), 'brclio-rewards-'));
const output = 'artifacts/membership-rewards';
await mkdir(output, {recursive: true});
const account = createAccountClient({directory, membershipCache: createMembershipCache({directory}),
  fetch: (url, init) => service(new Request(url, init))});
const browser = await chromium.launch({executablePath: process.env.BRCLIO_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
const member = (page, key) => page.locator('[data-member="' + key + '"]');
const shot = (page, name) => page.screenshot({path: join(output, name + '.png'), fullPage: true, animations: 'disabled'});
const errors = [];
try {
  const desktop = await browser.newPage({viewport: {width: 1000, height: 740}});
  const site = await browser.newPage({viewport: {width: 390, height: 844}});
  for (const page of [desktop, site]) {
    page.setDefaultTimeout(7000);
    page.on('pageerror', error => errors.push(error.message));
  }
  await desktop.exposeFunction('accountRequest', input => account.request(input));
  const icon = await readFile(new URL('../web/assets/icon.png', import.meta.url));
  await desktop.route('**/*', route => route.request().url() === 'https://desktop.example.org/assets/icon.png'
    ? route.fulfill({contentType: 'image/png', body: icon}) : route.abort());
  await desktop.setContent('<base href="https://desktop.example.org/"><button id="account-button"><span>账号</span></button>');
  await desktop.evaluate(() => {
    window.brclio = {accountRequest: window.accountRequest, copyText: async text => { window.copied = text; },
      accountOAuth: async (provider, inviteCode) => {
        window.oauth = {provider, inviteCode};
        return {redirecting: true};
      }};
  });
  const bundle = names => Promise.all(names.map(name => readFile(new URL('../web/' + name, import.meta.url), 'utf8'))).then(parts => parts.join('\n'));
  await desktop.addStyleTag({content: await bundle(['design-tokens.css', 'account.css', 'app-shell.css', 'account-dialog.css', 'account-panels.css', 'account-membership.css'])});
  await desktop.addScriptTag({content: await bundle(['bridge.js', 'membership-contract.js', 'membership.js', 'account-panels.js', 'account.js'])});
  await site.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (Object.hasOwn(accountPage, url.pathname)) return route.fulfill(accountPage[url.pathname]);
    if (!url.pathname.startsWith('/api/account/')) return route.abort();
    const response = await service(new Request(url, {method: req.method(), headers: await req.allHeaders(), body: req.postData()}));
    return route.fulfill({status: response.status, headers: Object.fromEntries(response.headers), body: await response.text()});
  });

  async function register(page, username) {
    const email = username + '@example.org';
    await page.locator('#account-username').fill(username);
    await page.locator('#account-email').fill(email);
    await page.locator('#account-send-code').click();
    await page.locator('#account-message').filter({hasText: '验证码已发送'}).waitFor();
    await page.locator('#account-code').fill(codes.get(email));
    await page.locator('#account-register-password').fill('fixture-password');
    await page.locator('#account-register-form button[type=submit]').click();
    await page.locator('#account-view-membership').click();
    await member(page, 'trial').waitFor();
    await page.locator('.account-root[aria-busy="false"]').waitFor();
    await page.locator('[data-member="buy"]:enabled').filter({hasText: '¥2.99'}).waitFor();
  }

  await desktop.locator('#account-button').click();
  await desktop.locator('#account-register-tab').click();
  await desktop.locator('#account-github:enabled').waitFor();
  await shot(desktop, 'desktop-register');
  await desktop.locator('#account-invite-code').fill('123456abcdef');
  await desktop.locator('#account-github').click();
  assert.deepEqual(await desktop.evaluate(() => window.oauth), {provider: 'github', inviteCode: '123456ABCDEF'});
  await desktop.locator('#account-invite-code').clear();
  await register(desktop, 'inviter');
  assert.equal((await account.readMembership()).active, false);
  await member(desktop, 'invite').click();
  await member(desktop, 'inviteCode').waitFor();
  const code = await member(desktop, 'inviteCode').innerText();
  assert.match(code, /^[A-F0-9]{12}$/);
  await shot(desktop, 'desktop-invite');
  await member(desktop, 'invite').click();
  const link = await desktop.evaluate(() => window.copied);
  assert.equal(link, origin + '/account?invite=' + code);
  await desktop.locator('#account-view-profile').click();
  await site.goto(link);
  await site.locator('#account-register-form').waitFor();
  await site.locator('.account-root[aria-busy="false"]').waitFor();
  assert.equal(await site.locator('#account-invite-code').inputValue(), code);
  await shot(site, 'web-register');
  await register(site, 'guest');
  assert.equal(site.url(), origin + '/account');
  assert.equal(await site.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await shot(site, 'web-trial');
  async function verifyPermanent(page) {
    await member(page, 'badge').filter({hasText: '永久会员'}).waitFor();
    assert.equal(await page.locator('#account-tier').textContent(), '永久会员');
    assert.equal(await member(page, 'badge').textContent(), '永久会员');
    assert.doesNotMatch(await page.locator('body').innerText(), /开通 \/ 续费会员|单次付费|免费领/);
    for (const key of ['trial', 'plans', 'buy', 'reopen', 'scan']) assert.equal(await member(page, key).isHidden(), true, key);
    assert.equal(await member(page, 'buy').isDisabled(), true);
    assert.equal(await member(page, 'invite').isVisible(), true);
    assert.equal(await member(page, 'history').isVisible(), true);
  }
  // The displayed quote can outlive an administrative grant. A purchase on
  // that stale page must refresh membership, not open checkout or keep a draft.
  await site.locator('[data-member="buy"]:enabled').waitFor();
  env.ACCOUNT_ADMIN_EMAIL = 'guest@example.org';
  const [denied] = await Promise.all([
    site.waitForResponse(r => r.request().method() === 'POST' && r.url() === origin + '/api/account/membership/orders'),
    member(site, 'buy').click()
  ]);
  assert.equal(denied.status(), 409);
  assert.equal((await denied.json()).code, 'PERMANENT_MEMBER');
  await verifyPermanent(site);
  assert.equal(await site.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('brclio.membership.order.'))), false);
  assert.equal(await site.locator('#account-meta-membership').textContent(), '永久会员');
  await shot(site, 'web-permanent');
  delete env.ACCOUNT_ADMIN_EMAIL;
  await member(site, 'refresh').click();
  await member(site, 'trial').waitFor();
  await member(site, 'buy').waitFor();
  await member(site, 'trial').click();
  await member(site, 'badge').filter({hasText: '会员有效至'}).waitFor();
  assert.equal(await member(site, 'trial').isVisible(), false);
  await site.reload();
  await site.locator('#account-view-membership').click();
  await member(site, 'claimed').waitFor();
  assert.equal(await member(site, 'trial').isVisible(), false);
  // The inviter still has the original non-member credential. Reopening
  // the panel discovers the gift and must sync without a manual refresh.
  await desktop.locator('#account-view-membership').click();
  await member(desktop, 'rewardStats').filter({hasText: '累计获赠 2 天'}).waitFor();
  await member(desktop, 'badge').filter({hasText: '会员有效至'}).waitFor();
  const before = await account.readMembership();
  assert.equal(before.active, true);
  await member(desktop, 'trial').click();
  await member(desktop, 'claimed').waitFor();
  await desktop.locator('[data-member="invite"]:enabled').filter({hasText: '复制邀请链接'}).waitFor();
  const after = await account.readMembership();
  assert.equal(after.localCredential, true);
  assert.equal(Date.parse(after.expiresAt) - Date.parse(before.expiresAt), 86400000);
  assert.equal(after.permissions.xhsOriginalVideo, true);
  assert.equal(await member(desktop, 'history').evaluate(el =>
    el.getBoundingClientRect().bottom <= el.closest('.account-scroll').getBoundingClientRect().bottom), true);
  await shot(desktop, 'desktop-rewards');
  // Reopen the rewards panel with a cached timed membership. A change in
  // permanent status must trigger a fresh, authenticated membership read.
  await desktop.locator('#account-view-profile').click();
  env.ACCOUNT_ADMIN_EMAIL = 'inviter@example.org';
  await desktop.locator('#account-view-membership').click();
  await verifyPermanent(desktop);
  assert.equal((await account.readMembership()).permanent, true);
  assert.equal(await desktop.locator('#account-button span').textContent(), 'inviter · 永久会员');
  await shot(desktop, 'desktop-permanent');
  await desktop.evaluate(() => { window.copied = ''; });
  await member(desktop, 'invite').click();
  assert.equal(await desktop.evaluate(() => window.copied), link);
  await desktop.locator('#account-view-profile').click();
  delete env.ACCOUNT_ADMIN_EMAIL;
  await desktop.locator('#account-view-membership').click();
  await member(desktop, 'badge').filter({hasText: '会员有效至'}).waitFor();
  await member(desktop, 'buy').waitFor();
  assert.deepEqual(await account.readMembership(), after);
  assert.deepEqual(errors, []);
  console.log('跨端邀请注册、链接预填、双方领取、刷新后防重、奖励累加、永久会员切换及桌面会员凭证校验通过。');
} finally {
  await browser.close();
  await account.close();
  await rm(directory, {recursive: true, force: true});
}
