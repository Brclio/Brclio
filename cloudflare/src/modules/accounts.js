import {createAccountStore, emptyAccountIndex, userPath} from '../account-store.js';
import {revokeAccountSessions} from '../account-links.js';
import {digest} from '../accounts-crypto.js';
import {accountAdminEmail} from '../auth.js';
import {json, rateLimit, readJSON} from '../http.js';
import {accountAdminPath, adjustMembership, isVerifiedAdmin, membershipDependencies, membershipFromGrant, membershipPath, MembershipAdjustmentError} from '../membership.js';

export const metadata = Object.freeze({
  id: 'accounts', name: '账号与会员', description: '查找账号，管理登录状态和会员有效期。', status: 'implemented'
});
export function handlePublic() { return null; }

const prefix = '/api/admin/accounts';
const indexPath = 'users/_index.json';
// Four documents per row, plus index, manifest, branch and App token requests.
const pageSize = 10;
const accessActions = ['disable', 'enable', 'signOut'];
const actions = [...accessActions, 'extend', 'setExpiry', 'revoke', 'setPermanent', 'unsetPermanent'];
class AccountAdminError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
const conflict = () => new AccountAdminError('账号或会员状态已变化，请刷新后重新确认', 409);

// Search the shared indexes before reading any per-user files. Aliases and
// provider bindings must not duplicate rows or expose OAuth subjects.
function indexedIds(index, query = '') {
  const ids = new Set();
  for (const field of ['emails', 'usernames', 'google', 'github']) {
    const searchable = field === 'emails' || field === 'usernames';
    for (const [key, id] of Object.entries(index[field] || {})) {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('Invalid account index');
      if (!query || id.toLowerCase().includes(query) || (searchable && key.toLowerCase().includes(query))) ids.add(id);
    }
  }
  return ids;
}

async function readRecords(state, id, index, env) {
  const [profile, credentials, grant, history] = await Promise.all([
    state.read(userPath(id, 'profile')), state.read(userPath(id, 'credentials')),
    state.read(membershipPath(id)), state.read(accountAdminPath(id), {version: 1, revision: 0, entries: []})
  ]);
  if (profile?.id !== id || !credentials ||
      !Array.isArray(history.entries) || !Number.isSafeInteger(history.revision) || history.revision < 0)
    throw new Error('Invalid account record');
  // Legacy identities may have only a provider, a username or a mailbox.
  // Never infer a missing address from a linked provider.
  const owner = accountAdminEmail(env);
  // A partial match still protects the owner from lockout, but does not
  // establish a verified identity for automatic membership.
  const protectedAccount = profile.email?.trim().toLowerCase() === owner || index.emails?.[owner] === id;
  const isAdmin = await isVerifiedAdmin(state, id, profile, env, index);
  return {profile, credentials, grant, history, isAdmin, protectedAccount};
}

async function summary({profile, credentials, grant, history, isAdmin, protectedAccount}, now) {
  const {id} = profile;
  const permanent = isAdmin || history.permanent === true;
  const {active} = membershipFromGrant(grant, id, now, permanent);
  const last = history.entries.at(-1);
  const disabled = credentials.disabled === true;
  const sessionCount = disabled ? 0 : Object.values(credentials.sessions || {}).filter(s =>
    (s.mode === 'native' && s.exp === null) || (Number.isSafeInteger(s.exp) && s.exp * 1000 > now)).length;
  const account = {
    id, username: profile.username || id, email: profile.email || '', emailVerified: profile.emailVerified === true,
    isAdmin, nickname: profile.nickname || '', createdAt: profile.createdAt || null,
    providers: (profile.providers || []).filter(name => ['password', 'google', 'github'].includes(name)),
    disabled, sessionCount, protectedAccount, membership: {active, permanent, expiresAt: grant?.expiresAt || null},
    lastAction: last ? {at: last.at, action: last.action, actor: last.actor, reason: last.reason} : null
  };
  // A new login, a payment or another admin action must invalidate a pending
  // confirmation. Never include password material in the response or digest.
  const revision = await digest(JSON.stringify([account, credentials.sessions, grant, history.revision]));
  return {...account, revision};
}

async function listAccounts(store, params, env) {
  const page = params.get('page') ?? '1';
  const query = (params.get('q') || '').trim().normalize('NFKC').toLowerCase();
  if (!/^[1-9]\d{0,7}$/.test(page) || query.length > 254) throw new AccountAdminError('分页或搜索条件无效');
  const state = await store.snapshot();
  const index = await state.read(indexPath, emptyAccountIndex());
  const ids = [...indexedIds(index, query)];
  const start = (Number(page) - 1) * pageSize, now = Date.now();
  const accounts = await Promise.all(ids.slice(start, start + pageSize).map(async id => {
    try { return await summary(await readRecords(state, id, index, env), now); }
    catch { return {id, unavailable: true}; }
  }));
  if (accounts.length && accounts.every(row => row.unavailable)) throw new Error('Account records unavailable');
  return {accounts, total: ids.length, page: Number(page), pageSize, readOnly: env.DATA_MIGRATION_READ_ONLY === 'true'};
}

