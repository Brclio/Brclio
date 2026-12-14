import assert from 'node:assert/strict';
import {createHash, createHmac, generateKeyPairSync, randomUUID} from 'node:crypto';
import test from 'node:test';
import {handleAccount} from '../src/accounts.js';
import {digest, seal} from '../src/accounts-crypto.js';
import {accountAdminPath, adjustMembership, handlePaymentWebhook, MembershipAdjustmentError, membershipFromGrant, membershipPath, webhookPath} from '../src/membership.js';
import {repositoryFixture} from './fixtures/private-record-store.js';

const origin = 'https://tools.brclio.com';
const endpoint = '/api/account/membership';
const paymentOrigin = 'https://pay.bornforthis.cn';
const hmac = (secret, value) => createHmac('sha256', secret).update(value).digest('hex');
const sha = value => createHash('sha256').update(value).digest('hex');
const utc = ms => new Date(ms).toISOString();
const credentials = 'mock-only-server-signature-key-for-membership-unit-tests';
const sku = 'member_day';

async function fixture({meterTransport = false} = {}) {
  const user = randomUUID(), other = randomUUID();
  const env = {SESSION_SECRET: credentials, BRCLIO_PAY_API_SECRET: credentials, BRCLIO_PAY_WEBHOOK_SECRET: credentials + '/event',
    BRCLIO_PAY_CLIENT_ID: 'brclio', BRCLIO_PAY_PURCHASES_ENABLED: 'true',
    ACCOUNT_LIMITER: {limit: async () => ({success: true})}};
  const exp = Math.floor(Date.now()/1000) + 7200;
  const files = {}, tokens = {}, csrf = 'mock-csrf';
  for (const id of [user, other]) {
    const sid = randomUUID();
    tokens[id] = await seal({typ:'account', id, sid, csrf, exp, mode:'native'}, credentials);
    files['users/' + id + '/profile.json'] = {id, username: 'fixture'};
    files['users/' + id + '/credentials.json'] = {sessions: {[await digest(sid)]: {exp, mode:'native'}}};
  }
  const meter = {calls: 0, patches: 0, failPatches: new Set()};
  const repo = repositoryFixture(files, call => {
    if (call.method === 'PATCH' && meter.failPatches.has(++meter.patches)) return new Response(null, {status: 422});
  });
  const center = {catalog: {clientId: 'brclio', currency: 'CNY', mode: 'live', enabled: true, acceptingPayments: true, version: 1,
    providers: ['alipay', 'wechat'], channels: {alipay:['page','wap'], wechat:['native']}, skus: {[sku]: {enabled:true, subject:'模拟日会员', amount:'2.99', entitlement:'模拟权益'}}},
    orders: new Map(), createCount: 0, disabledAfterRead: false, dropOnce: false};
  const seenNonces = new Set();
  async function paymentFetch(url, options) {
    const parsed = new URL(url);
    assert.equal(parsed.origin, paymentOrigin);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    const h = options.headers, body = options.body || '', stamp = h['X-Brclio-Timestamp'], nonce = h['X-Brclio-Nonce'];
    assert.equal(h['X-Brclio-Client'], 'brclio');
    assert.equal(h['X-Brclio-Signature'], hmac(credentials, [options.method, parsed.pathname, stamp, nonce, sha(body)].join('\n')));
    assert.ok(!seenNonces.has(nonce)); seenNonces.add(nonce);
    if (parsed.pathname === '/api/v1/catalog') {
      await center.onCatalog?.();
      return Response.json(center.catalog);
    }
    if (parsed.pathname === '/api/v1/orders') {
      center.createCount++;
      if (center.disabledAfterRead) return Response.json({error: {code:'PAYMENTS_DISABLED', message:'never forward provider details'}}, {status:503});
      const input = JSON.parse(body);
      assert.equal(input.returnUrl, origin + '/account?order=' + input.productOrderId);
      let stored = center.orders.get(input.productOrderId);
      if (!stored) {
        const id = 'pay_' + randomUUID().replaceAll('-', '');
        stored = {id, clientId:'brclio', productOrderId:input.productOrderId, provider:input.provider, sku:input.sku, mode:'live', currency:'CNY',
          status:'PENDING', expiresAt:center.initialExpiresAt || utc(Date.now()+600000), amount:center.priceAtCreation || center.catalog.skus[input.sku].amount,
          checkoutUrl: paymentOrigin + '/checkout/' + id + '#token=unit-test-checkout'};
        center.orders.set(input.productOrderId, stored);
      }
      if (center.dropOnce) { center.dropOnce=false; throw new Error('Dropped mock response'); }
      return Response.json(stored);
    }
    const id = parsed.pathname.split('/').at(-1);
    const stored = [...center.orders.values()].find(order => order.id === id);
    assert.ok(stored, 'only order IDs created by this provider fixture are queried');
    return Response.json(stored);
  }
  const deps = {accountStore:repo.store, paymentFetch};
  if (meterTransport) {
    delete deps.accountStore;
    const pair = generateKeyPairSync('rsa', {modulusLength: 2048});
    Object.assign(env, repo.env, {GITHUB_APP_ID: '1', GITHUB_APP_INSTALLATION_ID: '2',
      GITHUB_APP_PRIVATE_KEY: pair.privateKey.export({type: 'pkcs8', format: 'pem'}).toString()});
    deps.accountFetchImpl = async (url, options) => {
      meter.calls++;
      if (url.includes('/access_tokens')) return Response.json({token:'ghs_' + 'z'.repeat(48), expires_at:utc(Date.now()+3000000)});
      return repo.fetchImpl(url, options);
    };
    deps.paymentFetch = (...args) => { meter.calls++; return paymentFetch(...args); };
  }
  const api = async (path = endpoint, method = 'GET', input, owner = user) => {
    const headers = {'X-Brclio-Client':'native', ...(owner ? {Authorization:'Bearer ' + tokens[owner]} : {}), ...(input ? {'Content-Type':'application/json'} : {})};
    const response = await handleAccount(new Request(origin+path, {method,headers,...(input ? {body:JSON.stringify(input)} : {})}), env, deps);
    return {status:response.status, ...await response.json()};
  };
  const buy = (changes = {}) => ({expectedUserId:user, requestId:randomUUID(), sku, amount:'2.99', provider:'alipay', channel:'page', ...changes});
  const create = (input, owner) => api(endpoint+'/orders', 'POST', input, owner);
  function event(order, custom = {}) {
    return {type:'payment.paid', id:'evt_' + order.id, mode:'live', createdAt:utc(Date.now()), data:{orderId:order.id,
      productOrderId:order.productOrderId, clientId:'brclio', sku:order.sku, amount:order.amount, currency:'CNY',
      tradeNo:'12345678901234567890', paidAt:utc(Date.now()), provider:order.provider, ...custom}};
  }
  async function deliver(ev, options = {}) {
    const body = JSON.stringify(ev), timestamp = String(options.timestamp || Math.floor(Date.now()/1000));
    const response = await handlePaymentWebhook(new Request(origin + webhookPath,
      {method:'POST', headers:{'X-Brclio-Event':ev.id, 'X-Brclio-Timestamp':timestamp, 'X-Brclio-Signature':options.signature || hmac(env.BRCLIO_PAY_WEBHOOK_SECRET, timestamp+'.'+body)}, body}), env, deps);
    return response.status;
  }
  return {env, user, other, tokens, center, deps, repo, meter, api, buy, create, event, deliver};
}

