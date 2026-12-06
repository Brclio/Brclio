import {createPrivateRecordStore} from './account-store.js';
import {digest} from './accounts-crypto.js';
import {uuidPattern} from './feedback-store.js';
import {json, rateLimit, readJSON} from './http.js';
import imageTypes from '../../core/chat-image.cjs';
import {chatImageManifest, chatRepository as repository, handleChatUpload, verifyChatImage} from './chat-upload.js';

export const chatPrefix = '/api/account/chat';
const root = 'rooms/general/v1';
const headPath = root + '/head.json';
const pageSize = 32, maxPagesPerSync = 8, week = 7 * 86400000;
const shaPattern = /^[0-9a-f]{40}$/;
const pageNumber = seq => Math.floor((seq - 1) / pageSize);
const pageDir = n => root + '/pages/' + Math.floor(n / 128);
const pagePath = n => pageDir(n) + '/' + n + '.json';
const receiptPath = id => root + '/receipts/' + id.slice(0, 2) + '/' + id.slice(2, 4) + '/' + id + '.json';
const thumbnailDir = id => root + '/thumbnails/' + id.slice(0, 2) + '/' + id.slice(2, 4) + '/' + id;
const thumbnailPath = (id, index) => thumbnailDir(id) + '/' + index + '.jpg';
const imageDir = sha => root + '/images/' + sha.slice(0, 2) + '/' + sha.slice(2, 4) + '/' + sha;
const imagePath = sha => imageDir(sha) + '/original';
const manifestPattern = /^[0-9a-f]{64}$/;
const maxThumbnailBytes = 64 * 1024;
const {imagePartBytes, maxImageBytes} = imageTypes;
const chunkDir = manifest => root + '/chunks/' + manifest.slice(0, 2) + '/' + manifest.slice(2, 4) + '/' + manifest;
const chunkPath = (manifest, index, sha) => chunkDir(manifest) + '/' + String(index).padStart(2, '0') + '-' + sha;

function validChunkPath(path, sha) {
  const parts = /\/([a-f0-9]{64})\/(\d{2})-([a-f0-9]{40})$/.exec(path);
  return parts && parts[3] === sha && Number(parts[2]) < Math.ceil(maxImageBytes / imagePartBytes) &&
    path === chunkPath(parts[1], Number(parts[2]), sha);
}

function validThumbnailDir(directory) {
  const id = directory.slice(-36);
  return uuidPattern.test(id) && directory === thumbnailDir(id);
}

class ChatError extends Error {
  constructor(message, status = 400, code) { super(message); this.status = status; this.code = code; }
}

export function createChatStore(env, fetchImpl, tokenProvider) {
  return createPrivateRecordStore(env, {
    repo: repository, manifestPath: headPath, cacheMetadata: false, maxAttempts: 3,
    commitMessage: 'Publish Brclio chat message',
    validatePath(path) {
      if (path === headPath) return;
      const page = path.match(/\/(\d+)\.json$/);
      if (page && Number.isSafeInteger(Number(page[1])) && path === pagePath(Number(page[1]))) return;
      const receipt = path.match(/\/([0-9a-f-]{36})\.json$/);
      if (receipt && uuidPattern.test(receipt[1]) && path === receiptPath(receipt[1])) return;
      throw new Error('Invalid chat record path');
    },
    verifiedBlobPath: (path, sha) => shaPattern.test(sha) && (path === imagePath(sha) || validChunkPath(path, sha) ||
      (/\/[0-7]\.jpg$/.test(path) && validThumbnailDir(path.slice(0, path.lastIndexOf('/'))))),
    downloadDirectory(directory) {
      if (validThumbnailDir(directory)) return true;
      const manifest = directory.slice(-64);
      if (manifestPattern.test(manifest) && directory === chunkDir(manifest)) return true;
      const image = directory.slice(-40);
      if (shaPattern.test(image) && directory === imageDir(image)) return true;
      return /^rooms\/general\/v1\/pages\/(?:0|[1-9]\d{0,12})$/.test(directory);
    }
  }, fetchImpl, tokenProvider);
}

