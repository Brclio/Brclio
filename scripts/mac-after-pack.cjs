'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { enableMacPtyHelper } = require('./terminal-helper-mode.cjs');

const execute = promisify(execFile);

// FinderSync lives outside app.asar. electron-builder 26 deliberately excludes
// Contents/PlugIns from automatic signing, so the native build script signs the
// complete .appex with its own sandbox entitlements before the parent is sealed.
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const arch = typeof context.arch === 'string' ? context.arch : { 1: 'x64', 3: 'arm64' }[context.arch];
  if (!['arm64', 'x64'].includes(arch)) throw new Error('FinderSync packaging requires an arm64 or x64 build.');
  const identity = context.packager.platformSpecificBuildOptions.identity;
  if (identity !== '-') {
    throw new Error('FinderSync currently supports ad-hoc signing only. Sign the containing app with identity "-"; a future Developer ID build must sign both targets consistently.');
  }
  const version = context.packager.appInfo.version;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  // Finder localizes the existing Brclio.app only if its raw bundle display
  // name matches the filename. Keep both stable for installed downloaders.
  const resources = path.join(app, 'Contents', 'Resources');
  // Advertise "Open With" without taking over the user's default player.
  const media = require('../desktop/converter/service.cjs').MEDIA;
  const documents = [
    { LSItemContentTypes: ['public.movie', 'public.video', 'public.audio'], CFBundleTypeName: '音视频文件' },
    { CFBundleTypeExtensions: media, CFBundleTypeName: '方寸可导入的媒体文件' },
  ].map(type => ({ ...type, CFBundleTypeRole: 'Viewer', LSHandlerRank: 'Alternate' }));
  await execute('/usr/bin/plutil', ['-replace', 'CFBundleDocumentTypes', '-json',
    JSON.stringify(documents), path.join(app, 'Contents', 'Info.plist')]);
  const displayName = require('../package.json').productName;
  const localizations = (await fs.readdir(resources, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.endsWith('.lproj'));
  await Promise.all(localizations.map(async entry => {
    const strings = path.join(resources, entry.name, 'InfoPlist.strings');
    try {
      await fs.writeFile(strings, `"CFBundleDisplayName" = ${JSON.stringify(displayName)};\n`, { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await execute('/usr/bin/plutil', ['-convert', 'binary1', strings]);
      await execute('/usr/bin/plutil', ['-replace', 'CFBundleDisplayName', '-string', displayName, strings]);
    }
  }));
  enableMacPtyHelper(path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty'), arch);
  const output = path.join(app, 'Contents', 'PlugIns', 'BrclioFinderSync.appex');
  const buildScript = path.join(__dirname, 'build-mac-finder-extension.mjs');
  const result = await execute(process.execPath, [buildScript, '--arch', arch, '--version', version, '--output', output], {
    cwd: path.resolve(__dirname, '..'), maxBuffer: 4 * 1024 * 1024, timeout: 120000,
  });
  if (result.stdout.trim()) console.log(result.stdout.trim());
  if (result.stderr.trim()) console.error(result.stderr.trim());
};
