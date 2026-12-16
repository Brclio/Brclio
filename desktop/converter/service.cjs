'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { videoFormats, audioFormats } = require('../../web/converter-options.js');
const { createLocations } = require('./locations.cjs');
const { scoreType, processScore } = require('./scores.cjs');

const modes = ['video', 'audio', 'compress', 'merge'];
const maxImport = 1000;
const maxPreviewSize = 64 * 1024 * 1024;
const nameOrder = new Intl.Collator('zh-CN', { numeric: true });
const VIDEO = ('mp4 m4v mkv mov avi webm wmv ts mts m2ts mt2s flv mpeg mpg mxf 3gp 3gpp 3g2 3gp2 qt rm rmvb asf ' +
  'f4v f4p swf ogm ogv m2p ps wtv mpeg1 mpeg2 m1v m2v mpv mpeg4 vob dat divx amv mcf xvid yuv dv iso hevc h264 h265 gif').split(' ');
// A filename is not evidence of a codec or permission to decrypt it. These
// aliases are eligible for the same local media probe as ordinary audio files.
const ALIASES = ('666c6163 6d3461 6d7033 6f6767 776176 bkcape bkcflac bkcm4a bkcmp3 bkcogg bkcwav bkcwma ' +
  'kgm kgma kwm mflac mflac0 mgg mgg1 mggh mggl ncm qmc0 qmc2 qmc3 qmc4 qmc6 qmc8 qmcflac qmcogg tkm tm0 tm2 tm3 tm6 vpr').split(' ');
const AUDIO = Object.freeze(('mp3 m4a aac wav flac aiff aif ac3 opus ogg oga mka f4a f4b mpg3 m2a mp1 mp2 mpa m4b oggl oggh ' +
  'wma ape aa3 a52 acm caf pcm vox tta tak xm wv dts eac3 alac amr aifc au mid midi').split(' ').concat(ALIASES));
Object.freeze(VIDEO);
const MEDIA = Object.freeze([...VIDEO, ...AUDIO]);
const SUBTITLES = ['srt', 'ass', 'ssa', 'vtt'];
const extension = name => path.extname(name).slice(1).toLowerCase();
const validPath = name => typeof name === 'string' && path.isAbsolute(name) && !name.includes('\0');
const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino;

// Use Foundation directly via a fixed system script. File names are arguments,
// never interpolated into the script, and only the new staging file is changed.
const setBirthtime = `ObjC.import('Foundation');
function run(args) {
  const attributes = $.NSMutableDictionary.alloc.init;
  attributes.setObjectForKey($.NSDate.dateWithTimeIntervalSince1970(Number(args[1]) / 1000), $.NSFileCreationDate);
  if (!$.NSFileManager.defaultManager.setAttributesOfItemAtPathError(attributes, args[0], null)) throw Error("Cannot set creation date");
}`;

async function preserveTimes(output, source, signal) {
  let warning = '';
  try { await fs.utimes(output, source.atime, source.mtime); }
  catch { warning = '导出成功，未能保留原文件的修改时间。'; }
  if (process.platform === 'darwin' && source.birthtimeMs > 0) {
    try {
      await promisify(execFile)('/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', setBirthtime, '--', output, String(source.birthtimeMs)], { signal, timeout: 5000 });
      if (Math.abs((await fs.lstat(output)).birthtimeMs - source.birthtimeMs) > 10) throw new Error();
    } catch { warning += '未能保留原文件的创建时间。'; }
  }
  return warning;
}

