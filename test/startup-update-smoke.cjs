'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.join(__dirname, '..');

// Start the real main process after installing the transport fixture. This
// also intercepts the first request when it starts before Playwright sees a window.
function bootFixture() {
  const { app, ipcMain, net, session } = require('electron');
  const { AsyncLocalStorage } = require('node:async_hooks');
  const { mockElectronRequest } = require('./electron-update-request-fixture.cjs');
  const { API_URL } = require('../desktop/updater.cjs');
  const fixture = globalThis.startupFixture = {
    version: process.env.BRCLIO_FIXTURE_RELEASE, checks: 0, downloads: 0, started: 0, completed: 0,
  };
  app.getVersion = () => '1.0.0';
  // Simulate the installed app only for this IPC. Normal startup must not
  // repair a real Windows shell registration or enable a real installer.
  const startupIPC = new AsyncLocalStorage();
  Object.defineProperty(app, 'isPackaged', { get: () => startupIPC.getStore() === true });
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, callback) => {
    if (channel !== 'brclio:update:startup-check') return handle(channel, callback);
    handle(channel, async (...args) => {
      fixture.started++;
      try { return await startupIPC.run(true, callback, ...args); }
      finally { fixture.completed++; }
    });
  };
  app.whenReady().then(() => {
    session.defaultSession.resolveProxy = async () => 'PROXY 127.0.0.1:1234';
    session.fromPartition('brclio-update-system', { cache: false }).resolveProxy = session.defaultSession.resolveProxy;
  });
  net.fetch = async () => Response.json({});
  net.request = mockElectronRequest(async url => {
    if (url !== API_URL) {
      fixture.downloads++;
      return new Response(null, { status: 403 }); // Exercise the failure path before any installation.
    }
    fixture.checks++;
    if (process.env.BRCLIO_FIXTURE_WAIT && fixture.checks === 1) {
      await new Promise(resolve => { fixture.releaseMetadata = resolve; });
    }
    if (fixture.version === 'offline') return new Response(null, { status: 403 });
    const tag = 'v' + fixture.version;
    const suffix = process.platform === 'darwin' ? 'mac-' + process.arch + '.dmg' : 'windows-x64.exe';
    const names = ['Brclio-' + fixture.version + '-' + suffix, 'SHA256SUMS.txt'];
    return Response.json({ tag_name: tag, assets: names.map(name => ({
      name, size: 100, browser_download_url: 'https://github.com/Brclio/Brclio/releases/download/' + tag + '/' + name,
    })) });
  });
  require('../desktop/main.cjs');
}

async function verifyStartupUpdates() {
  if (!(process.platform === 'darwin' || (process.platform === 'win32' && process.arch === 'x64'))) {
    console.log('SKIP startup update prompts: native installer fixtures require macOS or Windows x64.');
    return;
  }
  const { _electron: electron, expect } = require('@playwright/test');
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-startup-update-'));
  let application, page;
  const fixture = () => application.evaluate(() => globalThis.startupFixture);
  const dialog = () => page.locator('#startup-update-dialog');
  const waitForUI = () => page.waitForFunction(() => document.body.dataset.initialized === 'true', null, { timeout: 60_000 });
  async function waitForStartup(completed) {
    await waitForUI();
    await expect.poll(async () => (await fixture()).completed).toBe(completed);
    // Let the IPC reply reach the renderer and complete the dialog decision.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  }
  async function launch(version, reloadDuringCheck = false) {
    if (application) await application.close();
    application = await electron.launch({ cwd: root, args: [__filename],
      env: { ...process.env, BRCLIO_USER_DATA: userData, BRCLIO_FIXTURE_RELEASE: version,
        BRCLIO_FIXTURE_WAIT: reloadDuringCheck ? '1' : '' } });
    page = await application.firstWindow({ timeout: 60_000 });
    if (reloadDuringCheck) {
      await waitForUI();
      await expect.poll(async () => (await fixture()).checks).toBe(1);
      await page.reload();
      await waitForUI();
      await expect.poll(async () => (await fixture()).started).toBe(2);
      await application.evaluate(() => globalThis.startupFixture.releaseMetadata());
    }
    await waitForStartup(reloadDuringCheck ? 2 : 1);
    assert.equal((await fixture()).checks, 1, 'Every cold launch checks release metadata once');
    assert.equal((await fixture()).downloads, 0, 'Checking alone never starts a download');
  }
  try {
    await launch('1.0.1', true);
    await expect(dialog()).toContainText('1.0.1');
    await page.click('#startup-update-close');
    await expect(dialog()).not.toBeVisible();

    // A new version appears while this process stays alive.
    await application.evaluate(({ BrowserWindow }) => {
      globalThis.startupFixture.version = '1.0.2';
      const window = BrowserWindow.getAllWindows()[0];
      window.minimize();
      window.restore();
      window.focus();
    });
    await page.reload();
    await waitForStartup(3);
    if (process.platform === 'darwin') {
      const nextWindow = application.waitForEvent('window');
      await application.evaluate(async ({ app, BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        await new Promise(done => { window.once('closed', done); window.close(); });
        app.emit('activate');
      });
      page = await nextWindow;
      await waitForStartup(4);
    }
    assert.equal((await fixture()).checks, 1, 'Restoring, reloading and recreating the window do not check again');
    await expect(dialog()).not.toBeVisible();

    await launch('1.0.1');
    await expect(dialog()).not.toBeVisible();
    await page.click('[data-view="settings"]');
    await page.click('#check-update');
    await expect(page.locator('#update-status-title')).toContainText('1.0.1');
    assert.equal((await fixture()).checks, 2, 'Manual checks remain available after dismissing this version');
    await expect(dialog()).not.toBeVisible();

    await launch('1.0.2');
    await expect(dialog()).toContainText('1.0.2');
    await page.click('#startup-update-upgrade');
    await expect(dialog()).not.toBeVisible();
    await expect.poll(async () => (await fixture()).downloads).toBe(1);
    await expect.poll(() => page.evaluate(async () => (await window.brclio.getUpdateState()).status)).toBe('error');

    for (const release of ['1.0.2', '1.0.1', '1.0.0', 'offline']) {
      await launch(release);
      await expect(dialog()).not.toBeVisible();
    }
    await launch('1.0.3');
    await expect(dialog()).toBeVisible();
    await launch('1.0.3'); // Quitting while looking at the reminder also counts.
    await expect(dialog()).not.toBeVisible();
    console.log('PASS startup update prompts: cold launches, restore/reload/window recreation, per-version dismissal and upgrade, manual checks, current version and offline startup.');
  } finally {
    try { if (application) await application.close(); }
    finally { await fs.rm(userData, { recursive: true, force: true }); }
  }
}

if (process.versions.electron) bootFixture();
else if (require.main === module) verifyStartupUpdates().catch(error => { console.error(error.stack); process.exitCode = 1; });
module.exports = { verifyStartupUpdates };
