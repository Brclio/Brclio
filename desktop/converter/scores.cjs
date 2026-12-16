'use strict';

const fs = require('node:fs/promises');
const { Worker } = require('node:worker_threads');

// Only dispatch correctly signed score formats. For example, a WAV renamed
// .mid is still a WAV and goes through the ordinary FFmpeg probing path.
async function scoreType(input, extension) {
  if (!['mid', 'midi', 'xm'].includes(extension)) return null;
  const signature = extension === 'xm' ? 'Extended Module: ' : 'MThd';
  const file = await fs.open(input, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const header = Buffer.alloc(signature.length);
    await file.read(header, 0, header.length, 0);
    if (header.toString('latin1') === signature) return extension === 'xm' ? 'xm' : 'midi';
    return null;
  } finally { await file.close(); }
}

async function processScore({ input, type, signal, output }) {
  signal.throwIfAborted();
  const file = await fs.lstat(input);
  if (!file.isFile() || file.size > (type === 'xm' ? 32 : 4) * 1024 * 1024) {
    throw new Error(type === 'xm' ? '请选择不超过 32 MB 的本地 XM 文件。' : '请选择不超过 4 MB 的本地 MIDI 文件。');
  }
  signal.throwIfAborted();
  // Decode scores off the main thread. Only a single score job renders at a
  // time; import probes read score metadata without synthesizing the piece.
  return new Promise((resolve, reject) => {
    const worker = new Worker(require.resolve('./score-worker.cjs'), {
      workerData: { input, type, output, size: file.size, dev: file.dev, ino: file.ino },
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    let error, result;
    const fail = message => { error = new Error(message); void worker.terminate(); };
    const abort = () => fail('已取消音频合成。');
    const timer = setTimeout(() => fail('音频合成超时，请尝试较短的曲目。'), output ? 180000 : 30000);
    signal.addEventListener('abort', abort, { once: true });
    worker.on('error', () => { error = new Error('无法加载本地音频合成组件。'); });
    worker.on('message', data => { result = data; });
    worker.on('exit', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (error) reject(error);
      else if (result?.error) reject(new Error(result.error));
      else if (code !== 0 || !result) reject(new Error('音频合成失败，请检查乐曲文件。'));
      else resolve(result.info);
    });
  });
}

module.exports = { scoreType, processScore };
