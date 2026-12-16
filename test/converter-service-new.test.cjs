'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { createConverterService, MEDIA, VIDEO, AUDIO } = require('../desktop/converter/service.cjs');
const { rawInput } = require('../desktop/converter/engine-input.cjs');
const { processScore } = require('../desktop/converter/scores.cjs');

async function setup(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-media-')));
  const services = [], picker = [], opened = [], states = [], received = new EventEmitter();
  const engine = {
    async probe({ input, raw }) {
      const ext = path.extname(input).slice(1);
      if (['pcm', 'yuv', 'vox'].includes(ext) && !raw) throw new Error('没有容器头。');
      if (input.includes('protected')) throw new Error('受保护的内容。');
      if (input.includes('invalid')) throw new Error('无法解码。');
      const audioOnly = !['mp4', 'yuv'].includes(ext);
      const duration = raw ? rawInput(raw, (await fs.stat(input)).size).duration : 5;
      return { audioOnly, duration, audioTracks: ext === 'yuv' ? [] : [{ index: 0 }] };
    },
    async convert({ output }) { await fs.writeFile(output, 'converter-output'); },
  };
  const dialog = { async showOpenDialog() {
    const folder = picker.shift();
    return { canceled: !folder, filePaths: folder ? [folder] : [] };
  } };
  const shell = { async openPath(file) { opened.push(file); return ''; } };
  const create = () => {
    const svc = createConverterService({
      userData: dir, engine, dialog, shell, getWindow: () => null,
      emit(event) {
        states.push(event);
        if (['cancelled', 'failed', 'completed'].includes(event.status)) received.emit(event.id, event);
      },
    });
    services.push(svc);
    return svc;
  };
  t.after(async () => {
    for (const svc of services) await svc.dispose();
    await fs.rm(dir, { force: true, recursive: true, maxRetries: 3 });
  });
  const file = async (name, bytes = 'input') => {
    const location = path.join(dir, name);
    await fs.writeFile(location, bytes);
    return location;
  };
  const svc = create();
  const job = (id, inputId, mode = 'video') =>
    ({ id, inputIds: [inputId], mode, options: { format: mode === 'audio' ? 'mp3' : 'mp4' } });
  const run = async (payload, action = 'start') => {
    const finished = once(received, payload.id, { signal: AbortSignal.timeout(15000) });
    await svc.request(action, payload);
    const [event] = await finished;
    assert.equal(event.status, 'completed', event.error);
    return event;
  };
  return { dir, engine, picker, opened, shell, states, create, svc, request: svc.request, file, run, job };
}

test('Finder offers are one-use capabilities, separate real audio/video and never traverse folders', async t => {
  const { dir, svc, request, file } = await setup(t);
  const paths = [await file('film.mp4'), await file('clear.ncm'), await file('sample.pcm'), dir,
    await file('protected.ncm'), await file('invalid.qmc0')];
  assert.equal(MEDIA.length, 128);
  assert.equal(new Set(MEDIA).size, 128);
  assert.equal(VIDEO.length, 50);
  assert.equal(AUDIO.length, 78);
  assert.ok(Object.isFrozen(MEDIA));
  assert.throws(() => svc.offerOpenFiles(['../relative.mp4']));
  assert.throws(() => svc.offerOpenFiles(Array(1001).fill(paths[0])));
  await assert.rejects(request('openFiles', { paths }), /失效/);
  const token = svc.offerOpenFiles(paths);
  paths.push(await file('late.mp4'));
  const first = request('openFiles', { token, paths });
  await assert.rejects(request('openFiles', { token }), /失效/);
  const { audio, video, raw, errors } = await first;
  assert.deepEqual(video.map(f => f.name), ['film.mp4']);
  assert.deepEqual(audio.map(f => f.name), ['clear.ncm']);
  assert.deepEqual(raw.map(f => f.type), ['pcm']);
  assert.equal(errors.length, 3);
  assert.equal(errors.filter(e => e.includes('受保护')).length, 2);
  assert.ok(!JSON.stringify([audio, video, raw, errors]).includes(dir));
  const stale = svc.offerOpenFiles(paths);
  await svc.dispose();
  await assert.rejects(request('openFiles', { token: stale }), /关闭/);
});

