'use strict';

// One entitlement decision per native login and process. The renderer never
// supplies the account, permissions or expiry used for this decision.
function createLaunchMembership(cache, fetchMembership, now, forgetRejectedLogin) {
  let current;
  function identify(token, session, { previousToken = token, offline = false } = {}) {
    if (current?.token === token && current.session.user.id === session.user.id) {
      // A login response only contains the user. The subsequent session check
      // also supplies sign-in providers and password availability.
      current.session = { ...current.session, ...session };
      return current.saved;
    }
    const state = { token, session, started: now(), status: null };
    current = state;
    state.saved = (async () => {
      const record = await cache.read(previousToken).catch(() => null);
      if (state !== current) throw new Error('账号已切换。');
      const known = record?.session.user.id === session.user.id ? record.membership : null;
      // Login is durable even when the membership service is slow or unavailable.
      // Rebind verified rights from the same old bearer when upgrading a session.
      if (!offline) await cache.write(token, { session: state.session, membership: known || null }).catch(() => {});
      return known;
    })();
    state.pending = state.saved.then(known => synchronize(state, known, offline));
    // Initialization also runs when the account page hasn't opened yet.
    state.pending.catch(() => {});
    return state.saved;
  }
  async function synchronize(state, known, offline, purchase = false) {
    if (state !== current) throw new Error('账号已切换。');
    let status, denied = false;
    try {
      if (!offline) status = await fetchMembership(state.token);
    } catch (error) {
      if (error.status === 401) {
        if (state === current) await forgetRejectedLogin(state.token);
        throw error;
      }
      if (error.status === 403) {
        denied = true;
        status = { userId: state.session.user.id, active: false, expiresAt: null, permissions: {} };
      } else if (purchase) throw error;
    }
    if (!status && known) {
      const active = known.active && Date.parse(known.expiresAt) > state.started;
      status = { ...known, active, permissions: active ? known.permissions : {} };
    }
    if (status && (status.userId !== state.session.user.id || typeof status.active !== 'boolean' ||
        !status.permissions || (status.active && !Number.isFinite(Date.parse(status.expiresAt))))) {
      throw new Error('会员信息与当前账号不符。');
    }
    if (state !== current) throw new Error('账号已切换。');
    if (purchase && !denied && state.status?.active && status?.active === false) return;
    state.status = status;
    await cache.write(state.token, { session: state.session, membership: status || null }).catch(() => {});
  }
  async function read(token, purchase = false) {
    const state = current;
    if (!state || state.token !== token) return null;
    await state.pending;
    if (purchase && state === current) {
      state.purchase ??= synchronize(state, null, false, true).finally(() => { state.purchase = null; });
      await state.purchase;
    }
    if (state !== current) throw new Error('账号已切换。');
    if (!state.status) throw new Error('暂时无法确认会员状态，请联网后重新打开软件。');
    return { ...state.status, validForLaunch: true };
  }
  return { identify, read, has: token => current?.token === token,
    offlineSession: async token => (await cache.read(token).catch(() => null))?.session,
    close() { current = null; return cache.settle?.(); },
    clear() { current = null; return cache.clear(); } };
}

module.exports = { createLaunchMembership };
