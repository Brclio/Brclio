'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const options = require('../web/converter-options.js');
const { presetChoices, preset, defaults, dimensions, reusable, validate, audioChoices, bitrate, estimate } = options;
const sample = {
  width: 1280, height: 720, fps: 30, duration: 6, size: 4276343,
  audioTracks: [{ index: 1, sampleRate: 48000, channels: 2 }]
};
const vertical = { ...sample, width: 720, height: 1280 };

function browserModel(platform, saved = []) {
  const window = {};
  runInNewContext(readFileSync(require.resolve('../web/converter-options.js'), 'utf8'), {
    navigator: { platform }, window,
    localStorage: { getItem: key => key.endsWith('.video') ? JSON.stringify(saved) : null }
  });
  return window.ConverterOptions;
}

test('89 stable templates have complete settings, distinct IDs and a working menu on both platforms', () => {
  for (const platform of ['MacIntel', 'Win32']) {
    const model = browserModel(platform);
    const counts = {};
    for (const mode of ['video', 'audio']) {
      const entries = model.presetChoices(mode);
      assert.equal(new Set(entries.map(item => item.id)).size, entries.length);
      for (const { id, group, label } of entries) {
        assert.ok(group && label);
        const values = model.preset(mode, id);
        assert.equal(values.presetId, id);
        assert.equal(model.validate(mode, values, [sample]), '', id);
        if (!id.includes('/')) continue;
        const type = id.split('/')[0];
        counts[type] = (counts[type] || 0) + 1;
        const codecs = (mode === 'audio' ? model.audioFormats : model.videoFormats)[values.format];
        assert.ok(codecs.audio.includes(values.audioCodec));
        assert.equal(values.sampleRate, 48000);
        assert.equal(values.channels, 2);
        if (mode === 'video') {
          assert.ok(codecs.video.includes(values.videoCodec));
          assert.equal(values.fps, 24);
          assert.equal(values.profile, values.videoCodec === 'libx264' ? 'main' : '');
        }
        values.sampleRate = 8000;
        assert.equal(model.preset(mode, id).sampleRate, 48000);
      }
    }
    assert.deepEqual(counts, { video: 36, device: 24, social: 14, audio: 15 });
    assert.equal(model.videoFormats.flv.video.includes('h264_videotoolbox'), platform === 'MacIntel');
  }
});

test('quick choices, source defaults and per-mode personal presets survive alongside the catalog', () => {
  assert.equal(defaults('video').fps, 0);
  assert.equal(defaults('video').profile, '');
  assert.equal(defaults('audio').sampleRate, 0);
  assert.equal(preset('video', 'iPhone').sampleRate, 44100);
  assert.equal(preset('video', 'YouTube').height, 1080);
  assert.equal(preset('audio', 'M4A · 中质量').quality, 'medium');
  assert.equal(preset('audio', 'video/mp4/original'), null);
  assert.equal(preset('video', 'audio/mp3/high'), null);
  assert.equal(preset('video', '__proto__'), null);
  const shared = { ...preset('video', 'video/mp4/480p'), subtitleId: 'private', audioTrack: 4, profile: 'high' };
  const model = browserModel('MacIntel', [['自定义 / <视频>', shared]]);
  const id = 'user/自定义 / <视频>';
  assert.equal(model.presetChoices('video')[0].id, id);
  const loaded = model.preset('video', id);
  assert.equal(loaded.presetId, id);
  assert.equal(loaded.subtitleId, '');
  assert.equal(loaded.audioTrack, 'first');
  assert.equal(loaded.profile, 'high');
  assert.equal(loaded.fit, '480p');
  assert.equal(model.preset('merge', id), null);
  assert.equal(model.preset('video', 'user/missing'), null);
});

test('AVI catalog selects Xvid without changing manual MPEG-4 or H.264 choices', () => {
  for (const platform of ['MacIntel', 'Win32']) {
    const model = browserModel(platform);
    assert.equal(model.defaults('video', 'avi').videoCodec, 'mpeg4');
    assert.ok(model.videoFormats.avi.video.includes('libx264'));
    const entries = model.presetChoices('video').filter(({ id }) => id.startsWith('video/avi/'));
    assert.equal(entries.length, 4);
    for (const { id } of entries) {
      const item = model.preset('video', id);
      assert.equal(item.videoCodec, 'libxvid');
      assert.equal(model.reusable('video', item).videoCodec, 'libxvid');
    }
  }
});

