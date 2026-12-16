'use strict';

const fs = require('node:fs/promises');

// Headerless files require an explicit layout. Only pass known demuxers and
// numeric parameters to FFmpeg, never an arbitrary renderer-supplied format.
const pcm = { u8: 1, s16le: 2, s24le: 3, s32le: 4, f32le: 4, oki: 0.5 };
const pixels = { yuv420p: 1.5, nv12: 1.5, yuv422p: 2, yuv444p: 3, rgb24: 3 };

function rawInput(raw, size) {
  const { format, width, height, fps, sampleRate, channels } = raw;
  if (typeof format !== 'string') throw new Error('请选择原始音视频格式。');
  if (Object.hasOwn(pcm, format)) {
    const oki = format === 'oki';
    if (oki ? ![6000, 8000].includes(sampleRate) || channels !== 1 :
      !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 384000 ||
      !Number.isInteger(channels) || channels < 1 || channels > 8) {
      throw new Error('原始音频的采样率或声道数无效。');
    }
    const block = pcm[format] * channels;
    if (size && size % block) throw new Error('文件长度与原始音频参数不符，请核对位深与声道数。');
    const demuxer = oki ? 'u8' : format;
    return {
      demuxer, duration: size / block / sampleRate,
      args: ['-f', demuxer, ...(oki ? ['-c:a', 'adpcm_ima_oki'] : []), '-ar', String(sampleRate), '-ac', String(channels)]
    };
  }
  if (!Object.hasOwn(pixels, format)) throw new Error('请选择支持的原始音视频格式。');
  const bytes = pixels[format];
  if (![width, height].every(n => Number.isInteger(n) && n >= 2 && n <= 16384) ||
    width * height > 67108864 || (bytes <= 2 && width % 2) || (bytes === 1.5 && height % 2) ||
    !Number.isFinite(fps) || fps < 1 || fps > 240) {
    throw new Error('请核对原始视频的像素格式、宽高和帧率。');
  }
  const frameSize = width * height * bytes;
  if (size && size % frameSize) throw new Error('文件长度与原始视频参数不符，请核对宽高和像素格式。');
  return {
    demuxer: 'rawvideo', duration: size / frameSize / fps,
    args: ['-f', 'rawvideo', '-pixel_format', format, '-video_size', width + 'x' + height, '-framerate', String(fps)]
  };
}

// FFmpeg can describe an encrypted MP4 as ordinary AVC/AAC after reading its
// original codec tag. Inspect sample descriptions before accepting the file.
// Seek over media data rather than scanning its bytes for coincidental strings.
async function protectedMovie(input, size, signal) {
  const file = await fs.open(input, 'r');
  const header = Buffer.alloc(16);
  const hierarchy = ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd'];
  let remaining = 2048;
  async function inspect(start, end, depth) {
    for (let pos = start; pos + 8 <= end && remaining-- > 0;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(header, 0, 16, pos);
      if (bytesRead < 8) break;
      const length = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      const offset = length === 1 ? 16 : 8;
      if (bytesRead < offset) break;
      const boxSize = length === 1 ? Number(header.readBigUInt64BE(8)) : length || end - pos;
      if (boxSize < offset || boxSize > end - pos) break;
      if (depth === hierarchy.length && ['encv', 'enca', 'drms', 'drmi'].includes(type)) return true;
      if (type === hierarchy[depth]) {
        // stsd includes a version, flags and entry count before its entries.
        const payload = pos + offset + (type === 'stsd' ? 8 : 0);
        if (await inspect(payload, pos + boxSize, depth + 1)) return true;
      }
      pos += boxSize;
    }
    return false;
  }
  try { return await inspect(0, size, 0); }
  finally { await file.close(); }
}

module.exports = { rawInput, protectedMovie };