function roomHead(value) {
  if (value === null) return {version: 1, count: 0, lastAt: '', days: []};
  if (value.version !== 1 || !Number.isSafeInteger(value.count) || value.count < 1 ||
      !Number.isFinite(Date.parse(value.lastAt)) || !Array.isArray(value.days) || value.days.length > 8 || !value.days.length) throw new Error('Invalid room head');
  return value;
}
async function readPage(state, n) {
  const page = await state.read(pagePath(n));
  if (page?.version !== 1 || !Array.isArray(page.messages) || !page.messages.length || page.messages.length > pageSize ||
      page.messages.some((row, index) => row.seq !== n * pageSize + index + 1 || typeof row.createdAt !== 'string')) throw new Error('Missing chat history');
  return page;
}
function displayName(profile) {
  for (const name of [profile.nickname, profile.username]) {
    if (typeof name === 'string' && name.trim() && name.length <= 80 &&
        !/[\p{Cc}\p{Zl}\p{Zp}\ud800-\udfff]/u.test(name) && !name.normalize('NFKC').includes('@')) return name.trim();
  }
  return 'Brclio 用户';
}

async function publish(store, env, session, input, verify) {
  const id = input.requestId, text = input.text ?? '', receipts = input.images ?? [];
  if (typeof id !== 'string' || !uuidPattern.test(id) || typeof text !== 'string' || text.length > 4000 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(text) ||
      !Array.isArray(receipts) || receipts.length > 8 || (!text.trim() && !receipts.length)) throw new ChatError('请输入消息，单条最多 4000 字、8 张图片');
  const thumbnails = input.thumbnails;
  if (thumbnails !== undefined && (!Array.isArray(thumbnails) || thumbnails.length !== receipts.length ||
      thumbnails.some(receipt => receipt !== null && (typeof receipt !== 'string' || !receipt)))) throw new ChatError('缩略图须与原图一一对应');
  const signature = await digest(JSON.stringify([text, receipts]));
  async function uploadedImage(receipt) {
    try { return await verify(env, session.id, receipt); }
    catch (error) {
      if (error.status >= 400 && error.status < 500) throw new ChatError('图片上传凭据无效或已过期，请重新上传', error.status, 'CHAT_IMAGE_RECEIPT_INVALID');
      throw error;
    }
  }
  let verification;
  function verifiedImages() {
    // All CAS attempts reuse this verification, and a replay of a committed
    // request succeeds even after its original image receipt has expired.
    return verification ||= Promise.all(receipts.map(async receipt => {
      const image = await uploadedImage(receipt);
      if (!image || !shaPattern.test(image.sha) || !Number.isInteger(image.size) || image.size <= 0 || image.size >= 100000000 ||
          typeof image.mime !== 'string' || !image.mime.startsWith('image/') || typeof image.name !== 'string') throw new ChatError('图片上传凭据无效，请重新上传', 400, 'CHAT_IMAGE_RECEIPT_INVALID');
      const metadata = {sha: image.sha, size: image.size, mime: image.mime, name: image.name};
      if (image.parts === undefined && image.manifest === undefined) return {metadata};
      if (!Array.isArray(image.parts) || image.parts.length !== Math.ceil(image.size / imagePartBytes) ||
          image.parts.length < 2 || image.parts.some(sha => !shaPattern.test(sha)) ||
          image.manifest !== await chatImageManifest(image.sha, image.size, image.parts)) throw new ChatError('图片分片凭据无效', 400, 'CHAT_IMAGE_RECEIPT_INVALID');
      return {metadata: {...metadata, manifest: image.manifest}, parts: image.parts};
    }));
  }
  let thumbnailVerification;
  function verifiedThumbnails() {
    return thumbnailVerification ||= Promise.all((thumbnails ?? []).map(async receipt => {
      if (receipt === null) return null;
      const image = await uploadedImage(receipt);
      if (!image || image.mime !== 'image/jpeg' || !shaPattern.test(image.sha) ||
          !Number.isSafeInteger(image.size) || image.size <= 0 || image.size > maxThumbnailBytes ||
          image.parts !== undefined || image.manifest !== undefined) throw new ChatError('缩略图须为不超过 64 KiB 的 JPEG 图片', 400, 'CHAT_IMAGE_RECEIPT_INVALID');
      return image.sha;
    }));
  }
  return store.transaction(async tx => {
    const receipt = await tx.read(receiptPath(id));
    if (receipt) {
      const page = await readPage(tx, pageNumber(receipt.seq));
      const message = page.messages[(receipt.seq - 1) % pageSize];
      if (!message || message.id !== id) throw new Error('Invalid receipt');
      if (message.authorId !== session.id || message.text !== text.trim() ||
          (receipt.signature !== signature && JSON.stringify(message.images) !== JSON.stringify((await verifiedImages()).map(item => item.metadata)))) throw new ChatError('消息编号已使用', 409);
      return message;
    }
    const [verified, previews] = await Promise.all([verifiedImages(), verifiedThumbnails()]);
    const images = verified.map(item => item.metadata);
    const head = roomHead(await tx.read(headPath)), seq = head.count + 1, n = pageNumber(seq);
    const page = seq % pageSize === 1 ? {version: 1, messages: []} : await readPage(tx, n);
    if (page.messages.length !== (seq - 1) % pageSize) throw new Error('Invalid chat page');
    const createdAt = new Date(Math.max(Date.now(), head.lastAt ? Date.parse(head.lastAt) : 0)).toISOString();
    const message = {seq, id, createdAt, authorId: session.id, author: displayName(session.profile), text: text.trim(), images};
    // Each chunk directory itself is the ordered immutable manifest: numbered
    // filenames contain their expected blob IDs. Link all parts in one Git tree
    // update, with no per-part network reads even for 8 x 25 parts.
    for (const {metadata, parts} of verified) {
      if (parts) parts.forEach((sha, index) => tx.linkVerifiedBlob(chunkPath(metadata.manifest, index, sha), sha));
      else tx.linkVerifiedBlob(imagePath(metadata.sha), metadata.sha);
    }
    // Message IDs and slots are immutable even when multiple posts share the same original image.
    previews.forEach((sha, index) => {
      if (sha) tx.linkVerifiedBlob(thumbnailPath(id, index), sha);
    });
    const day = createdAt.slice(0, 10);
    const oldestDay = new Date(Date.parse(createdAt) - week).toISOString().slice(0, 10);
    const days = head.days.filter(entry => entry.day >= oldestDay);
    if (days.at(-1)?.day !== day) days.push({day, first: seq});
    page.messages.push(message);
    tx.write(pagePath(n), page);
    tx.write(headPath, {version: 1, count: seq, lastAt: createdAt, days});
    tx.write(receiptPath(id), {version: 1, seq, signature});
    return message;
  });
}

