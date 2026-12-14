import {json} from './http.js';
import {digest} from './accounts-crypto.js';
import {appDataPath, createAccountStore, emptyAccountIndex, userPath} from './account-store.js';
import {activeSession} from './account-links.js';
import {accountAdminEmail} from './auth.js';
import {businessIdPattern, createPaymentClient, disabled, PaymentError, paymentClientId, paymentIdPattern,
  paymentOrigin, readPaymentEvent, supportedChannels, unavailable, validAmount} from './brclio-pay.js';

const prefix = '/api/account/membership';
export const webhookPath = '/api/payments/brclio/webhook';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const orderPath = id => 'billing/brclio/orders/' + id + '.json';
const eventPath = id => 'billing/brclio/events/' + id + '.json';
export const membershipPath = id => appDataPath(id, 'brclio-membership');
export const accountAdminPath = id => appDataPath(id, 'brclio-admin');
const recentPath = id => appDataPath(id, 'brclio-billing');
const recentLimit = 12;
const benefits = ['xhsOriginalVideo', 'xhsProfileBatch'];
// Older clients require a parseable future expiry. This value is only for
// transport and must never enter paid coverage, trials or referral credits.
// Keep the legacy local year within four digits even at UTC+14.
const permanentAccess = {permanent: true, expiresAt: '9999-12-31T09:59:59.999Z'};

export async function isVerifiedAdmin(state, id, profile, env, index) {
  const email = accountAdminEmail(env);
  if (!email || profile?.id !== id || profile.emailVerified !== true ||
      typeof profile.email !== 'string' || profile.email.trim().toLowerCase() !== email) return false;
  const {emails} = index || await state.read('users/_index.json', emptyAccountIndex());
  return Boolean(emails && Object.hasOwn(emails, email) && emails[email] === id);
}

// Read all authority from the same authenticated snapshot. The administrative
// override is independent of the paid ledger, even for never-paid accounts.
async function hasPermanentAccess(state, id, profile, env) {
  return await isVerifiedAdmin(state, id, profile, env) ||
    (await state.read(accountAdminPath(id)))?.permanent === true;
}
export const isMembershipPath = path => path === prefix || path.startsWith(prefix + '/');

// Both upstreams share one Free Worker invocation. A CAS conflict can replay
// several GitHub calls. Stop before the platform's 50 external-request limit
// so we can report a retryable failure and preserve the original business ID.
export function membershipDependencies(dependencies, checkout = false) {
  // Checkout needs one extra snapshot read for permanent access. Retain the
  // previous retry budget and stay below the 50-request ceiling.
  let remaining = checkout ? 49 : 48;
  const bounded = transport => (url, init) => {
    if (remaining <= 0) throw unavailable();
    remaining--;
    return transport(url, init);
  };
  return {...dependencies,
    accountFetchImpl: bounded(dependencies.accountFetchImpl || dependencies.fetchImpl || fetch),
    paymentFetch: bounded(dependencies.paymentFetch || fetch)};
}
const nowISO = () => new Date().toISOString();
const quoteChanged = order => new PaymentError('QUOTE_CHANGED', '商品报价已变化，请重新确认并创建新订单', 409, order);
const notFound = () => new PaymentError('ORDER_NOT_FOUND', '找不到此订单', 404);
const invalid = () => new PaymentError('INVALID_ORDER', '订单参数无效', 400);

// Confirmed product rules. The center owns current prices and display copy.
// Every order snapshots its duration and benefits before contacting the center.
const termDays = Object.freeze({member_day: 1, member_week: 7, member_month: 30, member_year: 365});

// Invitation codes are independent of public usernames and email addresses.
// An empty field is optional. A malformed non-empty field must not silently
// turn an invited signup into a regular signup.
export function normalizeInviteCode(value = '') {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return !code || /^[0-9A-F]{12}$/.test(code) ? code : null;
}

export async function inviteOwner(tx, index, code) {
  const id = code && index.inviteCodes?.[code];
  if (!id) return null;
  const [profile, credentials] = await Promise.all([
    tx.read(userPath(id, 'profile')), tx.read(userPath(id, 'credentials'))
  ]);
  return profile?.id === id && profile.inviteCode === code && credentials && !credentials.disabled ? id : null;
}

