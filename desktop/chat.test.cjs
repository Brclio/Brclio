'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createChatService } = require('./chat.cjs');
const { createAccountClient, createAccountStore } = require('./account.cjs');

const hash = b => crypto.createHash('sha1').update('blob ' + b.length + '\0').update(b).digest('hex');
const message = seq => ({ id: crypto.randomUUID(), seq, text: '消息' + seq, author: 'Alice', authorId: 'alice',
  createdAt: new Date().toISOString(), images: [] });
const base = 'https://raw.githubusercontent.com/BrclioData/Brclio-iMessage/' + 'a'.repeat(40) + '/';
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-chat-'));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  const urls = new Map(), calls = [];
  const f = { owner: 'alice', request: () => { throw Error('unexpected request'); } };
  const options = {
    directory, getSession: async owner => {
      const assertCurrent = async () => { if (owner !== f.owner) throw Error('wrong owner'); };
      await assertCurrent();
      return { assertCurrent, request: async (target, body) => {
        calls.push(target);
        return { userId: f.owner, ...await f.request(target, body) };
      } };
    },
    fetch: async (url, options) => {
      assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error');
      assert.ok(urls.has(url), url);
      if (f.directRead) return f.directRead(urls.get(url), options, url);
      assert.equal(options.headers, undefined);
      return new Response(urls.get(url));
    },
  };
  const service = createChatService(options);
  function page(rows, first, last) {
    const bytes = Buffer.from(JSON.stringify({ version: 1, messages: rows })), sha = hash(bytes), url = base + sha + '.json';
    urls.set(url, bytes);
    return { url, sha, size: bytes.length, first, last };
  }
  return Object.assign(f, { urls, calls, page, options, requestAction: (action, input) => service.request(action, { ownerId: f.owner, ...input }) });
}

test('first visit excludes old rows, later opens read offline and sends do not advance the refresh cursor', async t => {
  const f = await fixture(t);
  const rows = [1, 2, 3, 4, 5].map(message);
  const page = f.page(rows, 2, 3);
  f.request = target => {
    assert.equal(target, '/api/account/chat/sync');
    return { after: 1, through: 3, until: 3, more: false, pages: [page] };
  };
  const [a, b] = await Promise.all([f.requestAction('open'), f.requestAction('open')]);
  assert.deepEqual(a, b); assert.deepEqual(a.messages.map(m => m.seq), [2, 3]);
  assert.equal(f.calls.length, 1);
  const fresh = createChatService(f.options);
  assert.deepEqual(await fresh.request('open', { ownerId: 'alice' }), a); assert.equal(f.calls.length, 1);
  f.request = (target, body) => {
    assert.equal(target, '/api/account/chat/messages'); assert.equal(body.requestId, rows[4].id);
    return { message: rows[4] };
  };
  await f.requestAction('send', { text: rows[4].text, images: [], clientId: rows[4].id });
  f.request = target => {
    assert.equal(target, '/api/account/chat/sync?after=3');
    return { after: 3, through: 5, until: 5, more: false, pages: [f.page(rows, 4, 5)] };
  };
  assert.deepEqual((await f.requestAction('refresh')).messages.map(m => m.seq), [2, 3, 4, 5]);
  f.owner = 'bob';
  await assert.rejects(fresh.request('open', { ownerId: 'alice' }), /wrong owner/);
  f.request = target => {
    assert.equal(target, '/api/account/chat/sync');
    return { after: 5, through: 5, until: 5, more: false, pages: [] };
  };
  assert.deepEqual((await f.requestAction('open')).messages, []);
  assert.equal(f.calls.length, 4);
});

test('a failed initial download resumes at the last verified page without skipping any rows', async t => {
  const f = await fixture(t), rows = [message(1), message(2)];
  const first = f.page(rows.slice(0, 1), 1, 1), second = f.page(rows.slice(1), 2, 2);
  f.request = target => {
    assert.equal(target, '/api/account/chat/sync');
    return { after: 0, through: 2, until: 2, more: false, pages: [first, { ...second, sha: '0'.repeat(40) }] };
  };
  await assert.rejects(f.requestAction('open'), /校验失败/);
  f.request = target => {
    assert.equal(target, '/api/account/chat/sync?after=1');
    return { after: 1, through: 2, until: 2, more: false, pages: [second] };
  };
  assert.deepEqual((await f.requestAction('open')).messages.map(m => m.seq), [1, 2]);
});

