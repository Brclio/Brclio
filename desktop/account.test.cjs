'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createAccountClient, createAccountStore, validateAccountRequest, ORIGIN, MAX_BYTES } = require('./account.cjs');
const token = 'fixture-token-private-native-session';
const response = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
function fixture(overrides = {}) {
  let saved = null;
  const calls = [], opened = [];
  const client = createAccountClient({ store: { read: async () => saved, write: async value => { saved = value; } },
    fetch: async (url, init) => { calls.push({ url, ...init }); return response({ user: null }); },
    openExternal: async url => opened.push(url), ...overrides });
  return { client, calls, opened, saved: () => saved };
}
const unlink = { path: '/api/account/oauth/unlink', method: 'POST', body: { provider: 'google', expectedUserId: 'u1', confirmed: true } };
const settingsRequests = [
  { path: '/api/account/profile', method: 'PUT', body: { username: 'alice', nickname: 'Alice' } },
  { path: '/api/account/password', method: 'POST', body: { currentPassword: 'old-fixture', password: 'new-fixture' } },
  unlink,
];
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
test('renderer requests are confined to account operations and bounded JSON', () => {
  assert.deepEqual(validateAccountRequest({ path: '/api/account/session' }), { path: '/api/account/session', method: 'GET', body: undefined });
  const badgeSession = '/api/account/session?include=suggestionUnreadCount';
  assert.deepEqual(validateAccountRequest({ path: badgeSession }), { path: badgeSession, method: 'GET', body: undefined });
  assert.throws(() => validateAccountRequest({ path: badgeSession, method: 'POST' }));
  for (const request of [null, { path: 'https://evil.example/api/account/login', method: 'POST' },
    { path: '//evil.example' }, { path: '/api/account/session?x=y' }, { path: '/api/account/device/poll' },
    { path: '/api/account/login', method: 'GET' }, { path: '/api/account/data', method: 'PUT', body: [] },
    { path: '/api/account/session', body: {} }, { path: '/api/account/login', method: 'POST', body: { value: 'x'.repeat(MAX_BYTES) } }]) {
    assert.throws(() => validateAccountRequest(request));
  }
});
test('suggestion completion forwards both states only through the exact authenticated topic PUT', async () => {
  const id = crypto.randomUUID(), path = '/api/account/suggestions/' + id + '/completion';
  const f = fixture({
    store: { read: async () => token, write: async () => assert.fail('completion must preserve the session') },
    fetch: async (url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer ' + token);
      if (url === ORIGIN + '/api/account/session') return response({ user: { id: 'u1' }, canManageSuggestions: true });
      assert.equal(url, ORIGIN + path);
      assert.equal(init.method, 'PUT');
      const { expectedUserId, completed } = JSON.parse(init.body);
      assert.equal(expectedUserId, 'u1');
      return response({ suggestion: { id, completed } });
    }
  });
  assert.equal((await f.client.request({ path: '/api/account/session' })).canManageSuggestions, true);
  for (const completed of [true, false]) {
    const body = { expectedUserId: 'u1', completed };
    assert.deepEqual(await f.client.request({ path, method: 'PUT', body }), { suggestion: { id, completed } });
  }
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE', 'put']) {
    assert.throws(() => validateAccountRequest({ path, method }), /路径或方法无效/);
  }
  for (const invalid of [path + '/', path + '?cursor=1', path.replace(id, 'notifications'), path.replace(id, 'invalid'), ORIGIN + path]) {
    assert.throws(() => validateAccountRequest({ path: invalid, method: 'PUT' }), /路径或方法无效/);
  }
});
test('account settings allow only exact methods and bounded object bodies', () => {
  for (const input of settingsRequests) {
    assert.deepEqual(validateAccountRequest(input), { ...input, body: JSON.stringify(input.body) });
    for (const method of ['GET', 'DELETE', 'PATCH', input.method === 'PUT' ? 'POST' : 'PUT', input.method.toLowerCase()]) {
      assert.throws(() => validateAccountRequest({ ...input, method }));
    }
    for (const path of [input.path + '?x=y', input.path + '/', ORIGIN + input.path, input.path.replace('/api/', '//api/'), input.path.replace('/account/', '/account/%2e%2e/')]) {
      assert.throws(() => validateAccountRequest({ ...input, path }));
    }
    for (const body of [null, [], 'fixture', { nickname: '字'.repeat(50000) }]) {
      assert.throws(() => validateAccountRequest({ ...input, body }));
    }
  }
});
test('account settings keep the bearer and do not invalidate concurrent session reads', async t => {
  for (const input of settingsRequests) await t.test(input.path, async () => {
    const started = deferred(), pendingSession = deferred();
    const calls = [], writes = [];
    const user = { id: 'u1', username: 'alice', nickname: 'Alice' };
    const receipt = input === unlink ? { ok: true, user } : { user };
    const f = fixture({ store: { read: async () => token, write: async value => writes.push(value) },
      fetch: async (url, init) => {
        calls.push({ url, ...init });
        if (url.endsWith('/session')) { started.resolve(); return pendingSession.promise; }
        return response(receipt);
      } });
    const session = f.client.request({ path: '/api/account/session' });
    await started.promise;
    assert.deepEqual(await f.client.request({ ...input, headers: { Authorization: 'renderer-value' }, origin: 'https://evil.example' }), receipt);
    pendingSession.resolve(response({ user }));
    assert.deepEqual(await session, { user });
    assert.deepEqual(writes, []);
    assert.equal(calls[1].url, ORIGIN + input.path);
    assert.equal(calls[1].method, input.method);
    assert.equal(calls[1].body, JSON.stringify(input.body));
    assert.equal(calls[1].headers.Authorization, `Bearer ${token}`);
    assert.equal(calls[1].headers['X-Brclio-Client'], 'native');
    assert.equal(calls[1].headers.Origin, undefined);
  });
});
test('settings cancel Google handoff and reject a late poll response without replacing the current account', async t => {
  for (const input of settingsRequests) await t.test(input.path, async () => {
    const id = 'fixture_device_0123456789';
    const started = deferred(), pendingPoll = deferred();
    const writes = [];
    const user = { id: 'u1' };
    const receipt = input === unlink ? { ok: true, user } : { user };
    let pollSignal;
    const f = fixture({ store: { read: async () => token, write: async value => writes.push(value) }, delay: async () => {},
      fetch: async (url, init) => {
        if (url.endsWith('/device/start')) return response({ id, url: `${ORIGIN}/api/account/google/start?device=${id}` });
        if (url.includes('/device/poll?')) { pollSignal = init.signal; started.resolve(); return pendingPoll.promise; }
        assert.equal(init.headers.Authorization, `Bearer ${token}`);
        return response(receipt);
      } });
    const handoff = assert.rejects(f.client.google(), /取消/);
    await started.promise;
    assert.deepEqual(await f.client.request(input), receipt);
    assert.equal(pollSignal.aborted, true);
    // A response that won the network abort race must still never reach the token store.
    pendingPoll.resolve(response({ token: 'late-google-token-fixture', user: { id: 'u2' } }));
    await handoff;
    assert.deepEqual(writes, []);
  });
});
test('unlink requires confirmation and keeps credentials bound to this operation', async () => {
  for (const patch of [{ confirmed: false }, { confirmed: 'true' }, { expectedUserId: '' }, { expectedUserId: 1 }, { provider: 'unknown' }]) {
    assert.throws(() => validateAccountRequest({ ...unlink, body: { ...unlink.body, ...patch } }), /确认/);
  }
  let stored = token, result, waitForReply;
  const f = fixture({
    store: { read: async () => stored, write: async () => assert.fail('unlink must never replace a login') },
    fetch: async () => waitForReply ? waitForReply() : response(result),
  });
  const user = { id: 'u1', providers: ['password'] };
  for (const receipt of [{ user }, { ok: true, user: { id: 'elsewhere' } }, { ok: true, user, token: 'unrelated-login' }]) {
    result = receipt;
    await assert.rejects(f.client.request(unlink), /刷新关联状态/);
  }
  result = { ok: true, user };
  assert.deepEqual(await f.client.request({ ...unlink, body: { ...unlink.body, provider: 'github' } }), result);
  const start = deferred(), finish = deferred();
  waitForReply = () => { start.resolve(); return finish.promise; };
  const stale = assert.rejects(f.client.request(unlink), /刷新关联状态/);
  await start.promise;
  stored = 'replacement-fixture-bearer';
  finish.resolve(response(result));
  await stale;
  f.client.close();
});
test('duplicate email failures preserve the safe message used by the login fallback', async () => {
  const message = '该邮箱已注册，请登录后在账号设置中设置昵称、账号和密码';
  const f = fixture({ fetch: async () => response({ error: message, code: 'EMAIL_EXISTS' }, 409) });
  for (const path of ['/api/account/code', '/api/account/register']) {
    await assert.rejects(f.client.request({ path, method: 'POST', body: { email: 'alice@example.com' } }), error => {
      assert.equal(error.message, message);
      assert.equal(error.status, 409);
      return true;
    });
  }
  assert.equal(f.saved(), null);
});
test('native sessions persist privately and auth results never expose bearer tokens', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-account-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createAccountStore(directory);
  assert.equal(await store.read(), null);
  await store.write(token);
  assert.equal(await createAccountStore(directory).read(), token);
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(directory, 'account-session.json'))).mode & 0o777, 0o600);
  const calls = [];
  const f = fixture({ store, fetch: async (url, init) => { calls.push({ url, ...init }); return response({ token, user: { id: 'u1' }, csrf: 'csrf-fixture' }); } });
  const result = await f.client.request({ path: '/api/account/login', method: 'POST', body: { identifier: 'alice', password: 'fixture' } });
  assert.deepEqual(result, { user: { id: 'u1' }, csrf: 'csrf-fixture' });
  await f.client.request({ path: '/api/account/session' });
  assert.equal(calls[1].headers.Authorization, `Bearer ${token}`);
  assert.equal(calls[1].headers['X-Brclio-Client'], 'native');
  assert.equal(calls[1].headers.Origin, undefined);
  assert.equal(calls[1].redirect, 'manual');
  assert.equal(calls[1].credentials, 'omit');
  assert.equal(calls[1].url, ORIGIN + '/api/account/session');
});
test('offline suggestions use only the currently saved, verified and unexpired native account', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-suggestion-owner-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createAccountStore(directory);
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  const grant = (id, exp = expiry) => Buffer.from(JSON.stringify({ typ: 'account', mode: 'native', id, exp })).toString('base64url') + '.fixture';
  const alice = grant('alice'), bob = grant('bob');
  let session = { user: { id: 'alice' } };
  const client = createAccountClient({ store, fetch: async () => response(session) });
  const verify = () => client.request({ path: '/api/account/session?include=suggestionUnreadCount' });
  await store.write(alice);
  assert.equal(await client.suggestionOwner(), null, 'legacy sessions need one successful lookup');
  await verify();
  assert.equal(await createAccountStore(directory).suggestionOwner(), 'alice', 'the binding survives a restart');
  await store.write(bob);
  await store.rememberSuggestionOwner(alice, 'alice'); // A late lookup for the old token.
  assert.equal(await client.suggestionOwner(), null);
  session = { user: { id: 'bob' } };
  await verify();
  assert.equal(await client.suggestionOwner(), 'bob');
  session = { user: null };
  await verify();
  assert.equal(await client.suggestionOwner(), null, 'a server rejection clears the offline identity');
  const expired = grant('bob', expiry - 7200);
  await store.write(expired);
  await store.rememberSuggestionOwner(expired, 'bob');
  assert.equal(await client.suggestionOwner(), null);
  await store.write(null);
  assert.equal(await client.suggestionOwner(), null);
});
test('logout sends the old bearer and clears local state even if server unavailable', async () => {
  const f = fixture({ fetch: async (_url, init) => {
    if (init.method === 'POST' && init.body) return response({ token, user: { id: 'u1' } });
    assert.equal(init.headers.Authorization, `Bearer ${token}`);
    return response({ error: 'Offline' }, 503);
  } });
  await f.client.request({ path: '/api/account/login', method: 'POST', body: {} });
  await assert.rejects(f.client.request({ path: '/api/account/logout', method: 'POST' }), /Offline/);
  assert.equal(f.saved(), null);
});
for (const provider of ['google', 'github']) test(provider + ' handoff opens its trusted browser URL and polls with verifier proof', async () => {
  const id = 'fixture_device_0123456789';
  const bytes = Buffer.alloc(32, 7);
  const verifier = bytes.toString('base64url');
  let polls = 0;
  const opened = [];
  const f = fixture({ randomBytes: () => bytes, pollInterval: 0, delay: async () => {}, openExternal: async url => opened.push(url),
    fetch: async (url, init) => {
      if (url.endsWith('/device/start')) {
        const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        assert.deepEqual(JSON.parse(init.body), provider === 'google' ? { challenge } : { challenge, provider });
        return response({ id, url: `${ORIGIN}/api/account/${provider}/start?device=${id}` });
      }
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('id'), id);
      assert.equal(parsed.searchParams.get('verifier'), verifier);
      return response(++polls === 1 ? { pending: true } : { token, user: { id: 'u2' } });
    } });
  const handoff = provider === 'google' ? f.client.google() : f.client.oauth(provider);
  assert.deepEqual(await handoff, { user: { id: 'u2' } });
  assert.equal(f.saved(), token);
  assert.deepEqual(opened, [`${ORIGIN}/api/account/${provider}/start?device=${id}`]);
  assert.equal(polls, 2);
});
test('untrusted OAuth links, redirects, HTML and oversized responses are rejected', async () => {
  const id = 'fixture_device_0123456789';
  for (const url of [`https://evil.example/api/account/google/start?device=${id}`, `${ORIGIN}/other?device=${id}`, `${ORIGIN}/api/account/google/start?device=other`, `https://user@tools.brclio.com/api/account/google/start?device=${id}`]) {
    const f = fixture({ fetch: async () => response({ id, url }) });
    await assert.rejects(f.client.google(), /登录链接无效/);
    assert.deepEqual(f.opened, []);
  }
  for (const value of [new Response('', { status: 302, headers: { Location: 'https://evil.example' } }),
    new Response('<html>challenge</html>', { status: 403, headers: { 'Content-Type': 'text/html' } }),
    response({ padding: 'x'.repeat(MAX_BYTES) })]) {
    const f = fixture({ fetch: async () => value });
    await assert.rejects(f.client.request({ path: '/api/account/session' }));
  }
});
test('registration invitations travel only in the device request, never the OAuth URL', async () => {
  const id = 'fixture_device_0123456789';
  for (const provider of ['google', 'github']) {
    const trustedUrl = `${ORIGIN}/api/account/${provider}/start?device=${id}`;
    const f = fixture({ delay: async () => {}, fetch: async (url, init) => {
      if (url.endsWith('/device/start')) {
        const input = JSON.parse(init.body);
        assert.equal(input.inviteCode, 'ABCDEF987654');
        assert.equal(input.provider || 'google', provider);
        assert.equal(input.expectedUserId, undefined);
        return response({ id, url: trustedUrl });
      }
      assert.equal(new URL(url).searchParams.has('inviteCode'), false);
      return response({ token, user: { id: 'u2' } });
    } });
    assert.deepEqual(await f.client.oauth(provider, 'abcdef987654'), { user: { id: 'u2' } });
    assert.deepEqual(f.opened, [trustedUrl]);
  }
  const f = fixture();
  for (const invalid of ['123', 'ABCDEF123456&next=x', 'zzzzzzzzzzzz', 123456789012, ['ABCDEF123456']])
    await assert.rejects(f.client.oauth('google', invalid), /邀请码无效/);
  assert.equal(f.calls.length, 0);
});
test('browser handoff binds the selected provider and exact device URL', async () => {
  const id = 'fixture_device_0123456789';
  for (const provider of ['github', 'google']) {
    const url = `${ORIGIN}/api/account/${provider}/start?device=${id}`;
    const other = provider === 'github' ? 'google' : 'github';
    for (const invalid of [url.replace(provider, other), url + '&extra=1', url + '&device=' + id, url + '#fragment']) {
      const f = fixture({ fetch: async () => response({ id, url: invalid }) });
      await assert.rejects(f.client.oauth(provider), /登录链接无效/);
      assert.deepEqual(f.opened, []);
    }
  }
  const f = fixture();
  await assert.rejects(f.client.oauth('unsupported'), /不支持/);
  assert.equal(f.calls.length, 0);
});
test('a pending GitHub handoff blocks Google and rejects a poll arriving after cancellation', async () => {
  const id = 'fixture_device_0123456789';
  const started = deferred(), pendingPoll = deferred();
  let signal;
  const f = fixture({ delay: async () => {}, fetch: async (url, init) => {
    if (url.endsWith('/device/start')) return response({ id, url: `${ORIGIN}/api/account/github/start?device=${id}` });
    signal = init.signal;
    started.resolve();
    return pendingPoll.promise;
  } });
  const handoff = assert.rejects(f.client.oauth('github'), /取消/);
  await started.promise;
  await assert.rejects(f.client.google(), /当前浏览器登录/);
  f.client.cancelOAuth();
  assert.equal(signal.aborted, true);
  pendingPoll.resolve(response({ token, user: { id: 'u2' } }));
  await handoff;
  assert.equal(f.saved(), null);
});
test('cancelling a pending browser handoff rejects and does not persist a token', async () => {
  const id = 'fixture_device_0123456789';
  const f = fixture({ fetch: async () => response({ id, url: `${ORIGIN}/api/account/google/start?device=${id}` }),
    openExternal: async () => { f.client.cancelGoogle(); } });
  await assert.rejects(f.client.google(), /取消/);
  assert.equal(f.saved(), null);
});

