'use strict';
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function prepareYoutube(platform, arch) {
  const os = { darwin: 'mac', win32: 'win' }[platform];
  if (!os) throw new Error('YouTube 下载工具仅在 macOS 和 Windows 桌面版提供。');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  execFileSync(python, [path.join(__dirname, 'prepare-youtube-runtime.py'), os + '-' + arch], { stdio: 'inherit' });
  if (os === 'mac' && arch === 'arm64') {
    const helper = path.resolve(__dirname, '../runtime/mac-arm64/youtube-tools/ffmpeg-xvid');
    const fs = require('node:fs');
    const script = path.join(__dirname, 'prepare-xvid.sh');
    if (!fs.existsSync(helper) || fs.statSync(script).mtimeMs > fs.statSync(helper).mtimeMs) {
      execFileSync('/bin/bash', [script], { stdio: 'inherit' });
    }
  }
}

module.exports = async function beforePack(context) {
  await require('./check-xhs-runtime.cjs')(context);
  if (!['win32', 'darwin'].includes(context.electronPlatformName)) return;
  const arch = typeof context.arch === 'string' ? context.arch : { 1: 'x64', 3: 'arm64' }[context.arch];
  prepareYoutube(context.electronPlatformName, arch);
};

if (require.main === module) prepareYoutube(process.platform, process.arch);
