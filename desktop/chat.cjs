'use strict';

const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { detectImageMime, imageFormats, maxImageBytes: MAX_IMAGE, imagePartBytes } = require('../core/chat-image.cjs');
const { uploadChatImage, gitHash, forEachImagePart } = require('./chat-image-upload.cjs');
const PAGE_SIZE = 100;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const validSeq = value => Number.isSafeInteger(value) && value >= 0;
const badData = () => new Error('聊天数据校验失败，请重试。');

function parseMessage(row) {
  if (!row || !validSeq(row.seq) || row.seq === 0 || !UUID.test(row.id) || typeof row.text !== 'string' ||
      row.text.length > 4000 || typeof row.authorId !== 'string' || typeof row.author !== 'string' ||
      !Number.isFinite(Date.parse(row.createdAt)) || !Array.isArray(row.images) || row.images.length > 8) throw badData();
  const images = row.images.map(image => {
    if (!image || !SHA.test(image.sha) || !Number.isSafeInteger(image.size) || image.size <= 0 ||
        image.size >= MAX_IMAGE || !Object.hasOwn(imageFormats, image.mime) || typeof image.name !== 'string') throw badData();
    if (image.manifest !== undefined && !/^[a-f0-9]{64}$/.test(image.manifest)) throw badData();
    return { sha: image.sha, name: image.name, mime: image.mime, size: image.size,
      ...(image.manifest ? {manifest: image.manifest} : {}) };
  });
  return { seq: row.seq, clientId: row.id, text: row.text, createdAt: row.createdAt,
    author: { id: row.authorId, name: row.author }, images };
}

// The account service grants access to an immutable file in this repository.
// Never send native account headers or browser cookies to the download origin.
async function download(fetch, rawUrl, limit, signal, range) {
  const url = new URL(rawUrl);
  if (url.origin !== 'https://raw.githubusercontent.com' || url.username || url.password ||
      !/^\/BrclioData\/Brclio-iMessage\/[a-f0-9]{40}\//i.test(url.pathname)) throw badData();
  let headers, contentRange;
  if (range !== undefined) {
    if (!range || !validSeq(range.start) || !validSeq(range.end) || !validSeq(range.total) ||
        range.total > MAX_PAGE_BYTES || range.end >= range.total || range.end - range.start + 1 !== limit) throw badData();
    headers = { Range: 'bytes=' + range.start + '-' + range.end, 'Accept-Encoding': 'identity' };
    contentRange = 'bytes ' + range.start + '-' + range.end + '/' + range.total;
  }
  const response = await fetch(url.href, {
    headers, credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
  });
  const wrongRange = range && (response.status !== 206 || response.headers.get('content-range') !== contentRange ||
    ![null, 'identity'].includes(response.headers.get('content-encoding')));
  if (wrongRange || !response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {});
    const error = new Error('GitHub 文件暂时无法读取，请重试。');
    error.status = response.status;
    throw error;
  }
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw badData();
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, size);
  } finally { await reader.cancel().catch(() => {}); }
}

function verifyParts(descriptor, image) {
  const {parts} = descriptor;
  if (image.size <= imagePartBytes || !Array.isArray(parts) || parts.length !== Math.ceil(image.size / imagePartBytes)) throw badData();
  if (parts.some((part, index) => !part || !SHA.test(part.sha) ||
      part.size !== Math.min(imagePartBytes, image.size - index * imagePartBytes))) throw badData();
  const canonical = JSON.stringify([1, image.sha, image.size, imagePartBytes, parts.map(part => part.sha)]);
  if (descriptor.manifest !== image.manifest || crypto.createHash('sha256').update(canonical).digest('hex') !== image.manifest) throw badData();
  return parts;
}

