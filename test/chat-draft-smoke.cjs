'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { gitHash } = require('../desktop/chat-image-upload.cjs');
const { mockElectronRequest } = require('./electron-update-request-fixture.cjs');

const root = path.join(__dirname, '..');

// Run the regular main process, preload and renderer. Only the remote transport
// is replaced. This fixture never opens a network connection or uses system clipboard data.
function installTransport({net}) {
  const fixture = globalThis.chatDraftFixture = { offline: process.env.BRCLIO_DRAFT_OFFLINE === '1', failSend: false, attempts: [] };
  const offline = () => Response.json({error: 'Offline fixture'}, {status: 503});
  net.request = mockElectronRequest(offline);
  net.fetch = async (rawUrl, options = {}) => {
    const url = new URL(rawUrl);
    if (fixture.offline || url.origin !== 'https://tools.brclio.com') return offline();
    const headers = new Headers(options.headers);
    const bearer = headers.get('Authorization')?.split(' ')[1];
    const owner = bearer && JSON.parse(Buffer.from(bearer.split('.')[0], 'base64url').toString()).id;
    const user = id => id && {id, username: id, nickname: id, email: id + '@example.test'};
    const json = body => Response.json(body);
    if (url.pathname === '/api/account/login') {
      const id = JSON.parse(options.body).identifier;
      assert.ok(['alice', 'bob'].includes(id));
      const token = Buffer.from(JSON.stringify({typ: 'account', mode: 'native', id,
        exp: Math.floor(Date.now() / 1000) + 3600})).toString('base64url') + '.fixture';
      return json({token, user: user(id)});
    }
    if (url.pathname === '/api/account/session') return json({user: user(owner) || null, passwordEnabled: true});
    if (url.pathname === '/api/account/logout') return json({ok: true});
    if (url.pathname === '/api/account/data') return json({userId: owner, preferences: {}});
    if (url.pathname === '/api/account/chat/sync') {
      assert.ok(owner);
      return json({userId: owner, after: 0, through: 0, until: 0, pages: [], more: false});
    }
    if (url.pathname === '/api/account/chat/uploads') {
      assert.ok(owner);
      const bytes = Buffer.from(options.body);
      const image = {sha: gitHash(bytes), size: bytes.length, mime: headers.get('Content-Type'),
        name: decodeURIComponent(headers.get('X-Brclio-Image-Name'))};
      assert.equal(image.sha, headers.get('X-Brclio-Image-Sha'));
      return json({userId: owner, sha: image.sha, receipt: JSON.stringify(image)});
    }
    if (url.pathname === '/api/account/chat/messages') {
      const {requestId, expectedUserId, text, images: receipts} = JSON.parse(options.body);
      assert.equal(expectedUserId, owner);
      const images = receipts.map(receipt => JSON.parse(receipt));
      const message = {id: requestId, seq: 1, authorId: owner, author: owner, createdAt: new Date().toISOString(), text, images};
      fixture.attempts.push(message);
      return fixture.failSend ? Response.json({error: '测试发送失败'}, {status: 503}) : json({userId: owner, message});
    }
    if (url.pathname.startsWith('/api/account/chat/thumbnails/')) return Response.json({error: 'No preview'}, {status: 404});
    return offline();
  };
}

