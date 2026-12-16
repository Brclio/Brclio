'use strict';

const { app, BrowserWindow, WebContentsView, clipboard, dialog, globalShortcut, ipcMain, Menu, net, Notification, protocol, session, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { productName } = require('../package.json');
const { pathToFileURL } = require('node:url');
const { formatPaths, normalizeSettings } = require('../core/path-engine.cjs');
const { createSettingsStore } = require('./settings.cjs');
const { createShortcutManager, normalizeShortcut } = require('./shortcuts.cjs');
const { createSelectionCopier } = require('./selected-paths.cjs');
const { createIntegration } = require('./integration.cjs');
const { getLaunchRequest } = require('./arguments.cjs');
const { getFinderRequest } = require('./deep-link.cjs');
const { launchDirectory } = require('./terminal/launch-directory.cjs');
const { createUpdater } = require('./updater.cjs');
const { createUpdateProxy } = require('./update-proxy.cjs');
const { electronUpdateFetch, electronAudioFetch } = require('./electron-update-fetch.cjs');
const { createMacInstaller } = require('./mac-installer.cjs');
const { createWindowsInstaller } = require('./windows-installer.cjs');
const { isLocalDocument } = require('./trusted-url.cjs');
const { createAccountClient } = require('./account.cjs');
const { createSoftwareLogs, errorFields } = require('./software-logs.cjs');
const { createDesktopLyrics } = require('./parenting-desktop-lyrics.cjs');

// Register before app readiness so the isolated media proxy has a secure,
// stream-capable origin. Existing account and update transports stay separate.
protocol.registerSchemesAsPrivileged([{ scheme: 'brclio-xhs', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
} }, { scheme: 'brclio-parenting', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
} }]);

// Electron uses this name for macOS Keychain storage, including existing sessions.
app.setName('Brclio');
app.setPath('userData', process.env.BRCLIO_USER_DATA
  ? path.resolve(process.env.BRCLIO_USER_DATA)
  : path.join(app.getPath('appData'), 'com.brclio.toolbox'));
if (process.platform === 'win32') app.setAppUserModelId('com.brclio.toolbox');

let initialRequest;
let startupError;
try { initialRequest = getLaunchRequest(process.argv); } catch (error) { startupError = error; }
const updateLaunchArgs = process.argv.filter((value, index, argv) =>
  ['--brclio-update-job', '--brclio-update-token'].includes(value) || ['--brclio-update-job', '--brclio-update-token'].includes(argv[index - 1]));
const gotLock = app.requestSingleInstanceLock({ ...initialRequest, updateLaunchArgs });
let mainWindow;
let prepareChatDraftQuit;
let terminalHost;
let terminalAlerts;
let rendererReady = false;
let mainDocumentGeneration = 0;
let pendingUpdateLaunchArgs = updateLaunchArgs;
let openedByInstaller = updateLaunchArgs.length > 0;
let pendingPaths = [];
let copyQueue = Promise.resolve();
let idleExit;
let keepRunning = false;
let pendingLaunches = initialRequest ? [initialRequest] : [];
let terminalQueue = Promise.resolve();
const indexPath = path.join(__dirname, '..', 'web', 'index.html');
const indexURL = pathToFileURL(indexPath).href;
const desktopLyrics = createDesktopLyrics({ getMainWindow: () => mainWindow, indexPath });
const parentingPath = path.join(__dirname, '..', 'web', 'parenting-player.html');
let parentingVideoCache;
let parentingAudioCache;
const softwareLogs = createSoftwareLogs({ directory: path.join(app.getPath('userData'), 'software-logs'), version: app.getVersion() });
let chatService;
const youtubePlatform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform];
const mediaToolsDirectory = app.isPackaged ? path.join(process.resourcesPath, 'youtube-tools') :
  path.join(__dirname, '..', 'runtime', youtubePlatform + '-' + process.arch, 'youtube-tools');
