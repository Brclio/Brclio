'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const noteId = 'abcdef1234567890abcdef12';
const imageUrl = 'https://ci.xiaohongshu.com/fixture-image?imageView2/format/jpg';
const originalUrl = 'https://sns-video-bd.xhscdn.com/spectrum/fixture-original.mp4';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
function imageResponse() { return new Response(png, { headers: { 'content-type': 'image/png', 'content-length': String(png.length) } }); }
async function temporary(t) { const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-xhs-'))); t.after(() => fs.rm(directory, { recursive: true, force: true })); return directory; }

async function serviceFixture(t, { readMembership = require('./xhs-membership-fixture.cjs'), fetchImpl = async () => imageResponse(), saveDialog, openDialog, openExternal, onEvent, clipboardWriters } = {}) {
  const directory = await temporary(t), output = path.join(directory, 'downloads'); await fs.mkdir(output);
  const { createXhsService } = await import('../desktop/xhs/index.mjs');
  let windows = 0;
  const service = await createXhsService({
    readMembership,
    app: { getPath: name => name === 'downloads' ? output : directory, getAppPath: () => path.resolve(__dirname, '..'), isPackaged: true },
    session: { fromPartition: () => ({}) }, BrowserWindow: class { constructor() { windows++; throw new Error('Unexpected browser creation'); } },
    dialog: { showOpenDialog: openDialog || (async () => ({ canceled: false, filePaths: [output] })),
      showSaveDialog: saveDialog || (async () => ({ canceled: false, filePath: path.join(output, 'archive.zip') })) },
    clipboard: { readText: () => '' }, shell: { openPath: async () => '', openExternal }, fetchImpl, onEvent, clipboardWriters,
  });
  t.after(() => service.close());
  return { service, output, directory, windowCount: () => windows };
}

function zipEntries(bytes) {
  const entries = new Map(); let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(offset + 8), 0, 'archive uses inspectable Store entries');
    const size = bytes.readUInt32LE(offset + 18), nameSize = bytes.readUInt16LE(offset + 26), extraSize = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameSize).toString('utf8');
    const dataOffset = offset + 30 + nameSize + extraSize;
    entries.set(name, bytes.subarray(dataOffset, dataOffset + size)); offset = dataOffset + size;
  }
  assert.equal(bytes.readUInt32LE(offset), 0x02014b50, 'archive has a central directory'); return entries;
}

test('the original-image browser action opens only a validated HTTPS image source', async t => {
  const opened = [];
  const { service } = await serviceFixture(t, { openExternal: async url => opened.push(url) });
  assert.deepEqual(await service.request('openImage', { url: imageUrl }), { ok: true });
  for (const url of ['https://example.com/photo.jpg', imageUrl.replace('https:', 'http:'), 'invalid']) {
    await assert.rejects(service.request('openImage', { url }), /原图链接无效/);
  }
  assert.deepEqual(opened, [imageUrl]);
});

test('desktop single-image save proposes the detected format, writes the chosen file and consumes one response', async t => {
  let calls = 0, target, options;
  const f = await serviceFixture(t, {
    openDialog: async () => assert.fail('single file must not open a directory picker'),
    fetchImpl: async () => { calls++; return imageResponse(); },
    saveDialog: async (_win, opts) => { options = opts; return { canceled: false, filePath: target }; },
  });
  target = path.join(f.output, '用户命名.png');
  const result = await f.service.request('saveImages', { singleFile: true, images: [{ index: 7, url: imageUrl }] });
  assert.equal(options.defaultPath, '07.png'); assert.deepEqual(options.filters[0].extensions, ['png']);
  assert.equal(result.path, target); assert.equal(result.count, 1); assert.equal(result.bytes, png.length);
  assert.equal(calls, 1); assert.deepEqual(await fs.readFile(target), png);
  assert.deepEqual(await fs.readdir(f.output), ['用户命名.png']);
});

test('single-image cancellation and invalid image data create no output and preserve existing files', async t => {
  let dialogs = 0, corrupt = false, target;
  const f = await serviceFixture(t, {
    fetchImpl: async () => corrupt ? new Response('invalid image', { headers: { 'content-type': 'image/jpeg' } }) : imageResponse(),
    saveDialog: async () => { dialogs++; return { canceled: true, filePath: target }; },
  });
  target = path.join(f.output, '现有.png'); await fs.writeFile(target, '已有文件');
  const input = { singleFile: true, images: [{ index: 2, url: imageUrl }] };
  assert.equal((await f.service.request('saveImages', input)).cancelled, true);
  corrupt = true;
  await assert.rejects(f.service.request('saveImages', input), /图片格式/);
  await assert.rejects(f.service.request('saveImages', { singleFile: true, images: [...input.images, { index: 3, url: imageUrl }] }), /一张原图/);
  assert.equal(dialogs, 1); assert.deepEqual(await fs.readdir(f.output), ['现有.png']);
  assert.equal(await fs.readFile(target, 'utf8'), '已有文件'); assert.equal(f.service.isBusy(), false);
});

