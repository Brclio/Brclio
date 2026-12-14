import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const browser = await chromium.launch({
  channel: process.env.BRCLIO_CHROME ? undefined : 'chrome',
  executablePath: process.env.BRCLIO_CHROME,
});
try {
  const page = await browser.newPage();
  await page.clock.install();
  await page.setContent('<section id="view-youtube"></section>');
  await page.evaluate(() => {
    window.membershipOpened = 0;
    window.addEventListener('brclio:open-membership', () => window.membershipOpened++);
    window.BrclioHost = {
      youtubeParse: () => new Promise((resolve, reject) => { window.parsing = { resolve, reject }; }),
      youtubeDownload: () => new Promise(resolve => { window.finishDownload = resolve; }),
      onYoutubeProgress: callback => { window.sendProgress = callback; },
    };
    window.account = userId => window.dispatchEvent(new CustomEvent('brclio:account-state', { detail: { known: true, userId } }));
    window.member = (userId, milliseconds, active = true) => window.dispatchEvent(new CustomEvent('brclio:membership-state', {
      detail: { userId, active, localCredential: true, expiresAt: new Date(Date.now() + milliseconds).toISOString() },
    }));
    window.finishParse = () => window.parsing.resolve({ id: 'Xbs0ygWgfWQ', url: 'https://youtu.be/Xbs0ygWgfWQ', title: '会员样片' });
  });
  await page.addScriptTag({ path: fileURLToPath(new URL('../web/youtube.js', import.meta.url)) });
  const link = page.locator('#youtube-url'), parse = page.locator('#youtube-parse');
  const gate = page.locator('#youtube-membership'), open = page.locator('#youtube-open-member');
  const result = page.locator('#youtube-result'), download = page.locator('#youtube-download'), status = page.locator('#youtube-status');

  await link.fill('https://youtu.be/Xbs0ygWgfWQ'); await expect(parse).toBeDisabled();
  await open.click();
  assert.equal(await page.evaluate(() => window.membershipOpened), 1);
  await page.evaluate(() => { window.account('A'); window.member('A', 60000, false); });
  await expect(gate).toBeVisible(); await expect(open).toHaveText('查看会员');
  await expect(link).toHaveValue('https://youtu.be/Xbs0ygWgfWQ');
  await page.evaluate(() => window.member('different-user', 60000));
  await expect(parse).toBeDisabled();
  await page.evaluate(() => window.member('A', 60000));
  await expect(gate).toBeHidden(); await parse.click();
  await page.evaluate(() => { window.account('B'); window.finishParse(); });
  await expect(link).toBeEmpty(); await expect(result).toBeHidden(); await expect(status).toBeEmpty();

  await page.evaluate(() => window.member('B', 60000));
  await link.fill('https://youtu.be/Xbs0ygWgfWQ'); await parse.click();
  await page.evaluate(() => window.sendProgress({phase:'route', route:'builtin'}));
  await expect(page.locator('#youtube-route')).toContainText('本次连接使用内置代理');
  await page.evaluate(() => window.sendProgress({phase:'retrying'}));
  await expect(status).toContainText('重新获取视频信息');
  await page.evaluate(() => window.parsing.reject(new Error('无法连接内置代理，请稍后重试。')));
  await expect(status).toContainText('无法连接内置代理'); await expect(gate).toBeHidden();
  await parse.click(); await page.evaluate(() => window.finishParse()); await expect(result).toBeVisible();
  await download.click();
  await page.evaluate(() => window.sendProgress({phase:'route', route:'system'}));
  await expect(page.locator('#youtube-route')).toContainText('本次连接使用系统代理');
  await page.evaluate(() => window.sendProgress({phase:'downloading', percent:40}));
  await expect(status).toContainText('40%');
  await page.evaluate(() => window.sendProgress({phase:'resuming'}));
  await expect(status).toContainText('续传');
  await expect(page.locator('#youtube-progress')).toHaveAttribute('value', '40');
  await page.evaluate(() => window.sendProgress({phase:'retrying'}));
  await expect(status).toContainText('重新获取下载地址');
  assert.equal(await page.locator('#youtube-progress').getAttribute('value'), null);
  await page.clock.fastForward(61000);
  await expect(gate).toContainText('到期'); await expect(download).toBeDisabled();
  await page.evaluate(() => window.finishDownload({path:'saved-video.mp4'}));
  await expect(status).toContainText('saved-video.mp4');
  await expect(download).toBeDisabled();
  await page.evaluate(() => window.member('B', 60000));
  await expect(download).toBeEnabled();
  await download.click();
  await page.evaluate(() => { window.account(null); window.finishDownload({path:'other-user-private-path'}); });
  await expect(status).toBeEmpty(); await expect(link).toBeEmpty(); await expect(result).toBeHidden();
  console.log('YouTube membership UI passed guest/login, purchase entry, renewal, account switch, stale results, proxy retry and expiry during download.');
} finally {
  await browser.close();
}
