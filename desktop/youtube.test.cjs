'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { videoUrl, createYoutubeService } = require('./youtube.cjs');

const member = { active: true, userId: 'member-1', expiresAt: '2099-01-01T00:00:00Z' };
const readMembership = async () => member;
const id = 'jNQXAC9IVRw';
const url = 'https://www.youtube.com/watch?v=' + id;
test('normalizes only a single video ID from a trusted YouTube host', () => {
  for (const value of [url + '&list=x', 'youtu.be/' + id + '?si=x', 'https://m.youtube.com/shorts/' + id,
    'https://www.youtube-nocookie.com/embed/' + id, 'https://youtube.com/live/' + id]) {
    assert.equal(videoUrl(value), url);
  }
  for (const value of ['https://youtube.com.evil.test/watch?v=' + id, 'https://youtu.be@evil.test/' + id,
    'https://abc@youtu.be/' + id, 'https://youtube.com:8000/watch?v=' + id, 'https://youtu.be/a/b',
    'https://youtube.com/playlist?list=abcd', 'file:///etc/hosts', '--version', null]) {
    assert.throws(() => videoUrl(value), /单个 YouTube 视频/);
  }
});

function assertQualitySelection(args) {
  assert.equal(args[args.indexOf('-f') + 1], 'bv*+ba/b');
  assert.ok(args.includes('--format-sort-force'));
  assert.equal(args[args.indexOf('-S') + 1], 'res,fps,hdr,lang');
}

test('extracts only single-video metadata, rejects active streams and mismatched IDs', async () => {
  const info = { id, title: '短片', channel: '作者', duration: 12, width: 1280, height: 720, fps: 60 };
  const service = createYoutubeService({ readMembership, run: async (_, args, { onLine }) => {
    assert.equal(args.at(-1), url);
    assertQualitySelection(args);
    onLine('META:' + JSON.stringify({ ...info, dynamic_range: 'HDR10' }));
  } });
  assert.deepEqual(await service.parse('youtu.be/' + id), { ...info, url, thumbnail: '', dynamicRange: 'HDR10' });
  info.live_status = 'is_live';
  await assert.rejects(service.parse(url), /直播/);
  info.id = 'unexpected';
  await assert.rejects(service.parse(url), /读取/);
});

test('returns a local thumbnail through the metadata run and treats a missing or invalid image as optional', async () => {
  const image = await fs.readFile(path.join(__dirname, '..', 'web', 'assets', 'icon.png'));
  let directory, mode = 'image';
  const service = createYoutubeService({ readMembership, run: async (_, args, { cwd, onLine }) => {
    directory = cwd;
    assert.ok(args.includes('--skip-download'));
    assert.ok(args.includes('--write-thumbnail'));
    onLine('META:' + JSON.stringify({ id, title: '封面样片' }));
    if (mode === 'error') throw new Error('Thumbnail unavailable');
    await fs.writeFile(path.join(cwd, 'preview.png'), mode === 'image' ? image : Buffer.from('invalid image'));
  } });
  for (mode of ['image', 'invalid', 'error']) {
    const parsed = await service.parse(url);
    assert.equal(parsed.title, '封面样片');
    assert.equal(parsed.thumbnail, mode === 'image' ? 'data:image/png;base64,' + image.toString('base64') : '');
    await assert.rejects(fs.access(directory), { code: 'ENOENT' });
  }
});

async function fixture(t, run, choose) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-youtube-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const events = [];
  const service = createYoutubeService({ readMembership, run, chooseDirectory: choose ? () => choose(directory) : async () => directory,
    onProgress: event => events.push(event) });
  return { directory, service, events };
}

