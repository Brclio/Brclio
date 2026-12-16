'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const { input, type, output } = workerData;
const rate = 44100;
const midi = type === 'midi';

async function scoreBytes() {
  const { size, dev, ino } = workerData;
  const file = await fs.open(input, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.dev !== dev || stat.ino !== ino || stat.size !== size) throw new Error('Changed file');
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
      if (!bytesRead) throw new Error('Short read');
      offset += bytesRead;
    }
    return bytes;
  } finally { await file.close(); }
}

async function renderMidi(score) {
  const { default: render, GM } = await import('@audio/midi-render');
  // Worker heap limits do not cover the synth's cached Float32Array voices
  // and per-channel mixes. Budget these separately for dense arrangements.
  const ends = new Map();
  for (const { time, duration, channel } of score.notes) {
    ends.set(channel, Math.max(ends.get(channel) || 0, time + duration));
  }
  let remaining = 768 * 1024 * 1024 - (2 * score.duration +
    [...ends.values()].reduce((sum, end) => sum + end, 0)) * rate * 4;
  function bounded(voices) {
    return Object.fromEntries(Object.entries(voices).map(([key, { voice }]) => [key, (freq, options) => {
      if (remaining < options.duration * rate * 4) {
        throw Object.assign(new Error('Dense arrangement'), { code: 'SCORE_COMPLEXITY' });
      }
      const pcm = voice(freq, options);
      remaining -= pcm.byteLength;
      return pcm;
    }]));
  }
  return render(score, { fs: rate, channels: 2, tail: 0.25, programs: bounded(GM.programs), drums: bounded(GM.percussion) });
}

async function writeWave(channels, duration) {
  if (channels.length !== 2 || !channels[0].length || channels[0].length !== channels[1].length) {
    throw new Error('Empty score');
  }
  const count = Math.round(duration * rate);
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + count * 4, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(count * 4, 40);
  const file = await fs.open(output, 'wx', 0o600);
  try {
    await file.writeFile(header);
    const chunk = Buffer.alloc(65536);
    for (let start = 0; start < count; start += chunk.length / 4) {
      const frames = Math.min(chunk.length / 4, count - start);
      for (let i = 0; i < frames; i++) {
        // A synth may ring for seconds past the final note. Give it a short
        // release and taper at the end rather than cutting it mid-sample.
        const scale = midi ? Math.min(1, (count - start - i) / (rate * 0.02)) : 1;
        for (let c = 0; c < 2; c++) {
          const value = (channels[c][start + i] || 0) * scale;
          chunk.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value)) * 32767), i * 4 + c * 2);
        }
      }
      await file.writeFile(chunk.subarray(0, frames * 4));
    }
  } finally { await file.close(); }
}

async function run() {
  const bytes = await scoreBytes();
  const library = midi ? await import('@audio/midi-parse') : await import('@audio/decode-mod');
  const score = midi ? library.default(bytes) : await library.info(bytes);
  if (midi ? ![0, 1].includes(score.format) || !score.notes.length : score.type !== 'xm') {
    throw new Error('Unsupported score');
  }
  const duration = score.duration + (midi ? 0.25 : 0);
  if (!(duration > 0 && Number.isFinite(duration))) throw new Error('Invalid timing');
  if (score.duration > 600 || (midi && (score.notes.length > 50000 ||
      score.notes.some(note => !(note.time >= 0 && note.duration >= 0 && note.time + note.duration <= 600))))) {
    return { error: '乐曲超过本地合成范围，请选择 10 分钟以内、至多 5 万个音符的乐曲。' };
  }
  if (output) {
    const rendered = midi
      ? await renderMidi(score)
      : await library.default(bytes, { sampleRate: rate, channels: 2, duration });
    await writeWave(rendered.channelData, duration);
    return {};
  }
  const title = (score.title || '').slice(0, 200);
  return { info: {
    size: bytes.length, duration, bitrate: Math.round(bytes.length / 125 / duration),
    width: 0, height: 0, fps: 0, videoIndex: -1, videoCodec: '', audioOnly: true, audioCodec: type,
    audioTracks: [{ index: 0, codec: type, channels: 2, sampleRate: rate, language: '', title }],
    subtitleTracks: [], title, artist: (score.artist || '').slice(0, 200), album: '', synthesis: type,
  } };
}

run().then(result => parentPort.postMessage(result), error => parentPort.postMessage({
  error: error.code === 'ENOSPC' ? '磁盘空间不足，请更换保存目录。' :
    error.code === 'SCORE_COMPLEXITY' ? 'MIDI 乐曲过于复杂，超出本地合成内存限制。' :
    error.code === 'ERR_MODULE_NOT_FOUND' ? '无法加载本地音频合成组件。' :
      '无法读取或合成此 ' + type.toUpperCase() + ' 乐曲，请检查文件是否完整。',
}));