const youtube = require('./youtube.cjs').createYoutubeService({
  readMembership: () => account.readMembership(),
  openProxy: require('./youtube-proxy.cjs').createYoutubeProxy({
    getSession: name => session.fromPartition(name, { cache: false }),
    getDefaultSession: () => session.defaultSession,
    openBuiltin: (signal, options) => updateProxy.openYoutubeBuiltin(signal, options),
  }),
  toolsDirectory: mediaToolsDirectory,
  async chooseDirectory(signal) {
    const choice = dialog.showOpenDialog(mainWindow, {
      title: '选择 YouTube 视频保存目录', defaultPath: app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory'],
    });
    let onAbort;
    const aborted = new Promise(resolve => {
      onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const result = await Promise.race([choice, aborted]);
      return result && !result.canceled ? result.filePaths[0] : null;
    } finally { signal.removeEventListener('abort', onAbort); }
  },
  onProgress(event) {
    const contents = mainWindow?.webContents;
    if (contents && !contents.isDestroyed() && isLocalDocument(contents.getURL(), indexPath)) {
      contents.send('brclio:youtube:progress', event);
    }
  },
});
let converter, recorder;
let preparingQuit = false;
const pendingMediaRequests = new Set();
const converterOptions = {
  ffmpeg: path.join(mediaToolsDirectory, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
  getWindow: () => mainWindow, dialog, shell, userData: app.getPath('userData'),
  emit(event) {
    const contents = mainWindow?.webContents;
    if (contents && !contents.isDestroyed() && isLocalDocument(contents.getURL(), indexPath)) {
      contents.send('brclio:converter:event', event);
    }
  },
};

function converterRequest(action, input) {
  if (xhsClosing) throw new Error('客户端正在退出。');
  // A native picker can still be open before the service has an active job.
  // Guard both directions, while allowing cancellation and final writes.
  const selecting = ['import', 'recordImport', 'recordPrepare', 'recordSources', 'subtitle', 'directory', 'confirmTrash',
    'openFiles', 'raw', 'addFolder'].includes(action);
  if (selecting || ['start', 'preview', 'recordArm'].includes(action)) {
    if (preparingQuit) throw new Error('客户端正在退出。');
    if (['preparing', 'restarting'].includes(updater.state().status)) {
      throw new Error('正在安装更新，请等待客户端重新启动后再处理音视频。');
    }
  }
  const result = dispatchConverter(action, input);
  if (!selecting) return result;
  const pending = Promise.resolve(result);
  pendingMediaRequests.add(pending);
  return pending.finally(() => pendingMediaRequests.delete(pending));
}

function dispatchConverter(action, input) {
  if (action === 'tools' || action === 'openTool' || action === 'notify') {
    return require('./converter/integration.cjs').request(action, input, { shell, createWindow });
  }
  if (action === 'recordImport') {
    const file = recorder?.lastFile();
    if (!file) throw new Error('请先完成录屏。');
    action = 'import';
    input = { kind: 'drop', paths: [file], mode: 'video' };
  } else if (typeof action === 'string' && action.startsWith('record')) {
    recorder ??= require('./converter/recorder.cjs').createRecorder({
      ...converterOptions, indexURL, desktopCapturer: require('electron').desktopCapturer,
    });
    return recorder.request(action, input);
  }
  return conversionService().request(action, input);
}

function conversionService() {
  return converter ??= require('./converter/service.cjs').createConverterService(converterOptions);
}

// Finder sends one event per file, including before the first renderer exists.
// Keep absolute paths in the main process. The page can redeem only this batch.
const finderMedia = new Set();
let finderTimer;
function deliverFinderMedia() {
  if (!rendererReady || !finderMedia.size || !mainWindow || mainWindow.isDestroyed()) return;
  const batch = [...finderMedia];
  finderMedia.clear();
  for (let i = 0; i < batch.length; i += 1000) {
    const token = conversionService().offerOpenFiles(batch.slice(i, i + 1000));
    converterOptions.emit({ status: 'openFiles', token });
  }
}

function canCloseConverter() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isCrashed()) return true;
  if (recorder?.hasActive()) {
    dialog.showMessageBoxSync(mainWindow, { type: 'info', message: '请先结束录制并保存，再关闭窗口。',
      buttons: ['返回录制'] });
    mainWindow.webContents.send('brclio:converter:event', { status: 'showRecording' });
    return false;
  }
  return (!pendingMediaRequests.size && !converter?.hasActive()) || dialog.showMessageBoxSync(mainWindow, {
    type: 'warning', message: '还有音视频任务未完成，确定停止并关闭？',
    detail: '未完成的任务会被取消，已导出的文件会保留。', buttons: ['继续处理', '停止并关闭'],
    defaultId: 0, cancelId: 0, noLink: true,
  }) === 1;
}

let converterClosing = Promise.resolve();
function disposeConverter() {
  pendingMediaRequests.clear();
  if (converter || recorder) {
    converterClosing = Promise.allSettled([converterClosing, converter?.dispose(), recorder?.dispose()]);
    converter = recorder = undefined;
  }
  return converterClosing;
}