async function registration(f, username) {
  const email = username + '@example.com';
  const allow = f.env.ACCOUNT_LIMITER;
  Object.assign(f.env, {SMTP_EMAIL: 'test@example.com', SMTP_APP_PASSWORD: 'fixture-only',
    ACCOUNT_AUTH_LIMITER: allow, ACCOUNT_EMAIL_LIMITER: allow, ACCOUNT_EMAIL_GLOBAL_LIMITER: allow});
  let code;
  f.deps.sendRegistrationCode = async (_env, _email, value) => { code = value; };
  assert.equal((await f.api('/api/account/code', 'POST', {email}, null)).status, 200);
  return async inviteCode => {
    const input = {username, email, code, password: 'fixture-only', inviteCode};
    const result = await f.api('/api/account/register', 'POST', input, null);
    if (result.token) f.tokens[result.user.id] = result.token;
    return result;
  };
}

test('native membership requires a verified indexed administrator and follows the configured email without persisting a grant', async () => {
  const f = await fixture();
  f.env.ACCOUNT_ADMIN_EMAIL = '  OWNER@Example.com ';
  const owner = (await (await registration(f, 'owner'))('')).user.id;
  const get = (path = endpoint) => f.api(path, 'GET', null, owner);
  const commits = f.repo.updates.length;
  const result = await get();
  assert.deepEqual(result, {status: 200, userId: owner, active: true, permanent: true,
    expiresAt: '9999-12-31T09:59:59.999Z', permissions: {xhsOriginalVideo: true, xhsProfileBatch: true}});
  const rewards = await get(endpoint + '/rewards');
  assert.equal(rewards.permanent, true);
  assert.equal(rewards.expiresAt, result.expiresAt);
  assert.equal((await f.api(endpoint + '/trial', 'POST', {expectedUserId: owner}, owner)).status, 409);
  const blocked = await f.create(f.buy({expectedUserId: owner}), owner);
  assert.equal(blocked.code, 'PERMANENT_MEMBER');
  assert.equal(blocked.status, 409);
  assert.equal(f.center.createCount, 0);
  assert.equal(f.repo.updates.length, commits);
  assert.ok(!f.repo.current().has(membershipPath(owner)) && !f.repo.current().has(accountAdminPath(owner)));
  assert.equal((await f.api()).active, false);
  f.env.ACCOUNT_ADMIN_EMAIL = 'someone-else@example.com';
  assert.equal((await get()).active, false);
  f.env.ACCOUNT_ADMIN_EMAIL = 'owner@example.com';
  const profilePath = 'users/' + owner + '/profile.json';
  const original = f.repo.read(profilePath);
  for (const profile of [{...original, emailVerified: false}, {...original, email: 'reader@example.com'}, {...original, id: f.other}]) {
    await f.repo.store.transaction(tx => tx.write(profilePath, profile));
    assert.equal((await get()).active, false);
  }
  await f.repo.store.transaction(async tx => {
    tx.write(profilePath, original);
    const index = await tx.read('users/_index.json');
    index.emails[original.email] = f.other;
    tx.write('users/_index.json', index);
  });
  assert.equal((await get()).active, false);
  assert.equal((await f.api(endpoint, 'GET', null, f.other)).active, false);
});

