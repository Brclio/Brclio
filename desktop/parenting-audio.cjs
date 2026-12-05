'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { byteRange } = require('./parenting-range.cjs');

const types = { '.mp3': 'audio/mpeg', '.webm': 'audio/webm', '.m4a': 'audio/mp4' };
const headers = { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Range', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges' };

async function cachedFileStat(entry) {
  const stat = await fs.lstat(entry.file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  return stat?.isFile() && stat.size === entry.size && stat.size > 0 ? stat : null;
}

function mediaResponse(request, type, total, read) {
  const range = request.headers.get('range');
  const result = { ...headers, 'Content-Type': type };
  let start = 0, end = Infinity;
  if (total !== null) {
    const bounds = byteRange(range, total);
    if (!bounds) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': 'bytes */' + total } });
    [start, end] = bounds;
    result['Accept-Ranges'] = 'bytes';
    result['Content-Length'] = String(end - start + 1);
    if (range) result['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
  }
  const body = request.method === 'HEAD' ? null : read(start, end);
  return new Response(body, { status: range && total !== null ? 206 : 200, headers: result });
}

// Each player reads its own range from disk as the single upstream transfer advances.
async function* readGrowingFile(job, offset, end, signal) {
  let file;
  const close = () => file?.close().catch(() => {});
  try {
    try { file = await fs.open(job.partial, 'r'); }
    catch (error) {
      if (error.code !== 'ENOENT' || !job.file) throw error;
      file = await fs.open(job.file, 'r');
    }
    signal.addEventListener('abort', close, { once: true });
    while (offset <= end) {
      signal.throwIfAborted();
      if (job.error) throw job.error;
      const available = Math.min(job.received - offset, end - offset + 1);
      if (available > 0) {
        const buffer = Buffer.allocUnsafe(Math.min(available, 64 * 1024));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        if (!bytesRead) throw new Error('歌曲缓存读取中断。');
        offset += bytesRead;
        yield buffer.subarray(0, bytesRead);
      } else if (job.complete) {
        break;
      } else {
        await once(job.events, 'progress', { signal });
      }
    }
  } finally {
    signal.removeEventListener('abort', close);
    await close();
  }
}

function growingResponseBody(job, start, end, requestSignal, lifetimeSignal) {
  const reader = new AbortController();
  const signal = AbortSignal.any([requestSignal, lifetimeSignal, reader.signal]);
  const chunks = readGrowingFile(job, start, end, signal);
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await chunks.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      // Chromium may cancel a seek before the requested bytes have arrived.
      reader.abort();
      await chunks.return();
    },
  });
}