let xhsServicePromise;
let xhsClosing = false;
function getXhsService() {
  if (xhsClosing) return Promise.reject(new Error('小红书工具正在关闭。'));
  if (!xhsServicePromise) {
    xhsServicePromise = import('./xhs/index.mjs').then(({ createXhsService }) => createXhsService({
      app, BrowserWindow, session, dialog, clipboard, net, shell,
      getWindow: () => mainWindow,
      readMembership: account.readMembership,
      onDiagnostic: softwareLogs.recordDiagnostic,
      onEvent: event => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('brclio:xhs:event', event);
      },
    })).catch(error => { xhsServicePromise = undefined; throw error; });
  }
  return xhsServicePromise;
}
const settings = createSettingsStore(app.getPath('userData'));
const accountStorage = { directory: app.getPath('userData'), safeStorage: require('electron').safeStorage };
const account = createAccountClient({ directory: accountStorage.directory,
  membershipCache: require('./membership-cache.cjs').createMembershipCache(accountStorage),
  pendingLogout: require('./pending-logout.cjs').createPendingLogout(accountStorage),
  onSessionChange: () => {
    void youtube.cancel();
    chatService?.cancel();
    terminalHost?.accountChanged();
    void xhsServicePromise?.then(service => service.accountChanged()).catch(() => {});
  },
  fetch: (url, options) => net.fetch(url, options), openExternal: url => shell.openExternal(url) });
const copySelection = createSelectionCopier({
  copyPaths: paths => copyFromMenu(paths, { exitWhenIdle: false }),
  onError: async error => {
    softwareLogs.record('paths.shortcut', 'ERROR', errorFields(error));
    createWindow();
    await dialog.showMessageBox(mainWindow, { type: 'warning', title: '无法复制所选路径',
      message: error.message, detail: '原剪贴板内容已保留。选中文件或文件夹后，请返回 Finder 或资源管理器再按快捷键。' });
  },
});
const shortcuts = createShortcutManager({ globalShortcut, onActivate: () => {
  keepRunning = true;
  clearTimeout(idleExit);
  void copySelection().catch(error => console.error('Shortcut copy failed:', error.message));
} });
let preferencesQueue = Promise.resolve();
function withPreferences(operation) {
  const result = preferencesQueue.then(operation);
  preferencesQueue = result.catch(() => {});
  return result;
}
function resumeRecordingShortcut() {
  // Check inside the queue: a pending suspend may belong to a renderer that
  // has already reloaded or exited by the time its IPC operation runs.
  void withPreferences(() => { if (shortcuts.isSuspended()) shortcuts.resume(); });
}
const integration = createIntegration({ launch: {
  executable: process.execPath, appPath: app.getAppPath(), packaged: app.isPackaged,
} });
const installerOptions = { executable: process.execPath, userData: app.getPath('userData'), parentPid: process.pid };
const installer = process.platform === 'darwin' ? createMacInstaller(installerOptions)
  : process.platform === 'win32' ? createWindowsInstaller(installerOptions) : null;
