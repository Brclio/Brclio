'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

// Give source dimensions precedence over extractor format preferences in both
// the preview and the download. Keep yt-dlp's codec ranking for equal variants.
const qualityArgs = ['-f', 'bv*+ba/b', '--format-sort-force', '-S', 'res,fps,hdr,lang'];

const invalidLink = '请输入单个 YouTube 视频链接。';
const videoHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const embedHosts = new Set(['youtube-nocookie.com', 'www.youtube-nocookie.com']);
const videoId = /^[A-Za-z0-9_-]{11}$/;

function parseLink(value, base) {
  if (!value || /[\\\u0000-\u001f\u007f]/.test(value)) throw new Error(invalidLink);
  let url;
  try { url = new URL(value, base); }
  catch { throw new Error(invalidLink); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) throw new Error(invalidLink);
  return url;
}

function videoUrl(input) {
  if (typeof input !== 'string' || input.length > 8192) throw new Error(invalidLink);
  const value = input.trim();
  let id = value;
  if (!videoId.test(id)) {
    // Resolve known YouTube share wrappers locally. Only the canonical watch URL reaches the downloader.
    const address = /^(?:https?:)?\/\//i.test(value) ? value : 'https://' + value;
    let url = parseLink(address, 'https://www.youtube.com/');
    if (videoHosts.has(url.hostname) && ['/attribution_link', '/redirect'].includes(url.pathname)) {
      const key = url.pathname === '/attribution_link' ? 'u' : 'q';
      url = parseLink(url.searchParams.get(key), url);
    }
    if (videoHosts.has(url.hostname) && url.pathname === '/' && url.hash.startsWith('#/watch?')) {
      url = parseLink(url.hash.slice(1), url);
    }
    const route = url.pathname.replace(/\/$/, '');
    if (['youtu.be', 'www.youtu.be'].includes(url.hostname)) id = route.slice(1);
    else if (videoHosts.has(url.hostname)) {
      if (['/watch', '/watch_popup'].includes(route)) {
        const ids = new Set(url.searchParams.getAll('v'));
        if (ids.size !== 1) throw new Error(invalidLink);
        [id] = ids;
      } else id = route.match(/^\/(?:shorts|live|embed|v|e)\/([^/]+)$/)?.[1];
    } else if (embedHosts.has(url.hostname)) id = route.match(/^\/embed\/([^/]+)$/)?.[1];
    else throw new Error(invalidLink);
  }
  if (!id || !videoId.test(id) || id === 'videoseries') throw new Error(invalidLink);
  return 'https://www.youtube.com/watch?v=' + id;
}

function engineFailure(stderr) {
  if (/HTTP (?:Error )?407\b|407 proxy|proxy authentication required/i.test(stderr)) return '系统代理要求身份验证，请检查代理凭据后重试。';
  if (/proxyerror|connect to proxy|proxy connection|tunnel connection failed/i.test(stderr)) return '所选代理无法连接 YouTube，请检查代理后重试。';
  if (/sign in|log in|login required|confirm your age/i.test(stderr)) return 'YouTube 要求登录或验证，当前无法获取此视频。';
  if (/video unavailable|unavailable|private video|removed|members.only/i.test(stderr)) return '此视频已下架、受限或暂时不可用。';
  if (/timed? ?out|connection|network|resolve host|urlopen error/i.test(stderr)) return '连接 YouTube 失败，请检查网络后重试。';
  if (/no space left|not enough space|disk full/i.test(stderr)) return '目标磁盘空间不足。';
  if (/permission denied|access is denied/i.test(stderr)) return '无法写入所选目录，请检查目录权限。';
  if (/HTTP Error (403|429)/i.test(stderr)) return 'YouTube 暂时拒绝了下载请求，请稍后重试。';
  return '无法获取 YouTube 视频，请重试或检查链接是否可以公开播放。';
}

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => child.kill());
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
  }
}