test('cancelling a pending single-image save dialog discards a later destination choice', async t => {
  let show, choose;
  const shown = new Promise(resolve => { show = resolve; });
  const f = await serviceFixture(t, { saveDialog: () => new Promise(resolve => { choose = resolve; show(); }) });
  const pending = f.service.request('saveImages', { singleFile: true, requestId: 'one-image', images: [{ index: 1, url: imageUrl }] });
  await shown; await f.service.request('cancelTransfer', { requestId: 'one-image' });
  assert.equal((await pending).cancelled, true);
  choose({ canceled: false, filePath: path.join(f.output, 'late.png') });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await fs.readdir(f.output), []); assert.equal(f.service.isBusy(), false);
});

test('the internal XHS parser identifies declared originals and excludes unrelated recommended media', async () => {
  const { createParseHandler } = await import('../desktop/xhs/api/parse.js');
  const { invokeHandler } = await import('../desktop/xhs/index.mjs');
  const unrelated = 'https://sns-video-bd.xhscdn.com/spectrum/unrelated.mp4';
  const value = { note: { noteDetailMap: {
    [noteId]: { note: { noteId, title: '原视频', desc: '正文', video: { consumer: { originVideoKey: originalUrl } } } },
    aaaaaaaaaaaaaaaaaaaaaaaa: { note: { noteId: 'aaaaaaaaaaaaaaaaaaaaaaaa', video: { consumer: { originVideoKey: unrelated } } } },
  } } };
  const handler = createParseHandler({ fetchPage: async () => ({ finalUrl: `https://www.xiaohongshu.com/explore/${noteId}`,
    html: `<script>window.__INITIAL_STATE__=${JSON.stringify(value)}</script>` }), onError: () => {} });
  const response = await invokeHandler(handler, { method: 'POST', body: JSON.stringify({ text: `https://www.xiaohongshu.com/explore/${noteId}` }) });
  assert.equal(response.status, 200); const result = await response.json();
  assert.equal(result.originalVideos[0].url, originalUrl);
  assert.equal(result.originalVideos[0].sourceWatermark, 'unknown');
  assert.equal(result.noteId, noteId); assert.equal(result.title, '原视频');
  assert.ok(!JSON.stringify(result).includes(unrelated));
});

test('native actions enforce active membership before disclosing original videos or starting or resuming a batch', async t => {
  const playback = 'https://sns-video-bd.xhscdn.com/stream/free.mp4';
  let member = false;
  const html = '<script>window.__INITIAL_STATE__=' + JSON.stringify({note:{noteDetailMap:{[noteId]:{note:{
    noteId, title: '会员笔记', video:{consumer:{originVideoKey:originalUrl},media:{stream:{h264:[{masterUrl:playback}]}}}
  }}}}}) + '</script>';
  const { service, output } = await serviceFixture(t, {
    fetchImpl: async () => new Response(html),
    openExternal: async () => {},
    readMembership: () => member ? require('./xhs-membership-fixture.cjs')() : null,
  });
  const parse = () => service.request('parse', {text: 'https://www.xiaohongshu.com/explore/' + noteId});
  const guest = await parse();
  assert.equal(guest.originalLocked, true);
  assert.equal(guest.videos[0].url, playback);
  assert.ok(!JSON.stringify(guest).includes(originalUrl));
  assert.equal((await service.request('openVideo', {url:playback})).ok, true);
  const directory = await service.request('chooseDirectory');
  for (const [action, input] of [
    ['openVideo', {url:originalUrl}], ['openImage', {url:originalUrl}], ['copyVideoLink', {url:originalUrl}],
    ['saveVideo', {video:{url:playback,backupUrls:[originalUrl]}}],
    ['saveNote', {note:{title:'test',videos:[{url:originalUrl}]},directory}],
    ['exportArchive', {images:[{url:imageUrl,liveVideo:{url:originalUrl}}],note:{},format:'live'}],
    ['startProfile', {directory,profileUrl:'https://www.xiaohongshu.com/user/profile/' + noteId}],
  ]) await assert.rejects(service.request(action,input), /会员/);
  for (const path of ['/api/video','/api/python_video']) {
    const response = await service.handleProtocol(new Request('brclio-xhs://local' + path + '?action=chunk&url=' + encodeURIComponent(originalUrl)));
    assert.equal(response.status, 403);
  }
  assert.deepEqual(await fs.readdir(output), []);
  member = true;
  assert.equal((await parse()).originalVideos[0].url, originalUrl);
  assert.equal((await service.request('openVideo', {url:originalUrl})).ok, true);
  member = false;
  await assert.rejects(service.request('openVideo', {url:originalUrl}), /会员/);
});

