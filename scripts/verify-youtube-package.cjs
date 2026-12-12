'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { createYoutubeProxy } = require('../desktop/youtube-proxy.cjs');

async function verify() {
  const executable = path.resolve(process.env.BRCLIO_SMOKE_EXECUTABLE);
  const windows = process.platform === 'win32';
  const tools = path.resolve(path.dirname(executable), windows ? 'resources' : '../Resources', 'youtube-tools');
  const ffmpeg = path.join(tools, windows ? 'ffmpeg.exe' : 'ffmpeg');
  const parser = path.join(tools, windows ? 'yt-dlp.exe' : 'yt-dlp');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-youtube-package-'));
  const options = { cwd: directory, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 90000, windowsHide: true };
  const run = (file, args) => promisify(execFile)(file, args, options);
  const files = new Map(), served = new Set();
  const proxy = http.createServer((req, res) => {
    const bytes = files.get(req.url);
    if (req.method !== 'GET' || !bytes) { res.writeHead(403).end(); return; }
    served.add(req.url);
    res.writeHead(200, { 'Content-Length': bytes.length, 'Content-Type': 'video/mp4' }).end(bytes);
  });
  try {
    await run(executable, ['--permission', '-e', 'process.exit(process.versions.node ? 0 : 1)']);
    await Promise.all([
      run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x48:r=10:d=1', '-c:v', 'mpeg4', 'video.mp4']),
      run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', 'audio.m4a']),
    ]);
    const base = 'http://bounded-fixture.invalid/';
    const formats = [
      { format_id: 'vid', ext: 'mp4', vcodec: 'mpeg4', acodec: 'none', width: 64, height: 48, url: base + 'video.mp4' },
      { format_id: 'aud', ext: 'm4a', vcodec: 'none', acodec: 'aac', url: base + 'audio.m4a' },
    ];
    for (const format of formats) files.set(format.url, await fs.readFile(path.join(directory, new URL(format.url).pathname.slice(1))));
    await fs.writeFile(path.join(directory, 'fixture.json'), JSON.stringify({
      id: 'local-media', title: 'Local media', extractor: 'youtube', extractor_key: 'Youtube', formats,
    }));
    await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
    const openProxy = createYoutubeProxy({
      getSession: () => ({ setProxy: async () => {}, resolveProxy: async () => 'PROXY 127.0.0.1:' + proxy.address().port }),
      getDefaultSession: () => ({}), openBuiltin: () => assert.fail('Unexpected fallback'), env: {},
    });
    const selected = await openProxy('https://www.youtube.com/watch?v=Xbs0ygWgfWQ', new AbortController().signal);
    assert.equal(selected.route, 'system');
    const job = run(parser, [
      '--ignore-config', '--config-locations', '-', '--no-plugin-dirs', '--no-update', '--ffmpeg-location', tools,
      '--downloader', 'native', '--no-simulate', '-f', 'bv*+ba/b', '--load-info-json', 'fixture.json', '-o', 'saved.%(ext)s',
    ]);
    job.child.stdin.on('error', () => {});
    job.child.stdin.end('--proxy ' + JSON.stringify(selected.proxyRules) + '\n');
    await job;
    assert.deepEqual(served, new Set(files.keys()));
    // Compare each source stream with its counterpart in the saved container,
    // independently of the output filename and container timestamps.
    async function hash(file, stream) {
      const { stdout } = await run(ffmpeg, ['-v', 'error', '-i', file, '-map', stream, '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-']);
      assert.match(stdout.trim(), /^SHA256=[a-f0-9]{64}$/);
      return stdout.trim();
    }
    const output = (await fs.readdir(directory)).filter(name => /^saved\.(?:mp4|mkv)$/.test(name));
    assert.equal(output.length, 1);
    const [video, savedVideo, audio, savedAudio] = await Promise.all([
      hash('video.mp4', '0:v:0'), hash(output[0], '0:v:0'), hash('audio.m4a', '0:a:0'), hash(output[0], '0:a:0'),
    ]);
    assert.equal(savedVideo, video);
    assert.equal(savedAudio, audio);
    console.log('PASS packaged Electron Node runtime, YouTube parser, proxy download of both tracks, and original stream hashes after FFmpeg merge.');
  } finally {
    if (proxy.listening) await new Promise(resolve => proxy.close(resolve));
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

verify().catch(error => { console.error(error.message); process.exitCode = 1; });
