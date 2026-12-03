import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { addAbortSignal, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PythonBackend } from './desktop/python-backend.js';
import { createElectronUpdateFetch } from './desktop/electron-fetch.js';
import { XhsBrowser } from './desktop/profile-browser.js';
import { createXhsAccess } from './desktop/membership.js';
import { ProfileManager } from './desktop/profile-manager.js';
import { XhsLoginReset } from './desktop/xhs-login-reset.js';
import { NativeVideoDownload } from './desktop/native-video-download.js';
import { NativeImageClipboard } from './desktop/image-clipboard.js';
import { createParseHandler } from './api/parse.js';
import { createImageHandler } from './api/image.js';
import { createVideoHandler } from './api/video.js';
import { createSourceDownload } from './lib/source-download.js';
import { buildNoWatermarkUrl, extractInputUrl, extractOriginalAssetToken, isDirectImageUrl, isXhsImageUrl, isXhsVideoUrl, normalizeImageUrl, fetchNotePage } from './lib/xhs.js';
import { makeNoteTextFileData, makeZipBlob } from './lib/archive.js';
import { inspectMp4Tracks } from './lib/media-tracks.js';
import { atomicWrite, assertSafeDirectory, assertSafeTarget, ensureNoteDirectory, safeFilename, downloadMedia, detectImageType, throwIfAborted, abortableOperation } from './desktop/media-download.js';

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, X-Video-Total',
  'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };

function cors(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS)) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
}
function jsonError(message, status = 400) { return Response.json({ success: false, message }, { status, headers: CORS }); }

function abortableFetch(fetchImpl, url, options = {}) {
  const { signal } = options;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => { if (settled) return; settled = true; reject(signal.reason || new Error('请求已取消。')); };
    signal?.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => fetchImpl(url, options)).then(response => {
      if (settled) { void response.body?.cancel().catch(() => {}); return; }
      settled = true; signal?.removeEventListener('abort', abort);
      if (!response.body || !signal) { resolve(response); return; }
      // The response may have left handleProtocol already when the app quits.
      // Keep its reader attached to the same lifetime cancellation signal.
      const reader = response.body.getReader(); let finished = false, abortBody;
      const cleanup = () => { finished = true; signal.removeEventListener('abort', abortBody); };
      const body = new ReadableStream({
        start(controller) {
          abortBody = () => {
            if (finished) return;
            cleanup(); controller.error(signal.reason || new Error('请求已取消。')); void reader.cancel().catch(() => {});
          };
          signal.addEventListener('abort', abortBody, { once: true });
          if (signal.aborted) abortBody();
        },
        async pull(controller) {
          try {
            const chunk = await reader.read(); if (finished) return;
            if (chunk.done) { cleanup(); controller.close(); }
            else controller.enqueue(chunk.value);
          } catch (error) { if (!finished) { cleanup(); controller.error(error); } }
        },
        cancel(reason) { cleanup(); void reader.cancel(reason).catch(() => {}); },
      });
      const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      Object.defineProperty(wrapped, 'url', { value: response.url });
      resolve(wrapped);
    }, error => {
      signal?.removeEventListener('abort', abort);
      if (!settled) { settled = true; reject(error); }
    });
  });
}

export async function invokeHandler(handler, { method = 'GET', body = '', query = {}, headers: inputHeaders = {} } = {}) {
  const headers = new Headers(); let status = 200, payload = null;
  const response = {
    setHeader(name, value) { headers.set(name, String(value)); return this; },
    status(value) { status = value; return this; },
    json(value) { headers.set('Content-Type', 'application/json; charset=utf-8'); payload = JSON.stringify(value); return this; },
    send(value) { payload = value; return this; }, end(value) { payload = value ?? null; return this; },
  };
  await handler({ method, body, query, headers: inputHeaders }, response);
  return new Response(payload, { status, headers });
}

async function imageResponseWithType(response) {
  if (!response.body) throw new Error('图片响应为空。');
  const reader = response.body.getReader(), chunks = [];
  let prefix = Buffer.alloc(0);
  try {
    while (prefix.length < 32) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      prefix = Buffer.concat([prefix, Buffer.from(value.subarray(0, 32 - prefix.length))]);
    }
    const type = detectImageType(prefix);
    if (!type) throw new Error('媒体文件内容不符合图片格式，未读取。');
    const headers = new Headers(response.headers);
    headers.set('content-type', `image/${type === 'jpg' ? 'jpeg' : type}`);
    const body = new ReadableStream({
      async pull(controller) {
        try {
          if (chunks.length) { controller.enqueue(chunks.shift()); return; }
          const { value, done } = await reader.read();
          if (done) { controller.close(); reader.releaseLock(); } else controller.enqueue(value);
        } catch (error) { controller.error(error); }
      },
      cancel(reason) { void reader.cancel(reason).catch(() => {}); },
    });
    const normalized = new Response(body, { status: response.status, statusText: response.statusText, headers });
    Object.defineProperty(normalized, 'url', { value: response.url });
    return normalized;
  } catch (error) { void reader.cancel().catch(() => {}); throw error; }
}