test('all catalog bounds follow source orientation and explicit width/height take precedence', () => {
  const expected = {
    original: [1280, 720], '2160p': [3840, 2160], '1440p': [2560, 1440], '1080p': [1920, 1080],
    '720p': [1280, 720], '480p': [640, 360], '360p': [480, 270], '240p': [320, 180], wechat: [960, 540]
  };
  for (const { id } of presetChoices('video').filter(x => x.id.includes('/'))) {
    const o = preset('video', id);
    const [width, height] = expected[id.split('/').at(-1)];
    assert.deepEqual(dimensions('video', o, sample), { width, height }, id);
    assert.deepEqual(dimensions('video', o, vertical), { width: height, height: width }, id);
    assert.deepEqual(dimensions('video', reusable('video', o), vertical), { width: height, height: width });
    assert.deepEqual(dimensions('video', { ...o, width: 320 }, sample), { width: 320, height: 180 });
    assert.deepEqual(dimensions('video', { ...o, width: 320, height: 240 }, sample), { width: 320, height: 240 });
  }
});

test('anamorphic video uses display aspect for fitted and single-edge exports', () => {
  const pal = { ...sample, width: 720, height: 576, sampleAspectRatio: 16 / 15 };
  const o = defaults('video');
  assert.deepEqual(dimensions('video', o, pal), { width: 720, height: 576 });
  assert.deepEqual(dimensions('video', { ...o, height: 480 }, pal), { width: 640, height: 480 });
  assert.deepEqual(dimensions('video', { ...o, width: 640 }, pal), { width: 640, height: 480 });
  assert.deepEqual(dimensions('video', preset('video', 'video/mp4/480p'), pal), { width: 640, height: 480 });
  assert.deepEqual(dimensions('video', preset('video', 'social/wechat/wechat'), pal), { width: 726, height: 544 });
});

test('all audio quality levels select stereo 48 kHz and expected bitrates', () => {
  for (const format of ['mp3', 'm4a', 'ac3', 'aac']) {
    for (const [quality, rate] of Object.entries({ high: 256, medium: 192, low: 64 })) {
      const o = preset('audio', 'audio/' + format + '/' + quality);
      assert.equal(options.audioBitrate(o), rate);
      assert.equal(o.format, format);
      assert.equal(o.sampleRate, 48000);
    }
  }
  for (const format of ['wav', 'flac', 'aiff']) assert.equal(preset('audio', 'audio/' + format + '/lossless').audioBitrate, 0);
});

test('quality slider changes compression monotonically and leaves the three fixed levels intact', () => {
  const o = defaults('compress');
  let previous = 0;
  for (let n = 0; n <= 100; n++) {
    const custom = { ...o, qualityLevel: n };
    const size = estimate('compress', custom, [sample]);
    assert.ok(size > previous);
    assert.equal(reusable('compress', custom).qualityLevel, n);
    previous = size;
    if (n % 50 === 0) {
      const quality = ['low', 'medium', 'high'][n / 50];
      assert.equal(bitrate('compress', { ...custom, quality }, [sample]), bitrate('compress', { ...o, quality }, [sample]));
    }
  }
  assert.ok(validate('compress', { ...o, qualityLevel: 101 }, [sample]));
});

test('Vorbis explicit bitrate ranges and Opus channel limits agree with encoder probes', () => {
  const o = { ...defaults('video', 'webm'), audioCodec: 'libvorbis' };
  const caps = [[8000, 32, 80], [11025, 48, 96], [12000, 48, 96], [16000, 96, 192],
    [22050, 80, 160], [24000, 80, 160], [32000, 160, 320], [44100, 224, 320], [48000, 224, 320],
    [88200, 0, 0], [96000, 0, 0], [176400, 0, 0], [192000, 0, 0]];
  for (const [sampleRate, mono, stereo] of caps) {
    for (const channels of [1, 2]) {
      const choice = { ...o, sampleRate, channels };
      const rates = audioChoices(choice, sample).bitrates;
      assert.equal(rates.at(-1) ?? 0, channels === 1 ? mono : stereo);
      if (rates.length) assert.equal(rates[0], channels === 2 && sampleRate >= 32000 ? 48 : 32);
      for (const audioBitrate of [0, 32, 48, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]) {
        assert.equal(!validate('video', { ...choice, audioBitrate }, [sample]), !audioBitrate || rates.includes(audioBitrate));
      }
    }
  }
  for (const sampleRate of [8000, 12000, 16000, 24000, 48000]) {
    for (const channels of [1, 2]) {
      const choice = { ...o, audioCodec: 'libopus', sampleRate, channels, audioBitrate: 320 };
      assert.equal(!validate('video', choice, [sample]), channels === 2);
      assert.equal(audioChoices(choice, sample).bitrates.at(-1), channels === 2 ? 320 : 256);
    }
  }
});