test('permanent access leaves a pending order, invitation rewards and unclaimed trial usable after removal', async () => {
  const f = await fixture(), owner = (await (await registration(f, 'owner'))('')).user.id;
  const input = {expectedUserId: owner};
  const checkout = f.buy(input);
  const order = await f.create(checkout, owner);
  const event = f.event(f.center.orders.get(order.order.id));
  const override = permanent => f.repo.store.transaction(tx => tx.write(accountAdminPath(owner),
    {version: 1, permanent, revision: 1, entries: []}));
  await override(true);
  const get = (path = endpoint) => f.api(path, 'GET', null, owner);
  assert.equal((await get()).permanent, true);
  for (const request of [checkout, f.buy(input)]) {
    const denied = await f.create(request, owner);
    assert.equal(denied.code, 'PERMANENT_MEMBER');
    assert.equal(denied.checkoutUrl, undefined);
  }
  assert.equal(f.center.createCount, 1);
  assert.equal((await get(endpoint + '/orders')).orders[0].id, order.order.id);
  const invite = await f.api(endpoint + '/invite', 'POST', input, owner);
  assert.equal(invite.permanent, true);
  assert.equal((await (await registration(f, 'guest'))(invite.inviteCode)).status, 200);
  assert.equal(await f.deliver(event), 200);
  assert.equal(await f.deliver(event), 200);
  const grant = f.repo.read(membershipPath(owner));
  assert.equal(grant.invitationRewards.rewardHours, 48);
  assert.equal(grant.coverage[0][1] - grant.coverage[0][0], 72 * 3600000);
  assert.equal((await get()).permanent, true);
  assert.equal((await get(endpoint + '/rewards')).invitedCount, 1);
  assert.equal((await f.api(endpoint + '/trial', 'POST', input, owner)).status, 409);
  await override(false);
  const ordinary = await get();
  assert.equal(ordinary.expiresAt, grant.expiresAt);
  assert.equal(ordinary.active, true);
  assert.equal(ordinary.permanent, undefined);
  assert.equal((await f.api(endpoint + '/trial', 'POST', input, owner)).trial, 'claimed');
  assert.equal(Date.parse((await get()).expiresAt) - Date.parse(grant.expiresAt), 86400000);
  assert.equal(f.center.createCount, 1);
});