// Called only inside the new identity transaction, never on login or linking.
// Old profiles have no trial entitlement even if they have never paid.
export async function registerBenefits(tx, index, profile, value) {
  const code = normalizeInviteCode(value);
  if (code === null) return false;
  if (code) {
    const owner = await inviteOwner(tx, index, code);
    if (!owner || owner === profile.id) return false;
    profile.invitedBy = owner;
    await creditInvitation(tx, owner, 'invitedCount', 48, Date.now());
  }
  profile.welcomeTrial = true;
  return true;
}

function rewardState(profile, grant, permanent) {
  const {invitedCount = 0, firstPurchaseCount = 0, rewardHours = 0} = grant?.invitationRewards || {};
  return {userId: profile.id, inviteCode: profile.inviteCode || null, ...(permanent ? permanentAccess : {expiresAt: grant?.expiresAt || null}),
    trial: grant?.trialClaimedAt ? 'claimed' : profile.welcomeTrial === true ? 'eligible' : 'ineligible',
    invitedCount, firstPurchaseCount, rewardHours};
}

async function redeemReward(store, session, input, trial, env) {
  if (input?.expectedUserId !== session.id) return json({error: '账号已切换，请重新打开会员页'}, 409);
  return store.transaction(async tx => {
    const id = session.id, path = userPath(id, 'profile');
    const [profile, credentials, grant] = await Promise.all([
      tx.read(path), tx.read(userPath(id, 'credentials')), tx.read(membershipPath(id))
    ]);
    if (profile?.id !== id || !activeSession(credentials, session)) return json({error: '请重新登录'}, 401);
    const permanent = await hasPermanentAccess(tx, id, profile, env);
    if (trial) {
      if (permanent) return json({error: '当前账号已是永久会员，无需领取体验会员'}, 409);
      if (profile.welcomeTrial !== true) return json({error: '仅新注册账号可领取体验会员'}, 409);
      if (!grant?.trialClaimedAt) {
        const now = Date.now();
        const next = {...giftMembership(grant, 24, now), trialClaimedAt: new Date(now).toISOString()};
        tx.write(membershipPath(id), next);
        return json(rewardState(profile, next, permanent));
      }
    } else if (!profile.inviteCode) {
      const index = await tx.read('users/_index.json', emptyAccountIndex());
      index.inviteCodes ||= {};
      let code;
      do { code = crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase(); }
      while (Object.hasOwn(index.inviteCodes, code));
      index.inviteCodes[code] = id;
      profile.inviteCode = code;
      tx.write('users/_index.json', index);
      tx.write(path, profile);
    }
    return json(rewardState(profile, grant, permanent));
  }, undefined, session.snapshot);
}

function publicOrder(order) {
  const {id, userId, requestId, sku, quotedSku, amount, quotedAmount, subject, provider, channel, paymentStatus,
    entitlementStatus, expiresAt, createdAt, committedAt, entitlementExpiresAt, quoteChanged} = order;
  return {id, userId, requestId, sku, quotedSku, amount, quotedAmount, subject, provider, channel, paymentStatus, entitlementStatus,
    expiresAt, createdAt, committedAt, entitlementExpiresAt, quoteChanged, paymentBound: Boolean(order.paymentId), mode: 'live', currency: 'CNY'};
}

function failure(error) {
  if (!(error instanceof PaymentError)) error = unavailable();
  return json({error: error.message, code: error.code, ...(error.order ? {userId: error.order.userId, order: publicOrder(error.order)} : {})}, error.status);
}

export async function membershipState(state, userId, env = {}, profile) {
  const [grant, permanent] = await Promise.all([
    state.read(membershipPath(userId)), hasPermanentAccess(state, userId, profile, env)
  ]);
  return membershipFromGrant(grant, userId, Date.now(), permanent);
}

export function membershipFromGrant(grant, userId, now = Date.now(), permanent = false) {
  const active = permanent || Boolean(grant && Date.parse(grant.expiresAt) > now);
  return {userId, active, ...(permanent ? permanentAccess : {expiresAt: grant?.expiresAt || null}),
    permissions: Object.fromEntries(benefits.map(name => [name, permanent || (active && grant?.benefits?.includes(name) === true)]))};
}