test('images are downloaded only on request, checked against the Git blob and reused offline', async t => {
  const f = await fixture(t);
  const png = Buffer.from([137,80,78,71,13,10,26,10,1,2]), sha = hash(png);
  const row = { ...message(1), images: [{ sha, mime: 'image/png', size: png.length, name: 'pic.png' }] };
  f.request = () => ({ after: 0, through: 1, until: 1, more: false, pages: [f.page([row], 1, 1)] });
  await f.requestAction('open');
  assert.equal(f.calls.length, 1);
  f.urls.set(base + sha, png);
  f.request = target => { assert.equal(target, '/api/account/chat/images/' + sha); return { sha, size: png.length, url: base + sha }; };
  assert.deepEqual((await f.requestAction('image', { seq: 1, index: 0 })).bytes, png);
  f.urls.clear();
  assert.deepEqual((await f.requestAction('image', { seq: 1, index: 0 })).bytes, png);
  assert.equal(f.calls.length, 2);
});

test('native chat requests pin the verified bearer and refuse arbitrary targets or switched sessions', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-chat-session-'));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  const store = createAccountStore(directory);
  const token = id => Buffer.from(JSON.stringify({ typ: 'account', mode: 'native', id,
    exp: Math.floor(Date.now() / 1000) + 120 })).toString('base64url') + '.fixture';
  const thumbnail = '/api/account/chat/thumbnails/' + crypto.randomUUID() + '/0';
  const client = createAccountClient({ store, fetch: async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer ' + tokenAlice);
    if (options.method === 'GET') assert.equal(url, 'https://tools.brclio.com' + thumbnail);
    else {
      assert.equal(url, 'https://tools.brclio.com/api/account/chat/uploads');
      assert.equal(options.headers['Content-Type'], 'image/png');
    }
    return Response.json({ userId: 'alice' });
  } });
  const tokenAlice = token('alice'), tokenBob = token('bob');
  await store.write(tokenAlice);
  await assert.rejects(client.chatSession('alice'));
  await store.rememberSuggestionOwner(tokenAlice, 'alice');
  const alice = await client.chatSession('alice');
  await assert.rejects(alice.request('https://example.com'));
  await alice.request('/api/account/chat/uploads', Buffer.alloc(8), undefined, { Authorization: 'untrusted', 'Content-Type': 'image/png' });
  assert.equal((await alice.request(thumbnail)).userId, 'alice');
  for (const route of [thumbnail + '0', thumbnail.slice(0, -1) + '8', thumbnail + '?owner=bob']) {
    await assert.rejects(alice.request(route), /状态已变化/);
  }
  await store.write(tokenBob); await store.rememberSuggestionOwner(tokenBob, 'bob');
  await assert.rejects(alice.request('/api/account/chat/sync'));
});

const picture = Buffer.from([137,80,78,71,13,10,26,10,1,2]);
const pictureMeta = {sha: hash(picture), name: 'photo.png', mime: 'image/png', size: picture.length};
const jpeg = n => Buffer.from([255,216,255,224,n,255,217]);

async function openPictures(f) {
  const row = {...message(1), images: [pictureMeta, pictureMeta]};
  const batch = {after: 0, through: 1, until: 1, more: false, pages: [f.page([row], 1, 1)]};
  f.request = () => batch;
  await f.requestAction('open');
  return row;
}

test('thumbnail uploads are optional and signed thumbnail receipts keep their image positions', async t => {
  const f = await fixture(t), preview = jpeg(1), input = {bytes: picture, mime: pictureMeta.mime, name: pictureMeta.name};
  let uploads = 0, rejectPreview = false;
  f.request = (target, bytes) => {
    assert.equal(target, '/api/account/chat/uploads');
    uploads++;
    if (bytes.equals(preview) && rejectPreview) throw Error('preview unavailable');
    return {sha: hash(bytes), receipt: bytes.equals(preview) ? 'small' : 'original'};
  };
  assert.deepEqual(await f.requestAction('upload', {...input, thumbnailBytes: preview}), {receipt: 'original', thumbnailReceipt: 'small'});
  rejectPreview = true;
  assert.deepEqual(await f.requestAction('upload', {...input, thumbnailBytes: preview}), {receipt: 'original'});
  for (const thumbnailBytes of [undefined, Buffer.alloc(65537), picture]) {
    assert.deepEqual(await f.requestAction('upload', {...input, thumbnailBytes}), {receipt: 'original'});
  }
  assert.equal(uploads, 7);
  const row = {...message(1), images: [pictureMeta, pictureMeta]};
  const send = {clientId: row.id, text: row.text, images: ['original', 'original'], thumbnails: [null, 'small']};
  f.request = (target, body) => {
    assert.equal(target, '/api/account/chat/messages');
    assert.deepEqual(body.thumbnails, [null, 'small']);
    return {message: row};
  };
  await f.requestAction('send', send);
  await assert.rejects(f.requestAction('send', {...send, thumbnails: ['small']}), /凭据/);
});