const updateProxy = createUpdateProxy({ whenReady: () => app.whenReady(),
  isOnline: () => net.isOnline(),
  fromPartition: (name, options) => session.fromPartition(name, options), defaultSession: () => session.defaultSession,
  fetchSession: (value, url, options) => electronUpdateFetch(options => net.request(options), value, url, options),
  netFetch: (url, options) => electronUpdateFetch(options => net.request(options), session.defaultSession, url, options),
});
let lastUpdateState;
const updater = createUpdater({ currentVersion: app.getVersion(), directory: path.join(app.getPath('userData'), 'updates'),
  fetch: (url, options, context) => updateProxy.fetch(url, options, context),
  onOperation: (_kind, active, targets, startup) => updateProxy.setBusy(active, targets, startup),
  installPackage: descriptor => {
    if (!app.isPackaged || !installer) throw new Error('请使用安装版 Brclio 方寸进行在线更新。');
    return installer.start(descriptor);
  },
  onState: state => {
    if (state.status !== lastUpdateState) {
      lastUpdateState = state.status;
      softwareLogs.record('update.state', state.status === 'error' ? 'ERROR' : 'INFO', { state: state.status,
        ...(state.status === 'error' ? errorFields({ message: state.error }) : {}) });
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('brclio:update', state);
  },
  afterStart: () => setTimeout(() => app.quit(), 500),
});

async function acknowledgeUpdate() {
  if (!rendererReady || !installer || !pendingUpdateLaunchArgs.length) return;
  const argv = pendingUpdateLaunchArgs;
  pendingUpdateLaunchArgs = [];
  try {
    await installer.acknowledgeLaunch(argv, app.getVersion());
    // The helper records success after it sees our ACK. Never claim success
    // solely because the renderer loaded or because a process was spawned.
    for (let attempt = 0; attempt < 600; attempt++) {
      const result = await installer.readResult({ consume: true });
      if (result) {
        if (result.status === 'installed' && result.launchAcknowledged === true && process.platform === 'win32' && app.isPackaged) {
          // Older installed clients allow only 90 seconds for the launch ACK.
          // Wait for their committed success before any optional UAC prompt,
          // then refresh integration before publishing the installed UI event.
          await integration.repairWindows().catch(error => console.warn('Windows 右键菜单修复未完成：', error.message));
        }
        updater.restoreResult(result);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  } catch (error) { console.error('Update launch acknowledgement failed:', error.message); }
}

async function describePaths(paths) {
  return Promise.all(paths.map(async filePath => {
    const absolute = path.resolve(filePath);
    const stats = await fs.stat(absolute).catch(() => null);
    return { path: absolute, name: path.basename(absolute) || absolute, kind: stats?.isDirectory() ? 'directory' : 'file' };
  }));
}

async function deliverPaths(paths) {
  const items = await describePaths(paths);
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('brclio:paths', items);
  } else pendingPaths.push(...items);
}

function createWindow() {
  keepRunning = true;
  clearTimeout(idleExit);
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show(); mainWindow.focus();
    return mainWindow;
  }
  if (process.platform === 'darwin') app.dock?.show();
  rendererReady = false;
  mainWindow = new BrowserWindow({
    width: 1220, height: 850, minWidth: 780, minHeight: 620,
    title: productName, backgroundColor: '#f7f4ee', show: false,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', titleBarOverlay: true } : {}),
    icon: path.join(__dirname, '../web/assets/icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
  });
  mainWindow.on('close', event => { if (!canCloseConverter()) event.preventDefault(); });
  prepareChatDraftQuit = guardChatDrafts(mainWindow);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('did-start-navigation', navigation => {
    if (navigation.isMainFrame && !navigation.isSameDocument) {
      mainDocumentGeneration++;
      void disposeConverter();
      void youtube.cancel();
      desktopLyrics.reset();
    }
  });
  mainWindow.webContents.on('will-navigate', (event, url) => { if (url !== indexURL) event.preventDefault(); });
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingPaths.length) { mainWindow.webContents.send('brclio:paths', pendingPaths); pendingPaths = []; }
  });
  const hideInlineTerminal = () => terminalHost?.setViewport(null);
  mainWindow.webContents.on('did-start-loading', hideInlineTerminal);
  mainWindow.webContents.on('render-process-gone', hideInlineTerminal);
  mainWindow.once('closed', hideInlineTerminal);
  mainWindow.on('blur', resumeRecordingShortcut);
  mainWindow.webContents.on('did-start-loading', resumeRecordingShortcut);
  mainWindow.webContents.on('render-process-gone', () => {
    void disposeConverter();
    void youtube.cancel();
    desktopLyrics.reset();
    parentingVideoCache?.releaseCurrent();
    softwareLogs.record('app.renderer', 'ERROR');
    resumeRecordingShortcut();
  });
  mainWindow.on('closed', () => {
    void disposeConverter();
    void youtube.cancel();
    desktopLyrics.reset();
    parentingVideoCache?.releaseCurrent();
    prepareChatDraftQuit = undefined;
    account.cancelOAuth(); mainWindow = null; rendererReady = false; resumeRecordingShortcut();
  });
  mainWindow.loadFile(indexPath);
  return mainWindow;
}

// Electron cancels a window close or reload when the composer still has a local write.
// Resume the requested action after IndexedDB commits, including when macOS keeps the app alive.
function guardChatDrafts(win) {
  let closing = false, flushing = false, discardOnce = false;
  const contents = win.webContents;
  async function flush(forQuit) {
    try {
      return await contents.executeJavaScript(forQuit
        ? 'window.BrclioChatDrafts?.flush().then(() => true) ?? true'
        : 'window.BrclioChatDrafts?.flushOnUnload() ?? false');
    } catch {
      if (win.isDestroyed()) return true;
      const {response} = await dialog.showMessageBox(win, {
        type: 'warning', message: '聊天草稿未能保存到本机',
        detail: '可以返回聊天室继续编辑并重试。继续关闭可能丢失最近输入的文字或图片。',
        buttons: ['返回编辑', '放弃未保存的更改'], defaultId: 0, cancelId: 0,
      });
      discardOnce = response === 1;
      return discardOnce;
    }
  }
  win.on('close', event => { closing = !event.defaultPrevented; });
  contents.on('will-prevent-unload', async event => {
    if (discardOnce) { discardOnce = false; event.preventDefault(); return; }
    if (flushing || !isLocalDocument(contents.getURL(), indexPath)) return;
    flushing = true;
    try {
      if (!await flush(false)) { closing = false; return; }
      if (win.isDestroyed()) return;
      if (xhsClosing) app.quit();
      else if (closing) win.close();
      else contents.reload();
    } finally { flushing = false; }
  });
  return () => !chatService || !rendererReady || win.isDestroyed() || contents.isCrashed() ||
    !isLocalDocument(contents.getURL(), indexPath) || flush(true);
}

