'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { probe, convert } = require('../desktop/converter/engine.cjs');
const { rawInput, protectedMovie } = require('../desktop/converter/engine-input.cjs');

const bundled = process.env.BRCLIO_PACKAGED_FFMPEG;
const win = process.platform === 'win32';
const ffmpeg = bundled === undefined
  ? path.join(__dirname, '..', 'runtime', (win ? 'win-' : 'mac-') + process.arch, 'youtube-tools', win ? 'ffmpeg.exe' : 'ffmpeg')
  : path.resolve(bundled);

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-codec-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return name => path.join(dir, name);
}

test('incompatible WebM tracks and extreme settings fail before opening any files', async () => {
  const sample = { width: 640, height: 360, size: 1000000, duration: 5, fps: 25,
    audioTracks: [{ index: 1, sampleRate: 48000, channels: 2 }, { index: 2, sampleRate: 8000, channels: 1 }] };
  const invalid = (options, mode = 'video') => convert({ inputs: [sample], mode, options,
    output: path.resolve('never-created.mp4'), ffmpeg: path.resolve('never-invoked') });
  for (const config of [
    { audioCodec: 'libvorbis', audioBitrate: 32 },
    { audioCodec: 'libvorbis', audioBitrate: 128, audioTrack: 'all' },
    { audioCodec: 'libvorbis', audioBitrate: 48, audioTrack: 2 },
    { audioCodec: 'libvorbis', audioBitrate: 256, channels: 1 },
    { audioCodec: 'libvorbis', audioBitrate: 64, sampleRate: 96000 },
    { audioCodec: 'libopus', audioBitrate: 320, channels: 1 },
    { audioCodec: 'libopus', audioBitrate: 320, audioTrack: 2 }
  ]) await assert.rejects(invalid({ format: 'webm', ...config }), /码率|kbps/);
  for (const config of [{ width: 1 }, { fps: 0.01 }, { width: 16384, height: 16384 },
    { videoBitrate: 1 }, { videoBitrate: 1000000 }, { qualityLevel: 101 }]) {
    await assert.rejects(invalid(config), /画面|帧率|码率|尺寸|画质|参数/);
  }
  for (const config of [
    { compression: 'size', targetMB: 0.01 }, { compression: 'size', targetMB: 10000000 },
    { compression: 'percent', percent: 1 }, { compression: 'percent', percent: 50, videoBitrate: 800 }
  ]) await assert.rejects(invalid(config, 'compress'), /目标|码率/);
});

test('raw layouts reject malformed data and arbitrary demuxers', () => {
  for (const format of ['concat', 'hls', 'file', '__proto__', 'constructor', ['s16le']]) {
    assert.throws(() => rawInput({ format, channels: 1, sampleRate: 48000 }, 48000), /格式/);
  }
  const yuv = { format: 'yuv420p', width: 160, height: 120, fps: 25 };
  for (const options of [{ width: 161 }, { height: 119 }, { fps: 0 }, { fps: Infinity }]) {
    assert.throws(() => rawInput({ ...yuv, ...options }, 720000), /原始视频/);
  }
  assert.throws(() => rawInput(yuv, 719999), /长度/);
  assert.throws(() => rawInput({ format: 's24le', channels: 2, sampleRate: 44100 }, 7), /长度/);
  assert.throws(() => rawInput({ format: 'oki', channels: 2, sampleRate: 8000 }, 4000), /原始音频/);
});

test('MP4 encryption markers are read from track descriptions, not payload or filenames', async t => {
  const file = await workspace(t);
  const name = file('encrypted encv.mp4');
  function box(type, ...parts) {
    const content = Buffer.concat(parts);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(content.length + 8);
    header.write(type, 4);
    return Buffer.concat([header, content]);
  }
  for (const codec of ['avc1', 'encv', 'enca']) {
    const entries = Buffer.alloc(8);
    entries.writeUInt32BE(1, 4);
    let track = box('stsd', entries, box(codec));
    for (const type of ['stbl', 'minf', 'mdia', 'trak', 'moov']) track = box(type, track);
    const body = Buffer.concat([box('mdat', Buffer.from('encv enca sinf')), track]);
    await fs.writeFile(name, body);
    assert.equal(await protectedMovie(name, body.length), codec !== 'avc1');
  }
});