test('remote thumbnail requests verify exact lengths, hashes, JPEG bytes and origin, and cache separately per message slot and account', async t => {
  const f = await fixture(t), row = await openPictures(f);
  const first = jpeg(1), second = jpeg(2);
  const grant = bytes => ({sha: hash(bytes), size: bytes.length, url: base + hash(bytes)});
  const route = '/api/account/chat/thumbnails/' + row.id + '/';
  const request = index => f.requestAction('thumbnail', {seq: 1, index});
  for (const bytes of [first, second, picture]) f.urls.set(grant(bytes).url, bytes);
  for (const invalid of [{...grant(first), size: first.length + 1}, {...grant(first), sha: hash(second)},
    {...grant(first), size: 65537}, {...grant(first), url: 'https://example.com/picture'}, grant(picture),
    {...grant(first), userId: 'bob'}]) {
    f.request = () => invalid;
    await assert.rejects(request(0), /校验失败/);
  }
  const count = f.calls.length;
  f.request = target => {
    assert.ok([route + '0', route + '1'].includes(target));
    return grant(target.endsWith('0') ? first : second);
  };
  const [a, b] = await Promise.all([request(0), request(0)]);
  assert.deepEqual(a, {mime: 'image/jpeg', bytes: first}); assert.deepEqual(b, a);
  assert.deepEqual((await request(1)).bytes, second);
  assert.equal(f.calls.length, count + 2);
  f.urls.clear();
  await f.requestAction('cacheThumbnail', {seq: 1, index: 0, bytes: second});
  const reopened = createChatService(f.options);
  assert.deepEqual((await reopened.request('thumbnail', {ownerId: 'alice', seq: 1, index: 0})).bytes, first);
  f.owner = 'bob';
  await assert.rejects(request(0), /记录不存在/);
  await assert.rejects(reopened.request('thumbnail', {ownerId: 'alice', seq: 1, index: 0}), /wrong owner/);
  assert.equal(f.calls.length, count + 2);
});

test('missing previews leave the original download to the viewer and reuse a verified local image after it opens', async t => {
  const f = await fixture(t), row = await openPictures(f), slot = {seq: 1, index: 0};
  const route = '/api/account/chat/thumbnails/' + row.id + '/0';
  const original = '/api/account/chat/images/' + pictureMeta.sha;
  let status = 503;
  f.urls.set(base + pictureMeta.sha, picture);
  f.request = target => {
    if (target === route) throw Object.assign(new Error('missing preview'), {status});
    assert.equal(target, original);
    return {...pictureMeta, url: base + pictureMeta.sha};
  };
  await assert.rejects(f.requestAction('thumbnail', slot), /missing preview/);
  assert.equal(f.calls.includes(original), false);
  status = 404;
  await assert.rejects(f.requestAction('thumbnail', slot), /暂无缩略图/);
  // A negative lookup or a damaged local file must never download the original from the list.
  const ownerDir = path.join(f.options.directory, 'chat', crypto.createHash('sha256').update('alice').digest('hex'));
  await fs.writeFile(path.join(ownerDir, pictureMeta.sha), Buffer.alloc(picture.length));
  await assert.rejects(f.requestAction('thumbnail', slot), /暂无缩略图/);
  assert.equal(f.calls.includes(original), false);
  assert.equal(f.calls.filter(target => target === route).length, 2);
  const full = await f.requestAction('image', slot);
  const thumb = await f.requestAction('thumbnail', slot);
  assert.deepEqual(thumb, {...full, original: true});
  assert.deepEqual(await f.requestAction('thumbnail', slot), thumb);
  assert.equal(f.calls.filter(target => target === original).length, 1);
  assert.equal(f.calls.filter(target => target === route).length, 2);
  await assert.rejects(f.requestAction('cacheThumbnail', {...slot, bytes: picture}), /校验失败/);
  await f.requestAction('cacheThumbnail', {...slot, bytes: jpeg(3)});
  assert.deepEqual(await createChatService(f.options).request('thumbnail', {ownerId: 'alice', ...slot}), {mime: 'image/jpeg', bytes: jpeg(3)});
  // This account's original also serves a different slot when the server is offline.
  f.request = () => { throw Object.assign(new Error('offline'), {status: 503}); };
  assert.deepEqual(await f.requestAction('thumbnail', {seq: 1, index: 1}), thumb);
  assert.equal(f.calls.filter(target => target === original).length, 1);
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  t.mock.timers.tick(61 * 60 * 1000);
  const replacement = jpeg(4), url = base + hash(replacement);
  f.urls.set(url, replacement);
  f.request = target => {
    assert.equal(target, route);
    return {url, size: replacement.length, sha: hash(replacement)};
  };
  assert.deepEqual((await f.requestAction('thumbnail', slot)).bytes, replacement);
});