async function cachedBytes(directory, item) {
  let bytes;
  try { bytes = await fs.readFile(path.join(directory, item.sha)); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return bytes.length === item.size && gitHash(bytes) === item.sha ? bytes : null;
}

async function fetchAndCacheImage({ownerDir, ownerId, image, session, fetch, signal}) {
  const cached = await cachedBytes(ownerDir, image);
  if (cached) return cached;
  const target = '/api/account/chat/images/' + image.sha + (image.manifest ? '?manifest=' + image.manifest : '');
  async function describe() {
    const descriptor = await session.request(target, undefined, signal);
    if (descriptor.userId !== ownerId || descriptor.sha !== image.sha || descriptor.size !== image.size) throw badData();
    return descriptor;
  }
  let bytes, partialDir;
  if (!image.manifest) {
    const file = await describe();
    bytes = await download(fetch, file.url, image.size, signal);
  } else {
    partialDir = path.join(ownerDir, 'partial-images', image.manifest);
    await fs.mkdir(partialDir, {recursive: true, mode: 0o700});
    const grant = () => describe().then(descriptor => verifyParts(descriptor, image));
    let current = grant();
    const parts = await current;
    bytes = Buffer.allocUnsafe(image.size);
    await forEachImagePart(parts.length, async index => {
      const expected = parts[index];
      let chunk = await cachedBytes(partialDir, expected);
      if (!chunk) {
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted();
          const issued = current;
          const part = (await issued)[index];
          try { chunk = await download(fetch, part.url, part.size, signal); break; }
          catch (error) {
            signal.throwIfAborted();
            if (attempt >= 2) throw error;
            if ([401, 403, 404, 410].includes(error.status)) {
              // Other parts in this batch can hit expiry at the same time.
              if (issued === current) current = grant();
            } else if ([500, 502, 503, 504].includes(error.status) || error instanceof TypeError ||
                error.name === 'TimeoutError' || /^net::ERR_/.test(error.message)) {
              await delay(500 * (attempt + 1), undefined, {signal});
            } else throw error;
          }
        }
        if (chunk.length !== expected.size || gitHash(chunk) !== expected.sha) throw badData();
        await saveImage(partialDir, expected.sha, chunk);
      }
      chunk.copy(bytes, index * imagePartBytes);
    });
  }
  if (bytes.length !== image.size || gitHash(bytes) !== image.sha || detectImageMime(bytes.subarray(0, 256)) !== image.mime) throw badData();
  await session.assertCurrent();
  signal.throwIfAborted();
  await saveImage(ownerDir, image.sha, bytes);
  if (partialDir) await fs.rm(partialDir, {recursive: true, force: true}).catch(() => {});
  return bytes;
}

