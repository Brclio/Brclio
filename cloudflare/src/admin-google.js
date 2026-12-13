import {accountAdminEmail, adminGoogleEnabled, createSession, safeEqual} from './auth.js';
import {digest, random, seal, unseal} from './accounts-crypto.js';
import {googleIdentity} from './accounts-google.js';
import {json, securityHeaders} from './http.js';

// Share the registered Google redirect URI, but never consume an account login,
// device approval or provider-link cookie as proof of an administrator login.
const callback = '/api/account/google/callback';
const cookieName = '__Host-brclio_admin_oauth';
const oauthCookie = value => `${cookieName}=${value}; Path=/; Max-Age=${value ? 600 : 0}; HttpOnly; Secure; SameSite=Lax`;
const destination = '/admin?module=accounts';
export const isAdminCallback = url => url.pathname === callback && url.searchParams.get('state')?.startsWith('admin.');

export async function startAdminGoogle(request, env) {
  if (!adminGoogleEnabled(env)) return json({error: '管理员 Google 登录尚未配置'}, 503);
  const state = 'admin.' + random(), nonce = random(), verifier = random();
  const token = await seal({typ: 'admin-google', state, nonce, verifier, exp: Math.floor(Date.now() / 1000) + 600}, env.SESSION_SECRET);
  const target = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  target.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: new URL(request.url).origin + callback,
    response_type: 'code', scope: 'openid email', prompt: 'select_account',
    state, nonce, code_challenge: await digest(verifier), code_challenge_method: 'S256'
  }).toString();
  return new Response(null, {status: 302, headers: {...securityHeaders, Location: target.href, 'Set-Cookie': oauthCookie(token)}});
}

export async function finishAdminGoogle(request, env, dependencies) {
  const headers = new Headers({...securityHeaders, 'Set-Cookie': oauthCookie('')});
  const failed = () => {
    headers.set('Location', destination + '&login=failed');
    return new Response(null, {status: 302, headers});
  };
  const url = new URL(request.url);
  const token = (request.headers.get('cookie') || '').split(';').map(s => s.trim())
    .find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const challenge = await unseal(token, env.SESSION_SECRET);
  const code = url.searchParams.get('code');
  if (!adminGoogleEnabled(env) || !code || url.searchParams.has('error') || challenge?.typ !== 'admin-google' ||
      !await safeEqual(challenge.state, url.searchParams.get('state'))) return failed();
  try {
    const identify = dependencies.googleIdentity || googleIdentity;
    const identity = await identify(code, challenge.verifier, challenge.nonce, url.origin + callback, env,
      dependencies.accountFetchImpl || dependencies.fetchImpl || fetch);
    if (identity.emailAuthority !== true || identity.email.trim().toLowerCase() !== accountAdminEmail(env)) return failed();
    const session = await createSession(env, 'accounts');
    headers.set('Location', destination);
    headers.append('Set-Cookie', session.cookie);
    return new Response(null, {status: 302, headers});
  } catch { return failed(); }
}