for (const provider of ['google', 'github']) test(provider + ' linking keeps the native session and waits for local confirmation', async () => {
  const id = 'fixture_binding_0123456789', expectedUserId = 'alice';
  const email = 'provider@example.com', user = { id: expectedUserId, providers: ['password', provider] };
  let challenge, confirmed = 0;
  const writes = [];
  const f = fixture({ delay: async () => {}, store: { read: async () => token, write: async value => writes.push(value) },
    fetch: async (url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer ' + token);
      const target = new URL(url);
      if (target.pathname === '/api/account/device/link/start') {
        const input = JSON.parse(init.body);
        assert.deepEqual(input, { challenge: input.challenge, provider, expectedUserId });
        challenge = input.challenge;
        return response({ id, url: ORIGIN + '/api/account/' + provider + '/start?device=' + id });
      }
      const proof = init.body ? JSON.parse(init.body) : Object.fromEntries(target.searchParams);
      assert.equal(proof.id, id);
      assert.equal(crypto.createHash('sha256').update(proof.verifier).digest('base64url'), challenge);
      if (target.pathname === '/api/account/device/poll') return response({ pending: false, linkReady: true, provider, email });
      assert.equal(target.pathname, '/api/account/device/link');
      assert.equal(init.method, 'POST');
      confirmed++;
      return response({ ok: true, user });
    } });
  await assert.rejects(f.client.linkOAuth(provider), /账号/);
  assert.deepEqual(await f.client.linkOAuth(provider, expectedUserId), { linkReady: true, provider, email });
  assert.equal(confirmed, 0);
  await assert.rejects(f.client.confirmLinkOAuth(provider, 'other-user'), /失效/);
  assert.deepEqual(await f.client.confirmLinkOAuth(provider, expectedUserId), { ok: true, user });
  await assert.rejects(f.client.confirmLinkOAuth(provider, expectedUserId), /失效/);
  await f.client.linkOAuth(provider, expectedUserId);
  f.client.cancelOAuth();
  await assert.rejects(f.client.confirmLinkOAuth(provider, expectedUserId), /失效/);
  assert.equal(confirmed, 1);
  assert.deepEqual(writes, []);
});

test('a login grant is rejected while binding, even if returned by the server', async () => {
  const id = 'fixture_binding_0123456789';
  const f = fixture({ delay: async () => {}, fetch: async url => url.includes('/link/start') ?
    response({ id, url: ORIGIN + '/api/account/google/start?device=' + id }) :
    response({ user: { id: 'another' }, token }) });
  await assert.rejects(f.client.linkOAuth('google', 'alice'), /未完成/);
  await assert.rejects(f.client.confirmLinkOAuth('google', 'alice'), /失效/);
  assert.equal(f.saved(), null);
});
