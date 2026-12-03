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
      if (f.directRead) return f.directRead(urls.get(url), options);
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
  const client = createAccountClient({ store, fetch: async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer ' + tokenAlice);
    assert.equal(url, 'https://tools.brclio.com/api/account/chat/uploads');
    assert.equal(options.headers['Content-Type'], 'image/png');
    return Response.json({ userId: 'alice' });
  } });
  const tokenAlice = token('alice'), tokenBob = token('bob');
  await store.write(tokenAlice);
  await assert.rejects(client.chatSession('alice'));
  await store.rememberSuggestionOwner(tokenAlice, 'alice');
  const alice = await client.chatSession('alice');
  await assert.rejects(alice.request('https://example.com'));
  await alice.request('/api/account/chat/uploads', Buffer.alloc(8), undefined, { Authorization: 'untrusted', 'Content-Type': 'image/png' });
  await store.write(tokenBob); await store.rememberSuggestionOwner(tokenBob, 'bob');
  await assert.rejects(alice.request('/api/account/chat/sync'));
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