async function catalog(pay, env) {
  const raw = await pay.catalog();
  if (raw?.clientId !== paymentClientId || raw.mode !== 'live' || raw.currency !== 'CNY' ||
      typeof raw.enabled !== 'boolean' || !Array.isArray(raw.providers) || !raw.channels ||
      !raw.skus || typeof raw.skus !== 'object' || Array.isArray(raw.skus)) throw unavailable();
  const channels = {};
  for (const provider of raw.providers) {
    if (!Object.hasOwn(supportedChannels, provider) || !Array.isArray(raw.channels[provider])) throw unavailable();
    const providerChannels = raw.channels[provider];
    if (!providerChannels.every(c => supportedChannels[provider].includes(c))) throw unavailable();
    if (providerChannels.length) channels[provider] = providerChannels;
  }
  const products = [];
  for (const [sku, item] of Object.entries(raw.skus)) {
    if (!Object.hasOwn(termDays, sku) || item?.enabled !== true) continue;
    if (!validAmount(item.amount) || typeof item.subject !== 'string' || !item.subject) throw unavailable();
    products.push({sku, subject: item.subject, amount: item.amount, description: item.description || '', entitlement: item.entitlement || ''});
  }
  const providers = Object.keys(channels);
  return {currency: 'CNY', mode: 'live', products, providers, channels, enabled: raw.enabled, version: raw.version,
    acceptingPayments: raw.enabled && raw.acceptingPayments === true && env.BRCLIO_PAY_PURCHASES_ENABLED === 'true' &&
      typeof env.BRCLIO_PAY_WEBHOOK_SECRET === 'string' && env.BRCLIO_PAY_WEBHOOK_SECRET.length >= 32 && providers.length > 0};
}

function sameRequest(order, input, userId) {
  if (order.userId !== userId || order.requestId !== input.requestId || order.quotedSku !== input.sku ||
      order.quotedAmount !== input.amount || order.provider !== input.provider || order.channel !== input.channel)
    throw new PaymentError('ORDER_CONFLICT', '原订单商品、报价或支付方式不同', 409);
  return order;
}

function validateCenter(remote, order) {
  if (!remote || !paymentIdPattern.test(remote.id) || order.paymentId && remote.id !== order.paymentId ||
      remote.productOrderId !== order.id || remote.mode !== order.mode || remote.currency !== 'CNY' ||
      remote.clientId !== undefined && remote.clientId !== paymentClientId || remote.provider !== order.provider ||
      typeof remote.sku !== 'string' || !validAmount(remote.amount) || !Number.isFinite(Date.parse(remote.expiresAt)) ||
      !['PENDING', 'PAID', 'CLOSED'].includes(remote.status)) throw unavailable(order);
  if (order.paymentId && (order.sku !== remote.sku || order.amount !== remote.amount)) throw unavailable(order);
}

function updateFromCenter(order, remote, observed = order) {
  validateCenter(remote, order);
  // Once fulfillment or payment is known, an older in-flight center read
  // cannot undo it. A reopened window has a newer expiresAt.
  const previousEnd = Date.parse(order.expiresAt);
  if (order.expiresAt !== observed.expiresAt && previousEnd > Date.parse(remote.expiresAt) && remote.status !== 'PAID') return false;
  let status = remote.status;
  if (order.paymentStatus === 'PAID') status = 'PAID';
  if (order.paymentStatus === 'CLOSED' && status === 'PENDING' && previousEnd >= Date.parse(remote.expiresAt)) status = 'CLOSED';
  const changed = order.paymentId !== remote.id || order.paymentStatus !== status || order.expiresAt !== remote.expiresAt;
  if (changed) {
    Object.assign(order, {paymentId: remote.id, sku: remote.sku, amount: remote.amount, expiresAt: remote.expiresAt,
      paymentStatus: status, quoteChanged: order.quoteChanged || remote.sku !== order.quotedSku || remote.amount !== order.quotedAmount});
  }
  return changed;
}

