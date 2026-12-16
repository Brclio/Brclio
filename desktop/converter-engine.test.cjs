'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { convert, probe } = require('./converter/engine.cjs');
const { audioFormats, videoFormats } = require('../web/converter-options.js');

const platform = process.platform === 'win32' ? 'win' : 'mac';
const packaged = process.env.BRCLIO_PACKAGED_FFMPEG;
const ffmpeg = packaged === undefined
  ? path.join(__dirname, '..', 'runtime', platform + '-' + process.arch, 'youtube-tools', platform === 'win' ? 'ffmpeg.exe' : 'ffmpeg')
  : path.resolve(packaged);

test('converter rejects non-local paths, invalid settings, and pre-cancelled jobs before spawning', async () => {
  await assert.rejects(probe({ ffmpeg, input: 'https://invalid.example/movie.mp4' }), /本机文件/);
  const output = path.join(os.tmpdir(), 'invalid.mp4');
  const job = { ffmpeg, inputs: [{ path: path.join(os.tmpdir(), 'source.mp4') }], output, mode: 'video' };
  for (const options of [{ format: 'mp3' }, { videoCodec: 'copy' }, { audioCodec: 'unexpected' },
    { width: '-1;movie=other.mp4' }, { fps: Infinity }, { channels: 50 }, { quality: 'constructor' }]) {
    await assert.rejects(convert({ ...job, options }), /格式|兼容|参数|画质/);
  }
  await assert.rejects(convert({ ...job, output: job.inputs[0].path }), /输出路径/);
  await assert.rejects(convert({ ...job, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

const installed = ['darwin', 'win32'].includes(process.platform) && existsSync(ffmpeg);
test('desktop converter exercises the bundled FFmpeg without ffprobe', {
  skip: packaged === undefined && !installed && 'Run npm run prepare:youtube on a supported desktop to install the bundled runtime.'
}, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-media-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const file = name => path.join(directory, name);
  const generate = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', ...args], {
    stdio: 'pipe', windowsHide: true, timeout: 30000,
  });
  const inspect = async input => ({ ...await probe({ ffmpeg, input }), path: input });
  const subtitlePath = file("外部 [文本], '字幕'.srt");
  await fs.writeFile(subtitlePath, '1\n00:00:00,000 --> 00:00:01,000\nHello\n\n');
  const input = file("样本 'A' [test].mp4");
  generate('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2',
    '-i', subtitlePath, '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s',
    '-metadata', 'artist=Brclio', '-metadata:s:a:1', 'language=zho', '-c:v', 'libx264', '-crf', '12',
    '-c:a', 'aac', '-c:s', 'mov_text', input);
  const sample = await inspect(input);
  const original = await fs.readFile(input);
  let serial = 0;
  async function exportFile(mode, options, inputs = [sample], previewSeconds = 0) {
    const extension = previewSeconds ? (mode === 'audio' ? 'mp3' : 'mp4') : options.format;
    const output = file('export-' + ++serial + '.' + extension);
    const progress = [];
    await convert({ ffmpeg, inputs, output, mode, options, previewSeconds, onProgress: value => progress.push(value) });
    assert.equal(progress.at(-1), 1);
    assert.ok(progress.every((value, i) => value > 0 && value <= 1 && (!i || value >= progress[i - 1])));
    return inspect(output);
  }

  await t.test('reports real streams, language and display orientation', async () => {
    assert.equal(sample.artist, 'Brclio');
    assert.equal(sample.size, original.length);
    assert.equal(sample.duration, 2);
    assert.equal(sample.videoCodec, 'h264');
    assert.equal(sample.fps, 24);
    assert.deepEqual(sample.audioTracks.map(track => track.index), [1, 2]);
    assert.equal(sample.audioTracks[1].language, 'zho');
    assert.equal(sample.subtitleTracks[0].index, 3);
    const rotated = file('rotated.mp4');
    generate('-display_rotation', '90', '-i', input, '-c', 'copy', rotated);
    const phone = await inspect(rotated);
    assert.deepEqual([phone.width, phone.height], [180, 320]);
    const scaled = await exportFile('video', { format: 'mp4', width: 90, audioTrack: 'none' }, [phone]);
    assert.deepEqual([scaled.width, scaled.height, scaled.audioTracks.length], [90, 160, 0]);
  });

  await t.test('exports every video container with playable video and audio', async () => {
    for (const format of Object.keys(videoFormats)) {
      const result = await exportFile('video', { format, width: 160, fps: 12 });
      assert.deepEqual([result.width, result.height, result.audioTracks.length], [160, 90, 1], format);
      assert.ok(Math.abs(result.duration - 2) < 0.25, format);
      generate('-i', result.path, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-');
    }
  });

  await t.test('AVI starts at timestamp zero and keeps every frame in sequence with MP3 audio', async () => {
    for (const videoCodec of ['mpeg4', 'libx264']) {
      for (const fps of [24, 30]) {
        const result = await exportFile('video', { format: 'avi', videoCodec, fps });
        const frames = generate('-i', result.path, '-map', '0:v:0', '-vf', 'scale=2:2',
          '-fps_mode', 'passthrough', '-f', 'framehash', '-').toString().split(/\r?\n/);
        const timestamps = frames.filter(line => line.startsWith('0,')).map(line => Number(line.split(',')[2]));
        assert.deepEqual(timestamps, Array.from({ length: fps * 2 }, (_, i) => i), videoCodec + ' ' + fps);
      }
    }
  });

  await t.test('extracts an audio stream into all audio containers and converts audio-only files', async () => {
    let wav;
    for (const format of Object.keys(audioFormats)) {
      const result = await exportFile('audio', { format, audioTrack: 2, channels: 2, sampleRate: 48000 });
      assert.ok(result.audioOnly, format);
      assert.equal(result.audioTracks.length, 1, format);
      assert.equal(result.audioTracks[0].sampleRate, 48000, format);
      assert.equal(result.audioTracks[0].channels, 2, format);
      if (format === 'wav') wav = result;
    }
    const converted = await exportFile('audio', { format: 'flac', channels: 1 }, [wav]);
    assert.equal(converted.audioCodec, 'flac');
    assert.equal(converted.audioTracks[0].channels, 1);
    await assert.rejects(exportFile('video', { format: 'mp4' }, [wav]), /视频轨道/);
  });

  await t.test('raw AAC duration includes an initially silent section without extrapolating its bitrate', async () => {
    const filePath = file('quiet-start.aac');
    generate('-f', 'lavfi', '-i', "aevalsrc='if(gt(t,4),0.5*sin(2*PI*440*t),0)':s=44100:d=9",
      '-c:a', 'aac', '-b:a', '128k', filePath);
    const info = await inspect(filePath);
    assert.ok(Math.abs(info.duration - 9) < 0.06);
    assert.ok(info.bitrate > 40 && info.bitrate < 100);
  });

  await t.test('burns a chosen caption into MKV and keeps the all-tracks option switchable', async () => {
    const black = file('black.mkv');
    generate('-f', 'lavfi', '-i', 'color=black:s=640x360:r=24:d=2', '-i', subtitlePath,
      '-map', '0:v', '-map', '1:s', '-c:v', 'libx264', '-c:s', 'srt', black);
    const source = await inspect(black);
    const config = { format: 'mkv', subtitleMode: 'burn', subtitlePath };
    for (const subtitleTrack of [1, 'external']) {
      const output = await exportFile('video', { ...config, subtitleTrack }, [source]);
      assert.equal(output.subtitleTracks.length, 0);
      const bright = at => generate('-ss', at, '-i', output.path, '-frames:v', '1', '-pix_fmt', 'gray',
        '-f', 'rawvideo', '-').some(byte => byte > 100);
      assert.equal(bright('0.5'), true);
      assert.equal(bright('1.5'), false);
    }
    const all = await exportFile('video', { ...config, subtitleTrack: 'all' }, [source]);
    assert.equal(all.subtitleTracks.length, 1);
  });

  await t.test('preserves all audio tracks and supports embedded and external subtitles', async () => {
    const all = await exportFile('video', { format: 'mkv', audioTrack: 'all', subtitleTrack: 'all' });
    assert.equal(all.audioTracks.length, 2);
    assert.equal(all.subtitleTracks.length, 1);
    const selected = await exportFile('video', { format: 'mp4', audioTrack: 2, subtitleTrack: 'external', subtitlePath });
    assert.equal(selected.audioTracks[0].language, 'zho');
    assert.equal(selected.subtitleTracks[0].codec, 'mov_text');
    const burn = await exportFile('video', { format: 'avi', subtitleTrack: 3 });
    assert.equal(burn.subtitleTracks.length, 0);
    await assert.rejects(exportFile('audio', { format: 'mp3', audioTrack: 0 }), /轨道/);
  });

  await t.test('previews use the selected encoder then return playable, bounded MP4 or MP3', async () => {
    const video = await exportFile('video', { format: 'webm', subtitleTrack: 'external', subtitlePath }, [sample], 0.5);
    assert.equal(video.videoCodec, 'h264');
    assert.equal(video.audioCodec, 'aac');
    assert.ok(Math.abs(video.duration - 0.5) < 0.1);
    const audio = await exportFile('audio', { format: 'flac' }, [sample], 0.5);
    assert.equal(audio.audioCodec, 'mp3');
    assert.ok(Math.abs(audio.duration - 0.5) < 0.1);
  });

  await t.test('compresses with H.264 and H.265 and uses both passes for target size or percentage', async () => {
    for (const [compression, videoCodec] of [['percent', 'libx264'], ['size', 'libx265']]) {
      const result = await exportFile('compress', { format: 'mp4', compression, videoCodec,
        audioTrack: 'none', percent: 50, targetMB: 0.06 });
      assert.ok(result.size < sample.size);
      assert.equal(result.videoCodec, videoCodec === 'libx264' ? 'h264' : 'hevc');
      assert.ok(Math.abs(result.duration - sample.duration) < 0.05);
    }
  });

  await t.test('merges different sizes, orientations and rates in order, padding a silent clip', async () => {
    const silentFile = file('portrait.mp4');
    generate('-f', 'lavfi', '-i', 'color=red:size=128x240:rate=15:duration=1', '-c:v', 'libx264', silentFile);
    const silent = await inspect(silentFile);
    const result = await exportFile('merge', { format: 'mp4' }, [silent, sample]);
    assert.deepEqual([result.width, result.height], [128, 240]);
    assert.ok(Math.abs(result.duration - 3) < 0.1);
    const amplitudes = ['0.2', '1.2'].map(seconds => generate('-ss', seconds, '-i', result.path, '-t', '0.3',
      '-map', '0:a', '-f', 's16le', '-').some(byte => byte !== 0));
    assert.deepEqual(amplitudes, [false, true]);
    await assert.rejects(exportFile('audio', { format: 'mp3' }, [silent]), /音轨/);
  });

  await t.test('merge preserves delayed audio and delayed video relative to their own clips', async () => {
    const clips = [];
    // In both clips a white flash and tone coincide at one second. Only the
    // stored track start times differ. Resetting both to zero loses 600 ms.
    for (const audioDelay of [true, false]) {
      const source = file(audioDelay ? 'late-audio.mkv' : 'late-video.mkv');
      const offset = ['-itsoffset', '0.6'];
      const visual = audioDelay ? '1,1.1' : '0.4,0.5';
      const sound = audioDelay ? '0.4,0.5' : '1,1.1';
      generate(...(audioDelay ? [] : offset), '-f', 'lavfi', '-i',
        'color=black:s=96x64:r=25:d=' + (audioDelay ? 2 : 1.4) +
          ",drawbox=t=fill:color=white:enable='between(t," + visual + ")'",
        ...(audioDelay ? offset : []), '-f', 'lavfi', '-i',
        "aevalsrc='if(between(t," + sound + "),0.6*sin(2*PI*880*t),0)':s=48000:d=" + (audioDelay ? 1.4 : 2),
        '-fps_mode', 'passthrough', '-c:v', 'libx264', '-c:a', 'pcm_s16le', source);
      clips.push(await inspect(source));
    }
    const result = await exportFile('merge', { format: 'mp4' }, clips);
    const pixels = generate('-i', result.path, '-vf', 'scale=1:1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-');
    const pcm = generate('-i', result.path, '-ac', '1', '-ar', '8000', '-f', 's16le', '-');
    assert.equal(pixels.length, 100);
    for (const start of [0, 2]) {
      const flash = pixels.subarray(start * 25, (start + 2) * 25).findIndex(value => value > 128) / 25;
      let tone = 0;
      while (tone < 16000 && Math.abs(pcm.readInt16LE((start * 8000 + tone) * 2)) < 1000) tone++;
      assert.equal(flash, 1);
      assert.ok(Math.abs(flash - tone / 8000) < 0.01);
    }
  });

  await t.test('rejects a renamed playlist and malformed file, honors cancellation, and avoids overwrites', async () => {
    const list = file('list.mp4');
    await fs.writeFile(list, 'ffconcat version 1.0\nfile portrait.mp4\n');
    await assert.rejects(inspect(list));
    await fs.writeFile(list, 'not media');
    await assert.rejects(inspect(list));
    await assert.rejects(convert({ ffmpeg, inputs: [sample], mode: 'video', output: list }), /已存在/);
    assert.equal(await fs.readFile(list, 'utf8'), 'not media');
    const ac = new AbortController();
    const pending = convert({ ffmpeg, inputs: [sample], mode: 'video', output: file('cancel.mp4'),
      options: { width: 1280 }, signal: ac.signal });
    const timer = setTimeout(() => ac.abort(), 10);
    try { await assert.rejects(pending, { name: 'AbortError' }); }
    finally { clearTimeout(timer); }
    assert.deepEqual(await fs.readFile(input), original);
  });
});
