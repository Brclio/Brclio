'use strict';

const { createHash } = require('node:crypto');

const proxyError = '无法读取 YouTube 系统代理，请检查系统网络设置。';
const unsupported = '当前系统代理协议不受 YouTube 下载组件支持，请配置 HTTP、HTTPS 或 SOCKS 代理。';
const mediaTarget = 'https://redirector.googlevideo.com/';

function proxyUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error(proxyError); }
  if (!['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(url.protocol)) throw new Error(unsupported);
  if (!url.hostname || url.pathname && url.pathname !== '/' || url.search || url.hash || /[\r\n]/.test(value)) throw new Error(proxyError);
  return url.href;
}

function chromiumProxy(rules) {
  if (typeof rules !== 'string') throw new Error(proxyError);
  const first = rules.split(';')[0].trim();
  if (first.toUpperCase() === 'DIRECT') return null;
  const match = /^(\S+)\s+([^\s/@]+:\d+)$/i.exec(first);
  if (!match) throw new Error(proxyError);
  const protocol = { PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS: 'socks4a', SOCKS4: 'socks4a', SOCKS5: 'socks5h' }[match[1].toUpperCase()];
  if (!protocol) throw new Error(unsupported);
  return proxyUrl(protocol + '://' + match[2]);
}

function excludedByEnv(target, exclusions) {
  const { hostname, port } = new URL(target);
  return exclusions.toLowerCase().split(/[\s,]+/).some(entry => {
    if (entry === '*') return true;
    const [name, restrictPort] = entry.replace(/^\*?\./, '').split(':');
    return name && (!restrictPort || restrictPort === (port || '443')) &&
      (hostname === name || hostname.endsWith('.' + name));
  });
}

// Chromium can outlive a pending PAC lookup. Stop waiting immediately when the
// initiating operation closes; the shared system session remains reusable.
async function untilAbort(promise, signal) {
  let stop;
  const aborted = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener('abort', stop); }
}

function createYoutubeProxy({ getSession, getDefaultSession, openBuiltin, env = process.env }) {
  let systemPromise;
  return async function openProxy(url, signal, { preferredRouteId, avoidRouteId, resumeBuiltin } = {}) {
    signal.throwIfAborted();
    if (!systemPromise) {
      const system = getSession('brclio-youtube-system');
      systemPromise = system.setProxy({ mode: 'system' }).then(() => system).catch(error => { systemPromise = null; throw error; });
    }
    let selected;
    const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    try {
      const system = await untilAbort(systemPromise, lookupSignal);
      const targets = [url, mediaTarget];
      for (const session of [system, getDefaultSession()]) {
        for (const target of targets) {
          signal.throwIfAborted();
          selected = chromiumProxy(await untilAbort(session.resolveProxy(target), lookupSignal));
          if (selected) break;
        }
        if (selected) break;
      }
      if (!selected) {
        const configured = env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY || env.http_proxy || env.HTTP_PROXY;
        const exclusions = env.no_proxy ?? env.NO_PROXY ?? '';
        if (configured && !targets.some(target => excludedByEnv(target, exclusions))) {
          selected = proxyUrl(configured.includes('://') ? configured : 'http://' + configured);
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(error.message === unsupported ? unsupported : proxyError);
    }
    signal.throwIfAborted();
    if (selected) {
      const routeId = 'system:' + createHash('sha256').update(selected).digest('hex');
      return { route: 'system', routeId, proxyRules: selected, close() {} };
    }
    if (resumeBuiltin && !avoidRouteId) return resumeBuiltin(signal);
    return openBuiltin(signal, { preferredRouteId, avoidRouteId });
  };
}

module.exports = { createYoutubeProxy };
