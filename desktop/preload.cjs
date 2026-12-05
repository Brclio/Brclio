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

contextBridge.exposeInMainWorld('brclio', Object.freeze({
  ...(['darwin', 'win32'].includes(process.platform)
    ? {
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
  cachedSuggestionOwner: () => ipcRenderer.invoke('brclio:suggestions:cached-owner'),
  accountRequest: input => ipcRenderer.invoke('brclio:account:request', input),
  openMembershipCheckout: url => ipcRenderer.invoke('brclio:membership:checkout', url),
  accountOAuth: provider => ipcRenderer.invoke('brclio:account:oauth', provider),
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
