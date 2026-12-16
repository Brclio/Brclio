'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createConverterService } = require('./converter/service.cjs');

const finish = event => ['failed', 'completed', 'cancelled'].includes(event.status);
async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-converter-test-')));
  const media = path.join(root, '视频 & Audio');
  const output = path.join(root, '输出');
  await fs.mkdir(media);
  await fs.mkdir(output);
  const source = path.join(media, '片段.mp4');
  await fs.writeFile(source, 'original');
  const events = [], calls = [], opened = [], revealed = [], trashed = [];
  const dialog = {
    showOpenDialog: async () => ({ canceled: false, filePaths: [source] }),
    showMessageBox: async () => ({ response: 0 }),
  };
  const engine = {
    probe: async ({ input }) => {
      if (input.endsWith('损坏.mp4')) throw new Error('媒体损坏');
      return { duration: 10, size: 8, audioOnly: input.endsWith('.mp3'), audioTracks: input.endsWith('静音.mp4') ? [] : [{ index: 1 }] };
    },
    convert: async args => {
      calls.push(args);
      args.onProgress(0.25);
      await fs.writeFile(args.output, 'converted');
    },
  };
  const shell = {
    openPath: async file => { opened.push(file); return ''; },
    showItemInFolder: file => { revealed.push(file); },
    trashItem: async file => { trashed.push(file); },
  };
  const create = () => createConverterService({
    ffmpeg: 'unused', userData: root, getWindow: () => undefined,
    shell, dialog, emit: event => events.push(event), engine,
  });
  const service = create();
  t.after(async () => {
    await service.dispose();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const { request } = service;
  const { files: [file] } = await request('import', { kind: 'drop', paths: [source], mode: 'video' });
  const job = { id: 'job1', inputIds: [file.id], mode: 'video', options: { format: 'mp4' } };
  async function until(predicate) {
    for (let i = 0; i < 3000; i++) {
      const result = predicate();
      if (result) return result;
      await delay(10);
    }
    assert.fail('Timed out. Events: ' + JSON.stringify(events));
  }
  const result = (id = job.id) => until(() => events.find(event => event.id === id && finish(event)));
  return { root, media, output, source, job, dialog, engine, events, calls, opened, revealed, trashed, shell,
    request, result, until, service, create };
}

test('converter imports folders in natural order and reports corrupt, unsupported and wrong-track files', async t => {
  const { request, media, source, dialog } = await fixture(t);
  const subdir = path.join(media, '子目录');
  await fs.mkdir(subdir);
  for (const name of ['10.mov', '2.mov', '静音.mp4', '损坏.mp4', '.隐藏.mov', '说明.txt', '歌曲.mp3']) {
    await fs.writeFile(path.join(subdir, name), 'file');
  }
  if (process.platform !== 'win32') await fs.symlink(media, path.join(subdir, '循环'));
  dialog.showOpenDialog = async (_window, options) => {
    assert.ok(options.properties.includes('openDirectory'));
    return { canceled: false, filePaths: [media, source] };
  };
  const { files, errors } = await request('import', { kind: 'folder', mode: 'merge' });
  assert.equal(files.length, 4);
  assert.deepEqual(files.filter(f => f.name.endsWith('mov')).map(f => f.name), ['2.mov', '10.mov']);
  assert.ok(files.every(file => file.id && !file.path));
  assert.match(errors.join(''), /媒体损坏/);
  assert.match(errors.join(''), /音频转换/);
  const audio = await request('import', { kind: 'drop', paths: [subdir], mode: 'audio' });
  assert.ok(audio.files.some(f => f.audioOnly));
  assert.match(audio.errors.join(''), /没有可提取/);
  const rejected = await request('import', { kind: 'drop', paths: [path.join(subdir, '说明.txt')], mode: 'video' });
  assert.match(rejected.errors[0], /不是支持的音视频文件/);
  await assert.rejects(request('import', { kind: 'drop', paths: ['file://tmp/file.mp4'], mode: 'video' }), /本地/);
  dialog.showOpenDialog = async () => ({ canceled: true });
  assert.deepEqual(await request('import', { kind: 'files', mode: 'video' }), { files: [], errors: [] });
  assert.equal(await request('subtitle'), null);
  assert.equal(await request('directory'), null);
});

test('converter publishes without replacing inputs or collisions, retains original time and opens only known results', async t => {
  const { request, events, result, media, source, opened, revealed, service } = await fixture(t);
  const when = new Date('2020-05-06T12:34:56Z');
  await fs.utimes(source, when, when);
  const { files: [file] } = await request('import', { kind: 'files', mode: 'video' });
  const job = { inputIds: [file.id], mode: 'video', options: { format: 'mp4' }, preserveTime: true, videoLimit: 2 };
  await Promise.all(['a', 'b'].map(id => request('start', { ...job, id })));
  const results = await Promise.all(['a', 'b'].map(result));
  assert.ok(results.every(item => item.status === 'completed' && item.size > 0));
  assert.deepEqual(results.map(item => path.basename(item.output)).sort(), ['片段 (1).mp4', '片段 (2).mp4']);
  assert.equal((await fs.stat(results[0].output)).mtimeMs, when.getTime());
  assert.equal(await fs.readFile(source, 'utf8'), 'original');
  assert.equal((await fs.readdir(media)).length, 3);
  assert.deepEqual(events.filter(e => e.id === 'a').map(e => e.progress), [0, 0, 0.25, 1]);
  assert.equal(service.hasActive(), false);
  await request('open', { id: 'a' });
  await request('reveal', { id: 'a' });
  assert.deepEqual(opened, [results[0].output]);
  assert.deepEqual(revealed, opened);
  await fs.writeFile(results[0].output, 'changed');
  await assert.rejects(request('open', { id: 'a' }), /更改/);
  await request('forget', { id: 'a' });
  await assert.rejects(request('reveal', { id: 'a' }), /未找到/);
});

test('converter remembers a selected destination and accepts only approved subtitle and media paths', async t => {
  const { request, result, job, create, output, root, dialog, calls } = await fixture(t);
  const sub = path.join(root, '字幕.srt');
  await fs.writeFile(sub, 'captions');
  assert.equal(await request('lastDirectory'), null);
  dialog.showOpenDialog = async () => ({ filePaths: [output] });
  const dir = await request('directory');
  const reopened = create();
  t.after(reopened.dispose);
  assert.equal((await reopened.request('lastDirectory')).path, output);
  await assert.rejects(request('start', { ...job, directoryId: output }), /保存目录/);
  await assert.rejects(request('start', { ...job, options: { format: '../exe' } }), /输出格式/);
  await assert.rejects(request('start', { ...job, options: { format: 'mp4', subtitleId: sub } }), /字幕/);
  await assert.rejects(request('start', { ...job, inputIds: [sub] }), /移除/);
  await assert.rejects(request('start', { ...job, mode: 'merge' }), /2 到 64/);
  dialog.showOpenDialog = async () => ({ filePaths: [sub] });
  const subtitle = await request('subtitle');
  await request('start', { ...job, name: '../../bad:name', directoryId: dir.id,
    options: { format: 'mkv', subtitleId: subtitle.id, subtitlePath: '/forged' } });
  const completed = await result();
  assert.equal(path.dirname(completed.output), output);
  assert.equal(path.extname(completed.output), '.mkv');
  assert.equal(calls[0].options.subtitlePath, sub);
  await request('release', { inputIds: [subtitle.id, ...job.inputIds] });
  await assert.rejects(request('start', job), /移除/);
});

test('converter manages audio and video limits independently, cancellation, retry, and shutdown cleanup', async t => {
  const { request, job, service, engine, calls, result, until, media, events } = await fixture(t);
  const succeed = engine.convert;
  engine.convert = async args => {
    calls.push(args);
    await fs.writeFile(args.output, 'unfinished');
    await delay(60000, undefined, { signal: args.signal });
  };
  await request('start', { ...job, videoLimit: 1 });
  await request('start', { ...job, id: 'second' });
  await request('start', { ...job, id: 'third' });
  await request('start', { ...job, id: 'audio', mode: 'audio', options: { format: 'mp3' } });
  await until(() => calls.length === 2);
  assert.deepEqual(calls.map(call => call.mode).sort(), ['audio', 'video']);
  assert.equal(service.hasActive(), true);
  await assert.rejects(request('start', job), /运行/);
  await request('cancel', { id: 'second' });
  await request('cancel', { id: job.id });
  await until(() => calls.length === 3);
  assert.equal((await result()).status, 'cancelled');
  assert.equal((await result('second')).status, 'cancelled');
  engine.convert = succeed;
  await request('start', { ...job, videoLimit: 2 });
  await until(() => events.some(e => e.id === job.id && e.status === 'completed'));
  await request('start', { ...job, id: 'queued', videoLimit: 1 });
  await service.dispose();
  assert.equal(service.hasActive(), false);
  for (const id of ['audio', 'third', 'queued']) assert.equal((await result(id)).status, 'cancelled');
  await assert.rejects(request('start', job), /关闭/);
  assert.deepEqual((await fs.readdir(media)).sort(), ['片段 (1).mp4', '片段.mp4']);
});

test('converter previews use a short-lived video/audio buffer with a size limit, never publishing or trashing files', async t => {
  const { request, job, calls, media, result, engine, trashed } = await fixture(t);
  await request('preview', { ...job, trashOriginal: true, previewSeconds: 400, options: { format: 'mkv', subtitlePath: '/forged' } });
  const video = await result();
  assert.equal(video.mime, 'video/mp4');
  assert.equal(video.preview.toString(), 'converted');
  assert.equal(calls[0].previewSeconds, 60);
  assert.equal(calls[0].options.subtitlePath, undefined);
  await assert.rejects(fs.stat(calls[0].output), { code: 'ENOENT' });
  await request('preview', { ...job, id: 'audio', mode: 'audio', options: { format: 'aac' } });
  assert.equal((await result('audio')).mime, 'audio/mpeg');
  engine.convert = async args => {
    await fs.writeFile(args.output, 'bytes');
    await fs.truncate(args.output, 64 * 1024 * 1024 + 1);
  };
  await request('preview', { ...job, id: 'large' });
  assert.match((await result('large')).error, /64 MB/);
  assert.deepEqual(await fs.readdir(media), ['片段.mp4']);
  assert.equal(trashed.length, 0);
});

test('converter requires a single-use confirmation and checks output integrity and original identity before trash', async t => {
  const { request, dialog, job, engine, result, source, trashed, media } = await fixture(t);
  job.trashOriginal = true;
  assert.equal(await request('confirmTrash', job), null);
  await assert.rejects(request('start', job), /重新确认/);
  dialog.showMessageBox = async (_window, options) => {
    assert.equal(options.defaultId, 0);
    assert.ok(options.detail.includes(source));
    return { response: 1 };
  };
  const grant = () => request('confirmTrash', job);
  const trashToken = await grant();
  await request('start', { ...job, trashToken });
  assert.equal((await result()).status, 'completed');
  assert.deepEqual(trashed, [source]);
  await assert.rejects(request('start', { ...job, trashToken }), /重新确认/);
  const valid = engine.probe;
  engine.probe = async () => ({ duration: 4, audioOnly: false });
  await request('start', { ...job, id: 'short', trashToken: await grant() });
  assert.match((await result('short')).warning, /保留/);
  engine.probe = valid;
  engine.convert = async ({ output }) => { await fs.writeFile(output, 'partial'); throw new Error('编码失败'); };
  await request('start', { ...job, id: 'failed', trashToken: await grant() });
  assert.match((await result('failed')).error, /编码失败/);
  engine.convert = async ({ output }) => { await fs.writeFile(output, 'converted'); await fs.writeFile(source, 'replaced original'); };
  await request('start', { ...job, id: 'changed', trashToken: await grant() });
  assert.match((await result('changed')).warning, /未移入/);
  assert.deepEqual(trashed, [source]);
  assert.equal((await fs.readdir(media)).length, 4);
});

const platform = { darwin: 'mac', win32: 'win' }[process.platform];
const packaged = process.env.BRCLIO_PACKAGED_FFMPEG;
const ffmpeg = packaged === undefined
  ? path.join(__dirname, '..', 'runtime', platform + '-' + process.arch, 'youtube-tools', platform === 'win' ? 'ffmpeg.exe' : 'ffmpeg')
  : path.resolve(packaged);

test('bundled FFmpeg processes mixed media through the complete converter service', {
  skip: packaged === undefined && !require('node:fs').existsSync(ffmpeg) && 'Bundled FFmpeg is unavailable on this host',
}, async t => {
  const { probe } = require('./converter/engine.cjs');
  const { execFileSync } = require('node:child_process');
  const { root, output, dialog, shell, events, result, trashed } = await fixture(t);
  const converter = createConverterService({ ffmpeg, dialog, getWindow() {}, userData: root, shell, emit: e => events.push(e) });
  t.after(() => converter.dispose());
  const one = path.join(output, '竖版 1.mp4'), two = path.join(output, "横版 2's,素材.mkv");
  const subtitle = path.join(output, "视频's subtitle.srt");
  function make(filename, args) {
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', ...args, '-t', '1.2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', filename], { windowsHide: true, timeout: 30000 });
  }
  make(one, ['-i', 'testsrc2=s=180x320:r=24', '-f', 'lavfi', '-i', 'sine=frequency=1000', '-c:a', 'aac']);
  make(two, ['-i', 'testsrc2=s=360x240:r=30']);
  await fs.writeFile(subtitle, '1\n00:00:00,000 --> 00:00:00,600\nSample\n\n');
  dialog.showOpenDialog = async () => ({ filePaths: [subtitle] });
  dialog.showMessageBox = async () => ({ response: 1 });
  const { files, errors } = await converter.request('import', { kind: 'drop', paths: [one, two], mode: 'video' });
  assert.deepEqual(errors, []);
  const inputIds = [files[0].id];
  const sub = await converter.request('subtitle');
  const trashToken = await converter.request('confirmTrash', { inputIds });
  await converter.request('start', { id: 'caption', mode: 'video', inputIds, preserveTime: true,
    options: { format: 'mkv', subtitleTrack: 'external', subtitleId: sub.id }, trashToken, trashOriginal: true });
  const caption = await result('caption');
  assert.equal(caption.status, 'completed', caption.error);
  assert.deepEqual(trashed, [one]); // shell.trashItem is stubbed. The sample remains available for the queue.
  assert.equal((await probe({ ffmpeg, input: caption.output })).subtitleTracks.length, 1);
  const jobs = [
    ['start', 'audio', { format: 'flac' }], ['start', 'compress', { format: 'mp4', compression: 'percent', percent: 65 }],
    ['start', 'merge', { format: 'mp4' }], ['preview', 'video', { format: 'webm' }], ['preview', 'audio', { format: 'aac' }],
  ];
  for (const [i, [action, mode, options]] of jobs.entries()) {
    await converter.request(action, { id: 'task' + i, inputIds: mode === 'merge' ? files.map(f => f.id) : inputIds, mode,
      options, videoLimit: 2, audioLimit: 1, previewSeconds: 1 });
  }
  const done = await Promise.all(jobs.map((_, index) => result('task' + index)));
  for (const event of done) assert.equal(event.status, 'completed', event.error);
  assert.equal((await probe({ ffmpeg, input: done[0].output })).audioCodec, 'flac');
  assert.equal((await probe({ ffmpeg, input: done[1].output })).videoCodec, 'h264');
  assert.ok((await probe({ ffmpeg, input: done[2].output })).duration > 2.2);
  assert.ok(done[3].preview.length > 0 && done[3].mime === 'video/mp4');
  assert.ok(done[4].preview.length > 0 && done[4].mime === 'audio/mpeg');
  assert.equal((await fs.readdir(output)).some(file => file.startsWith('.brclio-')), false);
});

test('converter refuses to trash when a merge input is edited in place with its original size and time', async t => {
  const { request, result, job, source, media, trashed, dialog, engine } = await fixture(t);
  const second = path.join(media, '片段2.mp4');
  const time = new Date('2020-01-02T03:04:05Z');
  await fs.copyFile(source, second);
  await fs.utimes(second, time, time);
  const { files } = await request('import', { mode: 'merge', kind: 'drop', paths: [second] });
  const inputIds = [...job.inputIds, files[0].id];
  dialog.showMessageBox = async () => ({ response: 1 });
  const trashToken = await request('confirmTrash', { inputIds });
  engine.convert = async ({ output }) => {
    await fs.writeFile(output, 'complete');
    await delay(20);
    await fs.writeFile(second, 'modified');
    await fs.utimes(second, time, time);
  };
  engine.probe = async () => ({ duration: 20, audioOnly: false, audioTracks: [{ index: 1 }] });
  await request('start', { ...job, mode: 'merge', inputIds, trashOriginal: true, trashToken });
  const done = await result();
  assert.equal(done.status, 'completed');
  assert.match(done.warning, /未移入|保留/);
  assert.deepEqual(trashed, []);
  assert.equal(await fs.readFile(second, 'utf8'), 'modified');
});

test('converter protects a replacement file created during publication even when byte sizes match', async t => {
  const { request, result, job, trashed, dialog, media } = await fixture(t);
  const link = fs.link;
  t.mock.method(fs, 'link', async (from, to) => {
    await link(from, to);
    await fs.unlink(to);
    await fs.writeFile(to, 'different'); // same size as the encoded fixture
  });
  dialog.showMessageBox = async () => ({ response: 1 });
  const trashToken = await request('confirmTrash', job);
  await request('start', { ...job, name: 'replacement', preserveTime: true, trashOriginal: true, trashToken });
  const done = await result();
  assert.equal(done.status, 'failed');
  assert.match(done.error, /导出文件已更改/);
  assert.equal(await fs.readFile(path.join(media, 'replacement.mp4'), 'utf8'), 'different');
  assert.deepEqual(trashed, []);
});

test('converter leaves unrelated staging files untouched and retains originals if cleanup is incomplete', async t => {
  const { request, result, job, trashed, dialog, engine } = await fixture(t);
  let unrelated;
  const convert = engine.convert;
  engine.convert = async args => {
    unrelated = path.join(path.dirname(args.output), 'external.txt');
    await fs.writeFile(unrelated, 'created outside the converter');
    await convert(args);
  };
  dialog.showMessageBox = async () => ({ response: 1 });
  const trashToken = await request('confirmTrash', job);
  await request('start', { ...job, trashOriginal: true, trashToken });
  const done = await result();
  assert.equal(done.status, 'completed');
  assert.match(done.warning, /临时文件夹/);
  assert.equal(await fs.readFile(unrelated, 'utf8'), 'created outside the converter');
  assert.equal(await fs.readFile(done.output, 'utf8'), 'converted');
  assert.deepEqual(trashed, []);
});

test('converter uses exclusive fallback copies and responds to cancellation during collision resolution', async t => {
  const { request, result, job, source, media, events } = await fixture(t);
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('no hard links'), { code: 'EXDEV' }); });
  await Promise.all(['first', 'second'].map(id => request('start', { ...job, id, videoLimit: 2 })));
  const completed = await Promise.all(['first', 'second'].map(result));
  assert.ok(completed.every(event => event.status === 'completed'));
  assert.notEqual(completed[0].output, completed[1].output);
  assert.equal(await fs.readFile(source, 'utf8'), 'original');
  const before = await fs.readdir(media);
  const copy = fs.copyFile;
  let attempts = 0;
  t.mock.method(fs, 'copyFile', async (...args) => {
    attempts++;
    if (attempts === 1) void request('cancel', { id: job.id });
    return copy(...args);
  });
  await request('start', job);
  assert.equal((await result()).status, 'cancelled');
  assert.equal(attempts, 1);
  assert.equal(events.filter(e => e.id === job.id && finish(e)).length, 1);
  assert.deepEqual(await fs.readdir(media), before);
});

test('converter localizes inaccessible picker locations and a removed result file', async t => {
  const { request, result, output, job, dialog } = await fixture(t);
  dialog.showOpenDialog = async () => ({ filePaths: [output] });
  const access = fs.access;
  t.mock.method(fs, 'access', async (directory, mode) => {
    if (directory !== output) return access(directory, mode);
    throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  });
  await assert.rejects(request('directory'), /没有访问权限/);
  await request('start', job);
  const completed = await result();
  await fs.unlink(completed.output);
  await assert.rejects(request('open', job), /找不到文件/);
});
