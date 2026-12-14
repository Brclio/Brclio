'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { createAccountStore, createAccountClient } = require('./account.cjs');
const { createMembershipCache } = require('./membership-cache.cjs');

const sessionPath = '/api/account/session';
const memberPath = '/api/account/membership';
const startup = { path: memberPath, startupMembershipSync: true };
const logout = { path: '/api/account/logout', method: 'POST', body: {} };
const login = id => ({ path: '/api/account/login', method: 'POST', body: { identifier: id } });
const minute = 60000;

// Keep both real disk stores across simulated application launches. Only the
// account service, keychain and clock are replaced.
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-launch-membership-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const keychain = new Map();
  const protection = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    async encryptStringAsync(value) {
      const id = randomBytes(24);
      keychain.set(id.toString('hex'), value);
      return id;
    },
    async decryptStringAsync(id) { return { result: keychain.get(id.toString('hex')) }; }
  };
  const f = { time: Date.UTC(2026, 11, 6, 12), online: true, calls: [], expiry: {}, users: new Map() };
  const fetch = async (url, options) => {
    const pathname = new URL(url).pathname;
    const token = options.headers.Authorization?.slice('Bearer '.length);
    const userId = f.users.get(token);
    f.calls.push({ pathname, userId });
    if (!f.online) throw new Error('offline');
    if (pathname.endsWith('/login')) {
      const { identifier } = JSON.parse(options.body);
      const bearer = randomBytes(24).toString('hex');
      f.users.set(bearer, identifier);
      return Response.json({ user: { id: identifier }, token: bearer });
    }
    if (pathname === '/api/account/password/devices') return f.onPassword(JSON.parse(options.body));
    if (pathname === memberPath + '/orders') return f.onOrders();
    if (pathname === sessionPath) return f.onSession ? f.onSession(token) : Response.json({ user: userId ? { id: userId } : null });
    if (pathname === memberPath) {
      if (f.onMembership) return f.onMembership(userId);
      if (!userId) return Response.json({ error: 'login required' }, { status: 401 });
      const end = f.expiry[userId];
      const active = end > f.time;
      return Response.json({ userId, active, expiresAt: end ? new Date(end).toISOString() : null,
        permissions: { xhsOriginalVideo: active, xhsProfileBatch: active } });
    }
    if (pathname.endsWith('/logout')) { f.users.delete(token); return Response.json({ ok: true }); }
    throw new Error('Unexpected route ' + pathname);
  };
  f.store = createAccountStore(directory);
  f.open = options => createAccountClient({ store: f.store, fetch, now: () => f.time,
    membershipCache: createMembershipCache({ directory, safeStorage: protection }), ...options });
  f.memberReads = () => f.calls.filter(c => c.pathname === memberPath).length;
  return f;
}

test('login issues a local credential which expires during use and gets one new check after restart', async t => {
  const f = await fixture(t);
  f.expiry.alice = f.time + minute;
  const client = f.open();
  await client.request(login('alice'));
  const [member, sameMember] = await Promise.all([client.readXhsMembership(), client.request({ path: memberPath })]);
  assert.equal(member.active, true);
  assert.deepEqual(sameMember, member);
  assert.equal(f.memberReads(), 1);
  await client.request({ path: sessionPath + '?include=suggestionUnreadCount' });
  f.time += 2 * minute;
  f.online = false;
  const before = f.calls.length;
  assert.equal((await client.request({ path: memberPath })).permissions.xhsProfileBatch, false);
  assert.equal((await client.readXhsMembership()).active, false);
  assert.equal(f.calls.length, before);
  await client.close();

  f.online = true;
  const next = f.open();
  assert.equal((await next.readXhsMembership()).active, false);
  assert.equal((await next.request({ path: sessionPath, preferLocalSession: true })).user.id, 'alice');
  assert.deepEqual(f.calls.slice(before), [{pathname: memberPath, userId: 'alice'}]);
  await next.close();
});

