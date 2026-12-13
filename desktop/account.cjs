'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const isSuggestionRequest = require('../web/suggestion-routes.js');
const membership = require('../web/membership-contract.js');

const ORIGIN = 'https://tools.brclio.com';
const MAX_BYTES = 128 * 1024;
const LOG_COPIES = '/api/account/apps/terminal/log-copies';
const LOG_BYTES = 560 * 1024;
const FEEDBACK_MAX_BYTES = 1024 * 1024;
const SESSION = '/api/account/session';
const PASSWORD_DEVICES = '/api/account/password/devices';
const UNLINK_PROVIDER = '/api/account/oauth/unlink';
const SESSION_WITH_UNREAD = '/api/account/session?include=suggestionUnreadCount';
const ROUTES = { '/api/account/session': ['GET'], [SESSION_WITH_UNREAD]: ['GET'], '/api/account/code': ['POST'],
  '/api/account/register': ['POST'], '/api/account/login': ['POST'],
  '/api/account/logout': ['POST'], '/api/account/data': ['GET', 'PUT'],
  '/api/account/profile': ['PUT'], '/api/account/password': ['POST'], [PASSWORD_DEVICES]: ['POST'], [UNLINK_PROVIDER]: ['POST'], '/api/account/feedback': ['POST'] };

function validateAccountRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('账号请求格式无效。');
  const method = input.method === undefined ? 'GET' : input.method;
  const knownRoute = typeof input.path === 'string' && Object.hasOwn(ROUTES, input.path) && ROUTES[input.path].includes(method);
  if (!knownRoute && !isSuggestionRequest(input.path, method) && !membership.permits(input.path, method)) throw new TypeError('账号请求路径或方法无效。');
  if (input.path === UNLINK_PROVIDER && (input.body?.confirmed !== true || !['google', 'github'].includes(input.body.provider)
      || typeof input.body.expectedUserId !== 'string' || !input.body.expectedUserId || input.body.expectedUserId.length > 128)) {
    throw new TypeError('请确认要解除关联的账号和登录方式。');
  }
  let body;
  if (input.body !== undefined) {
    if (method === 'GET' || !input.body || typeof input.body !== 'object' || Array.isArray(input.body)) throw new TypeError('账号请求数据无效。');
    body = JSON.stringify(input.body);
    if (Buffer.byteLength(body) > (input.path === '/api/account/feedback' ? FEEDBACK_MAX_BYTES : MAX_BYTES)) throw new TypeError('账号请求数据过大。');
  }
  return { path: input.path, method, body };
}

function createAccountStore(directory) {
  const filename = path.join(directory, 'account-session.json');
  let pending = Promise.resolve();
  const validToken = token => typeof token === 'string' && /^[\x21-\x7e]{16,4096}$/.test(token);
  async function readRecord() {
    try {
      const value = JSON.parse(await fs.readFile(filename, 'utf8'));
      return validToken(value?.token) ? value : null;
    } catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
  }
  async function writeRecord(value) {
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${filename}.${process.pid}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
      await fs.chmod(temporary, 0o600);
      await fs.rename(temporary, filename);
    } finally { await fs.rm(temporary, { force: true }); }
  }
  function enqueue(action) {
    const operation = pending.then(action);
    pending = operation.catch(() => {});
    return operation;
  }
  return {
    async read() {
      await pending;
      return (await readRecord())?.token ?? null;
    },
    write(token, verifiedOwner) {
      return enqueue(async () => {
        if (token === null) { await fs.rm(filename, { force: true }); return; }
        if (!validToken(token)) throw new Error('账号会话数据无效。');
        await writeRecord(verifiedOwner ? { token, suggestionOwner: verifiedOwner } : { token });
      });
    },
    rememberSuggestionOwner(token, userId) {
      return enqueue(async () => {
        const record = await readRecord();
        if (!record || record.token !== token || (record.suggestionOwner ?? null) === userId) return;
        if (userId) record.suggestionOwner = userId;
        else delete record.suggestionOwner;
        await writeRecord(record);
      });
    },
    async suggestionOwner() {
      await pending;
      const record = await readRecord();
      if (!record?.suggestionOwner) return null;
      // A successful login or session check sets the owner. Respect the
      // signed grant's expiry even when the server is unreachable on restart.
      try {
        const grant = JSON.parse(Buffer.from(record.token.split('.')[0], 'base64url').toString());
        if (grant.typ === 'account' && grant.mode === 'native' && grant.id === record.suggestionOwner &&
            (grant.exp === null || (Number.isSafeInteger(grant.exp) && grant.exp > Math.floor(Date.now() / 1000)))) return record.suggestionOwner;
      } catch { /* Unknown token formats require a fresh session check. */ }
      return null;
    },
  };
}

