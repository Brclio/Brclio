'use strict';

const path = require('node:path');
const { BrowserWindow, ipcMain, screen } = require('electron');
const { isLocalDocument } = require('./trusted-url.cjs');

const documentPath = path.join(__dirname, 'parenting-desktop-lyrics', 'index.html');
const empty = { title: '', artist: '', playing: false, lines: [], canSkip: false, status: '' };
const text = value => typeof value === 'string' ? value.trim().slice(0, 512) : '';

function createDesktopLyrics({ getMainWindow, indexPath }) {
  let overlay = null;
  let opening = null;
  let lastBounds = null;
  let state = empty;

  function mainContents() {
    const win = getMainWindow();
    if (win && !win.isDestroyed() && !win.webContents.isCrashed()) return win.webContents;
  }

  function sendToMain(channel, value) {
    const contents = mainContents();
    if (contents && isLocalDocument(contents.getURL(), indexPath)) contents.send(channel, value);
  }

  function update(input) {
    const next = input ? {
      title: text(input.title), artist: text(input.artist), playing: input.playing === true,
      lines: Array.isArray(input.lines) ? input.lines.slice(0, 2).map(text).filter(Boolean) : [],
      canSkip: input.canSkip !== false, status: text(input.status),
    } : empty;
    if (next.playing !== state.playing) mainContents()?.setBackgroundThrottling(!next.playing);
    state = next;
    if (overlay && isLocalDocument(overlay.webContents.getURL(), documentPath)) {
      overlay.webContents.send('brclio:lyrics:state', state);
    }
  }

  function initialBounds() {
    const area = screen.getDisplayMatching(lastBounds || getMainWindow().getBounds()).workArea;
    const width = Math.min(800, area.width);
    const height = Math.min(148, area.height);
    const x = lastBounds?.x ?? area.x + Math.round((area.width - width) / 2);
    const y = lastBounds?.y ?? area.y + area.height - height - 28;
    return { width, height,
      x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(y, area.y + area.height - height)) };
  }

  function forget(win) {
    if (overlay !== win) return;
    overlay = null;
    opening = null;
    sendToMain('brclio:lyrics:visible-changed', false);
  }

  function close() {
    if (!overlay) return;
    const win = overlay;
    forget(win);
    win.destroy();
  }

  async function setVisible(visible) {
    if (visible !== true) { close(); return false; }
    if (overlay) return opening || overlay.isVisible();
    // An independent window can stay above other apps while the main window is minimized.
    const win = new BrowserWindow({
      ...initialBounds(), title: '桌面歌词 · Brclio 方寸', show: false, frame: false, transparent: true,
      alwaysOnTop: true, skipTaskbar: true, resizable: false, minimizable: false, maximizable: false,
      fullscreenable: false, hasShadow: false,
      webPreferences: { preload: path.join(__dirname, 'parenting-desktop-lyrics', 'preload.cjs'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
    });
    overlay = win;
    win.setMenu(null);
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.on('render-process-gone', () => win.destroy());
    win.webContents.on('did-finish-load', () => win.webContents.send('brclio:lyrics:state', state));
    win.on('move', () => { lastBounds = win.getBounds(); });
    win.once('closed', () => forget(win));
    opening = win.loadFile(documentPath).then(() => {
      if (overlay !== win || win.isDestroyed()) return false;
      opening = null;
      win.showInactive();
      sendToMain('brclio:lyrics:visible-changed', true);
      return true;
    }, error => {
      if (overlay !== win || win.isDestroyed()) return false;
      close();
      throw error;
    });
    return opening;
  }

  function registerIPC(handle) {
    handle('brclio:lyrics:show', setVisible);
    handle('brclio:lyrics:visible', () => Boolean(overlay?.isVisible()));
    handle('brclio:lyrics:update', update);
    ipcMain.on('brclio:lyrics:control', (event, command) => {
      if (!overlay || event.sender !== overlay.webContents || event.senderFrame !== overlay.webContents.mainFrame ||
        !isLocalDocument(event.senderFrame.url, documentPath)) return;
      if (command === 'close') close();
      else if (state.title && (command === 'toggle' || (state.canSkip && ['previous', 'next'].includes(command)))) {
        sendToMain('brclio:lyrics:command', command);
      }
    });
  }

  return { registerIPC, reset() { close(); update(null); } };
}

module.exports = { createDesktopLyrics };