test('raw inputs retain their original kind and require a valid layout, even after failed attempts', async t => {
  const { request, file, engine, run, job } = await setup(t);
  const pcm = await file('hi.pcm', Buffer.alloc(88200));
  const vox = await file('adpcm.vox', Buffer.alloc(4000));
  const yuv = await file('film.yuv', Buffer.alloc(720000));
  const drop = (mode, ...paths) => request('import', { kind: 'drop', mode, paths });
  const { raw: [a, b] } = await drop('audio', pcm, vox);
  const { raw: [v] } = await drop('video', yuv);
  assert.match((await drop('video', pcm)).errors[0], /音频转换/);
  assert.match((await drop('audio', yuv)).errors[0], /不含音轨/);
  await assert.rejects(request('raw', { id: a.id, type: 'yuv', format: 'yuv420p' }), /PCM/);
  await assert.rejects(request('raw', { id: b.id, sampleRate: 48000 }), /VOX/);
  await assert.rejects(request('raw', { id: v.id, format: 'nv12', width: 161, height: 120, fps: 25 }), /宽高/);
  const layouts = [
    [a, { format: 's16le', channels: 1, sampleRate: 44100 }, 'audio'],
    [b, { format: 'oki', channels: 1, sampleRate: 8000 }, 'audio'],
    [v, { format: 'yuv420p', width: 160, height: 120, fps: 25 }, 'video'],
  ];
  for (const [item, layout, mode] of layouts) {
    const result = await request('raw', { id: item.id, ...layout, mode, path: pcm });
    const [input] = result.files;
    assert.equal(input.id, item.id);
    assert.equal(input.duration, 1);
    assert.deepEqual(input.raw, layout);
    await assert.rejects(request('raw', { id: item.id, ...layout }), /移除/);
    engine.convert = async ({ output, inputs }) => {
      assert.equal(path.basename(inputs[0].path), item.name);
      assert.deepEqual(inputs[0].raw, layout);
      await fs.writeFile(output, 'rendered');
    };
    await run(job('raw-' + item.type, item.id, mode));
  }
  const { raw: [cancelled] } = await drop('audio', pcm);
  await request('release', { inputIds: [cancelled.id] });
  await assert.rejects(request('raw', { id: cancelled.id, ...layouts[0][1] }), /移除/);
  const { raw: [edited] } = await drop('audio', pcm);
  await fs.appendFile(pcm, 'edited');
  await assert.rejects(request('raw', { id: edited.id, ...layouts[0][1] }), /更改/);
});

test('only picker-authorized folders can be chosen, persisted, removed or used for output', async t => {
  const { dir, picker, create, request, file, job, run } = await setup(t);
  const legacy = path.join(dir, '旧目录'), added = path.join(dir, '新目录');
  await fs.mkdir(legacy); await fs.mkdir(added);
  await file('converter-directory.json', JSON.stringify({ path: legacy }));
  const active = await request('lastDirectory');
  assert.equal(active.path, legacy);
  assert.equal(await request('addFolder', { path: added }), null);
  await assert.rejects(request('useFolder', { id: added, path: added }), /不可用/);
  picker.push(added, added);
  const [one, two] = await Promise.all([request('addFolder'), request('addFolder')]);
  assert.equal(one.id, two.id);
  assert.equal((await request('folders')).length, 2);
  assert.deepEqual(await request('lastDirectory'), active);
  const selected = await request('useFolder', { id: one.id, path: dir });
  assert.deepEqual(selected, { id: one.id, path: added });
  const { files: [input] } = await request('import', { kind: 'drop', mode: 'video', paths: [await file('video.mp4')] });
  const payload = { ...job('chosen', input.id), directoryId: one.id };
  const saved = await run(payload);
  assert.equal(path.dirname(saved.output), added);
  const fresh = create();
  const restored = await fresh.request('lastDirectory');
  assert.equal(restored.path, added);
  assert.notEqual(restored.id, one.id);
  await assert.rejects(fresh.request('useFolder', { id: one.id }), /不可用/);
  await request('removeFolder', { id: one.id });
  await assert.rejects(request('start', payload), /重新选择/);
  assert.equal(await request('lastDirectory'), null);
  const again = create();
  assert.equal(await again.request('lastDirectory'), null);
  assert.equal((await again.request('folders')).length, 1);
  assert.equal(await fs.readFile(saved.output, 'utf8'), 'converter-output');
  await fs.rmdir(legacy);
  assert.equal((await request('folders'))[0].available, false);
  await assert.rejects(request('useFolder', { id: active.id }), /不可用/);
});

