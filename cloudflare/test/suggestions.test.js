import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {handleAccount} from '../src/accounts.js';
import {digest, seal} from '../src/accounts-crypto.js';
import {indexHeadPath as feedbackHead} from '../src/feedback-store.js';
import {commentPagePath, headPath, inboxPath, indexPath, topicDirectory} from '../src/suggestion-store.js';
import {repositoryFixture} from './fixtures/private-record-store.js';

const origin = 'https://tools.brclio.com', endpoint = origin + '/api/account/suggestions';
const topic = {requestId: crypto.randomUUID(), title: '批量复制', description: '希望一次处理多条路径'};
const allow = {limit: async () => ({success: true})};

async function fixture(initial = {}, intercept) {
  const repo = repositoryFixture(initial, intercept, 'suggestions');
  const env = {SESSION_SECRET: 'feature-suggestions-test-session-secret', ACCOUNT_LIMITER: allow, ACCOUNT_AUTH_LIMITER: allow};
  const accounts = new Map();
  const accountStore = {snapshot: async () => ({read: async path => accounts.get(path)})};
  const sessions = {};
  for (const [who, mode] of [['alice', 'web'], ['bob', 'native'], ['carol', 'native']]) {
    const sid = crypto.randomUUID(), csrf = crypto.randomUUID(), id = 'account-' + who, exp = Math.floor(Date.now() / 1000) + 3600;
    const token = await seal({typ: 'account', sid, id, csrf, mode, exp}, env.SESSION_SECRET);
    accounts.set('users/' + id + '/credentials.json', {sessions: {[await digest(sid)]: {mode, exp}}});
    accounts.set('users/' + id + '/profile.json', {id, email: who + '@private.test', username: who, nickname: who === 'alice' ? '小甲' : ''});
    sessions[who] = mode === 'web' ? {Cookie: '__Host-brclio_user=' + token, Origin: origin, 'X-CSRF-Token': csrf} : {Authorization: 'Bearer ' + token, 'X-Brclio-Client': 'native'};
  }
  const dependencies = {accountStore, suggestionStore: repo.store};
  const call = (who, method, path = '', body, headers = {}) => handleAccount(new Request(endpoint + path, {
    method, headers: {'Content-Type': 'application/json', ...(sessions[who] || {Origin: origin}), ...headers},
    ...(body === undefined ? {} : {body: JSON.stringify(body)})
  }), env, dependencies);
  const session = (who, query = '') => handleAccount(new Request(origin + '/api/account/session' + query,
    {headers: sessions[who]}), env, dependencies);
  return {repo, call, session, accounts, env, dependencies};
}
async function success(response) {
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data;
}
function verifyAdmin(f, who) {
  const id = 'account-' + who, profile = f.accounts.get('users/' + id + '/profile.json');
  f.env.ACCOUNT_ADMIN_EMAIL = profile.email;
  profile.emailVerified = true;
  f.accounts.set('users/_index.json', {emails: {[profile.email]: id}});
}

test('the optional startup badge reads only the authenticated inbox head and preserves the normal session on failure', async () => {
  const aliceHead = inboxPath(await digest('account-alice'));
  const bobHead = inboxPath(await digest('account-bob'));
  const include = '?include=suggestionUnreadCount';
  let unavailable = false;
  const f = await fixture({
    [aliceHead]: {version: 1, latestId: 21, readThrough: 18, lastOpenedId: 0, unreadCount: 3, items: [{id: 21}]}
  }, call => unavailable && call.path === '/contents/' + aliceHead ? new Response(null, {status: 503}) : null);
  const plain = await success(await f.session('alice'));
  assert.ok(!Object.hasOwn(plain, 'suggestionUnreadCount'));
  const anonymous = await success(await f.session(null, include));
  assert.equal(anonymous.user, null);
  assert.ok(!Object.hasOwn(anonymous, 'suggestionUnreadCount'));
  assert.equal(f.repo.calls.length, 0);

  assert.deepEqual(await success(await f.session('alice', include)), {...plain, suggestionUnreadCount: 3});
  const bob = await success(await f.session('bob', include + '&userId=account-alice'));
  assert.equal(bob.suggestionUnreadCount, 0);
  assert.deepEqual(f.repo.calls.filter(call => call.path.startsWith('/contents/')).map(call => call.path),
    [headPath, aliceHead, headPath, bobHead].map(path => '/contents/' + path));
  assert.equal(f.repo.updates.length, 0);

  unavailable = true;
  assert.deepEqual(await success(await f.session('alice', include)), plain);
});