test('publishes both tracks through a directory alias, preserves existing media and removes staging', async t => {
  const { service, directory, events } = await fixture(t, async (_, args, { cwd, onLine }) => {
    assert.equal(args.at(-1), url);
    assertQualitySelection(args);
    onLine('TRACKS:["137","140"]');
    onLine('PROGRESS:137 100%');
    onLine('PROGRESS:140 50%');
    onLine('MERGE:Merger');
    const saved = path.join(await fs.realpath(cwd), '视频.mkv');
    await fs.writeFile(saved, 'completed media');
    onLine('FILE:' + JSON.stringify(saved));
  }, async directory => {
    const alias = path.join(directory, 'alias');
    await fs.symlink(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
    return alias;
  });
  await fs.writeFile(path.join(directory, '视频.mkv'), 'previous media');
  const result = await service.download(url);
  assert.equal(result.canceled, false);
  assert.equal(path.basename(result.path), '视频 (1).mkv');
  assert.equal(await fs.readFile(result.path, 'utf8'), 'completed media');
  assert.equal(await fs.readFile(path.join(directory, '视频.mkv'), 'utf8'), 'previous media');
  assert.deepEqual(await fs.readdir(directory).then(names => names.sort()), ['alias', '视频 (1).mkv', '视频.mkv']);
  assert.deepEqual(events, [
    { phase: 'preparing', percent: null },
    { phase: 'downloading', percent: 50 }, { phase: 'downloading', percent: 75 }, { phase: 'merging', percent: null },
  ]);
});

test('canceling work or dismissing the chooser leaves no partial files', async t => {
  const running = Promise.withResolvers();
  const { service, directory } = await fixture(t, async (_, args, { cwd, signal }) => {
    await fs.writeFile(path.join(cwd, 'unfinished.part'), 'bytes');
    running.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    signal.throwIfAborted();
  });
  const work = service.download(url);
  await running.promise;
  await assert.rejects(service.download(url), /当前 YouTube 任务/);
  await service.cancel();
  assert.deepEqual(await work, { canceled: true });
  assert.deepEqual(await fs.readdir(directory), []);
  const dismissed = await fixture(t, () => assert.fail('engine ran'), () => null);
  assert.deepEqual(await dismissed.service.download(url), { canceled: true });
});

test('incomplete downloads and unexpected output paths are never published', async t => {
  let outside = false;
  const { service, directory } = await fixture(t, async (_, args, { cwd, onLine }) => {
    const file = outside ? path.join(cwd, '..', 'unrelated.mp4') : path.join(cwd, 'empty.mp4');
    if (!outside) await fs.writeFile(file, '');
    onLine('FILE:' + JSON.stringify(file));
  });
  await assert.rejects(service.download(url), /不完整/);
  outside = true;
  await assert.rejects(service.download(url), /无效的文件位置/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('guests and expired members cannot parse, open the save dialog, or use a proxy', async () => {
  let membership = null;
  const unexpected = () => assert.fail('protected action started');
  const service = createYoutubeService({ readMembership: async () => membership, chooseDirectory: unexpected, openProxy: unexpected, run: unexpected });
  for (membership of [null, { ...member, active: false }, { ...member, expiresAt: new Date(0).toISOString() }]) {
    await assert.rejects(service.parse(url), /需要有效的 Brclio 会员/);
    await assert.rejects(service.download(url), /需要有效的 Brclio 会员/);
  }
});

test('changing account while choosing a directory blocks the transfer', async () => {
  let membership = member;
  const service = createYoutubeService({
    readMembership: async () => membership,
    chooseDirectory: async () => {
      membership = { ...member, userId: 'other-member' };
      return os.tmpdir();
    },
    run: () => assert.fail('engine started under another membership'),
  });
  await assert.rejects(service.download(url), /账号已切换/);
});

test('logout during entitlement lookup prevents a stale membership from starting the engine', async () => {
  const pending = Promise.withResolvers();
  const service = createYoutubeService({ readMembership: () => pending.promise, run: () => assert.fail('stale grant') });
  const started = service.parse(url);
  const canceled = service.cancel();
  pending.resolve(member);
  await assert.rejects(started, { name: 'AbortError' });
  await canceled;
});
