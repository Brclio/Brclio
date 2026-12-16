'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  videoFormats, audioFormats, defaults, dimensions, bitrate, audioBitrate, estimate, describe, template, reusable
} = require('../web/converter-options.js');

const source = {
  width: 1920, height: 1080, duration: 60, size: 20 * 1024 * 1024, fps: 30,
  audioTracks: [{ index: 1, sampleRate: 48000, channels: 2 }, { index: 2, sampleRate: 44100, channels: 1 }]
};

test('each output format has a compatible default for each mode', () => {
  assert.deepEqual(Object.keys(videoFormats), ['mp4', 'mkv', 'mov', 'm4v', 'avi', 'wmv', 'webm', 'flv', 'ts']);
  assert.deepEqual(Object.keys(audioFormats), ['mp3', 'm4a', 'wav', 'aiff', 'flac', 'ac3', 'aac']);
  for (const mode of ['video', 'compress', 'merge', 'audio']) {
    for (const [format, codecs] of Object.entries(mode === 'audio' ? audioFormats : videoFormats)) {
      const values = defaults(mode, format);
      assert.equal(values.audioCodec, codecs.audio[0]);
      if (mode !== 'audio') assert.equal(values.videoCodec, codecs.video[0]);
      assert.ok(describe(mode, values).startsWith(format.toUpperCase()));
    }
  }
  assert.equal(defaults('audio', 'webm').format, 'mp3');
  assert.equal(defaults('video', '__proto__').format, 'mp4');
  assert.equal(videoFormats.mp4.video.includes('hevc_videotoolbox'), process.platform === 'darwin');
});

test('automatic resolution reduction handles rotation, odd sizes and custom canvas settings', () => {
  const settings = { ...defaults('compress'), compression: 'resolution' };
  const size = (input, options) => dimensions('compress', { ...settings, ...options }, input);
  assert.deepEqual(size(source), { width: 1280, height: 720 });
  assert.deepEqual(size({ width: 1080, height: 1920 }), { width: 720, height: 1280 });
  assert.deepEqual(size({ width: 160, height: 90 }), { width: 160, height: 90 });
  assert.deepEqual(size(source, { width: 1080 }), { width: 1080, height: 608 });
  assert.deepEqual(size(source, { height: 144 }), { width: 256, height: 144 });
  assert.deepEqual(size(source, { width: 521, height: 721 }), { width: 522, height: 722 });
  assert.deepEqual(dimensions('video', settings, source), { width: 1920, height: 1080 });
});

test('compression budgets include selected audio streams and predict the same target as the encoder', () => {
  const opts = { ...defaults('compress'), compression: 'percent', percent: 45 };
  const first = bitrate('compress', opts, [source]);
  assert.equal(bitrate('compress', { ...opts, audioTrack: 'all' }, [source]), first - 128);
  assert.equal(bitrate('compress', { ...opts, audioTrack: 'none' }, [source]), first + 128);
  assert.equal(bitrate('compress', { ...opts, videoBitrate: 760 }, [source]), 760);
  const percentSize = estimate('compress', opts, [source]);
  assert.ok(Math.abs(percentSize / source.size - 0.45) < 0.001);
  assert.equal(estimate('compress', { ...opts, compression: 'size', targetMB: 9 }, [source]), percentSize);
  assert.equal(bitrate('compress', { ...opts, compression: 'size', targetMB: 0.01 }, [source]), 32);
  assert.equal(estimate('compress', opts, [{ ...source, duration: 0 }]), 0);
  assert.equal(estimate('video', opts, []), 0);
  const reduced = estimate('compress', { ...opts, compression: 'resolution' }, [source]);
  assert.ok(reduced < source.size && reduced > 0);
});

test('audio estimates distinguish lossless, lossy, selected tracks and custom parameters', () => {
  const mp3 = defaults('audio');
  const wav = defaults('audio', 'wav');
  assert.equal(estimate('audio', { ...mp3, audioBitrate: 320 }, [source]), 320 * 125 * 60);
  assert.equal(estimate('audio', wav, [source]), 48000 * 2 * 2 * 60);
  assert.equal(estimate('audio', { ...wav, audioTrack: 2 }, [source]), 44100 * 2 * 60);
  assert.equal(estimate('audio', { ...wav, sampleRate: 96000, channels: 1 }, [source]), 96000 * 2 * 60);
  assert.equal(estimate('audio', mp3, [{ ...source, audioTracks: [] }]), 0);
});

