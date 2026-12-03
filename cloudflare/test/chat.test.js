import {test} from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {chatImageManifest} from '../src/chat-upload.js';
import {handleAccount} from '../src/accounts.js';
import {digest, seal} from '../src/accounts-crypto.js';
import {repositoryFixture} from './fixtures/private-record-store.js';

const origin = 'https://tools.brclio.com';
const root = 'rooms/general/v1';
const allow = {limit: async () => ({success: true})};

async function fixture(initial = {}, intercept) {
  const repo = repositoryFixture(initial, intercept, 'chat');
  const env = {SESSION_SECRET: 'brclio-chat-account-session-testing-secret', ACCOUNT_LIMITER: allow, ACCOUNT_AUTH_LIMITER: allow};
  const records = new Map(), headers = {};
  for (const id of ['alice', 'bob']) {
    const sid = crypto.randomUUID(), csrf = crypto.randomUUID(), exp = Math.floor(Date.now() / 1000) + 600;
    const token = await seal({id, typ: 'account', mode: 'native', sid, csrf, exp}, env.SESSION_SECRET);
    records.set('users/' + id + '/profile.json', {id, nickname: id.toUpperCase(), email: id + '@private.test'});
    records.set('users/' + id + '/credentials.json', {sessions: {[await digest(sid)]: {mode: 'native', exp}}});
    headers[id] = {Authorization: 'Bearer ' + token, 'X-Brclio-Client': 'native'};
  }
  const deps = {accountStore: {snapshot: () => ({read: path => records.get(path)})}, chatStore: repo.store};
  const request = (id, route, body) => handleAccount(new Request(origin + '/api/account/chat/' + route, {
    method: body ? 'POST' : 'GET', headers: {'Content-Type': 'application/json', ...(headers[id] || {})},
    body: body && JSON.stringify({expectedUserId: id, ...body})
  }), env, deps);
  return {repo, deps, request};
}
async function success(response) {
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result;
}
const message = text => ({requestId: crypto.randomUUID(), text});

test('room requires an active account, takes the author from its session, and publishes each request once', async () => {
  const f = await fixture();
  assert.equal((await f.request(null, 'sync')).status, 401);
  const body = {...message('hello'), author: 'someone else', seq: 400};
  assert.equal((await f.request('alice', 'messages', {...body, expectedUserId: 'bob'})).status, 409);
  const one = await success(await f.request('alice', 'messages', body));
  assert.equal(one.message.author, 'ALICE');
  assert.equal(one.message.authorId, 'alice');
  assert.equal(one.message.seq, 1);
  assert.deepEqual(await success(await f.request('alice', 'messages', body)), one);
  assert.equal((await f.request('bob', 'messages', body)).status, 409);
  assert.equal((await f.request('alice', 'messages', {...body, text: 'changed'})).status, 409);
  const concurrent = await Promise.all(['alice', 'bob'].map(async id =>
    (await success(await f.request(id, 'messages', message('sent together')))).message.seq));
  assert.deepEqual(concurrent.sort(), [2, 3]);
  assert.equal(f.repo.updates.length, 3);
  const page = f.repo.read(root + '/pages/0/0.json');
  assert.deepEqual(page.messages.map(row => row.seq), [1, 2, 3]);
  assert.doesNotMatch(JSON.stringify(page), /private\.test/);
});

