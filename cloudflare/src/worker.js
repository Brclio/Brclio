import adminHTML from './admin.html';
import adminJS from './admin-client.txt';
import adminCSS from './admin-style.txt';
import homeHTML from './home.html';
import homeJS from './home-client.txt';
import downloadsJS from './downloads-client.txt';
import siteStyles from './site-theme.txt';
import siteIcon from './site-icon.txt';
import favicon from './favicon.txt';
import tabIcon from './favicon-32.txt';
import {renderSite} from './site-shell.js';
import {directory} from './site-tools.js';
import accountHTML from './account.html';
import accountJS from './account-client.txt';
import accountCSS from './account-style.txt';
import {handleAccount} from './accounts.js';
import {handlePaymentWebhook, webhookPath} from './membership.js';
import {handleAdmin} from './admin.js';
import {adminGoogleEnabled} from './auth.js';
import {finishAdminGoogle, isAdminCallback} from './admin-google.js';
import {json, rateLimit, securityHeaders} from './http.js';
import {getOfficialRelease, releaseFailureDetails} from './releases.js';
import {renderPage as renderDownloads} from './downloads-page.js';
import {modules} from './modules/index.js';
import {service} from './service.js';
import {handleClientConfiguration} from './client-config.js';
export {rateLimit};

const homepage = renderSite(homeHTML.replace('<!--site-tools-->', () => directory), 'home', siteIcon, siteStyles);
const accountPage = renderSite(accountHTML, 'account', siteIcon);
const publicScripts = homeJS + '\n' + downloadsJS;
const adminPage = renderSite(adminHTML, 'admin', siteIcon);
const googleAdminPage = adminPage.replace('id="admin-google" hidden', 'id="admin-google"');

export async function handle(request, env, dependencies = {}, ctx) {
  const url = new URL(request.url), path = url.pathname;
  if (url.hostname === 'brclio-client-services.aiyuechuang.workers.dev' &&
      !(request.method === 'GET' && ['/api/client/update-proxy', '/api/health'].includes(path))) return json({error: '未找到页面'}, 404);
  const isTabIcon = path === '/brclio-tab-32.png';
  if ((isTabIcon || path === '/favicon.ico') && (request.method === 'GET' || request.method === 'HEAD')) {
    const body = request.method === 'HEAD' ? null : Uint8Array.from(atob(isTabIcon ? tabIcon : favicon), c => c.charCodeAt(0));
    return new Response(body, {headers: {...securityHeaders, 'Content-Type': isTabIcon ? 'image/png' : 'image/x-icon', 'Cache-Control': 'public, max-age=86400'}});
  }
  if (path === '/downloader' || path === '/downloads/') {
    if (request.method === 'GET' || request.method === 'HEAD') {
      return new Response(null, {status: 302, headers: {Location: 'https://tools.brclio.com/downloads', 'Cache-Control': 'no-store'}});
    }
  }
  if (path === '/downloads' && (request.method === 'GET' || request.method === 'HEAD')) {
    const headers = {...securityHeaders, 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"};
    if (request.method === 'HEAD') return new Response(null, {headers});
    let release = null;
    if (await rateLimit(env, 'UPDATE_LIMITER', request.headers.get('CF-Connecting-IP') || 'development', 120)) {
      try {
        release = (await (dependencies.getOfficialRelease || getOfficialRelease)(env)).summary;
      } catch (error) {
        console.warn('downloads.release_unavailable', releaseFailureDetails(error));
      }
    }
    return new Response(renderSite(renderDownloads(release), 'downloads', siteIcon, siteStyles), {headers});
  }
  if (path === '/api/health' && request.method === 'GET') {
    // Retain the transport field for clients using the original health contract.
    return json({ok: true, service: service.id, proxyProtocol: 'vless-tls-websocket'});
  }
  if (request.method === 'GET' && isAdminCallback(url)) return finishAdminGoogle(request, env, dependencies);
  // A short, explicit maintenance window freezes every writer before copying
  // the repository. Reads remain available and clients keep their local data.
  if (env.DATA_MIGRATION_READ_ONLY === 'true' &&
      ((path.startsWith('/api/account/') && (request.method !== 'GET' || ['/api/account/google/callback', '/api/account/github/callback', '/api/account/device/poll'].includes(path))) ||
       (path === '/api/admin/config' && request.method === 'PUT'))) {
    return json({error: '用户数据正在迁移，请稍后重试；本地数据已保留', code: 'DATA_MIGRATION_READ_ONLY'}, 503, {'Retry-After': '120'});
  }
  if (path === webhookPath) return handlePaymentWebhook(request, env, dependencies);
  if (path === '/account' && request.method === 'GET') return new Response(accountPage, {headers: {
    ...securityHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
  }});
  if (path === '/account.js' && request.method === 'GET') return new Response(accountJS, {headers: {...securityHeaders, 'Content-Type': 'text/javascript; charset=utf-8'}});
  if (path === '/account.css' && request.method === 'GET') return new Response(accountCSS, {headers: {...securityHeaders, 'Content-Type': 'text/css; charset=utf-8'}});
  const account = await handleAccount(request, env, dependencies);
  if (account) return account;
  if ((path === '/' || path === '/admin') && request.method === 'GET') {
    const page = path === '/' ? homepage : adminGoogleEnabled(env) ? googleAdminPage : adminPage;
    return new Response(page, {headers: {
      ...securityHeaders,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src " + (path === '/' ? "'unsafe-inline'" : "'self'") + "; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
    }});
  }
  if (path === '/home.js' && request.method === 'GET') return new Response(publicScripts, {headers: {...securityHeaders, 'Content-Type': 'text/javascript; charset=utf-8'}});
  if (path === '/admin.js' && request.method === 'GET') return new Response(adminJS, {headers: {...securityHeaders, 'Content-Type': 'text/javascript; charset=utf-8'}});
  if (path === '/admin.css' && request.method === 'GET') return new Response(adminCSS, {headers: {...securityHeaders, 'Content-Type': 'text/css; charset=utf-8'}});
  const configuration = await handleClientConfiguration(request, env, dependencies);
  if (configuration) return configuration;
  for (const module of modules) {
    const response = await module.handlePublic(request, env, dependencies, ctx);
    if (response) return response;
  }
  return await handleAdmin(request, env, dependencies) || json({error: '未找到页面'}, 404);
}

export default {
  async fetch(request, env, ctx) {
    try { return await handle(request, env, {}, ctx); }
    catch { return json({error: '服务暂不可用，请稍后重试'}, 503); }
  }
};