function openDatabase(directory) {
  const db = new DatabaseSync(path.join(directory, 'chat.sqlite'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_state (id INTEGER PRIMARY KEY CHECK (id=1), cursor INTEGER, synced_at TEXT);
    INSERT OR IGNORE INTO sync_state (id) VALUES (1);
  `);
  return db;
}

function storeMessages(db, messages, cursor, finishedAt) {
  db.exec('BEGIN');
  try {
    const insert = db.prepare('INSERT INTO messages(seq,payload) VALUES(?,?) ON CONFLICT(seq) DO UPDATE SET payload=excluded.payload');
    for (const message of messages) insert.run(message.seq, JSON.stringify(message));
    if (cursor !== undefined) {
      db.prepare('UPDATE sync_state SET cursor=?, synced_at=coalesce(?,synced_at) WHERE id=1').run(cursor, finishedAt ?? null);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function history(db, before = Number.MAX_SAFE_INTEGER) {
  const rows = db.prepare('SELECT payload FROM messages WHERE seq < ? ORDER BY seq DESC LIMIT ?').all(before, PAGE_SIZE + 1);
  const { synced_at: lastSyncedAt } = db.prepare('SELECT synced_at FROM sync_state WHERE id=1').get();
  return { messages: rows.slice(0, PAGE_SIZE).reverse().map(row => JSON.parse(row.payload)),
    hasOlder: rows.length > PAGE_SIZE, lastSyncedAt };
}

async function saveImage(directory, sha, bytes) {
  const destination = path.join(directory, sha);
  const temp = destination + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, destination);
  } finally { await fs.rm(temp, { force: true }); }
}

function createChatService({ directory, getSession, fetch = globalThis.fetch,
  uploadImage = uploadChatImage }) {
  const syncing = new Map(), imageDownloads = new Map();
  const controllers = new Set();

  async function synchronize(db, session, ownerId, signal) {
    let { cursor } = db.prepare('SELECT cursor FROM sync_state WHERE id=1').get();
    let until;
    do {
      let target = '/api/account/chat/sync';
      if (cursor !== null) target += '?after=' + cursor;
      if (until !== undefined) target += '&until=' + until;
      const batch = await session.request(target, undefined, signal);
      if (batch.userId !== ownerId || !validSeq(batch.after) || !validSeq(batch.until) || !validSeq(batch.through) ||
          (cursor !== null && batch.after !== cursor) || (until !== undefined && until !== batch.until) ||
          batch.through < batch.after || batch.through > batch.until || !Array.isArray(batch.pages) ||
          batch.more !== (batch.through < batch.until)) throw badData();
      until = batch.until;
      let end = batch.after;
      for (const page of batch.pages) {
        if (page.first !== end + 1 || !validSeq(page.last) || page.last < page.first || page.last > batch.through) throw badData();
        if (!SHA.test(page.sha) || !Number.isSafeInteger(page.size) || page.size <= 0 || page.size > MAX_PAGE_BYTES) throw badData();
        const bytes = await download(fetch, page.url, page.size, signal, page.range);
        if (bytes.length !== page.size || gitHash(bytes) !== page.sha) throw badData();
        let rows;
        if (page.range) {
          rows = JSON.parse('[' + bytes.toString('utf8') + ']');
        } else {
          const data = JSON.parse(bytes.toString('utf8'));
          if (data.version !== 1 || !Array.isArray(data.messages)) throw badData();
          rows = data.messages.filter(m => m.seq >= page.first && m.seq <= page.last);
        }
        const messages = rows.map(parseMessage);
        if (messages.length !== page.last - page.first + 1 || messages.some((m, i) => m.seq !== page.first + i)) throw badData();
        await session.assertCurrent();
        signal.throwIfAborted();
        storeMessages(db, messages, page.last);
        end = page.last;
      }
      if (end !== batch.through || (batch.more && end === batch.after)) throw badData();
      cursor = end;
    } while (cursor < until);
    await session.assertCurrent();
    signal.throwIfAborted();
    storeMessages(db, [], cursor, new Date().toISOString());
  }

  async function request(action, input = {}) {
    const ownerId = input.ownerId;
    if (typeof ownerId !== 'string' || !ownerId || ownerId.length > 128) throw new Error('请先登录 Brclio 账号。');
    const session = await getSession(ownerId);
    const ownerDir = path.join(directory, 'chat', crypto.createHash('sha256').update(ownerId).digest('hex'));
    await fs.mkdir(ownerDir, { recursive: true, mode: 0o700 });
    const db = openDatabase(ownerDir);
    const controller = new AbortController();
    const { signal } = controller;
    controllers.add(controller);
    try {
      let result;
      if (action === 'open' || action === 'refresh') {
        if (action === 'refresh' || !db.prepare('SELECT synced_at FROM sync_state WHERE id=1').get().synced_at) {
          let sync = syncing.get(ownerId);
          if (!sync) {
            sync = synchronize(db, session, ownerId, signal);
            syncing.set(ownerId, sync);
            try { await sync; } finally { if (syncing.get(ownerId) === sync) syncing.delete(ownerId); }
          } else { await sync; }
        }
        result = history(db);
      } else if (action === 'older' && validSeq(input.before)) {
        result = history(db, input.before);
      } else if (action === 'upload') {
        const { bytes, mime, name } = input;
        if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength >= MAX_IMAGE) throw new Error('每张图片必须小于 100 MB。');
        const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const receipt = await uploadImage({ bytes: buffer, mime, name, ownerId, signal,
          request: (target, body, headers) => session.request(target, body, signal, headers) });
        await saveImage(ownerDir, gitHash(buffer), buffer);
        result = { receipt };
      } else if (action === 'send') {
        const { clientId, text, images = [] } = input;
        if (!UUID.test(clientId) || typeof text !== 'string' || text.length > 4000 || !Array.isArray(images) || images.length > 8 ||
            images.some(r => typeof r !== 'string') || (!text.trim() && !images.length)) throw new Error('聊天消息格式无效。');
        const sent = await session.request('/api/account/chat/messages', { expectedUserId: ownerId, requestId: clientId, text, images }, signal);
        const message = parseMessage(sent.message);
        if (sent.userId !== ownerId || message.clientId !== clientId || message.author.id !== ownerId) throw badData();
        storeMessages(db, [message]); // Own sends may jump past unread messages. Only refresh advances the cursor.
        result = { message };
      } else if (action === 'image' && validSeq(input.seq) && Number.isSafeInteger(input.index)) {
        const row = db.prepare('SELECT payload FROM messages WHERE seq=?').get(input.seq);
        const image = row && JSON.parse(row.payload).images[input.index];
        if (!image || !SHA.test(image.sha)) throw new Error('图片记录不存在。');
        const key = JSON.stringify([ownerId, image.sha, image.manifest]);
        let pending = imageDownloads.get(key);
        if (!pending) {
          pending = fetchAndCacheImage({ownerDir, ownerId, image, session, fetch, signal});
          imageDownloads.set(key, pending);
        }
        try { result = { mime: image.mime, bytes: await pending }; }
        finally { if (imageDownloads.get(key) === pending) imageDownloads.delete(key); }
      } else throw new Error('聊天操作无效。');
      await session.assertCurrent();
      signal.throwIfAborted();
      return result;
    } finally { controllers.delete(controller); db.close(); }
  }
  return { request, cancel() { for (const controller of controllers) controller.abort(); syncing.clear(); imageDownloads.clear(); } };
}

module.exports = { createChatService };