test('legacy users can invite but cannot claim a trial, and only a committed registration earns two days', async () => {
  const f = await fixture(), userId = f.user;
  const rewards = endpoint + '/rewards', invite = endpoint + '/invite', trial = endpoint + '/trial';
  const initial = {status: 200, userId, trial: 'ineligible', expiresAt: null, inviteCode: null, invitedCount: 0, firstPurchaseCount: 0, rewardHours: 0};
  assert.equal((await f.api(rewards, 'GET', null, null)).status, 401);
  assert.deepEqual(await f.api(rewards), initial);
  assert.equal((await f.api(trial, 'POST', {expectedUserId: userId})).status, 409);
  assert.equal((await f.api(invite, 'POST', {expectedUserId: f.other})).status, 409);
  assert.equal(f.repo.updates.length, 0);
  const issue = () => f.api(invite, 'POST', {expectedUserId: userId});
  const [one, two] = await Promise.all([issue(), issue()]);
  assert.deepEqual(one, two);
  const {inviteCode} = one;
  assert.match(inviteCode, /^[A-F0-9]{12}$/);
  assert.equal((await f.api()).active, false);
  const submit = await registration(f, 'invitee');
  const unknown = inviteCode === 'FFFFFFFFFFFF' ? '000000000000' : 'FFFFFFFFFFFF';
  for (const invalid of [unknown, 'not-a-code', {inviteCode}]) {
    assert.equal((await submit(invalid)).status, 400);
    assert.equal((await f.api()).active, false);
  }
  const before = f.repo.updates.length;
  const results = await Promise.all([submit(inviteCode.toLowerCase()), submit(inviteCode.toLowerCase())]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(f.repo.updates.length, before + 1, 'registration and inviter credit commit together');
  const guest = results.find(r => r.status === 200).user.id;
  const awarded = {...initial, inviteCode, expiresAt: (await f.api()).expiresAt, invitedCount: 1, rewardHours: 48};
  assert.deepEqual(await f.api(rewards), awarded);
  const grant = f.repo.read(membershipPath(userId));
  assert.equal(grant.coverage[0][1] - grant.coverage[0][0], 48 * 3600000);
  assert.equal((await f.api(endpoint, 'GET', null, guest)).active, false);
  assert.equal((await f.api(rewards, 'GET', null, guest)).trial, 'eligible');
  assert.equal((await f.api(trial, 'POST', {expectedUserId: userId}, guest)).status, 409);
  const claim = () => f.api(trial, 'POST', {expectedUserId: guest}, guest);
  const claimed = await Promise.all([claim(), claim()]);
  assert.deepEqual(claimed.map(r => [r.status, r.trial]), [[200, 'claimed'], [200, 'claimed']]);
  const member = await f.api(endpoint, 'GET', null, guest);
  assert.equal(member.active, true);
  assert.deepEqual(member.permissions, {xhsOriginalVideo: true, xhsProfileBatch: true});
  const [[start, end]] = f.repo.read(membershipPath(guest)).coverage;
  assert.equal(end - start, 86400000);
  assert.deepEqual(await f.api(rewards), awarded, 'a trial is not a paid referral');
  assert.equal(f.center.createCount, 0);
});

test('first paid referral credits exactly half each plan in addition to signup, excluding retries and renewals', async () => {
  const f = await fixture(), hour = 3600000;
  const {inviteCode} = await f.api(endpoint + '/invite', 'POST', {expectedUserId: f.user});
  let rewardHours = 0, count = 0;
  for (const [product, halfHours] of Object.entries({member_day: 12, member_week: 84, member_month: 360, member_year: 4380})) {
    f.center.catalog.skus[product] = {enabled: true, subject: product, amount: '2.99'};
    const submit = await registration(f, product);
    const guest = (await submit(inviteCode)).user.id;
    const before = Date.parse((await f.api()).expiresAt);
    const claim = await f.api(endpoint + '/trial', 'POST', {expectedUserId: guest}, guest);
    assert.equal(claim.trial, 'claimed');
    const expiry = Date.parse((await f.api(endpoint, 'GET', null, guest)).expiresAt);
    const purchase = async () => {
      const {order} = await f.create(f.buy({expectedUserId: guest, sku: product}), guest);
      return f.event(f.center.orders.get(order.id));
    };
    const first = await purchase();
    assert.equal(await f.deliver(first, {signature: '0'.repeat(64)}), 401);
    assert.equal(Date.parse((await f.api()).expiresAt), before);
    const commits = f.repo.updates.length;
    assert.deepEqual(await Promise.all([f.deliver(first), f.deliver(first)]), [200, 200]);
    assert.equal(f.repo.updates.length, commits + 1, 'the receipt, buyer and inviter share one commit');
    assert.equal(Date.parse((await f.api()).expiresAt), before + halfHours * hour);
    assert.equal(Date.parse((await f.api(endpoint, 'GET', null, guest)).expiresAt), expiry + 2 * halfHours * hour);
    assert.equal(await f.deliver(await purchase()), 200);
    assert.equal(Date.parse((await f.api(endpoint, 'GET', null, guest)).expiresAt), expiry + 4 * halfHours * hour);
    assert.equal(Date.parse((await f.api()).expiresAt), before + halfHours * hour, 'renewals pay the buyer only');
    rewardHours += 48 + halfHours;
    count++;
    assert.deepEqual(await f.api(endpoint + '/rewards'), {status: 200, userId: f.user, trial: 'ineligible',
      inviteCode, expiresAt: utc(before + halfHours * hour), invitedCount: count, firstPurchaseCount: count, rewardHours});
  }
  assert.deepEqual((await f.api(endpoint + '/orders')).orders, []);
});

test('two distinct paid orders racing for the first referral credit the original inviter only once', async () => {
  const f = await fixture();
  const {inviteCode} = await f.api(endpoint + '/invite', 'POST', {expectedUserId: f.user});
  const submit = await registration(f, 'buyer');
  const guest = (await submit(inviteCode)).user.id;
  const before = Date.parse((await f.api()).expiresAt);
  const purchase = async () => {
    const {order} = await f.create(f.buy({expectedUserId: guest, invitedBy: f.other}), guest);
    assert.equal(Object.hasOwn(order, 'invitedBy'), false);
    return f.center.orders.get(order.id);
  };
  const first = await purchase();
  first.status = 'CLOSED';
  const closed = await f.api(endpoint + '/orders/' + first.productOrderId, 'GET', null, guest);
  assert.equal(closed.order.paymentStatus, 'CLOSED');
  const second = await purchase();
  const paidAt = utc(Date.now());
  const events = [first, second].map(remote => f.event(remote, {paidAt}));
  assert.deepEqual(await Promise.all(events.map(event => f.deliver(event))), [200, 200]);
  assert.equal(Date.parse((await f.api()).expiresAt), before + 12 * 3600000);
  assert.equal((await f.api(endpoint, 'GET', null, f.other)).active, false);
  const buyer = await f.api(endpoint, 'GET', null, guest);
  assert.equal(Date.parse(buyer.expiresAt), Date.parse(paidAt) + 2 * 86400000);
  const trial = await f.api(endpoint + '/trial', 'POST', {expectedUserId: guest}, guest);
  assert.equal(trial.trial, 'claimed');
  assert.equal(Date.parse((await f.api(endpoint, 'GET', null, guest)).expiresAt), Date.parse(paidAt) + 3 * 86400000);
});

test('catalog follows live signed prices, providers and both switches; browser and native writes require original account authentication', async () => {
  const f = await fixture(), path = endpoint+'/catalog';
  const publicCatalog=await f.api(path,'GET',null,null);
  assert.equal(publicCatalog.status,200); assert.equal(publicCatalog.userId,undefined);
  assert.equal((await f.api(endpoint,'GET',null,null)).status,401);
  assert.equal((await f.api(endpoint+'/orders','GET',null,null)).status,401);
  assert.equal((await f.api()).active, false);
  const catalog = await f.api(path);
  assert.deepEqual(catalog.products.map(p => p.amount), ['2.99']);
  assert.deepEqual(catalog.channels.wechat, ['native']);
  assert.equal((await f.create(f.buy({amount:'0.01'}))).code, 'QUOTE_CHANGED');
  assert.equal((await f.create(f.buy({channel:'native'}))).code, 'INVALID_ORDER');
  assert.equal((await f.create(f.buy({expectedUserId:f.other}))).code, 'INVALID_ORDER');
  f.center.catalog.skus[sku].amount = '4.44';
  assert.equal((await f.api(path)).products[0].amount, '4.44');
  for (const value of [false, undefined]) {
    f.center.catalog.acceptingPayments = value;
    assert.equal((await f.api(path)).acceptingPayments, false);
    assert.equal((await f.create(f.buy({amount:'4.44'}))).code,'PAYMENTS_DISABLED');
  }
  f.center.catalog.acceptingPayments = true; f.env.BRCLIO_PAY_PURCHASES_ENABLED = 'false';
  assert.equal((await f.api(path)).acceptingPayments, false);
  f.env.BRCLIO_PAY_PURCHASES_ENABLED = 'true'; f.env.BRCLIO_PAY_WEBHOOK_SECRET = '';
  assert.equal((await f.api(path)).acceptingPayments, false);
  assert.equal((await f.create(f.buy({amount:'4.44'}))).code, 'PAYMENTS_DISABLED');
  f.center.catalog.mode = 'sandbox';
  assert.equal((await f.api(path)).status, 503);
  assert.equal(f.center.createCount, 0);
  for (const path of ['/api/account/apps/brclio-membership/data', '/api/account/apps/brclio-billing/data'])
    assert.equal((await f.api(path,'PUT',{data:{expiresAt:'2099-01-01'},revision:0})).status,404);
  assert.equal((await f.api('/api/account/data','PUT',{preferences:{expiresAt:'2099-01-01'}})).status,400);
  assert.equal((await f.api()).active, false);
});

test('a paid website order grants the same membership to an existing native session for that account', async () => {
  const f = await fixture();
  const email = 'member@example.com', password = 'membership-test-password';
  let code;
  Object.assign(f.env, {SMTP_EMAIL: 'fixture@example.com', SMTP_APP_PASSWORD: 'fixture-only'});
  f.deps.sendRegistrationCode = async (_env, _email, value) => { code = value; };
  async function request(path, headers, input) {
    const response = await handleAccount(new Request(origin + path, {
      method: input ? 'POST' : 'GET',
      headers: {...headers, ...(input && {'Content-Type': 'application/json'})},
      body: input && JSON.stringify(input),
    }), f.env, f.deps);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return {result, headers: response.headers};
  }
  await request('/api/account/code', {Origin: origin}, {email});
  const registration = await request('/api/account/register', {Origin: origin}, {email, username: 'member', password, code});
  const userId = registration.result.user.id;
  const web = {Cookie: registration.headers.get('Set-Cookie').split(';')[0]};
  const login = await request('/api/account/login', {'X-Brclio-Client': 'native'}, {identifier: email, password});
  assert.equal(login.result.user.id, userId);
  const native = {Authorization: 'Bearer ' + login.result.token, 'X-Brclio-Client': 'native'};
  const basic = {userId, active: false, expiresAt: null, permissions: {xhsOriginalVideo: false, xhsProfileBatch: false}};
  assert.deepEqual((await request(endpoint, native)).result, basic);

  const {result: purchase} = await request(endpoint + '/orders', {...web, Origin: origin, 'X-CSRF-Token': registration.result.csrf},
    f.buy({expectedUserId: userId}));
  assert.equal(purchase.order.entitlementStatus, 'pending');
  const paid = f.center.orders.get(purchase.order.id);
  paid.status = 'PAID';
  const event = f.event(paid);
  assert.equal(await f.deliver(event), 200);

  const member = {userId, active: true, expiresAt: utc(Date.parse(event.data.paidAt) + 86400000),
    permissions: {xhsOriginalVideo: true, xhsProfileBatch: true}};
  assert.deepEqual((await request(endpoint, web)).result, member);
  assert.deepEqual((await request(endpoint, native)).result, member);
  assert.deepEqual(await f.api(endpoint, 'GET', null, f.other), {status: 200, ...basic, userId: f.other});
});

test('race with switch off preserves the business order for manual retry; changing provider or account cannot reuse it', async () => {
  const f = await fixture(), input = f.buy({provider:'wechat',channel:'native'});
  f.center.disabledAfterRead = true;
  const failed = await f.create(input);
  assert.equal(failed.code,'PAYMENTS_DISABLED'); assert.ok(failed.order.id); assert.equal(failed.checkoutUrl,undefined);
  assert.equal(failed.error, '在线收款尚未开放');
  const id = failed.order.id;
  assert.equal((await f.api(endpoint+'/orders/'+id, 'GET', null, f.other)).status,404);
  assert.deepEqual((await f.api(endpoint+'/orders', 'GET', null, f.other)).orders, []);
  f.center.disabledAfterRead=false;
  const retry = await f.create(input);
  assert.equal(retry.order.id,id); assert.equal(retry.order.provider,'wechat'); assert.ok(retry.checkoutUrl);
  assert.equal((await f.create({...input, provider:'alipay', channel:'page'})).code,'ORDER_CONFLICT');
  assert.equal((await f.create(f.buy())).code,'OPEN_ORDER');
  assert.equal(f.center.orders.size,1);
  assert.ok([...f.repo.current().values()].every(s => !s.includes('unit-test-checkout')));
});

test('authoritative price change quarantines checkout; new confirmed quote builds a new order', async () => {
  const f = await fixture(), old = f.buy();
  f.center.priceAtCreation = '3.49';
  const changed = await f.create(old);
  assert.equal(changed.code,'QUOTE_CHANGED'); assert.equal(changed.order.quoteChanged,true);
  assert.equal(changed.order.amount,'3.49'); assert.equal(changed.order.quotedAmount,'2.99'); assert.equal(changed.checkoutUrl,undefined);
  f.center.catalog.skus[sku].amount='3.49';
  assert.equal((await f.create(old)).code,'QUOTE_CHANGED');
  const fixed = await f.create(f.buy({amount:'3.49'}));
  assert.notEqual(fixed.order.id,changed.order.id); assert.ok(fixed.checkoutUrl);
  const remote = f.center.orders.get(fixed.order.id);
  remote.checkoutUrl = 'https://example.org/#token=untrusted-origin';
  assert.equal((await f.create({...old,requestId:fixed.order.requestId,amount:'3.49'})).checkoutUrl,undefined);
});

test('closed can be bought again; an old paid event grants once under repeated concurrent delivery', async () => {
  const f = await fixture(), input = f.buy();
  const {order} = await f.create(input), remote = f.center.orders.get(order.id);
  remote.status='CLOSED';
  const closed = (await f.api(endpoint+'/orders/'+order.id)).order;
  assert.equal(closed.paymentStatus,'CLOSED'); assert.equal((await f.create(input)).checkoutUrl,undefined);
  const next = await f.create(f.buy({provider:'wechat', channel:'native'}));
  assert.notEqual(next.order.id,order.id);
  assert.equal((await f.api()).active,false);
  remote.status='PAID';
  const paid = (await f.api(endpoint+'/orders/'+order.id)).order;
  assert.equal(paid.paymentStatus,'PAID'); assert.equal(paid.entitlementStatus,'pending');
  f.center.catalog.skus[sku].amount='5.99'; f.center.catalog.acceptingPayments=false;
  const ev=f.event(remote);
  assert.equal(await f.deliver({...ev,mode:'sandbox'}),401);
  assert.equal(await f.deliver(f.event(remote,{clientId:'another-product'})),401);
  assert.equal(await f.deliver(f.event(remote,{amount:'5.99'})),503);
  assert.equal(await f.deliver(f.event(remote,{provider:'wechat'})),503);
  assert.equal(await f.deliver(ev,{signature:'a'.repeat(64)}),401);
  assert.equal(await f.deliver(ev,{timestamp:Math.floor(Date.now()/1000)-301}),401);
  f.env.DATA_MIGRATION_READ_ONLY='true';
  assert.equal(await f.deliver(ev),503);
  const initialCommits = f.repo.updates.length;
  assert.equal((await f.api(endpoint+'/orders/'+next.order.id)).status,200);
  assert.equal(f.repo.updates.length,initialCommits);
  f.env.DATA_MIGRATION_READ_ONLY='false';
  assert.deepEqual(await Promise.all([f.deliver(ev),f.deliver(ev)]),[200,200]);
  assert.equal(f.repo.updates.length,initialCommits+1);
  const member=await f.api(), committed=(await f.api(endpoint+'/orders/'+order.id)).order;
  assert.equal(committed.entitlementStatus,'committed'); assert.equal(member.active,true);
  assert.deepEqual(member.permissions, {xhsOriginalVideo:true,xhsProfileBatch:true});
  assert.equal(member.expiresAt,committed.entitlementExpiresAt);
  assert.equal(Date.parse(member.expiresAt)-Date.parse(ev.data.paidAt),86400000);
  assert.equal((await f.api(endpoint+'/orders/'+next.order.id)).order.entitlementStatus,'pending');
  assert.equal((await f.api(endpoint, 'GET', null, f.other)).active,false);
  const ev2 = f.event(f.center.orders.get(next.order.id));
  assert.equal(await f.deliver(ev2),200);
  assert.equal(Date.parse((await f.api()).expiresAt)-Date.parse(member.expiresAt),86400000);
});

test('payment webhook recovers a lost creation response through signed lookup, including manual idempotent retries after repricing', async () => {
  const f = await fixture(), input=f.buy();
  f.center.dropOnce=true;
  const failed=await f.create(input), real=f.center.orders.get(failed.order.id);
  assert.equal(failed.code,'PAYMENT_UNAVAILABLE'); assert.equal(failed.order.paymentBound,false);
  real.status='PAID'; f.center.catalog.skus[sku].amount='5.99';
  assert.equal(await f.deliver(f.event(real)),200);
  const retry=await f.create(input);
  assert.equal(retry.order.id,failed.order.id);
  assert.equal(retry.order.paymentStatus,'PAID'); assert.equal(retry.order.entitlementStatus,'committed');
  assert.equal(retry.checkoutUrl,undefined); assert.equal(f.center.orders.size,1);
});

test('expired PENDING cannot expose checkout; reopening the same logical order reads the new center deadline', async () => {
  const f = await fixture(), input = f.buy();
  f.center.initialExpiresAt=utc(Date.now()-1000);
  const first=await f.create(input), remote=f.center.orders.get(first.order.id);
  assert.equal(first.order.paymentStatus,'PENDING'); assert.equal(first.checkoutUrl,undefined);
  const retry=await f.create(input);
  assert.equal(retry.checkoutUrl,undefined); assert.equal(retry.order.expiresAt,first.order.expiresAt);
  remote.status='CLOSED';
  assert.equal((await f.api(endpoint+'/orders/'+first.order.id)).order.paymentStatus,'CLOSED');
  remote.status='PENDING'; remote.expiresAt=utc(Date.now()+600000);
  const reopened=await f.create(input);
  assert.equal(reopened.order.id,first.order.id); assert.equal(reopened.order.expiresAt,remote.expiresAt);
  assert.ok(reopened.checkoutUrl); assert.equal(f.center.orders.size,1);
});

test('ambiguous creation response replays the original amount after a price change; definitive disabled attempts can yield to a reconfirmed price', async () => {
  const f=await fixture(), input=f.buy();
  f.center.dropOnce=true;
  const lost=await f.create(input);
  f.center.catalog.skus[sku].amount='4.49';
  const recovered=await f.create(input);
  assert.equal(recovered.order.id,lost.order.id); assert.equal(recovered.order.amount,'2.99');
  assert.ok(recovered.checkoutUrl); assert.equal(f.center.orders.size,1);
  const g=await fixture(), previous=g.buy();
  g.center.disabledAfterRead=true;
  const closed=await g.create(previous);
  g.center.disabledAfterRead=false; g.center.catalog.skus[sku].amount='5.99';
  const newPurchase=await g.create(g.buy({amount:'5.99'}));
  assert.notEqual(newPurchase.order.id,closed.order.id); assert.ok(newPurchase.checkoutUrl);
  assert.equal((await g.create(previous)).code,'QUOTE_CHANGED');
});

test('all four SKU durations apply to the verified paidAt and a delayed expired grant remains expired', async () => {
  const f=await fixture(), referenceTime=Date.now()-370*86400000;
  for (const [product, days] of Object.entries({member_day:1, member_week:7, member_month:30, member_year:365})) {
    f.center.catalog.skus[product] = {enabled:true,subject:product,amount:'2.99'};
    const purchase=await f.create(f.buy({sku:product}));
    const remote=f.center.orders.get(purchase.order.id);
    const ev=f.event(remote,{paidAt:utc(referenceTime)});
    const old=Date.parse((await f.api()).expiresAt) || referenceTime;
    assert.equal(await f.deliver(ev),200);
    const member=await f.api();
    assert.equal(Date.parse(member.expiresAt),Math.max(referenceTime,old)+days*86400000);
    if (product==='member_year') assert.equal(member.active,true);
    else assert.equal(member.active,false);
  }
});

test('out-of-order paid notifications use actual payment dates across membership gaps', async () => {
  const f=await fixture(), start=Date.now()-7*86400000, day=86400000;
  const orders=[];
  for (let i=0; i<3; i++) {
    const purchased=await f.create(f.buy());
    const remote=f.center.orders.get(purchased.order.id);
    remote.status='CLOSED';
    assert.equal((await f.api(endpoint+'/orders/'+purchased.order.id)).order.paymentStatus,'CLOSED');
    orders.push(remote);
  }
  assert.equal(await f.deliver(f.event(orders[2],{paidAt:utc(start+2*day)})),200);
  assert.equal(await f.deliver(f.event(orders[0],{paidAt:utc(start)})),200);
  assert.equal(Date.parse((await f.api()).expiresAt),start+3*day);
  assert.equal(await f.deliver(f.event(orders[1],{paidAt:utc(start+day)})),200);
  assert.equal(Date.parse((await f.api()).expiresAt),start+3*day);
  const grant=f.repo.read('users/'+f.user+'/apps/brclio-membership/data.json');
  assert.deepEqual(grant.coverage,[[start,start+3*day]]);
});

test('manual adjustments preserve past periods, extend from the later date and use the same client permissions', () => {
  const now = Date.parse('2026-01-01T02:00:00Z'), day = 86400000;
  const first = {...adjustMembership(null, {action: 'extend', days: 1}, now), external: 1};
  assert.deepEqual(first.coverage, [[now, now + day]]);
  assert.deepEqual(membershipFromGrant(first, 'owner', now), {
    userId: 'owner', active: true, expiresAt: utc(now + day), permissions: {xhsOriginalVideo: true, xhsProfileBatch: true}
  });
  const second = adjustMembership(first, {action: 'extend', days: 7}, now + 100);
  assert.deepEqual(first.coverage, [[now, now + day]], 'the initial grant is immutable');
  assert.deepEqual(second.coverage, [[now, now + 8 * day]]);
  assert.equal(second.external, 1);
  const shorter = adjustMembership(second, {action: 'setExpiry', expiresAt: '2026-01-02T02:00:00Z'}, now + 200);
  assert.deepEqual(shorter.coverage, first.coverage);
  const later = adjustMembership(shorter, {action: 'extend', days: 3650}, now + 3 * day);
  assert.deepEqual(later.coverage, [...first.coverage, [now + 3 * day, now + 3653 * day]]);
  const ended = adjustMembership(later, {action: 'revoke'}, now + 4 * day);
  assert.deepEqual(ended.coverage, [...first.coverage, [now + 3 * day, now + 4 * day]]);
  assert.deepEqual(membershipFromGrant(ended, 'owner', now + 4 * day), {
    userId: 'owner', active: false, expiresAt: utc(now + 4 * day), permissions: {xhsOriginalVideo: false, xhsProfileBatch: false}
  });
});

test('manual adjustments reject invalid input, stale operations and corrupted coverage', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const valid = adjustMembership(null, {action: 'setExpiry', expiresAt: utc(now + 1000)}, now);
  for (const days of [0, -1, 0.5, '3', 3651, undefined])
    assert.throws(() => adjustMembership(null, {action: 'extend', days}, now), {status: 400});
  for (const expiresAt of [utc(now), utc(now - 1), '2026-02-31T00:00:00Z', '2099', '2099-01-01T12:34', null, utc(8640000000000000)])
    assert.throws(() => adjustMembership(null, {action: 'setExpiry', expiresAt}, now), {status: 400});
  assert.throws(() => adjustMembership(null, {action: 'unknown'}, now), MembershipAdjustmentError);
  assert.throws(() => adjustMembership(null, {action: 'revoke'}, now), {status: 409});
  assert.throws(() => adjustMembership(valid, {action: 'revoke'}, now + 1000), {status: 409});
  assert.throws(() => adjustMembership(valid, {action: 'setExpiry', expiresAt: valid.expiresAt}, now), {status: 409});
  for (const coverage of [null, [], [[now, now - 1]], [[now, now + 1]], [[now, now + 10], [now + 5, now + 1000]],
    [[now, now + 10], [now + 15, now + 1000]]])
    assert.throws(() => adjustMembership({...valid, coverage}, {action: 'revoke'}, now), {status: 503});
});