test('the startup deadline releases the session, cancels inbox reads and preserves a shared token exchange', async t => {
  const f = await fixture();
  const plain = await success(await f.session('alice'));
  const startup = () => f.session('alice', '?include=suggestionUnreadCount').then(success);
  Object.assign(f.env, {GITHUB_APP_ID: '123', GITHUB_APP_INSTALLATION_ID: '456',
    GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey.export({type: 'pkcs8', format: 'pem'})});
  delete f.dependencies.suggestionStore;
  const tokenStarted = Promise.withResolvers(), tokenReady = Promise.withResolvers(), inboxStarted = Promise.withResolvers();
  const alicePath = '/contents/' + inboxPath(await digest('account-alice'));
  let blockInbox = false, tokenRequests = 0;
  f.dependencies.suggestionFetchImpl = (url, options) => {
    if (options.method === 'POST') {
      tokenRequests++;
      tokenStarted.resolve(options.signal);
      return tokenReady.promise;
    }
    if (blockInbox && new URL(url).pathname.endsWith(alicePath)) {
      inboxStarted.resolve(options.signal);
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), {once: true}));
    }
    return f.repo.fetchImpl(url, options);
  };
  t.mock.timers.enable({apis: ['setTimeout']});
  const waitingForToken = startup();
  const tokenSignal = await tokenStarted.promise;
  const fullList = f.call('bob', 'GET', '/notifications').then(success);
  t.mock.timers.tick(2500);
  assert.deepEqual(await waitingForToken, plain);
  assert.equal(tokenSignal.aborted, false);
  tokenReady.resolve(Response.json({token: 'ghs_' + 'x'.repeat(40), expires_at: new Date(Date.now() + 3600000).toISOString()}));
  assert.equal((await fullList).unreadCount, 0);
  assert.equal(tokenRequests, 1);
  assert.equal(f.repo.calls.filter(call => call.path === '').length, 1, 'the expired session summary must not resume repository reads');

  blockInbox = true;
  const waitingForInbox = startup();
  const inboxSignal = await inboxStarted.promise;
  t.mock.timers.tick(2499);
  assert.equal(inboxSignal.aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await waitingForInbox, plain);
  assert.equal(inboxSignal.aborted, true);
});

test('all accounts see the same suggestions, comments and atomic half-star totals across concurrent writes and retries', async () => {
  const f = await fixture({[feedbackHead]: {version: 1, page: 1}, 'feedback/v1/index/00000001.json': {version: 1, items: [{title: '私人诊断记录'}]}});
  const path = '/' + topic.requestId;
  const create = () => f.call('alice', 'POST', '', {...topic, author: '冒用', ratingCount: 99});
  const results = await Promise.all([create(), create()]);
  for (const result of results) {
    const {suggestion} = await success(result);
    assert.equal(suggestion.author, '小甲'); assert.equal(suggestion.category, '');
    assert.equal(suggestion.averageRating, null); assert.equal(suggestion.ratingCount, 0);
  }
  assert.equal(f.repo.updates.length, 1);
  assert.equal((await f.call('bob', 'POST', '', topic)).status, 409);
  assert.equal((await f.call('alice', 'POST', '', {...topic, title: '新内容'})).status, 409);

  const ratings = await Promise.all([
    f.call('alice', 'PUT', path + '/rating', {rating: 0.5}),
    f.call('bob', 'PUT', path + '/rating', {rating: 5})
  ]);
  for (const response of ratings) await success(response);
  const detail = await success(await f.call('alice', 'GET', path));
  assert.equal(detail.supportsReplies, true);
  assert.equal(detail.suggestion.ratingCount, 2); assert.equal(detail.suggestion.averageRating, 2.75); assert.equal(detail.suggestion.myRating, 0.5);
  const changed = await success(await f.call('alice', 'PUT', path + '/rating', {rating: 2}));
  assert.equal(changed.suggestion.averageRating, 3.5); assert.equal(changed.suggestion.ratingCount, 2);
  const commits = f.repo.updates.length;
  await success(await f.call('alice', 'PUT', path + '/rating', {rating: 2}));
  assert.equal(f.repo.updates.length, commits);

  const input = {requestId: crypto.randomUUID(), text: '可以支持空格吗？', author: '管理员'};
  const comment = () => f.call('bob', 'POST', path + '/comments', input);
  const comments = await Promise.all([comment(), comment(), f.call('alice', 'POST', path + '/comments', {requestId: crypto.randomUUID(), text: '我也需要'})]);
  for (const response of comments) await success(response);
  assert.equal((await f.call('alice', 'POST', path + '/comments', input)).status, 409);
  assert.equal((await f.call('bob', 'POST', path + '/comments', {...input, text: '不同的评论'})).status, 409);
  const other = await success(await f.call('bob', 'GET', path));
  assert.equal(other.suggestion.myRating, 5); assert.equal(other.suggestion.commentCount, 2);
  assert.equal(other.comments.length, 2); assert.equal(other.comments.find(item => item.id === input.requestId).author, 'bob');
  const listing = await success(await f.call('bob', 'GET'));
  assert.equal(listing.items.length, 1); assert.equal(listing.items[0].commentCount, 2); assert.equal(listing.items[0].averageRating, 3.5);
  for (const data of [listing, other]) assert.doesNotMatch(JSON.stringify(data), /account-alice|account-bob|private\.test|私人诊断记录|ratingUnits|member/);
  assert.deepEqual(f.repo.read(feedbackHead), {version: 1, page: 1});
  const touched = f.repo.calls.filter(call => call.path.startsWith('/contents/'));
  assert.ok(touched.length && touched.every(call => call.path.startsWith('/contents/suggestions/v1/')));
});

