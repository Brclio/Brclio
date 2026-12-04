'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readdir, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { createParentingVideoCache } = require('./parenting-video.cjs');

const id = 'dGpxkD-hh8Q';
const bytes = Buffer.from('bundled recording test data');
const record = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };

async function fixture(t, fetch, options) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'brclio-parenting-cache-test-'));
  const directory = path.join(temp, 'cache');
  const cache = createParentingVideoCache({ directory, catalog: { [id]: record }, fetch, ...options });
  t.after(async () => { await cache.close(); await rm(temp, { recursive: true, force: true }); });
  const request = (suffix, init) => cache.handle(new Request('brclio-parenting://video/' + id + suffix, init));
  const status = async () => (await request('/status').json()).state;
  async function waitFor(expected) {
    for (let i = 0; i < 300; i++) {
      if (await status() === expected) return;
      await delay(5);
    }
    assert.fail('expected cache state ' + expected + ', got ' + await status());
  }
  return { cache, directory, request, status, waitFor };
}

test('buffers a verified release once and serves local byte ranges until released', async t => {
  const destinations = [
    'https://media.bornforthis.cn/originals/' + id + '/video.mp4',
    'https://github.com/BrclioData/brclio-sss-singles-431/releases/download/originals-v1/' + id + '.mp4',
    'https://release-assets.githubusercontent.com/github-production-release-asset/1483412507/ab01-c23d?signature=fixture',
  ];
  let requests = 0;
  const f = await fixture(t, async url => {
    const index = requests++;
    assert.equal(url, destinations[index]);
    return index === 2 ? new Response(bytes) : new Response(null, { status: 307, headers: { Location: destinations[index + 1] } });
  });
  assert.equal(await f.status(), 'idle');
  assert.equal(f.request('').status, 409);
  await Promise.all([f.request('/status?start=1').json(), f.request('/status?start=1').json()]);
  await f.waitFor('ready');
  const response = f.request('', { headers: { Range: 'bytes=2-5' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 2-5/' + bytes.length);
  assert.equal(await response.text(), bytes.subarray(2, 6).toString());
  assert.equal(await f.request('', { headers: { Range: 'bytes=-3' } }).text(), bytes.subarray(-3).toString());
  assert.equal(f.request('', { headers: { Range: 'bytes=1000-3000' } }).status, 416);
  assert.equal(await f.request('', { method: 'HEAD' }).text(), '');
  assert.equal(requests, 3);
  assert.equal(f.cache.handle(new Request('brclio-parenting://video/aaaaaaaaaaa/status?start=1')).status, 404);
  assert.equal(f.request('', { method: 'DELETE' }).status, 204);
  assert.equal(await f.status(), 'idle');
  await f.cache.close();
  assert.equal(await readdir(path.dirname(f.directory)).then(r => r.length), 0);
});

test('rejects an unexpected redirect and failed hash then allows a clean retry', async t => {
  const replies = [new Response(null, { status: 302, headers: { Location: 'https://example.org/video' } }),
    new Response(Buffer.alloc(bytes.length, 0)), new Response(bytes)];
  const f = await fixture(t, async () => replies.shift());
  for (const state of ['error', 'error', 'ready']) {
    f.request('/status?start=1');
    await f.waitFor(state);
    f.request('', { method: 'DELETE' });
  }
  assert.equal(replies.length, 0);
});

test('cancels stalled downloads while the player polls, and does not restart cancelled work', async t => {
  let aborted = 0;
  const f = await fixture(t, (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { aborted++; reject(signal.reason); }, { once: true });
  }), { idleMs: 30 });
  f.request('/status?start=1');
  await f.waitFor('error');
  assert.equal(aborted, 1);
  f.request('', { method: 'DELETE' });
  assert.equal(await f.status(), 'idle');
  assert.equal(f.request('').status, 409);
});

test('discarding a ready video closes an open reader before removing its temporary file', async t => {
  const original = Buffer.alloc(4 * 1024 * 1024, 29);
  const entry = { bytes: original.length, sha256: createHash('sha256').update(original).digest('hex') };
  const f = await fixture(t, async () => new Response(original), { catalog: { [id]: entry } });
  f.request('/status?start=1');
  await f.waitFor('ready');
  const reader = f.request('', { headers: { Range: 'bytes=200-' } }).body.getReader();
  const first = await reader.read();
  assert.ok(first.value.byteLength > 0 && first.value.byteLength < original.length - 200);
  f.cache.releaseCurrent();
  assert.equal(await f.status(), 'idle');
  await f.cache.close();
  assert.deepEqual(await readdir(path.dirname(f.directory)), []);
});
