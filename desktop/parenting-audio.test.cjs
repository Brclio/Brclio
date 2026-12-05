'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createParentingAudioCache } = require('./parenting-audio.cjs');

const mp3 = { id: 'erge-01', audio: 'https://erge-duoduo.bornforthis.cn/01%20-%20Song.mp3' };
const webm = { id: '0lS9btv3GVk', audio: 'https://media.bornforthis.cn/originals/0lS9btv3GVk/audio.webm' };
const m4a = { id: '-HOQGg7uuQQ', audio: 'https://media.bornforthis.cn/originals/-HOQGg7uuQQ/audio.m4a' };
const recording = Buffer.alloc(256 * 1024);
for (let i = 0; i < recording.length; i++) recording[i] = i % 251;
const split = recording.length / 2;

function request(id, options) {
  return new Request('brclio-parenting://audio/' + id, options);
}

function response(body, length = recording.length, type = 'audio/mpeg') {
  return new Response(body, { headers: { 'Content-Length': String(length), 'Content-Type': type } });
}

async function bytes(result) {
  assert.ok(result.ok, 'media response status ' + result.status);
  return Buffer.from(await result.arrayBuffer());
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-parenting-audio-test-'));
  const instances = new Set();
  t.after(async () => {
    for (const instance of instances) await instance.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    open(fetch, catalog = [mp3]) {
      const cache = createParentingAudioCache({ directory, catalog, fetch });
      instances.add(cache);
      return cache;
    },
    async stop(cache) {
      await cache.close();
      instances.delete(cache);
    },
  };
}

// The second half becomes available only when the test releases the origin.
function gatedOrigin({ chunked = false } = {}) {
  let sendTail;
  const calls = [];
  return {
    calls,
    fetch: async (url, options) => {
      calls.push({ url: String(url), method: options?.method ?? 'GET' });
      let onAbort;
      const body = new ReadableStream({
        start(controller) {
          onAbort = () => controller.error(options.signal.reason);
          options?.signal?.throwIfAborted();
          options?.signal?.addEventListener('abort', onAbort, { once: true });
          controller.enqueue(recording.subarray(0, split));
          sendTail = () => {
            options?.signal?.removeEventListener('abort', onAbort);
            controller.enqueue(recording.subarray(split));
            controller.close();
          };
        },
        cancel() { options?.signal?.removeEventListener('abort', onAbort); },
      });
      return chunked ? new Response(body, { headers: { 'Content-Type': 'audio/mpeg' } }) : response(body);
    },
    finish() { sendTail(); },
  };
}

test('first playback streams before the song finishes and shares one origin GET with a seek', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  const origin = gatedOrigin();
  const cache = f.open(origin.fetch);
  const playing = await cache.handle(request(mp3.id, { headers: { Range: 'bytes=0-' } }));
  assert.ok([200, 206].includes(playing.status));
  const reader = playing.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.ok(first.value.length > 0 && first.value.length <= split);
  assert.deepEqual(Buffer.from(first.value), recording.subarray(0, first.value.length));

  const start = split + 3;
  const seeking = cache.handle(request(mp3.id, { headers: { Range: 'bytes=' + start + '-' + (start + 5) } }));
  const cancelled = reader.cancel();
  origin.finish();
  const tail = await seeking;
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get('Content-Range'), 'bytes ' + start + '-' + (start + 5) + '/' + recording.length);
  assert.deepEqual(await bytes(tail), recording.subarray(start, start + 6));
  await cancelled;
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), recording);
  assert.deepEqual(origin.calls, [{ url: mp3.audio, method: 'GET' }]);
});

test('a skipped song can finish caching when the server streams without a known length', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  const origin = gatedOrigin({ chunked: true });
  const cache = f.open(origin.fetch);
  const playing = await cache.handle(request(mp3.id, { headers: { Range: 'bytes=0-' } }));
  const reader = playing.body.getReader();
  assert.ok((await reader.read()).value.length);
  await reader.cancel();
  origin.finish();
  const tail = await cache.handle(request(mp3.id, { headers: { Range: 'bytes=-5' } }));
  assert.equal(tail.status, 206);
  assert.deepEqual(await bytes(tail), recording.subarray(-5));
  assert.deepEqual(origin.calls, [{ url: mp3.audio, method: 'GET' }]);
});

test('completed audio survives a restart and supports offline replay, seeks, HEAD and invalid ranges', async t => {
  const f = await fixture(t);
  const cache = f.open(async () => response(recording));
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), recording);
  await f.stop(cache);
  let originCalls = 0;
  const offline = f.open(async () => { originCalls++; throw new Error('offline'); });
  const head = await offline.handle(request(mp3.id, { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  assert.equal(head.headers.get('content-length'), String(recording.length));
  assert.equal(head.headers.get('content-type').split(';')[0], 'audio/mpeg');
  assert.equal(head.body, null);
  const suffix = await offline.handle(request(mp3.id, { headers: { Range: 'bytes=-5' } }));
  assert.equal(suffix.status, 206);
  assert.deepEqual(await bytes(suffix), recording.subarray(-5));
  const outside = await offline.handle(request(mp3.id, { headers: { Range: 'bytes=' + recording.length + '-' } }));
  assert.equal(outside.status, 416);
  assert.equal(outside.headers.get('content-range'), 'bytes */' + recording.length);
  assert.deepEqual(await bytes(await offline.handle(request(mp3.id))), recording);
  assert.equal(originCalls, 0);
});

test('metadata alone does not download audio and a truncated local file is repaired on playback', async t => {
  const f = await fixture(t);
  let calls = 0;
  const cache = f.open(async () => { calls++; return response(recording); });
  const head = await cache.handle(request(mp3.id, { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(calls, 0);
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), recording);
  const [file] = await fs.readdir(f.directory);
  await fs.truncate(path.join(f.directory, file), split);
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), recording);
  assert.equal(calls, 2);
});