// Search only the UTC date that straddles the rolling 168-hour boundary.
// The day index stays bounded at eight entries regardless of room age.
async function initialCursor(state, head, cutoff) {
  if (!head.count || head.lastAt < cutoff) return head.count;
  const day = cutoff.slice(0, 10);
  const index = head.days.findIndex(entry => entry.day >= day);
  if (index < 0) throw new Error('Missing chat day index');
  const start = head.days[index];
  if (start.day > day) return start.first - 1;
  const dayEnd = (head.days[index + 1]?.first ?? head.count + 1) - 1;
  let low = pageNumber(start.first), high = pageNumber(dayEnd);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((await readPage(state, middle)).messages.at(-1).createdAt < cutoff) low = middle + 1;
    else high = middle;
  }
  const first = (await readPage(state, low)).messages.find(row => row.seq >= start.first && row.seq <= dayEnd && row.createdAt >= cutoff);
  return first ? first.seq - 1 : dayEnd;
}

function cursor(params, name) {
  const values = params.getAll(name);
  if (!values.length) return null;
  if (values.length !== 1 || !/^(?:0|[1-9]\d*)$/.test(values[0]) || !Number.isSafeInteger(Number(values[0]))) throw new ChatError('同步位置无效');
  return Number(values[0]);
}

function downloadFile(entries, path, head) {
  const entry = entries.find(file => file.path === path && file.type === 'file');
  if (!entry) return null;
  const url = new URL(entry.download_url);
  const expected = '/' + repository + '/' + head + '/' + path;
  if (url.origin !== 'https://raw.githubusercontent.com' || url.username || url.password ||
      url.pathname.toLowerCase() !== expected.toLowerCase() || !shaPattern.test(entry.sha) || !Number.isSafeInteger(entry.size)) throw new Error('Invalid GitHub download');
  return {url: url.href, sha: entry.sha, size: entry.size};
}