test('only a verified administrator can mark completion and the server rechecks the authenticated account on every write', async () => {
  const f = await fixture(), path = '/' + topic.requestId + '/completion';
  const input = {expectedUserId: 'account-bob', completed: true};
  const put = data => f.call('bob', 'PUT', path, data);
  verifyAdmin(f, 'bob');
  const session = await success(await f.session('bob', '?include=suggestionUnreadCount'));
  assert.equal(session.canManageSuggestions, true);
  assert.equal(Object.hasOwn(session.user, 'canManageSuggestions'), false);
  assert.equal(session.suggestionUnreadCount, 0);
  const startupReads = f.repo.calls.length;
  assert.equal((await f.call(null, 'PUT', path, input)).status, 401);
  assert.equal((await f.call('bob', 'POST', path, input)).status, 405);
  assert.equal((await f.call('bob', 'GET', path)).status, 405);
  assert.equal((await put({completed: true})).status, 409);
  assert.equal((await put({...input, expectedUserId: 'account-alice'})).status, 409);
  for (const completed of [undefined, null, 'true', 1, [], {}]) assert.equal((await put({...input, completed})).status, 400);

  f.accounts.set('users/account-alice/apps/brclio-admin/data.json', {permanent: true});
  assert.equal(Object.hasOwn(await success(await f.session('alice')), 'canManageSuggestions'), false);
  const forged = {expectedUserId: 'account-alice', completed: true, canManageSuggestions: true, isAdmin: true};
  assert.equal((await f.call('alice', 'PUT', path, forged)).status, 403);
  const profile = f.accounts.get('users/account-bob/profile.json');
  profile.emailVerified = false;
  assert.equal((await put(input)).status, 403);
  profile.emailVerified = true;
  f.accounts.get('users/_index.json').emails[profile.email] = 'account-carol';
  assert.equal((await put(input)).status, 403);
  assert.equal(Object.hasOwn(await success(await f.session('bob')), 'canManageSuggestions'), false);
  const {snapshot} = f.dependencies.accountStore;
  f.dependencies.accountStore.snapshot = async () => {
    const state = await snapshot();
    return {read: path => {
      if (path === 'users/_index.json') throw new Error('Index unavailable');
      return state.read(path);
    }};
  };
  const fallback = await success(await f.session('bob'));
  assert.equal(fallback.user.id, 'account-bob');
  assert.equal(Object.hasOwn(fallback, 'canManageSuggestions'), false);
  assert.equal((await put(input)).status, 503);
  assert.equal(f.repo.calls.length, startupReads);
});