function safeStem(value) {
  let stem = value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().replace(/^\.+|[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(stem)) stem = '_' + stem;
  // Leave room for the extension, conflict suffix and filesystem normalization.
  let result = '';
  for (const char of stem) {
    if (Buffer.byteLength(result + char) > 220) break;
    result += char;
  }
  return result || 'Brclio';
}

// Atomically reserve the final name even when multiple conversions finish at once.
// Removable volumes without hard links also need exclusive creation.
async function publish(source, directory, stem, format, signal) {
  for (let n = 0; ; n++) {
    signal.throwIfAborted();
    const dest = path.join(directory, stem + (n ? ' (' + n + ')' : '') + '.' + format);
    try {
      try { await fs.link(source, dest); }
      catch (error) {
        if (!['EPERM', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'ENOTSUP'].includes(error.code)) throw error;
        signal.throwIfAborted();
        await fs.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
        return { path: dest, linked: false };
      }
      return { path: dest, linked: true };
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

function message(error) {
  switch (error.code) {
    case 'ENOENT': case 'ENOTDIR': return '找不到文件或文件夹，请重新选择。';
    case 'ENAMETOOLONG': return '文件名或路径过长，请缩短名称或更换目录。';
    case 'ELOOP': return '文件链接无效，请直接选择原文件。';
    case 'ENOSPC': return '可用磁盘空间不足，请更换保存目录。';
    case 'EROFS': case 'EACCES': case 'EPERM': return '没有访问权限，请重新选择文件或保存目录。';
    default: return error.message || '音视频处理失败。';
  }
}

async function directoryPath(value) {
  if (!validPath(value)) throw new Error('请选择本地保存目录。');
  const dir = await fs.realpath(value);
  if (!(await fs.stat(dir)).isDirectory()) throw new Error('保存目录不可用，请重新选择。');
  await fs.access(dir, fs.constants.W_OK);
  return dir;
}

async function unchanged(file, beforeTrash = false) {
  const stat = await fs.lstat(file.path);
  const original = file.stat;
  if (!stat.isFile() || !sameFile(stat, original) || stat.size !== original.size || stat.mtimeMs !== original.mtimeMs ||
      (beforeTrash && stat.ctimeMs !== original.ctimeMs) || await fs.realpath(file.path) !== file.path) {
    throw new Error('文件已经更改，请重新添加。');
  }
  return stat;
}

async function collect(paths, signal, errors, filesOnly = false) {
  if (!Array.isArray(paths) || paths.length > maxImport || !paths.every(validPath)) {
    throw new Error('每次最多添加 1000 个本地文件或文件夹。');
  }
  const files = new Map(), visited = new Set();
  let limited = false;
  async function walk(file, nested = false) {
    if (files.size >= maxImport) { limited = true; return; }
    signal.throwIfAborted();
    try {
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink()) {
        if (!nested) errors.push(path.basename(file) + ' 是链接，请直接选择原文件。');
        return;
      }
      const canonical = await fs.realpath(file);
      if (visited.has(canonical)) return;
      visited.add(canonical);
      if (stat.isDirectory()) {
        if (filesOnly) {
          errors.push(path.basename(file) + ' 是文件夹，请通过添加文件夹导入。');
          return;
        }
        const entries = await fs.readdir(canonical, { withFileTypes: true });
        entries.sort((a, b) => nameOrder.compare(a.name, b.name));
        for (const entry of entries) {
          if (limited) break;
          if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
          if (entry.isDirectory() || MEDIA.includes(extension(entry.name))) await walk(path.join(canonical, entry.name), true);
        }
      } else if (stat.isFile() && MEDIA.includes(extension(file))) {
        files.set(canonical, { path: canonical, name: path.basename(canonical), stat });
      } else if (!nested) errors.push(path.basename(file) + ' 不是支持的音视频文件。');
    } catch (error) {
      signal.throwIfAborted();
      errors.push(path.basename(file) + ' · ' + message(error));
    }
  }
  for (const file of paths) await walk(file);
  if (limited) errors.push('本次仅添加前 1000 个文件，其余请分批添加。');
  if (paths.length && !files.size && !errors.length) errors.push('所选文件夹中没有可添加的音视频文件。');
  return Array.from(files.values());
}

function createConverterService({ ffmpeg, dialog, shell, getWindow, userData, emit, engine = require('./engine.cjs') }) {
  const lifetime = new AbortController();
  const sources = new Map(), subtitles = new Map(), grants = new Map();
  const rawSources = new Map(), offers = new Map(), previews = new Map(), external = new Set();
  const pending = [], running = new Set(), results = new Map(), imports = new Set();
  const limits = { audio: 2, video: 1 };
  const locations = createLocations({ userData, pick, directoryPath, signal: lifetime.signal });

  function notify(state) {
    try { emit(state); } catch { /* The window may have closed during conversion. */ }
  }

  async function pick(options) {
    const selected = await dialog.showOpenDialog(getWindow(), options);
    lifetime.signal.throwIfAborted();
    return selected.canceled ? [] : selected.filePaths;
  }

  // Only the main process can mint an offer from a native open-file event.
  // An IPC caller cannot supply paths to openFiles or replay an old offer.
  function offerOpenFiles(paths) {
    lifetime.signal.throwIfAborted();
    if (!Array.isArray(paths) || !paths.length || paths.length > maxImport || !paths.every(validPath)) {
      throw new Error('请从本机选择 1–1000 个音视频文件。');
    }
    const token = randomUUID();
    const timer = setTimeout(() => offers.delete(token), 120000);
    timer.unref();
    offers.set(token, { paths: [...paths], timer });
    return token;
  }

  async function openFiles(token) {
    const offer = offers.get(token);
    if (!offer) throw new Error('打开请求已失效，请重新选择文件。');
    offers.delete(token);
    clearTimeout(offer.timer);
    const { files, ...rest } = await inspect(offer.paths, null);
    return { video: files.filter(f => !f.audioOnly), audio: files.filter(f => f.audioOnly), ...rest };
  }

  async function subtitle() {
    const [file] = await pick({
      title: '选择外挂字幕', properties: ['openFile'], filters: [{ name: '字幕文件', extensions: SUBTITLES }],
    });
    if (!file) return null;
    const stat = await fs.lstat(file);
    if (!stat.isFile() || !SUBTITLES.includes(extension(file))) throw new Error('请选择 SRT、ASS、SSA 或 VTT 字幕文件。');
    const id = randomUUID();
    subtitles.set(id, { path: await fs.realpath(file), stat });
    return { id, name: path.basename(file) };
  }

  function register(entry, info, mode, id = randomUUID()) {
    lifetime.signal.throwIfAborted();
    if (mode === 'audio' && !info.audioTracks.length) throw new Error('没有可提取的音轨。');
    if (mode && mode !== 'audio' && info.audioOnly) throw new Error('请在音频转换中添加此文件。');
    sources.set(id, { ...entry, info });
    return { ...info, id, name: entry.name };
  }

  async function configureRaw(input) {
    const { id, mode, format, width, height, fps, sampleRate, channels } = input;
    const entry = rawSources.get(id);
    if (!entry) throw new Error('文件已移除，请重新添加。');
    const type = extension(entry.name);
    const target = mode || (type === 'yuv' ? 'video' : 'audio');
    if (!modes.includes(target)) throw new Error('请选择转换方式。');
    let raw;
    if (type === 'yuv') {
      if (!['yuv420p', 'nv12', 'yuv422p', 'yuv444p', 'rgb24'].includes(format)) throw new Error('请选择原始视频像素格式。');
      raw = { format, width, height, fps };
    } else if (type === 'vox') {
      if (![6000, 8000].includes(sampleRate)) throw new Error('VOX 请选择 6000 或 8000 Hz。');
      raw = { format: 'oki', channels: 1, sampleRate };
    } else {
      if (!['u8', 's16le', 's24le', 's32le', 'f32le'].includes(format)) throw new Error('请选择 PCM 采样格式。');
      raw = { format, sampleRate, channels };
    }
    await unchanged(entry);
    const info = await engine.probe({ ffmpeg, input: entry.path, raw, signal: lifetime.signal });
    if (rawSources.get(id) !== entry) throw new Error('文件已移除，请重新添加。');
    const file = register(entry, { ...info, raw }, target, id);
    rawSources.delete(id);
    return { files: [file], errors: [] };
  }

  async function inspect(paths, mode) {
    const { signal } = lifetime;
    const errors = [], entries = await collect(paths, signal, errors, !mode);
    // Keep the picker/drop order stable for merging while limiting concurrent probes.
    const files = [], raw = [];
    let cursor = 0;
    async function worker() {
      while (cursor < entries.length) {
        signal.throwIfAborted();
        const index = cursor++, entry = entries[index];
        try {
          const type = extension(entry.name);
          const score = await scoreType(entry.path, type);
          let info;
          try {
            info = score ? await processScore({ input: entry.path, type: score, signal })
              : await engine.probe({ ffmpeg, input: entry.path, signal });
          } catch (error) {
            signal.throwIfAborted();
            if (/受保护|权限|不存在|无法启动/.test(error.message)) throw error;
            if (ALIASES.includes(type)) throw new Error('无法读取此文件，可能是受保护的内容或不支持的专用格式。请选择未加密的本地音频。');
            if (!['pcm', 'yuv', 'vox'].includes(type) || !entry.stat.size) throw error;
            if (mode && ((type === 'yuv') === (mode === 'audio'))) {
              throw new Error(type === 'yuv' ? '原始 YUV 不含音轨。' : '请在音频转换中添加此文件。');
            }
            const id = randomUUID();
            rawSources.set(id, entry);
            raw[index] = { id, name: entry.name, type, bytes: entry.stat.size };
            continue;
          }
          files[index] = register({ ...entry, score }, info, mode);
        } catch (error) {
          signal.throwIfAborted();
          errors.push(entry.name + ' · ' + message(error));
        }
      }
    }
    // On shutdown, wait for every probe to release the file it opened.
    const workers = await Promise.allSettled([worker(), worker(), worker()]);
    const failed = workers.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    return { files: files.filter(Boolean), errors, ...(raw.length ? { raw: raw.filter(Boolean) } : {}) };
  }

  async function importing(operation) {
    imports.add(operation);
    try { return await operation; }
    finally { imports.delete(operation); }
  }

  async function importMedia({ kind, paths, mode }) {
    if (!modes.includes(mode)) throw new Error('请选择转换方式。');
    if (kind === 'files') paths = await pick({
      title: mode === 'audio' ? '添加音频或视频' : '添加视频', properties: ['openFile', 'multiSelections'],
      filters: [{ name: mode === 'audio' ? '音视频文件' : '视频文件', extensions: mode === 'audio' ? MEDIA : VIDEO }],
    });
    else if (kind === 'folder') paths = await pick({ title: '添加文件夹', properties: ['openDirectory', 'multiSelections'] });
    else if (kind !== 'drop') throw new Error('请从本机添加文件或文件夹。');
    return importing(inspect(paths, mode));
  }

  function selected(inputIds) {
    if (!Array.isArray(inputIds) || !inputIds.length || inputIds.length > maxImport) throw new Error('请选择要处理的文件。');
    return inputIds.map(id => {
      const file = sources.get(id);
      if (!file) throw new Error('文件已移除，请重新添加。');
      return file;
    });
  }

  async function confirmTrash({ inputIds }) {
    const files = selected(inputIds);
    const names = files.slice(0, 5).map(file => file.path).join('\n');
    const answer = await dialog.showMessageBox(getWindow(), {
      type: 'warning', title: '音视频转换', message: '成功导出后，将对应的原文件移入废纸篓或回收站？',
      detail: '仅在导出成功且通过校验后移入。失败或取消的任务会保留原文件。\n\n' +
        names + (files.length > 5 ? '\n… 共 ' + files.length + ' 个原文件' : ''),
      buttons: ['取消', '导出后移入'], defaultId: 0, cancelId: 0, noLink: true,
    });
    lifetime.signal.throwIfAborted();
    if (answer.response !== 1) return null;
    const token = randomUUID();
    grants.set(token, new Set(inputIds));
    setTimeout(() => grants.delete(token), 5 * 60 * 1000).unref();
    return token;
  }

  function permission(token, ids) {
    const grant = grants.get(token);
    if (!grant || !ids.every(id => grant.has(id))) throw new Error('请重新确认是否将原文件移入废纸篓。');
    for (const id of ids) grant.delete(id);
    if (!grant.size) grants.delete(token);
  }

  async function verifyOutput(job, output) {
    try {
      const media = await engine.probe({ ffmpeg, input: output, signal: job.controller.signal });
      if (job.files.some(file => !(file.info.duration > 0))) return false;
      const expected = job.files.reduce((total, f) => total + f.info.duration, 0);
      if (!(media.duration >= expected - Math.min(1, expected * 0.03))) return false;
      if (job.mode === 'audio') return media.audioTracks.length > 0;
      const sound = job.options.audioTrack !== 'none' && job.files.some(file => file.info.audioTracks.length);
      return !media.audioOnly && (!sound || media.audioTracks.length > 0);
    } catch { return false; }
  }

  async function trash(job, published) {
    try {
      const files = new Map(job.files.map(file => [file.path, file]));
      const shared = other => other !== job && other.files.some(source => files.has(source.path));
      // Don't start moving the first merge input if another one was edited or is still in use.
      await Promise.all([...files.values()].map(file => unchanged(file, true)));
      for (const file of files.values()) {
        await unchanged(published, true);
        await unchanged(file, true);
        job.controller.signal.throwIfAborted();
        if (pending.some(shared) || [...running].some(shared)) throw new Error();
        await shell.trashItem(file.path);
      }
      return '';
    } catch { return '导出成功，部分或全部原文件未移入废纸篓，请检查文件夹。'; }
  }

  // Only materialize the generated MP3/MP4 when the user asks to launch a
  // player. The renderer cannot supply either the bytes or an arbitrary path.
  function cachePreview(id, bytes, format) {
    let total = bytes.length;
    for (const value of previews.values()) total += value.bytes.length;
    for (const [key, value] of previews) {
      if (total <= maxPreviewSize) break;
      previews.delete(key);
      total -= value.bytes.length;
    }
    previews.set(id, { bytes, format });
  }

  async function removePreview(file) {
    clearTimeout(file.timer);
    if (!external.delete(file)) return;
    try {
      if (file.stat) {
        await unchanged(file, true);
        await fs.unlink(file.path);
      }
      await fs.rmdir(file.dir);
    } catch {
      // Never remove a replacement file, or a folder containing other files.
    }
  }

  async function launchPreview(id, preview) {
    let file = preview.file;
    if (!external.has(file)) {
      const root = await fs.realpath(os.tmpdir());
      const dir = await fs.mkdtemp(path.join(root, 'brclio-preview-'));
      file = preview.file = { dir, path: path.join(dir, 'preview.' + preview.format) };
      external.add(file);
    }
    clearTimeout(file.timer);
    try {
      if (!file.stat) {
        const handle = await fs.open(file.path, 'wx', 0o600);
        try { await handle.writeFile(preview.bytes); }
        finally {
          try { file.stat = await handle.stat(); }
          finally { await handle.close(); }
        }
      }
      await unchanged(file, true);
      lifetime.signal.throwIfAborted();
      if (previews.get(id) !== preview) throw new Error('预览已关闭。');
      if (await shell.openPath(file.path)) throw new Error('无法打开预览，请检查系统默认播放器。');
      // Players may not open the file until after shell.openPath resolves.
      file.timer = setTimeout(() => { void removePreview(file); }, 20 * 60 * 1000);
      file.timer.unref();
    } catch (error) {
      await removePreview(file);
      throw error;
    }
  }

  async function openPreview(id) {
    const preview = previews.get(id);
    if (!preview) throw new Error('预览已关闭或已失效，请重新预览。');
    if (preview.opening) return preview.opening;
    try { await (preview.opening = launchPreview(id, preview)); }
    finally { preview.opening = null; }
  }

  async function convert(job) {
    const { id, mode, files, options, previewSeconds, controller: { signal } } = job;
    const preview = !!previewSeconds, audio = mode === 'audio';
    const first = files[0], format = preview ? (audio ? 'mp3' : 'mp4') : options.format;
    const directory = preview ? os.tmpdir() : job.directory;
    if (!preview && await directoryPath(directory) !== directory) throw new Error('保存目录已更改，请重新选择。');
    await Promise.all(files.map(file => unchanged(file)));
    if (job.subtitle) await unchanged(job.subtitle);
    signal.throwIfAborted();
    const stage = await fs.mkdtemp(path.join(directory, '.brclio-convert-'));
    const output = path.join(stage, 'output.' + format);
    const scoreOutput = first.score ? path.join(stage, 'score.wav') : null;
    let published, warning = '';
    try {
      const started = Date.now();
      let last = 0, progress = 0;
      const inputs = files.map(file => ({ ...file.info, path: file.path }));
      if (scoreOutput) {
        await processScore({ input: first.path, type: first.score, output: scoreOutput, signal });
        inputs[0] = { ...inputs[0], path: scoreOutput, demuxer: 'wav' };
      }
      await engine.convert({
        ffmpeg, inputs, output,
        mode, options, previewSeconds, signal,
        onProgress(value) {
          const now = Date.now();
          if (!Number.isFinite(value) || value <= progress || now - last < 200 || signal.aborted) return;
          last = now;
          progress = Math.min(0.999, value);
          const remaining = Math.ceil((now - started) * (1 - progress) / (progress * 1000));
          notify({ id, status: 'running', progress, remaining });
        },
      });
      signal.throwIfAborted();
      const stat = await fs.lstat(output);
      if (!stat.isFile() || stat.size === 0) throw new Error('没有生成有效的文件，请检查格式设置。');
      if (preview) {
        if (stat.size > maxPreviewSize) throw new Error('预览超过 64 MB，请缩短预览时长或降低分辨率。');
        const bytes = await fs.readFile(output);
        signal.throwIfAborted();
        cachePreview(id, bytes, format);
        return { preview: bytes, mime: audio ? 'audio/mpeg' : 'video/mp4', size: stat.size };
      }
      if (job.preserveTime) warning = await preserveTimes(output, first.stat, signal);
      // Once publication starts, cancellation must never remove a file in the user's directory.
      const dest = await publish(output, directory, job.name, format, signal);
      const saved = await fs.lstat(dest.path);
      if (!saved.isFile() || saved.size !== stat.size || (dest.linked && !sameFile(stat, saved))) {
        throw new Error('导出文件已更改，请重新导出。');
      }
      if (!dest.linked && job.preserveTime) {
        // Exclusive copies on non-linking volumes can lose the original timestamp.
        await fs.lutimes(dest.path, first.stat.atime, first.stat.mtime)
          .catch(() => { warning = '导出成功，未能保留原文件时间。'; });
        if (process.platform === 'darwin' && Math.abs(saved.birthtimeMs - first.stat.birthtimeMs) > 10) {
          warning += '当前卷未保留创建时间。';
        }
      }
      published = { path: dest.path, stat: !dest.linked && job.preserveTime ? await fs.lstat(dest.path) : saved };
    } finally {
      // A user or another program might have added a file to the staging directory.
      // Remove only the converter's own output and only remove an empty directory.
      try {
        await fs.rm(output, { force: true });
        if (scoreOutput) await fs.rm(scoreOutput, { force: true });
        await fs.rmdir(stage);
      } catch (error) {
        if (!published) throw error;
        warning += '临时文件夹未能清理。';
      }
    }
    // Removing the staging hard link changes ctime. Snapshot the final file after that
    // operation and probe this actual destination before considering any source for trash.
    published.stat = await unchanged(published);
    results.set(id, published);
    if (job.trashOriginal) {
      const verified = !warning && !signal.aborted && await verifyOutput(job, published.path);
      warning += verified ? await trash(job, published) : '无法确认导出文件完整，已保留原文件。';
    }
    return { output: published.path, size: published.stat.size, warning };
  }

  async function runJob(job) {
    const { id } = job;
    let event;
    try {
      const result = await convert(job);
      event = { id, status: 'completed', progress: 1, ...result };
    } catch (error) {
      event = job.controller.signal.aborted
        ? { id, status: 'cancelled', progress: 0 }
        : { id, status: 'failed', progress: 0, error: message(error) };
    }
    running.delete(job);
    notify(event);
    pump();
  }

  function pump() {
    if (lifetime.signal.aborted) return;
    const count = { video: 0, audio: 0 };
    for (const job of running) count[job.type]++;
    let synthesizing = [...running].some(job => job.files[0].score);
    for (let i = 0; i < pending.length;) {
      const job = pending[i], { id, type } = job;
      if (count[type] >= limits[type] || (synthesizing && job.files[0].score)) { i++; continue; }
      if (job.files[0].score) synthesizing = true;
      count[type]++;
      pending.splice(i, 1);
      running.add(job);
      notify({ id, status: 'running', progress: 0 });
      job.done = runJob(job);
    }
  }

  const findJob = id => pending.find(job => job.id === id) || [...running].find(job => job.id === id);

  function enqueue(input, preview) {
    const { id, mode, inputIds, directoryId } = input;
    if (typeof id !== 'string' || !id || id.length > 128 || findJob(id)) throw new Error('任务编号无效或仍在运行。');
    const files = selected(inputIds);
    if (mode === 'merge' ? files.length < 2 || files.length > 64 : files.length !== 1) {
      throw new Error('每项转换任务选择一个文件，合并时选择 2 到 64 个视频。');
    }
    const options = { ...input.options };
    if (!modes.includes(mode) || typeof options.format !== 'string' ||
        !Object.hasOwn(mode === 'audio' ? audioFormats : videoFormats, options.format)) throw new Error('输出格式无效。');
    if (mode === 'audio' ? !files[0].info.audioTracks.length : files.some(file => file.info.audioOnly)) {
      throw new Error('所选文件不包含所需的音轨或视频轨。');
    }
    const subtitle = subtitles.get(options.subtitleId);
    if (options.subtitleId && !subtitle) throw new Error('请重新选择外挂字幕。');
    // Never pass arbitrary renderer-supplied paths to FFmpeg.
    options.subtitlePath = subtitle?.path;
    const directory = directoryId ? locations.get(directoryId) : path.dirname(files[0].path);
    if (!preview && !directory) throw new Error('请重新选择保存目录。');
    const trashOriginal = !preview && input.trashOriginal === true;
    if (trashOriginal) permission(input.trashToken, inputIds);
    if (Number.isInteger(input.videoLimit)) limits.video = Math.max(1, Math.min(5, input.videoLimit));
    if (Number.isInteger(input.audioLimit)) limits.audio = Math.max(1, Math.min(10, input.audioLimit));
    const previewSeconds = preview ? Math.max(1, Math.min(60, Math.round(input.previewSeconds) || 5)) : 0;
    const name = safeStem(typeof input.name === 'string' && input.name.trim() || path.parse(files[0].name).name);
    results.delete(id);
    previews.delete(id);
    pending.push({
      id, mode, type: mode === 'audio' ? 'audio' : 'video', files, subtitle, directory, name, options,
      previewSeconds, trashOriginal, preserveTime: input.preserveTime === true, controller: new AbortController(),
    });
    notify({ id, status: 'queued', progress: 0 });
    pump();
    return { id };
  }

  async function cancel(id) {
    const job = findJob(id);
    if (!job) return;
    job.controller.abort();
    if (running.has(job)) return job.done;
    pending.splice(pending.indexOf(job), 1);
    notify({ id, status: 'cancelled', progress: 0 });
  }

  async function dispatch(action, input = {}) {
    if (lifetime.signal.aborted) throw new Error('音视频转换正在关闭。');
    const { id } = input;
    switch (action) {
      case 'import': return importMedia(input);
      case 'openFiles': return importing(openFiles(input.token));
      case 'raw': return importing(configureRaw(input));
      case 'subtitle': return subtitle();
      case 'directory': case 'lastDirectory': case 'folders':
      case 'addFolder': case 'removeFolder': case 'useFolder': return locations.request(action, id);
      case 'confirmTrash': return confirmTrash(input);
      case 'start': return enqueue(input, false);
      case 'preview': return enqueue(input, true);
      case 'openPreview': return importing(openPreview(id));
      case 'cancel': return cancel(id);
      case 'release':
        for (const inputId of input.inputIds) { sources.delete(inputId); subtitles.delete(inputId); rawSources.delete(inputId); }
        return;
      case 'remove': await cancel(id); results.delete(id); previews.delete(id); return;
      case 'forget': results.delete(id); previews.delete(id); return;
      case 'reveal': case 'open': {
        const file = results.get(id);
        if (!file) throw new Error('未找到导出文件。');
        await unchanged(file);
        if (action === 'reveal') return shell.showItemInFolder(file.path);
        if (await shell.openPath(file.path)) throw new Error('无法打开文件，请检查系统默认播放器。');
        return;
      }
      default: throw new Error('未知的音视频操作。');
    }
  }

  async function request(action, input) {
    try { return await dispatch(action, input); }
    catch (error) {
      const reason = message(error);
      if (reason === error.message) throw error;
      throw new Error(reason, { cause: error });
    }
  }

  async function dispose() {
    lifetime.abort();
    const jobs = [...pending, ...running];
    await Promise.allSettled([...imports, ...jobs.map(job => cancel(job.id)), locations.dispose()]);
    await Promise.allSettled([...external].map(removePreview));
    for (const offer of offers.values()) clearTimeout(offer.timer);
    for (const map of [sources, rawSources, subtitles, offers, grants, results, previews]) map.clear();
  }

  return { request, offerOpenFiles, hasActive: () => !!(pending.length || running.size || imports.size), dispose };
}

module.exports = { createConverterService, VIDEO, AUDIO, MEDIA };