test('changing Brclio accounts preserves public video saves but cancels any original-video save from the old account', async t => {
  const { mp4Fixture } = await import('../desktop/xhs/test/fixtures/mp4.js');
  const videoBytes = mp4Fixture(), playback = 'https://sns-video-bd.xhscdn.com/stream/free.mp4';
  const note = {noteId, title: '账号切换', video: {consumer: {originVideoKey: originalUrl}, media: {stream: {h264: [{masterUrl: playback}]}}}};
  const page = '<script>window.__INITIAL_STATE__=' + JSON.stringify({note: {noteDetailMap: {[noteId]: {note}}}}) + '</script>';
  let member = true, chosenFile;
  const {service, output} = await serviceFixture(t, {
    readMembership: () => member ? require('./xhs-membership-fixture.cjs')() : null,
    openExternal: async () => {},
    fetchImpl: async url => String(url).includes('www.xiaohongshu.com') ? new Response(page)
      : new Response(videoBytes, {headers: {'content-type': 'video/mp4', 'content-length': String(videoBytes.length)}}),
    saveDialog: async () => {
      member = false;
      await service.accountChanged();
      return {canceled: false, filePath: chosenFile};
    },
  });
  const parsed = await service.request('parse', {text: 'https://www.xiaohongshu.com/explore/' + noteId});
  chosenFile = path.join(output, 'original.mp4');
  const stopped = await service.request('saveVideo', {requestId: 'old-account', video: parsed.originalVideos[0]});
  assert.equal(stopped.cancelled, true);
  await assert.rejects(fs.stat(chosenFile), {code:'ENOENT'});
  await assert.rejects(service.request('openVideo', {url:originalUrl}), /会员/);
  assert.equal((await service.request('openVideo', {url:playback})).ok, true);
  chosenFile = path.join(output, 'public.mp4');
  const saved = await service.request('saveVideo', {requestId: 'public', video: parsed.videos[0]});
  assert.equal(saved.cancelled, false);
  assert.deepEqual(await fs.readFile(chosenFile), videoBytes);
});

test('local expiry blocks new original-video actions while logout pauses the active profile job', async t => {
  const { XhsBrowser } = await import('../desktop/xhs/desktop/profile-browser.js');
  t.mock.method(XhsBrowser.prototype, 'discover', async function* (_url, {signal}) {
    await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));
  });
  const { createMembershipCache } = require('../desktop/membership-cache.cjs');
  const { createAccountClient, createAccountStore } = require('../desktop/account.cjs');
  const accountDirectory = await temporary(t);
  const membership = require('./xhs-membership-fixture.cjs')();
  const store = createAccountStore(accountDirectory);
  const cache = createMembershipCache({ directory: accountDirectory });
  const token = 'fixture-profile-session';
  await store.write(token, membership.userId);
  await cache.write(token, { session: { user: { id: membership.userId } }, membership });
  const requests = [];
  let now = Date.parse(membership.expiresAt) - 30000;
  const account = createAccountClient({ store, membershipCache: cache, now: () => now, fetch: async url => {
    requests.push(new URL(url).pathname);
    throw new Error('Offline');
  } });
  t.after(() => account.close());
  const { service } = await serviceFixture(t, {
    readMembership: account.readMembership, openExternal: async () => {},
  });
  const directory = await service.request('chooseDirectory');
  await service.request('startProfile', {directory, profileUrl: 'https://www.xiaohongshu.com/user/profile/' + noteId});
  assert.equal((await service.request('openVideo', {url: originalUrl})).ok, true);
  now = Date.parse(membership.expiresAt);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.request('profileState')).status, 'discovering');
  await assert.rejects(service.request('openVideo', {url: originalUrl}), /会员/);
  assert.deepEqual(requests, ['/api/account/membership'], 'only the cold-start sync contacts the account service');
  await account.request({ path: '/api/account/logout', method: 'POST' });
  await service.accountChanged();
  assert.equal((await service.request('profileState')).status, 'paused');
  await assert.rejects(service.request('resumeProfile'), /会员/);
});