test('a slow administrator index does not block the account session or its unread count', async t => {
  const f = await fixture();
  verifyAdmin(f, 'bob');
  const {snapshot} = f.dependencies.accountStore;
  const started = Promise.withResolvers(), index = Promise.withResolvers(), inboxRead = Promise.withResolvers();
  f.dependencies.accountStore.snapshot = async () => {
    const state = await snapshot();
    return {read: path => {
      if (path !== 'users/_index.json') return state.read(path);
      started.resolve();
      return index.promise;
    }};
  };
  f.dependencies.suggestionStore = {snapshot: async () => ({read: async (path, fallback) => {
    inboxRead.resolve();
    return fallback;
  }})};
  t.mock.timers.enable({apis: ['setTimeout']});
  const pending = f.session('bob', '?include=suggestionUnreadCount').then(success);
  await Promise.all([started.promise, inboxRead.promise]);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2500);
  const session = await pending;
  assert.equal(session.user.id, 'account-bob');
  assert.equal(session.suggestionUnreadCount, 0);
  assert.equal(Object.hasOwn(session, 'canManageSuggestions'), false);
  index.resolve(f.accounts.get('users/_index.json'));
  assert.equal((await success(await f.session('bob'))).canManageSuggestions, true);
});

test('completion is shared, reversible and idempotent without changing ratings, comments or the submitted category', async () => {
  const f = await fixture(), path = '/' + topic.requestId;
  verifyAdmin(f, 'bob');
  const mark = completed => f.call('bob', 'PUT', path + '/completion', {expectedUserId: 'account-bob', completed}).then(success);
  const submission = {...topic, category: '  批量整理  ', completed: true};
  const created = await success(await f.call('alice', 'POST', '', submission));
  assert.equal(created.suggestion.completed, false);
  assert.equal(created.suggestion.category, '批量整理');
  const {suggestion} = await success(await f.call('bob', 'PUT', path + '/rating', {rating: 4.5}));
  const before = f.repo.updates.length;
  for (const result of await Promise.all([mark(true), mark(true)])) {
    assert.deepEqual(result.suggestion, {...suggestion, completed: true});
  }
  assert.equal(f.repo.updates.length, before + 1);
  assert.equal((await success(await f.call('alice', 'GET'))).items[0].completed, true);
  assert.equal((await success(await f.call('alice', 'GET', path))).suggestion.completed, true);
  assert.equal((await success(await f.call('alice', 'POST', '', {...submission, completed: false}))).suggestion.completed, true);
  const comment = {requestId: crypto.randomUUID(), text: '已试用', completed: false};
  assert.equal((await success(await f.call('carol', 'POST', path + '/comments', comment))).suggestion.completed, true);
  assert.equal((await success(await f.call('alice', 'PUT', path + '/rating', {rating: 3.5, completed: false}))).suggestion.completed, true);
  assert.equal((await mark(false)).suggestion.completed, false);
  const saved = await success(await f.call('bob', 'GET', path));
  assert.deepEqual(saved.suggestion, {...suggestion, commentCount: 1, ratingCount: 2, averageRating: 4, completed: false});
  assert.equal(saved.comments[0].text, comment.text);
  assert.equal((await success(await f.call('alice', 'GET'))).items[0].completed, false);
});