test('manual grants work with delayed and duplicate payment events, revocation and later paid renewals', async () => {
  const f = await fixture(), path = membershipPath(f.user), day = 86400000, now = Date.now() - 5000;
  const edit = (input, when) => f.repo.store.transaction(async tx => {
    const grant = adjustMembership(await tx.read(path), input, when);
    tx.write(path, {external: 1, ...grant});
  });
  const pay = async paidAt => {
    const {order} = await f.create(f.buy());
    const event = f.event(f.center.orders.get(order.id), {paidAt: utc(paidAt)});
    assert.equal(await f.deliver(event), 200);
    return event;
  };
  await edit({action: 'extend', days: 7}, now);
  assert.equal(f.center.createCount, 0);
  assert.deepEqual((await f.api(endpoint + '/orders')).orders, []);
  await pay(now - 3 * day);
  assert.equal((await f.api()).expiresAt, utc(now + 7 * day), 'a delayed, expired payment stays in the past');
  const paid = await pay(now + 100);
  assert.equal((await f.api()).expiresAt, utc(now + 8 * day));
  const originalOrders = (await f.api(endpoint + '/orders')).orders;
  await edit({action: 'revoke'}, now + 200);
  assert.equal(await f.deliver(paid), 200);
  assert.equal((await f.api()).active, false, 'a replay cannot reactivate revoked membership');
  assert.deepEqual((await f.api(endpoint + '/orders')).orders, originalOrders);
  await pay(now + 300);
  assert.equal((await f.api()).expiresAt, utc(now + 300 + day));
  assert.deepEqual(f.repo.read(path).coverage, [[now - 3 * day, now - 2 * day], [now, now + 200], [now + 300, now + 300 + day]]);
  assert.equal(f.repo.read(path).external, 1);
});