test('a repaired song of a different size remains available after an offline restart', async t => {
  const f = await fixture(t);
  const old = Buffer.alloc(99, 'a');
  const updated = Buffer.alloc(101, 'b');
  let calls = 0;
  const cache = f.open(async () => {
    const content = ++calls === 1 ? old : updated;
    return response(content, content.length);
  });
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), old);
  const [file] = await fs.readdir(f.directory);
  await fs.truncate(path.join(f.directory, file), 1);
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), updated);
  await f.stop(cache);
  const offline = f.open(async () => { calls++; throw new Error('offline'); });
  assert.deepEqual(await bytes(await offline.handle(request(mp3.id))), updated);
  await f.stop(offline);

  // Restoring an older complete copy also keeps the newer recording selected.
  const oldPath = path.join(f.directory, file);
  await fs.writeFile(oldPath, old);
  await fs.utimes(oldPath, new Date(0), new Date(0));
  const restored = f.open(async () => { calls++; throw new Error('offline'); });
  assert.deepEqual(await bytes(await restored.handle(request(mp3.id))), updated);
  assert.equal(calls, 2);
});

test('unremovable partial files leave completed songs available offline', async t => {
  const f = await fixture(t);
  const cache = f.open(async () => response(recording));
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), recording);
  await f.stop(cache);

  const blocked = path.join(f.directory, '00000000-0000-4000-8000-000000000001.part');
  await fs.mkdir(blocked);
  await fs.writeFile(path.join(blocked, 'keep'), 'unrelated content');
  const removable = path.join(f.directory, '00000000-0000-4000-8000-000000000002.part');
  await fs.writeFile(removable, 'interrupted transfer');
  let originCalls = 0;
  const offline = f.open(async () => { originCalls++; throw new Error('offline'); });
  assert.deepEqual(await bytes(await offline.handle(request(mp3.id))), recording);
  assert.equal(originCalls, 0);
  assert.equal(await fs.readFile(path.join(blocked, 'keep'), 'utf8'), 'unrelated content');
  await assert.rejects(fs.stat(removable), { code: 'ENOENT' });
});

test('a truncated recording is never reused and an explicit replay can recover', async t => {
  const f = await fixture(t);
  let calls = 0;
  const cache = f.open(async () => response(++calls === 1 ? recording.subarray(0, split) : recording));
  await assert.rejects(async () => bytes(await cache.handle(request(mp3.id))));
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), recording);
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), recording);
  assert.equal(calls, 2);
});

test('closing during a transfer leaves the song available for a fresh download next launch', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  const origin = gatedOrigin();
  const cache = f.open(origin.fetch);
  const reader = (await cache.handle(request(mp3.id))).body.getReader();
  assert.ok((await reader.read()).value.length);
  const drained = reader.cancel().catch(() => {});
  await f.stop(cache);
  await drained;
  let calls = 0;
  const restarted = f.open(async () => { calls++; return response(recording); });
  assert.deepEqual(await bytes(await restarted.handle(request(mp3.id))), recording);
  assert.equal(calls, 1);
});

test('catalog IDs resolve to the packaged source and format for WebM and M4A', async t => {
  const f = await fixture(t);
  const sources = new Map([[webm.audio, 'audio/webm'], [m4a.audio, 'audio/mp4']]);
  const calls = [];
  const cache = f.open(async url => {
    calls.push(String(url));
    return response(recording, recording.length, sources.get(String(url)));
  }, [webm, m4a]);
  for (const track of [webm, m4a]) {
    const result = await cache.handle(request(track.id));
    assert.equal(result.headers.get('content-type').split(';')[0], sources.get(track.audio));
    assert.deepEqual(await bytes(result), recording);
  }
  assert.equal((await cache.handle(request('not-in-the-catalog'))).status, 404);
  assert.deepEqual(calls, [webm.audio, m4a.audio]);
});

test('a catalog update that changes the source for an existing ID downloads its new recording', async t => {
  const f = await fixture(t);
  const cache = f.open(async () => response(recording));
  assert.deepEqual(await bytes(await cache.handle(request(mp3.id))), recording);
  await f.stop(cache);
  const updated = { ...mp3, audio: 'https://erge-duoduo.bornforthis.cn/01%20-%20Remastered.mp3' };
  const replacement = Buffer.from('replacement content');
  const calls = [];
  const restarted = f.open(async url => {
    calls.push(String(url));
    return response(replacement, replacement.length);
  }, [updated]);
  assert.deepEqual(await bytes(await restarted.handle(request(mp3.id))), replacement);
  assert.deepEqual(calls, [updated.audio]);
});