test('bootstrap downloads only the UTF-8 bytes in the seven-day window and rejects a full or mismatched range response', async t => {
  const f = await fixture(t);
  const rows = [message(1), message(2), message(3)];
  rows[0].text = '上周的消息不应传输';
  const page = f.page(rows, 2, 3), whole = f.urls.get(page.url);
  const fragment = Buffer.from(rows.slice(1).map(row => JSON.stringify(row)).join(','));
  const start = whole.indexOf(fragment), end = start + fragment.length - 1;
  const range = { start, end, total: whole.length };
  assert.ok(start > Buffer.byteLength(rows[0].text));
  f.request = target => {
    assert.equal(target, '/api/account/chat/sync');
    return { after: 1, until: 3, through: 3, more: false,
      pages: [{ ...page, range, sha: hash(fragment), size: fragment.length }] };
  };
  const header = 'bytes ' + start + '-' + end + '/' + whole.length;
  let mode = 'valid';
  let cancelled = false;
  f.directRead = (bytes, opts) => {
    assert.deepEqual(opts.headers, { Range: 'bytes=' + start + '-' + end, 'Accept-Encoding': 'identity' });
    if (mode === 'full') {
      const stream = new ReadableStream({ cancel() { cancelled = true; } });
      return new Response(stream, { status: 200 });
    }
    if (mode === 'switched') f.owner = 'bob';
    return new Response(bytes.subarray(start, end + 1), { status: 206,
      headers: { 'Content-Range': mode === 'wrong bounds' ? 'bytes 0-10/100' : header } });
  };
  for (mode of ['full', 'wrong bounds', 'switched']) {
    await assert.rejects(f.requestAction('open'));
    assert.ok(cancelled);
    f.owner = 'alice';
  }
  mode = 'valid';
  const result = await f.requestAction('open');
  assert.deepEqual(result.messages.map(m => m.text), rows.slice(1).map(row => row.text));
  assert.equal(f.calls.length, 4);
});

test('multipart upload verifies each Git blob and completes only after receiving all receipts in file order', async () => {
  const {uploadChatImage} = require('./chat-image-upload.cjs');
  const {imagePartBytes} = require('../core/chat-image.cjs');
  const bytes = Buffer.alloc(imagePartBytes * 2 + 41, 3);
  Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes);
  bytes[imagePartBytes + 1] = 15;
  const imageSha = hash(bytes);
  const indices = [];
  let finished = false;
  const receipt = await uploadChatImage({bytes, ownerId:'alice', name:'测试图片.png', mime:'image/png',
    async request(target, body, headers) {
      if (target.endsWith('/parts')) {
        const i = Number(headers['X-Brclio-Part-Index']);
        indices.push(i);
        assert.equal(headers['X-Brclio-Image-Sha'], imageSha);
        assert.equal(headers['X-Brclio-Image-Bytes'], String(bytes.length));
        assert.equal(headers['X-Brclio-Part-Sha'], hash(body));
        assert.equal(body.length, Math.min(imagePartBytes, bytes.length - i * imagePartBytes));
        assert.equal(hash(bytes.subarray(i * imagePartBytes, (i + 1) * imagePartBytes)), hash(body));
        if (!i) await new Promise(resolve => setImmediate(resolve));
        return {receipt:'receipt-' + i, sha: hash(body)};
      }
      assert.equal(target, '/api/account/chat/uploads/complete');
      assert.deepEqual(body, {expectedUserId:'alice', receipts:['receipt-0','receipt-1','receipt-2']});
      finished = true;
      return {sha:imageSha, receipt:'image'};
    }});
  assert.deepEqual(indices,[0,1,2]); assert.ok(finished); assert.equal(receipt,'image');
  await assert.rejects(uploadChatImage({bytes,name:'pic.png',request:async (target) => {
    assert.ok(target.endsWith('/parts')); return {sha:'0'.repeat(40),receipt:'wrong'};
  }}), /未确认/);
});