test('offline restart immediately restores a verified account and honors expiry and logout', async t => {
  const f = await fixture(t);
  f.expiry.alice = f.time + minute;
  let client = f.open();
  await client.request(login('alice'));
  assert.equal((await client.readXhsMembership()).active, true);
  await client.close();
  f.online = false;
  client = f.open();
  const before = f.calls.length;
  assert.equal((await client.request({ path: sessionPath + '?include=suggestionUnreadCount', preferLocalSession: true })).user.id, 'alice');
  assert.equal((await client.readXhsMembership()).active, true);
  f.time += minute;
  assert.equal((await client.readXhsMembership()).active, false);
  assert.deepEqual(f.calls.slice(before), [{pathname: memberPath, userId: 'alice'}]);
  await client.close();
  client = f.open();
  assert.equal((await client.readXhsMembership()).active, false);
  assert.equal((await client.request({ path: sessionPath })).user.id, 'alice');
  await client.request(logout);
  assert.equal(await client.readXhsMembership(), null);
  assert.equal(await f.store.read(), null);
  await client.close();
  f.online = true;
  client = f.open();
  assert.equal((await client.request({ path: sessionPath })).user, null);
  await client.request(login('bob'));
  assert.equal((await client.readXhsMembership()).userId, 'bob');
  assert.equal((await client.readXhsMembership()).active, false);
  await client.close();
});

test('confirmed purchase refreshes once and later network errors leave the authorized session intact', async t => {
  const f = await fixture(t), client = f.open();
  await client.request(login('alice'));
  assert.equal((await client.readXhsMembership()).active, false);
  f.expiry.alice = f.time + minute;
  assert.equal((await client.request({ path: memberPath })).active, false);
  const query = { path: memberPath, membershipSync: true };
  const [a, b] = await Promise.all([client.request(query), client.request(query)]);
  assert.equal(a.active, true);
  assert.deepEqual(b, a);
  assert.equal(f.memberReads(), 2);
  f.online = false;
  await assert.rejects(client.request(query));
  assert.equal((await client.readXhsMembership()).active, true);
  await client.close();
});

test('permanent rights survive an offline restart and never outlive a downgrade, revocation or account switch', async t => {
  const f = await fixture(t);
  const permanent = { userId: 'alice', active: true, permanent: true, expiresAt: '9999-12-31T09:59:59.999Z',
    permissions: { xhsOriginalVideo: true, xhsProfileBatch: true } };
  f.onMembership = () => Response.json(permanent);
  let client = f.open();
  await client.request(login('alice'));
  assert.deepEqual(await client.readMembership(), { ...permanent, localCredential: true });
  await client.close();

  f.online = false;
  f.time += 10 * 365 * 86400000;
  client = f.open();
  assert.deepEqual(await client.request(startup), { ...permanent, localCredential: true });
  f.online = true;
  delete f.onMembership;
  f.expiry.alice = f.time + minute;
  const reduced = await client.readMembership(true);
  assert.equal(reduced.permanent, undefined);
  assert.equal(reduced.active, true);
  f.time += minute;
  assert.equal((await client.readXhsMembership()).active, false);
  f.onMembership = () => Response.json(permanent);
  assert.equal((await client.readMembership(true)).permanent, true);
  f.onMembership = () => Response.json({error: 'forbidden'}, {status: 403});
  const revoked = await client.readMembership(true);
  assert.equal(revoked.permanent, undefined);
  assert.equal(revoked.permissions.xhsProfileBatch, false);
  f.onMembership = () => Response.json(permanent);
  assert.equal((await client.readMembership(true)).permanent, true);
  await client.request(logout);
  delete f.onMembership;
  await client.request(login('bob'));
  const other = await client.readMembership();
  assert.equal(other.userId, 'bob');
  assert.equal(other.permanent, undefined);
  assert.equal(other.active, false);
  await client.close();
});

test('a session lookup started during sign-in waits for the replacement of a revoked bearer', async () => {
  const started = Promise.withResolvers(), proceed = Promise.withResolvers();
  let token = 'revoked-bearer', sessionReads = 0;
  const store = { read: async () => token, write: async value => { token = value; } };
  const client = createAccountClient({ store, membershipCache: { read: async () => null, write: async () => {}, clear: async () => {} },
    fetch: async (url, options) => {
      if (url.endsWith('/login')) {
        started.resolve(); await proceed.promise;
        return Response.json({ user: { id: 'bob' }, token: 'new-bearer' });
      }
      if (url.endsWith('/session')) {
        sessionReads++;
        return Response.json({ user: options.headers.Authorization === 'Bearer new-bearer' ? { id: 'bob' } : null });
      }
      return Response.json({ userId: 'bob', active: false, permissions: {} });
    } });
  const signing = client.request(login('bob'));
  await started.promise;
  const session = client.request({ path: sessionPath });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sessionReads, 0);
  proceed.resolve();
  assert.equal((await signing).user.id, 'bob');
  assert.equal((await session).user.id, 'bob');
  assert.equal(token, 'new-bearer');
  await client.close();
});