test('original and backup URL aliases are removed from guest video and Live Photo results', async () => {
  const { createXhsAccess } = await import('../desktop/xhs/desktop/membership.js');
  const gate = createXhsAccess(() => null);
  const free = 'https://sns-video-bd.xhscdn.com/stream/free.mp4';
  const backup = originalUrl.replace('fixture-original', 'fixture-backup');
  const guest = await gate.present({
    originalVideos: [{ url: originalUrl, backupUrls: [backup] }],
    videos: [{ url: originalUrl + '?signature=two', backupUrls: [free, backup] }, {url: backup}],
    images: [{url:imageUrl, liveVideo:{url:free, backupUrls:[originalUrl]}}, {url:backup}],
  });
  assert.deepEqual(guest.videos, [{url:free, backupUrls:[]}]);
  assert.deepEqual(guest.images, [{url:imageUrl, liveVideo:{url:free, backupUrls:[]}}]);
  assert.ok(!JSON.stringify(guest).includes('fixture-backup'));
  assert.ok(!JSON.stringify(guest).includes('spectrum/fixture-original'));
  await assert.rejects(gate.checkVideos([{url: originalUrl}]), /会员/);
});

test('media proxy rejects private hosts and validates redirect targets before connecting', async () => {
  const { fetchMedia } = await import('../desktop/xhs/index.mjs');
  let calls = 0;
  await assert.rejects(fetchMedia('http://127.0.0.1/private', { kind: 'image', fetchImpl: async () => { calls++; } }), /小红书 CDN/);
  assert.equal(calls, 0);
  await assert.rejects(fetchMedia(imageUrl, { kind: 'image', fetchImpl: async () => { calls++; return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/private' } }); } }), /小红书 CDN/);
  assert.equal(calls, 1);
  const response = await fetchMedia(originalUrl, { kind: 'video', fetchImpl: async () => new Response('video', { headers: { 'content-type': 'video/mp4' } }) });
  assert.equal(await response.text(), 'video');
});

test('whole-media reads reject partial responses while explicit video ranges remain usable', async () => {
  const { fetchMedia } = await import('../desktop/xhs/index.mjs');
  for (const kind of ['image', 'video']) {
    for (const status of [200, 206]) {
      let cancelled = false;
      await assert.rejects(fetchMedia(kind === 'image' ? imageUrl : originalUrl, { kind, fetchImpl: async () => new Response(new ReadableStream({
        cancel() { cancelled = true; },
      }), { status, headers: { 'content-type': kind === 'image' ? 'image/png' : 'video/mp4', 'content-range': 'bytes 0-32/70' } }) }), /局部内容/);
      assert.equal(cancelled, true);
    }
  }
  const response = await fetchMedia(originalUrl, { kind: 'video', range: 'bytes=0-1', fetchImpl: async () => new Response('ok', { status: 206,
    headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-1/70' } }) });
  assert.equal(await response.text(), 'ok');
});

test('service isolates storage, requires an OS-approved directory, and gives custom protocol responses CORS', async t => {
  const directory = await temporary(t); const output = path.join(directory, 'downloads'); await fs.mkdir(output);
  const { createXhsService } = await import('../desktop/xhs/index.mjs');
  const accountFile = path.join(directory, 'account.json'); await fs.writeFile(accountFile, '{"existing":"account"}');
  const partitions = [];
  const service = await createXhsService({
    app: { getPath: name => name === 'downloads' ? output : directory, getAppPath: () => path.resolve(__dirname, '..'), isPackaged: true },
    session: { fromPartition: name => { partitions.push(name); return {}; } }, BrowserWindow: class {},
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [output] }) },
    clipboard: { readText: () => 'fixture clipboard' }, shell: { openPath: async () => '' }, fetchImpl: async () => imageResponse(),
  });
  t.after(() => service.close());
  await assert.rejects(service.request('saveImages', { directory: output, images: [{ index: 1, url: imageUrl }] }), /重新授权/);
  assert.equal(await service.request('chooseDirectory'), output);
  const saved = await service.request('saveImages', { directory: output, title: '图片', images: [{ index: 1, url: imageUrl }] });
  assert.equal(saved.ok, true); assert.equal(saved.count, 1);
  assert.deepEqual(await fs.readFile(path.join(saved.path, saved.files[0].name)), png);
  assert.equal(await fs.readFile(accountFile, 'utf8'), '{"existing":"account"}');
  assert.ok(partitions.every(value => value === 'persist:brclio-xhs'));
  assert.equal(await service.request('readClipboard'), 'fixture clipboard');
  const response = await service.handleProtocol(new Request(`brclio-xhs://local/api/image?url=${encodeURIComponent(imageUrl)}`));
  assert.equal(response.status, 200); assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  const denied = await service.handleProtocol(new Request('brclio-xhs://other/api/image?url=https://127.0.0.1/a'));
  assert.equal(denied.status, 403); assert.equal(denied.headers.get('access-control-allow-origin'), '*');
  await assert.rejects(service.request('accountLogin'), /不支持/);
});

test('profile queue saves media and text, restores persisted jobs without fetching, and verifies before skipping', async t => {
  const directory = await temporary(t); const output = path.join(directory, 'downloads'); await fs.mkdir(output);
  const { ProfileManager } = await import('../desktop/xhs/desktop/profile-manager.js');
  let requests = 0, resolves = 0, discoveries = 0;
  const browser = {
    async *discover() { discoveries++; yield { notes: [{ id: noteId, url: `https://www.xiaohongshu.com/explore/${noteId}`, title: '笔记' }], done: true, profileName: '测试主页' }; },
    async resolveNote() { resolves++; return { title: '笔记', content: '保留文案', strategy: 'exact-initial-state', images: [{ index: 1, url: imageUrl }], videos: [] }; },
  };
  let complete;
  const finished = new Promise(resolve => { complete = resolve; });
  const manager = new ProfileManager({ stateDirectory: path.join(directory, 'state'), browser,
    fetchImpl: async () => { requests++; return imageResponse(); }, sleep: async () => {}, onUpdate: state => { if (state.status === 'completed' || state.status === 'error') complete(state); } });
  await manager.initialize();
  await manager.start({ profileUrl: 'https://www.xiaohongshu.com/user/profile/5e413a430000000001000f4c', directory: output, intervalSeconds: 3, jitterSeconds: 0 });
  const state = await Promise.race([finished, new Promise((_, reject) => setTimeout(() => reject(new Error('profile fixture timeout')), 5000))]);
  assert.equal(state.status, 'completed', state.message); assert.equal(state.completed, 1); assert.equal(requests, 1);
  const noteDirectory = path.join(output, state.items[0].directoryName);
  assert.match(await fs.readFile(path.join(noteDirectory, '笔记.txt'), 'utf8'), /保留文案/);
  await manager.shutdown();
  let finishedAgain;
  const nextFinished = new Promise(resolve => { finishedAgain = resolve; });
  const restored = new ProfileManager({ stateDirectory: path.join(directory, 'state'), browser,
    fetchImpl: async () => { requests++; return imageResponse(); }, sleep: async () => {},
    onUpdate: current => { if (current.status === 'completed' && current.skipped === 1) finishedAgain(current); } });
  await restored.initialize(); assert.equal(discoveries, 1); assert.equal(resolves, 1); assert.equal(requests, 1);
  await restored.resume();
  const verified = await Promise.race([nextFinished, new Promise((_, reject) => setTimeout(() => reject(new Error('restore fixture timeout')), 5000))]);
  assert.equal(verified.skipped, 1); assert.equal(requests, 1); assert.equal(resolves, 1);
  await restored.shutdown();
});

test('video download cancellation returns cancelled and does not publish a file', async t => {
  const directory = await temporary(t);
  const { NativeVideoDownload } = await import('../desktop/xhs/desktop/native-video-download.js');
  let began; const started = new Promise(resolve => { began = resolve; });
  const downloader = new NativeVideoDownload({ showSaveDialog: async () => ({ canceled: false, filePath: path.join(directory, 'video.mp4') }),
    fetchImpl: async (_url, options) => { began(); return new Promise((_, reject) => { options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }); }); } });
  const saving = downloader.save({ requestId: 'fixture', video: { url: originalUrl } });
  await started; downloader.cancel('fixture');
  const result = await saving; assert.equal(result.cancelled, true);
  await assert.rejects(fs.stat(path.join(directory, 'video.mp4')), { code: 'ENOENT' });
  await downloader.shutdown();
});

test('parse preserves the source separation between declared originals and paired playback streams', async () => {
  const { createParseHandler } = await import('../desktop/xhs/api/parse.js');
  const { invokeHandler } = await import('../desktop/xhs/index.mjs');
  const value = { note: { noteDetailMap: { [noteId]: { note: { noteId, title: '实况',
    imageList: [{ urlDefault: imageUrl, livePhoto: true, stream: { h264: [{ masterUrl: originalUrl }] } }],
    video: { consumer: { originVideoKey: originalUrl } },
  } } } } };
  const handler = createParseHandler({ fetchPage: async () => ({ finalUrl: `https://www.xiaohongshu.com/explore/${noteId}`,
    html: `<script>window.__INITIAL_STATE__=${JSON.stringify(value)}</script>` }), onError: () => {} });
  const response = await invokeHandler(handler, { method: 'POST', body: JSON.stringify({ text: `https://www.xiaohongshu.com/explore/${noteId}` }) });
  const result = await response.json(); assert.equal(result.success, true);
  assert.equal(result.images[0].liveVideo, null);
  assert.equal(result.originalVideos[0].url, originalUrl);
});

test('ZIP export preserves selected originals, includes UTF-8 note text, and pairs silent live clips', async t => {
  const { mp4Fixture } = await import('../desktop/xhs/test/fixtures/mp4.js'); const clip = mp4Fixture({ audio: false });
  const f = await serviceFixture(t, { fetchImpl: async url => String(url).includes('spectrum')
    ? new Response(clip, { headers: { 'content-type': 'video/mp4', 'content-length': String(clip.length) } }) : imageResponse() });
  const image = { index: 3, url: imageUrl, livePhoto: true, liveVideo: { url: originalUrl } };
  const note = { title: '压缩包', content: '保留笔记正文', sourceUrl: `https://www.xiaohongshu.com/explore/${noteId}`, images: [image] };
  const saved = await f.service.request('exportArchive', { note, images: [image], format: 'live', requestId: 'live-zip' });
  assert.equal(saved.ok, true); assert.equal(saved.count, 2);
  let entries = zipEntries(await fs.readFile(saved.path));
  assert.match(entries.get('笔记.txt').toString('utf8'), /保留笔记正文/);
  assert.deepEqual(entries.get('003-压缩包.png'), png); assert.deepEqual(entries.get('003-压缩包.mp4'), clip);
  await f.service.request('exportArchive', { note, images: [image], format: 'images' });
  entries = zipEntries(await fs.readFile(saved.path)); assert.equal(entries.size, 2); assert.equal([...entries.keys()].some(name => name.endsWith('.mp4')), false);
  const ordinary = { index: 1, url: imageUrl };
  await f.service.request('exportArchive', { note, images: [ordinary, image], format: 'selected' });
  entries = zipEntries(await fs.readFile(saved.path));
  assert.equal(entries.size, 4, 'mixed ZIP includes both originals, the paired clip, and note text');
  assert.deepEqual(entries.get('001-压缩包.png'), png); assert.deepEqual(entries.get('003-压缩包.png'), png);
  assert.deepEqual(entries.get('003-压缩包.mp4'), clip);
  assert.deepEqual((await fs.readdir(f.output)), ['archive.zip']);
});

test('image saving reports its request ID, is cancellable, and releases the native busy guard', async t => {
  const events = []; let begin;
  const began = new Promise(resolve => { begin = resolve; });
  const f = await serviceFixture(t, { onEvent: event => events.push(event), fetchImpl: async () => { begin(); return new Promise(() => {}); } });
  const pending = f.service.request('saveImages', { requestId: 'selected-images', title: '取消原图', images: [{ index: 1, url: imageUrl }] });
  await began;
  assert.equal(f.service.isBusy(), true);
  assert.equal((await f.service.request('cancelTransfer', { requestId: 'other-operation' })).cancelled, false);
  assert.equal(f.service.isBusy(), true);
  assert.equal((await f.service.request('cancelTransfer', { requestId: 'selected-images' })).cancelled, true);
  assert.equal((await pending).cancelled, true);
  assert.equal(f.service.isBusy(), false);
  assert.ok(events.some(event => event.type === 'transfer' && event.state.requestId === 'selected-images'));
  const folders = await fs.readdir(f.output);
  for (const folder of folders) assert.deepEqual(await fs.readdir(path.join(f.output, folder)), [], 'cancelled download cannot publish partial media');
});

test('native image clipboard honours per-request cancellation before writing and reports request identity', async t => {
  const { NativeImageClipboard } = await import('../desktop/xhs/desktop/image-clipboard.js');
  const directory = await temporary(t), controller = new AbortController(), events = [];
  let begin; const began = new Promise(resolve => { begin = resolve; }); let writes = 0;
  const copier = new NativeImageClipboard({ directory, platform: 'darwin', onProgress: state => events.push(state),
    fetchImpl: async (_url, options) => { begin(); return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })); },
    writeFiles: async () => { writes++; }, writeImage: async () => { writes++; } });
  const pending = copier.copy({ requestId: 'copy-selected', images: [{ index: 1, url: imageUrl }] }, { signal: controller.signal });
  const rejection = assert.rejects(pending);
  await began; controller.abort(); await rejection;
  assert.equal(writes, 0); assert.equal(copier.busy, false);
  assert.ok(events.some(state => state.requestId === 'copy-selected'));
  assert.deepEqual(await fs.readdir(directory), []);
});