function trusted(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame || !isLocalDocument(event.senderFrame.url, indexPath)) {
    throw new Error('此操作只能由 Brclio 方寸本地窗口发起。');
  }
}

function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    trusted(event);
    return softwareLogs.observeIPC(channel, args, () => callback(...args));
  });
}

function getTerminalHost() {
  terminalHost ??= require('./terminal/host.cjs').createTerminalHost({
    app, BrowserWindow, WebContentsView, ipcMain, dialog, clipboard, alerts: terminalAlerts, accountRequest: input => account.requestTerminal(input),
    getMainWindow: () => mainWindow, showMainWindow: createWindow,
    onPresentation: mode => {
      const contents = mainWindow?.webContents;
      if (contents && !contents.isDestroyed() && isLocalDocument(contents.getURL(), indexPath)) {
        contents.send('brclio:terminal:presentation-changed', mode);
      }
    },
  });
  return terminalHost;
}

async function initializeTerminalAlerts() {
  if (!['darwin', 'win32'].includes(process.platform)) return;
  const { createTerminalAlerts, preferenceFile } = require('./terminal/alerts.cjs');
  terminalAlerts = createTerminalAlerts({
    storage: preferenceFile(app.getPath('userData')), globalShortcut, serialize: withPreferences,
    copyShortcut: () => shortcuts.status().accelerator,
    onHotkey: key => {
      keepRunning = true;
      clearTimeout(idleExit);
      return getTerminalHost().toggleHotkey(key);
    },
    notify() {
      if (!Notification.isSupported()) return false;
      const notice = new Notification({ title: 'Brclio 终端', body: '终端会话已响铃。' });
      notice.once('click', () => { if (terminalHost) void terminalHost.open('window').catch(() => {}); });
      notice.show();
      return true;
    },
  });
  await terminalAlerts.initialize();
}

