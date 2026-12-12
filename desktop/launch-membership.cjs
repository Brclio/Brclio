'use strict';

// Current native bearers may be persistent or carry a finite expiry. The
// credential MAC authenticates the exact bearer before this payload is used.
function sessionDeadline(token, owner) {
  if (!token.includes('.')) return Infinity;
  try {
    const grant = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
    if (grant.typ === 'account' && grant.mode === 'native' && grant.id === owner) {
      if (grant.exp === null) return Infinity;
      if (Number.isSafeInteger(grant.exp)) return grant.exp * 1000;
    }
  } catch { /* Unrecognized structured bearers require online verification. */ }
  return 0;
}

// The renderer can request a synchronization, but only the authenticated
// account service supplies the rights sealed by the native credential store.
function createLaunchMembership(cache, fetchMembership, now, forgetRejectedLogin) {
  let current;
  const changed = () => new Error('账号已切换。');
  const unavailable = () => new Error('暂时无法确认会员状态，请联网后刷新会员。');

  function identify(token, session, { previousToken = token, local = false } = {}) {
    if (current && (current.token === token || current.token === previousToken) && current.session.user.id === session.user.id) {
      const state = current;
      if (local) return state.ready;
      state.session = { ...state.session, ...session };
      // The session endpoint may rotate a legacy bearer while its startup
      // membership lookup is running. Both tokens represent this same login.
      state.token = token;
      state.deadline = sessionDeadline(token, session.user.id);
      state.ready = state.ready.then(() => {
        if (state !== current) throw changed();
        return cache.write(token, { session: state.session, previousToken }).catch(() => {});
      });
      return state.ready;
    }
    const state = { token, session, deadline: sessionDeadline(token, session.user.id), retryAt: 0, pending: null };
    current = state;
    state.ready = (async () => {
      const saved = await cache.read(previousToken).catch(() => null);
      if (state !== current) throw changed();
      const member = saved?.session.user.id === session.user.id ? saved.membership : null;
      if (!local) await cache.write(token, { session: state.session, membership: member }).catch(() => {});
      if (state !== current) throw changed();
      // Each login or restored session starts one background check. A slow
      // service cannot hold up sign-in or access to a verified local credential.
      state.startup = synchronize(state);
      state.startup.catch(() => {});
    })();
    return state.ready;
  }

  function synchronize(state, refresh = false) {
    if (state !== current) return Promise.reject(changed());
    if (state.pending) {
      if (refresh && !state.refreshing) return state.pending.catch(() => {}).then(() => synchronize(state, true));
      return state.pending;
    }
    state.refreshing = refresh;
    state.pending = (async () => {
      const bearer = state.token;
      let member;
      try {
        member = await fetchMembership(bearer);
      } catch (error) {
        if (state !== current) throw changed();
        if (error.status === 401) {
          await forgetRejectedLogin(bearer);
          throw error;
        }
        if (error.status !== 403) {
          state.retryAt = now() + 30000;
          throw error;
        }
        member = { userId: state.session.user.id, active: false, expiresAt: null, permissions: {} };
      }
      if (state !== current) throw changed();
      if (member?.userId !== state.session.user.id || typeof member.active !== 'boolean' ||
          !member.permissions || typeof member.permissions !== 'object' || Array.isArray(member.permissions) ||
          (member.active && !Number.isFinite(Date.parse(member.expiresAt)))) {
        state.retryAt = now() + 30000;
        await cache.write(state.token, { session: state.session, membership: null });
        throw new Error('会员信息与当前账号不符。');
      }
      await cache.write(state.token, { session: state.session, membership: member });
    })().finally(() => { state.pending = null; });
    return state.pending;
  }

  async function read(token, refresh = false, awaitStartup = false) {
    const state = current;
    if (!state || state.token !== token || state.deadline <= now()) return null;
    await state.ready;
    if (state !== current) throw changed();
    if (awaitStartup) {
      // The account page joins the launch's single attempt after rendering the
      // local result. Tools continue to read the credential while it is pending.
      await state.startup.catch(() => {});
      if (state !== current) return null;
      await state.ready;
    }
    let saved = await cache.read(state.token);
    if (state !== current) throw changed();
    if (refresh || (!awaitStartup && !saved?.membership)) {
      if (!refresh && !state.pending && now() < state.retryAt) throw unavailable();
      try { await synchronize(state, refresh); }
      catch (error) {
        if (refresh || error.status || state !== current) throw error;
        throw unavailable();
      }
      if (state !== current) throw changed();
      saved = await cache.read(state.token);
    }
    if (state !== current) throw changed();
    const member = saved?.membership;
    if (!member || member.userId !== state.session.user.id) throw unavailable();
    if (state.deadline <= now()) return null;
    const active = member.active && Date.parse(member.expiresAt) > now();
    return { ...member, active, permissions: active ? member.permissions : { xhsOriginalVideo: false, xhsProfileBatch: false },
      localCredential: true };
  }
  return { identify, read, has: token => current?.token === token && current.deadline > now(),
    async offlineSession(token) {
      const session = (await cache.read(token).catch(() => null))?.session;
      return session && sessionDeadline(token, session.user.id) > now() ? session : null;
    },
    close() { current = null; return cache.settle?.(); },
    clear() { current = null; return cache.clear(); } };
}

module.exports = { createLaunchMembership };