test('a successful login survives offline restart while its first membership lookup is still pending', async t => {
  const f = await fixture(t), client = f.open();
  const started = Promise.withResolvers(), response = Promise.withResolvers();
  f.onMembership = () => { started.resolve(); return response.promise; };
  await client.request(login('alice'));
  await started.promise;
  await client.close();
  f.online = false;
  const next = f.open();
  assert.equal((await next.request({ path: sessionPath })).user.id, 'alice');
  await assert.rejects(next.readXhsMembership(), /无法确认会员状态/);
  await next.close();
  response.reject(new Error('closed'));
});

test('upgrading a bearer during the startup lookup rebinds the credential and shares the in-flight result', async t => {
  const f = await fixture(t);
  let client = f.open();
  f.expiry.alice = f.time + minute;
  await client.request(login('alice'));
  assert.equal((await client.readXhsMembership()).active, true);
  const old = await f.store.read(), replacement = randomBytes(24).toString('hex');
  await client.close();
  f.onSession = token => {
    assert.equal(token, old);
    f.users.set(replacement, 'alice');
    return Response.json({ user: { id: 'alice' }, token: replacement });
  };
  const response = Promise.withResolvers();
  f.onMembership = () => response.promise;
  client = f.open();
  assert.equal((await client.readMembership()).active, true);
  const joined = client.request(startup);
  assert.deepEqual(await client.request({ path: sessionPath }), { user: { id: 'alice' } });
  assert.equal(await f.store.read(), replacement);
  assert.equal((await client.readXhsMembership()).active, true);
  response.resolve(Response.json({ userId: 'alice', active: false, expiresAt: null, permissions: {} }));
  assert.equal((await joined).active, false);
  assert.equal(f.memberReads(), 2);
  await client.close();
  f.online = false;
  const next = f.open();
  assert.equal((await next.request({ path: sessionPath })).user.id, 'alice');
  assert.equal((await next.readXhsMembership()).active, false);
  await next.close();
});

test('a confirmed session revocation during purchase refresh clears the local login and grant', async t => {
  const f = await fixture(t), client = f.open();
  f.expiry.alice = f.time + minute;
  await client.request(login('alice'));
  assert.equal((await client.readXhsMembership()).active, true);
  f.onMembership = () => Response.json({ error: '登录已失效' }, { status: 401 });
  await assert.rejects(client.request({ path: memberPath, refreshAfterPurchase: true }), /登录已失效/);
  assert.equal(await f.store.read(), null);
  assert.equal(await client.readXhsMembership(), null);
  await client.close();
});

test('revoked server login clears the account and membership cache for the next launch', async t => {
  const f = await fixture(t), client = f.open();
  f.expiry.alice = f.time + minute;
  await client.request(login('alice'));
  assert.equal((await client.readXhsMembership()).active, true);
  const token = await f.store.read();
  f.users.delete(token);
  assert.equal((await client.request({ path: sessionPath })).user, null);
  assert.equal(await f.store.read(), null);
  assert.equal(await client.readXhsMembership(), null);
  await client.close();
  // A stale bearer restored from an older account-session file cannot resurrect
  // the departed user's paid privileges after an offline restart.
  await f.store.write(token);
  f.online = false;
  const next = f.open();
  await assert.rejects(next.request({ path: sessionPath }));
  await assert.rejects(next.readXhsMembership());
  await next.close();
});

test('a delayed membership response cannot authorize a replacement account or survive its logout', async t => {
  const f = await fixture(t), client = f.open();
  await client.request(login('alice'));
  assert.equal((await client.readXhsMembership()).active, false);
  const started = Promise.withResolvers(), response = Promise.withResolvers();
  f.onMembership = () => { started.resolve(); return response.promise; };
  const old = client.request({ path: memberPath, refreshAfterPurchase: true });
  await started.promise;
  delete f.onMembership;
  await client.request(logout);
  await client.request(login('bob'));
  assert.equal((await client.readXhsMembership()).userId, 'bob');
  response.resolve(Response.json({ userId: 'alice', active: true,
    expiresAt: new Date(f.time + minute).toISOString(), permissions: { xhsOriginalVideo: true, xhsProfileBatch: true } }));
  await assert.rejects(old);
  assert.equal((await client.readXhsMembership()).active, false);
  await client.close();

  f.online = false;
  const next = f.open();
  assert.equal((await next.request({ path: sessionPath })).user.id, 'bob');
  assert.equal((await next.readXhsMembership()).active, false);
  await next.close();
});


