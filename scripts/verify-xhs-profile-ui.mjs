import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

// Use the production page and renderer, with a deterministic native host so a
// delayed queue snapshot can race a real directory-picker button interaction.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.join(root, 'web');
const output = path.join(root, 'artifacts');
const report = { passed: false, checks: [], screenshots: [], errors: [] };
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const profileUrl = 'https://www.xiaohongshu.com/user/profile/' + 'b'.repeat(24);
const directoryA = '/tmp/Brclio-XHS-A';
const directoryB = '/tmp/Brclio-XHS-B';
const server = http.createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (pathname === '/api/account/session') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ user: null, googleEnabled: false })); return;
    }
    const target = path.resolve(web, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!target.startsWith(web + path.sep)) { response.writeHead(403); response.end(); return; }
    const content = await readFile(target);
    response.writeHead(200, { 'Content-Type': types[path.extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    response.end(content);
  } catch { response.writeHead(404); response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;

async function choose(page, directory) {
  await page.evaluate(directory => { window.__chosenDirectory = directory; }, directory);
  await page.locator('#xhs-choose-directory').click();
  await expect(page.locator('#xhs-choose-directory')).toBeEnabled();
  if (directory) await expect(page.locator('#xhs-directory')).toHaveText(directory);
}
async function emit(page, fields) {
  await page.evaluate(fields => {
    window.__profile = { ...window.__profile, ...fields };
    window.__profileEmit({ type: 'profile', state: structuredClone(window.__profile) });
  }, fields);
}
async function oldError(page) {
  await page.evaluate(() => { window.__failOpenDirectory = true; });
  await page.locator('#xhs-open-directory').click();
  await expect(page.locator('#xhs-message.error')).toHaveText('测试旧目录错误');
}
async function holdProfileRead(page) {
  await page.evaluate(() => {
    window.__holdProfileRead = true;
    window.dispatchEvent(new CustomEvent('brclio:view', { detail: { name: 'xhs' } }));
  });
  await page.waitForFunction(() => typeof window.__pendingProfileRead === 'function');
}
async function releaseProfileRead(page) {
  await page.evaluate(async () => {
    window.__pendingProfileRead();
    // Drain the resolved native request and the refresh's Promise.allSettled.
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

try {
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.BRCLIO_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1060 } });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => report.errors.push(error.message));
  await page.route('**/bridge.js', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: await response.text() + `
      window.__profileCalls = [];
      window.__profile = { status: 'idle', directory: '', profileUrl: '', intervalSeconds: 10, jitterSeconds: 3, items: [] };
      window.__chosenDirectory = null;
      window.__profileEmit = null;
      window.__holdProfileRead = false;
      window.__pendingProfileRead = null;
      window.__failOpenDirectory = false;
      window.brclio = {
        ...window.BrclioHost,
        getPlatform: async () => ({ platform: 'darwin', version: '0.2.3' }),
        onXhsEvent(callback) { window.__profileEmit = callback; },
        async xhsRequest(action, input = {}) {
          window.__profileCalls.push({ action, input: structuredClone(input) });
          if (action === 'login') return true;
          if (action === 'loginState') {
            if (input.checkWebsite && window.__holdLoginRead) {
              return new Promise(resolve => { window.__releaseLoginRead = () => resolve({status:'logged-out', loggedIn:false}); });
            }
            return input.checkWebsite ? {status:'logged-in', loggedIn:true, nickname:'保存的登录用户'} : { status:'unknown' };
          }
          if (action === 'profileState') {
            const snapshot = structuredClone(window.__profile);
            if (window.__holdProfileRead) {
              window.__holdProfileRead = false;
              return new Promise(resolve => { window.__pendingProfileRead = () => { window.__pendingProfileRead = null; resolve(snapshot); }; });
            }
            return snapshot;
          }
          if (action === 'chooseDirectory') return window.__chosenDirectory;
          if (action === 'openDirectory') {
            if (window.__failOpenDirectory) { window.__failOpenDirectory = false; throw new Error('测试旧目录错误'); }
            return true;
          }
          if (action === 'startProfile') {
            window.__profile = { ...input, status: 'discovering', discoveryComplete: false, completed: 0, items: [{ id: 'a'.repeat(24), title: '等待发现完成的笔记', status: 'pending' }] };
            return structuredClone(window.__profile);
          }
          if (action === 'pauseProfile') window.__profile.status = 'paused';
          if (['resumeProfile', 'retryFailed', 'retryItem'].includes(action)) window.__profile.status = window.__profile.discoveryComplete ? 'downloading' : 'discovering';
          if (['pauseProfile', 'resumeProfile', 'retryFailed', 'retryItem'].includes(action)) return structuredClone(window.__profile);
          return { ok: true };
        }
      };
      window.BrclioHost = window.brclio;
    ` });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.body.dataset.ready === 'true');
  assert.equal(await page.evaluate(() => window.__profileCalls.length), 0);
  await page.locator('[data-view="xhs"]').first().click();
  await page.waitForFunction(() => window.__profileCalls.some(call => call.action === 'profileState'));
  assert.equal(await page.evaluate(() => window.__profileCalls.some(call => call.input.checkWebsite)), false);
  await page.locator('#xhs-tab-profile').click();
  await expect(page.locator('#xhs-login-status')).toContainText('保存的登录用户');
  await page.locator('#xhs-login').click();
  await expect(page.locator('#xhs-login-status')).toContainText('保存的登录用户');
  await page.locator('#xhs-tab-note').click();
  await page.evaluate(() => { window.__holdLoginRead = true; });
  await page.locator('#xhs-tab-profile').click();
  await page.waitForFunction(() => typeof window.__releaseLoginRead === 'function');
  await page.locator('#xhs-tab-note').click();
  await page.evaluate(() => {
    window.__releaseLoginRead();
    window.__holdLoginRead = false;
  });
  await expect(page.locator('#xhs-login-status')).toContainText('保存的登录用户');
  await page.locator('#xhs-tab-profile').click();
  await expect(page.locator('#xhs-login-status')).toContainText('保存的登录用户');
  report.checks.push('An explicit profile visit restores the saved website login; a boolean login-window receipt and a delayed reply from a previous tab visit cannot replace it. Single-note entry does not open a website session.');
  await emit(page, { status: 'paused', pauseReason: 'AUTH_REQUIRED' });
  await expect(page.locator('#xhs-session-badge')).toHaveText('需登录');
  await emit(page, { status: 'paused', pauseReason: 'RATE_LIMITED' });
  await expect(page.locator('#xhs-session-badge')).toHaveText('需验证');
  await emit(page, { status: 'idle', pauseReason: '' });
  await expect(page.locator('#xhs-session-card')).toHaveAttribute('data-session', 'ready');
  await page.evaluate(() => { window.__holdLoginRead = true; window.__releaseLoginRead = null; });
  await page.locator('#xhs-refresh-login').click();
  await page.waitForFunction(() => typeof window.__releaseLoginRead === 'function');
  await page.evaluate(() => { window.__releaseLoginRead(); window.__holdLoginRead = false; });
  await expect(page.locator('#xhs-session-badge')).toHaveText('未登录');
  await page.locator('#xhs-refresh-login').click();
  await expect(page.locator('#xhs-session-badge')).toHaveText('已就绪');
  report.checks.push('The session card reflects a paused verification challenge and explicit website rechecks, including logout and recovery.');
  await page.locator('#xhs-profile-url').fill(profileUrl);

  await page.locator('#xhs-profile-start').click();
  await expect(page.locator('#xhs-message.error')).toHaveText('请先选择保存目录。');
  assert.equal(await page.evaluate(() => window.__profileCalls.some(call => call.action === 'startProfile')), false);
  await choose(page, directoryA);
  await expect(page.locator('#xhs-message')).not.toHaveClass(/error/);
  await expect(page.locator('#xhs-message')).not.toContainText('请先选择保存目录');
  await oldError(page);
  await page.locator('#xhs-profile-start').click();
  await expect(page.locator('#xhs-profile-status')).toHaveText('正在发现笔记');
  await expect(page.locator('#xhs-profile-completeness')).toContainText('确认主页末尾后再开始下载');
  await expect(page.locator('#xhs-choose-directory')).toBeDisabled();
  await expect(page.locator('#xhs-message')).toBeHidden();
  assert.equal(await page.evaluate(() => window.__profileCalls.filter(call => call.action === 'startProfile').at(-1).input.directory), directoryA);
  report.checks.push('A missing-directory submission makes no start request; choosing an OS-returned directory removes the stale error, and a successful start clears old errors and sends the displayed path.');

  await emit(page, { status: 'paused', directory: directoryA });
  await expect(page.locator('#xhs-choose-directory')).toBeEnabled();
  await holdProfileRead(page);
  await choose(page, directoryB);
  await releaseProfileRead(page);
  await expect(page.locator('#xhs-profile-status')).toHaveText('已暂停');
  await expect(page.locator('#xhs-directory')).toHaveText(directoryB);
  await emit(page, { status: 'idle', directory: directoryA });
  await expect(page.locator('#xhs-directory')).toHaveText(directoryB);
  await emit(page, { status: 'paused', directory: directoryA });
  await expect(page.locator('#xhs-directory')).toHaveText(directoryB);
  await choose(page, null);
  await expect(page.locator('#xhs-directory')).toHaveText(directoryB);
  await page.locator('#xhs-profile-start').click();
  await expect(page.locator('#xhs-profile-status')).toHaveText('正在发现笔记');
  assert.equal(await page.evaluate(() => window.__profileCalls.filter(call => call.action === 'startProfile').at(-1).input.directory), directoryB);
  report.checks.push('A late native state read and idle/paused queue events cannot overwrite a newly chosen directory; cancelling the picker preserves it and the next start uses it.');

  await emit(page, { status: 'paused', directory: directoryA });
  await holdProfileRead(page);
  await choose(page, directoryB);
  await page.locator('#xhs-profile-start').click();
  await expect(page.locator('#xhs-profile-status')).toHaveText('正在发现笔记');
  await releaseProfileRead(page);
  await expect(page.locator('#xhs-directory')).toHaveText(directoryB);
  await expect(page.locator('#xhs-profile-status')).toHaveText('正在发现笔记');
  await expect(page.locator('#xhs-profile-start')).toBeDisabled();

  await emit(page, { status: 'paused', directory: directoryA });
  await holdProfileRead(page);
  await page.locator('#xhs-profile-resume').click();
  await expect(page.locator('#xhs-profile-status')).toHaveText('正在发现笔记');
  await releaseProfileRead(page);
  await expect(page.locator('#xhs-directory')).toHaveText(directoryA);
  await expect(page.locator('#xhs-profile-status')).toHaveText('正在发现笔记');
  await expect(page.locator('#xhs-profile-resume')).toBeDisabled();

  await emit(page, { status: 'paused', directory: directoryA });
  await holdProfileRead(page);
  await emit(page, { status: 'downloading', discoveryComplete: true, directory: directoryB });
  await releaseProfileRead(page);
  await expect(page.locator('#xhs-directory')).toHaveText(directoryB);
  await expect(page.locator('#xhs-profile-status')).toHaveText('正在下载');
  await expect(page.locator('#xhs-choose-directory')).toBeDisabled();
  report.checks.push('A state read begun before starting a new job, resuming a paused job, or receiving a newer native event cannot revert the active queue or its actual directory.');

  for (const [button, action] of [['xhs-profile-resume', 'resumeProfile'], ['xhs-profile-retry', 'retryFailed']]) {
    await emit(page, { status: 'paused', directory: directoryA, items: [{ id: 'a'.repeat(24), title: '可重试笔记', status: 'failed', error: '测试失败项' }] });
    await choose(page, directoryB);
    await oldError(page);
    await page.locator('#' + button).click();
    await expect(page.locator('#xhs-profile-status')).toHaveText('正在下载');
    await expect(page.locator('#xhs-directory')).toHaveText(directoryA);
    await expect(page.locator('#xhs-message')).toBeHidden();
    const call = await page.evaluate(action => window.__profileCalls.filter(call => call.action === action).at(-1), action);
    assert.ok(call, action + ' must reach the native queue');
    assert.equal(call.input.directory, undefined, 'continuation must retain the existing native job root');
  }
  report.checks.push('Resume and retry continue the authoritative native job directory, restore that directory in the form, and clear obsolete errors.');

  await emit(page, { status: 'paused', directory: directoryA });
  await choose(page, directoryB);
  await oldError(page);
  await page.locator('#xhs-profile-items').getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.locator('#xhs-profile-status')).toHaveText('正在下载');
  await expect(page.locator('#xhs-directory')).toHaveText(directoryA);
  await expect(page.locator('#xhs-message')).toBeHidden();
  assert.equal(await page.evaluate(() => window.__profileCalls.filter(call => call.action === 'retryItem').at(-1).input.noteId), 'a'.repeat(24));
  report.checks.push('An individual failed-item retry also restores the existing queue directory and clears the old error.');

  await page.reload();
  await page.waitForFunction(() => document.body.dataset.ready === 'true');
  await page.evaluate(({ directory, profileUrl }) => {
    window.__profile = { ...window.__profile, status: 'paused', directory, profileUrl,
      items: [{ id: 'a'.repeat(24), title: '已恢复的笔记队列', status: 'pending' }] };
    window.__holdProfileRead = true;
  }, { directory: directoryA, profileUrl });
  await page.locator('[data-view="xhs"]').first().click();
  await page.waitForFunction(() => typeof window.__pendingProfileRead === 'function');
  await page.locator('#xhs-tab-profile').click();
  await choose(page, directoryB);
  await releaseProfileRead(page);
  await expect(page.locator('#xhs-directory')).toHaveText(directoryB);
  await expect(page.locator('#xhs-profile-status')).toHaveText('已暂停');
  await expect(page.locator('#xhs-profile-url')).toHaveValue(profileUrl);
  await expect(page.locator('#xhs-profile-items li')).toHaveCount(1);
  await expect(page.locator('#xhs-profile-items')).toContainText('已恢复的笔记队列');
  report.checks.push('Choosing a new directory before the initial native read finishes preserves that selection while still restoring the saved queue, profile URL, and paused status.');

  await page.reload();
  await page.waitForFunction(() => document.body.dataset.ready === 'true');
  await page.evaluate(({ directory, profileUrl }) => {
    window.__profile = { ...window.__profile, status: 'paused', directory, profileUrl };
    window.__holdProfileRead = true;
  }, { directory: directoryA, profileUrl });
  await page.locator('[data-view="xhs"]').first().click();
  await page.waitForFunction(() => typeof window.__pendingProfileRead === 'function');
  await page.locator('#xhs-tab-profile').click();
  await page.locator('#xhs-profile-url').fill(profileUrl);
  await page.locator('#xhs-profile-start').click();
  await expect(page.locator('#xhs-message.error')).toHaveText('请先选择保存目录。');
  await releaseProfileRead(page);
  await expect(page.locator('#xhs-directory')).toHaveText(directoryA);
  await expect(page.locator('#xhs-profile-status')).toHaveText('已暂停');
  await expect(page.locator('#xhs-message')).toBeHidden();
  report.checks.push('A held initial native state read remains valid after an early missing-directory submission, restores the saved directory, and clears the obsolete validation error.');

  await emit(page, { status: 'discovering', discoveryComplete: false, discovered: 121, completed: 0, skipped: 0, failed: 0,
    discoveryIssue: '', currentTitle: '' });
  await expect(page.locator('#xhs-profile-completeness')).toContainText('确认主页末尾后再开始下载');
  await expect(page.locator('#xhs-profile-completeness')).not.toContainText('每发现一批');
  assert.equal(await page.locator('#xhs-profile-progress').getAttribute('value'), null);
  // Older versions may have saved media before discovering the full list.
  // Restoring that progress must not imply new downloads during rediscovery.
  await emit(page, { status: 'paused', completed: 9, discoveryIssue: '旧任务尚未完成主页发现，请继续补全列表。' });
  await expect(page.locator('#xhs-profile-resume')).toBeEnabled();
  await emit(page, { status: 'discovering', discoveryIssue: '' });
  await expect(page.locator('#xhs-profile-completeness')).toContainText('确认主页末尾后再开始下载');
  await expect(page.locator('#xhs-profile-completeness')).toContainText('尚未确认主页末尾');
  await expect(page.locator('#xhs-profile-completeness')).toContainText('121 篇，数量仍可能增加');
  assert.equal(await page.locator('#xhs-profile-progress').getAttribute('value'), null);
  await emit(page, { status: 'paused', discovered: 151, completed: 151,
    discoveryIssue: '列表没有加载新帖子，未收到结束标记。' });
  await expect(page.locator('#xhs-profile-completeness')).toContainText('未收到结束标记');
  await expect(page.locator('#xhs-profile-completeness')).toContainText('151 篇，数量仍可能增加');
  assert.equal(await page.locator('#xhs-profile-progress').getAttribute('value'), null);
  await expect(page.locator('#xhs-profile-resume')).toBeEnabled();
  await emit(page, { status: 'completed', discoveryComplete: true, discoveryIssue: '' });
  await expect(page.locator('#xhs-profile-completeness')).toHaveText('已确认主页末尾，共发现 151 篇。');
  await expect(page.locator('#xhs-profile-progress')).toHaveAttribute('value', '100');
  report.checks.push('Fresh discovery explains that downloads wait for the confirmed last page. Legacy 121/9 and 151/151 saved queues remain indeterminate while paused or rediscovering; only explicit discovery completion permits 100%.');

  for (const status of ['paused', 'cancelled', 'canceled', 'error']) {
    await emit(page, { status, profileUrl, directory: directoryA, discoveryComplete: true });
    await expect(page.locator('#xhs-profile-resume')).toBeEnabled();
    await choose(page, directoryB);
    await expect(page.locator('#xhs-message')).toContainText('继续原任务仍使用原目录');
    const before = await page.evaluate(() => window.__profileCalls.filter(call => call.action === 'resumeProfile').length);
    await page.locator('#xhs-profile-resume').click();
    await expect(page.locator('#xhs-profile-status')).toHaveText('正在下载');
    await expect(page.locator('#xhs-directory')).toHaveText(directoryA);
    assert.equal(await page.evaluate(() => window.__profileCalls.filter(call => call.action === 'resumeProfile').length), before + 1);
  }
  for (const fields of [{ profileUrl: '', directory: directoryA }, { profileUrl, directory: '' }, { profileUrl, directory: directoryA, status: 'completed' }]) {
    await emit(page, { status: 'paused', ...fields });
    await expect(page.locator('#xhs-profile-resume')).toBeDisabled();
  }
  await emit(page, { status: 'completed', profileUrl, directory: directoryA });
  report.checks.push('Paused, cancelled and failed saved jobs can resume their authoritative directory; missing profile/directory and completed jobs cannot resume.');

  const items = Array.from({ length: 245 }, (_, index) => ({
    id: (index + 1).toString(16).padStart(24, '0'),
    title: `测试笔记 ${index + 1}`,
    status: index < 7 ? 'failed' : 'completed'
  }));
  await emit(page, { items, discovered: items.length, completed: 238, failed: 7, message: '主页下载已完成。' });
  const list = page.locator('#xhs-profile-items');
  const footer = page.locator('.xhs-queue-footer');
  for (const viewport of [{ width: 1920, height: 1080 }, { width: 1024, height: 620 }]) {
    await page.setViewportSize(viewport);
    const [session, card, bar] = await Promise.all([
      page.locator('#xhs-session-card').boundingBox(), page.locator('.xhs-queue-card').boundingBox(), footer.boundingBox()
    ]);
    assert.ok(Math.abs(session.y - card.y) <= 1 && session.x + session.width < card.x);
    assert.ok(bar.y + bar.height <= viewport.height && Math.abs(card.y + card.height - bar.y - bar.height) <= 2);
    assert.equal(await page.evaluate(() => document.scrollingElement.scrollHeight), viewport.height);
    await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
    assert.ok(await list.evaluate(node => node.scrollTop > 0));
    assert.deepEqual(await footer.boundingBox(), bar);
    await list.evaluate(node => { node.scrollTop = 0; });
  }
  await expect(page.locator('#xhs-queue-count')).toHaveText('已显示 100 / 共 245 篇');
  await page.getByRole('button', { name: '加载更多', exact: true }).click();
  await expect(list.locator('li')).toHaveCount(200);
  await page.getByRole('button', { name: '展开全部（余 45 篇）', exact: true }).click();
  await expect(list.locator('li')).toHaveCount(245);
  await expect(page.locator('#xhs-queue-count')).toHaveText('已显示 245 / 共 245 篇');
  await page.locator('#xhs-queue-filter').selectOption('failed');
  await expect(page.locator('#xhs-queue-count')).toHaveText('已显示 7 / 共 7 篇');
  await expect(page.locator('#xhs-queue-more')).toBeDisabled();
  await page.locator('#xhs-queue-filter').selectOption('all');
  report.checks.push('At 1920×1080 and 1024×620 the two columns align, the list scrolls independently and the footer stays inside the viewport. Its controls expand 100 records to 200 and 245, and filtering updates the counts.');

  await page.setViewportSize({ width: 1440, height: 900 });
  const screenshot = 'xhs-profile-ui.png';
  await page.screenshot({ path: path.join(output, screenshot), fullPage: true });
  report.screenshots.push('artifacts/' + screenshot);
  assert.deepEqual(report.errors, []);
  report.passed = true;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.failure = error.stack;
  throw error;
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(output, 'xhs-profile-ui-verification.json'), JSON.stringify(report, null, 2) + '\n');
}
