import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
const url = process.env.BRCLIO_TEST_URL || 'http://127.0.0.1:4173';
const browser = await chromium.launch({ executablePath: process.env.BRCLIO_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1060 }, permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
const failures = [];
page.on('pageerror', error => failures.push(error.message));
page.on('console', message => { if (message.type() === 'error') failures.push([message.text(), message.location().url].filter(Boolean).join(' ')); });
const report = [];
try {
  for (const path of ['/api/account/session', '/api/account/session?include=suggestionUnreadCount']) {
    await page.route(requestURL => requestURL.href === new URL(path, url).href, route => route.fulfill({ json: { user: null } }));
  }
  await page.goto(url);
  await page.locator('#platform-label').filter({ hasText: '浏览器预览' }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Brclio 方寸 主页', exact: true }).locator('strong').textContent(), 'Brclio 方寸');
  assert.equal(await page.locator('#view-tools').isVisible(), true);
  assert.equal(await page.locator('.nav-item[aria-current="page"]').getAttribute('data-view'), 'tools');
  await page.locator('.nav-item[data-view="copy"]').click();
  assert.match(await page.locator('#path-preview').innerText(), /^\/Users\/brclio\//);
  report.push('default absolute path + honest browser environment');
  await page.locator('#quote-mode').selectOption('double');
  await page.locator('input[name="separator"][value="forward"]').locator('..').click();
  await page.locator('#manual-paths').fill('C:\\Projects\\我的项目\\a b.md\nC:\\Projects\\other.txt');
  assert.equal(await page.locator('#path-preview').innerText(), '"C:/Projects/我的项目/a b.md"\n"C:/Projects/other.txt"');
  await page.locator('#copy-manual').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '"C:/Projects/我的项目/a b.md"\n"C:/Projects/other.txt"');
  await page.locator('#path-preview').click({ button: 'right' });
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '"C:/Projects/我的项目/a b.md"\n"C:/Projects/other.txt"');
  report.push('multi-file Windows formatting and actual browser clipboard');
  await page.locator('input[name="pathMode"][value="relative"]').locator('..').click();
  assert.equal(await page.locator('#copy-preview').isDisabled(), true);
  assert.match(await page.locator('#preview-error').innerText(), /基准|参考/);
  await page.locator('#base-path').fill('C:\\Projects');
  assert.equal(await page.locator('#path-preview').innerText(), '"我的项目/a b.md"\n"other.txt"');
  await page.locator('#save-status span').filter({ hasText: '设置已保存' }).waitFor();
  await page.reload();
  await page.locator('#view-tools').waitFor();
  await page.locator('.nav-item[data-view="copy"]').click();
  await page.locator('#base-path').filter({ visible: true }).waitFor();
  assert.equal(await page.locator('#base-path').inputValue(), 'C:\\Projects');
  assert.equal(await page.locator('#quote-mode').inputValue(), 'double');
  report.push('relative validation, base directory, persisted preferences after reload');
  await page.locator('#reset-settings').click();
  await page.locator('#quote-mode').selectOption('single');
  await page.locator('#manual-paths').fill('/Users/brclio/测试目录/');
  await page.locator('#trailing-slash').check();
  assert.equal(await page.locator('#path-preview').innerText(), "'/Users/brclio/测试目录/'");
  report.push('folder suffix preserves metadata and text quotes');
  await page.locator('#clear-paths').click();
  await page.locator('#reset-settings').click();
  await page.locator('#integration-button').click();
  assert.equal(await page.locator('#help-dialog').isVisible(), true);
  await page.keyboard.press('Escape');
  await page.locator('[data-view="tools"]').first().click();
  await page.locator('.directory-filter summary').click();
  await page.locator('#tool-filter').fill('终端');
  assert.equal(await page.locator('#terminal-card').isVisible(), false);
  assert.equal(await page.locator('#no-tools').isVisible(), true);
  await page.locator('#tool-filter').fill('不存在');
  assert.equal(await page.locator('#no-tools').isVisible(), true);
  assert.equal(await page.locator('.tool-total').textContent(), '0 个工具');
  await page.locator('#clear-tool-filter').click();
  assert.equal(await page.locator('#tool-filter').inputValue(), '');
  assert.equal(await page.locator('.tool-card:visible').count(), 3);
  assert.equal(await page.locator('.tool-total').textContent(), '3 个工具');
  await page.locator('#tool-filter').fill('路径');
  await page.locator('.tool-card:visible').click();
  await page.locator('#open-search').click();
  await page.locator('#global-search').fill('powershell');
  assert.equal(await page.locator('#search-terminal').isVisible(), false);
  assert.equal(await page.locator('#search-empty').isVisible(), true);
  await page.locator('#global-search').fill('path');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#view-copy').isVisible(), true);
  await page.setViewportSize({ width: 780, height: 620 });
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.locator('.brand').click();
  assert.equal(await page.locator('#view-tools').isVisible(), true);
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await page.setViewportSize({ width: 1440, height: 1060 });
  assert.equal(await page.locator('#breadcrumb-current').textContent(), '主页');
  assert.equal(await page.title(), 'Brclio 方寸 · 主页');
  report.push('home on launch, reload and brand navigation');
  assert.equal(await page.locator('#view-parenting iframe').count(), 0);
  await page.locator('#open-search').click();
  await page.locator('#global-search').fill('儿歌');
  await page.keyboard.press('Enter');
  const player = page.frameLocator('#view-parenting iframe');
  await player.locator('#track-count').filter({ hasText: '478 首' }).waitFor();
  await player.locator('#lyric-lines [data-cue="0"]').waitFor();
  await player.locator('#song-language').selectOption('zh-en');
  assert.equal(await player.locator('#track-list [data-track]').count(), 1);
  await player.locator('#song-language').selectOption('');
  await player.locator('#song-search').fill('小白兔白又白');
  assert.ok(await player.locator('[data-track="erge-01"]').isVisible());
  const firstLine = player.locator('#lyric-lines [data-cue="0"]');
  for (const [language, expected] of [['en', ['en']], ['zh', ['zh-CN']], ['both', ['zh-CN', 'en']]]) {
    await player.locator('#lyric-mode').selectOption(language);
    assert.deepEqual(await firstLine.locator('span').evaluateAll(spans => spans.map(span => span.lang)), expected);
  }
  await player.locator('#seek').fill('48');
  assert.equal(await player.locator('#lyric-lines .is-active').count(), 1);
  await player.locator('[data-kind="video"]').click();
  assert.equal(await player.locator('#track-list [data-track]').count(), 431);
  await player.locator('#stage video').waitFor({ state: 'attached' });
  await player.locator('[data-kind="books"]').click();
  assert.equal(await player.locator('#books-panel').isVisible(), true);
  assert.equal(await player.locator('audio, video').count(), 0);
  await player.locator('[data-kind="audio"]').click();
  await player.locator('#song-search').focus();
  await page.keyboard.press('Control+k');
  await page.locator('#search-dialog[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-view="settings"]').click();
  assert.equal(await page.locator('#view-parenting iframe').count(), 0);
  report.push('parenting catalog, language filters, synchronized lyrics, video and book tabs, global shortcut and cleanup');
  assert.equal(await page.locator('#launch-at-login').isDisabled(), true);
  assert.equal(await page.locator('#launch-shortcut').isDisabled(), true);
  assert.equal(await page.locator('#record-shortcut').isDisabled(), true);
  assert.equal(await page.locator('#reset-shortcut').isDisabled(), true);
  assert.match(await page.locator('#shortcut-hint').innerText(), /仅支持 macOS 和 Windows 客户端/);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(overflow, false, `settings horizontal overflow at ${width}`);
  }
  await page.locator('[data-view="copy"]').first().click();
  report.push('tool registry navigation, search, dialog keyboard and capability controls');
  await mkdir('artifacts', { recursive: true });
  for (const width of [1440, 900, 601, 600, 390, 320]) {
    await page.setViewportSize({ width, height: width > 600 ? 1060 : 1000 });
    const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    assert.ok(overflow.scroll <= overflow.client, `horizontal overflow ${width}: ${JSON.stringify(overflow)}`);
    const nameFits = await page.locator('.brand strong').evaluate(name => {
      const text = name.getBoundingClientRect();
      const sidebar = name.closest('.app-sidebar').getBoundingClientRect();
      const search = document.querySelector('#open-search').getBoundingClientRect();
      return text.right <= sidebar.right && (text.bottom <= search.top || text.right <= search.left);
    });
    assert.ok(nameFits, `product name overlaps navigation at ${width}px`);
    await page.screenshot({ path: path.resolve(`artifacts/ui-${width}.png`), fullPage: true });
    if (width === 390) {
      await page.locator('#help-button').click();
      await page.screenshot({ path: path.resolve('artifacts/ui-mobile-guide.png'), fullPage: true });
      await page.keyboard.press('Escape');
    }
  }
  report.push('wide, breakpoint and mobile layout and screenshots');

  for (const width of [1280, 2560]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.locator('.app-sidebar').evaluate(el => el.offsetWidth)).toBe(232);
    const dimensions = await page.evaluate(() => {
      const bounds = selector => document.querySelector(selector).getBoundingClientRect();
      return {
        sidebar: bounds('.app-sidebar').width, header: bounds('.app-header').height,
        settings: bounds('.settings-panel').width, preview: bounds('.preview-panel').width,
        content: bounds('.app-content').width,
      };
    });
    assert.equal(dimensions.sidebar, 232);
    assert.equal(dimensions.header, 52);
    assert.equal(dimensions.content, width - dimensions.sidebar);
    assert.ok(Math.abs(dimensions.settings / dimensions.preview - 1.5) < .02);
  }
  for (const theme of ['dark', 'light']) {
    await page.locator('.nav-item[data-view="settings"]').click();
    await page.locator('#appearance-dark').setChecked(theme === 'dark');
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
    await verifySidebarControls(theme);
    await page.locator('.nav-item[data-view="parenting"]').click();
    await player.locator('html[data-theme="' + theme + '"]').waitFor();
    assert.equal(await player.locator('body').evaluate(node => getComputedStyle(node).backgroundColor),
      theme === 'dark' ? 'rgb(25, 25, 27)' : 'rgb(248, 248, 247)');
  }
  report.push('wide workbench proportions, sidebar and header search, collapse focus and both themes');
  assert.deepEqual(failures, []);
  console.log(JSON.stringify({ passed: report, consoleErrors: failures }, null, 2));
} finally { await context.close(); await browser.close(); }