test('a payment retried on a newer repository head extends a concurrent manual grant exactly once', async () => {
  const f = await fixture(), path = membershipPath(f.user), now = Date.now();
  const {order} = await f.create(f.buy());
  const event = f.event(f.center.orders.get(order.id), {paidAt: utc(now)});
  const store = f.deps.accountStore;
  // The webhook has already read the order. Publish the adjustment before its
  // first conditional commit so that the payment must use a fresh timeline.
  f.deps.accountStore = {...store, async transaction(...args) {
    f.deps.accountStore = store;
    await store.transaction(tx => tx.write(path, adjustMembership(null, {action: 'extend', days: 7}, now)));
    return store.transaction(...args);
  }};
  assert.equal(await f.deliver(event), 200);
  assert.equal(await f.deliver(event), 200);
  assert.deepEqual(f.repo.read(path).coverage, [[now, now + 8 * 86400000]]);
});

test('under Free limits three conflicting commits still succeed; sustained contention preserves the original order for retry', async () => {
  const f = await fixture({meterTransport:true});
  f.meter.failPatches = new Set([1, 2, 3]);
  const checked = await f.create(f.buy());
  assert.equal(checked.status, 200);
  assert.ok(checked.checkoutUrl);
  assert.equal(f.meter.calls, 49, 'cold authentication, permanent access, catalog, center create and all commits stay below 50');

  const busy = await fixture({meterTransport:true});
  busy.meter.failPatches = new Set([1, 2, 3, 5, 6, 7]);
  const input = busy.buy(), first = await busy.create(input);
  assert.equal(first.status, 503);
  assert.equal(first.code, 'PAYMENT_UNAVAILABLE');
  assert.ok(first.order.id);
  assert.equal(first.checkoutUrl, undefined);
  assert.equal(busy.meter.calls, 49, 'the Worker stops before Cloudflare rejects its fetch');
  assert.equal(busy.center.orders.size, 1);
  busy.meter.failPatches.clear();
  busy.meter.calls = 0;
  const retried = await busy.create(input);
  assert.equal(retried.status, 200);
  assert.equal(retried.order.id, first.order.id);
  assert.equal(busy.center.orders.size, 1);
  assert.ok(busy.meter.calls < 20);
  const event = busy.event(busy.center.orders.get(first.order.id));
  assert.equal(await busy.deliver(event),200);
  const expiresAt = (await busy.api()).expiresAt;
  assert.equal(await busy.deliver(event),200);
  assert.equal((await busy.api()).expiresAt,expiresAt);
});

test('a permanent grant during price confirmation prevents a new checkout on the retried transaction', async () => {
  const f = await fixture({meterTransport:true});
  f.center.onCatalog = () => f.repo.store.transaction(tx => tx.write(accountAdminPath(f.user),
    {version:1, permanent:true, revision:1, entries:[]}));
  const denied = await f.create(f.buy());
  assert.equal(denied.status, 409);
  assert.equal(denied.code, 'PERMANENT_MEMBER');
  assert.equal(f.center.createCount, 0);
  assert.deepEqual((await f.api(endpoint + '/orders')).orders, []);
});

test('a CAS retry against a reused authentication snapshot respects a concurrently revoked login', async () => {
  const f = await fixture({meterTransport:true});
  f.center.onCatalog = async () => {
    const path = 'users/' + f.user + '/credentials.json';
    await f.repo.store.transaction(async tx => tx.write(path, {...await tx.read(path), sessions: {}}));
  };
  const result = await f.create(f.buy());
  assert.equal(result.status,401);
  assert.equal(result.code,'SESSION_EXPIRED');
  assert.equal(f.center.createCount,0);
});
