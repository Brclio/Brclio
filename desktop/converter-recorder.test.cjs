'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRecorder } = require('./converter/recorder.cjs');

const platform = { darwin: 'mac', win32: 'win' }[process.platform];
const packaged = process.env.BRCLIO_PACKAGED_FFMPEG;
const runtime = packaged === undefined
  ? path.join(__dirname, '..', 'runtime', platform + '-' + process.arch, 'youtube-tools', platform === 'win' ? 'ffmpeg.exe' : 'ffmpeg')
  : path.resolve(packaged);

// All capture surfaces, grants and dialogs are synthetic. These tests never open a screen or microphone.
async function recorderFixture(t, ffmpeg) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-record-test-'));
  const indexPath = path.join(root, '方寸 & test', 'index.html');
  const indexURL = pathToFileURL(indexPath).href;
  const mainFrame = { url: indexURL };
  const session = { setDisplayMediaRequestHandler(handler) { this.handler = handler; } };
  const window = { webContents: { mainFrame, session } };
  const selected = { id: 'screen:1:0', name: '测试屏幕', thumbnail: 'sensitive' };
  const other = { id: 'window:42:0', name: '测试窗口', appIcon: 'sensitive' };
  const output = path.join(root, '录制 & 保存.webm');
  const revealed = [], selections = [];
  const dialog = { showSaveDialog: async () => ({ filePath: output.slice(0, -5) }) };
  const desktopCapturer = {
    async getSources(options) { selections.push(options); return [selected, other]; },
  };
  const recorder = createRecorder({
    getWindow: () => window, indexPath, indexURL, dialog, desktopCapturer,
    ffmpeg: ffmpeg || path.join(root, 'unavailable-ffmpeg'),
    shell: { showItemInFolder: file => revealed.push(file) },
  });
  t.after(async () => {
    try { await recorder.dispose(); }
    finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  function capture(overrides = {}) {
    const results = [];
    session.handler({ frame: mainFrame, userGesture: true, videoRequested: true, audioRequested: false, ...overrides },
      grant => results.push(grant));
    assert.equal(results.length, 1);
    return results[0];
  }
  const { request } = recorder;
  async function arm() {
    await request('recordSources');
    const info = await request('recordPrepare', { id: selected.id });
    assert.equal(info.output, output);
    await request('recordArm');
  }
  async function begin() {
    await arm();
    assert.equal(capture()?.video, selected);
  }
  const write = data => request('recordWrite', { data });
  return { root, indexURL, mainFrame, session, selected, dialog, desktopCapturer, output, revealed, selections,
    recorder, request, capture, arm, begin, write };
}

test('recorder issues one screen-only grant exclusively to a user gesture in the local main frame', async t => {
  const { recorder, request, capture, arm, write, selected, selections, mainFrame, indexURL, session, root } = await recorderFixture(t);
  assert.equal(selections.length, 0);
  assert.equal(capture(), null);
  await assert.rejects(request('recordPrepare', { id: selected.id }));
  await assert.rejects(request('recordArm'));
  const listed = await request('recordSources');
  assert.deepEqual(listed, [{ id: selected.id, name: selected.name }, { id: 'window:42:0', name: '测试窗口' }]);
  assert.deepEqual(selections[0].thumbnailSize, { width: 0, height: 0 });
  await assert.rejects(request('recordPrepare', { id: 'not-a-listed-source' }));
  await arm();
  assert.equal(recorder.hasActive(), true);
  await assert.rejects(request('recordArm'));
  await assert.rejects(request('recordPrepare', { id: selected.id }));
  for (const args of [{ frame: { url: indexURL } }, { frame: null }, { userGesture: false },
    { videoRequested: false }, { audioRequested: true }]) assert.equal(capture(args), null);
  for (const url of ['https://example.invalid/', indexURL + '?remote=1', indexURL + '.other']) {
    mainFrame.url = url;
    assert.equal(capture(), null);
  }
  await assert.rejects(write(new Uint8Array([1])), /录制/);
  mainFrame.url = indexURL + '#view-converter';
  assert.deepEqual(capture(), { video: selected });
  assert.equal(capture(), null);
  assert.equal(await request('recordFinish'), null);
  assert.equal(recorder.hasActive(), false);
  assert.deepEqual(await fs.readdir(root), []);
  await recorder.dispose();
  assert.equal(session.handler, null);
  await assert.rejects(request('recordSources'), /关闭/);
});

test('recorder respects save cancellation, does not overwrite existing files and expires pending grants', async t => {
  const { recorder, request, dialog, arm, capture, write, output, selected } = await recorderFixture(t);
  const choose = dialog.showSaveDialog;
  await request('recordSources');
  dialog.showSaveDialog = async () => ({ canceled: true });
  assert.equal(await request('recordPrepare', { id: selected.id }), null);
  assert.equal(recorder.hasActive(), false);
  dialog.showSaveDialog = choose;
  await fs.writeFile(output, 'original');
  await assert.rejects(request('recordPrepare', { id: selected.id }), /同名/);
  assert.equal(await fs.readFile(output, 'utf8'), 'original');
  await fs.unlink(output);
  await arm();
  const expired = Date.now() + 60000;
  t.mock.method(Date, 'now', () => expired);
  assert.equal(capture(), null);
  await assert.rejects(write(new Uint8Array([1])));
  assert.equal(await request('recordFinish'), null);
  assert.equal(recorder.lastFile(), undefined);
});

test('recorder serializes chunks, validates input and preserves the raw WebM when remuxing is unavailable', async t => {
  const { request, recorder, begin, write, output, root, revealed } = await recorderFixture(t);
  await begin();
  for (const data of ['invalid', new Uint8Array(), new Uint8Array(4 * 1024 * 1024 + 1)]) {
    await assert.rejects(write(data), /数据/);
  }
  const chunks = [Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(450000, 7), Buffer.from([0, 1, 2])];
  const writes = chunks.map(write);
  const results = await Promise.all([request('recordFinish'), request('recordFinish'), ...writes]);
  assert.deepEqual(results[0], { output, indexed: false });
  assert.deepEqual(results[1], results[0]);
  assert.equal(await request('recordFinish'), null);
  assert.equal(recorder.lastFile(), output);
  await request('recordReveal');
  assert.deepEqual(revealed, [output]);
  assert.deepEqual(await fs.readFile(output), Buffer.concat(chunks));
  assert.deepEqual(await fs.readdir(root), [path.basename(output)]);
  await assert.rejects(write(chunks[0]));
});

test('recorder preserves a recoverable raw stream if a file appears at the destination during recording', async t => {
  const { request, recorder, begin, write, output, root } = await recorderFixture(t);
  await begin();
  await write(Buffer.from('first'));
  await request('recordFinish');
  await fs.unlink(output);
  await begin();
  assert.equal(recorder.lastFile(), undefined);
  const bytes = Buffer.from('second recording');
  await write(bytes);
  await fs.writeFile(output, 'external file');
  let failure;
  await assert.rejects(request('recordFinish'), error => { failure = error; return /找回/.test(error.message); });
  const recoveryPath = failure.message.split('\n').at(-1);
  assert.equal(path.dirname(path.dirname(recoveryPath)), root);
  assert.deepEqual(await fs.readFile(recoveryPath), bytes);
  assert.equal(await fs.readFile(output, 'utf8'), 'external file');
  assert.equal(recorder.hasActive(), false);
  assert.equal(recorder.lastFile(), undefined);
});

test('recorder does not silently publish a truncated file after a simulated write failure', async t => {
  const { request, begin, write, output } = await recorderFixture(t);
  const original = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const file = await original(...args);
    if (path.basename(args[0]) === 'stream.webm') {
      const writeFile = file.writeFile.bind(file);
      let wrote = false;
      file.writeFile = async bytes => {
        if (wrote) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
        wrote = true;
        return writeFile(bytes);
      };
    }
    return file;
  });
  await begin();
  const first = Buffer.from('first part');
  await write(first);
  await assert.rejects(write(Buffer.from('cannot fit')));
  let failure;
  await assert.rejects(request('recordFinish'), error => { failure = error; return /找回/.test(error.message); });
  assert.deepEqual(await fs.readFile(failure.message.split('\n').at(-1)), first);
  assert.equal(existsSync(output), false);
});

