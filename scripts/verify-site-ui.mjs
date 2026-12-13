// Run with node scripts/verify-site-ui.mjs. Serve only local Worker pages and synthetic, read-only data.
import '../cloudflare/scripts/sync-account.mjs';
import { chromium, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(new URL('../cloudflare/package.json', import.meta.url));
const { build } = require('esbuild');
const { version } = require('../package.json');
const output = fileURLToPath(new URL('../artifacts/site-ui/', import.meta.url));
const origin = 'https://tools.brclio.com';
const releases = 'https://github.com/Brclio/Brclio/releases';
const base = `${releases}/download/v${version}/`;
const assets = ['mac-arm64', 'mac-x64', 'windows-x64'].map((platform, i) => ({
  platform, size: [208400000, 213600000, 185200000][i], checksumURL: base + 'SHA256SUMS.txt',
  url: base + `Brclio-${version}-${platform}.${i === 2 ? 'exe' : 'dmg'}`,
}));
const getOfficialRelease = async () => ({ summary: { version, assets, releaseURL: releases + '/tag/v' + version } });

const userId = 'site-demo';
const user = { id: userId, username: 'brclio_demo', nickname: '林知远', email: 'demo@example.com', providers: ['password', 'google'] };
const products = [
  ['member_day', '日会员', '2.99', '24 小时'], ['member_week', '周会员', '19.90', '7 天'],
  ['member_month', '月会员', '39.90', '30 天'], ['member_year', '年会员', '69.90', '365 天'],
].map(([sku, name, amount, term]) => ({ sku, subject: 'Brclio ' + name, amount,
  entitlement: term + ' Brclio 会员。有效会员从原到期时间顺延，已过期从付款时间起算。' }));
const orders = products.slice(2).reverse().map(({ sku, subject, amount }, i) => ({
  id: 'br_' + createHash('sha256').update(sku).digest('base64url'), requestId: 'demo-' + i,
  userId, sku, subject, amount, quotedAmount: amount, mode: 'live', paymentBound: true,
  provider: i ? 'wechat' : 'alipay', channel: i ? 'native' : 'page', createdAt: `2026-12-1${2 - i}T03:15:00Z`,
  paymentStatus: i ? 'CLOSED' : 'PAID', entitlementStatus: i ? 'pending' : 'committed',
}));
const fixtures = {
  data: { userId, revision: 1, updatedAt: '2026-12-12T03:20:00Z', preferences: {
    pathMode: 'absolute', quoteMode: 'none', separator: 'native', joinWith: 'newline', trailingSlash: false } },
  membership: { userId, active: true, expiresAt: new Date(Date.now() + 365 * 86400000).toISOString(),
    permissions: { xhsOriginalVideo: true, xhsProfileBatch: true } },
  'membership/catalog': { userId, mode: 'live', currency: 'CNY', acceptingPayments: true, products,
    providers: ['alipay', 'wechat'], channels: { alipay: ['page', 'wap'], wechat: ['native'] } },
  'membership/orders': { userId, orders },
  'membership/rewards': { userId, trial: 'eligible', inviteCode: '012345ABCDEF',
    invitedCount: 1, firstPurchaseCount: 1, rewardHours: 60 },
};
for (const order of orders) fixtures['membership/orders/' + order.id] = { userId, order };

async function loadWorker() {
  const dir = await mkdtemp(join(tmpdir(), 'brclio-site-'));
  const outfile = join(dir, 'worker.mjs');
  try {
    await build({ entryPoints: [fileURLToPath(new URL('../cloudflare/src/worker.js', import.meta.url))],
      bundle: true, outfile, format: 'esm', platform: 'node', external: ['cloudflare:sockets'],
      banner: { js: "import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);" },
      loader: { '.html': 'text', '.txt': 'text', '.css': 'text', '.png': 'dataurl' } });
    return (await import(pathToFileURL(outfile))).handle;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const handle = await loadWorker();
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.BRCLIO_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
const sizes = [[375, 812], [768, 1024], [1024, 768], [1440, 960], [2560, 1440]];
const desktopTools = ['复制路径', '小红书素材', 'Brclio 终端', 'YouTube 原视频下载', '育儿', '通用设置', '聊天室', '功能建议广场'];
const androidTools = ['复制路径', '小红书素材', '育儿', '通用设置'];
try {
  const page = await browser.newPage({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce', serviceWorkers: 'block' });
  const errors = [];
  let signedIn = false;
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => { console.error(error); errors.push(error.message); });
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async text => {
      if (window.denyClipboard) throw new Error('Clipboard denied');
      window.copiedText = text;
    } },
  }));
  await page.route('**/*', async route => {
    const request = route.request();
    const { origin: host, pathname } = new URL(request.url());
    if (host === origin && request.method() === 'GET') {
      if (!pathname.startsWith('/api/')) {
        const res = await handle(new Request(request.url()), {}, { getOfficialRelease });
        return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
      }
      const key = pathname.replace(/^\/api\/account\//, '');
      if (key === 'session') return route.fulfill({ json: { user: signedIn ? user : null, csrf: 'demo',
        googleEnabled: true, githubEnabled: true, passwordEnabled: signedIn } });
      if (Object.hasOwn(fixtures, key)) return route.fulfill({ json: fixtures[key] });
    }
    errors.push(request.method() + ' ' + request.url());
    return route.abort();
  });

  const el = selector => page.locator(selector);
  async function capture(name) {
    const width = page.viewportSize().width;
    await expect(el('.site-header')).toHaveCSS('height', '64px');
    await expect(el('.site-header .brand img')).toHaveJSProperty('naturalWidth', 256);
    await expect(el('.site-nav .button')).toBeInViewport({ratio: 1});
    await expect(el('body')).toHaveCSS('background-color', 'rgb(248, 248, 247)');
    await page.mouse.move(0, 0);
    await page.evaluate(async () => { scrollTo({ top: 0, behavior: 'instant' }); await document.fonts.ready; });
    await page.screenshot({ path: join(output, `${name}-${width}.png`), fullPage: true, animations: 'disabled' });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${name} at ${width}px`).toBe(0);
    expect(errors).toEqual([]);
  }
  async function copied(expected) {
    await expect.poll(() => page.evaluate(() => window.copiedText)).toBe(expected);
  }
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.goto(origin);
    await el('#copy-sample').waitFor();
    await expect(el('.tool:visible h3')).toHaveText(desktopTools);
    await expect(el('.youtube .tool-devices')).toHaveText('桌面');
    await expect(el('.youtube p')).toContainText('Brclio 会员');
    await capture('home');
    await el('#platform-switch button[data-platform="windows"]').click();
    await expect(el('#sample-path')).toHaveText('C:\\Users\\Brclio\\Documents\\项目说明.md');
    await el('#copy-sample').click();
    await copied('C:\\Users\\Brclio\\Documents\\项目说明.md');
    await expect(el('#copy-sample')).toContainText('已复制到剪贴板');
    await el('#platform-switch [data-platform="android"]').click();
    await expect(el('#sample-path')).toHaveText('/storage/emulated/0/Documents/项目说明.md');
    await page.evaluate(() => { window.denyClipboard = true; });
    await el('#copy-sample').click();
    await expect(el('#sample-status')).toContainText('手动复制');
    await el('#tool-filters [data-filter="Android"]').click();
    await expect(el('.tool:visible h3')).toHaveText(androidTools);
    await el('#tool-filters [data-filter="桌面"]').click();
    await expect(el('.tool:visible h3')).toHaveText(desktopTools);
    await el('#tool-filters [data-filter=""]').click();
    await expect(el('.tool:visible h3')).toHaveText(desktopTools);

    await page.goto(origin + '/downloads');
    for (const asset of assets) await expect(el(`a[href="${asset.url}"]`)).toBeVisible();
    await capture('downloads');
    const helpers = el('[data-platform="mac-arm64"] .helpers');
    await helpers.locator('summary').click();
    await helpers.locator('.helper-copy').first().click();
    await copied(origin + '/downloader/lite/mac-arm64');

    signedIn = false;
    await page.goto(origin + '/account');
    await el('#account-google:enabled').waitFor();
    await capture('login');
    await el('.account-reveal[aria-controls="account-login-password"]').click();
    await expect(el('#account-login-password')).toHaveAttribute('type', 'text');
    await el('#account-login-tab').press('ArrowRight');
    await el('#account-register-form').waitFor();
    await expect(el('#account-login-password')).toHaveAttribute('type', 'password');
    await capture('register');

    signedIn = true;
    await page.reload();
    await el('.account-root[aria-busy="false"] #account-signed-in').waitFor();
    for (const view of ['profile', 'security', 'membership', 'preferences']) {
      await el('#account-view-' + view).click();
      await expect(el('#account-panel-' + view)).toBeVisible();
      if (view === 'security') await expect(el('#account-panel-security #account-delete')).toBeDisabled();
      if (view === 'membership') {
        await expect(el('.site-membership .member-benefits > span')).toHaveText([
          '跨端共享有效期', '小红书原视频', '桌面端主页批量下载', '桌面端 YouTube 原视频下载',
        ]);
        await expect(el('input[name="membership-plans"]')).toHaveCount(4);
        await expect(el('input[name="membership-providers"]')).toHaveCount(2);
        await expect(el('[data-member="trial"]')).toBeEnabled();
        await expect(el('[data-member="rewardStats"]')).toContainText('累计获赠 2.5 天');
        await el('[data-member="invite"]').click();
        await copied(origin + '/account?invite=012345ABCDEF');
        await el('label:has(input[value="member_year"])').click();
        await expect(el('[data-member="buy"]')).toContainText('¥69.90');
        await expect(el('[data-member="buy"]')).toBeEnabled();
        await capture(view);
        await el('label:has(input[value="wechat"])').click();
        await expect(el('[data-member="scan"]')).toBeVisible();
        await el('[data-member="orders"]').press('ArrowDown');
        await page.keyboard.press('End');
        await expect(el(`[role="option"][value="${orders[1].id}"]`)).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(el('[data-member="orderRef"] code')).toHaveText(orders[1].id);
        await el('[data-member="copyOrder"]').click();
        await copied(orders[1].id);
        // Restoring the account page from the back/forward cache keeps the selected tab.
        await page.evaluate(() => {
          window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true}));
          window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
        });
        await expect(el('#account-view-membership')).toHaveAttribute('aria-selected', 'true');
        await expect(el('[data-member="buy"]')).toBeVisible();
        await expect(el('[data-member="orders"]')).toBeVisible();
      } else await capture(view);
    }
    await expect(el('#account-cloud-form select:visible')).toHaveCount(0);
    await expect(el('#account-path-preview')).toContainText('/Users/brclio/Documents/项目说明.md');
    await el('label:has(input[type="radio"][name="pathMode"][value="relative"])').click();
    await expect(el('#account-pref-pathMode')).toHaveValue('relative');
    await expect(el('#account-path-preview')).not.toContainText('/Users/brclio/');
    await expect(el('#account-path-preview')).toContainText('项目说明.md');
    for (const [key, value] of [['separator', 'backward'], ['quoteMode', 'auto'], ['joinWith', 'comma']]) {
      await el(`label:has(input[name="${key}"][value="${value}"])`).click();
    }
    await el('#account-pref-trailingSlash').press('Space');
    await expect(el('#account-path-preview')).toHaveText('Documents\\项目说明.md, "Documents\\Design Files\\"');
    await el('#account-refresh').click();
    await expect(el('#account-path-preview')).toContainText('/Users/brclio/Documents/项目说明.md');
    await expect(el('#account-pref-trailingSlash')).not.toBeChecked();
    expect(errors).toEqual([]);
    console.log(`${width}px passed`);
  }
  console.log('Site screenshots:', output);
} finally { await browser.close(); }