test('lossy audio quality controls bitrate, estimate and summary without changing video tracks', () => {
  for (const [quality, expected, other] of [['high', 256, 192], ['medium', 192, 128], ['low', 64, 96]]) {
    for (const format of ['mp3', 'm4a', 'aac', 'ac3']) {
      const options = { ...defaults('audio', format), quality };
      assert.equal(audioBitrate(options), expected);
      assert.equal(estimate('audio', options, [source]), expected * 125 * source.duration);
      assert.equal(describe('audio', options), format.toUpperCase() + ' · ' + expected + ' kbps');
      assert.equal(audioBitrate({ ...options, audioBitrate: 224 }), 224);
      assert.equal(options.sampleRate, 0);
    }
    for (const [mode, format] of [['video', 'mp4'], ['video', 'avi'], ['merge', 'flv'], ['compress', 'avi'], ['compress', 'mp4']]) {
      assert.equal(audioBitrate({ ...defaults(mode, format), quality }), other);
    }
  }
});

test('WeChat fits each orientation inside its bounds, including reusable templates and explicit overrides', () => {
  const preset = template('video', '微信朋友圈');
  assert.equal(preset.fit, 'wechat');
  assert.deepEqual(reusable('video', preset), preset);
  assert.match(describe('video', preset), /微信等比/);
  for (const [w,h,width,height] of [
    [1280,720,960,540], [720,1280,540,960], [1920,1080,960,540], [1080,1920,540,960],
    [960,960,544,544], [1600,1200,726,544], [1200,1600,544,726], [2048,768,960,360]
  ]) {
    for (const mode of ['video', 'merge', 'compress']) {
      assert.deepEqual(dimensions(mode, preset, { width: w, height: h }), { width, height });
    }
  }
  const manual = { ...preset, width: 544, height: 960 };
  assert.deepEqual(dimensions('video', manual, source), { width: 544, height: 960 });
  assert.equal(reusable('video', manual).fit, '');
  assert.match(describe('video', manual), /544 × 960/);
  assert.deepEqual(dimensions('video', { ...preset, width: 640 }, source), { width: 640, height: 360 });
  assert.deepEqual(dimensions('video', { ...preset, height: 720 }, source), { width: 1280, height: 720 });
});

test('merge estimates include silent fillers and the first clip’s frame rate and dimensions', () => {
  const merge = defaults('merge');
  const silent = { ...source, audioTracks: [] };
  const shorter = { ...source, width: 320, height: 240, fps: 15 };
  assert.equal(estimate('merge', merge, [silent, shorter]), estimate('merge', merge, [source, source]));
  assert.ok(estimate('merge', { ...merge, audioTrack: 'none' }, [silent, shorter]) < estimate('merge', merge, [silent, shorter]));
});

test('device, platform and custom presets never persist external subtitle handles or single stream IDs', () => {
  for (const name of ['Mac', 'iPhone', 'iPad', 'Android', 'Windows', 'TV']) {
    assert.equal(template('video', name).videoCodec, 'libx264');
    assert.equal(template('video', name).audioCodec, 'aac');
  }
  assert.equal(template('video', 'YouTube').height, 1080);
  assert.equal(template('video', 'Facebook').height, 720);
  const saved = reusable('compress', {
    ...defaults('compress', 'mkv'), fps: 60, compression: 'size', targetMB: 24, audioTrack: 2,
    subtitleTrack: 'external', subtitleId: 'do-not-save', subtitleName: 'private.srt', extra: 'private'
  });
  assert.deepEqual(saved, { ...defaults('compress', 'mkv'), compression: 'size', fps: 60, targetMB: 24 });
  assert.equal(reusable('video', { format: 'mp4', audioTrack: 'all' }).audioTrack, 'all');
  assert.equal(reusable('merge', { format: 'mp4', audioTrack: 'all' }).audioTrack, 'first');
  assert.equal(reusable('audio', { format: 'mp3', audioTrack: 'none' }).audioTrack, 'first');
});

test('a preset created after changing formats cannot keep incompatible audio settings', () => {
  const ac3 = { ...defaults('audio', 'ac3'), audioBitrate: 640, sampleRate: 48000 };
  assert.equal(reusable('audio', ac3).audioBitrate, 640);
  const mp3 = reusable('audio', { ...ac3, format: 'mp3', audioCodec: 'libmp3lame' });
  assert.equal(mp3.audioBitrate, 0);
  assert.equal(mp3.sampleRate, 48000);
  const flv = reusable('video', { ...defaults('video', 'flv'), sampleRate: 48000, audioBitrate: 192 });
  assert.equal(flv.sampleRate, 48000);
  assert.equal(flv.audioBitrate, 192);
});