test('initial sync uses the rolling seven-day boundary; manual sync covers long offline gaps with bounded pages', async () => {
  const cutoff = Date.now() - 7 * 86400000, dates = [cutoff - 10 * 86400000, cutoff - 60_000, cutoff + 60_000, Date.now() - 2000].map(t => new Date(t).toISOString());
  const seqDate = seq => seq === 1 ? dates[0] : seq < 91 ? dates[1] : seq < 117 ? dates[2] : dates[3];
  const initial = {};
  const days = [];
  for (let seq = 1; seq <= 355; seq++) {
    const createdAt = seqDate(seq), day = createdAt.slice(0, 10), n = Math.floor((seq - 1) / 32);
    if (seq > 1 && days.at(-1)?.day !== day) days.push({day, first: seq});
    const page = initial[root + '/pages/0/' + n + '.json'] ||= {version: 1, messages: []};
    page.messages.push({seq, createdAt, text: '中文 🍵\n    {\n    } ' + seq,
      images: [{name: '茶杯「一」.png'}]});
  }
  initial[root + '/head.json'] = {version: 1, count: 355, lastAt: dates[3], days};
  const f = await fixture(initial);
  const first = await success(await f.request('alice', 'sync'));
  assert.equal(first.after, 90); assert.equal(first.through, 320); assert.equal(first.until, 355); assert.equal(first.more, true);
  assert.deepEqual([first.pages[0].first, first.pages.at(-1).last], [91, 320]);
  const partial = first.pages[0], {start, end, total} = partial.range;
  const stored = Buffer.from(f.repo.current().get(root + '/pages/0/2.json'), 'utf8');
  assert.equal(total, stored.length);
  const fragment = stored.subarray(start, end + 1);
  assert.equal(partial.size, fragment.length);
  const hash = createHash('sha1').update('blob ' + fragment.length + '\0').update(fragment).digest('hex');
  assert.equal(partial.sha, hash);
  assert.deepEqual(JSON.parse('[' + fragment.toString('utf8') + ']').map(m => m.seq), [91, 92, 93, 94, 95, 96]);
  assert.ok(first.pages.slice(1).every(page => !page.range));
  const next = await success(await f.request('alice', 'sync?after=320&until=355'));
  assert.equal(next.more, false); assert.equal(next.pages[0].first, 321);
  assert.match(next.pages[0].url, /^https:\/\/raw\.githubusercontent\.com\//);
  const old = await success(await f.request('bob', 'sync?after=1'));
  assert.equal(old.pages[0].first, 2);
  assert.deepEqual((await success(await f.request('bob', 'sync?after=355'))).pages, []);
  assert.equal((await f.request('bob', 'sync?after=356')).status, 409);
  assert.equal((await f.request('bob', 'sync?after=1&after=2')).status, 400);
});

test('verified images join the message commit and are downloadable directly; replay survives an expired receipt', async () => {
  const f = await fixture(), sha = 'a'.repeat(40);
  const metadata = {sha, name: 'clipboard.png', size: 8, mime: 'image/png'};
  let expired = false;
  f.deps.verifyChatImage = async (_env, user, receipt) => {
    if (user !== 'alice' || receipt !== 'signed' || expired) throw Object.assign(new Error(), {status: 400});
    return metadata;
  };
  const body = {...message(''), images: ['signed']};
  const one = await success(await f.request('alice', 'messages', body));
  assert.deepEqual(one.message.images, [metadata]);
  assert.equal(f.repo.updates.length, 1);
  const file = await success(await f.request('bob', 'images/' + sha));
  assert.equal(file.sha, sha); assert.equal(file.size, 8); assert.ok(file.url.includes('/images/aa/aa/' + sha));
  expired = true;
  assert.deepEqual(await success(await f.request('alice', 'messages', body)), one);
  const denied = await f.request('bob', 'messages', {...body, requestId: crypto.randomUUID()});
  assert.equal(denied.status, 400); assert.equal((await denied.json()).code, 'CHAT_IMAGE_RECEIPT_INVALID');
  assert.equal((await f.request('bob', 'images/' + 'b'.repeat(40))).status, 404);
  assert.equal(f.repo.updates.length, 1);
});

test('binary links and download listings are limited to the image SHA and the chat repository', async () => {
  const sha = 'a'.repeat(40), target = root + '/images/aa/aa/' + sha + '/original';
  const account = repositoryFixture(), chat = repositoryFixture({}, undefined, 'chat');
  for (const candidate of [account, chat]) {
    const state = await candidate.store.snapshot();
    await assert.rejects(state.listDownloadFiles('users/alice'), /Invalid download directory/);
    await assert.rejects(candidate.store.transaction(tx => tx.linkVerifiedBlob('users/alice/profile.json', sha)), /Invalid verified blob/);
  }
  await assert.rejects(account.store.transaction(tx => tx.linkVerifiedBlob(target, sha)), /Invalid verified blob/);
  await assert.rejects(chat.store.transaction(tx => tx.linkVerifiedBlob(target, 'b'.repeat(40))), /Invalid verified blob/);
  assert.equal(account.updates.length + chat.updates.length, 0);
});

test('eight 25-part images and message publish in one commit within the free subrequest limit on two ref conflicts', async () => {
  let conflicts = 0;
  const f = await fixture({}, call => call.path === '/git/refs/heads/main' && conflicts++ < 2 ? new Response(null, {status: 422}) : null);
  const images = new Map();
  const size = 99_999_999, sha = 'a'.repeat(40);
  for (let i = 0; i < 8; i++) {
    const parts = Array.from({length: 25}, (_, n) => createHash('sha1').update(i + '-' + n).digest('hex'));
    parts.forEach((part, n) => f.repo.blobSizes.set(part, n === 24 ? 3_999_999 : 4_000_000));
    const manifest = await chatImageManifest(sha, size, parts);
    images.set(String(i), {size, sha, parts, manifest, mime: 'image/png', name: '茶.png'});
  }
  f.deps.verifyChatImage = async (env, user, receipt) => images.get(receipt);
  const posted = await success(await f.request('alice', 'messages', {...message(''), images: [...images.keys()]}));
  assert.equal(f.repo.updates.length, 1); assert.equal(posted.message.images.length, 8);
  assert.ok(f.repo.calls.length + 8 < 50, 'includes eight additional session/authentication and token requests');
  const tree = f.repo.calls.find(call => call.path === '/git/trees').body.tree;
  assert.equal(tree.filter(item => item.path.includes('/chunks/')).length, 200);
  assert.ok(!JSON.stringify(posted).includes('parts'));
  assert.notEqual(posted.message.images[0].manifest, posted.message.images[1].manifest);
  const countBeforeDownload = f.repo.calls.length;
  const [first, second] = [...images.values()];
  const requestImage = item => f.request('bob', 'images/' + sha + '?manifest=' + item.manifest);
  const firstFile = await success(await requestImage(first));
  assert.equal(firstFile.sha, sha); assert.equal(firstFile.size, size); assert.equal(firstFile.manifest, first.manifest);
  assert.deepEqual(firstFile.parts.map(p => p.sha), first.parts);
  assert.ok(f.repo.calls.length - countBeforeDownload <= 4);
  assert.deepEqual((await success(await requestImage(second))).parts.map(p => p.sha), second.parts);
  assert.equal((await f.request('bob', 'images/' + 'b'.repeat(40) + '?manifest=' + first.manifest)).status, 404);
  assert.equal((await f.request('bob', 'images/' + sha)).status, 404);
});
