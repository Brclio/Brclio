'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const responseHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
  'Cache-Control': 'no-store',
};

function byteRange(header, total) {
  if (!header) return [0, total - 1];
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
  return Number.isSafeInteger(start) && start <= end ? [start, end] : null;
}

// These are the only off-origin redirects issued by the catalog for its large originals.
function isReleaseRedirect(url, id, hop) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return false;
  if (hop === 0) return url.hostname === 'github.com' && !url.search &&
    url.pathname === '/BrclioData/brclio-sss-singles-431/releases/download/originals-v1/' + id + '.mp4';
  return hop === 1 && url.hostname === 'release-assets.githubusercontent.com' &&
    /^\/github-production-release-asset\/1483412507\/[a-f0-9-]+$/.test(url.pathname);
}

async function fetchOriginal(fetch, job) {
  let url = 'https://media.bornforthis.cn/originals/' + job.id + '/video.mp4';
  for (let hop = 0; hop <= 2; hop++) {
    const response = await fetch(url, { signal: job.controller.signal, headers: { Accept: 'video/mp4,application/octet-stream' } });
    if (response.status === 200 && response.body) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    const destination = new URL(location, url);
    if (!isReleaseRedirect(destination, job.id, hop)) break;
    url = destination.href;
  }
  throw new Error('无法读取原片。');
}

function createParentingVideoCache({ directory, catalog, fetch, idleMs = 120000 }) {
  let active = null;
  let initialized;
  let closed = false;
  const removals = new Set();

  function ensureDirectory() {
    // Recover space after a forced quit; the app's single instance lock owns this directory.
    initialized ??= fs.rm(directory, { recursive: true, force: true })
      .then(() => fs.mkdir(directory, { recursive: true, mode: 0o700 }))
      .catch(error => { initialized = undefined; throw error; });
    return initialized;
  }

  async function download(job) {
    await ensureDirectory();
    job.controller.signal.throwIfAborted();
    const idle = setTimeout(() => job.controller.abort(), idleMs).unref();
    try {
      const response = await fetchOriginal(fetch, job);
      const digest = createHash('sha256');
      const countBytes = new Transform({
        transform(chunk, _, done) {
          idle.refresh();
          job.received += chunk.length;
          if (job.received > job.total) return done(new Error('原片长度异常。'));
          digest.update(chunk);
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), countBytes,
        createWriteStream(job.file, { flags: 'wx', mode: 0o600 }), { signal: job.controller.signal });
      if (job.received !== job.total || digest.digest('hex') !== catalog[job.id].sha256) {
        throw new Error('原片校验失败。');
      }
      job.state = 'ready';
    } finally {
      clearTimeout(idle);
    }
  }

  function release(id) {
    if (!active || active.id !== id) return;
    const job = active;
    active = null;
    clearTimeout(job.lease);
    job.controller.abort();
    // Close every range reader first, including on Windows where an open handle may block deletion.
    const removed = Promise.all([job.done, ...job.readers])
      .then(() => fs.rm(job.file, { recursive: true, force: true, maxRetries: 3 })).catch(() => {});
    removals.add(removed);
    removed.then(() => removals.delete(removed));
  }

  function status(id, start) {
    if (start && (!active || active.id !== id)) {
      if (active) release(active.id);
      const job = { id, received: 0, total: catalog[id].bytes, state: 'loading', readers: new Set(), controller: new AbortController(),
        file: path.join(directory, randomUUID() + '.mp4'), lease: null };
      active = job;
      job.done = download(job).catch(async () => {
        job.state = 'error';
        await fs.rm(job.file, { force: true }).catch(() => {});
      });
    }
    if (!active || active.id !== id) return { state: 'idle', received: 0, total: catalog[id].bytes };
    clearTimeout(active.lease);
    // Renderer crashes or interrupted page exits also stop an unattended transfer.
    if (active.state === 'loading') active.lease = setTimeout(() => release(id), 60000).unref();
    return { state: active.state, received: active.received, total: active.total };
  }

  function handle(request) {
    const url = new URL(request.url);
    const match = /^\/([A-Za-z0-9_-]{11})(\/status)?$/.exec(url.pathname);
    const empty = (status, headers) => new Response(null, { status, headers: { ...responseHeaders, ...headers } });
    if (closed) return empty(403);
    if (url.protocol !== 'brclio-parenting:' || url.host !== 'video' || url.username || url.password || url.hash ||
        !match || !Object.hasOwn(catalog, match[1]) || (url.search && !(match[2] && url.search === '?start=1'))) return empty(404);
    const id = match[1];
    if (request.method === 'OPTIONS') return empty(204);
    if (match[2]) return request.method === 'GET'
      ? Response.json(status(id, url.search === '?start=1'), { headers: responseHeaders }) : empty(405);
    if (request.method === 'DELETE') { release(id); return empty(204); }
    if (!['GET', 'HEAD'].includes(request.method)) return empty(405);
    if (active?.id !== id || active.state !== 'ready') return empty(409);
    const { total, file, controller, readers } = active;
    const requested = request.headers.get('range');
    const range = byteRange(requested, total);
    if (!range) return empty(416, { 'Content-Range': 'bytes */' + total });
    const [start, end] = range;
    const headers = { ...responseHeaders, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1) };
    if (requested) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
    const options = { status: requested ? 206 : 200, headers };
    if (request.method === 'HEAD') return new Response(null, options);
    const signal = AbortSignal.any([request.signal, controller.signal]);
    const stream = createReadStream(file, { start, end, signal });
    const stopped = new Promise(resolve => stream.once('close', resolve));
    readers.add(stopped);
    stopped.then(() => readers.delete(stopped));
    return new Response(Readable.toWeb(stream), options);
  }

  function releaseCurrent() {
    if (active) release(active.id);
  }

  async function close() {
    closed = true;
    releaseCurrent();
    await Promise.all(removals);
    if (initialized) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }

  return { handle, release, releaseCurrent, close };
}

module.exports = { createParentingVideoCache };
