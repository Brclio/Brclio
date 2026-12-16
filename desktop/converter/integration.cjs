'use strict';

const { promisify } = require('node:util');
const execute = promisify(require('node:child_process').execFile);

// Never accept a URL, application path or bundle identifier from the renderer.
const tools = [
  ['player', 'OmniPlayer 全能播放器', 'com.mac.utility.media.player', 1470926410],
  ['hub', 'VidHub', 'com.mac.utility.media.hub', 1659622164],
  ['zip', 'Oka 解压专家', 'com.chenhaowu.mac.utility.zip', 1441507725],
  ['mirror', 'Oka 投屏专家', 'com.mac.utility.mirror.samsung', 1499584783],
  ['paste', 'Oka 桌面剪贴板', 'com.mac.utility.clipboard.paste', 1503649026],
  ['todo', 'Oka 任务助手', 'com.mac.utility.todo', 1521634562],
  ['speed', 'Oka 测速大师', 'com.internet.wifispeed.speedtest', 1455463454],
  ['vault', 'F-Vault 文件保险箱', 'com.mac.utility.photo.vault', 1420002626],
  ['folder', '文件夹改色助手', 'com.mac.utility.folder.color', 1450345160],
  ['recorder', 'Omi 录屏专家', 'com.mac.utility.screen.recorder', 1592987853],
];

let notices = { completed: 0, failed: 0 };
let timer;
function notify(status, createWindow) {
  if (!Object.hasOwn(notices, status)) return;
  notices[status]++;
  clearTimeout(timer);
  timer = setTimeout(() => {
    const { Notification } = require('electron');
    const { completed, failed } = notices;
    notices = { completed: 0, failed: 0 };
    if (!Notification.isSupported()) return;
    const note = new Notification({ title: '方寸 · 音视频转换', silent: true,
      body: [completed && completed + ' 项已完成', failed && failed + ' 项失败'].filter(Boolean).join('，') });
    note.on('click', () => createWindow().webContents.send('brclio:converter:event', { status: 'showQueue' }));
    note.show();
  }, 1000);
  timer.unref();
}

async function request(action, input, { shell, createWindow, platform = process.platform, run = execute }) {
  if (action === 'notify') return notify(input?.status, createWindow);
  if (action === 'tools') return tools.map(([id, name]) => ({ id, name }));
  const entry = tools.find(([id]) => id === input?.id);
  if (action !== 'openTool' || !entry) throw new Error('未知工具。');
  if (platform === 'darwin') {
    try {
      await run('/usr/bin/open', ['-b', entry[2]], { timeout: 10000 });
      return 'opened';
    } catch (error) {
      if (error.killed) throw new Error('打开超时，请稍后再试。');
    }
  }
  await shell.openExternal('https://apps.apple.com/app/id' + entry[3]);
  return 'store';
}
module.exports = { request };