test('password changes clear the native login and signed rights only after confirming sign out on all devices', async t => {
  const f = await fixture(t);
  f.expiry.alice = f.time + minute;
  const client = f.open();
  const change = sessionPolicy => client.request({ path: '/api/account/password/devices', method: 'POST',
    body: { currentPassword: 'old-fixture-password', newPassword: 'new-fixture-password', expectedUserId: 'alice', sessionPolicy } });
  await client.request(login('alice'));
  await client.readXhsMembership();
  const saved = await f.store.read();
  f.onPassword = () => Response.json({ error: 'wrong password' }, { status: 401 });
  await assert.rejects(change('signOutAll'), /wrong password/);
  f.onPassword = () => Response.json({ ok: true });
  await assert.rejects(change('signOutAll'), /未能确认/);
  f.onPassword = ({sessionPolicy}) => Response.json({ ok: true, passwordEnabled: true, sessionPolicy,
    ...(sessionPolicy === 'signOutAll' ? { signedOutAll: true } : {}) });
  await change('keepAll');
  assert.equal(await f.store.read(), saved);
  assert.equal((await client.readXhsMembership()).active, true);
  assert.equal(f.memberReads(), 1);
  await change('signOutAll');
  assert.equal(await f.store.read(), null);
  assert.equal(await client.readXhsMembership(), null);
  await client.close();
  f.online = false;
  const reopened = f.open();
  assert.equal(await reopened.readXhsMembership(), null);
  await reopened.close();
});

test('first lookup can recover without logging in again, and signed inactive or forbidden results revoke prior rights', async t => {
  const f = await fixture(t), client = f.open();
  f.expiry.alice = f.time + minute;
  f.onMembership = () => Response.json({ error: 'service unavailable' }, { status: 503 });
  await client.request(login('alice'));
  await assert.rejects(client.readMembership());
  await assert.rejects(client.readMembership());
  assert.equal(f.memberReads(), 1);
  delete f.onMembership;
  f.time += 31000;
  assert.equal((await client.readMembership()).active, true);
  for (const response of [
    () => Response.json({ userId: 'alice', active: false, expiresAt: null, permissions: {} }),
    () => Response.json({ error: 'forbidden' }, { status: 403 })
  ]) {
    f.onMembership = response;
    assert.equal((await client.readMembership(true)).active, false);
    assert.equal((await client.readMembership()).permissions.xhsOriginalVideo, false);
    delete f.onMembership;
    assert.equal((await client.readMembership(true)).active, true);
  }
  f.onMembership = () => Response.json({ userId: 'wrong-owner', active: true, permissions: {} });
  await assert.rejects(client.readMembership(true), /当前账号不符/);
  await assert.rejects(client.readMembership());
  await client.close();
  f.online = false;
  const next = f.open();
  await assert.rejects(next.readMembership());
  await next.close();
});

test('an authenticated order request rejecting the bearer invalidates the local credential', async t => {
  const f = await fixture(t), client = f.open();
  f.expiry.alice = f.time + minute;
  await client.request(login('alice'));
  assert.equal((await client.readMembership()).active, true);
  f.onOrders = () => Response.json({ error: '请先登录' }, { status: 401 });
  await assert.rejects(client.request({ path: memberPath + '/orders' }), /请先登录/);
  assert.equal(await client.readMembership(), null);
  assert.equal(await f.store.read(), null);
  await client.close();
});

test('logout denies native actions while the offline revocation queue is still saving', async t => {
  const f = await fixture(t);
  const enqueue = Promise.withResolvers(), release = Promise.withResolvers();
  const client = f.open({ pendingLogout: { enqueue() { enqueue.resolve(); return release.promise; },
    flush: async () => {}, close() {} } });
  f.expiry.alice = f.time + minute;
  await client.request(login('alice'));
  assert.equal((await client.readMembership()).active, true);
  const leaving = client.request(logout);
  await enqueue.promise;
  assert.equal(await client.readMembership(), null);
  assert.equal(await f.store.read(), null);
  release.resolve();
  await leaving;
  await client.close();
});