async function readAction(request) {
  let input;
  try { input = await readJSON(request, 2048); }
  catch { throw new AccountAdminError('请求格式无效'); }
  if (!actions.includes(input?.action) || typeof input.revision !== 'string' || !/^[\w-]{43}$/.test(input.revision))
    throw new AccountAdminError('操作或记录版本无效');
  const allowed = ['action', 'revision', 'reason'];
  if (input.action === 'extend') allowed.push('days');
  if (input.action === 'setExpiry') allowed.push('expiresAt');
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new AccountAdminError('操作参数无效');
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || [...reason].length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(reason))
    throw new AccountAdminError('请填写 1 至 120 字的操作原因');
  return {...input, reason};
}

async function updateAccount(store, id, input, env, session) {
  return store.transaction(async tx => {
    const index = await tx.read(indexPath, emptyAccountIndex());
    if (!indexedIds(index).has(id)) throw new AccountAdminError('未找到账号', 404);
    const records = await readRecords(tx, id, index, env);
    const now = Date.now(), before = await summary(records, now);
    if (before.revision !== input.revision) throw conflict();
    const {credentials, history} = records;
    const {action, reason} = input;
    if (accessActions.includes(action)) {
      if (before.protectedAccount) throw new AccountAdminError('不能在这里停用或退出管理员账号', 403);
      if ((action === 'enable') !== before.disabled) throw conflict();
      if (action !== 'signOut') credentials.disabled = action === 'disable';
      if (revokeAccountSessions(index, credentials, id)) tx.write(indexPath, index);
      tx.write(userPath(id, 'credentials'), credentials);
    } else if (before.isAdmin) {
      throw new AccountAdminError('管理员自带永久会员，无法在此修改', 403);
    } else if (action === 'setPermanent' || action === 'unsetPermanent') {
      const permanent = action === 'setPermanent';
      if (before.membership.permanent === permanent) throw conflict();
      history.permanent = permanent;
    } else {
      if (before.membership.permanent) throw new AccountAdminError('请先取消永久会员，再调整定期会员', 409);
      records.grant = adjustMembership(records.grant, input, now);
      tx.write(membershipPath(id), records.grant);
    }
    if (history.revision >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid history revision');
    history.revision++;
    history.entries = [...history.entries.slice(-49), {
      at: new Date(now).toISOString(), action, reason, actor: session.email,
      previousExpiry: before.membership.expiresAt, expiresAt: records.grant?.expiresAt ?? null,
      previousPermanent: before.membership.permanent, permanent: records.isAdmin || history.permanent === true,
      previousDisabled: before.disabled, disabled: credentials.disabled === true,
      previousSessionCount: before.sessionCount
    }];
    tx.write(accountAdminPath(id), history);
    return {account: await summary(records, now)};
  }, 3);
}

// Called only by the authenticated, same-origin, CSRF-checked admin router.
export async function handleAdmin(request, env, session, dependencies = {}) {
  const url = new URL(request.url), path = url.pathname;
  if (path !== prefix && !path.startsWith(prefix + '/')) return null;
  if (!accountAdminEmail(env) || session.email.trim().toLowerCase() !== accountAdminEmail(env))
    return json({error: '需要账号管理员权限'}, 403);
  const list = path === prefix;
  const id = path.slice(prefix.length + 1);
  if (!list && !/^[a-zA-Z0-9-]+$/.test(id)) return json({error: '账号 ID 无效'}, 404);
  const method = list ? 'GET' : 'PUT';
  if (request.method !== method) return json({error: '不支持的请求方法'}, 405, {Allow: method});
  if (!list && env.DATA_MIGRATION_READ_ONLY === 'true')
    return json({error: '用户数据正在迁移，请稍后重试', code: 'DATA_MIGRATION_READ_ONLY'}, 503, {'Retry-After': '120'});
  try {
    if (!await rateLimit(env, 'ACCOUNT_LIMITER', 'admin:accounts:' + session.email, 120))
      return json({error: '操作过于频繁，请稍后重试'}, 429, {'Retry-After': '60'});
    const store = dependencies.accountStore || createAccountStore(env, membershipDependencies(dependencies).accountFetchImpl);
    if (list) return json(await listAccounts(store, url.searchParams, env));
    return json(await updateAccount(store, id, await readAction(request), env, session));
  } catch (error) {
    if (error instanceof AccountAdminError || error instanceof MembershipAdjustmentError)
      return json({error: error.message}, error.status);
    return json({error: '账号数据暂不可用，请稍后刷新并核对操作结果'}, 503);
  }
}
