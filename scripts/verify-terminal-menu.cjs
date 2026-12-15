'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { _electron: electron, expect } = require('@playwright/test');
const { offlineLaunchArgs } = require('../test/electron-update-request-fixture.cjs');

async function main() {
  const root = path.resolve(__dirname, '..');
  const windows = process.platform === 'win32';
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-menu-'));
  const env = { ...process.env, BRCLIO_USER_DATA: path.join(temporary, 'user-data') };
  if (windows) delete env.PSModulePath;
  else Object.assign(env, { ZDOTDIR: temporary, HISTFILE: path.join(temporary, 'history') });
  const executable = process.env.BRCLIO_SMOKE_EXECUTABLE && path.resolve(process.env.BRCLIO_SMOKE_EXECUTABLE);
  const prefix = executable ? [] : [root];
  const first = path.join(temporary, "项目 A & '$(abc)'");
  const second = path.join(temporary, '第二个文件夹');
  const file = path.join(second, 'a & b.asar');
  let app;
  try {
    for (const [folder, marker] of [[first, 'FIRST-CWD'], [second, 'SECOND-CWD']]) {
      await fs.mkdir(folder);
      await fs.writeFile(path.join(folder, 'here.txt'), marker + '\n');
    }
    await fs.writeFile(file, 'fixture');
    const launch = windows ? ['--brclio-terminal', '--', first] :
      ['brclio://open-terminal?payload=' + Buffer.from(JSON.stringify([first])).toString('base64url')];
    app = await electron.launch({ cwd: root, env, args: [...prefix, ...offlineLaunchArgs, ...launch],
      ...(executable ? { executablePath: executable } : {}) });
    const home = await app.firstWindow();
    await expect(home.locator('#view-terminal')).toBeVisible({ timeout: 30000 });
    const findTerminal = () => app.windows().find(page => page.url().endsWith('/desktop/terminal/index.html'));
    await expect.poll(() => Boolean(findTerminal()), { timeout: 20000 }).toBe(true);
    const terminal = findTerminal();
    const tabs = terminal.locator('#tabs [role=tab]');
    const active = terminal.locator('.pane.active:visible');
    async function checkCwd(count, marker) {
      await expect(tabs).toHaveCount(count, { timeout: 15000 });
      await expect(active).toHaveAttribute('data-state', 'running', { timeout: 15000 });
      if (windows) await expect(active.locator('.xterm-rows')).toContainText(/PS [^>]*>/, { timeout: 15000 });
      // Reading a relative file proves the shell really started in this directory.
      await active.evaluate((pane, cmd) => window.brclioTerminal.write(pane.dataset.id, cmd + '\r'),
        windows ? 'Get-Content -LiteralPath .\\here.txt' : 'cat ./here.txt');
      await expect(active.locator('.xterm-rows')).toContainText(marker, { timeout: 15000 });
    }
    await checkCwd(1, 'FIRST-CWD');
    const original = await active.getAttribute('data-id');
    await app.evaluate(({ clipboard }) => {
      globalThis.menuClipboardWrites = 0;
      clipboard.writeText = () => { globalThis.menuClipboardWrites++; };
    });
    await home.locator('.nav-item[data-view=copy]').click();
    const secondInstance = target => promisify(execFile)(executable || require('electron'),
      [...prefix, '--brclio-terminal', '--', target], { cwd: root, env, timeout: 20000 });
    await secondInstance(file);
    await expect(home.locator('#view-terminal')).toBeVisible();
    await checkCwd(2, 'SECOND-CWD');
    await terminal.locator('#presentation').click();
    await expect(terminal.locator('#presentation')).toHaveText('收回主窗口');
    if (windows) await secondInstance(first + '\\.');
    else await app.evaluate(({ app }, folder) => {
      const payload = Buffer.from(JSON.stringify([folder])).toString('base64url');
      app.emit('open-url', { preventDefault() {} }, 'brclio://open-terminal?payload=' + payload);
    }, first);
    await checkCwd(3, 'FIRST-CWD');
    await expect(terminal.locator('#presentation')).toHaveText('收回主窗口');
    await expect(terminal.locator('#directory-label')).toHaveText('主目录');
    await tabs.first().click();
    await expect(active).toHaveAttribute('data-id', original);
    await expect(active.locator('.xterm-rows')).toContainText('FIRST-CWD');
    assert.equal(await app.evaluate(() => globalThis.menuClipboardWrites), 0);
    console.log('Verified shell working directories for cold, second-instance and detached menu launches, preserving the initial tab and directory preference.');
  } finally {
    await app?.close();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
