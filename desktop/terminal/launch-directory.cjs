'use strict';

const path = require('node:path');
// A selected .asar is a file, even though Electron's patched fs exposes its contents.
const fs = (process.versions.electron ? require('original-fs') : require('node:fs')).promises;

async function launchDirectory(target, platform = process.platform, stat = fs.stat) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (typeof target !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(target) || !paths.isAbsolute(target) ||
      (platform === 'win32' && paths.parse(target).root.length === 1)) {
    throw new Error('终端需要有效的绝对路径，请重新选择文件或文件夹。');
  }
  // Normalize Explorer's trailing \. without resolving symlinks to a different parent.
  const absolute = paths.resolve(target);
  const info = await stat(absolute).catch(() => null);
  if (!info) throw new Error('无法访问所选位置，请确认文件或文件夹仍然存在且有访问权限。');
  return info.isDirectory() ? absolute : paths.dirname(absolute);
}

module.exports = { launchDirectory };