async function saveCenter(store, observed, remote, snapshot) {
  validateCenter(remote, observed);
  // Ordinary GET polling has no writes when the durable snapshot is current.
  const candidate = {...observed};
  if (!updateFromCenter(candidate, remote)) return observed;
  return store.transaction(async tx => {
    const order = await tx.read(orderPath(observed.id));
    if (!order || order.userId !== observed.userId) throw notFound();
    if (updateFromCenter(order, remote, observed)) tx.write(orderPath(order.id), order);
    return order;
  }, undefined, snapshot);
}

function checkoutLink(value) {
  const url = new URL(value);
  if (url.origin !== paymentOrigin || url.username || url.password || !new URLSearchParams(url.hash.slice(1)).get('token')) throw unavailable();
  return url.href;
}

// Older clients may still offer a renewal. Reject both new and reopened
// checkouts without interfering with order lookups or paid notifications.
async function checkRenewal(state, session, env, order) {
  if (await hasPermanentAccess(state, session.id, session.profile, env))
    throw new PaymentError('PERMANENT_MEMBER', '当前账号已是永久会员，无需续费', 409, order);
}

async function createOrder({env, session, input, store, pay}) {
  if (!input || input.expectedUserId !== session.id || typeof input.requestId !== 'string' || !uuid.test(input.requestId) ||
      typeof input.sku !== 'string' || !validAmount(input.amount) || !Object.hasOwn(supportedChannels, input.provider) ||
      !supportedChannels[input.provider].includes(input.channel)) throw invalid();
  const id = 'br_' + await digest(session.id + '\n' + input.requestId);
  const state = session.snapshot;
  let order = await state.read(orderPath(id));
  if (order) {
    sameRequest(order, input, session.id);
    if (order.quoteChanged) throw quoteChanged(order);
    if (order.entitlementStatus === 'committed') return {userId: session.id, order: publicOrder(order)};
  }
  await checkRenewal(state, session, env, order);
  const current = await catalog(pay, env);
  if (!current.acceptingPayments) throw disabled(order);
  if (!current.channels[input.provider]?.includes(input.channel)) throw new PaymentError('CHANNEL_UNAVAILABLE', '所选支付方式暂不可用', 409, order);
  const product = current.products.find(product => product.sku === input.sku);
  // A definitive PAYMENTS_DISABLED response created no usable checkout. If its
  // quote disappeared, retire that local attempt so the user can reconfirm now.
  // An ambiguous network error must instead replay the original center request.
  if (order?.creationDisabled && !order.paymentId && (!product || product.amount !== order.quotedAmount)) {
    order = await store.transaction(async tx => {
      const latest = await tx.read(orderPath(id));
      if (!latest.paymentId && latest.creationDisabled) {
        latest.quoteChanged = true;
        tx.write(orderPath(id), latest);
      }
      return latest;
    }, undefined, state);
    if (order.quoteChanged) throw quoteChanged(order);
  }
  if (!order) {
    if (!product) throw new PaymentError('SKU_UNAVAILABLE', '所选会员套餐已停售', 409, order);
    if (input.amount !== product.amount) throw quoteChanged(order);
    order = await store.transaction(async tx => {
      if (!activeSession(await tx.read(userPath(session.id, 'credentials')), session)) throw new PaymentError('SESSION_EXPIRED', '请重新登录', 401);
      const existing = await tx.read(orderPath(id));
      // A concurrent administrator change may have forced a retry at a new head.
      if (!tx.head || tx.head !== state.head) await checkRenewal(tx, session, env, existing);
      if (existing) return sameRequest(existing, input, session.id);
      const recent = await tx.read(recentPath(session.id), {version: 1, ids: []});
      // Do not issue a replacement checkout while another checkout can
      // still be paid. A quote-mismatch order never exposed a checkout.
      const previous = recent.ids[0] && await tx.read(orderPath(recent.ids[0]));
      if (previous?.creationDisabled && !previous.paymentId && !previous.quoteChanged &&
          current.products.find(p => p.sku === previous.quotedSku)?.amount !== previous.quotedAmount) {
        previous.quoteChanged = true;
        tx.write(orderPath(previous.id), previous);
      }
      if (previous && !previous.quoteChanged && previous.paymentStatus === 'PENDING' &&
          (previous.expiresAt ? Date.parse(previous.expiresAt) : Date.parse(previous.createdAt) + 600000) > Date.now())
        throw new PaymentError('OPEN_ORDER', '已有待付款订单，请先查询原订单', 409, previous);
      const created = {version: 1, id, requestId: input.requestId, userId: session.id, mode: 'live', currency: 'CNY',
        ...(session.profile.invitedBy ? {invitedBy: session.profile.invitedBy} : {}),
        quotedSku: input.sku, sku: input.sku, quotedAmount: input.amount, amount: input.amount, subject: product.subject,
        provider: input.provider, channel: input.channel, rule: {days: termDays[input.sku], startsAt: 'payment', renewal: 'extend', benefits: [...benefits]}, createdAt: nowISO(), paymentId: null,
        paymentStatus: 'PENDING', entitlementStatus: 'pending', committedAt: null, entitlementExpiresAt: null, expiresAt: null, quoteChanged: false};
      tx.write(orderPath(id), created);
      tx.write(recentPath(session.id), {version: 1, ids: [id, ...recent.ids].slice(0, recentLimit)});
      return created;
    }, undefined, state);
  }
  let remote;
  try { remote = await pay.create(order); }
  catch (error) {
    if (error?.code !== 'PAYMENTS_DISABLED') throw unavailable(order);
    order = await store.transaction(async tx => {
      const latest = await tx.read(orderPath(order.id));
      if (!latest.paymentId && !latest.creationDisabled) {
        latest.creationDisabled = true;
        tx.write(orderPath(order.id), latest);
      }
      return latest;
    });
    throw disabled(order);
  }
  try { order = await saveCenter(store, order, remote); }
  catch { throw unavailable(order); }
  if (order.quoteChanged) throw quoteChanged(order);
  const response = {userId: session.id, order: publicOrder(order)};
  if (remote.status === 'PENDING' && order.paymentStatus === 'PENDING' && order.expiresAt === remote.expiresAt && Date.parse(order.expiresAt) > Date.now()) {
    try { response.checkoutUrl = checkoutLink(remote.checkoutUrl); }
    catch { throw unavailable(order); }
  }
  return response;
}