test('session, CSRF, account switches and invalid submissions are rejected without mutating storage', async () => {
  const f = await fixture(), path = '/' + topic.requestId;
  for (const [method, suffix, data] of [['GET', ''], ['GET', path], ['POST', '', topic], ['PUT', path + '/rating', {rating: 5}], ['POST', path + '/comments', {requestId: crypto.randomUUID(), text: 'hi'}]]) {
    assert.equal((await f.call(null, method, suffix, data)).status, 401);
  }
  assert.equal((await f.call('alice', 'POST', '', topic, {'X-CSRF-Token': 'stale'})).status, 403);
  assert.equal((await f.call('alice', 'POST', '', topic, {Origin: 'https://foreign.test'})).status, 403);
  assert.equal((await f.call('bob', 'POST', '', {...topic, expectedUserId: 'account-alice'})).status, 409);
  for (const override of [{title: ' '}, {description: '\t'}, {title: '长'.repeat(101)}, {category: '类'.repeat(41)}, {requestId: [topic.requestId]}]) {
    assert.equal((await f.call('alice', 'POST', '', {...topic, ...override})).status, 400);
  }
  for (const rating of [0, 5.5, 2.25, true, '4.5', null]) assert.equal((await f.call('bob', 'PUT', path + '/rating', {rating})).status, 400);
  for (const text of ['', '\t', '长'.repeat(1001)]) assert.equal((await f.call('bob', 'POST', path + '/comments', {requestId: crypto.randomUUID(), text})).status, 400);
  assert.equal((await f.call('alice', 'GET', '?cursor=0')).status, 400);
  assert.equal((await f.call('alice', 'GET', '?cursor=1&cursor=1')).status, 400);
  assert.equal((await f.call('alice', 'GET', '?debug=1')).status, 400);
  assert.equal((await f.call('alice', 'POST', '?cursor=1', topic)).status, 400);
  assert.equal((await f.call('alice', 'GET', '/invalid')).status, 404);
  assert.equal((await f.call('alice', 'PUT', '', {})).status, 405);
  assert.equal(f.repo.calls.length, 0);
  assert.equal((await f.call('alice', 'GET', path)).status, 404);
  assert.equal((await f.call('alice', 'PUT', path + '/rating', {rating: 3})).status, 404);
  assert.equal((await f.call('alice', 'POST', path + '/comments', {text: 'abc', requestId: crypto.randomUUID()})).status, 404);
  assert.equal(f.repo.updates.length, 0);
});

test('suggestions and comments paginate newest first with stable older pages below the native byte limit', async () => {
  const f = await fixture();
  const ids = [];
  for (let i = 0; i < 12; i++) {
    const requestId = crypto.randomUUID(); ids.push(requestId);
    await success(await f.call('alice', 'POST', '', {requestId, title: '名'.repeat(100), category: '类'.repeat(40), description: '议'.repeat(3000)}));
  }
  const newest = await success(await f.call('bob', 'GET'));
  assert.deepEqual(newest.items.map(item => item.id), ids.slice(10).reverse()); assert.equal(newest.nextCursor, 1);
  const first = await success(await f.call('bob', 'GET', '?cursor=1'));
  assert.deepEqual(first.items.map(item => item.id), ids.slice(0, 10).reverse()); assert.equal(first.nextCursor, null);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 128 * 1024);
  assert.equal((await f.call('bob', 'GET', '?cursor=3')).status, 404);
  const comments = [], path = '/' + ids[0];
  for (let i = 0; i < 22; i++) {
    const requestId = crypto.randomUUID(); comments.push(requestId);
    await success(await f.call('bob', 'POST', path + '/comments', {requestId, text: '评'.repeat(1000)}));
  }
  const head = await success(await f.call('alice', 'GET', path));
  assert.deepEqual(head.comments.map(item => item.id), comments.slice(20).reverse()); assert.equal(head.nextCursor, 1);
  const older = await success(await f.call('alice', 'GET', path + '?cursor=1'));
  assert.deepEqual(older.comments.map(item => item.id), comments.slice(0, 20).reverse()); assert.equal(older.nextCursor, null);
  assert.ok(Buffer.byteLength(JSON.stringify(older)) < 128 * 1024);
});

test('unavailable or occupied storage cannot publish partial suggestions or access existing private feedback records', async () => {
  for (const intercept of [call => !call.path ? Response.json({private: false, default_branch: 'main'}) : null,
    call => call.path === '/git/refs/heads/main' ? new Response(null, {status: 409}) : null]) {
    const f = await fixture({}, intercept);
    assert.equal((await f.call('alice', 'POST', '', topic)).status, 503);
    assert.equal(f.repo.updates.length, 0);
  }
  const missing = await fixture({[headPath]: {version: 1, count: 1}});
  assert.equal((await missing.call('alice', 'POST', '', topic)).status, 503); assert.equal(missing.repo.updates.length, 0);
  const f = await fixture();
  await assert.rejects(f.repo.store.transaction(tx => tx.write(feedbackHead, {version: 1})), /Invalid suggestion record path/);
});

test('legacy profile names do not expose contact addresses in public suggestions or comments', async () => {
  const f = await fixture();
  const profile = f.accounts.get('users/account-alice/profile.json');
  profile.nickname = '客服（alice＠private.test）';
  const {suggestion} = await success(await f.call('alice', 'POST', '', topic));
  assert.equal(suggestion.author, 'alice');
  profile.username = 'alice@private.test';
  const {comment} = await success(await f.call('alice', 'POST', '/' + topic.requestId + '/comments', {requestId: crypto.randomUUID(), text: '试一下'}));
  assert.equal(comment.author, 'Brclio 用户');
  const board = await success(await f.call('bob', 'GET', '/' + topic.requestId));
  assert.doesNotMatch(JSON.stringify(board), /private\.test/);
});

