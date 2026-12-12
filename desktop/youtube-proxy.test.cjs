'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createYoutubeProxy } = require('./youtube-proxy.cjs');
const { createUpdateProxy, CONFIG_URL, DIRECT_PARTITION } = require('./update-proxy.cjs');
const { targetHost } = require('./update-connect-bridge.cjs');

const url = 'https://www.youtube.com/watch?v=Xbs0ygWgfWQ';
const signal = new AbortController().signal;
const direct = async () => 'DIRECT';
function routing({ system = direct, native = direct, env = {}, openBuiltin = async () => ({ route: 'builtin' }) }) {
  return createYoutubeProxy({ getSession: () => ({ setProxy: async mode => assert.deepEqual(mode, { mode: 'system' }), resolveProxy: system }),
    getDefaultSession: () => ({ resolveProxy: native }), openBuiltin, env });
}

test('YouTube honors OS proxies, media PAC, Chromium overrides and user environment in order', async () => {
  const env = { https_proxy: 'http://member:private@127.0.0.1:10003' };
  const system = async target => target.includes('googlevideo.com') ? 'SOCKS5 127.0.0.1:10001; DIRECT' : 'DIRECT';
  const native = async () => 'PROXY [::1]:10002; DIRECT';
  assert.equal((await routing({ system, native, env })(url, signal)).proxyRules, 'socks5h://127.0.0.1:10001');
  assert.equal((await routing({ native, env })(url, signal)).proxyRules, 'http://[::1]:10002/');
  assert.equal((await routing({ env })(url, signal)).proxyRules, 'http://member:private@127.0.0.1:10003/');
  assert.equal((await routing({ env: { HTTPS_PROXY: '127.0.0.1:10004' } })(url, signal)).proxyRules, 'http://127.0.0.1:10004/');
});

test('a direct resolution and environmental bypass use the built-in YouTube route', async () => {
  for (const exclusions of ['*', 'localhost,.youtube.com:443', '*.googlevideo.com']) {
    const open = routing({ env: { ALL_PROXY: 'http://127.0.0.1:9000', NO_PROXY: exclusions } });
    assert.equal((await open(url, signal)).route, 'builtin');
  }
  const open = routing({ env: { ALL_PROXY: 'http://127.0.0.1:9000', NO_PROXY: 'localhost,youtube.com:80' } });
  assert.equal((await open(url, signal)).route, 'system');
  assert.equal((await routing({})(url, signal)).route, 'builtin');
});

test('proxy errors and cancellation cannot start a direct transfer', async () => {
  for (const system of [async () => 'QUIC 127.0.0.1:443', async () => 'broken', async () => { throw Error('private details'); }]) {
    await assert.rejects(routing({ system, openBuiltin: () => assert.fail() })(url, signal), /系统代理/);
  }
  await assert.rejects(routing({ openBuiltin: async () => { throw Error('内置代理失败'); } })(url, signal), /内置代理失败/);
  const controller = new AbortController();
  const pending = routing({ system: () => new Promise(() => {}) })(url, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('YouTube and updater bridges allow separate, bounded sets of HTTPS destinations', () => {
  for (const host of ['www.youtube.com', 'youtubei.googleapis.com', 'i.ytimg.com', 'rr2---sn-b.googlevideo.com']) {
    assert.equal(targetHost(host + ':443', 'youtube'), host);
    assert.equal(targetHost(host + ':443'), null);
  }
  assert.equal(targetHost('api.github.com:443'), 'api.github.com');
  for (const authority of ['github.com:443', 'googlevideo.com.evil.org:443', 'nonyoutube.com:443', '127.0.0.1:443',
    'evil.googlevideo.com..com:443', 'www.youtube.com:80', 'youtube.com:443/foo', 'www.googleapis.com:443']) {
    assert.equal(targetHost(authority, 'youtube'), null);
  }
});

test('YouTube built-in bootstrap probes YouTube independently of updater switch and cleans up', async () => {
  const endpoints = [], bridgeScopes = [], closed = [];
  const config = { version: 1, ttlSeconds: 60, nodes: [{ uuid: '00000000-0000-0000-0000-000000000001', host: 'node.example.org',
    servername: 'node.example.org', wsHost: 'node.example.org', dialAddress: '1.1.1.1', port: 443, path: '/websocket' }] };
  const router = createUpdateProxy({
    whenReady: async () => {}, defaultSession: () => ({ resolveProxy: direct }),
    fromPartition: name => ({ name, setProxy: async () => {}, resolveProxy: direct, closeAllConnections: async () => {} }),
    createBridge: async ({ purpose }) => { bridgeScopes.push(purpose); return { proxyRules: 'http://127.0.0.1:12345', close: async () => closed.push(purpose) }; },
    fetchSession: async (session, target) => {
      endpoints.push([session.name, target]);
      return target === CONFIG_URL ? Response.json(config) : new Response(null, { status: 200 });
    },
  });
  await router.setEnabled(false);
  const selected = await router.openYoutubeBuiltin(signal);
  assert.equal(selected.route, 'builtin');
  assert.equal(selected.proxyRules, 'http://127.0.0.1:12345');
  assert.deepEqual(bridgeScopes, ['youtube']);
  assert.deepEqual(endpoints, [[DIRECT_PARTITION, CONFIG_URL], ['brclio-youtube-builtin-1', 'https://www.youtube.com/robots.txt']]);
  await selected.close();
  assert.deepEqual(closed, ['youtube']);
  assert.equal((await router.state()).route, 'direct');
  await router.close();
});