function abortError() { return new Error('浏览器登录已取消，请重新登录。'); }
function createAccountClient({ directory, membershipCache, pendingLogout, onSessionChange = () => {}, fetch = globalThis.fetch, openExternal, store = createAccountStore(directory),
  randomBytes = crypto.randomBytes, now = Date.now, delay = (ms, signal) => new Promise((resolve, reject) => {
    const finish = () => { signal?.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(finish, ms);
    const abort = () => { clearTimeout(timer); reject(abortError()); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  }), pollInterval = 2000, googleTimeout = 300000, browserLoginTimeout = googleTimeout } = {}) {
  let pendingLogin, pendingLink, authTransition, closed = false, csrf = '', authVersion = 0;
  const controllers = new Set();
  const launch = membershipCache && require('./launch-membership.cjs').createLaunchMembership(membershipCache,
    token => requestRaw(membership.base, 'GET', undefined, undefined, { token, timeout: 8000 }), now, forgetRejectedLogin);
  let initializingSession, refreshingMembership;
  async function requestRaw(target, method, body, outerSignal, options = {}) {
    if (closed) throw new Error('客户端已关闭。');
    if (controllers.size >= 8) throw new Error('账号操作繁忙，请稍后重试。');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    controllers.add(controller);
    outerSignal?.addEventListener('abort', cancel, { once: true });
    if (outerSignal?.aborted) cancel();
    const timer = setTimeout(cancel, options.timeout ?? (target === '/api/account/feedback' ? 90000 : 30000));
    try {
      const token = Object.hasOwn(options, 'token') ? options.token : await store.read();
      const response = await fetch(`${ORIGIN}${target}`, { method, body, redirect: 'manual', credentials: 'omit',
        headers: { Accept: 'application/json', 'X-Brclio-Client': 'native', 'X-Brclio-Persistent-Session': '1', ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...options.headers, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, signal: controller.signal });
      if (response.status >= 300 && response.status < 400) throw new Error('账号服务跳转无效，请稍后重试。');
      if (response.headers.get('cf-mitigated') === 'challenge') throw new Error('账号请求需要完成网站安全验证，请稍后重试。');
      if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('账号服务暂时不可用，请稍后重试。');
      const reader = response.body?.getReader();
      const chunks = []; let size = 0;
      if (reader) {
        try { while (true) { const { done, value } = await reader.read(); if (done) break;
          size += value.byteLength; if (size > (target === LOG_COPIES ? LOG_BYTES : MAX_BYTES)) throw new Error('账号服务响应过大。'); chunks.push(Buffer.from(value));
        } } finally { await reader.cancel().catch(() => {}); }
      }
      let value;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('账号服务响应无效。'); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('账号服务响应无效。');
      if (!response.ok) {
        if (membership.purchaseError(target, value)) return { code: value.code, order: value.order };
        // Never replay server HTML, request headers, or token-bearing URLs into the UI.
        const message = typeof value.error === 'string' ? value.error : value.error?.message || value.message;
        const error = new Error(typeof message === 'string' ? message.slice(0, 500) : '账号操作失败，请稍后重试。');
        if (target.startsWith('/api/account/chat/') && value.code === 'CHAT_IMAGE_RECEIPT_INVALID') {
          error.message = 'CHAT_IMAGE_RECEIPT_INVALID ' + error.message;
        }
        error.status = response.status;
        if (launch && token && response.status === 401 && (target === '/api/account/data' || target.startsWith(membership.base + '/'))) {
          await forgetRejectedLogin(token);
        }
        throw error;
      }
      if ((target === '/api/account/session' || target === SESSION_WITH_UNREAD) && token && store.rememberSuggestionOwner) {
        // Keep account operations available if the optional local cache cannot be written.
        await store.rememberSuggestionOwner(token, value.user?.id || null).catch(() => {});
      }
      return value;
    } catch (error) {
      if (controller.signal.aborted) throw outerSignal?.aborted ? abortError() : new Error('账号请求超时，请稍后重试。');
      throw error;
    } finally { clearTimeout(timer); outerSignal?.removeEventListener('abort', cancel); controllers.delete(controller); }
  }
  async function accept(value, version, sessionCheck = false, previousToken) {
    if (version !== authVersion) throw new Error('账号状态已变化，请重新登录。');
    const received = value.token;
    if (received !== undefined) {
      if (typeof received !== 'string' || !value.user?.id) throw new Error('账号服务返回的登录信息无效。');
      await store.write(received, value.user.id);
      delete value.token;
      if (version !== authVersion) throw new Error('账号已切换。');
      if (!sessionCheck) onSessionChange();
    }
    if (launch && value.user?.id && (received || sessionCheck)) {
      await launch.identify(received || previousToken, value, { previousToken: sessionCheck ? previousToken : received });
      if (version !== authVersion) throw new Error('账号已切换。');
    }
    if (typeof value.csrf === 'string') csrf = value.csrf;
    return value;
  }
  function cancelOAuth() { pendingLink = null; pendingLogin?.abort(); return { canceled: true }; }
  function beginAuthChange() {
    authTransition?.resolve();
    authVersion++;
    return authTransition = Promise.withResolvers();
  }
  function finishAuthChange(change) {
    if (!change) return;
    if (authTransition === change) authTransition = null;
    change.resolve();
  }
  async function request(input) {
    const next = validateAccountRequest(input);
    const authChange = ['/api/account/login', '/api/account/register', '/api/account/logout'].includes(next.path);
    // Settings retain the current bearer, but a pending browser login must not replace it.
    if (authChange || ['/api/account/profile', '/api/account/password', PASSWORD_DEVICES, UNLINK_PROVIDER].includes(next.path)) cancelOAuth();
    const change = authChange ? beginAuthChange() : null;
    try { return await performRequest(next, input, authVersion); }
    finally { finishAuthChange(change); }
  }
  async function performRequest(next, input, version) {
    if (launch && next.path === membership.base) {
      return readMembership(input.membershipSync === true || input.refreshAfterPurchase === true, input.startupMembershipSync === true);
    }
    if (next.path === SESSION || next.path === SESSION_WITH_UNREAD) return readSession(next.path, input.preferLocalSession === true);
    if (next.path === UNLINK_PROVIDER) {
      const token = await store.read();
      if (!token || version !== authVersion) throw new Error('账号已变化，请重新确认。');
      const result = await requestRaw(next.path, next.method, next.body, undefined, { token });
      if (await store.read() !== token || version !== authVersion || result.ok !== true ||
          result.user?.id !== input.body.expectedUserId || Object.hasOwn(result, 'token')) {
        throw new Error('账号状态已变化，请刷新关联状态。');
      }
      return { ok: true, user: result.user };
    }
    if (next.path === PASSWORD_DEVICES || (next.path === '/api/account/password' && Object.hasOwn(input.body || {}, 'sessionPolicy'))) {
      const token = await store.read();
      const policy = input.body?.sessionPolicy;
      if (!['keepAll', 'signOutAll'].includes(policy)) throw new Error('请选择改密后的设备登录方式。');
      if (!token || version !== authVersion) throw new Error('账号已变化，请重新确认。');
      const result = await requestRaw(PASSWORD_DEVICES, next.method, next.body, undefined, { token });
      if (result.ok !== true || result.sessionPolicy !== policy || (result.signedOutAll === true) !== (policy === 'signOutAll')) {
        throw new Error('账号服务未能确认设备登录状态。');
      }
      const stored = await store.read();
      // A concurrent session check can already have observed the server-side logout.
      if (policy === 'signOutAll' && !stored && !authTransition) return result;
      if (version !== authVersion || stored !== token) throw new Error('账号已变化，请重新确认。');
      if (policy === 'signOutAll') { ++authVersion; await forgetLogin(); }
      return result;
    }
    if (launch && next.path === '/api/account/logout') {
      const token = await store.read();
      if (version !== authVersion) throw new Error('账号已切换。');
      await Promise.all([forgetLogin(), token && pendingLogout?.enqueue(token)]);
      if (pendingLogout) retryLogouts();
      else if (token) await revoke(token).catch(() => {});
      return { ok: true };
    }
    try {
      const value = await requestRaw(next.path, next.method, next.body);
      return await accept(value, version);
    } finally {
      if (next.path === '/api/account/logout' && version === authVersion) { await store.write(null); csrf = ''; onSessionChange(); }
    }
  }
  async function forgetLogin() {
    // Queue both removals before allowing a new account to install its files.
    const cleared = Promise.all([store.write(null), launch?.clear()]);
    csrf = ''; onSessionChange();
    await cleared;
  }
  const revoke = token => requestRaw('/api/account/logout', 'POST', '{}', undefined, { token, timeout: 5000 });
  function retryLogouts() { void pendingLogout?.flush(revoke).catch(() => {}); }

  async function forgetRejectedLogin(token) {
    while (authTransition) await authTransition.promise;
    const version = authVersion;
    if (!closed && await store.read() === token && version === authVersion) {
      ++authVersion;
      await forgetLogin();
    }
  }
  async function readSession(path, preferLocal = false) {
    // A read begun during login must see the new bearer. Clearing an obsolete
    // bearer here would otherwise invalidate the in-flight login as well.
    while (authTransition) await authTransition.promise;
    const version = authVersion;
    const token = await store.read();
    async function restoreSession() {
      if (!launch || !token) return null;
      const session = await launch.offlineSession(token);
      const stored = await store.read();
      if (stored !== token || version !== authVersion) throw new Error('账号已切换。');
      if (!session) return null;
      await launch.identify(token, session, { local: true });
      if (version !== authVersion) throw new Error('账号已切换。');
      return session;
    }
    if (preferLocal) {
      const saved = await restoreSession();
      if (saved) return saved;
    }
    let value;
    try {
      value = await requestRaw(path, 'GET', undefined, undefined, { token, timeout: launch && token ? 8000 : undefined });
    } catch (error) {
      if (!launch || !token) throw error;
      if (error.status === 401) value = { user: null };
      else {
        if (error.status === 403) throw error;
        const saved = await restoreSession();
        if (!saved) throw error;
        return saved;
      }
    }
    const stored = await store.read();
    if (version !== authVersion || (stored !== token && (!value.token || stored !== value.token))) throw new Error('账号已切换。');
    if (launch && token && value.user === null) {
      ++authVersion;
      await forgetLogin();
      return value;
    }
    return accept(value, version, true, token);
  }
  async function oauth(provider, expectedUserId, inviteCode) {
    if (provider !== 'google' && provider !== 'github') throw new Error('不支持此登录方式。');
    const linking = expectedUserId !== undefined;
    if (inviteCode !== undefined && (linking || typeof inviteCode !== 'string' || !/^[0-9a-f]{12}$/i.test(inviteCode))) throw new Error('邀请码无效。');
    if (linking && (typeof expectedUserId !== 'string' || !expectedUserId || expectedUserId.length > 128)) throw new Error('请选择要绑定的账号。');
    if (pendingLogin) throw new Error('请先完成或取消当前浏览器登录。');
    pendingLink = null;
    const controller = new AbortController();
    pendingLogin = controller;
    const change = linking ? null : beginAuthChange();
    const version = authVersion;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, browserLoginTimeout);
    try {
      const verifier = randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const started = now();
      const body = linking ? { challenge, provider, expectedUserId } : provider === 'google' ? { challenge } : { challenge, provider };
      if (inviteCode) body.inviteCode = inviteCode.toUpperCase();
      const route = linking ? '/api/account/device/link/start' : '/api/account/device/start';
      const session = await requestRaw(route, 'POST', JSON.stringify(body), controller.signal);
      if (typeof session.id !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(session.id) ||
          session.url !== `${ORIGIN}/api/account/${provider}/start?device=${session.id}`) throw new Error('浏览器登录链接无效。');
      if (controller.signal.aborted) throw abortError();
      await openExternal(session.url);
      while (now() - started < browserLoginTimeout) {
        await delay(pollInterval, controller.signal);
        const result = await requestRaw(`/api/account/device/poll?id=${encodeURIComponent(session.id)}&verifier=${encodeURIComponent(verifier)}`, 'GET', undefined, controller.signal);
        if (controller.signal.aborted) throw abortError();
        if (result.pending === true) continue;
        if (linking) {
          if (version !== authVersion || result.linkReady !== true || result.provider !== provider || typeof result.email !== 'string' || !result.email || result.token) {
            throw new Error('绑定账号验证未完成，请重新绑定。');
          }
          pendingLink = { id: session.id, verifier, expectedUserId, provider, version, expiresAt: started + browserLoginTimeout };
          return { linkReady: true, provider, email: result.email };
        }
        if (typeof result.token !== 'string' || !result.user) throw new Error('浏览器登录尚未完成，请重试。');
        return await accept(result, version);
      }
      throw new Error('浏览器登录已超时，请重新登录。');
    } catch (error) {
      if (timedOut) throw new Error('浏览器登录已超时，请重新登录。');
      throw error;
    } finally { clearTimeout(timeout); if (pendingLogin === controller) pendingLogin = null; finishAuthChange(change); }
  }
  async function confirmLinkOAuth(provider, expectedUserId) {
    const link = pendingLink;
    if (!link || link.provider !== provider || link.expectedUserId !== expectedUserId || link.version !== authVersion || now() >= link.expiresAt) {
      throw new Error('绑定请求已失效，请重新绑定。');
    }
    pendingLink = null;
    const controller = new AbortController();
    pendingLogin = controller;
    try {
      const result = await requestRaw('/api/account/device/link', 'POST', JSON.stringify({ id: link.id, verifier: link.verifier }), controller.signal);
      if (controller.signal.aborted || link.version !== authVersion || result.ok !== true || result.user?.id !== expectedUserId || result.token) {
        throw new Error('账号状态已变化，请刷新绑定状态。');
      }
      return { ok: true, user: result.user };
    } finally { if (pendingLogin === controller) pendingLogin = null; }
  }
  // This scoped entry point is only wired to the isolated terminal view.
  async function requestTerminal(input) {
    if (input.path === '/api/account/session') return request(input);
    const live = input.path === '/api/account/apps/terminal/live-view' && input.method === 'POST' && require('./terminal/live-target.cjs').liveTarget();
    const sharing = [LOG_COPIES,'/api/account/apps/terminal/shared-vaults'].includes(input.path) && input.method === 'POST';
    if (!live && !sharing && !['/api/account/apps/terminal/data','/api/account/apps/terminal/snippets'].includes(input.path)) throw new Error('终端同步路径无效。');
    const version = authVersion;
    const body = live || sharing || input.method === 'PUT' ? JSON.stringify(input.body) : undefined;
    if (body && Buffer.byteLength(body) > (input.path === LOG_COPIES ? LOG_BYTES : MAX_BYTES)) throw new Error('终端配置超过同步容量。');
    const value = await requestRaw(input.path, input.method || 'GET', body);
    if (version !== authVersion) throw new Error('账号状态已变化。');
    return value;
  }
  async function chatSession(ownerId) {
    const version = authVersion;
    const token = await store.read();
    const changed = () => new Error('聊天账号状态已变化，请重新进入聊天室。');
    async function assertCurrent() {
      if (!token || !ownerId || version !== authVersion || await store.suggestionOwner() !== ownerId ||
          await store.read() !== token || version !== authVersion) throw changed();
    }
    await assertCurrent();
    return {
      assertCurrent,
      async request(target, body, signal, headers = {}) {
        await assertCurrent();
        if (!/^\/api\/account\/chat\/(?:sync(?:\?after=\d+(?:&until=\d+)?)?|messages|uploads(?:\/(?:parts|complete))?|images\/[a-f0-9]{40}(?:\?manifest=[a-f0-9]{64})?|thumbnails\/[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}\/[0-7])$/.test(target)) throw changed();
        const binary = body instanceof Uint8Array && ['/api/account/chat/uploads', '/api/account/chat/uploads/parts'].includes(target);
        const payload = binary || body === undefined ? body : JSON.stringify(body);
        if (payload !== undefined && Buffer.byteLength(payload) > (binary ? 99999999 : MAX_BYTES)) throw new Error('聊天请求超过容量限制。');
        const safeHeaders = {};
        for (const [name, value] of Object.entries(headers)) {
          if (/^(?:content-type|x-brclio-image-(?:bytes|name|sha)|x-brclio-part-(?:index|sha))$/i.test(name)) safeHeaders[name] = value;
        }
        const result = await requestRaw(target, body === undefined ? 'GET' : 'POST', payload, signal, {
          token, headers: safeHeaders, timeout: binary ? 600000 : 90000,
        });
        await assertCurrent();
        if (result.userId && result.userId !== ownerId) throw changed();
        return result;
      },
    };
  }
  function readMembership(refresh = false, awaitStartup = false) {
    if (!refresh) return resolveMembership(false, awaitStartup);
    if (refreshingMembership?.version === authVersion) return refreshingMembership.result;
    const refreshRequest = { version: authVersion };
    refreshingMembership = refreshRequest;
    refreshRequest.result = resolveMembership(true).finally(() => {
      if (refreshingMembership === refreshRequest) refreshingMembership = null;
    });
    return refreshRequest.result;
  }
  async function resolveMembership(refresh, awaitStartup = false) {
    const version = authVersion;
    if (authTransition) return null;
    let token = await store.read();
    if (closed) throw new Error('客户端已关闭。');
    if (!token || version !== authVersion) return null;
    if (!launch) return request({ path: membership.base, method: 'GET' });
    if (!launch.has(token)) {
      initializingSession ??= readSession(SESSION, true).finally(() => { initializingSession = null; });
      await initializingSession;
      token = await store.read();
    }
    if (!token || version !== authVersion) return null;
    const member = await launch.read(token, refresh, awaitStartup);
    return version === authVersion ? member : null;
  }
  return { request, requestTerminal, chatSession, readMembership, readXhsMembership: readMembership, retryLogouts, suggestionOwner: () => store.suggestionOwner?.() ?? null, oauth: (provider, inviteCode) => oauth(provider, undefined, inviteCode), linkOAuth: (provider, expectedUserId) => oauth(provider, expectedUserId ?? ''), confirmLinkOAuth,
    cancelOAuth, google: () => oauth('google'), cancelGoogle: cancelOAuth,
    close() {
      closed = true;
      ++authVersion;
      pendingLogout?.close(); cancelOAuth();
      for (const controller of controllers) controller.abort();
      return launch?.close();
    } };
}

module.exports = { createAccountClient, createAccountStore, validateAccountRequest, ORIGIN, MAX_BYTES };
