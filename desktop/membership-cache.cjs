'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

// The main process calls write only with confirmed account service responses.
// Select public fields explicitly: session responses can also carry a bearer
// token or CSRF secret, neither of which belongs in this offline snapshot.
function publicSnapshot(session, membership) {
  const profile = session?.user;
  if (typeof profile?.id !== 'string' || !profile.id) throw new Error('缺少已验证的账号。');
  const user = { id: profile.id };
  for (const field of ['username', 'nickname', 'email', 'avatarUrl']) {
    if (typeof profile[field] === 'string' || profile[field] === null) user[field] = profile[field];
  }
  if (Array.isArray(profile.providers)) user.providers = profile.providers.filter(p => typeof p === 'string');
  const summary = { user };
  for (const field of ['passwordEnabled', 'passwordSessionPolicies', 'providerUnlinkEnabled', 'emailEnabled', 'googleEnabled', 'githubEnabled']) {
    if (typeof session[field] === 'boolean') summary[field] = session[field];
  }
  if (!membership) return { session: summary, membership: null };
  if (membership.userId !== user.id || typeof membership.active !== 'boolean' ||
      (membership.active && !Number.isFinite(Date.parse(membership.expiresAt))) ||
      !membership.permissions || typeof membership.permissions !== 'object' || Array.isArray(membership.permissions)) {
    throw new Error('会员状态与当前账号不符。');
  }
  const permissions = {};
  for (const feature of ['xhsOriginalVideo', 'xhsProfileBatch']) {
    permissions[feature] = membership.active && membership.permissions[feature] === true;
  }
  return { session: summary, membership: {
    userId: user.id, active: membership.active, expiresAt: membership.expiresAt ?? null,
    ...(membership.active && membership.permanent === true ? { permanent: true } : {}), permissions
  } };
}

function signature(key, token, snapshot) {
  return crypto.createHmac('sha256', key).update('brclio.desktop.membership.v1\0')
    .update(token).update('\0').update(JSON.stringify(snapshot)).digest();
}

async function protectionAvailable(safeStorage) {
  if (!safeStorage || !await safeStorage.isAsyncEncryptionAvailable()) return false;
  return process.platform !== 'linux' ||
    ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend());
}

function createMembershipCache({ directory, safeStorage }) {
  const file = path.join(directory, 'membership-cache.v1.json');
  let pending = Promise.resolve();
  let record = null, key = null;
  function boundTo(token) {
    return record && crypto.timingSafeEqual(signature(key, token, record.snapshot), Buffer.from(record.mac, 'hex'));
  }
  function enqueue(action) {
    const next = pending.then(action);
    pending = next.catch(() => {});
    return next;
  }
  async function restore() {
    if (record) return;
    try {
      if ((await fs.stat(file)).size > 256 * 1024 || !await protectionAvailable(safeStorage)) return;
      const saved = JSON.parse(await fs.readFile(file, 'utf8'));
      if (saved?.version !== 1 || typeof saved.wrappedKey !== 'string' ||
          typeof saved.mac !== 'string' || !/^[a-f0-9]{64}$/.test(saved.mac) || !saved.snapshot?.session?.user?.id) return;
      const decrypted = await safeStorage.decryptStringAsync(Buffer.from(saved.wrappedKey, 'base64'));
      if (!/^[a-f0-9]{64}$/.test(decrypted.result)) return;
      key = Buffer.from(decrypted.result, 'hex');
      record = saved;
    } catch { /* Missing, corrupt, or protected by a different OS account/device. */ }
  }
  return {
    read(token) {
      return enqueue(async () => {
        if (typeof token !== 'string' || !token) return null;
        await restore();
        return boundTo(token) ? structuredClone(record.snapshot) : null;
      });
    },
    write(token, { session, membership, previousToken }) {
      return enqueue(async () => {
        if (typeof token !== 'string' || !token) throw new Error('缺少登录凭据。');
        await restore();
        const sameLogin = boundTo(token);
        if (membership === undefined) {
          // A later session response may update the profile while an order
          // synchronization is installing new rights in this same queue.
          if (!sameLogin && !(previousToken && boundTo(previousToken) && record.snapshot.session.user.id === session.user.id)) return;
          membership = record.snapshot.membership;
        }
        const snapshot = publicSnapshot(session, membership);
        if (sameLogin && record.wrappedKey && JSON.stringify(snapshot) === JSON.stringify(record.snapshot)) return;
        const prior = record?.snapshot.membership;
        const rotate = !sameLogin || (membership?.active &&
          (!prior?.active || membership.expiresAt !== prior.expiresAt || snapshot.membership.permanent !== prior.permanent));
        if (rotate) {
          key?.fill(0);
          key = crypto.randomBytes(32);
        }
        let wrappedKey = null;
        try {
          if (await protectionAvailable(safeStorage)) {
            wrappedKey = (!rotate && record?.wrappedKey) || (await safeStorage.encryptStringAsync(key.toString('hex'))).toString('base64');
          }
        } catch { /* A locked keychain still allows this online session to run in memory. */ }
        record = { version: 1, wrappedKey, snapshot, mac: signature(key, token, snapshot).toString('hex') };
        if (!wrappedKey) {
          // Don't resurrect an older persisted membership if OS protection comes back.
          await fs.rm(file, { force: true });
          return;
        }
        const temporary = file + '.' + crypto.randomUUID() + '.tmp';
        try {
          await fs.mkdir(directory, { recursive: true });
          await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
          await fs.rename(temporary, file);
        } catch (error) {
          record.wrappedKey = null;
          await fs.rm(file, { force: true }).catch(() => {});
          throw error;
        } finally { await fs.rm(temporary, { force: true }); }
      });
    },
    settle() { return pending; },
    clear() {
      return enqueue(async () => {
        key?.fill(0);
        key = null;
        record = null;
        await fs.rm(file, { force: true });
      });
    }
  };
}

module.exports = { createMembershipCache, protectionAvailable };