test('archive cancellation and size preflight preserve an existing file and leave no staging data', async t => {
  let began; const started = new Promise(resolve => { began = resolve; }); let requests = 0;
  const f = await serviceFixture(t, { fetchImpl: async () => { requests++; began(); return new Promise(() => {}); } });
  const target = path.join(f.output, 'archive.zip'); await fs.writeFile(target, 'prior archive');
  const image = { index: 1, url: imageUrl, liveVideo: { url: originalUrl, size: 256 * 1024 ** 2 } };
  await assert.rejects(f.service.request('exportArchive', { note: { title: '超限' }, images: [image], format: 'live' }), { name: 'ArchiveSizeLimitError', limitBytes: 256 * 1024 ** 2 });
  assert.equal(requests, 0);
  const pending = f.service.request('exportArchive', { note: { title: '取消' }, images: [image], format: 'images', requestId: 'cancel-zip' });
  await started; assert.equal((await f.service.request('cancelArchive', { requestId: 'cancel-zip' })).cancelled, true);
  assert.equal((await pending).cancelled, true); assert.equal(await fs.readFile(target, 'utf8'), 'prior archive');
  assert.deepEqual(await fs.readdir(f.output), ['archive.zip']);
});

test('archive export refuses a symlink save target before fetching any media', async t => {
  let requests = 0;
  const f = await serviceFixture(t, { fetchImpl: async () => { requests++; return imageResponse(); } });
  const outside = path.join(f.directory, 'outside.zip'); await fs.writeFile(outside, 'preserve'); await fs.symlink(outside, path.join(f.output, 'archive.zip'));
  await assert.rejects(f.service.request('exportArchive', { note: { title: '路径检查' }, images: [{ index: 1, url: imageUrl }], format: 'images' }), /符号链接|硬链接|普通文件/);
  assert.equal(requests, 0); assert.equal(await fs.readFile(outside, 'utf8'), 'preserve');
});