function registerIPC() {
  desktopLyrics.registerIPC(handle);
  if (['darwin', 'win32'].includes(process.platform)) {
    handle('brclio:converter:request', converterRequest);
    handle('brclio:youtube:parse', value => youtube.parse(value));
    handle('brclio:youtube:download', value => youtube.download(value));
    handle('brclio:youtube:cancel', () => youtube.cancel());
    handle('brclio:terminal:open', mode => getTerminalHost().open(mode));
    handle('brclio:terminal:viewport', rect => (rect === null ? terminalHost : getTerminalHost())?.setViewport(rect));
    handle('brclio:terminal:presentation', () => terminalHost?.getPresentation() || 'closed');
  }
  handle('brclio:logs:get', () => softwareLogs.read());
  handle('brclio:parenting:release', id => parentingVideoCache?.release(id));
  handle('brclio:logs:event', (action, outcome) => softwareLogs.recordUI(action, outcome));
  handle('brclio:xhs:request', async (action, input) => (await getXhsService()).request(action, input));
  handle('brclio:chat:request', (action, input) => {
    chatService ??= require('./chat.cjs').createChatService({
      directory: app.getPath('userData'), getSession: account.chatSession, fetch: (url, options) => net.fetch(url, options),
    });
    return chatService.request(action, input);
  });
  handle('brclio:suggestions:cached-owner', () => account.suggestionOwner());
  handle('brclio:account:request', input => account.request(input));
  handle('brclio:membership:checkout', async value => {
    const url = require('../web/membership-contract.js').checkout(value);
    try { await shell.openExternal(url); } catch { throw new Error('系统浏览器未能打开收银台。'); }
  });
  handle('brclio:account:oauth', (provider, inviteCode) => account.oauth(provider, inviteCode));
  handle('brclio:account:oauth:link', (provider, expectedUserId) => account.linkOAuth(provider, expectedUserId));
  handle('brclio:account:oauth:link:confirm', (provider, expectedUserId) => account.confirmLinkOAuth(provider, expectedUserId));
  handle('brclio:account:oauth:cancel', () => account.cancelOAuth());
  handle('brclio:account:google', () => account.google());
  handle('brclio:account:google:cancel', () => account.cancelGoogle());
  handle('brclio:ready', () => { rendererReady = true; deliverFinderMedia(); void acknowledgeUpdate(); return { ready: true }; });
  handle('brclio:platform', () => ({ platform: process.platform, version: app.getVersion(),
    capabilities: { filePicker: true, folderPicker: true, systemIntegration: ['darwin', 'win32'].includes(process.platform), globalShortcut: shortcuts.status().supported },
    homePath: app.getPath('home'), packaged: app.isPackaged,
  }));
  handle('brclio:settings:get', () => settings.read());
  handle('brclio:shortcut:status', () => withPreferences(() => shortcuts.status()));
  handle('brclio:shortcut:suspend', () => withPreferences(() => {
    if (!mainWindow?.isFocused()) throw new Error('请先返回 Brclio 方寸窗口再录入快捷键。');
    return shortcuts.suspend();
  }));
  handle('brclio:shortcut:resume', () => withPreferences(() => shortcuts.resume()));
  handle('brclio:settings:save', input => withPreferences(async () => {
    const next = normalizeSettings(input);
    next.copyShortcut = normalizeShortcut(next.copyShortcut);
    const previous = await settings.read();
    return shortcuts.save(next.copyShortcut, async () => {
      if (next.launchAtLogin !== previous.launchAtLogin) {
        if (!app.isPackaged) throw new Error('请在安装版中设置开机启动。');
        app.setLoginItemSettings({ openAtLogin: next.launchAtLogin });
      }
      try { return await settings.write(next); }
      catch (error) {
        if (next.launchAtLogin !== previous.launchAtLogin) app.setLoginItemSettings({ openAtLogin: previous.launchAtLogin });
        throw error;
      }
    });
  }));
  handle('brclio:paths:pick', async options => {
    const kind = options?.kind;
    if (!['file', 'directory', 'base'].includes(kind)) throw new Error('请选择文件或文件夹。');
    const result = await dialog.showOpenDialog(mainWindow, {
      title: kind === 'base' ? '选择相对路径基准文件夹' : kind === 'file' ? '选择文件' : '选择文件夹',
      properties: [kind === 'file' ? 'openFile' : 'openDirectory', ...(kind === 'base' ? [] : ['multiSelections'])],
    });
    return result.canceled ? [] : describePaths(result.filePaths);
  });
  handle('brclio:paths:describe', paths => {
    if (!Array.isArray(paths) || paths.length > 1000 || paths.some(item => typeof item !== 'string' || !path.isAbsolute(item) || item.includes('\0'))) {
      throw new Error('请选择有效的本地文件或文件夹。');
    }
    return describePaths(paths);
  });
  handle('brclio:clipboard:write', async text => {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 16 * 1024 * 1024) throw new Error('复制内容过长或格式无效。');
    await clipboard.writeText(text);
    return { copied: true };
  });
  handle('brclio:integration:get', () => integration.status());
  handle('brclio:integration:set', enabled => integration.set(enabled));
  handle('brclio:update:state', () => updater.state());
  handle('brclio:update-proxy:state', () => updateProxy.state());
  handle('brclio:update-proxy:set', enabled => updateProxy.setEnabled(enabled));
  handle('brclio:update:startup-check', () => {
    if (!app.isPackaged || !installer || openedByInstaller) return null;
    const page = mainDocumentGeneration;
    return updater.checkOnStartup(() => page === mainDocumentGeneration && !openedByInstaller &&
      mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed());
  });
  handle('brclio:update:check', () => updater.check());
  handle('brclio:update:download', () => updater.download());
  handle('brclio:update:install', async () => {
    const xhs = xhsServicePromise ? await xhsServicePromise.catch(() => null) : null;
    await converterClosing;
    if (preparingQuit || xhsClosing) throw new Error('客户端正在退出。');
    if (xhs?.isBusy()) throw new Error('小红书素材正在保存或复制，请先完成、暂停或取消当前任务，再安装更新。');
    if (pendingMediaRequests.size || converter?.hasActive() || recorder?.hasActive()) throw new Error('请先完成或取消音视频任务，再安装更新。');
    return updater.install();
  });
}