async function verifySidebarControls(theme) {
  const sidebar = page.locator('.app-sidebar');
  const header = page.locator('.app-header');
  const sidebarSearch = sidebar.getByRole('button', { name: '搜索工具', exact: true });
  const headerSearch = header.getByRole('button', { name: '搜索工具', exact: true });
  const collapse = sidebar.getByLabel('收起边栏', { exact: true });
  const expand = header.getByLabel('展开边栏', { exact: true });
  const input = page.locator('#global-search');
  const dialog = page.locator('#search-dialog');
  const bounds = async node => {
    const box = await node.boundingBox();
    assert.ok(box);
    return box;
  };
  const centerY = box => box.y + box.height / 2;
  async function openAndDismiss(search) {
    await search.click();
    await expect(input).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    await expect(search).toBeFocused();
  }
  async function verifyTooltip(control, name) {
    await control.hover();
    const tip = control.locator('.shell-tooltip');
    await expect(tip).toContainText(name);
    await expect(tip).toHaveCSS('opacity', '1');
    const tipBounds = await bounds(tip);
    assert.ok(tipBounds.x >= 0 && tipBounds.x + tipBounds.width <= page.viewportSize().width);
    assert.ok(tipBounds.y >= 0 && tipBounds.y + tipBounds.height <= page.viewportSize().height);
    await expect(control).toHaveCSS('background-color', theme === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(24, 24, 27, 0.06)');
    if (control === sidebarSearch) {
      await expect(tip.locator('kbd')).toHaveText(/^(?:⌘\s*K|Ctrl K)$/);
    }
  }
  async function verifyIcon(control) {
    const box = await bounds(control);
    assert.ok([28, 30].includes(box.width) && box.height === box.width, 'compact square sidebar control');
    assert.equal(await control.evaluate(el => getComputedStyle(el).getPropertyValue('-webkit-app-region')), 'no-drag');
    return box;
  }

  await page.setViewportSize({ width: 1280, height: 850 });
  await expect(headerSearch).toBeHidden();
  await expect(expand).toBeHidden();
  const topRow = await bounds(sidebar.locator('.sidebar-heading'));
  const brand = await bounds(sidebar.locator('.brand-mark'));
  const crumbs = await bounds(header.locator('.breadcrumbs'));
  const account = await bounds(header.locator('#account-button'));
  const search = await verifyIcon(sidebarSearch);
  const close = await verifyIcon(sidebar.locator('label.sidebar-toggle'));
  assert.equal(topRow.height, 52);
  assert.equal(brand.width, 28);
  assert.equal(brand.height, 28);
  const label = await bounds(sidebar.locator('.nav-label').first());
  const navGap = label.y - (topRow.y + topRow.height);
  assert.ok(navGap >= 8 && navGap <= 12, 'workspace navigation starts below the header');
  for (const box of [brand, crumbs, account, search, close]) {
    assert.ok(Math.abs(centerY(box) - centerY(topRow)) <= 1, 'header items share the same centerline');
  }
  assert.ok(search.x + search.width <= close.x, 'sidebar search precedes collapse');
  await verifyTooltip(sidebarSearch, /搜索工具/);
  await page.screenshot({path: path.resolve(`artifacts/shell-${theme}-expanded.png`), clip: { x:0, y:0, width:1280, height:126 }});
  await openAndDismiss(sidebarSearch);
  await collapse.focus();
  await page.keyboard.press('Space');
  await expect(expand).toBeFocused();
  await expect(sidebarSearch).toBeHidden();
  await expect(collapse).toBeHidden();
  await expect.poll(() => sidebar.evaluate(el => el.offsetWidth)).toBe(72);
  const open = await verifyIcon(header.locator('label.sidebar-toggle'));
  const find = await verifyIcon(headerSearch);
  assert.ok(open.x + open.width <= find.x, 'header expand precedes search');
  await verifyTooltip(header.locator('label.sidebar-toggle'), /展开边栏/);
  await page.screenshot({path: path.resolve(`artifacts/shell-${theme}-collapsed.png`), clip: { x:0, y:0, width:1280, height:126 }});
  await openAndDismiss(headerSearch);
  for (const shortcut of ['Control+k', 'Meta+k']) {
    await page.keyboard.press(shortcut);
    await expect(input).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
  }
  if (theme === 'light') {
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(sidebarSearch).toBeVisible();
    await expect(headerSearch).toBeHidden();
    await expect(page.locator('#sidebar-collapse')).toBeHidden();
    await openAndDismiss(sidebarSearch);
    await page.setViewportSize({ width: 1280, height: 850 });
    await expect(expand).toBeVisible();
    await expect(page.locator('#sidebar-collapse')).toBeChecked();
  }
  await expand.click();
  await expect(collapse).toBeFocused();
  await expect(headerSearch).toBeHidden();
}