function createParentingAudioCache({ directory, catalog, fetch, idleMs = 120000 }) {
  const tracks = new Map(catalog.filter(track => track.audio).map(({ id, audio }) => {
    const key = createHash('sha256').update(audio).digest('hex');
    const ext = path.extname(new URL(audio).pathname);
    return [id, { audio, key, ext, type: types[ext] }];
  }));
  const saved = new Map();
  const jobs = new Map();
  const lifetime = new AbortController();
  let initialized;

  async function indexDirectory() {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    for (const name of await fs.readdir(directory)) {
      // The committed filename records the expected byte length across restarts.
      const match = /^([a-f0-9]{64})-(\d+)\.(mp3|webm|m4a)$/.exec(name);
      if (match) {
        const candidate = { file: path.join(directory, name), size: Number(match[2]) };
        const previous = saved.get(match[1]);
        if (previous) {
          // Repairs can leave older files for this URL. Keep the newest complete recording.
          const [current, prior] = await Promise.all([candidate, previous].map(entry => cachedFileStat(entry).catch(() => null)));
          if (!current || (prior && prior.mtimeMs >= current.mtimeMs)) continue;
        }
        saved.set(match[1], candidate);
      } else if (/^[a-f0-9-]{36}\.part$/.test(name)) {
        // A locked partial can be retried next launch while the other songs stay available.
        await fs.unlink(path.join(directory, name)).catch(() => {});
      }
    }
  }

  async function download(job, track) {
    const idle = setTimeout(() => job.controller.abort(), idleMs).unref();
    let output;
    try {
      const response = await fetch(track.audio, { signal: job.controller.signal });
      const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (response.status !== 200 || !response.body || response.headers.has('content-range') ||
          (mime && !mime.startsWith('audio/') && !['video/webm', 'video/mp4', 'application/octet-stream'].includes(mime))) {
        throw new Error('音源未返回完整音频。');
      }
      const length = response.headers.get('content-length');
      if (length !== null && !response.headers.get('content-encoding')) {
        job.total = Number(length);
        if (!Number.isSafeInteger(job.total) || job.total <= 0) throw new Error('歌曲长度异常。');
      }
      output = await fs.open(job.partial, 'wx', 0o600);
      job.started.resolve();
      let written = 0;
      for await (const chunk of response.body) {
        idle.refresh();
        job.controller.signal.throwIfAborted();
        written += chunk.byteLength;
        if (job.total !== null && written > job.total) throw new Error('歌曲超出标注长度。');
        await output.writeFile(chunk);
        // Publish the last byte only after the complete recording is committed.
        job.received = written === job.total ? written - 1 : written;
        job.events.emit('progress');
      }
      job.controller.signal.throwIfAborted();
      if (!written || (job.total !== null && written !== job.total)) throw new Error('歌曲下载不完整。');
      await output.close();
      output = null;
      job.file = path.join(directory, track.key + '-' + written + track.ext);
      await fs.rename(job.partial, job.file);
      saved.set(track.key, { file: job.file, size: written });
      job.total = job.received = written;
      job.complete = true;
    } catch (error) {
      job.error = error;
      job.controller.abort();
      await output?.close().catch(() => {});
      await fs.rm(job.partial, { force: true }).catch(() => {});
    } finally {
      clearTimeout(idle);
      jobs.delete(track.key);
      job.started.resolve();
      job.events.emit('progress');
    }
  }

  async function handle(request) {
    const url = new URL(request.url);
    const track = tracks.get(url.pathname.slice(1));
    if (url.protocol !== 'brclio-parenting:' || url.host !== 'audio' || url.username || url.password ||
        url.hash || url.search || !track?.type) return new Response(null, { status: 404, headers });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers });
    try {
      lifetime.signal.throwIfAborted();
      initialized ??= indexDirectory().catch(error => { initialized = undefined; throw error; });
      await initialized;
      const cached = saved.get(track.key);
      if (cached) {
        const stat = await cachedFileStat(cached);
        if (stat) {
          const signal = AbortSignal.any([request.signal, lifetime.signal]);
          return mediaResponse(request, track.type, stat.size, (start, end) =>
            Readable.toWeb(createReadStream(cached.file, { start, end, signal })));
        }
        if (saved.get(track.key) !== cached) return handle(request);
        saved.delete(track.key);
      }
      lifetime.signal.throwIfAborted();
      let job = jobs.get(track.key);
      if (job?.error) {
        await job.done;
        return handle(request);
      }
      if (!job) {
        // A metadata probe alone should never download a song.
        if (request.method === 'HEAD') return mediaResponse(request, track.type, null);
        job = { controller: new AbortController(), started: Promise.withResolvers(), events: new EventEmitter(),
          partial: path.join(directory, randomUUID() + '.part'), received: 0, total: null };
        jobs.set(track.key, job);
        job.done = download(job, track);
      }
      await job.started.promise;
      const range = request.headers.get('range');
      if (job.total === null && range && range !== 'bytes=0-') await job.done;
      if (job.error) throw job.error;
      return mediaResponse(request, track.type, job.total, (start, end) =>
        growingResponseBody(job, start, end, request.signal, lifetime.signal));
    } catch {
      return new Response(null, { status: 503, headers });
    }
  }

  async function close() {
    lifetime.abort();
    for (const job of jobs.values()) job.controller.abort();
    await Promise.all(Array.from(jobs.values(), job => job.done));
  }

  return { handle, close };
}

module.exports = { createParentingAudioCache };