test('single-note export rejects silent or missing ordinary video instead of reporting a complete save', async t => {
  const { mp4Fixture } = await import('../desktop/xhs/test/fixtures/mp4.js');
  const clip = mp4Fixture({ audio: false });
  const f = await serviceFixture(t, { fetchImpl: async () => new Response(clip, { headers: { 'content-type': 'video/mp4' } }) });
  const directory = await f.service.request('chooseDirectory');
  await assert.rejects(f.service.request('saveNote', { note: { title: '静音', type: 'video', videos: [{ url: originalUrl, hasAudio: false }] }, directory, format: 'all' }),
    error => error.code === 'VIDEO_AUDIO_MISSING');
  await assert.rejects(f.service.request('saveNote', { note: { title: '缺少视频', type: 'video', videos: [] }, directory, format: 'all' }), /包含声音的完整视频/);
  for (const name of await fs.readdir(f.output)) assert.deepEqual(await fs.readdir(path.join(f.output, name)), []);
});

test('login status reads do not create a browser or start a network request', async t => {
  let requests = 0; const f = await serviceFixture(t, { fetchImpl: async () => { requests++; return imageResponse(); } });
  assert.equal((await f.service.request('loginState')).status, 'unknown');
  assert.equal((await f.service.request('profileState')).status, 'idle');
  assert.equal(f.windowCount(), 0); assert.equal(requests, 0);
});