async function orderStatus(store, pay, session, id, readOnly) {
  const {id: userId, snapshot} = session;
  if (!businessIdPattern.test(id)) throw notFound();
  let order = await snapshot.read(orderPath(id));
  if (!order || order.userId !== userId) throw notFound();
  if (!readOnly && order.paymentId && order.entitlementStatus !== 'committed') {
    const remote = await pay.get(order.paymentId);
    order = await saveCenter(store, order, remote, snapshot);
  }
  return {userId, order: publicOrder(order)};
}

export async function membershipCatalog(env, dependencies, userId) {
  try {
    const pay = createPaymentClient(env, dependencies.paymentFetch || fetch);
    return json({...await catalog(pay, env), ...(userId ? {userId} : {})});
  } catch (error) { return failure(error); }
}

export async function handleMembership({path, request, input, env, session, store, dependencies}) {
  if (!isMembershipPath(path)) return null;
  try {
    if (path === prefix + '/rewards' && request.method === 'GET') {
      const [grant, permanent] = await Promise.all([
        session.snapshot.read(membershipPath(session.id)), hasPermanentAccess(session.snapshot, session.id, session.profile, env)
      ]);
      return json(rewardState(session.profile, grant, permanent));
    }
    if (request.method === 'POST' && (path === prefix + '/invite' || path === prefix + '/trial'))
      return await redeemReward(store, session, input, path === prefix + '/trial', env);
    if (path === prefix && request.method === 'GET') return json(await membershipState(session.snapshot, session.id, env, session.profile));
    const pay = createPaymentClient(env, dependencies.paymentFetch || fetch);
    if (path === prefix + '/catalog' && request.method === 'GET') return membershipCatalog(env, dependencies, session.id);
    if (path === prefix + '/orders') {
      if (request.method === 'POST') return json(await createOrder({env, session, input, store, pay}));
      if (request.method === 'GET') {
        const state = session.snapshot;
        const recent = await state.read(recentPath(session.id), {ids: []});
        const orders = await Promise.all(recent.ids.map(id => state.read(orderPath(id))));
        if (orders.some(o => !o || o.userId !== session.id)) throw unavailable();
        return json({userId: session.id, orders: orders.map(publicOrder)});
      }
    }
    if (path.startsWith(prefix + '/orders/') && request.method === 'GET')
      return json(await orderStatus(store, pay, session, path.slice((prefix + '/orders/').length), env.DATA_MIGRATION_READ_ONLY === 'true'));
    return json({error: '会员接口不支持此请求'}, 404);
  } catch (error) { return failure(error); }
}

