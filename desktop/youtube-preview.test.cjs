'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createYoutubeService } = require('./youtube.cjs');
const { engineFailure } = require('./youtube-error.cjs');

const id = '-aB_cD12efG';
const url = 'https://www.youtube.com/watch?v=' + id;
const video = { format_id: '401', protocol: 'https', url: 'https://rr1.googlevideo.com/videoplayback?sig=private-video', ext: 'mp4', acodec: 'none', vcodec: 'av01' };
const audio = { format_id: '251', protocol: 'https', url: 'https://rr2.googlevideo.com/videoplayback?sig=private-audio', ext: 'webm', acodec: 'opus', vcodec: 'none' };

async function setup(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-youtube-preview-test-'));
  const state = {
    directory, calls: [], routes: [], events: [], closed: [], routeId: 'builtin:A',
    member: { userId: 'member', active: true, expiresAt: '2099-01-01T00:00:00Z' },
    info: { id, title: '测试', width: 3840, height: 2160, live_status: 'not_live', requested_formats: [video, audio] },
  };
  const service = createYoutubeService({
    chooseDirectory: async () => directory, readMembership: async () => state.member,
    onProgress: event => state.events.push(event),
    openProxy: async (target, signal, hints) => {
      assert.equal(signal.aborted, false);
      assert.equal(state.routes.length, state.closed.length);
      state.routes.push({ target, ...hints });
      const { routeId } = state;
      return { routeId, route: routeId.split(':')[0], proxyRules: 'http://127.0.0.1:' + (8800 + state.routes.length),
        close: () => state.closed.push(routeId) };
    },
    run: async (_, args, { onLine, media, cwd, proxyRules }) => {
      const parse = args.includes('--skip-download');
      state.calls.push({ args, media, cwd, proxyRules });
      await state.beforeRun?.({ parse, cwd, onLine });
      if (parse) return onLine('META:' + JSON.stringify(state.info));
      await fs.writeFile(path.join(cwd, 'result.webm'), 'completed');
      onLine('FILE:"result.webm"');
    },
  });
  t.after(async () => {
    await service.cancel();
    await fs.rm(directory, { recursive: true, force: true });
    assert.equal(state.routes.length, state.closed.length);
  });
  return Object.assign(state, { service });
}

test('preview hands selected streams to the same route without a second watch request or IPC exposure', async t => {
  const { service, routes, calls, events } = await setup(t);
  const preview = await service.parse('https://youtu.be/' + id);
  assert.equal(preview.width, 3840);
  await service.download(preview.url);
  assert.equal(calls.length, 2);
  assert.equal(routes[1].target, url);
  assert.equal(routes[1].preferredRouteId, 'builtin:A');
  assert.equal(routes[1].avoidRouteId, undefined);
  assert.notEqual(calls[0].proxyRules, calls[1].proxyRules);
  assert.equal(calls[0].args.at(-1), url);
  assert.equal(calls[1].args.includes(url), false);
  assert.deepEqual(JSON.parse(calls[1].media).formats, [video, audio]);
  assert.equal(JSON.parse(calls[1].media).webpage_url, undefined);
  assert.doesNotMatch(JSON.stringify([preview, events, calls.map(c => c.args)]), /sig=|googlevideo|builtin:A|127\.0\.0\.1/);
  await service.download(url);
  assert.equal(calls[2].media, undefined);
  assert.equal(calls[2].args.at(-1), url);
});

test('single-file sources work and mismatched, expired, cleared or unsafe previews use fresh extraction', async t => {
  const state = await setup(t);
  const { service, calls } = state;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const scenario of ['single', 'account', 'url', 'route', 'expired', 'cancel', 'host', 'manifest', 'drm']) {
    state.info = { id, title: '视频', ...video, acodec: 'aac' };
    if (scenario === 'host') state.info.url = 'https://r.googlevideo.com.example.net/untrusted';
    if (scenario === 'manifest') state.info.protocol = 'm3u8_native';
    if (scenario === 'drm') state.info.has_drm = true;
    await service.parse(url);
    if (scenario === 'account') state.member.userId = 'different-account';
    if (scenario === 'route') state.routeId = 'system:B';
    if (scenario === 'expired') Date.now.mock.mockImplementation(() => now + 601000);
    if (scenario === 'cancel') await service.cancel();
    const target = scenario === 'url' ? 'https://www.youtube.com/watch?v=jNQXAC9IVRw' : url;
    await service.download(target);
    const last = calls.at(-1);
    if (scenario === 'single') assert.equal(JSON.parse(last.media).formats[0].url, video.url);
    else {
      assert.equal(last.media, undefined, scenario);
      assert.equal(last.args.at(-1), target);
    }
  }
});