test('replying to a legacy comment notifies its author and the topic owner once in the same commit', async () => {
  const directory = topicDirectory(topic.requestId), path = '/' + topic.requestId;
  const oldComment = {id: crypto.randomUUID(), author: 'bob', text: '原文😀'.repeat(125), createdAt: '2026-01-01T00:00:00Z'};
  const member = await digest('account-alice'), bob = await digest('account-bob');
  const f = await fixture({
    [headPath]: {version: 1, count: 1},
    [indexPath(1)]: {version: 1, items: [{id: topic.requestId, title: topic.title, description: topic.description,
      category: '', member, author: '小甲', createdAt: oldComment.createdAt, ratingUnits: 0, ratingCount: 0, commentCount: 1}]},
    [directory + '/location.json']: {version: 1, page: 1},
    [directory + '/comments/by-id/' + oldComment.id + '.json']: {version: 1, page: 1, member: bob},
    [commentPagePath(directory, 1)]: {version: 1, items: [oldComment]}
  });
  const input = {requestId: crypto.randomUUID(), replyToId: oldComment.id, text: '回复原文', author: '冒用', recipient: member};
  assert.equal((await success(await f.call('alice', 'GET', path))).suggestion.completed, false);
  const reply = () => f.call('carol', 'POST', path + '/comments', input);
  for (const response of await Promise.all([reply(), reply()])) {
    const {comment} = await success(response);
    assert.equal(comment.author, 'carol');
    assert.deepEqual(comment.replyTo, {id: oldComment.id, text: '原文😀'.repeat(40), author: 'bob'});
  }
  assert.equal(f.repo.updates.length, 1);
  const inbox = who => f.call(who, 'GET', '/notifications').then(success);
  const received = await inbox('bob');
  assert.equal(received.userId, 'account-bob');
  assert.equal(received.unreadCount, 1); assert.equal(received.latestId, 1);
  assert.deepEqual(received.items, [{id: 1, type: 'reply', topicId: topic.requestId, topicTitle: topic.title,
    commentId: input.requestId, commentPage: 1, author: 'carol', text: input.text, createdAt: received.items[0].createdAt, read: false}]);
  assert.deepEqual((await inbox('alice')).items, [{...received.items[0], type: 'comment'}]);
  assert.equal((await inbox('carol')).unreadCount, 0);
  assert.equal((await f.call('carol', 'POST', path + '/comments', {...input, replyToId: null})).status, 409);
  const otherId = crypto.randomUUID();
  await success(await f.call('alice', 'POST', '', {...topic, requestId: otherId}));
  assert.equal((await f.call('carol', 'POST', '/' + otherId + '/comments', input)).status, 404);
  await success(await f.call('bob', 'POST', path + '/comments', {...input, requestId: crypto.randomUUID()})); // replying to oneself
  assert.equal((await inbox('bob')).latestId, 1);
  assert.equal((await inbox('alice')).unreadCount, 2);
  // The inbox is addressed exclusively by the authenticated session.
  assert.equal((await f.call('carol', 'GET', '/notifications?userId=account-bob')).status, 400);
  assert.equal((await f.call(null, 'GET', '/notifications')).status, 401);
  assert.equal((await f.call('carol', 'PUT', '/notifications/read', {id: 1, expectedUserId: 'account-bob'})).status, 409);
  assert.equal((await f.call('alice', 'PUT', '/notifications/read', {id: 1}, {'X-CSRF-Token': 'other'})).status, 403);
  assert.equal((await f.call('carol', 'PUT', '/notifications/read', {id: 1})).status, 404);
  assert.equal((await inbox('bob')).unreadCount, 1);
  for (const replyToId of [{}, 'invalid', input.requestId]) assert.equal((await f.call('bob', 'POST', path + '/comments', {...input, replyToId})).status, 400);
  assert.doesNotMatch(JSON.stringify((await inbox('bob')).items), /account-|private\.test|member/);
});