// A manual change and a payment must agree on the end of the last period.
// Never overwrite a damaged timeline using only its displayed expiry.
function checkedCoverage(previous) {
  if (previous == null) return [];
  const periods = previous.coverage;
  if (!Array.isArray(periods) || !periods.length) throw unavailable();
  let end = -Infinity;
  for (const period of periods) {
    if (!Array.isArray(period) || period.length !== 2 || !period.every(Number.isSafeInteger) ||
        period[0] < end || period[0] > period[1]) throw unavailable();
    end = period[1];
  }
  if (Date.parse(previous.expiresAt) !== end) throw unavailable();
  return periods;
}

export class MembershipAdjustmentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// Edit just the current period, retaining any gaps for late payment events.
// Receipts and order snapshots stay in the payment ledger, even on revocation.
export function adjustMembership(previous, input, now = Date.now()) {
  const coverage = checkedCoverage(previous).slice();
  const current = coverage.at(-1);
  const active = current && current[1] > now;
  let end;
  switch (input?.action) {
    case 'extend':
      if (!Number.isSafeInteger(input.days) || input.days < 1 || input.days > 3650)
        throw new MembershipAdjustmentError('请输入 1 至 3650 之间的整数天数');
      end = (active ? current[1] : now) + input.days * 86400000;
      break;
    case 'setExpiry': {
      const value = typeof input.expiresAt === 'string' ? input.expiresAt.replace(/(:\d\d)Z$/, '$1.000Z') : '';
      end = Date.parse(value);
      if (!(end > now) || !/^\d{4}-/.test(value) || new Date(end).toISOString() !== value)
        throw new MembershipAdjustmentError('请选择有效的未来到期时间');
      if (current?.[1] === end) throw new MembershipAdjustmentError('会员到期时间未改变', 409);
      break;
    }
    case 'revoke':
      if (!active) throw new MembershipAdjustmentError('当前账号没有有效会员', 409);
      end = now;
      break;
    default:
      throw new MembershipAdjustmentError('不支持的会员操作');
  }
  // A future-dated payment must not cause the edited period to overlap
  // a second active interval if the upstream clock is ahead.
  if (coverage.length > 1 && coverage.at(-2)[1] > now) throw unavailable();
  if (current && current[1] >= now) coverage[coverage.length - 1] = [Math.min(current[0], now), end];
  else coverage.push([now, end]);
  return {...previous, version: 1, coverage, expiresAt: new Date(end).toISOString(), benefits: [...benefits]};
}

function grantCoverage(previous, rule, paidAt) {
  if (!rule || !Number.isSafeInteger(rule.days) || rule.days <= 0 || rule.startsAt !== 'payment' ||
      rule.renewal !== 'extend' || !rule.benefits?.length || !rule.benefits.every(b => benefits.includes(b))) throw unavailable();
  return addCoverage(previous, Date.parse(paidAt), rule.days * 86400000);
}

function giftMembership(previous, hours, now) {
  const {coverage, expiresAt} = addCoverage(previous, now, hours * 3600000);
  return {...previous, version: 1, coverage, expiresAt, benefits: [...benefits]};
}

async function creditInvitation(tx, id, counter, hours, now) {
  const path = membershipPath(id);
  const grant = giftMembership(await tx.read(path), hours, now);
  const stats = grant.invitationRewards ||= {};
  stats[counter] = (stats[counter] || 0) + 1;
  stats.rewardHours = (stats.rewardHours || 0) + hours;
  tx.write(path, grant);
}