test('recorder finalizes a synthetic live WebM on shutdown without altering encoded audio or video', {
  skip: packaged === undefined && !existsSync(runtime) && 'Bundled FFmpeg is unavailable on this host',
}, async t => {
  const { begin, recorder, write, output, root, session } = await recorderFixture(t, runtime);
  const run = (...args) => execFileSync(runtime, ['-nostdin', '-v', 'error', ...args], { windowsHide: true, timeout: 30000 });
  const bytes = run('-f', 'lavfi', '-i', 'testsrc2=s=240x160:r=20', '-f', 'lavfi', '-i', 'sine=frequency=880',
    '-t', '0.8', '-c:v', 'libvpx', '-deadline', 'realtime', '-c:a', 'libopus', '-f', 'webm', '-live', '1', 'pipe:1');
  const input = path.join(root, 'synthetic.webm');
  await fs.writeFile(input, bytes);
  const digest = file => run('-i', file, '-map', '0:v', '-map', '0:a', '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', 'pipe:1');
  await begin();
  const writes = [];
  for (let i = 0; i < bytes.length; i += 4093) writes.push(write(bytes.subarray(i, i + 4093)));
  await Promise.all([...writes, recorder.dispose()]);
  assert.equal(session.handler, null);
  assert.equal(recorder.hasActive(), false);
  assert.equal(recorder.lastFile(), output);
  assert.deepEqual(digest(output), digest(input));
  const stat = await require('./converter/engine.cjs').probe({ ffmpeg: runtime, input: output });
  assert.ok(stat.duration > 0.7 && stat.duration < 1);
  assert.equal(stat.audioTracks.length, 1);
});