test('chunked downloads verify every piece and the complete image before publishing the account-local cache', async t => {
  const {imagePartBytes} = require('../core/chat-image.cjs');
  const f = await fixture(t);
  const bytes = Buffer.alloc(imagePartBytes + 61, 17);
  Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes);
  const sha = hash(bytes);
  const chunks = [bytes.subarray(0,imagePartBytes), bytes.subarray(imagePartBytes)];
  const parts = chunks.map(chunk => ({url:base + hash(chunk),sha:hash(chunk),size:chunk.length}));
  const canonical = JSON.stringify([1, sha, bytes.length, imagePartBytes, parts.map(part => part.sha)]);
  const manifest = crypto.createHash('sha256').update(canonical).digest('hex');
  const image = {size:bytes.length, sha, name:'large.png', mime:'image/png', manifest};
  const row = {...message(1), images:[image]};
  f.request = () => ({after:0, through:1, until:1, more:false, pages:[f.page([row],1,1)]});
  const opened = await f.requestAction('open');
  assert.equal(opened.messages[0].images[0].manifest,manifest);
  for (const [i,part] of parts.entries()) f.urls.set(part.url,chunks[i]);
  f.request = target => {
    assert.equal(target, '/api/account/chat/images/' + sha + '?manifest=' + manifest);
    return {sha,size:bytes.length,parts,manifest};
  };
  const corrupt = Buffer.from(chunks[1]); corrupt[0] = 12;
  f.urls.set(parts[1].url,corrupt);
  await assert.rejects(f.requestAction('image',{seq:1,index:0}), /校验失败/);
  const original = parts[1].sha;
  parts[1].sha = hash(corrupt);
  await assert.rejects(f.requestAction('image',{seq:1,index:0}), /校验失败/);
  parts[1].sha = original;
  f.urls.set(parts[1].url,chunks[1]);
  const result = await f.requestAction('image',{seq:1,index:0});
  assert.equal(hash(result.bytes),sha); assert.equal(result.mime,'image/png');
  f.urls.clear();
  const n = f.calls.length;
  assert.equal(hash((await f.requestAction('image',{seq:1,index:0})).bytes),sha);
  assert.equal(f.calls.length,n);
});

test('multiple expired GitHub URLs renew once and an interrupted image resumes from verified on-disk pieces', async t => {
  const {imagePartBytes} = require('../core/chat-image.cjs');
  const f = await fixture(t), bytes = Buffer.alloc(imagePartBytes * 2 + 19, 101);
  Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes);
  bytes[imagePartBytes] = 15;
  const chunks = [bytes.subarray(0,imagePartBytes), bytes.subarray(imagePartBytes,imagePartBytes * 2), bytes.subarray(imagePartBytes * 2)];
  const sha = hash(bytes), hashes = chunks.map(hash);
  const manifest = crypto.createHash('sha256').update(JSON.stringify([1,sha,bytes.length,imagePartBytes,hashes])).digest('hex');
  const image = {sha,size:bytes.length,mime:'image/png',name:'expired.png',manifest};
  const row = {...message(1),images:[image]};
  f.request = () => ({after:0,through:1,until:1,more:false,pages:[f.page([row],1,1)]});
  await f.requestAction('open');
  let grants = 0, broken = true, transient = true;
  const reads = [0,0,0];
  f.request = () => {
    grants++;
    const parts = chunks.map((chunk, i) => {
      const url = base + 'chunk-' + i + '?grant=' + grants;
      f.urls.set(url,chunk);
      return {sha:hashes[i],size:chunk.length,url};
    });
    return {sha,size:bytes.length,manifest,parts};
  };
  let startExpiry;
  const bothExpired = new Promise(resolve => { startExpiry = resolve; });
  f.directRead = async (chunk, _opts, raw) => {
    const url = new URL(raw);
    const i = Number(url.pathname.slice(-1));
    reads[i]++;
    if (url.search === '?grant=1') {
      if (reads[0] && reads[1]) startExpiry();
      await bothExpired;
      return new Response(null,{status:404});
    }
    if (i === 1 && broken) return new Response(null,{status:400});
    if (i === 2 && transient) {transient=false; throw TypeError('fetch failed');}
    return new Response(chunk);
  };
  await assert.rejects(f.requestAction('image',{seq:1,index:0}),/GitHub/);
  assert.equal(grants,2); assert.deepEqual(reads,[2,2,0]);
  broken = false;
  const restarted = createChatService(f.options);
  const result = await restarted.request('image',{ownerId:'alice',seq:1,index:0});
  assert.equal(hash(result.bytes),sha); assert.deepEqual(reads,[2,3,2]); assert.equal(grants,3);
});
