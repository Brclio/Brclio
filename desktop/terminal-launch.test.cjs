'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { getLaunchRequest } = require('./arguments.cjs');
const { launchDirectory } = require('./terminal/launch-directory.cjs');

test('Explorer passes one literal argument and preserves bare terminal, copy and update launches', () => {
  const target = "C:\\目录 & $(abc)\\--test 'file'.txt";
  const command = ['app.exe', '--brclio-terminal'];
  assert.deepEqual(getLaunchRequest([...command, '--', target], 'win32'), { terminalPath: target });
  for (const extra of [[], [target, 'whoami']]) {
    assert.throws(() => getLaunchRequest([...command, '--', ...extra], 'win32'), /一个文件/);
  }
  for (const platform of ['win32', 'darwin']) {
    assert.deepEqual(getLaunchRequest(command, platform), { openTerminal: true });
    assert.deepEqual(getLaunchRequest([...command, '--copy-path', '--', target], platform), { copyPaths: [target] });
    assert.equal(getLaunchRequest([...command, '--brclio-update-job', 'job'], platform), null);
    assert.equal(getLaunchRequest([...command, '--brclio-update-token', 'token'], platform), null);
  }
  assert.equal(getLaunchRequest(command, 'linux'), null);
});

test('directory, folder background and file use the right physical working directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-cwd-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "我的目录 & '$(abc)'.txt");
  const file = path.join(folder, 'no-extension');
  await fs.mkdir(folder);
  await fs.writeFile(file, '');
  assert.equal(await launchDirectory(folder), folder);
  assert.equal(await launchDirectory(folder + path.sep + '.'), folder);
  assert.equal(await launchDirectory(file), folder);
  assert.equal(await launchDirectory(path.parse(folder).root), path.parse(folder).root);
  if (process.platform !== 'win32') {
    const link = path.join(root, 'link');
    await fs.symlink(file, link);
    assert.equal(await launchDirectory(link), root);
  }
  await fs.unlink(file);
  await assert.rejects(launchDirectory(file), /无法访问/);
});

test('Explorer drive roots, UNC shares and trailing dots survive normalization', async () => {
  const directory = async () => ({ isDirectory: () => true });
  const file = async () => ({ isDirectory: () => false });
  for (const cwd of ['D:\\', 'C:\\项目 空格', '\\\\host\\share\\', '\\\\host\\share\\dir']) {
    assert.equal(await launchDirectory(cwd + '\\.', 'win32', directory), cwd);
    assert.equal(await launchDirectory(path.win32.join(cwd, 'script.cmd'), 'win32', file), cwd);
  }
  for (const target of ['relative', 'C:relative', '\\current-drive', 'D:\\a\0b', '', null]) {
    await assert.rejects(launchDirectory(target, 'win32', directory), /绝对路径/);
  }
});