function copyFromMenu(paths, { exitWhenIdle = true } = {}) {
  clearTimeout(idleExit);
  copyQueue = copyQueue.then(async () => {
    try {
      const current = await settings.read();
      // Resolve the native shell's directory \\. suffix before formatting.
      const text = formatPaths(await describePaths(paths), current);
      await clipboard.writeText(text);
      softwareLogs.record('paths.contextMenu', 'INFO', { count: paths.length });
      if (mainWindow) await deliverPaths(paths);
    } catch (error) {
      softwareLogs.record('paths.contextMenu', 'ERROR', errorFields(error));
      createWindow();
      await deliverPaths(paths);
      await dialog.showMessageBox(mainWindow, { type: 'error', title: '暂时无法复制路径',
        message: error.message || '请检查路径格式设置。', detail: '原剪贴板内容已保留，可在工具箱中调整设置后重试。' });
    }
  }).catch(error => console.error('Context-menu copy failed:', error.message));
  const operation = copyQueue;
  operation.then(() => {
    if (exitWhenIdle && !keepRunning && copyQueue === operation && !mainWindow) {
      idleExit = setTimeout(() => { if (!keepRunning && !mainWindow && copyQueue === operation) app.quit(); }, 250);
    }
  });
  return copyQueue;
}

function dispatchLaunch(request) {
  // Finder can deliver open-url before ready. Wait for IPC and terminal services
  // to be registered even if Electron itself has already become ready.
  if (pendingLaunches) { pendingLaunches.push(request); return; }
  if (process.platform === 'darwin' && request?.finderMedia && finderMedia.size) {
    createWindow();
    clearTimeout(finderTimer);
    finderTimer = setTimeout(deliverFinderMedia, 150);
    return;
  }
  const selected = request?.copyPaths;
  if (Array.isArray(selected) && selected.length && selected.every(item => typeof item === 'string' && !item.includes('\0'))) {
    if (process.platform === 'darwin' && !mainWindow && !terminalHost?.hasWindow()) app.dock?.hide();
    copyFromMenu(selected);
    return;
  }
  if (!['darwin', 'win32'].includes(process.platform) || !(request?.openTerminal || request?.terminalPath != null)) {
    createWindow();
    return;
  }
  keepRunning = true;
  clearTimeout(idleExit);
  terminalQueue = terminalQueue.then(async () => {
    if (request.terminalPath != null) {
      const cwd = await launchDirectory(request.terminalPath);
      const host = getTerminalHost();
      host.queueDirectory(cwd);
      if (host.hasWindow()) return host.open('window');
    }
    const contents = createWindow().webContents;
    const showTerminal = () => contents.send('brclio:terminal:requested');
    if (!contents.getURL() || contents.isLoadingMainFrame()) contents.once('did-finish-load', showTerminal);
    else showTerminal();
  }).catch(error => {
    createWindow();
    dialog.showErrorBox('无法启动终端', error.message);
  });
}

