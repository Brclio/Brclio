'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Run the actual main-process handlers with in-memory services and native dialogs.
const main = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
function section(start, end) {
  const from = main.indexOf(start), to = main.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return main.slice(from, to);
}
const handlers = section('let converter, recorder;', 'let xhsServicePromise;') +
  section("handle('brclio:update:install'", '\n}') + section('let xhsQuitReady =', "app.on('will-quit'");
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const events = [], methods = {}, controls = { status: 'idle', response: 0 };
  function service(name) {
    return {
      request(action, input) { events.push(action); return input?.pending; },
      hasActive: () => Boolean(controls[name]),
      lastFile: () => '/mock/recording.webm',
      dispose() { events.push(name + ':dispose'); return controls.cleanup; },
    };
  }
  const modules = {
    electron: {}, './converter/service.cjs': { createConverterService: () => service('converter') },
    './converter/recorder.cjs': { createRecorder: () => service('recorder') },
  };
  const context = {
    path, process, mediaToolsDirectory: '/mock', indexURL: 'file:///mock/index.html', shell: {},
    require: name => modules[name], handle: (name, callback) => { methods[name] = callback; },
    app: { getPath: () => '/mock', on: (name, callback) => { methods[name] = callback; }, quit: () => events.push('quit') },
    mainWindow: { isDestroyed: () => false, webContents: { isCrashed: () => false, send() {} } },
    dialog: { showMessageBoxSync: () => controls.response },
    updater: {
      state: () => ({ status: controls.status }),
      install() { controls.status = 'preparing'; events.push('install'); },
    },
    xhsClosing: false, xhsServicePromise: null, youtube: { cancel() {} }, account: { close() {} },
    parentingAudioCache: null, parentingVideoCache: null, softwareLogs: { settle: async () => {} },
    prepareChatDraftQuit: () => controls.draft,
  };
  vm.runInNewContext(handlers, context);
  return { context, controls, events, install: methods['brclio:update:install'], request: context.converterRequest,
    quit: () => methods['before-quit']({ preventDefault() {} }) };
}

test('installer preparation and restart prevent new media jobs but permit final writes, cancellation and cleanup', async () => {
  const { controls, request, install, events } = fixture();
  await install();
  for (const status of ['preparing', 'restarting']) {
    controls.status = status;
    for (const action of ['start', 'preview', 'recordPrepare', 'recordSources', 'recordArm', 'import', 'recordImport',
      'directory', 'subtitle', 'confirmTrash']) assert.throws(() => request(action), /安装更新/);
  }
  assert.deepEqual(events, ['install']);
  for (const action of ['cancel', 'recordWrite', 'recordFinish', 'release']) await request(action);
  controls.status = 'error';
  await request('start');
  assert.deepEqual(events.slice(1), ['cancel', 'recordWrite', 'recordFinish', 'release', 'start']);
});

test('pending native import and recording dialogs block installation until every selection settles', async () => {
  const { request, install, context, events } = fixture();
  const files = Promise.withResolvers(), save = Promise.withResolvers();
  const imported = request('import', { pending: files.promise });
  const recording = request('recordPrepare', { pending: save.promise });
  assert.equal(context.canCloseConverter(), false);
  await assert.rejects(install(), /音视频/);
  files.resolve([]);
  await imported;
  await assert.rejects(install(), /音视频/);
  save.reject(new Error('cancelled'));
  await assert.rejects(recording, /cancelled/);
  assert.equal(context.canCloseConverter(), true);
  await install();
  assert.deepEqual(events, ['import', 'recordPrepare', 'install']);
});

test('installation rechecks media after awaiting other services and previous window cleanup', async () => {
  const { context, controls, install, request, events } = fixture();
  const loading = Promise.withResolvers(), cleanup = Promise.withResolvers();
  context.xhsServicePromise = loading.promise;
  const installing = install();
  await request('start');
  controls.converter = true;
  loading.resolve({ isBusy: () => false });
  await assert.rejects(installing, /音视频/);
  controls.cleanup = cleanup.promise;
  void context.disposeConverter();
  const retry = install();
  await tick();
  assert.ok(!events.includes('install'));
  cleanup.resolve();
  await retry;
  assert.deepEqual(events, ['start', 'converter:dispose', 'install']);
});

test('declining draft loss restores the media tools; confirmed quit stops media without waiting for XHS', async () => {
  const { context, controls, install, request, events, quit } = fixture();
  const draft = Promise.withResolvers(), xhs = Promise.withResolvers();
  controls.draft = draft.promise;
  quit();
  assert.throws(() => request('start'), /退出/);
  await assert.rejects(install(), /退出/);
  draft.resolve(false);
  await tick();
  await request('start');
  controls.converter = true;
  controls.draft = true;
  quit(); // Keep processing.
  assert.ok(!events.includes('converter:dispose'));
  controls.response = 1;
  context.xhsServicePromise = Promise.resolve({ close: () => xhs.promise });
  quit();
  quit();
  await tick();
  assert.deepEqual(events, ['start', 'converter:dispose']);
  assert.throws(() => request('recordPrepare'), /退出/);
  xhs.resolve();
  await tick();
  assert.deepEqual(events, ['start', 'converter:dispose', 'quit']);
});
