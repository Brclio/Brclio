import {test} from 'node:test';
import assert from 'node:assert/strict';
import {handleAdmin} from '../src/admin.js';
import {createSession} from '../src/auth.js';
import {digest, seal} from '../src/accounts-crypto.js';
import {handleAccount} from '../src/accounts.js';
import {emptyAccountIndex, appDataPath, userPath} from '../src/account-store.js';
import {adjustMembership, membershipPath} from '../src/membership.js';
import {repositoryFixture} from './fixtures/private-record-store.js';

const origin = 'https://admin.example';
const admin = 'owner@gmail.com';
const env = {ADMIN_EMAIL: admin, ACCOUNT_ADMIN_EMAIL: admin, SESSION_SECRET: 'isolated-test-only-secret-for-admin-accounts',
  GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret', ACCOUNT_LIMITER: {limit: async () => ({success: true})}};
const prefix = '/api/admin/accounts';
const indexPath = 'users/_index.json';
const history = appDataPath('user-1', 'brclio-admin');
const credentials = userPath('user-1', 'credentials');
const sid = 'private-login';
const sessionKey = await digest(sid);
const exp = Math.floor(Date.now() / 1000) + 3600;
const browserToken = await seal({typ: 'account', id: 'user-1', csrf: 'user-csrf', sid, mode: 'web', exp}, env.SESSION_SECRET);
const accountCookie = '__Host-brclio_user=' + browserToken;

async function fixture(n = 2, intercept) {
  const index = emptyAccountIndex(), files = {[indexPath]: index};
  for (let i = 0; i < n; i++) {
    const id = 'user-' + i, email = i ? 'reader' + i + '@example.com' : admin;
    const username = 'Member' + i;
    index.emails[email] = id;
    index.usernames[username.toLowerCase()] = id;
    index.google['private-sub-' + i] = id;
    files[userPath(id, 'profile')] = {version: 1, id, username, nickname: '读者' + i, email, emailVerified: true,
      providers: ['google', 'password', 'private-provider'], privateField: 'private-profile'};
    files[userPath(id, 'credentials')] = {version: 1, password: {hash: 'private-hash'}, passwordPlaintext: 'private-value',
      googleSub: 'private-sub-' + i, sessions: {[sessionKey]: {mode: 'web', exp}, 'private-legacy': {mode: 'web', exp: 100},
        'private-native': {mode: 'native', exp: null}}, future: true};
  }
  index.verifications['private@example.com'] = {hash: 'private-value'};
  index.devices = {first: {userId: 'user-1'}, second: {userId: 'user-0'}, pending: {}};
  index.deviceLinks = {first: {owner: {id: 'user-1'}}, second: {owner: {id: 'user-0'}}};
  const repo = repositoryFixture(files, intercept);
  const deps = {accountStore: repo.store, readConfig: async () => null};
  const session = await createSession(env, 'accounts');
  const cookie = session.cookie.split(';')[0];
  function call(path = prefix, body, options = {}) {
    return handleAdmin(new Request(origin + path, {
      method: body === undefined ? 'GET' : 'PUT',
      headers: {origin, cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf, ...options.headers},
      body: JSON.stringify(body)
    }), {...env, ...options.env}, deps);
  }
  async function current() {
    const response = await call(prefix + '?q=reader1%40example.com');
    assert.equal(response.status, 200);
    return (await response.json()).accounts[0];
  }
  const update = (account, input, options) => call(prefix + '/' + account.id,
    {revision: account.revision, reason: '人工核实', ...input}, options);
  const user = path => handleAccount(new Request(origin + '/api/account/' + path, {headers: {cookie: accountCookie}}), env, deps);
  return {repo, call, current, update, user};
}

test('only a matching admin session reaches user records, with Origin, CSRF and maintenance checks before writes', async () => {
  const f = await fixture();
  for (const cookie of ['', accountCookie, '__Host-brclio_admin=' + browserToken]) {
    assert.equal((await f.call(prefix, undefined, {headers: {cookie, Authorization: 'Bearer ' + browserToken}})).status, 401);
  }
  const passwordSession = await createSession(env), headers = {cookie: passwordSession.cookie.split(';')[0]};
  for (const ACCOUNT_ADMIN_EMAIL of [undefined, 'someone@example.com']) {
    assert.equal((await f.call(prefix, undefined, {headers, env: {ACCOUNT_ADMIN_EMAIL}})).status, 404);
    const result = await f.call('/api/admin/overview', undefined, {headers, env: {ACCOUNT_ADMIN_EMAIL}});
    assert.deepEqual((await result.json()).modules.map(m => m.id), ['update-proxy', 'feedback']);
  }
  const matching = await f.call('/api/admin/overview', undefined, {headers});
  assert.deepEqual((await matching.json()).modules.map(m => m.id), ['update-proxy', 'feedback', 'accounts']);
  const account = {id: 'user-1', revision: 'a'.repeat(43)};
  for (const headers of [{'X-CSRF-Token': ''}, {origin: 'https://wrong.example'}, {'Sec-Fetch-Site': 'cross-site'}])
    assert.equal((await f.update(account, {action: 'disable'}, {headers})).status, 403);
  const frozen = {env: {DATA_MIGRATION_READ_ONLY: 'true'}};
  const denied = await f.update(account, {action: 'disable'}, frozen);
  assert.equal(denied.status, 503);
  assert.equal((await denied.json()).code, 'DATA_MIGRATION_READ_ONLY');
  assert.equal(f.repo.calls.length, 0);
  assert.equal((await (await f.call(prefix, undefined, frozen)).json()).readOnly, true);
  assert.equal(f.repo.updates.length, 0);
});

test('one paged snapshot includes each indexed account once, with only selected metadata and bounded repository access', async () => {
  const f = await fixture(23);
  const first = await f.call();
  assert.equal(first.headers.get('Cache-Control'), 'no-store');
  const result = await first.json();
  assert.equal(result.accounts.length, 10);
  assert.equal(result.total, 23);
  assert.equal(result.accounts[0].isAdmin, true);
  assert.equal(result.accounts[1].sessionCount, 2);
  assert.deepEqual(result.accounts[1].providers, ['google', 'password']);
  assert.doesNotMatch(JSON.stringify(result), /private-|passwordPlaintext|credentials|googleSub|sessions/);
  assert.ok(!JSON.stringify(result).includes(sessionKey));
  assert.ok(f.repo.calls.length <= 44);
  assert.ok(f.repo.calls.filter(c => c.path.startsWith('/contents/')).every(c => c.ref === 'commit-0'));
  assert.equal((await (await f.call(prefix + '?page=3')).json()).accounts.length, 3);
  for (const q of ['ＭＥＭＢＥＲ２２', 'reader22@ex', 'USER-22']) {
    const page = await (await f.call(prefix + '?q=' + encodeURIComponent(q))).json();
    assert.deepEqual(page.accounts.map(a => a.id), ['user-22']);
  }
  for (const q of ['private-sub-', 'private@example.com'])
    assert.equal((await (await f.call(prefix + '?q=' + q)).json()).total, 0);
  for (const page of ['0', '-1', '1.5', '1e3', '00001'])
    assert.equal((await f.call(prefix + '?page=' + page)).status, 400);
});

test('legacy provider-only profiles and broken rows do not hide other accounts', async () => {
  const f = await fixture(3);
  await f.repo.store.transaction(async tx => {
    const index = await tx.read(indexPath);
    delete index.usernames.member1;
    delete index.emails['reader1@example.com'];
    tx.write(indexPath, index);
    tx.write(userPath('user-1', 'profile'), {id: 'user-1', providers: ['google']});
    tx.write(userPath('user-2', 'profile'), {id: 'invalid'});
  });
  const {accounts} = await (await f.call()).json();
  assert.equal(accounts.length, 3);
  assert.equal(accounts.find(row => row.id === 'user-1').username, 'user-1');
  assert.deepEqual(accounts.find(row => row.id === 'user-2'), {id: 'user-2', unavailable: true});
  assert.equal(accounts[0].isAdmin, true);
});

test('account actions revoke web and device access in one commit, preserving other accounts and membership', async () => {
  const f = await fixture(), member = await f.current();
  assert.equal((await (await f.user('session')).json()).user.id, member.id);
  const granted = await f.update(member, {action: 'extend', days: 2});
  assert.equal(granted.status, 200);
  const {account} = await granted.json();
  assert.equal(account.membership.active, true);
  assert.equal((await (await f.user('membership')).json()).expiresAt, account.membership.expiresAt);
  const disabled = await f.update(account, {action: 'disable'});
  assert.equal(disabled.status, 200);
  const row = (await disabled.json()).account;
  assert.equal(row.disabled, true);
  assert.equal(row.sessionCount, 0);
  assert.equal(row.lastAction.action, 'disable');
  assert.equal(row.lastAction.actor, admin);
  assert.equal(row.lastAction.reason, '人工核实');
  assert.equal(f.repo.read(history).entries.length, 2);
  assert.equal(f.repo.updates.length, 2);
  assert.deepEqual(f.repo.read(indexPath).devices, {second: {userId: 'user-0'}, pending: {}});
  assert.deepEqual(f.repo.read(indexPath).deviceLinks, {second: {owner: {id: 'user-0'}}});
  assert.equal(f.repo.read(credentials).future, true);
  assert.deepEqual(f.repo.read(credentials).sessions, {});
  assert.equal(f.repo.read(membershipPath(member.id)).expiresAt, account.membership.expiresAt);
  assert.equal((await f.user('membership')).status, 401);
  assert.equal((await f.update(row, {action: 'enable'})).status, 200);
  assert.equal((await f.user('membership')).status, 401);
  assert.equal(f.repo.read(credentials).disabled, false);
  assert.doesNotMatch(JSON.stringify(f.repo.read(history)), /private-|password|googleSub|sessions/);
  assert.ok(f.repo.calls.every(c => !c.path.includes('/billing/')));
});

test('self lockout, extra fields, bad operations, mismatched IDs and old revisions cannot overwrite a newer grant', async () => {
  const f = await fixture();
  const [owner, member] = (await (await f.call()).json()).accounts;
  for (const action of ['signOut', 'disable']) assert.equal((await f.update(owner, {action})).status, 403);
  for (const input of [{action: 'disable', reason: ' '}, {action: 'disable', reason: 'x'.repeat(121)}, {action: 'enable', disabled: true},
    {action: 'delete'}, {action: 'extend', days: 0}, {action: 'revoke', days: 1}, {action: 'extend', days: 30, benefits: []},
    {action: 'extend', days: 1, revision: ''}, {action: 'setExpiry', expiresAt: 'tomorrow'}])
    assert.equal((await f.update(member, input)).status, 400);
  assert.equal((await f.update({...member, id: 'missing'}, {action: 'disable'})).status, 404);
  assert.equal((await f.update({...member, id: owner.id}, {action: 'extend', days: 2})).status, 409);
  assert.equal((await f.update(member, {action: 'enable'})).status, 409);
  assert.equal(f.repo.updates.length, 0);
  const action = {action: 'extend', days: 1};
  const [one, two] = await Promise.all([f.update(member, action), f.update(member, action)]);
  assert.deepEqual([one.status, two.status].sort(), [200, 409]);
  assert.equal((await f.update(member, action)).status, 409);
  assert.equal(f.repo.updates.length, 1);
  const fresh = await f.current();
  const path = membershipPath(member.id);
  await f.repo.store.transaction(async tx => tx.write(path, adjustMembership(await tx.read(path), action)));
  assert.equal((await f.update(fresh, {action: 'revoke'})).status, 409);
  assert.equal(f.repo.read(history).entries.length, 1);
  assert.ok(Date.parse(f.repo.read(path).expiresAt) > Date.parse(fresh.membership.expiresAt));
});

test('verified administrator membership is automatic and cannot be overwritten through the account console', async () => {
  const f = await fixture();
  const [owner, reader] = (await (await f.call()).json()).accounts;
  assert.deepEqual(owner.membership, {active: true, permanent: true, expiresAt: null});
  assert.equal(reader.membership.permanent, false);
  for (const input of [{action: 'unsetPermanent'}, {action: 'setPermanent'}, {action: 'extend', days: 1},
    {action: 'setExpiry', expiresAt: new Date(Date.now()+86400000).toISOString()}, {action: 'revoke'}])
    assert.equal((await f.update(owner, input)).status, 403);
  assert.equal(f.repo.updates.length, 0);
  assert.ok(!f.repo.current().has(membershipPath(owner.id)));

  await f.repo.store.transaction(async tx => {
    const path = userPath(owner.id, 'profile');
    tx.write(path, {...await tx.read(path), emailVerified: false});
  });
  const unverified = (await (await f.call()).json()).accounts[0];
  assert.equal(unverified.isAdmin, false);
  assert.equal(unverified.membership.permanent, false);
  assert.equal((await f.update(unverified, {action: 'disable'})).status, 403);
});

test('permanent grants are audited, survive normal sign-outs, and never overwrite finite membership or billing', async () => {
  const f = await fixture(), reader = await f.current();
  const path = membershipPath(reader.id);
  const grant = {...adjustMembership(null, {action: 'extend', days: 8}), invitationRewards: {rewardHours: 48}};
  await f.repo.store.transaction(tx => tx.write(path, grant));
  const before = await f.current();
  const set = {action: 'setPermanent'}, unset = {action: 'unsetPermanent'};
  for (const extra of [{reason: ''}, {days: 5}, {permanent: true}, {expiresAt: 'tomorrow'}])
    assert.equal((await f.update(before, {...set, ...extra})).status, 400);
  assert.equal((await f.update(before, set, {env: {DATA_MIGRATION_READ_ONLY: 'true'}})).status, 503);
  assert.equal((await f.update(before, unset)).status, 409);
  const results = await Promise.all([f.update(before, set), f.update(before, set)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const permanent = await f.current();
  assert.deepEqual(permanent.membership, {active: true, permanent: true, expiresAt: grant.expiresAt});
  assert.equal(permanent.lastAction.action, 'setPermanent');
  assert.equal(permanent.isAdmin, false);
  const live = await (await f.user('membership')).json();
  assert.equal(live.permanent, true);
  assert.ok(live.active && Date.parse(live.expiresAt) > Date.parse(grant.expiresAt));
  assert.deepEqual(live.permissions, {xhsOriginalVideo: true, xhsProfileBatch: true});
  assert.equal((await f.user('apps/brclio-admin/data')).status, 404);
  for (const input of [set, {action: 'revoke'}, {action: 'extend', days: 5}, {action: 'setExpiry', expiresAt: grant.expiresAt}])
    assert.equal((await f.update(permanent, input)).status, 409);
  assert.equal((await f.update(before, unset)).status, 409);
  const signedOut = (await (await f.update(permanent, {action: 'signOut'})).json()).account;
  assert.deepEqual(signedOut.membership, permanent.membership);
  assert.equal((await f.user('membership')).status, 401);
  const restored = (await (await f.update(signedOut, unset)).json()).account;
  assert.deepEqual(restored.membership, before.membership);
  assert.deepEqual(f.repo.read(path), grant);
  assert.deepEqual(f.repo.read(history).entries.map(e => [e.action, e.previousPermanent, e.permanent]), [
    ['setPermanent', false, true], ['signOut', true, true], ['unsetPermanent', true, false]
  ]);
  assert.ok(f.repo.calls.every(c => !c.path.includes('/billing/')));
});

test('permanent membership for never-paid and expired users restores the correct nonmember state', async () => {
  for (const expired of [false, true]) {
    const f = await fixture(), path = membershipPath('user-1');
    if (expired) await f.repo.store.transaction(tx => tx.write(path,
      adjustMembership(null, {action: 'extend', days: 1}, Date.now() - 2 * 86400000)));
    const original = await (await f.user('membership')).json();
    assert.equal(original.active, false);
    const member = await f.current();
    const grant = (await (await f.update(member, {action: 'setPermanent'})).json()).account;
    assert.equal((await (await f.user('membership')).json()).permanent, true);
    assert.equal((await f.update(grant, {action: 'unsetPermanent'})).status, 200);
    assert.deepEqual(await (await f.user('membership')).json(), original);
    assert.equal(f.repo.current().has(path), expired);
  }
});

test('upstream errors are redacted and partial writes never become visible', async () => {
  const f = await fixture(2, call => {
    if (call.path === '/git/trees') throw new Error('private-repository-secret');
  });
  const result = await f.update(await f.current(), {action: 'disable'});
  assert.equal(result.status, 503);
  assert.doesNotMatch(await result.text(), /private-/);
  assert.ok(f.repo.read(credentials).sessions[sessionKey]);
  assert.equal(f.repo.updates.length, 0);
});