test('close aborts a pending parser request even when the transport ignores AbortSignal', async t => {
  let began; const started = new Promise(resolve => { began = resolve; });
  const f = await serviceFixture(t, { fetchImpl: async () => { began(); return new Promise(() => {}); } });
  const pending = f.service.request('parse', { text: `https://www.xiaohongshu.com/explore/${noteId}` });
  const rejected = assert.rejects(pending); await started; await f.service.close(); await rejected;
});

test('close terminates a media response reader that already left the protocol handler', async t => {
  let cancelled = false;
  const f = await serviceFixture(t, { fetchImpl: async () => new Response(new ReadableStream({
    pull: () => new Promise(() => {}), cancel: () => { cancelled = true; },
  }), { headers: { 'content-type': 'video/mp4' } }) });
  const response = await f.service.handleProtocol(new Request(`brclio-xhs://local/api/video?url=${encodeURIComponent(originalUrl)}`));
  assert.equal(response.status, 200); const rejected = assert.rejects(response.arrayBuffer());
  await f.service.close(); await rejected; assert.equal(cancelled, true);
});

test('video cancellation does not wait for a native save dialog or start a late download', async t => {
  const directory = await temporary(t), { NativeVideoDownload } = await import('../desktop/xhs/desktop/native-video-download.js');
  let opened, answer, requests = 0; const dialogOpened = new Promise(resolve => { opened = resolve; });
  const download = new NativeVideoDownload({ showSaveDialog: () => { opened(); return new Promise(resolve => { answer = resolve; }); },
    fetchImpl: async () => { requests++; throw new Error('must not fetch'); } });
  const pending = download.save({ requestId: 'pending-dialog', video: { url: originalUrl } });
  await dialogOpened; download.cancel('pending-dialog');
  assert.equal((await pending).cancelled, true); await download.shutdown();
  answer({ canceled: false, filePath: path.join(directory, 'late.mp4') }); await Promise.resolve(); await Promise.resolve();
  assert.equal(requests, 0); assert.deepEqual(await fs.readdir(directory), []);
});