test('recorder can prepare another recording after cancellation and finish before writing any data', async t => {
  const { arm, capture, request, recorder, selected, root } = await recorderFixture(t);
  await arm();
  assert.equal(await request('recordFinish'), null);
  assert.equal(capture(), null);
  await request('recordPrepare', { id: selected.id });
  await request('recordArm');
  assert.equal(capture()?.video, selected);
  assert.equal(await request('recordFinish'), null);
  assert.equal(recorder.hasActive(), false);
  assert.deepEqual(await fs.readdir(root), []);
});

test('recorder closes safely while a simulated save dialog is still pending', async t => {
  const { request, session, recorder, selected, dialog, root, output } = await recorderFixture(t);
  await request('recordSources');
  let resolveDialog;
  dialog.showSaveDialog = async () => new Promise(resolve => { resolveDialog = resolve; });
  const pending = request('recordPrepare', { id: selected.id });
  await recorder.dispose();
  resolveDialog({ filePath: output });
  assert.equal(await pending, null);
  assert.equal(session.handler, null);
  assert.equal(recorder.hasActive(), false);
  assert.deepEqual(await fs.readdir(root), []);
});

test('recorder invalidates stale capture sources if a refresh fails', async t => {
  const { request, desktopCapturer, selected, recorder, capture, root } = await recorderFixture(t);
  const listed = await request('recordSources');
  assert.equal(listed[0].id, selected.id);
  desktopCapturer.getSources = async () => { throw new Error('permission denied'); };
  await assert.rejects(request('recordSources'));
  await assert.rejects(request('recordPrepare', { id: selected.id }));
  assert.equal(capture(), null);
  assert.equal(recorder.hasActive(), false);
  assert.deepEqual(await fs.readdir(root), []);
});

test('recorder never reveals or returns an externally replaced recording even with matching size and timestamp', async t => {
  const { begin, write, output, request, recorder, root, revealed } = await recorderFixture(t);
  await begin();
  await write(Buffer.from('recorded'));
  const stage = (await fs.readdir(root)).find(name => name.startsWith('.brclio-record-'));
  const stamp = new Date('2020-05-06T07:08:09Z');
  await fs.utimes(path.join(root, stage, 'stream.webm'), stamp, stamp);
  await request('recordFinish');
  assert.equal(recorder.lastFile(), output);
  const stat = await fs.stat(output, { bigint: true });
  // Keep the original file allocated so the replacement cannot reuse the same file ID.
  await fs.rename(output, path.join(root, 'original.webm'));
  await fs.writeFile(output, 'external');
  await fs.utimes(output, stat.atime, stat.mtime);
  const replacement = await fs.stat(output, { bigint: true });
  assert.equal(replacement.mtimeNs, stat.mtimeNs);
  assert.equal(replacement.size, stat.size);
  assert.equal(recorder.lastFile(), undefined);
  await request('recordReveal');
  assert.deepEqual(revealed, []);
  assert.equal(await fs.readFile(output, 'utf8'), 'external');
});