test('packaged converter fixes preserve duration, aspect, distinct VP8 quality and size bounds', {
  skip: bundled === undefined && (!['darwin', 'win32'].includes(process.platform) || !existsSync(ffmpeg)) &&
    'Run npm run prepare:youtube to install the desktop FFmpeg.'
}, async t => {
  const file = await workspace(t);
  const invoke = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-xerror', ...args],
    { stdio: 'pipe', timeout: 30000, windowsHide: true });
  const inspect = async (input, raw) => ({ path: input, ...await probe({ ffmpeg, input, raw }) });
  const source = file('source.mp4');
  invoke('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=2', '-f', 'lavfi', '-i', 'sine=d=2',
    '-c:v', 'libx264', '-crf', '12', '-c:a', 'aac', source);
  const sample = await inspect(source);
  const original = await fs.readFile(source);
  let index = 0;
  async function render(mode, input, options) {
    const output = file('export-' + (++index) + '.' + options.format);
    const progress = [];
    await convert({ ffmpeg, inputs: [input], mode, options, output, onProgress: v => progress.push(v) });
    assert.equal(progress.at(-1), 1);
    assert.ok(progress.every((v, i) => v > 0 && v <= 1 && (!i || v >= progress[i - 1])));
    invoke('-i', output, '-map', '0:v?', '-map', '0:a?', '-f', 'null', '-');
    return inspect(output);
  }

  await t.test('headers without duration and raw PCM, OKI and YUV layouts', async () => {
    const h264 = file('raw.h264');
    invoke('-i', source, '-an', '-c:v', 'copy', '-f', 'h264', h264);
    assert.equal((await inspect(h264)).duration, 2);
    for (const [name, raw, size] of [
      ['pcm', { format: 's16le', sampleRate: 44100, channels: 1 }, 88200],
      ['vox', { format: 'oki', sampleRate: 8000, channels: 1 }, 4000],
      ['yuv', { format: 'yuv420p', width: 160, height: 120, fps: 25 }, 720000]
    ]) {
      const input = file('raw.' + name);
      await fs.writeFile(input, Buffer.alloc(size));
      const info = await inspect(input, raw);
      assert.equal(info.duration, 1);
      const out = await render(info.audioOnly ? 'audio' : 'video', info, { format: info.audioOnly ? 'wav' : 'mp4' });
      assert.equal(out.duration, 1);
    }
  });

  await t.test('original DV display ratio and square-pixel resized output', async () => {
    const dv = file('wide-pixels.dv');
    invoke('-f', 'lavfi', '-i', 'testsrc2=s=720x576:r=25:d=0.4', '-vf', 'setsar=16/15',
      '-threads:v', '1', '-c:v', 'dvvideo', dv);
    const sourceDV = await inspect(dv);
    assert.equal(sourceDV.sampleAspectRatio, 16 / 15);
    const out = await render('video', sourceDV, { format: 'mp4', profile: 'main' });
    assert.deepEqual([out.width, out.height, out.sampleAspectRatio], [720, 576, 16 / 15]);
    const scaled = await render('video', sourceDV, { format: 'mp4', height: 240 });
    assert.deepEqual([scaled.width, scaled.height, scaled.sampleAspectRatio], [320, 240, 1]);
  });

  await t.test('VP8 quality changes the video itself, and FLV retains 48 kHz MP3 packets', async () => {
    const sizes = [];
    for (const quality of ['low', 'medium', 'high']) {
      const out = await render('video', sample, { format: 'webm', videoCodec: 'libvpx', audioTrack: 'none', quality });
      assert.equal(out.videoCodec, 'vp8');
      sizes.push(out.size);
    }
    assert.ok(sizes[0] < sizes[1] && sizes[1] < sizes[2], sizes.join(', '));
    const flv = await render('video', sample, { format: 'flv', audioCodec: 'libmp3lame', sampleRate: 48000, channels: 2 });
    assert.equal(flv.audioTracks[0].sampleRate, 48000);
    assert.equal(flv.audioCodec, 'mp3');
  });

  await t.test('Xvid accepts all AVI audio encoders and preserves frame timestamps', async () => {
    for (const [audioCodec, expected] of [['libmp3lame', 'mp3'], ['ac3', 'ac3'], ['pcm_s16le', 'pcm_s16le']]) {
      const output = await render('video', sample, {
        format: 'avi', videoCodec: 'libxvid', audioCodec, sampleRate: 48000, channels: 2, fps: 24
      });
      assert.equal(output.audioCodec, expected);
      assert.equal(output.videoCodec, 'mpeg4');
      assert.equal(output.audioTracks[0].sampleRate, 48000);
      const frames = invoke('-i', output.path, '-map', '0:v:0', '-vf', 'scale=2:2',
        '-fps_mode', 'passthrough', '-f', 'framehash', '-').toString().split(/\r?\n/);
      const pts = frames.filter(s => s.startsWith('0,')).map(s => Number(s.split(',')[2]));
      assert.deepEqual(pts, Array.from({ length: 48 }, (_, i) => i), audioCodec);
    }
    const controller = new AbortController();
    // Cancel after frames have actually flowed through the pipe. A timer can
    // cancel before launch and miss a producer paused by backpressure.
    await assert.rejects(convert({ ffmpeg, output: file('cancel.avi'), mode: 'video', inputs: [sample],
      options: { format: 'avi', videoCodec: 'libxvid', width: 1280, fps: 60 },
      signal: controller.signal, onProgress: () => controller.abort()
    }), { name: 'AbortError' });
  });

  await t.test('target size and percentage cap the final file without cutting the timeline', async () => {
    for (const compression of ['size', 'percent']) {
      const out = await render('compress', sample, { format: 'mp4', compression, targetMB: 0.08, percent: 50 });
      assert.ok(out.size <= (compression === 'size' ? 0.08 * 1048576 : sample.size / 2));
      assert.ok(Math.abs(out.duration - sample.duration) < 0.05);
    }
    const subtitlePath = file('large.srt');
    await fs.writeFile(subtitlePath, '1\n00:00:00,000 --> 00:00:01,800\n' + 'A'.repeat(40000) + '\n\n');
    const output = file('impossible.mkv');
    const options = { format: 'mkv', compression: 'size', targetMB: 0.02, audioTrack: 'none',
      subtitleTrack: 'external', subtitlePath };
    const progress = [];
    await assert.rejects(convert({ ffmpeg, inputs: [sample], mode: 'compress', options, output,
      onProgress: v => progress.push(v) }), /目标大小/);
    assert.equal(existsSync(output), false);
    assert.ok(!progress.includes(1));
    assert.deepEqual(await fs.readFile(source), original);
    assert.ok(!(await fs.readdir(path.dirname(output))).some(name => name.startsWith('.brclio-size-')));
  });
});
