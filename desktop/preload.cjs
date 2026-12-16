'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

if (process.platform === 'darwin') {
  window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.classList.add('mac-titlebar');
  }, { once: true });
}

function onTerminalPresentation(callback) {
  if (typeof callback !== 'function') throw new TypeError('需要终端显示模式处理函数。');
  let initial = true;
  const channel = 'brclio:terminal:presentation-changed';
  const listener = (_event, mode) => { initial = false; callback(mode); };
  ipcRenderer.on(channel, listener);
  // A detached terminal can recreate the main window when it is docked.
  // Replay its current state if no newer event reached this subscription.
  ipcRenderer.invoke('brclio:terminal:presentation').then(mode => { if (initial) callback(mode); }).catch(() => {});
  return () => { initial = false; ipcRenderer.removeListener(channel, listener); };
}

function onDesktopLyricsVisible(callback) {
  if (typeof callback !== 'function') throw new TypeError('需要桌面歌词窗口状态处理函数。');
  let replay = true;
  const channel = 'brclio:lyrics:visible-changed';
  const listener = (_event, visible) => { replay = false; callback(visible); };
  ipcRenderer.on(channel, listener);
  ipcRenderer.invoke('brclio:lyrics:visible').then(visible => { if (replay) callback(visible); }).catch(() => {});
  return () => { replay = false; ipcRenderer.removeListener(channel, listener); };
}