const encoder = new TextEncoder();

async function gitBlobHash(bytes) {
  const header = encoder.encode('blob ' + bytes.length + '\0');
  const content = new Uint8Array(header.length + bytes.length);
  content.set(header);
  content.set(bytes, header.length);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', content));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

// A page that straddles the initial seven-day cutoff must not disclose older
// rows even in transit. This range contains just the allowed JSON objects.
// Pin the serializer against the real Git blob before handing out any offset.
async function initialPageFragment(state, n, file, first, last) {
  const page = await readPage(state, n);
  const source = JSON.stringify(page, null, 2) + '\n';
  const bytes = encoder.encode(source);
  if (bytes.length !== file.size || await gitBlobHash(bytes) !== file.sha) throw new Error('Invalid chat page serialization');
  // Each message is one array element indented by four spaces. Nested image
  // objects are indented further, and newlines inside message text are escaped.
  const starts = [...source.matchAll(/^    \{/gm)];
  const ends = [...source.matchAll(/^    \}/gm)];
  if (starts.length !== page.messages.length || ends.length !== starts.length) throw new Error('Invalid chat page layout');
  const from = starts[(first - 1) % pageSize].index;
  const to = ends[(last - 1) % pageSize].index + '    }'.length;
  const start = encoder.encode(source.slice(0, from)).length;
  const fragment = encoder.encode(source.slice(from, to));
  return {url: file.url, size: fragment.length, sha: await gitBlobHash(fragment),
    range: {start, end: start + fragment.length - 1, total: bytes.length}};
}

async function sync(store, params) {
  const provided = cursor(params, 'after'), target = cursor(params, 'until');
  if ([...params.keys()].some(key => key !== 'after' && key !== 'until') || (provided === null && target !== null)) throw new ChatError('同步参数无效');
  const state = await store.snapshot(), head = roomHead(await state.read(headPath));
  const cutoff = provided === null ? new Date(Date.now() - week).toISOString() : null;
  const after = provided ?? await initialCursor(state, head, cutoff);
  const until = target ?? head.count;
  if (after > until || until > head.count) throw new ChatError('本地同步位置与聊天室不一致', 409);
  const firstPage = pageNumber(after + 1);
  const through = Math.min(until, (firstPage + maxPagesPerSync) * pageSize);
  const directories = new Map(), pages = [];
  for (let n = firstPage; n <= pageNumber(through); n++) {
    if (after === through) break;
    const dir = pageDir(n);
    if (!directories.has(dir)) directories.set(dir, await state.listDownloadFiles(dir));
    const file = downloadFile(directories.get(dir), pagePath(n), state.head);
    if (!file) throw new Error('Missing chat download');
    const first = Math.max(after + 1, n * pageSize + 1), last = Math.min(through, (n + 1) * pageSize);
    const initialPartial = provided === null && n === firstPage && (first - 1) % pageSize !== 0;
    const download = initialPartial ? await initialPageFragment(state, n, file, first, last) : file;
    pages.push({...download, first, last});
  }
  return {after, until, through, more: through < until, cutoff, pages};
}

async function chunkDownloads(state, sha, manifest) {
  const directory = chunkDir(manifest), entries = await state.listDownloadFiles(directory);
  if (!entries.length) throw new ChatError('未找到图片', 404);
  if (entries.length < 2 || entries.length > Math.ceil(maxImageBytes / imagePartBytes)) throw new Error('Invalid archived image parts');
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const parts = entries.map((entry, index) => {
    if (entry.path !== chunkPath(manifest, index, entry.sha)) throw new Error('Invalid archived image path');
    const file = downloadFile([entry], entry.path, state.head);
    if (!file || file.size <= 0 || file.size > imagePartBytes || (index < entries.length - 1 && file.size !== imagePartBytes)) throw new Error('Invalid archived image size');
    return file;
  });
  const size = parts.reduce((sum, file) => sum + file.size, 0);
  if (size >= maxImageBytes || await chatImageManifest(sha, size, parts.map(file => file.sha)) !== manifest) throw new ChatError('未找到图片', 404);
  return {sha, size, manifest, parts};
}

export async function handleChat(request, env, session, dependencies = {}) {
  const url = new URL(request.url), suffix = url.pathname.slice(chatPrefix.length);
  try {
    if (suffix === '/uploads' || suffix.startsWith('/uploads/')) return await handleChatUpload(request, env, session, dependencies);
    const image = /^\/images\/([a-f0-9]{40})$/.exec(suffix);
    const thumbnail = /^\/thumbnails\/([0-9a-f-]{36})\/([0-7])$/.exec(suffix);
    if (suffix !== '/messages' && suffix !== '/sync' && !image && !(thumbnail && uuidPattern.test(thumbnail[1]))) throw new ChatError('未找到聊天室接口', 404);
    const method = suffix === '/messages' ? 'POST' : 'GET';
    if (request.method !== method) return json({error: '不支持的请求方法'}, 405, {Allow: method});
    const store = dependencies.chatStore || createChatStore(env, dependencies.chatFetchImpl || dependencies.fetchImpl);
    if (suffix === '/sync') return json({userId: session.id, ...await sync(store, url.searchParams)});
    if (thumbnail) {
      if (url.search) throw new ChatError('缩略图参数无效');
      const [, id, index] = thumbnail, state = await store.snapshot();
      const entries = await state.listDownloadFiles(thumbnailDir(id));
      const file = downloadFile(entries, thumbnailPath(id, index), state.head);
      if (!file) throw new ChatError('未找到缩略图', 404);
      if (file.size <= 0 || file.size > maxThumbnailBytes) throw new Error('Invalid archived thumbnail');
      return json({userId: session.id, ...file});
    }
    if (image) {
      const params = [...url.searchParams.keys()];
      const manifest = url.searchParams.get('manifest');
      if (params.length && (params.length !== 1 || params[0] !== 'manifest' || !manifestPattern.test(manifest))) throw new ChatError('图片参数无效');
      const sha = image[1], state = await store.snapshot();
      if (manifest) return json({userId: session.id, ...await chunkDownloads(state, sha, manifest)});
      const file = downloadFile(await state.listDownloadFiles(imageDir(sha)), imagePath(sha), state.head);
      if (!file) throw new ChatError('未找到图片', 404);
      if (file.sha !== sha || file.size <= 0 || file.size >= 100000000) throw new Error('Invalid archived image');
      return json({userId: session.id, ...file});
    }
    if (url.search) throw new ChatError('请求参数无效');
    let body;
    try { body = await readJSON(request, 98304); }
    catch (error) { throw new ChatError('请求格式或大小无效', error instanceof RangeError ? 413 : 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ChatError('请求格式无效');
    if (body.expectedUserId !== session.id) throw new ChatError('账号已切换，请重新进入聊天室', 409);
    if (!await rateLimit(env, 'ACCOUNT_AUTH_LIMITER', 'chat:' + session.id, 10)) return json({error: '发送过于频繁，请稍后重试'}, 429, {'Retry-After': '60'});
    return json({userId: session.id, message: await publish(store, env, session, body, dependencies.verifyChatImage || verifyChatImage)});
  } catch (error) {
    if (error instanceof ChatError) return json({error: error.message, code: error.code}, error.status);
    return json({error: '聊天室暂不可用，请稍后重试'}, 503);
  }
}