/** Every redirect is validated before connecting; loopback/private hosts never qualify. */
export async function fetchMedia(source, { fetchImpl = fetch, kind, range, signal, method = 'GET' } = {}) {
  let url = normalizeImageUrl(String(source || ''));
  const valid = kind === 'image' ? isXhsImageUrl : isXhsVideoUrl;
  for (let hop = 0; hop < 6; hop++) {
    if (url.length > 12020 || !valid(url) || new URL(url).protocol !== 'https:') throw new Error('媒体链接不属于受支持的小红书 CDN。');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('读取媒体响应超时。')), 60000);
    let response;
    try {
      const options = { method, redirect: 'manual', signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        headers: { referer: 'https://www.xiaohongshu.com/', 'user-agent': 'Mozilla/5.0',
          accept: kind === 'image' ? 'image/*' : 'video/mp4,application/octet-stream', ...(range ? { range } : {}) } };
      response = await fetchImpl(url, options);
      if (method === 'HEAD' && [405, 501].includes(response.status)) {
        await response.body?.cancel().catch(() => {});
        response = await fetchImpl(url, { ...options, method: 'GET' });
      }
    } finally { clearTimeout(timer); }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location'); await response.body?.cancel().catch(() => {});
      if (!location || hop === 5) throw new Error('媒体重定向次数过多或目标缺失。');
      url = new URL(location, url).href; continue;
    }
    if (response.url && !valid(response.url)) { await response.body?.cancel().catch(() => {}); throw new Error('媒体服务器重定向异常。'); }
    if (![200, 206].includes(response.status)) { await response.body?.cancel().catch(() => {}); throw new Error(`媒体服务器返回 HTTP ${response.status}。`); }
    if (!range && (response.status === 206 || response.headers.has('content-range'))) {
      await response.body?.cancel().catch(() => {});
      throw new Error('媒体服务器返回了局部内容，未将其作为完整素材保存。');
    }
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!(kind === 'image' ? /^image\/(jpeg|jpg|png|webp|gif|avif|heic|heif)$/.test(type) || type === 'application/octet-stream' : ['video/mp4', 'video/quicktime', 'video/x-m4v', 'application/octet-stream'].includes(type))) {
      await response.body?.cancel().catch(() => {}); throw new Error('媒体响应类型异常。');
    }
    // The source image API accepts binary CDN responses. Preserve that fallback
    // while checking their image signature before giving a preview a MIME type.
    if (method !== 'HEAD' && kind === 'image' && type === 'application/octet-stream') return imageResponseWithType(response);
    return response;
  }
  throw new Error('媒体请求失败。');
}

function selection(input) {
  if (!Array.isArray(input) || input.length > 1000) throw new Error('图片选择无效。');
  const used = new Set();
  return input.map((image, ordinal) => {
    const index = image?.index ?? ordinal + 1;
    if (!image || typeof image.url !== 'string' || !isXhsImageUrl(image.url) || new URL(image.url).protocol !== 'https:'
      || !Number.isInteger(index) || index < 1 || index > 10000 || used.has(index)) throw new Error('图片链接或序号无效。');
    used.add(index); return { ...image, index };
  });
}

function downloadEngine(input, note) {
  const engine = input.engine ?? note?.engine ?? 'node';
  if (!['node', 'python'].includes(engine)) throw new Error('下载引擎无效。');
  return engine;
}