test('a finite legacy bearer cannot restore rights beyond its session expiry', async t => {
  const f = await fixture(t), client = f.open();
  const claims = { typ: 'account', mode: 'native', id: 'alice', exp: (f.time + minute) / 1000 };
  const token = Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
  f.users.set(token, 'alice');
  f.expiry.alice = f.time + 10 * minute;
  await f.store.write(token);
  assert.equal((await client.readMembership()).active, true);
  f.time += minute;
  f.online = false;
  await assert.rejects(client.readMembership());
  await client.close();
  const next = f.open();
  await assert.rejects(next.request({ path: sessionPath, preferLocalSession: true }));
  await assert.rejects(next.readMembership());
  await next.close();
});

test('each restart updates the local membership once, without waiting to open local tools', async t => {
  const f = await fixture(t);
  let client = f.open();
  assert.equal(await client.readMembership(), null);
  assert.equal(await client.request(startup), null);
  assert.deepEqual(f.calls, []);
  await client.request(login('alice'));
  assert.equal((await client.request(startup)).active, false);
  assert.equal(f.memberReads(), 1);
  let expiry = null;
  for (const newExpiry of [f.time + minute, f.time + 2 * minute, null]) {
    await client.close();
    client = f.open();
    const response = Promise.withResolvers();
    f.onMembership = () => response.promise;
    const before = f.memberReads();
    const previous = await client.readMembership();
    assert.equal(previous.active, Boolean(expiry));
    assert.equal(previous.expiresAt, expiry ? new Date(expiry).toISOString() : null);
    const joins = Promise.all([client.request(startup), client.request(startup)]);
    const account = await client.request({ path: sessionPath, preferLocalSession: true });
    assert.equal(account.user.id, 'alice');
    assert.deepEqual(await client.readXhsMembership(), previous);
    assert.equal(f.memberReads(), before + 1);
    expiry = newExpiry;
    const active = Boolean(expiry), expiresAt = expiry ? new Date(expiry).toISOString() : null;
    response.resolve(Response.json({ userId: 'alice', active, expiresAt,
      permissions: { xhsOriginalVideo: active, xhsProfileBatch: active } }));
    for (const member of await joins) {
      assert.equal(member.active, active);
      assert.equal(member.expiresAt, expiresAt);
    }
    assert.equal((await client.readXhsMembership()).active, active);
    assert.equal((await client.request(startup)).active, active);
    assert.equal(f.memberReads(), before + 1);
  }
  await client.close();
});

test('a transient startup failure preserves the cached credential and a revoked startup clears it', async t => {
  const f = await fixture(t);
  f.expiry.alice = f.time + minute;
  let client = f.open();
  await client.request(login('alice'));
  assert.equal((await client.request(startup)).active, true);
  await client.close();
  client = f.open();
  f.online = false;
  assert.equal((await client.request(startup)).active, true);
  assert.equal((await client.request(startup)).active, true);
  assert.equal(f.memberReads(), 2);
  await client.close();
  f.online = true;
  f.users.delete(await f.store.read());
  client = f.open();
  assert.equal(await client.request(startup), null);
  assert.equal(await client.readMembership(), null);
  assert.equal(await f.store.read(), null);
  assert.equal(f.memberReads(), 3);
  await client.close();
});

test('purchase confirmed during a pending startup lookup fetches fresh rights after that lookup settles', async t => {
  const f = await fixture(t);
  let client = f.open();
  await client.request(login('alice'));
  assert.equal((await client.request(startup)).active, false);
  await client.close();
  const response = Promise.withResolvers(), started = Promise.withResolvers();
  f.onMembership = () => { started.resolve(); return response.promise; };
  client = f.open();
  assert.equal((await client.readMembership()).active, false);
  await started.promise;
  delete f.onMembership;
  f.expiry.alice = f.time + minute;
  const purchase = client.request({ path: memberPath, membershipSync: true });
  response.resolve(Response.json({ userId: 'alice', active: false, expiresAt: null, permissions: {} }));
  assert.equal((await purchase).active, true);
  // Renderer reattachment reads the current credential, including later purchases.
  assert.equal((await client.request(startup)).active, true);
  assert.equal(f.memberReads(), 3);
  await client.close();
});