function addCoverage(previous, start, durationMs) {
  // Keep disjoint coverage periods in payment-time order. A late notification
  // can extend a period, or bridge two periods, but cannot add a long-expired
  // purchase to an unrelated current membership. Contiguous renewals occupy
  // just one interval regardless of their number of orders.
  const prior = checkedCoverage(previous);
  const coverage = [];
  let end = start + durationMs;
  let index = 0;
  for (; index < prior.length; index++) {
    const [a, b] = prior[index];
    if (b < start) { coverage.push([a, b]); continue; }
    if (a > end) break;
    const duration = (b - a) + (end - start);
    start = Math.min(start, a);
    end = start + duration;
  }
  coverage.push([start, end], ...prior.slice(index));
  return {coverage, orderExpiresAt: new Date(end).toISOString(), expiresAt: new Date(coverage.at(-1)[1]).toISOString()};
}

export async function handlePaymentWebhook(request, env, dependencies) {
  if (request.method !== 'POST') return json({error: '仅支持 POST'}, 405);
  try {
    dependencies = membershipDependencies(dependencies);
    const event = await readPaymentEvent(request, env);
    if (env.DATA_MIGRATION_READ_ONLY === 'true') throw unavailable();
    const store = dependencies.accountStore || createAccountStore(env, dependencies.accountFetchImpl || dependencies.fetchImpl || fetch);
    const data = event.data, path = orderPath(data.productOrderId);
    const snapshot = await store.snapshot(), first = await snapshot.read(path);
    if (!first) throw unavailable();
    // If the center created an order and the response was lost, reconcile the
    // authoritative signed order before binding it or acknowledging the event.
    let recovered;
    if (!first.paymentId) {
      recovered = await createPaymentClient(env, dependencies.paymentFetch || fetch).get(data.orderId);
      validateCenter(recovered, first);
      if (recovered.id !== data.orderId || recovered.status !== 'PAID') throw unavailable();
    }
    await store.transaction(async tx => {
      const order = await tx.read(orderPath(data.productOrderId));
      if (order && !order.paymentId && recovered) updateFromCenter(order, recovered);
      if (!order || order.id !== data.productOrderId || order.mode !== event.mode || !order.paymentId ||
          order.paymentId !== data.orderId || order.sku !== data.sku || order.provider !== data.provider ||
          order.amount !== data.amount || order.currency !== data.currency || !order.userId || order.quoteChanged) throw unavailable();
      const receipt = await tx.read(eventPath(event.id));
      if (receipt) {
        if (receipt.orderId !== order.id || receipt.userId !== order.userId || receipt.paymentId !== data.orderId ||
            order.entitlementStatus !== 'committed' || order.eventId !== event.id) throw unavailable();
        return;
      }
      if (order.entitlementStatus === 'committed' || order.eventId) throw unavailable();
      const path = membershipPath(order.userId), previous = await tx.read(path), committedAt = nowISO();
      const {coverage, orderExpiresAt, expiresAt} = grantCoverage(previous, order.rule, data.paidAt);
      const grant = {...previous, version: 1, expiresAt, coverage, benefits: order.rule.benefits};
      // Only the first fulfilled paid order qualifies. Trials, gifts and
      // administrative changes never set this marker. Keep it past expiry
      // and beyond the rolling list of recent orders.
      if (order.invitedBy && order.invitedBy !== order.userId && !grant.referralOrderId) {
        const hours = order.rule.days * 24 / 2;
        await creditInvitation(tx, order.invitedBy, 'firstPurchaseCount', hours, Date.parse(committedAt));
        grant.referralOrderId = order.id;
      }
      tx.write(path, grant);
      tx.write(eventPath(event.id), {version: 1, userId: order.userId, orderId: order.id, paymentId: data.orderId, committedAt});
      tx.write(orderPath(order.id), {...order, paymentStatus: 'PAID', entitlementStatus: 'committed', eventId: event.id,
        paidAt: data.paidAt, committedAt, entitlementExpiresAt: orderExpiresAt});
    }, undefined, snapshot);
    return json({ok: true});
  } catch (error) { return failure(error); }
}