export async function createXhsService({ app, BrowserWindow, session, dialog, clipboard, net, shell, getWindow = () => undefined, readMembership,
  onEvent = () => {}, onDiagnostic = () => {}, fetchImpl, clipboardWriters } = {}) {
  const directory = path.join(app.getPath('userData'), 'xhs');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const access = createXhsAccess(readMembership);
  let profileExpiry;
  function stopProfileTimer() { clearTimeout(profileExpiry); profileExpiry = undefined; }
  async function authorizeProfile() {
    const end = await access.requireFeature('xhsProfileBatch');
    stopProfileTimer();
    // Jobs can wait hours between notes. Pause even when discovery is sleeping.
    const renew = async () => {
      if (!['discovering', 'downloading', 'waiting'].includes(manager.state.status)) return;
      try { await authorizeProfile(); } catch { await manager.pause(); }
    };
    profileExpiry = setTimeout(() => { void renew().catch(() => {}); }, Math.min(60000, Math.max(1, end - Date.now())));
    profileExpiry.unref?.();
  }
  const browserSession = session.fromPartition('persist:brclio-xhs');
  // XHS parsing, previews and downloads never share the updater's built-in proxy.
  // Pin this isolated session to direct connections before making any requests.
  await browserSession.setProxy?.({ mode: 'direct' });
  const lifetime = new AbortController();
  // Match the source client: page parsing, profile jobs and media proxies use
  // Node fetch; native video/clipboard downloads use the unchanged net.request
  // adapter. Electron session.fetch rejects the manual redirects both need.
  const withLifetime = transport => (url, options = {}) => abortableFetch(transport, url, { ...options,
    signal: options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal });
  const network = withLifetime(fetchImpl || globalThis.fetch);
  const nativeNetwork = withLifetime(fetchImpl || createElectronUpdateFetch(net, { session: browserSession }));
  const emit = (type, state) => { try { onEvent({ type, state }); } catch { /* Closed renderer. */ } };
  const browser = new XhsBrowser({ BrowserWindow, session, onDiagnostic, fetchPage: (url, options) => fetchNotePage(url, { ...options, fetchImpl: network }),
    onLoginState: state => emit('login', state) });
  const manager = new ProfileManager({ stateDirectory: path.join(directory, 'profile-jobs'), browser, fetchImpl: network, onDiagnostic,
    onUpdate: state => emit('profile', state) });
  await manager.initialize();
  const approved = new Set();
  async function validateDirectory(value) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('请先选择下载目录。');
    const root = await fs.realpath(value);
    await assertSafeDirectory(root, root); await fs.access(root, constants.R_OK | constants.W_OK); return root;
  }
  if (manager.snapshot().directory) {
    try { approved.add(await validateDirectory(manager.snapshot().directory)); } catch { /* Removable drive may be absent. */ }
  }
  async function approvedDirectory(value) {
    const root = await validateDirectory(value);
    if (!approved.has(root)) throw new Error('请通过“选择保存目录”重新授权此文件夹。'); return root;
  }
  async function chooseDirectory(signal = lifetime.signal) {
    const result = await abortableOperation(() => dialog.showOpenDialog(getWindow(), { title: '选择小红书下载文件夹', properties: ['openDirectory', 'createDirectory'],
      defaultPath: manager.snapshot().directory || app.getPath('downloads') }), signal);
    if (result.canceled || !result.filePaths?.[0]) return null;
    const root = await validateDirectory(result.filePaths[0]); approved.add(root); return root;
  }
  const reset = new XhsLoginReset({ manager, confirm: async () => {
    const result = await abortableOperation(() => dialog.showMessageBox(getWindow(), { type: 'question', title: '清除小红书登录记录',
      message: '清除后需要重新登录小红书。', detail: '将清空这台电脑的小红书 Cookie、网站存储与缓存。主页任务会先暂停，已下载文件与任务记录会保留。',
      buttons: ['取消', '清除登录记录'], defaultId: 0, cancelId: 0, noLink: true }), lifetime.signal); return result.response === 1;
  } });
  const python = new PythonBackend({ appDirectory: app.getAppPath(), sourceDirectory, resourcesDirectory: process.resourcesPath,
    packaged: app.isPackaged, onDiagnostic });
  // Python is optional. Initialize it only when a parse or media request selects it.
  let pythonReady;
  const ensurePython = () => pythonReady ||= python.initialize();
  async function requestPythonMedia(route, signal) {
    if (!await abortableOperation(ensurePython, signal)) throw new Error('Python 备用引擎不可用，请使用完整安装包。');
    throwIfAborted(signal);
    return abortableOperation(() => python.request({ path: route, method: 'GET', headers: {}, body: '' }, signal), signal,
      response => { void response?.body?.cancel().catch(() => {}); });
  }
  // The source single-image action uses the currently selected image proxy,
  // then direct CDN bytes only after HTTP 413. Keep native video and clipboard
  // transports independent of this choice, as in the source desktop client.
  async function fetchImageForEngine(engine, source, { signal, token: assetToken, onProgress = () => {} } = {}) {
    const token = assetToken || extractOriginalAssetToken(source);
    if (!token) throw new Error('图片资源标识无效。');
    let response;
    if (engine === 'python') {
      response = await requestPythonMedia(`/api/python_image?${new URLSearchParams({ token })}`, signal);
    } else {
      const handler = createImageHandler({ onError: () => {}, fetchImpl: async (url, options = {}) => {
        const upstream = await fetchMedia(url, { fetchImpl: network, kind: 'image',
          signal: options.signal ? AbortSignal.any([signal, options.signal].filter(Boolean)) : signal });
        if (Number(upstream.headers.get('content-length')) > 4_200_000) {
          await upstream.body?.cancel().catch(() => {});
          return new Response(null, { status: upstream.status, headers: upstream.headers });
        }
        if (!upstream.body) return upstream;
        let loadedBytes = 0;
        const declaredBytes = Number(upstream.headers.get('content-length') || 0);
        const totalBytes = Number.isSafeInteger(declaredBytes) && declaredBytes > 0 ? declaredBytes : 0;
        return new Response(upstream.body.pipeThrough(new TransformStream({
          transform(chunk, controller) {
            loadedBytes += chunk.byteLength;
            onProgress({ phase: 'downloading', loadedBytes, totalBytes });
            controller.enqueue(chunk);
          },
        })), { status: upstream.status, headers: upstream.headers });
      } });
      response = await invokeHandler(handler, { query: { token } });
    }
    throwIfAborted(signal);
    if (response.status === 413) {
      await response.body?.cancel().catch(() => {});
      onProgress({ phase: 'retrying', loadedBytes: 0, totalBytes: 0 });
      return fetchMedia(source, { fetchImpl: nativeNetwork, kind: 'image', signal });
    }
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.message || `原图下载失败（HTTP ${response.status}）。`);
    }
    return response;
  }
  const video = new NativeVideoDownload({ fetchImpl: nativeNetwork, onDiagnostic,
    showSaveDialog: options => dialog.showSaveDialog(getWindow(), options), onProgress: state => emit('video', state) });
  let imageClipboard;
  async function copyImages(input) {
    const transfer = beginTransfer(input);
    const requestId = transfer.requestId;
    try {
      emit('clipboard', { requestId, phase: 'preparing', completed: 0, total: input.images?.length || 0 });
      if (!imageClipboard) {
        const writers = clipboardWriters || await import('./desktop/native-clipboard.js');
        imageClipboard = new NativeImageClipboard({ directory: path.join(directory, 'clipboard-images'), fetchImpl: nativeNetwork,
          writeFiles: writers.writeImageFiles, writeImage: writers.writeSingleImage, onProgress: state => emit('clipboard', state), signal: lifetime.signal });
      }
      const result = await imageClipboard.copy({ ...input, requestId }, { signal: transfer.controller.signal });
      emit('clipboard', { requestId, phase: 'saved', completed: result.count, total: result.count });
      return result;
    } catch (error) {
      if (transfer.controller.signal.aborted) {
        emit('clipboard', { requestId, phase: 'cancelled' });
        return { ok: true, cancelled: true };
      }
      emit('clipboard', { requestId, phase: 'error', message: error.message });
      throw error;
    } finally { endTransfer(transfer); }
  }
  const parse = createParseHandler({ fetchPage: url => fetchNotePage(url, { fetchImpl: network }), onError: () => {} });
  const videoProxy = createVideoHandler({ fetchImpl: network });
  let saving = false, closing = false;
  const transfers = new Set(), operations = new Set();
  const archives = new Map();
  const genericTransfers = new Map();
  function beginTransfer(input) {
    if (genericTransfers.size || archives.size || video.requests.size) throw new Error('请先完成或取消当前素材操作。');
    const requestId = input.requestId || randomUUID();
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) throw new Error('素材操作编号无效。');
    const controller = new AbortController(); genericTransfers.set(requestId, controller); transfers.add(controller);
    return { requestId, controller };
  }
  function endTransfer({ requestId, controller }) { genericTransfers.delete(requestId); transfers.delete(controller); }
  function track(operation) {
    operations.add(operation);
    void operation.then(() => operations.delete(operation), () => operations.delete(operation));
    return operation;
  }
  async function saveSingleImage(image, engine, signal, progress) {
    let source, stage, proxyBytes = 0;
    const readController = new AbortController();
    const startupTimeout = setTimeout(() => readController.abort(new Error('原图读取超时，请重试。')), 10 * 60 * 1000);
    try {
      progress({ phase: 'downloading', message: '正在读取原图…' });
      source = await fetchImageForEngine(engine, image.url, { signal: AbortSignal.any([signal, readController.signal]), token: image.token, onProgress: state => {
        proxyBytes = state.loadedBytes; progress({ ...state, message: '正在读取原图…' });
      } });
      // Peek and replay the first bytes. The filename reflects the actual image,
      // and downloadMedia can stream the same single response to the chosen volume.
      source = await imageResponseWithType(source);
      clearTimeout(startupTimeout);
      const type = source.headers.get('content-type').slice('image/'.length);
      const extension = type === 'jpeg' ? 'jpg' : type;
      const filename = `${String(image.index).padStart(2, '0')}.${extension}`;
      progress({ phase: 'preparing', message: '请选择原图的保存位置和文件名。' });
      const choice = await abortableOperation(() => dialog.showSaveDialog(getWindow(), { title: '保存原图', defaultPath: filename,
        filters: [{ name: `${extension.toUpperCase()} 图片`, extensions: type === 'jpeg' ? ['jpg', 'jpeg'] : [extension] }],
        properties: ['createDirectory', 'showOverwriteConfirmation'] }), signal);
      throwIfAborted(signal);
      if (choice?.canceled || !choice?.filePath) { progress({ phase: 'cancelled' }); return { ok: true, cancelled: true }; }
      if (!path.isAbsolute(choice.filePath)) throw new Error('原图保存位置无效。');
      const root = await fs.realpath(path.dirname(choice.filePath)), name = path.basename(choice.filePath);
      await assertSafeTarget(root, root, name);
      stage = await fs.mkdtemp(path.join(root, '.brclio-xhs-image-'));
      const file = await downloadMedia({ root, directory: stage, asset: { key: 'image', kind: 'image', url: image.url },
        fetchImpl: () => source, signal, onProgress: state => {
          if (!proxyBytes || state.phase !== 'downloading') progress({ ...state, message: '正在保存原图…' });
        } });
      await assertSafeTarget(root, root, name); throwIfAborted(signal);
      const target = path.join(root, name); await fs.rename(path.join(stage, file.name), target);
      progress({ phase: 'saved', completed: 1, receivedBytes: file.bytes, message: '原图已保存。' });
      return { ok: true, cancelled: false, path: target, count: 1, bytes: file.bytes };
    } finally {
      clearTimeout(startupTimeout);
      readController.abort();
      void source?.body?.cancel().catch(() => {});
      if (stage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  }
  async function saveNote(input, imagesOnly = false) {
    if (saving) throw new Error('正在保存上一篇笔记，请稍候。');
    const note = imagesOnly ? { title: input.title, images: input.images } : input.note;
    if (!note || typeof note !== 'object' || JSON.stringify(note).length > 4 * 1024 * 1024) throw new Error('笔记信息无效或过大。');
    const images = selection(input.images ?? note.images ?? []);
    const engine = downloadEngine(input, note);
    if (input.singleFile === true && (!imagesOnly || images.length !== 1)) throw new Error('单文件保存需要选择一张原图。');
    const format = imagesOnly ? 'images' : input.format || 'all';
    if (!['images', 'text', 'all', 'live'].includes(format)) throw new Error('保存格式无效。');
    if ((format === 'images' || format === 'live') && !images.length) throw new Error('请先选择图片。');
    let accountSignal;
    if (format === 'live' || format === 'all') {
      const videos = images.map(image => image.liveVideo);
      if (format === 'all') videos.push(...(note.originalVideos || []), ...(note.videos || []));
      accountSignal = await access.checkVideos(videos);
    }
    const transfer = beginTransfer(input), { controller, requestId } = transfer;
    const signal = accountSignal ? AbortSignal.any([controller.signal, accountSignal]) : controller.signal;
    saving = true;
    const total = format === 'text' ? 0 : images.filter(image => format !== 'live' || image.liveVideo?.url)
      .reduce((count, image) => count + 1 + (['all', 'live'].includes(format) && image.liveVideo?.url ? 1 : 0), 0)
      + (format === 'all' && (note.originalVideos?.length || note.videos?.length) ? 1 : 0);
    let completedBytes = 0;
    const progress = state => emit('transfer', { requestId, total, ...state });
    try {
      if (input.singleFile === true) return await saveSingleImage(images[0], engine, signal, progress);
      progress({ phase: 'preparing', completed: 0, message: '请选择保存位置。' });
      const root = input.directory ? await approvedDirectory(input.directory) : await chooseDirectory(signal);
      if (!root) { progress({ phase: 'cancelled' }); return { ok: true, cancelled: true }; }
      throwIfAborted(signal);
      const id = /^[a-f0-9]{24}$/i.test(note.noteId || '') ? note.noteId : randomUUID().slice(0, 8);
      const target = await ensureNoteDirectory(root, `${safeFilename(note.title || '小红书笔记', 55, 160)}-${id}`);
      approved.add(target);
      const files = [];
      async function saveAsset(asset) {
        const urls = [...new Set([asset.url, ...(asset.backupUrls || [])])]; let lastError;
        for (const url of urls) {
          try {
            const assetProgress = state => progress({ ...state, completed: files.length,
              receivedBytes: completedBytes + (state.loadedBytes || 0), message: `正在保存第 ${files.length + 1} 个素材` });
            let proxyBytes = 0;
            const result = await downloadMedia({ root, directory: target, asset: { ...asset, url }, signal,
              fetchImpl: asset.kind === 'image' ? (source, options) => fetchImageForEngine(engine, source, { ...options, token: asset.token,
                onProgress: state => { proxyBytes = state.loadedBytes; assetProgress(state); } }) : nativeNetwork,
              // A successful Node proxy has already reported the network bytes.
              // Replaying its buffer to disk must not restart the download meter.
              onProgress: state => { if (!proxyBytes || state.phase !== 'downloading') assetProgress(state); } });
            files.push(result); completedBytes += result.bytes;
            progress({ completed: files.length, receivedBytes: completedBytes, message: `已保存 ${files.length} / ${total} 个素材` }); return;
          } catch (error) { lastError = error; if (signal.aborted) throw error; }
        }
        throw lastError || new Error('媒体下载失败。');
      }
      if (format !== 'text') for (const image of images) {
        throwIfAborted(signal);
        if (format !== 'live' || image.liveVideo?.url) {
          await saveAsset({ key: `image-${String(image.index).padStart(3, '0')}`, kind: 'image', url: image.url, token: image.token });
          if ((format === 'all' || format === 'live') && image.liveVideo?.url) await saveAsset({ key: `live-${String(image.index).padStart(3, '0')}`, kind: 'video',
            url: image.liveVideo.url, backupUrls: image.liveVideo.backupUrls, requireAudio: false });
          else if ((format === 'all' || format === 'live') && image.livePhoto) throw new Error('实况缺少配对视频，未标记为完整下载。');
        }
      }
      if (format === 'all') {
        const originals = (note.originalVideos || []).filter(item => item.hasAudio !== false);
        const candidates = originals.length ? originals : (note.videos || []);
        const selected = candidates.find(item => item.isDefault) || candidates[0];
        if (!selected && ((note.videos?.length || note.originalVideos?.length) || ['video', 'mixed'].includes(note.type))) {
          throw new Error('当前笔记未提供包含声音的完整视频，未将整篇标为保存完成。');
        }
        if (selected) {
          const alternatives = candidates.filter(item => item !== selected && item.hasAudio !== false);
          await saveAsset({ key: 'video', kind: 'video', url: selected.url,
            backupUrls: [...alternatives.map(item => item.url), ...(selected.backupUrls || []),
              ...alternatives.flatMap(item => item.backupUrls || [])], requireAudio: true });
        }
      }
      if (!imagesOnly) {
        throwIfAborted(signal);
        const text = makeNoteTextFileData({ title: String(note.title || '').slice(0, 1000), content: String(note.content || ''), sourceUrl: String(note.sourceUrl || ''), engine: note.engine || 'desktop' });
        await atomicWrite(root, target, '笔记.txt', Buffer.from(text));
        await atomicWrite(root, target, '笔记.json', JSON.stringify({ ...note, files, downloadedAt: new Date().toISOString() }, null, 2));
      }
      if (format === 'live' && !files.length) throw new Error('所选图片没有可保存的实况视频。');
      throwIfAborted(signal);
      progress({ phase: 'saved', completed: files.length, receivedBytes: completedBytes, message: '素材已保存。' });
      return { ok: true, cancelled: false, path: target, directory: target, count: files.length, files };
    } catch (error) {
      if (signal.aborted || error.name === 'AbortError') {
        progress({ phase: 'cancelled', receivedBytes: completedBytes });
        return { ok: true, cancelled: true };
      }
      progress({ phase: 'error', receivedBytes: completedBytes, message: error.message });
      throw error;
    } finally { saving = false; endTransfer(transfer); }
  }
  async function exportArchive(input) {
    const note = input.note;
    if (!note || typeof note !== 'object' || JSON.stringify(note).length > 4 * 1024 * 1024) throw new Error('笔记信息无效或过大。');
    const images = selection(input.images ?? note.images ?? []);
    const engine = downloadEngine(input, note);
    if (!images.length) throw new Error('请先选择图片。');
    if (!['images', 'live', 'selected'].includes(input.format)) throw new Error('压缩包格式无效。');
    if (input.format === 'live' && images.some(image => !image.liveVideo?.url)) throw new Error('所选图片缺少配对实况视频，请只选择完整实况。');
    const accountSignal = input.format === 'images' ? undefined : await access.checkVideos(images.map(image => image.liveVideo));
    const requestId = input.requestId || randomUUID();
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) throw new Error('压缩包请求编号无效。');
    if (archives.size || genericTransfers.size || video.requests.size) throw new Error('请先完成或取消当前素材操作。');
    const controller = new AbortController(); archives.set(requestId, controller); transfers.add(controller);
    let stage;
    const signal = accountSignal ? AbortSignal.any([controller.signal, accountSignal]) : controller.signal;
    const text = makeNoteTextFileData({ title: note.title, content: note.content, sourceUrl: note.sourceUrl, engine: note.engine || 'desktop' });
    let receivedBytes = 0;
    const emitProgress = state => emit('archive', { requestId, ...state });
    // Run the source app's image proxy/413 fallback and video meta/chunk/CDN
    // algorithms unchanged. Only the HTTP entry points are routed in-process.
    const archiveNetwork = (url, options = {}) => {
      throwIfAborted(signal);
      return network(url, { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal });
    };
    let archiveProgress = { completed: 0, total: 0 };
    const imageHandler = createImageHandler({ onError: () => {}, fetchImpl: async (url, options = {}) => {
      const response = await fetchMedia(url, { fetchImpl: archiveNetwork, kind: 'image', signal: options.signal });
      const declaredBytes = Number(response.headers.get('content-length') || 0);
      // The unchanged source handler returns 413 from the declared length.
      // Release that unused upstream body before the source starts direct fallback.
      if (declaredBytes > 4_200_000) {
        await response.body?.cancel().catch(() => {});
        return new Response(null, { status: response.status, headers: response.headers });
      }
      if (!response.body) return response;
      let loadedBytes = 0;
      const totalBytes = Number.isSafeInteger(declaredBytes) && declaredBytes > 0 ? declaredBytes : 0;
      return new Response(response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          loadedBytes += chunk.byteLength;
          emitProgress({ phase: 'downloading', ...archiveProgress, loadedBytes, totalBytes, receivedBytes: receivedBytes + loadedBytes });
          controller.enqueue(chunk);
        },
      })), { status: response.status, headers: response.headers });
    } });
    const videoHandler = createVideoHandler({ fetchImpl: archiveNetwork });
    let downloadingKind = 'image';
    const hostMemory = os.totalmem() / 1024 ** 3;
    const rendererMemory = input.deviceMemory;
    const sourceDownload = createSourceDownload({
      navigator: { deviceMemory: Number.isFinite(rendererMemory) && rendererMemory > 0 ? Math.min(rendererMemory, hostMemory) : hostMemory },
      proxyUrl: image => `brclio-xhs://local/source-image?token=${encodeURIComponent(image.token || extractOriginalAssetToken(image.url) || '')}`,
      videoApiUrl: (action, url, extra = {}) => `brclio-xhs://local/source-video?${new URLSearchParams({ action, url, ...extra })}`,
      fetch: async (url, options = {}) => {
        throwIfAborted(signal);
        const parsed = new URL(url);
        if (parsed.protocol === 'brclio-xhs:' && parsed.hostname === 'local') {
          const handler = parsed.pathname === '/source-image' ? imageHandler : parsed.pathname === '/source-video' ? videoHandler : null;
          if (!handler) throw new Error('素材下载接口无效。');
          if (engine === 'python') {
            const route = parsed.pathname === '/source-image' ? '/api/python_image' : '/api/python_video';
            return requestPythonMedia(`${route}${parsed.search}`, signal);
          }
          return invokeHandler(handler, { query: Object.fromEntries(parsed.searchParams) });
        }
        return fetchMedia(url, { fetchImpl: archiveNetwork, kind: downloadingKind, signal });
      },
    });
    const archiveBudget = sourceDownload.createArchiveBudget('batch');
    async function archiveEntry(asset, blob, label) {
      archiveBudget.assertFits(blob.size, label);
      const type = (blob.type || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const isImage = asset.kind === 'image';
      const supported = isImage ? /^image\/(?:jpeg|jpg|png|webp|gif|avif|heic|heif)$/.test(type)
        : ['video/mp4', 'video/x-m4v', 'video/quicktime'].includes(type);
      if (!supported && type !== 'application/octet-stream') throw new Error('媒体响应类型异常。');
      // Store ZIP needs the complete bytes for its CRC. Inspect this same buffer
      // instead of writing and rereading a temporary copy of every asset.
      let data, received = 0;
      for await (const chunk of addAbortSignal(signal, blob.stream())) {
        if (chunk.byteLength > blob.size - received) throw new Error('压缩包素材大小校验失败。');
        if (!data && chunk.byteLength === blob.size) {
          data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        } else {
          data ??= Buffer.allocUnsafeSlow(blob.size);
          data.set(chunk, received);
        }
        received += chunk.byteLength;
      }
      throwIfAborted(signal);
      if (!received || received !== blob.size) throw new Error('压缩包素材大小校验失败。');
      let extension;
      if (isImage) {
        extension = detectImageType(data);
      } else if (data.toString('ascii', 4, 8) === 'ftyp') {
        await inspectMp4Tracks((start, length) => {
          throwIfAborted(signal);
          return data.subarray(start, start + length);
        }, data.length);
        extension = 'mp4';
      }
      if (!extension) throw new Error('媒体文件内容不符合图片或 MP4 格式，未保存。');
      return { name: `${asset.key}.${extension}`, data: archiveBudget.consumeData(data, label) };
    }
    try {
      archiveBudget.consumeData(text, '笔记文案');
      emitProgress({ phase: 'preparing', completed: 0, message: '请选择保存位置。' });
      const kind = input.format === 'live' ? '实况' : input.format === 'selected' ? '所选素材' : '原图';
      const choice = await abortableOperation(() => dialog.showSaveDialog(getWindow(), { title: `保存${kind}压缩包`,
        defaultPath: `${safeFilename(note.title || '小红书笔记', 80, 200)}-${kind}.zip`,
        filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }], properties: ['createDirectory', 'showOverwriteConfirmation'] }), signal);
      throwIfAborted(signal);
      if (choice.canceled || !choice.filePath) { emitProgress({ phase: 'cancelled' }); return { ok: true, cancelled: true }; }
      if (!path.isAbsolute(choice.filePath)) throw new Error('压缩包保存位置无效。');
      const root = await fs.realpath(path.dirname(choice.filePath)), name = path.basename(choice.filePath);
      await assertSafeTarget(root, root, name);
      const assets = images.flatMap(image => {
        const key = `${String(image.index).padStart(3, '0')}-${safeFilename(note.title || '小红书', 40, 100)}`;
        const entries = [{ key, kind: 'image', imageIndex: image.index, url: image.url }];
        if (input.format !== 'images' && (image.liveVideo?.url || image.livePhoto)) {
          entries.push({ key, kind: 'video', imageIndex: image.index, url: image.liveVideo?.url,
            backupUrls: image.liveVideo?.backupUrls, size: image.liveVideo?.size });
        }
        return entries;
      });
      sourceDownload.preflightLiveArchive(input.format === 'images' ? [] : images, archiveBudget, '所选实况动态片段');
      const files = [{ name: '笔记.txt', data: text }];
      const failures = [], failedImages = new Set();
      for (const [index, asset] of assets.entries()) {
        throwIfAborted(signal);
        archiveProgress = { completed: index, total: assets.length };
        try {
          // Match the source: never add an orphan live clip when its still failed.
          if (asset.kind === 'video' && failedImages.has(asset.imageIndex)) throw new Error('配对原图下载失败，未加入孤立的实况 MP4。');
          if (asset.kind === 'video' && !asset.url) throw new Error('此图缺少配对视频地址，未加入实况 MP4。');
          if (asset.kind === 'video' && !isXhsVideoUrl(asset.url)) throw new Error('视频链接不属于受支持的小红书媒体域名。');
          downloadingKind = asset.kind;
          const label = `第 ${asset.imageIndex} 张${asset.kind === 'image' ? '原图' : '实况动态片段'}`;
          const remaining = archiveBudget.remainingBytes(label);
          const blob = asset.kind === 'image'
            ? await sourceDownload.fetchImageBlob(asset, { signal, maxBytes: remaining, limitErrorFactory: archiveBudget.limitErrorFactory(label) })
            : await sourceDownload.fetchVideoBlobWithFallback(asset, { maxBytes: remaining, limitErrorFactory: archiveBudget.limitErrorFactory(label),
              onProgress: state => emitProgress({ completed: index, total: assets.length, ...state, receivedBytes: receivedBytes + (state.loadedBytes || 0) }) });
          throwIfAborted(signal);
          const file = await archiveEntry(asset, blob, label);
          receivedBytes += file.data.length;
          files.push(file);
        } catch (error) {
          if (signal.aborted || ['AbortError', 'ArchiveSizeLimitError'].includes(error.name)) throw error;
          failures.push({ kind: asset.kind, index: asset.imageIndex, message: error.message });
          if (asset.kind === 'image') failedImages.add(asset.imageIndex);
        } finally {
          emitProgress({ phase: 'downloading', completed: index + 1, total: assets.length, receivedBytes,
            savedCount: files.length - 1, failedCount: failures.length });
        }
      }
      const savedCount = files.length - 1;
      if (!savedCount) throw Object.assign(new Error(`所有图片均下载失败。${failures[0]?.message || ''}`), { code: 'ARCHIVE_ALL_MEDIA_FAILED', failures });
      throwIfAborted(signal); emitProgress({ phase: 'archiving', completed: assets.length, total: assets.length, receivedBytes });
      const expectedSize = archiveBudget.assertFilesFit(files);
      const zip = makeZipBlob(files); files.length = 0;
      archiveBudget.assertFinalZip(zip, expectedSize);
      await assertSafeDirectory(root, root);
      stage = await fs.mkdtemp(path.join(root, '.brclio-xhs-zip-'));
      await assertSafeDirectory(root, stage);
      throwIfAborted(signal);
      const temporary = path.join(stage, 'archive.zip');
      await pipeline(Readable.fromWeb(zip.stream()), createWriteStream(temporary, { flags: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), mode: 0o600 }), { signal });
      await assertSafeTarget(root, root, name); throwIfAborted(signal);
      const target = path.join(root, name); await fs.rename(temporary, target);
      emitProgress({ phase: 'saved', completed: assets.length, total: assets.length, receivedBytes, savedCount, failedCount: failures.length,
        message: failures.length ? `ZIP 已保存：${savedCount} 个素材成功，${failures.length} 个未加入。` : 'ZIP 已保存，内含所选素材与笔记文案。' });
      return { ok: true, cancelled: false, path: target, count: savedCount, total: assets.length,
        failedCount: failures.length, failures, bytes: zip.size };
    } catch (error) {
      if (signal.aborted || error.name === 'AbortError') {
        emitProgress({ phase: 'cancelled', receivedBytes });
        return { ok: true, cancelled: true };
      }
      emitProgress({ phase: 'error', receivedBytes, message: error.message });
      throw error;
    } finally {
      archives.delete(requestId); transfers.delete(controller);
      if (stage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  }
  async function request(action, input = {}) {
    if (closing) throw new Error('客户端正在退出。');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('小红书操作参数无效。');
    switch (action) {
      case 'info': return { platform: process.platform, pythonAvailable: await ensurePython(), engine: 'node', features: ['single', 'original-video', 'profile', 'live-photo', 'clipboard'] };
      case 'parse': {
        if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 3000) throw new Error('请粘贴有效的小红书分享文案或链接（最多 3000 字）。');
        if (input.engine !== undefined && !['node', 'python'].includes(input.engine)) throw new Error('解析引擎无效。');
        const body = JSON.stringify({ text: input.text }); let response;
        if (input.engine === 'python') {
          if (!await ensurePython()) throw new Error('Python 备用引擎尚未准备好，请运行 npm run prepare:xhs 或使用完整安装包。');
          response = await python.request({ path: '/api/python_parse', method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        } else response = await invokeHandler(parse, { method: 'POST', body });
        const result = await response.json();
        if (!response.ok || !result.success) {
          const error = new Error(result.message || '小红书解析失败。');
          error.status = response.status;
          if (result.code) error.code = result.code;
          if (result.diagnostic) error.diagnostic = result.diagnostic;
          throw error;
        }
        if (!result.sourceUrl) {
          try { result.sourceUrl = extractInputUrl(input.text); }
          catch { result.sourceUrl = ''; }
        }
        return access.present(result);
      }
      case 'chooseDirectory': return chooseDirectory(lifetime.signal);
      case 'openDirectory': { const root = await approvedDirectory(input.directory || manager.snapshot().directory); const error = await shell.openPath(root); if (error) throw new Error(error); return true; }
      case 'readClipboard': return clipboard.readText();
      case 'openImage': {
        const url = typeof input.url === 'string' && input.url.length <= 12020 ? URL.parse(input.url) : null;
        if (url?.protocol !== 'https:' || !isXhsImageUrl(url.href)) throw new Error('原图链接无效。');
        if (!access.isPublic(input.url) && !isDirectImageUrl(url.href)) await access.checkVideos([{url: input.url}]);
        await shell.openExternal(url.href); return { ok: true };
      }
      case 'openVideo': case 'copyVideoLink': {
        if (typeof input.url !== 'string' || input.url.length > 12020 || !isXhsVideoUrl(input.url) || new URL(input.url).protocol !== 'https:') throw new Error('视频链接无效。');
        await access.checkVideos([{url: input.url}]);
        if (action === 'copyVideoLink') clipboard.writeText(input.url);
        else await shell.openExternal(input.url); return { ok: true };
      }
      case 'login': reset.assertIdle(); return abortableOperation(() => browser.openLogin(input.profileUrl || undefined), lifetime.signal);
      case 'loginState': {
        const existing = [browser.accountWindow, browser.profileWindow, browser.detailWindow].find(win => win && !win.isDestroyed());
        if (reset.busy) return { ...browser.loginState };
        if (existing) return abortableOperation(() => browser.refreshLogin(existing), lifetime.signal);
        if (input.checkWebsite === true) return abortableOperation(() => browser.getLoginState(), lifetime.signal);
        return { ...browser.loginState };
      }
      case 'clearLogin': return abortableOperation(() => reset.run(), lifetime.signal);
      case 'profileState': return manager.snapshot();
      case 'startProfile': { const revision = reset.revision; reset.assertIdle(); const root = await approvedDirectory(input.directory); reset.assertIdle(revision);
        await authorizeProfile(); return manager.start({ profileUrl: input.profileUrl, directory: root, intervalSeconds: input.intervalSeconds, jitterSeconds: input.jitterSeconds }); }
      case 'pauseProfile': return manager.pause();
      case 'cancelProfile': return manager.cancel();
      case 'resumeProfile': case 'retryFailed': case 'retryItem': {
        const revision = reset.revision; reset.assertIdle(); await approvedDirectory(manager.snapshot().directory); reset.assertIdle(revision);
        await authorizeProfile();
        return action === 'resumeProfile' ? manager.resume() : action === 'retryFailed' ? manager.retryFailed() : manager.retryItem(input.noteId);
      }
      case 'saveVideo':
        if (genericTransfers.size || archives.size || video.requests.size) throw new Error('请先完成或取消当前素材操作。');
        return video.save(input, await access.checkVideos([input.video]));
      case 'cancelVideo': return video.cancel(input.requestId);
      case 'copyImages': return track(copyImages(input));
      case 'saveImages': return track(saveNote(input, true));
      case 'saveNote': return track(saveNote(input));
      case 'exportArchive': return track(exportArchive(input));
      case 'cancelArchive': { const controller = archives.get(input.requestId); controller?.abort(); return { ok: true, cancelled: Boolean(controller) }; }
      case 'cancelTransfer': {
        const controller = input.requestId ? genericTransfers.get(input.requestId) : genericTransfers.values().next().value;
        controller?.abort(); return { ok: true, cancelled: Boolean(controller) };
      }
      default: throw new Error('不支持的小红书操作。');
    }
  }
  async function handleProtocol(incoming) {
    try {
      if (closing) return jsonError('客户端正在退出。', 503);
      const url = new URL(incoming.url);
      if (url.protocol !== 'brclio-xhs:' || url.hostname !== 'local' || url.username || url.password || url.port) return jsonError('不支持的本地媒体地址。', 403);
      if (incoming.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      const route = url.pathname;
      if (['/api/video', '/api/python_video'].includes(route) && isXhsVideoUrl(url.searchParams.get('url'))) {
        await access.checkVideos([{url: url.searchParams.get('url')}]);
      }
      if (route === '/api/python_image' || (route === '/api/python_video' && ['meta', 'chunk'].includes(url.searchParams.get('action')))) {
        if (incoming.method !== 'GET') return jsonError('只支持 GET 请求。', 405);
        if (!await ensurePython()) return jsonError('Python 备用引擎不可用，请使用完整安装包。', 503);
        if (route === '/api/python_image' && !url.searchParams.has('token') && url.searchParams.has('url')) {
          const token = extractOriginalAssetToken(url.searchParams.get('url')); if (!token) return jsonError('图片资源标识无效。');
          url.searchParams.set('token', token);
        }
        return cors(await python.request({ path: `${route}${url.search}`, method: 'GET', headers: Object.fromEntries(incoming.headers), body: '' }, incoming.signal));
      }
      if (['/api/video', '/api/python_video'].includes(route) && ['meta', 'chunk'].includes(url.searchParams.get('action'))) {
        if (incoming.method !== 'GET') return jsonError('只支持 GET 请求。', 405);
        return cors(await invokeHandler(videoProxy, { query: Object.fromEntries(url.searchParams) }));
      }
      if (['/api/image', '/api/python_image', '/api/video', '/api/python_video'].includes(route)) {
        if (!['GET', 'HEAD'].includes(incoming.method)) return jsonError('只支持 GET 请求。', 405);
        const kind = route.endsWith('image') ? 'image' : 'video';
        const source = url.searchParams.get('url') || (kind === 'image' ? buildNoWatermarkUrl(url.searchParams.get('token')) : '');
        const range = incoming.headers.get('range');
        if (range && !/^bytes=\d+-\d*$/.test(range)) return jsonError('视频范围无效。', 416);
        const upstream = await fetchMedia(source, { fetchImpl: network, kind, range, signal: incoming.signal, method: incoming.method });
        const headers = new Headers(CORS);
        for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
          const value = upstream.headers.get(name); if (value) headers.set(name, value);
        }
        if (incoming.method === 'HEAD') { await upstream.body?.cancel().catch(() => {}); return new Response(null, { status: upstream.status, headers }); }
        return new Response(upstream.body, { status: upstream.status, headers });
      }
      return jsonError('本地媒体接口不存在。', 404);
    } catch (error) { return jsonError(error.message || '本地媒体请求失败。', error.status === 403 ? 403 : 502); }
  }
  async function close() {
    closing = true; stopProfileTimer(); access.invalidate(); lifetime.abort(new Error('客户端正在退出。')); for (const controller of transfers) controller.abort();
    python.close(); await Promise.allSettled([manager.shutdown(), video.shutdown(), ...operations]); browser.close();
  }
  function accountChanged() {
    const hadProfilePermission = Boolean(profileExpiry);
    access.invalidate(); stopProfileTimer();
    if (hadProfilePermission || ['discovering', 'downloading', 'waiting'].includes(manager.state.status)) return manager.pause();
  }
  return { accountChanged, request: (action, input) => track(request(action, input)), handleProtocol: incoming => track(handleProtocol(incoming)), close,
    isBusy: () => Boolean(genericTransfers.size || archives.size || video.requests.size || ['discovering', 'downloading', 'waiting'].includes(manager.snapshot().status)) };
}
