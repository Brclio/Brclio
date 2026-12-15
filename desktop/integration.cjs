'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { launchCommand } = require('./arguments.cjs');
const { createFinderExtension } = require('./finder-extension.cjs');
const { readWindowsEntries, renameWindowsEntries, REGISTRY_KEYS } = require('./windows-registry.cjs');
const { createWindowsShell } = require('./windows-shell.cjs');

const OWNER = 'com.brclio.toolbox';
const MENU_LABEL = '复制路径 · Brclio 方寸';
const TERMINAL_LABEL = '启动终端 · Brclio 方寸';
const PREVIOUS_MENU_LABEL = '复制路径 · Brclio';
const WORKFLOW_NAME = 'Brclio Copy Path.workflow';

function xml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[char]));
}

function plist(value) {
  function encode(item) {
    if (typeof item === 'boolean') return item ? '<true/>' : '<false/>';
    if (typeof item === 'number') return `<integer>${item}</integer>`;
    if (Array.isArray(item)) return `<array>${item.map(encode).join('')}</array>`;
    if (item && typeof item === 'object') return `<dict>${Object.entries(item).map(([key, val]) => `<key>${xml(key)}</key>${encode(val)}`).join('')}</dict>`;
    return `<string>${xml(item)}</string>`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${encode(value)}</plist>\n`;
}

function macWorkflow(launch) {
  const command = `exec ${launchCommand(launch, 'darwin')} --copy-path -- "$@"`;
  const document = plist({
    AMApplicationBuild: '523', AMApplicationVersion: '2.10', AMDocumentVersion: '2',
    actions: [{ action: {
      ActionBundlePath: '/System/Library/Automator/Run Shell Script.action',
      ActionName: 'Run Shell Script',
      ActionParameters: { CheckedForUserDefaultShell: true, COMMAND_STRING: command, inputMethod: 1, shell: '/bin/sh', source: command },
      AMAccepts: { Container: 'List', Optional: true, Types: ['com.apple.cocoa.string'] },
      AMActionVersion: '2.0.3', AMParameterProperties: {},
      AMProvides: { Container: 'List', Types: ['com.apple.cocoa.string'] },
      Application: ['Automator'], arguments: {}, BundleIdentifier: 'com.apple.RunShellScript',
      CanShowSelectedItemsWhenRun: false, CanShowWhenRun: true, Category: ['AMCategoryUtilities'],
      CFBundleVersion: '2.0.3', 'Class Name': 'RunShellScriptAction',
      InputUUID: '0B93C6D2-D0CC-4D3C-B94E-CCB0B92CC9BC',
      OutputUUID: '9DC82C48-4C5B-43F7-A1F8-A429ED410E0F',
      UUID: '94D0EDAB-246B-4397-8DEE-6A40C113B05A', isViewVisible: true,
    } }],
    connectors: {}, workflowMetaData: {
      serviceApplicationBundleID: 'com.apple.finder',
      serviceApplicationPath: '/System/Library/CoreServices/Finder.app',
      serviceInputTypeIdentifier: 'com.apple.Automator.fileSystemObject',
      serviceOutputTypeIdentifier: 'com.apple.Automator.nothing', serviceProcessesInput: 0,
      workflowTypeIdentifier: 'com.apple.Automator.servicesMenu',
    },
  });
  const info = plist({
    CFBundleDevelopmentRegion: 'zh_CN', CFBundleIdentifier: `${OWNER}.copy-path-service`,
    CFBundleName: WORKFLOW_NAME.replace('.workflow', ''), CFBundleShortVersionString: '1.0',
    NSServices: [{ NSMenuItem: { default: MENU_LABEL }, NSMessage: 'runWorkflowAsService',
      NSRequiredContext: { NSApplicationIdentifier: 'com.apple.finder' }, NSSendFileTypes: ['public.item'] }],
  });
  return { command, document, info };
}

function windowsEntries(launch) {
  const command = launchCommand(launch, 'win32');
  return REGISTRY_KEYS.map(entry => ({ ...entry, label: entry.terminal ? TERMINAL_LABEL : MENU_LABEL,
    command: `${command} ${entry.terminal ? '--brclio-terminal' : '--copy-path'} -- "${entry.argument}"` }));
}

function createIntegration(options) {
  const platform = options.platform || process.platform;
  const home = options.home || os.homedir();
  const launch = options.launch;
  const run = options.run || ((executable, args, runOptions) => promisify(execFile)(executable, args, { windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024, ...runOptions }));
  const registry = options.registry || path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const workflowPath = path.join(home, 'Library', 'Services', WORKFLOW_NAME);
  const markerPath = path.join(workflowPath, 'Contents', 'brclio-owner.json');
  const entries = windowsEntries(launch);
  const nativeRegistry = platform === 'win32' && !options.run;
  const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let pending = Promise.resolve();
  const finder = platform === 'darwin' ? createFinderExtension({ launch, run }) : null;
  const windowsBuild = options.windowsBuild ?? Number(os.release().split('.')[2] || 0);
  const modernWindows = platform === 'win32' && windowsBuild >= 22000;
  const windowsShell = modernWindows ? (options.windowsShell || createWindowsShell({ launch, ...(options.run ? { run: options.run } : {}) })) : null;

  async function query(key, name) {
    if (nativeRegistry) {
      const command = key.endsWith('\\command');
      const item = (await readWindowsEntries(run, powershell)).find(entry => entry.key === (command ? key.slice(0, -8) : key));
      if (!item) return null;
      return command ? item.command : ({ BrclioOwner: item.owner, Icon: item.icon, MultiSelectModel: item.model })[name] ?? (name ? null : item.label);
    }
    try {
      const result = await run(registry, ['query', key, ...(name ? ['/v', name] : ['/ve'])]);
      return result.stdout.match(/REG_SZ\s+(.*)/)?.[1]?.trim() ?? null;
    } catch (error) {
      if (error.code === 1) return null;
      throw error;
    }
  }
  async function keyExists(key) {
    try { await run(registry, ['query', key]); return true; }
    catch (error) { if (error.code === 1) return false; throw error; }
  }
  async function windowsSnapshot() {
    if (nativeRegistry) return readWindowsEntries(run, powershell);
    return Promise.all(entries.map(async entry => ({ key: entry.key, exists: await keyExists(entry.key),
      owner: await query(entry.key, 'BrclioOwner'), label: await query(entry.key), icon: await query(entry.key, 'Icon'),
      model: await query(entry.key, 'MultiSelectModel'), command: await query(`${entry.key}\\command`) })));
  }
  async function readMarker() {
    try { return JSON.parse(await fs.readFile(markerPath, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
  }
  function classicStatus(found) {
    // A conflicting terminal verb must not trap a working older copy menu
    // behind a repair button that can never overwrite the conflicting key.
    const conflict = found.some((item, index) => entries[index].terminal && item.exists && item.owner !== OWNER);
    const installed = found.every((item, index) => (conflict && entries[index].terminal) ||
      (item.owner === OWNER && item.command === entries[index].command &&
        (entries[index].terminal ? item.label === TERMINAL_LABEL : item.label !== PREVIOUS_MENU_LABEL)));
    return { installed, supported: true, stale: !installed && found.some(item => item.owner === OWNER), menuLabel: MENU_LABEL,
      description: installed && conflict ? '复制路径菜单已启用。启动终端菜单与其他应用同名，已保留原设置。' :
        installed ? '已添加“复制路径”和“启动终端”菜单。' : '启用后可在资源管理器中右键复制路径或启动终端。' };
  }
  async function status() {
    if (platform === 'win32') {
      const found = await windowsSnapshot();
      if (windowsShell) {
        const modern = await windowsShell.status();
        const legacyInstalled = found.some(item => item.owner === OWNER);
        return { ...modern, legacyInstalled, stale: modern.stale || (!modern.installed && legacyInstalled),
          menuLabel: MENU_LABEL };
      }
      return classicStatus(found);
    }
    if (platform === 'darwin') {
      const marker = await readMarker();
      return { ...await finder.status(), legacyServiceInstalled: marker?.owner === OWNER };
    }
    return { installed: false, supported: false, description: '此平台暂无系统右键集成，可在软件中选择路径并复制。' };
  }

  async function updateMacServices() {
    try {
      // Public AppKit API; no Finder restart or Apple Events automation permission.
      await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', "ObjC.import('AppKit'); $.NSUpdateDynamicServices();"]);
    } catch { /* macOS also discovers ~/Library/Services when its menus refresh. */ }
  }

  async function removeClassicEntries(snapshots) {
    for (const entry of snapshots) {
      if (entry.owner === OWNER && await query(entry.key, 'BrclioOwner') === OWNER) await run(registry, ['delete', entry.key, '/f']);
    }
    return status();
  }

  async function setWindows(enabled) {
    if (windowsShell) {
      // Keep the previous entry usable until modern registration is confirmed.
      // A foreign legacy key does not prevent installing our separate package.
      const result = await windowsShell.set(enabled);
      if (enabled && !result.installed) throw new Error(result.description || 'Windows 第一层右键菜单尚未完成注册。');
      return removeClassicEntries(await windowsSnapshot());
    }
    // Refuse to replace or remove a key that belongs to another application.
    const snapshots = await windowsSnapshot();
    if (!enabled && snapshots.some(item => item.owner === OWNER)) return removeClassicEntries(snapshots);
    for (const { exists, owner } of snapshots) {
      if (exists && owner !== OWNER) {
        throw new Error('发现不属于 Brclio 方寸的同名右键菜单，已保留原有设置。');
      }
    }
    if (!enabled) return classicStatus(snapshots);
    return writeClassicEntries(entries, snapshots);
  }

  async function writeClassicEntries(selected, snapshots) {
    const attempted = [];
    try {
      for (const entry of selected) {
        const previous = snapshots.find(item => item.key === entry.key);
        // Another installer can create a verb while earlier ones are being written.
        if (!previous.exists && await keyExists(entry.key)) {
          throw new Error('右键菜单已发生变化，请重试。');
        }
        attempted.push({ entry, previous });
        await run(registry, ['add', entry.key, '/v', 'BrclioOwner', '/t', 'REG_SZ', '/d', OWNER, '/f']);
        await run(registry, ['add', entry.key, '/ve', '/t', 'REG_SZ', '/d', entry.label, '/f']);
        await run(registry, ['add', entry.key, '/v', 'Icon', '/t', 'REG_SZ', '/d', launch.executable, '/f']);
        // One invocation per selection, with a single target for each verb.
        await run(registry, ['add', entry.key, '/v', 'MultiSelectModel', '/t', 'REG_SZ', '/d', 'Single', '/f']);
        await run(registry, ['add', `${entry.key}\\command`, '/ve', '/t', 'REG_SZ', '/d', entry.command, '/f']);
      }
    } catch (error) {
      for (const { entry, previous } of attempted) {
        if (await query(entry.key, 'BrclioOwner') !== OWNER) continue;
        if (!previous.exists) { await run(registry, ['delete', entry.key, '/f']).catch(() => {}); continue; }
        for (const [key, name, value] of [
          [entry.key, null, previous.label], [entry.key, 'Icon', previous.icon],
          [entry.key, 'MultiSelectModel', previous.model], [`${entry.key}\\command`, null, previous.command],
        ]) {
          const selector = name ? ['/v', name] : ['/ve'];
          await run(registry, value === null ? ['delete', key, ...selector, '/f'] : ['add', key, ...selector, '/t', 'REG_SZ', '/d', value, '/f']).catch(() => {});
        }
      }
      throw error;
    }
    return status();
  }

  async function setMacService(enabled) {
    const marker = await readMarker();
    const exists = await fs.lstat(workflowPath).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
    if (exists && marker?.owner !== OWNER) throw new Error('发现不属于 Brclio 方寸的同名快速操作，已保留原文件。');
    if (!enabled) {
      if (marker?.owner === OWNER) await fs.rm(workflowPath, { recursive: true, force: true });
      await updateMacServices();
      return status();
    }
    const workflow = macWorkflow(launch);
    const staging = `${workflowPath}.install-${process.pid}`;
    const backup = `${workflowPath}.backup-${process.pid}`;
    await fs.mkdir(path.dirname(workflowPath), { recursive: true });
    await fs.rm(staging, { recursive: true, force: true });
    await fs.mkdir(path.join(staging, 'Contents'), { recursive: true });
    await fs.writeFile(path.join(staging, 'Contents', 'document.wflow'), workflow.document);
    await fs.writeFile(path.join(staging, 'Contents', 'Info.plist'), workflow.info);
    await fs.writeFile(path.join(staging, 'Contents', 'brclio-owner.json'), JSON.stringify({ owner: OWNER, version: 1 }));
    try {
      if (exists) await fs.rename(workflowPath, backup);
      await fs.rename(staging, workflowPath);
      await fs.rm(backup, { recursive: true, force: true });
    } catch (error) {
      if (exists) await fs.rename(backup, workflowPath).catch(() => {});
      throw error;
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
    await updateMacServices();
    return status();
  }

  async function setMac(enabled) {
    const result = await finder.set(enabled);
    // Only remove our marked legacy workflow after enabling the direct menu,
    // or when the user disables integration. Other Services are preserved.
    if (!enabled || result.installed) {
      if ((await readMarker())?.owner === OWNER) await setMacService(false);
    }
    return status();
  }

  function serialize(action) {
    const operation = pending.then(action);
    pending = operation.catch(() => {});
    return operation;
  }
  function set(enabled) {
    if (typeof enabled !== 'boolean') return Promise.reject(new TypeError('右键集成开关必须为布尔值。'));
    return serialize(() => platform === 'win32' ? setWindows(enabled) : platform === 'darwin' ? setMac(enabled) : status());
  }
  async function repairWindows() {
    if (platform !== 'win32') return status();
    if (!windowsShell) return serialize(async () => {
      let found = await windowsSnapshot();
      const outdated = entries.filter((entry, index) => !entry.terminal && found[index].owner === OWNER &&
        found[index].label === PREVIOUS_MENU_LABEL && found[index].command === entry.command);
      if (outdated.length) {
        await renameWindowsEntries(run, powershell, outdated, OWNER, PREVIOUS_MENU_LABEL, MENU_LABEL);
        found = await windowsSnapshot();
      }
      // Only a complete, opted-in copy menu for this executable may acquire
      // missing terminal verbs. Never rewrite existing icons, labels or commands.
      const canMigrate = entries.every((entry, index) =>
        (entry.terminal && !found[index].exists) || (found[index].owner === OWNER && found[index].command === entry.command));
      const missing = entries.filter((entry, index) => entry.terminal && !found[index].exists);
      if (canMigrate && missing.length) return writeClassicEntries(missing, found);
      return classicStatus(found);
    });
    const current = await status();
    // Registration and legacy ownership are the opt-in record. Merely opening
    // a fresh installation must never install a shell extension.
    if (current.available && (current.legacyInstalled || (current.registered && !current.installed))) return set(true);
    return current;
  }
  return { status, set, repairWindows };
}

module.exports = { createIntegration, macWorkflow, windowsEntries, OWNER, WORKFLOW_NAME, REGISTRY_KEYS };