test('inbox page cursors, individual reads and mark-through survive concurrent updates', async () => {
  const f = await fixture(), path = '/' + topic.requestId;
  await success(await f.call('alice', 'POST', '', topic));
  const post = () => f.call('bob', 'POST', path + '/comments', {requestId: crypto.randomUUID(), text: '建议'}).then(success);
  for (let i = 0; i < 21; i++) await post();
  const latest = await success(await f.call('alice', 'GET', '/notifications'));
  assert.deepEqual(latest.items.map(item => [item.id, item.type, item.commentPage]), [[21, 'comment', 2]]);
  assert.equal(latest.nextCursor, 1); assert.equal(latest.unreadCount, 21);
  const read = data => f.call('alice', 'PUT', '/notifications/read', {...data, expectedUserId: 'account-alice'}).then(success);
  for (const result of await Promise.all([read({id: 1}), read({id: 1})])) assert.equal(result.unreadCount, 20);
  await Promise.all([read({throughId: latest.latestId}), post()]);
  assert.equal((await read({throughId: latest.latestId})).unreadCount, 1);
  const newer = await success(await f.call('alice', 'GET', '/notifications'));
  assert.deepEqual(newer.items.map(item => [item.id, item.read]), [[22, false], [21, true]]);
  const archived = await success(await f.call('alice', 'GET', '/notifications?cursor=1'));
  assert.equal(archived.nextCursor, null); assert.equal(archived.items.length, 20); assert.ok(archived.items.every(item => item.read));
  assert.equal((await read({id: 2})).unreadCount, 1);
  assert.equal((await f.call('alice', 'GET', '/notifications?cursor=3')).status, 404);
  for (const args of [{}, {throughId: 2.5}, {id: 1, throughId: 2}, {id: 0}, {id: '1'}]) {
    assert.equal((await f.call('alice', 'PUT', '/notifications/read', args)).status, 400);
  }
});

test('a comment commit succeeds after two ref conflicts within the free Worker subrequest budget', async () => {
  let conflicts = 0;
  const f = await fixture({}, call => {
    if (call.path === '/git/refs/heads/main' && conflicts > 0) {
      conflicts--;
      return new Response(null, {status: 409});
    }
  });
  await success(await f.call('alice', 'POST', '', topic));
  // The 21st event rolls the inbox over into a separate archive record.
  for (let i = 0; i < 20; i++) await success(await f.call('bob', 'POST', '/' + topic.requestId + '/comments', {requestId: crypto.randomUUID(), text: '开始讨论'}));
  conflicts = 2;
  const before = f.repo.calls.length;
  const {suggestion} = await success(await f.call('bob', 'POST', '/' + topic.requestId + '/comments', {requestId: crypto.randomUUID(), text: '已使用'}));
  assert.equal(suggestion.commentCount, 21); assert.equal(conflicts, 0);
  // Allow two token issuances, five cold account reads, and two limiter calls.
  assert.ok(f.repo.calls.length - before + 9 <= 50);
});

test('a reply to an archived parent and two inbox rollovers fit together within the retry budget', async () => {
  let conflict = false;
  const f = await fixture({}, call => {
    if (call.path === '/git/refs/heads/main' && conflict) {
      conflict = false;
      return new Response(null, {status: 409});
    }
  });
  const path = '/' + topic.requestId + '/comments';
  await success(await f.call('alice', 'POST', '', topic));
  const parentId = crypto.randomUUID();
  await success(await f.call('bob', 'POST', path, {requestId: parentId, text: '原始讨论'}));
  for (let i = 0; i < 19; i++) await success(await f.call('bob', 'POST', path, {requestId: crypto.randomUUID(), text: '建议'}));
  for (let i = 0; i < 20; i++) await success(await f.call('alice', 'POST', path, {requestId: crypto.randomUUID(), text: '答复', replyToId: parentId}));
  conflict = true;
  const before = f.repo.calls.length;
  await success(await f.call('carol', 'POST', path, {requestId: crypto.randomUUID(), text: '请更新', replyToId: parentId}));
  assert.equal(conflict, false);
  assert.ok(f.repo.calls.length - before + 9 <= 50);
  for (const who of ['alice', 'bob']) {
    const inbox = await success(await f.call(who, 'GET', '/notifications'));
    assert.equal(inbox.unreadCount, 21); assert.equal(inbox.items[0].commentPage, 3);
  }
});