async function runEngine(toolsDirectory, args, { signal, cwd, onLine, openProxy, onRoute }) {
  signal.throwIfAborted();
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const executable = path.join(toolsDirectory, 'yt-dlp' + suffix);
  try {
    await Promise.all([executable, path.join(toolsDirectory, 'ffmpeg' + suffix)].map(file => fs.access(file, fs.constants.X_OK)));
  } catch { throw new Error('缺少 YouTube 下载组件，请重新安装方寸或运行 npm run prepare:youtube。'); }
  signal.throwIfAborted();
  // The standalone executable unpacks Python at launch. Own that directory so
  // interrupting its bootloader also cleans up the extracted runtime.
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-youtube-runtime-'));
  let route;
  try {
    route = await openProxy(args.at(-1), signal);
    signal.throwIfAborted();
    if (!route?.proxyRules) throw new Error('未能连接 YouTube 代理。');
    onRoute(route.route);
    const env = { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, ELECTRON_RUN_AS_NODE: '1', PYTHONUTF8: '1' };
    for (const key of Object.keys(env)) {
      if (/^(?:https?|all|no)_proxy$/i.test(key)) delete env[key];
    }
    // An explicit config on stdin keeps any user proxy credentials out of
    // the process list. yt-dlp fetches every API response, manifest and media
    // fragment. FFmpeg only reads the completed local streams.
    const child = spawn(executable, [
      '--ignore-config', '--config-locations', '-', '--no-plugin-dirs', '--no-update', '--no-playlist', '--color', 'never',
      '--no-js-runtimes', '--js-runtimes', 'node:' + process.execPath, '--ffmpeg-location', toolsDirectory,
      '--downloader', 'native', '--downloader-args', 'ffmpeg_i:-protocol_whitelist file,pipe',
      '--socket-timeout', '20', '--encoding', 'utf-8', ...args,
    ], {
      cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.on('error', () => {}); // Spawn/early process failures are handled below.
    child.stdin.end('--proxy ' + JSON.stringify(route.proxyRules) + '\n');
    const stop = () => killTree(child);
    signal.addEventListener('abort', stop, { once: true });
    let stderr = '';
    const lines = [child.stdout, child.stderr].map(stream => createInterface({ input: stream, crlfDelay: Infinity }));
    lines[0].on('line', onLine);
    lines[1].on('line', line => {
      stderr = (stderr + '\n' + line).slice(-8192);
      onLine(line);
    });
    try {
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      signal.throwIfAborted();
      if (code !== 0) throw new Error(engineFailure(stderr));
    } finally {
      signal.removeEventListener('abort', stop);
      lines.forEach(reader => reader.close());
    }
  } finally {
    await Promise.all([route?.close(), fs.rm(scratch, { recursive: true, force: true, maxRetries: 3 })]);
  }
}

function parseJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

// Stage on the destination volume. An exclusive link also protects results saved
// by another process between choosing the directory and finishing the download.
async function publishFile(source, directory) {
  const { name, ext } = path.parse(source);
  for (let index = 0; ; index++) {
    const dest = path.join(directory, name + (index ? ' (' + index + ')' : '') + ext);
    try {
      try { await fs.link(source, dest); }
      catch (error) {
        if (!['EPERM', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'ENOTSUP'].includes(error.code)) throw error;
        await fs.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
      }
      return dest;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

async function readThumbnail(directory) {
  const files = await fs.readdir(directory, { withFileTypes: true });
  const entry = files.find(file => file.isFile() && /^preview\.(?:jpe?g|png|webp)$/i.test(file.name));
  if (!entry) return '';
  const filename = path.join(directory, entry.name);
  const { size } = await fs.stat(filename);
  if (!size || size > 2 * 1024 * 1024) return '';
  const bytes = await fs.readFile(filename);
  let type;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) type = 'jpeg';
  else if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) type = 'png';
  else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') type = 'webp';
  else return '';
  const { imageDimensionsFromHeader, validateImageDimensions } = await import('./xhs/lib/image-dimensions.js');
  const dimensions = imageDimensionsFromHeader(bytes.subarray(0, 131072));
  if (!dimensions) return '';
  validateImageDimensions(dimensions.width, dimensions.height, 8_000_000);
  return 'data:image/' + type + ';base64,' + bytes.toString('base64');
}

function createYoutubeService({ readMembership, openProxy, toolsDirectory, chooseDirectory, onProgress, run = runEngine }) {
  let active;
  const onRoute = route => onProgress?.({ phase: 'route', route });

  async function requireMember(signal) {
    signal.throwIfAborted();
    let member;
    try { member = await readMembership(); }
    catch (error) {
      if (error.status !== 401 && error.status !== 403) throw error;
    }
    signal.throwIfAborted();
    if (!member?.userId || member.active !== true || !(Date.parse(member.expiresAt) > Date.now())) {
      throw new Error('YouTube 原视频下载需要有效的 Brclio 会员，请在账号中查看会员。');
    }
    return member.userId;
  }

  function start(operation) {
    if (active) throw new Error('请等待当前 YouTube 任务完成，或先取消下载。');
    const job = { controller: new AbortController() };
    active = job;
    job.done = requireMember(job.controller.signal)
      .then(userId => {
        job.controller.signal.throwIfAborted();
        return operation(job.controller.signal, userId);
      })
      .finally(() => { active = null; });
    return job.done;
  }

  async function parse(value) {
    const url = videoUrl(value);
    return start(async signal => {
      let info, thumbnail = '', thumbnailTimer;
      const timeout = AbortSignal.timeout(90000);
      const thumbnailTimeout = new AbortController();
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-youtube-preview-'));
      try {
        await run(toolsDirectory, [
          ...qualityArgs, '--no-simulate', '--skip-download', '--write-thumbnail', '-o', 'preview.%(ext)s',
          '--print', 'META:%(.{id,title,duration,width,height,fps,dynamic_range,channel,uploader,live_status})j', '--', url,
        ], { openProxy, onRoute, cwd: directory, signal: AbortSignal.any([signal, timeout, thumbnailTimeout.signal]), onLine: line => {
          if (!line.startsWith('META:') || info) return;
          info = parseJson(line.slice(5));
          // Metadata is printed before the optional thumbnail request. Bound slow or missing thumbnails.
          if (info) thumbnailTimer = setTimeout(() => thumbnailTimeout.abort(), 6000);
        } });
        thumbnail = await readThumbnail(directory).catch(() => '');
      } catch (error) {
        signal.throwIfAborted();
        if (!info && timeout.aborted) throw new Error('解析 YouTube 视频超时，请检查网络后重试。');
        if (!info) throw error;
      } finally {
        clearTimeout(thumbnailTimer);
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
      }
      signal.throwIfAborted();
      if (!info || info.id !== new URL(url).searchParams.get('v') || !info.title) throw new Error('未能读取该视频的信息。');
      if (['is_live', 'is_upcoming', 'post_live'].includes(info.live_status)) throw new Error('请等待直播结束并生成回放后再下载。');
      return { id: info.id, url, title: info.title, duration: Number.isFinite(info.duration) ? info.duration : null,
        width: Number.isFinite(info.width) ? info.width : null, height: Number.isFinite(info.height) ? info.height : null,
        fps: Number.isFinite(info.fps) ? info.fps : null, dynamicRange: info.dynamic_range || '',
        channel: info.channel || info.uploader || '', thumbnail };
    });
  }

  async function download(value) {
    const url = videoUrl(value);
    return start(async (signal, userId) => {
      const directory = await chooseDirectory(signal);
      if (!directory || signal.aborted) return { canceled: true };
      if (await requireMember(signal) !== userId) throw new Error('账号已切换，请重新解析视频。');
      const stage = await fs.mkdtemp(path.join(await fs.realpath(directory), '.brclio-youtube-'));
      let file, tracks = [];
      try {
        onProgress({ phase: 'preparing', percent: null });
        await run(toolsDirectory, [
          '--no-simulate', '--match-filters', '!is_live & live_status!=is_upcoming & live_status!=post_live',
          ...qualityArgs, '--abort-on-unavailable-fragments', '--windows-filenames',
          '-o', '%(title).100B [%(id)s].%(ext)s', '--newline', '--progress', '--progress-delta', '0.5',
          '--print', 'before_dl:TRACKS:%(requested_formats.:.format_id)j',
          '--progress-template', 'download:PROGRESS:%(info.format_id)s %(progress._percent_str)s',
          '--progress-template', 'postprocess:MERGE:%(progress.postprocessor)s',
          '--print', 'after_move:FILE:%(filepath)j', '--', url,
        ], { openProxy, onRoute, cwd: stage, signal, onLine: line => {
          if (line.startsWith('FILE:')) file = parseJson(line.slice(5));
          else if (line.startsWith('TRACKS:')) {
            const formats = parseJson(line.slice(7));
            if (Array.isArray(formats)) tracks = formats;
          } else if (line.startsWith('MERGE:Merger')) onProgress({ phase: 'merging', percent: null });
          else if (line.startsWith('PROGRESS:')) {
            const match = line.match(/^PROGRESS:(\S+)\s+([\d.]+)%/);
            const index = match ? tracks.indexOf(match[1]) : -1;
            let percent = match ? Math.min(100, Number(match[2])) : null;
            if (index >= 0 && Number.isFinite(percent)) percent = (index * 100 + percent) / tracks.length;
            onProgress({ phase: 'downloading', percent: Number.isFinite(percent) ? percent : null });
          }
        } });
        signal.throwIfAborted();
        if (typeof file !== 'string') throw new Error('视频暂时无法保存。直播结束并生成回放后可重新解析。');
        const source = path.resolve(stage, file);
        if (path.relative(stage, path.dirname(source)) !== '') throw new Error('下载组件返回了无效的文件位置。');
        const result = await fs.lstat(source);
        if (!result.isFile() || !result.size) throw new Error('下载的视频文件不完整，请重试。');
        signal.throwIfAborted();
        return { canceled: false, path: await publishFile(source, directory) };
      } catch (error) {
        if (signal.aborted) return { canceled: true };
        throw error;
      } finally { await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 }); }
    });
  }

  async function cancel() {
    const job = active;
    job?.controller.abort();
    await job?.done.catch(() => {});
  }

  return { parse, download, cancel };
}

module.exports = { videoUrl, createYoutubeService };
