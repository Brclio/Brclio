import {emptyAccountIndex, userPath} from './account-store.js';

const error = (message, status) => ({error: message, status});
const ownerOf = (map, key) => map && Object.hasOwn(map, key) ? map[key] : undefined;

export const validDeviceId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32,64}$/.test(value);
export const validVerifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(value);
export const expiredLink = () => error('绑定请求已失效，请在客户端重新发起', 400);

export function fromAccountPage(request) {
  const site = request.headers.get('Sec-Fetch-Site');
  if (site) return site === 'same-origin';
  const origin = new URL(request.url).origin;
  if (request.headers.has('Origin')) return request.headers.get('Origin') === origin;
  try { return new URL(request.headers.get('Referer')).origin === origin; }
  catch { return false; }
}

export function activeSession(credentials, owner) {
  if (credentials?.disabled === true) return false;
  const active = credentials?.sessions?.[owner.sessionKey];
  if (!active || active.mode !== owner.mode) return false;
  if (owner.exp === null) return active.mode === 'native' && active.exp === null;
  if (!Number.isSafeInteger(owner.exp) || owner.exp <= Math.floor(Date.now() / 1000)) return false;
  return active.exp === owner.exp || (active.mode === 'native' && active.exp === null && active.previousExp === owner.exp);
}

export function revokeDeviceApprovals(index, userId) {
  let changed = false;
  for (const [id, device] of Object.entries(index.devices || {})) {
    if (device.userId !== userId) continue;
    delete index.devices[id];
    changed = true;
  }
  return changed;
}

// Save credentials and, when changed, the device index in the same transaction.
export function revokeAccountSessions(index, credentials, userId) {
  credentials.sessions = {};
  let changed = revokeDeviceApprovals(index, userId);
  for (const [id, link] of Object.entries(index.deviceLinks || {})) {
    if (link.owner?.id !== userId) continue;
    delete index.deviceLinks[id];
    changed = true;
  }
  return changed;
}

export function deviceLink(index, id) {
  return ownerOf(index.deviceLinks, id);
}

export function sameLinkSession(entry, session) {
  return session?.isBearer && entry.owner.id === session.id && entry.owner.sessionKey === session.sessionKey;
}

// Use the authenticated owner as the target. Provider email is a conflict
// check only. Never write it to the owner's profile or the email-to-user index.
export async function checkLink(tx, index, provider, identity, owner, sameEmail = false) {
  const profile = await tx.read(userPath(owner.id, 'profile'));
  const credentials = await tx.read(userPath(owner.id, 'credentials'));
  if (profile?.id !== owner.id || !activeSession(credentials, owner)) return error('会话已失效，请重新登录', 401);
  const bySubject = ownerOf(index[provider], identity.sub);
  const byEmail = ownerOf(index.emails, identity.email);
  const credentialKey = provider === 'github' ? 'githubSub' : 'googleSub';
  const savedSubject = credentials[credentialKey];
  if (!profile.emailVerified || ownerOf(index.emails, profile.email) !== owner.id ||
      (sameEmail && profile.email !== identity.email) || (byEmail && byEmail !== owner.id) ||
      (bySubject && (bySubject !== owner.id || savedSubject !== identity.sub)) ||
      (savedSubject && savedSubject !== identity.sub)) {
    return error('无法绑定此第三方账号，请检查已关联的账号和邮箱', 409);
  }
  return {profile, credentials, credentialKey};
}

export function saveLink(tx, index, provider, identity, {profile, credentials, credentialKey}) {
  index[provider] = {...index[provider], [identity.sub]: profile.id};
  if (index.unlinkedOAuthSubjects?.[provider]) delete index.unlinkedOAuthSubjects[provider][identity.sub];
  profile.providers = Array.from(new Set([...(profile.providers || []), provider]));
  credentials[credentialKey] = identity.sub;
  tx.write('users/_index.json', index);
  tx.write(userPath(profile.id, 'profile'), profile);
  tx.write(userPath(profile.id, 'credentials'), credentials);
}

// Changes only on unlink. A signed browser link opened before that decision
// cannot silently restore it. Existing profiles and older link cookies start at 0.
export const unlinkRevision = (profile, provider) => profile?.oauthUnlinkRevisions?.[provider] || 0;

export async function unlinkProvider(tx, session, provider, otherProviderEnabled) {
  const profilePath = userPath(session.id, 'profile'), credentialsPath = userPath(session.id, 'credentials');
  const profile = await tx.read(profilePath), credentials = await tx.read(credentialsPath);
  if (profile?.id !== session.id || !activeSession(credentials, session)) return error('会话已失效，请重新登录', 401);
  const index = await tx.read('users/_index.json', emptyAccountIndex());
  const key = provider + 'Sub', subject = credentials[key];
  if (!subject && !profile.providers?.includes(provider)) return {profile};
  if (!subject || ownerOf(index[provider], subject) !== session.id ||
      unlinkRevision(profile, provider) !== unlinkRevision(session.profile, provider)) {
    return error('关联状态已发生变化，请刷新账号后重试', 409);
  }
  const other = provider === 'google' ? 'github' : 'google';
  const otherSubject = credentials[other + 'Sub'];
  const canUseOtherProvider = otherProviderEnabled && otherSubject && ownerOf(index[other], otherSubject) === session.id;
  const canUsePassword = credentials.password?.hash &&
    (ownerOf(index.usernames, profile.username.toLowerCase()) === session.id || ownerOf(index.emails, profile.email) === session.id);
  if (!canUsePassword && !canUseOtherProvider) return error('请先设置登录密码或关联另一种可用登录方式，再解除关联', 409);

  const removed = Object.assign(Object.create(null), index.unlinkedOAuthSubjects?.[provider]);
  for (const [alias, ownerId] of Object.entries(index[provider])) {
    if (ownerId !== session.id) continue;
    delete index[provider][alias];
    removed[alias] = true;
  }
  index.unlinkedOAuthSubjects = {...index.unlinkedOAuthSubjects, [provider]: removed};
  delete credentials[key];
  for (const [id, link] of Object.entries(index.deviceLinks || {})) {
    if (link.provider === provider && link.owner?.id === session.id) delete index.deviceLinks[id];
  }
  profile.providers = (profile.providers || []).filter(name => name !== provider);
  profile.oauthUnlinkRevisions = {...profile.oauthUnlinkRevisions, [provider]: unlinkRevision(profile, provider) + 1};
  profile.updatedAt = new Date().toISOString();
  tx.write('users/_index.json', index);
  tx.write(credentialsPath, credentials);
  tx.write(profilePath, profile);
  return {profile};
}