contextBridge.exposeInMainWorld('brclio', Object.freeze({
  ...(['darwin', 'win32'].includes(process.platform)
    ? {
      converterRequest(action, input) {
        if (action === 'import' && input?.kind === 'drop') throw new Error('请直接拖入本地文件。');
        return ipcRenderer.invoke('brclio:converter:request', action, input);
      },
      converterDrop(files, mode) {
        const paths = Array.from(files, file => webUtils.getPathForFile(file)).filter(Boolean);
        return ipcRenderer.invoke('brclio:converter:request', 'import', { kind: 'drop', paths, mode });
      },
      onConverterEvent(callback) {
        if (typeof callback !== 'function') throw new TypeError('需要转换进度处理函数。');
        const listener = (_event, state) => callback(state);
        ipcRenderer.on('brclio:converter:event', listener);
        return () => ipcRenderer.removeListener('brclio:converter:event', listener);
      },
      youtubeParse: url => ipcRenderer.invoke('brclio:youtube:parse', url),
      youtubeDownload: url => ipcRenderer.invoke('brclio:youtube:download', url),
      youtubeCancel: () => ipcRenderer.invoke('brclio:youtube:cancel'),
      onYoutubeProgress(callback) {
        if (typeof callback !== 'function') throw new TypeError('需要 YouTube 下载进度处理函数。');
        const listener = (_event, state) => callback(state);
        ipcRenderer.on('brclio:youtube:progress', listener);
        return () => ipcRenderer.removeListener('brclio:youtube:progress', listener);
      },
      openTerminal: (mode = 'inline') => ipcRenderer.invoke('brclio:terminal:open', mode),
      setTerminalViewport: rect => ipcRenderer.invoke('brclio:terminal:viewport', rect),
      onTerminalPresentation,
      onTerminalRequested(callback) {
        const listener = () => callback();
        ipcRenderer.on('brclio:terminal:requested', listener);
        return () => ipcRenderer.removeListener('brclio:terminal:requested', listener);
      },
    } : {}),
  xhsRequest: (action, input) => ipcRenderer.invoke('brclio:xhs:request', action, input),
  onXhsEvent: callback => {
    if (typeof callback !== 'function') throw new TypeError('需要小红书状态处理函数。');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('brclio:xhs:event', listener);
    return () => ipcRenderer.removeListener('brclio:xhs:event', listener);
  },
  chatRequest: (action, input) => ipcRenderer.invoke('brclio:chat:request', action, input),
  releaseParentingVideo: id => ipcRenderer.invoke('brclio:parenting:release', id),
  setDesktopLyricsVisible: visible => ipcRenderer.invoke('brclio:lyrics:show', visible),
  updateDesktopLyrics: state => ipcRenderer.invoke('brclio:lyrics:update', state),
  onDesktopLyricsVisible,
  onDesktopLyricsCommand(callback) {
    if (typeof callback !== 'function') throw new TypeError('需要桌面歌词播放控制处理函数。');
    const listener = (_event, command) => callback(command);
    ipcRenderer.on('brclio:lyrics:command', listener);
    return () => ipcRenderer.removeListener('brclio:lyrics:command', listener);
  },
  cachedSuggestionOwner: () => ipcRenderer.invoke('brclio:suggestions:cached-owner'),
  accountRequest: input => ipcRenderer.invoke('brclio:account:request', input),
  openMembershipCheckout: url => ipcRenderer.invoke('brclio:membership:checkout', url),
  accountOAuth: (provider, inviteCode) => ipcRenderer.invoke('brclio:account:oauth', provider, inviteCode),
  accountLinkOAuth: (provider, expectedUserId) => ipcRenderer.invoke('brclio:account:oauth:link', provider, expectedUserId),
  accountConfirmLinkOAuth: (provider, expectedUserId) => ipcRenderer.invoke('brclio:account:oauth:link:confirm', provider, expectedUserId),
  accountCancelOAuth: () => ipcRenderer.invoke('brclio:account:oauth:cancel'),
  accountGoogle: () => ipcRenderer.invoke('brclio:account:google'),
  accountCancelGoogle: () => ipcRenderer.invoke('brclio:account:google:cancel'),
  getSoftwareLogs: () => ipcRenderer.invoke('brclio:logs:get'),
  recordSoftwareEvent: (action, outcome) => ipcRenderer.invoke('brclio:logs:event', action, outcome),
  reportReady: () => ipcRenderer.invoke('brclio:ready'),
  getPlatform: () => ipcRenderer.invoke('brclio:platform'),
  getSettings: () => ipcRenderer.invoke('brclio:settings:get'),
  saveSettings: settings => ipcRenderer.invoke('brclio:settings:save', settings),
  getShortcutStatus: () => ipcRenderer.invoke('brclio:shortcut:status'),
  suspendShortcut: () => ipcRenderer.invoke('brclio:shortcut:suspend'),
  resumeShortcut: () => ipcRenderer.invoke('brclio:shortcut:resume'),
  pickPaths: options => ipcRenderer.invoke('brclio:paths:pick', options),
  copyText: text => ipcRenderer.invoke('brclio:clipboard:write', text),
  getIntegrationStatus: () => ipcRenderer.invoke('brclio:integration:get'),
  setIntegration: enabled => ipcRenderer.invoke('brclio:integration:set', enabled),
  getUpdateState: () => ipcRenderer.invoke('brclio:update:state'),
  getUpdateProxyState: () => ipcRenderer.invoke('brclio:update-proxy:state'),
  setUpdateProxyEnabled: enabled => ipcRenderer.invoke('brclio:update-proxy:set', enabled),
  checkForUpdates: () => ipcRenderer.invoke('brclio:update:check'),
  checkForStartupUpdate: () => ipcRenderer.invoke('brclio:update:startup-check'),
  downloadUpdate: () => ipcRenderer.invoke('brclio:update:download'),
  installUpdate: () => ipcRenderer.invoke('brclio:update:install'),
  onUpdateState: callback => {
    if (typeof callback !== 'function') throw new TypeError('需要更新状态处理函数。');
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('brclio:update', listener);
    return () => ipcRenderer.removeListener('brclio:update', listener);
  },
  pathsFromFiles: files => ipcRenderer.invoke('brclio:paths:describe', Array.from(files).map(file => webUtils.getPathForFile(file)).filter(Boolean)),
  onPaths: callback => {
    if (typeof callback !== 'function') throw new TypeError('需要路径处理函数。');
    const listener = (_event, paths) => callback(paths);
    ipcRenderer.on('brclio:paths', listener);
    return () => ipcRenderer.removeListener('brclio:paths', listener);
  },
}));