test('one imported video can be converted, extracted, and previewed in parallel', async t => {
  const { request, file, svc, opened, run, job } = await setup(t);
  const source = await file('clip.mp4');
  const { files: [input] } = await request('import', { kind: 'drop', mode: 'video', paths: [source] });
  const [video, audio, preview] = await Promise.all([
    run(job('video', input.id)), run(job('audio', input.id, 'audio')), run(job('preview', input.id, 'audio'), 'preview'),
  ]);
  assert.equal(path.extname(video.output), '.mp4');
  assert.equal(path.extname(audio.output), '.mp3');
  assert.equal(preview.mime, 'audio/mpeg');
  assert.deepEqual(opened, []);
  const open = () => request('openPreview', { id: preview.id, path: source, preview: Buffer.from('override') });
  await Promise.all([open(), open()]);
  await open();
  assert.equal(opened.length, 2);
  assert.equal(opened[0], opened[1]);
  assert.equal(path.extname(opened[0]), '.mp3');
  assert.deepEqual(await fs.readFile(opened[0]), preview.preview);
  await request('forget', { id: preview.id });
  await assert.rejects(open(), /失效/);
  await svc.dispose();
  await assert.rejects(fs.stat(path.dirname(opened[0])), { code: 'ENOENT' });
  assert.equal(await fs.readFile(source, 'utf8'), 'input');
});

test('external preview cleans up on launch failure and never opens or removes a replacement', async t => {
  const { request, file, svc, shell, run, job } = await setup(t);
  const { files: [input] } = await request('import', { kind: 'drop', mode: 'video', paths: [await file('film.mp4')] });
  const { id } = await run(job('watch', input.id), 'preview');
  const open = () => request('openPreview', { id });
  let first, replacement;
  shell.openPath = async f => { first = f; return 'failed'; };
  await assert.rejects(open(), /播放器/);
  await assert.rejects(fs.stat(path.dirname(first)), { code: 'ENOENT' });
  shell.openPath = async f => { replacement = f; return ''; };
  await open();
  await fs.unlink(replacement);
  await fs.writeFile(replacement, 'replacement');
  t.after(async () => { await fs.unlink(replacement); await fs.rmdir(path.dirname(replacement)); });
  shell.openPath = async () => assert.fail('replaced file must never be launched');
  await assert.rejects(open(), /更改/);
  await svc.dispose();
  assert.equal(await fs.readFile(replacement, 'utf8'), 'replacement');
});

test('remove stops pending and running tasks, preserving the source and allowing a retry', async t => {
  const { dir, request, file, engine, svc, states, run, job } = await setup(t);
  const source = await file('clip.mp4');
  const { files: [input] } = await request('import', { kind: 'drop', mode: 'video', paths: [source] });
  const oldConvert = engine.convert;
  let started;
  const running = new Promise(resolve => { started = resolve; });
  engine.convert = async ({ signal, output }) => {
    await fs.writeFile(output, 'partial');
    started();
    await once(signal, 'abort');
    signal.throwIfAborted();
  };
  await request('start', job('current', input.id));
  await request('start', job('queued', input.id));
  await running;
  assert.equal(svc.hasActive(), true);
  await request('remove', { id: 'queued' });
  await request('remove', { id: 'current' });
  assert.equal(svc.hasActive(), false);
  assert.equal(states.filter(s => s.status === 'cancelled').length, 2);
  assert.deepEqual(await fs.readdir(dir), ['clip.mp4']);
  engine.convert = oldConvert;
  const { output } = await run(job('current', input.id));
  await request('remove', { id: 'current' });
  await assert.rejects(request('open', { id: 'current' }), /未找到/);
  assert.equal(await fs.readFile(output, 'utf8'), 'converter-output');
  assert.equal(await fs.readFile(source, 'utf8'), 'input');
});

test('preserveTime copies modification and macOS creation dates without changing the source', async t => {
  const { request, file, run, job } = await setup(t);
  const source = await file("视频 '[2025], %.mp4");
  const future = new Date(Date.now() + 10000);
  await fs.utimes(source, future, future);
  const original = await fs.stat(source);
  const { files: [input] } = await request('import', { kind: 'drop', mode: 'video', paths: [source] });
  const result = await run({ ...job('timed', input.id), preserveTime: true });
  assert.equal(result.warning, '');
  const copy = await fs.stat(result.output);
  assert.ok(Math.abs(copy.mtimeMs - original.mtimeMs) < 10);
  if (process.platform === 'darwin') assert.ok(Math.abs(copy.birthtimeMs - original.birthtimeMs) < 10);
  assert.equal((await fs.stat(source)).mtimeMs, original.mtimeMs);
});