test('an expired media response starts one clean attempt and discards partial files', async t => {
  const state = await setup(t);
  const { service, calls, routes, events, directory } = state;
  await service.parse(url);
  state.beforeRun = async ({ cwd }) => {
    if (calls.length === 2) {
      await fs.writeFile(path.join(cwd, 'old.part'), 'partial');
      state.routeId = 'builtin:B';
      throw engineFailure('ERROR: unable to download video data: HTTP Error 403');
    }
    await assert.rejects(fs.access(calls[1].cwd), { code: 'ENOENT' });
  };
  await service.download(url);
  assert.ok(calls[1].media);
  assert.equal(calls[2].media, undefined);
  assert.notEqual(calls[1].cwd, calls[2].cwd);
  assert.equal(calls[2].args.at(-1), url);
  assert.equal(routes[2].avoidRouteId, 'builtin:A');
  assert.equal(events.filter(e => e.phase === 'retrying').length, 1);
  assert.deepEqual(await fs.readdir(directory), ['result.webm']);
});

test('a broken connection can resume only the same media once, within the original task', async t => {
  const state = await setup(t);
  const { service, calls, routes, events, directory } = state;
  await service.parse(url);
  state.beforeRun = async ({ cwd }) => {
    const part = path.join(cwd, 'sample.f401.mp4.part');
    if (calls.length === 2) {
      await fs.writeFile(part, 'existing bytes');
      throw engineFailure('ERROR: \r[download] Got error: 123 bytes read. Giving up after 10 retries');
    }
    assert.equal(await fs.readFile(part, 'utf8'), 'existing bytes');
  };
  await service.download(url);
  assert.equal(routes.length, 2);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].args.includes('--continue'));
  assert.ok(calls[1].media);
  assert.deepEqual(calls[1], calls[2]);
  assert.equal(events.filter(e => e.phase === 'resuming').length, 1);
  assert.deepEqual(await fs.readdir(directory), ['result.webm']);
  state.beforeRun = async ({ parse, cwd }) => {
    if (!parse) {
      await fs.writeFile(path.join(cwd, 'video.part'), 'bytes');
      throw engineFailure('Connection reset');
    }
  };
  await service.parse(url);
  await assert.rejects(service.download(url), /连接 YouTube/);
  assert.equal(calls.length, 6);
  assert.deepEqual(await fs.readdir(directory), ['result.webm']);
});

test('a media URL rejected during resume gets one fresh extraction, with no reused partial files', async t => {
  const state = await setup(t);
  const { service, calls, routes, events } = state;
  await service.parse(url);
  state.beforeRun = async ({ cwd }) => {
    if (calls.length === 2) {
      await fs.writeFile(path.join(cwd, 'video.part'), 'old media');
      throw engineFailure('Connection reset');
    }
    if (calls.length === 3) {
      assert.equal(cwd, calls[1].cwd);
      state.routeId = 'builtin:B';
      throw engineFailure('ERROR: unable to download video data: HTTP Error 403: Forbidden');
    }
    await assert.rejects(fs.access(calls[1].cwd), { code: 'ENOENT' });
    assert.equal(calls.at(-1).media, undefined);
    assert.equal(calls.at(-1).args.at(-1), url);
  };
  await service.download(url);
  assert.equal(calls.length, 4);
  assert.equal(routes[2].avoidRouteId, 'builtin:A');
  assert.deepEqual(events.filter(e => ['resuming', 'retrying'].includes(e.phase)).map(e => e.phase), ['resuming', 'retrying']);
});

test('retries are bounded, respect system proxies and never retry account restrictions', async t => {
  const state = await setup(t);
  for (const [routeId, detail, attempts] of [
    ['builtin:A', 'Sign in to confirm you’re not a bot', 2],
    ['system:B', 'Sign in to confirm you’re not a bot', 1],
    ['builtin:A', 'Private video. Sign in', 1],
    ['builtin:A', 'Sign in to confirm your age', 1],
    ['builtin:A', 'HTTP Error 429', 1],
    ['system:B', 'Connection reset', 2],
    ['system:B', 'No space left on device', 1],
  ]) {
    state.routeId = routeId;
    const initial = state.calls.length;
    const error = engineFailure(detail);
    state.beforeRun = () => { throw error; };
    await assert.rejects(state.service.parse(url), error);
    assert.equal(state.calls.length - initial, attempts, detail);
  }
});

test('membership is rechecked before retry and cancellation never restarts a transfer', async t => {
  const state = await setup(t);
  state.beforeRun = () => {
    state.member.active = false;
    throw engineFailure('Connection reset');
  };
  await assert.rejects(state.service.download(url), /Brclio 会员/);
  state.member.active = true;
  state.beforeRun = () => {
    void state.service.cancel();
    throw engineFailure('Connection reset');
  };
  assert.deepEqual(await state.service.download(url), { canceled: true });
  assert.equal(state.calls.length, 2);
  assert.deepEqual(await fs.readdir(state.directory), []);
});