test('close releases pending archive and folder dialogs without publishing late choices', async t => {
  for (const action of ['exportArchive', 'chooseDirectory']) {
    let opened, answer; const dialogOpened = new Promise(resolve => { opened = resolve; });
    const dialog = () => { opened(); return new Promise(resolve => { answer = resolve; }); };
    const f = await serviceFixture(t, action === 'exportArchive' ? { saveDialog: dialog } : { openDialog: dialog });
    const pending = f.service.request(action, { note: { title: '退出' }, images: [{ index: 1, url: imageUrl }], format: 'images' });
    const outcome = action === 'exportArchive' ? pending : assert.rejects(pending);
    await dialogOpened; await f.service.close();
    if (action === 'exportArchive') assert.equal((await outcome).cancelled, true); else await outcome;
    answer({ canceled: false, filePath: path.join(f.output, 'late.zip'), filePaths: [f.output] }); await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(await fs.readdir(f.output), []);
  }
});

test('clipboard shutdown after downloads prevents a late clipboard write and removes staged images', async t => {
  const directory = await temporary(t), { NativeImageClipboard } = await import('../desktop/xhs/desktop/image-clipboard.js');
  const controller = new AbortController(); let writes = 0;
  const copy = new NativeImageClipboard({ directory, platform: 'darwin', signal: controller.signal, fetchImpl: async () => imageResponse(),
    writeImage: async () => { writes++; }, writeFiles: async () => { writes++; },
    onProgress: state => { if (state.phase === 'writing') controller.abort(); } });
  await assert.rejects(copy.copy({ images: [{ index: 1, url: imageUrl }] }), { name: 'AbortError' });
  assert.equal(writes, 0); assert.deepEqual(await fs.readdir(directory), []);
});

test('profile navigation cancellation rejects even when a stalled browser ignores stop', async () => {
  const { XhsBrowser } = await import('../desktop/xhs/desktop/profile-browser.js');
  const { EventEmitter } = require('node:events'); const controller = new AbortController(); let stopped = 0;
  const win = { isDestroyed: () => false, loadURL: () => new Promise(() => {}),
    webContents: Object.assign(new EventEmitter(), { stop: () => { stopped++; }, getURL: () => '' }) };
  const pending = new XhsBrowser().navigate(win, `https://www.xiaohongshu.com/explore/${noteId}`, controller.signal);
  controller.abort(); await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(stopped, 1); assert.equal(win.webContents.listenerCount('dom-ready'), 0);
});

for (const suite of ['xhs', 'media-download', 'media-tracks', 'profile-browser', 'profile-manager', 'xhs-login-reset', 'profile-source', 'login-state']) {
  test(`ported XHS ${suite} regressions`, async t => {
    const { run } = await import(`../desktop/xhs/test/${suite}.js`);
    await run(t);
  });
}