if (!gotLock) {
  app.quit();
} else {
  if (process.platform === 'darwin') app.on('open-file', (event, name) => {
    if (typeof name !== 'string' || !path.isAbsolute(name) || name.includes('\0') ||
        !require('./converter/service.cjs').MEDIA.includes(path.extname(name).slice(1).toLowerCase())) return;
    event.preventDefault();
    finderMedia.add(name);
    dispatchLaunch({ finderMedia: true });
  });
  app.on('open-url', (event, value) => {
    event.preventDefault();
    try {
      const request = getFinderRequest(value);
      if (request) dispatchLaunch(request);
    } catch (error) {
      if (pendingLaunches) startupError = error;
      else { createWindow(); dialog.showErrorBox('无法处理 Finder 请求', error.message); }
    }
  });
  app.on('second-instance', (_event, _argv, _workingDirectory, additionalData) => {
    if (Array.isArray(additionalData?.updateLaunchArgs) && additionalData.updateLaunchArgs.length === 4
        && additionalData.updateLaunchArgs.filter(value => value === '--brclio-update-job').length === 1
        && additionalData.updateLaunchArgs.filter(value => value === '--brclio-update-token').length === 1
        && additionalData.updateLaunchArgs.every(value => typeof value === 'string')) {
      openedByInstaller = true;
      pendingUpdateLaunchArgs = additionalData.updateLaunchArgs;
      if (rendererReady) void acknowledgeUpdate();
    }
    dispatchLaunch(additionalData);
  });
  app.whenReady().then(async () => {
    softwareLogs.record('app.start');
    account.retryLogouts();
    void account.readMembership().catch(() => {});
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['brclio-parenting://video/*', 'brclio-parenting://audio/*'] }, (details, reply) => {
      const frame = details.frame;
      const allowed = mainWindow && !mainWindow.isDestroyed() && details.webContentsId === mainWindow.webContents.id &&
        frame && !frame.isDestroyed() && !frame.detached && frame.parent === mainWindow.webContents.mainFrame &&
        isLocalDocument(frame.url.replace(/\?host=desktop$/, ''), parentingPath);
      reply({ cancel: !allowed });
    });
    protocol.handle('brclio-parenting', request => {
      if (new URL(request.url).host === 'audio') {
        parentingAudioCache ??= require('./parenting-audio.cjs').createParentingAudioCache({
          directory: path.join(app.getPath('userData'), 'parenting-audio-cache'),
          catalog: require('../web/parenting-catalog.js'),
          fetch: (url, options) => electronAudioFetch(config => net.request(config), session.defaultSession, url, options),
        });
        return parentingAudioCache.handle(request);
      }
      parentingVideoCache ??= require('./parenting-video.cjs').createParentingVideoCache({
        directory: path.join(app.getPath('userData'), 'parenting-video-cache'),
        catalog: require('../core/parenting-videos.json'),
        fetch: (url, options) => electronUpdateFetch(config => net.request(config), session.defaultSession, url, options),
      });
      return parentingVideoCache.handle(request);
    });
    protocol.handle('brclio-xhs', async request => {
      try { return await (await getXhsService()).handleProtocol(request); }
      catch (error) {
        softwareLogs.record('xhs.protocol', 'ERROR', errorFields(error));
        return Response.json({ success: false, message: '小红书本地媒体服务暂不可用，请重试。' }, {
          status: 503, headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
        });
      }
    });
    shortcuts.initialize((await settings.read()).copyShortcut);
    void initializeTerminalAlerts().catch(error => console.warn('终端快捷键恢复失败：', error.message));
    if (process.platform === 'darwin' && !app.isPackaged) {
      app.dock?.setIcon(path.join(__dirname, '../resources/icon.png'));
    }
    registerIPC();
    if (process.platform === 'win32' && app.isPackaged && !initialRequest?.copyPaths && !initialRequest?.terminalPath && !pendingUpdateLaunchArgs.length) {
      // Migrate an already enabled classic entry and repair package versions
      // on normal launches. Update launches repair after the helper's ACK so
      // administrator consent cannot consume an older client's launch timeout.
      await integration.repairWindows().catch(error => console.warn('Windows 右键菜单修复未完成：', error.message));
    }
    if (installer && !pendingUpdateLaunchArgs.length) updater.restoreResult(await installer.readResult({ consume: true }).catch(() => null));
    if (process.platform === 'darwin') app.setAboutPanelOptions({ applicationName: productName });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ label: productName, submenu: [
        { role: 'about', label: `关于 ${productName}` }, { type: 'separator' },
        { role: 'hide', label: `隐藏 ${productName}` }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' }, { role: 'quit', label: `退出 ${productName}` },
      ] }] : []),
      { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
      { label: '窗口', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }] },
    ]));
    const launches = pendingLaunches;
    pendingLaunches = null;
    if (startupError) {
      softwareLogs.record('app.startup', 'ERROR', errorFields(startupError));
      createWindow();
      dialog.showErrorBox('无法处理启动请求', startupError.message);
    } else if (!launches.length) createWindow();
    for (const request of launches) dispatchLaunch(request);
  }).catch(error => { console.error(error); app.quit(); });
  app.on('activate', () => createWindow());
  let xhsQuitReady = false;
  app.on('before-quit', event => {
    if (xhsQuitReady) return;
    event.preventDefault();
    if (preparingQuit || !canCloseConverter()) return;
    preparingQuit = true;
    void (async () => {
      if (prepareChatDraftQuit && !await prepareChatDraftQuit()) { preparingQuit = false; return; }
      xhsClosing = true;
      const closingMedia = disposeConverter();
      await Promise.resolve(xhsServicePromise).then(service => service?.close()).catch(error => {
        console.warn('小红书任务关闭失败：', error.message);
      });
      await Promise.allSettled([closingMedia, youtube.cancel(), account.close(), parentingVideoCache?.close(), parentingAudioCache?.close()]);
      await softwareLogs.settle().finally(() => { xhsQuitReady = true; app.quit(); });
    })();
  });
  app.on('will-quit', () => terminalAlerts?.dispose());
  app.on('will-quit', () => { chatService?.cancel(); shortcuts.dispose(); void updateProxy.close(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