async function verifyDrafts() {
  const {_electron, expect} = require('@playwright/test');
  const executable = process.env.BRCLIO_DRAFT_EXECUTABLE;
  const version = process.env.BRCLIO_DRAFT_EXPECTED_VERSION || require('../package.json').version;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-chat-draft-smoke-'));
  const profile = path.join(temp, 'profile');
  const source = path.join(temp, '选择的图.png');
  const icon = await fs.readFile(path.join(root, 'web/assets/icon.png'));
  const pictures = [3_000_000, 2, 3, 4].map(length => Buffer.concat([icon, Buffer.alloc(length, 1)]));
  const alice = '同一条草稿\n第二行 🖼️', bob = 'Bob 自己的草稿';
  let app, page;
  const editor = () => page.locator('#chat-text');
  const names = () => page.locator('#chat-drafts li span');
  async function launch(offline = false) {
    // The installed binary can initialize before Playwright attaches. Block external
    // hosts at startup as well as replacing its account transport before any UI action.
    const args = ['--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'];
    // Hosted Ubuntu runners cannot start Chromium's user-namespace sandbox.
    if (process.platform === 'linux') args.unshift('--no-sandbox');
    app = await _electron.launch({cwd: root, args: executable ? args : [...args, root],
      ...(executable && {executablePath: path.resolve(root, executable)}),
      env: {...process.env, BRCLIO_USER_DATA: profile, BRCLIO_DRAFT_OFFLINE: offline ? '1' : ''}, timeout: 60000});
    const identity = await app.evaluate(async (electron, source) => {
      // The debugger can attach mid-initialization. Load the fixture on the next main-process turn.
      await new Promise(resolve => setImmediate(resolve));
      const load = process.getBuiltinModule('node:module').createRequire(source);
      load(source).installTransport(electron);
      return {packaged: electron.app.isPackaged, version: electron.app.getVersion(),
        appPath: electron.app.getAppPath(), profile: electron.app.getPath('userData')};
    }, __filename);
    assert.equal(path.resolve(identity.profile), path.resolve(profile));
    if (executable) {
      assert.equal(identity.packaged, true);
      assert.equal(identity.version, version);
      assert.equal(path.basename(identity.appPath), 'app.asar');
    }
    page = await app.firstWindow({timeout: 60000});
    // Electron owns beforeunload through will-prevent-unload. A DevTools
    // auto-accept can race the native close handler and skip the path under test.
    page.on('dialog', dialog => { if (dialog.type() !== 'beforeunload') void dialog.dismiss().catch(() => {}); });
    await page.locator('body[data-ready="true"]').waitFor({state: 'attached', timeout: 60000});
    await page.locator('.nav-item[data-view="chat"]').click();
  }
  async function quit() {
    const instance = app;
    let forced = false;
    const timeout = setTimeout(() => { forced = true; instance.process().kill('SIGKILL'); }, 20000);
    try { await instance.close(); } // Calls app.quit() in the actual main process.
    finally { clearTimeout(timeout); app = null; }
    assert.equal(forced, false, 'Brclio must finish saving and quit normally');
  }
  async function closeWindow() {
    const exited = app.waitForEvent('close', {timeout: 0});
    await Promise.all([page.waitForEvent('close', {timeout: 15000}),
      app.evaluate(({BrowserWindow}) => { setImmediate(() => BrowserWindow.getAllWindows()[0].close()); })]);
    if (process.platform === 'darwin') await quit(); // Closing a macOS window leaves the app running.
    await exited;
    app = null;
  }
  async function signIn(id, previousUser) {
    await page.locator('#account-button').click();
    if (previousUser) await page.locator('#account-logout').click();
    await page.locator('#account-identifier').fill(id);
    await page.locator('#account-login-password').fill('fixture-password');
    await page.locator('#account-login-form button[type="submit"]').click();
    await expect(page.locator('#account-profile-name')).toHaveText(id);
    await page.locator('#account-dialog .account-close').click();
    await expect(editor()).toBeEditable();
  }
  async function attachFromEvent(event, name, bytes) {
    await page.evaluate(({event, name, data}) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(data), ch => ch.charCodeAt(0))], name, {type: 'image/png'}));
      if (event === 'paste') {
        document.querySelector('#chat-text').dispatchEvent(new ClipboardEvent('paste', {clipboardData: transfer, bubbles: true, cancelable: true}));
      } else {
        document.querySelector('#chat-workspace').dispatchEvent(new DragEvent('drop', {dataTransfer: transfer, bubbles: true, cancelable: true}));
      }
    }, {event, name, data: bytes.toString('base64')});
  }

  try {
    await fs.writeFile(source, pictures[0]);
    await launch();
    await signIn('alice', false);
    await attachFromEvent('paste', '粘贴.png', pictures[1]);
    await attachFromEvent('drop', '拖入.png', pictures[2]);
    await attachFromEvent('drop', '已移除.png', pictures[3]);
    await page.getByRole('button', {name: '移除 已移除.png', exact: true}).click();
    await editor().fill(alice);
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#chat-attach').click();
    await (await chooser).setFiles(source);
    // Close the window immediately after selecting a disk-backed File. No storage hooks or flush waits.
    await closeWindow();
    await fs.rm(source);
    await launch(true);
    const expectedNames = ['粘贴.png', '拖入.png', path.basename(source)];
    await expect(editor()).toHaveValue(alice);
    await expect(names()).toHaveText(expectedNames);
    await expect.poll(() => page.locator('#chat-drafts img').evaluateAll(images =>
      images.filter(img => img.complete && img.naturalWidth > 0).length)).toBe(3);

    await app.evaluate(() => { globalThis.chatDraftFixture.offline = false; });
    await signIn('bob', true);
    await expect(editor()).toHaveValue('');
    await expect(names()).toHaveCount(0);
    await editor().fill(bob);
    await signIn('alice', true);
    await expect(editor()).toHaveValue(alice);
    await expect(names()).toHaveText(expectedNames);
    const edited = alice + '\n重启后补充';
    await editor().fill(edited);
    await app.evaluate(() => { globalThis.chatDraftFixture.failSend = true; });
    await page.locator('#chat-send').click();
    await expect(page.locator('#chat-status')).toContainText('测试发送失败');
    await expect(editor()).toHaveValue(edited);
    await expect(names()).toHaveText(expectedNames);
    const [failed] = await app.evaluate(() => globalThis.chatDraftFixture.attempts);
    assert.equal(failed.text, edited);
    assert.deepEqual(failed.images.map(image => image.sha), [pictures[1], pictures[2], pictures[0]].map(gitHash));

    await quit();
    await launch();
    await expect(editor()).toHaveValue(edited);
    await expect(names()).toHaveText(expectedNames);
    await page.locator('#chat-send').click();
    await expect(page.locator('#chat-status')).toHaveText('已发送');
    const [sent] = await app.evaluate(() => globalThis.chatDraftFixture.attempts);
    assert.equal(sent.id, failed.id);
    assert.equal(sent.authorId, 'alice');
    assert.equal(sent.text, edited);
    assert.deepEqual(sent.images, failed.images);
    await expect(editor()).toHaveValue('');
    await expect(names()).toHaveCount(0);
    await quit();
    await launch();
    await expect(page.locator('#chat-messages')).toContainText('重启后补充');
    await expect(editor()).toBeEditable();
    await expect(editor()).toHaveValue('');
    await expect(names()).toHaveCount(0);
    await signIn('bob', true);
    await expect(editor()).toHaveValue(bob);
    await expect(names()).toHaveCount(0);
    const lastText = bob + '，刚输入就退出';
    await editor().fill(lastText);
    await quit();
    await launch();
    await expect(editor()).toHaveValue(lastText);
    console.log('PASS ' + (executable ? 'packaged Brclio ' + version : 'development Brclio') + ' chat drafts: file, paste and drop bytes survive restarts and source removal; account isolation, removals, failed sends, retries, cleanup and immediate quit.');
  } finally {
    try { if (app) await quit(); }
    finally { await fs.rm(temp, {recursive: true, force: true, maxRetries: 8, retryDelay: 150}); }
  }
}

if (require.main === module) verifyDrafts().catch(error => { console.error(error.stack); process.exitCode = 1; });
module.exports = {installTransport};
