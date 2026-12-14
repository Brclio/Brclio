import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {chromium, expect} from '@playwright/test';
import '../cloudflare/scripts/sync-account.mjs';
import {emptyAccountIndex, userPath} from '../cloudflare/src/account-store.js';
import {digest} from '../cloudflare/src/accounts-crypto.js';
import {membershipPath, membershipState} from '../cloudflare/src/membership.js';
import {repositoryFixture} from '../cloudflare/test/fixtures/private-record-store.js';

async function buildWorker() {
  const {build} = createRequire(new URL('../cloudflare/package.json', import.meta.url))('esbuild');
  const dir = await mkdtemp(join(tmpdir(), 'brclio-admin-ui-'));
  try {
    const outfile = join(dir, 'worker.mjs');
    await build({entryPoints: [fileURLToPath(new URL('../cloudflare/src/worker.js', import.meta.url))],
      outfile, bundle: true, format: 'esm', platform: 'node', external: ['cloudflare:sockets'],
      banner: {js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"},
      loader: {'.html': 'text', '.txt': 'text'}});
    return (await import(pathToFileURL(outfile))).handle;
  } finally { await rm(dir, {recursive: true, force: true}); }
}
const handle = await buildWorker();
const admin = 'admin@example.test';
const env = {ADMIN_EMAIL: admin, ACCOUNT_ADMIN_EMAIL: admin, ADMIN_PASSWORD: 'fixture-password',
  GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-client-secret',
  SESSION_SECRET: 'isolated-admin-accounts-session-secret'};
const output = new URL('../artifacts/admin-accounts/', import.meta.url);
await mkdir(output, {recursive: true});

// Run the real handlers and Git transactions with an isolated, in-memory repository.
const day = 86400000, now = Date.now();
const index = emptyAccountIndex(), files = {'users/_index.json': index};
const names = ['林夏', '周言', '落叶', '知行', '小满', '张晓', '许然', '晨光'];
const userId = n => '12960335-7664-4430-b783-' + String(n).padStart(12, '0');
for (let n = 0; n < 24; n++) {
  const id = userId(n), username = n === 0 ? 'admin' : 'reader' + String(n).padStart(2, '0');
  const email = n === 0 ? admin : username + '@example.test';
  const providers = [['google'], ['password', 'github'], ['password']][n % 3];
  const disabled = n % 6 === 4;
  index.usernames[username] = id;
  index.emails[email] = id;
  files[userPath(id, 'profile')] = {version: 1, id, username, nickname: names[n % names.length], email,
    emailVerified: true, providers, createdAt: new Date(now - (90 + n) * day).toISOString()};
  files[userPath(id, 'credentials')] = {version: 1, disabled, passwordPlaintext: 'fixture-private-value',
    sessions: disabled ? {} : {'fixture-private-session': {mode: 'native', exp: null}}};
  if (n % 3 !== 1) {
    const end = now + (n % 3 === 0 ? 24 : -6) * day;
    files[membershipPath(id)] = {version: 1, coverage: [[end - 30 * day, end]], expiresAt: new Date(end).toISOString(),
      benefits: ['xhsOriginalVideo', 'xhsProfileBatch']};
  }
}
// A stale email in another profile must not confer administrator benefits,
// even though the directory protects the account against accidental lockout.
const staleId = userId(23);
files[userPath(staleId, 'profile')].email = admin;
const repo = repositoryFixture(files);
const target = userId(1), profile = files[userPath(target, 'profile')];
const credentials = () => repo.read(userPath(target, 'credentials'));
const membership = async (id = target) => {
  const state = await repo.store.snapshot();
  return membershipState(state, id, env, await state.read(userPath(id, 'profile')));
};

// Use two different loopback sites so Chromium enforces cross-site cookie
// rules on both redirects. Only the Google provider and user data are fixtures.
const errors = [], exchanges = [], loaded = new Set();
let challenge;
const deps = {
  accountStore: repo.store, readConfig: async () => ({subscriptionUrl: '', updatedAt: null}),
  fetchImpl() { errors.push('Unexpected external request'); throw new Error('Network disabled'); },
  async googleIdentity(code, verifier, nonce, redirect) {
    assert.equal(redirect, challenge.get('redirect_uri'));
    assert.equal(nonce, challenge.get('nonce'));
    assert.equal(await digest(verifier), challenge.get('code_challenge'));
    assert.ok(['admin', 'other'].includes(code));
    exchanges.push(code);
    return {emailAuthority: true, email: code === 'admin' ? admin : 'other@example.test'};
  }
};
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://' + req.headers.host);
    if (url.origin === provider) {
      if (url.pathname !== '/choose') return res.writeHead(404).end();
      assert.equal(req.headers.cookie, undefined);
      challenge = url.searchParams;
      assert.equal(challenge.get('redirect_uri'), origin + '/api/account/google/callback');
      assert.equal(challenge.get('prompt'), 'select_account');
      assert.equal(challenge.get('client_id'), env.GOOGLE_CLIENT_ID);
      const href = challenge.get('redirect_uri') + '?state=' + encodeURIComponent(challenge.get('state'));
      return res.writeHead(200, {'Content-Type': 'text/html'}).end(
        '<a href="' + href + '&amp;code=admin">' + admin + '</a><a href="' + href + '&amp;code=other">other@example.test</a>');
    }
    assert.equal(url.origin, origin);
    if (url.pathname === '/api/account/google/callback') assert.equal(req.headers['sec-fetch-site'], 'cross-site');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await handle(new Request(url, {method: req.method, headers: req.headers,
      body: chunks.length ? Buffer.concat(chunks) : undefined}), env, deps);
    const headers = Object.fromEntries(response.headers);
    if (headers['set-cookie']) headers['set-cookie'] = response.headers.getSetCookie();
    if (url.pathname === '/api/admin/google/start' && response.status === 302) {
      const location = new URL(headers.location);
      assert.equal(location.origin + location.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
      headers.location = provider + '/choose' + location.search;
    } else if (headers.location) assert.equal(new URL(headers.location, origin).origin, origin);
    const body = Buffer.from(await response.arrayBuffer());
    if (url.pathname.startsWith('/api/')) assert.doesNotMatch(body.toString(), /fixture-private|passwordPlaintext/);
    if (url.pathname.startsWith('/api/admin/accounts')) assert.doesNotMatch(body.toString(), /"expiresAt":"9999-/);
    if (response.ok) loaded.add(url.pathname);
    res.writeHead(response.status, headers).end(body);
  } catch (error) {
    errors.push(error.message);
    res.writeHead(500).end('Fixture error');
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const provider = 'http://localhost:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({executablePath: process.env.BRCLIO_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', '--no-proxy-server']});
  const page = await browser.newPage({locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: {width: 1360, height: 940}});
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', line => { if (/content security policy/i.test(line.text())) errors.push(line.text()); });
  await page.route('**/*', route => {
    if ([origin, provider].includes(new URL(route.request().url()).origin)) return route.continue();
    errors.push('Unexpected external browser request');
    return route.abort();
  });

  const selector = id => page.locator('#' + id);
  const rows = page.locator('#accounts-list [data-id]');
  const ids = () => rows.evaluateAll(elements => elements.map(element => element.dataset.id));
  const row = page.locator('#accounts-list [data-id="' + target + '"]');
  const adminRow = page.locator('#accounts-list [data-id="' + userId(0) + '"]');
  const memberCell = row.locator('td').nth(2);
  const dialog = selector('account-dialog');
  async function checkWidths() {
    const original = page.viewportSize();
    for (const width of [320, 390, 767, 768, 900, 1024]) {
      await page.setViewportSize({width, height: 800});
      const overflow = await page.evaluate(() => {
        const panels = document.querySelectorAll('#login-section, #workspace-nav, .account-view-panel:not([hidden])');
        return document.documentElement.scrollWidth > innerWidth ||
          [...panels].some(panel => panel.scrollWidth > panel.clientWidth + 1);
      });
      assert.equal(overflow, false, 'Layout overflow at ' + width);
    }
    await page.setViewportSize(original);
  }
  async function capture(name) {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'Page overflow at ' + name);
    if (await dialog.isVisible()) assert.equal(await dialog.evaluate(node => node.scrollWidth > node.clientWidth), false, 'Dialog overflow at ' + name);
    await page.screenshot({path: fileURLToPath(new URL(name + '.png', output)), fullPage: !await dialog.isVisible()});
  }
  async function search(text) {
    await selector('accounts-query').fill(text);
    await page.locator('#accounts-search button[type=submit]').click();
  }
  async function prepare(action, value) {
    await row.locator('button').click();
    await expect(dialog).toBeVisible();
    await expect(selector('account-summary')).toContainText(profile.email);
    await selector('account-action').selectOption(action);
    if (action === 'extend') await selector('account-days').fill(String(value));
    if (action === 'setExpiry') await selector('account-expiry').fill(value);
    await selector('account-reason').fill('客服核实后调整');
  }
  async function submit(status = 200) {
    const writes = repo.updates.length;
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'PUT' && r.url() === origin + '/api/admin/accounts/' + target),
      selector('account-confirm').click()
    ]);
    assert.equal(response.status(), status, await response.text());
    await expect(dialog).toBeHidden();
    assert.equal(repo.updates.length, writes + (status === 200 ? 1 : 0));
  }
  async function apply(action, value) {
    await prepare(action, value);
    await submit();
    assert.deepEqual(await ids(), [target]);
  }

  const [overview, login] = await Promise.all([page.waitForResponse(origin + '/api/admin/overview'), page.goto(origin + '/admin')]);
  assert.equal(overview.status(), 401);
  assert.match(login.headers()['content-security-policy'], /script-src 'self'/);
  assert.match(login.headers()['content-security-policy'], /style-src 'self'/);
  await expect(selector('admin-google')).toBeVisible();
  await page.evaluate(async () => {
    const icon = new Image();
    icon.src = document.querySelector('link[rel=icon]').href;
    await icon.decode();
  });
  await checkWidths();
  await capture('login-desktop');
  await page.setViewportSize({width: 375, height: 780});
  await capture('login-mobile');
  await page.setViewportSize({width: 1360, height: 940});
  await selector('email').fill(admin);
  await selector('password').fill(env.ADMIN_PASSWORD);
  await selector('reveal-password').click();
  await expect(selector('password')).toHaveAttribute('type', 'text');
  await page.locator('#login-form button[type=submit]').click();
  await expect(selector('overview-section')).toBeVisible();
  await capture('overview');
  await selector('tab-update-proxy').click();
  await expect(selector('config-section')).toBeVisible();
  await capture('updates');
  await selector('tab-accounts').click();
  await rows.first().waitFor();
  await expect(selector('password')).toHaveAttribute('type', 'password');
  await expect(selector('password')).toHaveValue('');
  await checkWidths();
  await capture('desktop');
  // The verified administrator has permanent benefits even with a finite
  // grant on file. The grants and account controls are both protected.
  assert.equal((await membership(userId(0))).permanent, true);
  await expect(adminRow.locator('td').nth(2)).toHaveText('永久会员');
  await adminRow.getByRole('button', {name: '查看账号 admin'}).click();
  await expect(selector('account-summary')).toContainText('管理员自带永久会员');
  await expect(selector('account-action')).toBeHidden();
  await expect(selector('account-confirm')).toBeHidden();
  await capture('admin-permanent');
  await selector('account-cancel').click();
  const first = await ids();
  await expect(selector('accounts-prev')).toBeDisabled();
  await selector('accounts-next').click();
  await expect(selector('accounts-prev')).toBeEnabled();
  assert.ok((await ids()).every(id => !first.includes(id)));
  await selector('accounts-prev').click();
  await expect(selector('accounts-prev')).toBeDisabled();
  assert.deepEqual(await ids(), first);

  await page.setViewportSize({width: 375, height: 780});
  await page.evaluate(() => scrollTo(0, 0));
  await capture('mobile');
  await search('missing@example.test');
  await expect(rows).toHaveCount(0);
  await search(profile.email);
  await expect(row).toContainText(profile.email);
  assert.deepEqual(await ids(), [target]);
  await prepare('extend', 30);
  await capture('mobile-dialog');
  await selector('account-cancel').click();
  await expect(dialog).toBeHidden();
  assert.equal(repo.updates.length, 0);
  await apply('signOut');
  assert.deepEqual(credentials().sessions, {});
  assert.notEqual(credentials().disabled, true);
  // A new device login invalidates the pending confirmation. The UI must
  // reload the updated row and require a second, explicit decision.
  await prepare('disable');
  await repo.store.transaction(async tx => {
    const path = userPath(target, 'credentials'), record = await tx.read(path);
    record.sessions['fixture-private-new-session'] = {mode: 'native', exp: null};
    tx.write(path, record);
  });
  await submit(409);
  await expect(selector('accounts-status')).toHaveAttribute('data-error', 'true');
  await expect(row).toContainText('1 个会话');
  assert.notEqual(credentials().disabled, true);
  await apply('disable');
  assert.equal(credentials().disabled, true);
  assert.deepEqual(credentials().sessions, {});
  await apply('enable');
  assert.notEqual(credentials().disabled, true);
  assert.deepEqual(credentials().sessions, {});

  // Grant and remove permanent access on a narrow screen with no prior term.
  await page.setViewportSize({width: 320, height: 740});
  await prepare('setPermanent');
  await expect(selector('account-days')).toBeHidden();
  await expect(selector('account-expiry')).toBeHidden();
  await expect(selector('account-unset-permanent')).toBeDisabled();
  await expect(selector('account-confirm')).toHaveText('确认设置永久会员');
  const previousWrites = repo.updates.length;
  await selector('account-reason').fill('  ');
  await selector('account-confirm').click();
  await expect(selector('account-error')).toContainText('请填写操作原因');
  assert.equal(repo.updates.length, previousWrites);
  await selector('account-reason').fill('授予永久会员');
  await submit();
  await expect(memberCell).toHaveText('永久会员');
  assert.equal((await membership()).permanent, true);
  await capture('mobile-permanent');
  await prepare('unsetPermanent');
  await expect(selector('account-summary')).toContainText('最近操作 · 设置永久会员');
  await expect(selector('account-summary')).toContainText('原因 · 授予永久会员');
  await expect(selector('account-summary')).not.toContainText('原定期会员到期时间');
  await expect(selector('account-set-permanent')).toBeDisabled();
  assert.ok(await selector('account-term').evaluate(group => [...group.children].every(option => option.matches(':disabled'))));
  await expect(selector('account-impact')).toContainText('取消后会员权益将立即终止');
  await expect(selector('account-confirm')).toHaveText('确认取消永久会员');
  await capture('mobile-permanent-dialog');
  await submit();
  assert.equal((await membership()).active, false);
  await expect(memberCell).toHaveText('未开通会员');

  await page.setViewportSize({width: 1360, height: 940});
  await prepare('extend', 30);
  await expect(selector('account-summary')).toContainText('最近操作 · 取消永久会员');
  await capture('desktop-dialog');
  await selector('account-cancel').click();
  const start = Date.now();
  await apply('extend', 30);
  const granted = await membership();
  assert.equal(granted.active, true);
  assert.ok(Object.values(granted.permissions).every(Boolean));
  const firstEnd = Date.parse(granted.expiresAt);
  assert.ok(firstEnd >= start + 30 * day && firstEnd <= Date.now() + 30 * day);
  await apply('extend', 7);
  assert.equal(Date.parse((await membership()).expiresAt), firstEnd + 7 * day);
  const deadline = Math.floor((now + 60 * day) / 60000) * 60000;
  await apply('setExpiry', new Date(deadline + 8 * 3600000).toISOString().slice(0, 16));
  assert.equal(Date.parse((await membership()).expiresAt), deadline);
  const expiry = await memberCell.locator('small').innerText();
  await apply('setPermanent');
  await expect(memberCell).toHaveText('永久会员');
  await prepare('unsetPermanent');
  await expect(selector('account-summary')).toContainText('原定期会员到期时间 · ' + expiry);
  await expect(selector('account-impact')).toContainText('仅保留尚未到期的定期会员权益');
  await capture('desktop-permanent-dialog');
  await submit();
  await expect(memberCell).toContainText('会员有效');
  await expect(memberCell.locator('small')).toHaveText(expiry);
  assert.equal(Date.parse((await membership()).expiresAt), deadline);
  await apply('revoke');
  assert.equal((await membership()).active, false);
  env.DATA_MIGRATION_READ_ONLY = 'true';
  await selector('accounts-refresh').click();
  await expect(selector('accounts-readonly')).toBeVisible();
  await row.locator('button').click();
  await expect(dialog).toBeVisible();
  await expect(selector('account-action')).toBeHidden();
  await selector('account-cancel').click();
  await selector('logout').click();
  await expect(selector('login-section')).toBeVisible();
  await expect(rows).toHaveCount(0);
  await expect(selector('accounts-query')).toHaveValue('');
  await expect(selector('account-summary')).toBeEmpty();
  await expect(selector('account-reason')).toHaveValue('');
  assert.ok(!(await page.context().cookies()).some(cookie => cookie.name === '__Host-brclio_admin'));

  env.DATA_MIGRATION_READ_ONLY = 'false';
  async function chooseGoogle(email) {
    await selector('admin-google').click();
    await page.getByRole('link', {name: email, exact: true}).click();
  }
  await chooseGoogle('other@example.test');
  await expect(selector('status')).toContainText('Google');
  await expect(selector('login-section')).toBeVisible();
  assert.ok(!(await page.context().cookies()).some(cookie => cookie.name.startsWith('__Host-brclio_admin')));
  await chooseGoogle(admin);
  await rows.first().waitFor();
  assert.deepEqual(exchanges, ['other', 'admin']);
  await expect(selector('account-email')).toHaveText(admin);
  await expect(adminRow.locator('td').nth(2)).toHaveText('永久会员');
  await expect(page).toHaveURL(origin + '/admin?module=accounts');
  await expect(selector('overview-section')).toBeHidden();
  await expect(page.locator('#tab-overview, #tab-feedback, #tab-update-proxy')).toHaveCount(0);
  await capture('accounts-only');
  await page.setViewportSize({width: 375, height: 780});
  await expect(selector('tab-accounts')).toBeHidden();
  await capture('accounts-only-mobile');
  await search(staleId);
  const staleRow = page.locator('#accounts-list [data-id="' + staleId + '"]');
  await expect(staleRow.locator('td').nth(2)).toContainText('会员已到期');
  await expect(staleRow).not.toContainText('管理员');
  await staleRow.locator('button').click();
  await expect(selector('account-access')).toBeDisabled();
  await expect(selector('account-set-permanent')).toBeEnabled();
  await selector('account-cancel').click();
  await selector('logout').click();
  await expect(rows).toHaveCount(0);
  assert.deepEqual(errors, []);
  for (const path of ['/admin', '/account.css', '/admin.css', '/admin.js']) assert.ok(loaded.has(path), path);
  assert.ok([...loaded].some(path => /^\/brclio-tab-(16|24|32|48|64|96)\.png$/.test(path)), 'admin tab icon loaded');
  console.log('管理员密码登录、模拟 Google 授权、账号分页与搜索、强制退出、停用恢复、管理员永久权益保护、永久会员设置与取消、定期会员调整、只读模式、退出清理及桌面和手机布局均通过。');
} finally {
  server.close();
  await browser?.close();
}