test('MIDI synthesis runs in a worker, yields real PCM, honors cancellation and rejects invalid scores', async t => {
  const { request, file, engine, run, job } = await setup(t);
  const note = Buffer.from('4d546864000000060000000101e04d54726b0000001000c00000903c608360803c0000ff2f00', 'hex');
  const input = await file('synth.mid', note);
  const bad = await file('broken.midi', note.subarray(0, 15));
  const { files: [track], errors } = await request('import', { kind: 'drop', mode: 'audio', paths: [input, bad] });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /MIDI/);
  assert.equal(track.synthesis, 'midi');
  assert.equal(track.duration, 0.75);
  engine.convert = async ({ inputs, output }) => {
    const wave = await fs.readFile(inputs[0].path);
    assert.equal(wave.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wave.readUInt32LE(24), 44100);
    assert.equal(wave.readUInt32LE(40), 44100 * 4 * track.duration);
    assert.ok(wave.subarray(44).some(byte => byte > 0));
    await fs.writeFile(output, 'rendered');
  };
  await run(job('synthesize', track.id, 'audio'));
  const controller = new AbortController();
  const synth = processScore({ input, type: 'midi', signal: controller.signal });
  controller.abort();
  await assert.rejects(synth, { name: 'AbortError' });
  assert.deepEqual(await fs.readFile(input), note);
});

test('XM reader decodes a tracker pattern and its embedded sample without external instruments', async t => {
  const { file, dir } = await setup(t);
  // Minimal FastTracker 2 module. One 8-row pattern with one forward-looped instrument.
  const module = Buffer.alloc(716);
  module.write('Extended Module: ');
  module.write('Local test', 17);
  module[37] = 26;
  module.write('Tracker', 38);
  module.writeUInt16LE(0x0104, 58);
  module.writeUInt32LE(276, 60);
  [1, 0, 4, 1, 1, 1, 6, 125].forEach((value, i) => module.writeUInt16LE(value, 64 + 2 * i));
  module.writeUInt32LE(9, 336);
  module.writeUInt16LE(8, 341);
  module.writeUInt16LE(36, 343);
  module.set([49, 1, 0, 0, 0], 345);
  module.fill(128, 350, 381);
  module.writeUInt32LE(263, 381);
  module.writeUInt16LE(1, 408);
  module.writeUInt32LE(40, 410);
  module.writeUInt32LE(32, 644);
  module.writeUInt32LE(32, 652);
  module.set([64, 0, 1, 128], 656);
  module[684] = 36;
  module[700] = 184;
  const input = await file('instrument.xm', module);
  const output = path.join(dir, 'synth.wav');
  const params = { input, type: 'xm', signal: new AbortController().signal };
  const info = await processScore(params);
  assert.equal(info.synthesis, 'xm');
  assert.equal(info.duration, 0.96);
  await processScore({ ...params, output });
  const rendered = await fs.readFile(output);
  assert.equal(rendered.length, 44 + Math.round(44100 * info.duration) * 4);
  assert.ok(rendered.subarray(44).some(byte => byte !== 0));
});

test('protected media cannot be reinterpreted as raw bytes or a proprietary alias', async t => {
  const { dir } = await setup(t);
  const win = process.platform === 'win32';
  const ffmpeg = process.env.BRCLIO_PACKAGED_FFMPEG || path.join(__dirname, '..', 'runtime',
    (win ? 'win-' : 'mac-') + process.arch, 'youtube-tools', win ? 'ffmpeg.exe' : 'ffmpeg');
  if (!process.env.BRCLIO_PACKAGED_FFMPEG && (!['win32', 'darwin'].includes(process.platform) ||
      !require('node:fs').existsSync(ffmpeg))) {
    return t.skip('Bundled desktop FFmpeg required.');
  }
  // Only our own synthesized test tone, no commercial recordings or third-party keys.
  const input = path.join(dir, 'protected.mp4');
  require('node:child_process').execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-n',
    '-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac', '-encryption_scheme', 'cenc-aes-ctr',
    '-encryption_key', '12'.repeat(16), '-encryption_kid', 'ab'.repeat(16), input],
  { windowsHide: true, timeout: 30000 });
  const paths = [input, path.join(dir, 'renamed.pcm'), path.join(dir, 'renamed.ncm')];
  for (const alias of paths.slice(1)) await fs.copyFile(input, alias);
  const svc = createConverterService({ userData: dir, ffmpeg });
  t.after(() => svc.dispose());
  const response = await svc.request('import', { mode: 'audio', kind: 'drop', paths });
  assert.deepEqual(response.files, []);
  assert.equal(response.raw, undefined);
  assert.equal(response.errors.length, 3);
  for (const reason of response.errors) assert.match(reason, /受保护/);
});