test('automatic and mixed audio tracks use the intersection of supported rates', () => {
  const mono = { ...sample, audioTracks: [{ index: 2, sampleRate: 8000, channels: 1 }] };
  const multi = { ...sample, audioTracks: [...sample.audioTracks, ...mono.audioTracks] };
  const o = { ...defaults('video', 'webm'), audioCodec: 'libvorbis', audioBitrate: 32 };
  assert.match(validate('video', o, [sample]), /Vorbis/);
  assert.equal(validate('video', o, [mono]), '');
  assert.ok(validate('video', o, [mono, sample]));
  assert.equal(validate('video', { ...o, audioTrack: 2 }, [multi]), '');
  assert.deepEqual(audioChoices({ ...o, audioTrack: 'all' }, multi).bitrates, []);
  assert.equal(validate('video', { ...o, audioTrack: 'none' }, [sample]), '');
  assert.equal(validate('video', { ...o, audioBitrate: 0 }, [multi]), '');
  assert.match(validate('merge', o, [mono, sample]), /Vorbis/);
  assert.equal(validate('video', { ...defaults('video', 'flv'), sampleRate: 48000 }, [sample]), '');
});

test('oversized canvases and invalid targets fail before encoding the selected input', () => {
  const o = defaults('compress');
  const error = (patch, inputs = [sample]) => validate('compress', { ...o, ...patch }, inputs);
  assert.match(error({ width: 16384, height: 16384 }), /画面过大/);
  assert.ok(error({ height: 16384 }));
  assert.ok(error({ width: 1 }));
  assert.equal(error({ width: 2, height: 2 }), '');
  assert.equal(error({ width: 8192, height: 8192 }), '');
  assert.match(error({ compression: 'size', targetMB: 10000000 }), /目标过大/);
  assert.match(error({ compression: 'size', targetMB: 0.01 }), /目标过小/);
  assert.match(error({ compression: 'percent', percent: 1 }), /目标过小/);
  assert.match(error({ compression: 'percent', percent: 0 }), /比例/);
  assert.match(error({ compression: 'size', targetMB: 1, videoBitrate: 500 }), /清空/);
  assert.equal(error({ compression: 'percent', percent: 50 }), '');
  assert.equal(error({ compression: 'size', targetMB: 2 }), '');
  for (const fps of [8, 40, 120]) assert.equal(error({ fps }), '');
  for (const videoBitrate of [1, 31, 200001]) assert.ok(error({ videoBitrate }));
  assert.equal(error({ videoBitrate: 200000 }), '');
  assert.ok(error({ compression: 'size', targetMB: 0.25 }, [sample, { ...sample, duration: 120 }]));
  assert.ok(error({ compression: 'percent' }, [{ ...sample, duration: 0 }]));
});

test('MP3 and AAC rate menus, auto, estimates and request validation agree for low sample rates', () => {
  const mp3 = { ...defaults('audio', 'mp3'), quality: 'high' };
  const low = { duration: 5, audioTracks: [{ index: 3, sampleRate: 8000, channels: 1 }] };
  for (const [hz, max] of [[8000,64],[11025,64],[12000,64],[16000,160],[22050,160],[24000,160],[32000,320],[44100,320],[48000,320]]) {
    const o = { ...mp3, sampleRate: hz };
    assert.equal(audioChoices(o, low).bitrates.at(-1), max);
    assert.equal(options.audioBitrate(o, low), Math.min(max, 256));
    assert.equal(Boolean(validate('audio', { ...o, audioBitrate: 320 }, [low])), max !== 320);
    assert.equal(validate('audio', { ...o, audioBitrate: max }, [low]), '');
  }
  assert.equal(estimate('audio', mp3, [low]), 40000);
  assert.match(options.describe('audio', mp3, low), /64 kbps/);
  assert.match(validate('audio', { ...mp3, audioBitrate: 320 }, [low]), /320/);
  const aac = { ...defaults('audio', 'aac'), sampleRate: 8000, channels: 1 };
  assert.equal(options.audioBitrate(aac), 48);
  assert.match(validate('audio', { ...aac, audioBitrate: 64 }, [low]), /64/);
  const mixed = { audioTracks: [...sample.audioTracks, ...low.audioTracks] };
  assert.equal(options.audioRate({ ...mp3, audioTrack: 'all' }, mixed), 256 + 64);
  assert.equal(options.audioRate({ ...mp3, audioTrack: 3 }, mixed), 64);
  assert.deepEqual(options.mergedTrack({}, [low]), { sampleRate: 48000, channels: 1 });
});
