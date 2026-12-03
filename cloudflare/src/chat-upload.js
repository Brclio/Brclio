import imageTypes from '../../core/chat-image.cjs';
import {githubInstallationToken} from './github-app.js';
import {json, rateLimit} from './http.js';
import {seal, unseal} from './accounts-crypto.js';

export const chatRepository = 'BrclioData/Brclio-iMessage';
const api = 'https://api.github.com/repos/' + chatRepository;
const {detectImageMime, imageFormats, maxImageBytes} = imageTypes;
const encoder = new TextEncoder();
const prefix = encoder.encode('{"encoding":"base64","content":"');
const suffix = encoder.encode('"}');

function signChatImage(env, owner, image) {
  return seal({typ: 'chat-image', owner, image, exp: Math.floor(Date.now() / 1000) + 86400}, env.SESSION_SECRET);
}

export async function verifyChatImage(env, owner, receipt) {
  const grant = await unseal(receipt, env.SESSION_SECRET);
  if (grant?.typ !== 'chat-image' || grant.owner !== owner) {
    throw rejectUpload('图片上传凭据已过期，请重新上传');
  }
  return grant.image;
}

function rejectUpload(message, status = 400) {
  return Object.assign(new Error(message), {status});
}

function encodeChunk(bytes) {
  if (bytes.toBase64) return encoder.encode(bytes.toBase64());
  // Node 22 and older JS runtimes lack Uint8Array.toBase64.
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return encoder.encode(btoa(binary));
}

async function* blobJSON(reader, size, mime) {
  let seen = 0, carry = new Uint8Array(0);
  const header = new Uint8Array(Math.min(size, 256));
  yield prefix;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (seen < header.length) header.set(value.subarray(0, header.length - seen), seen);
      seen += value.length;
      if (seen > size) throw rejectUpload('图片长度与声明不符', 413);
      if (seen >= header.length && seen - value.length < header.length && detectImageMime(header) !== mime) {
        throw rejectUpload('图片内容与文件类型不符');
      }
      let offset = 0;
      if (carry.length) {
        const count = Math.min(3 - carry.length, value.length);
        const joined = new Uint8Array(carry.length + count);
        joined.set(carry); joined.set(value.subarray(0, count), carry.length);
        if (joined.length < 3) { carry = joined; continue; }
        yield encodeChunk(joined);
        offset = count;
      }
      const end = value.length - (value.length - offset) % 3;
      if (end > offset) yield encodeChunk(value.subarray(offset, end));
      carry = value.slice(end);
    }
    if (seen !== size) throw rejectUpload('图片上传不完整，请重试');
    if (carry.length) yield encodeChunk(carry);
    yield suffix;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function githubBody(reader, size, mime) {
  let failure;
  const parts = blobJSON(reader, size, mime);
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const part = await parts.next();
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      } catch (error) {
        failure = error;
        controller.error(error);
      }
    },
    async cancel() { await reader.cancel().catch(() => {}); await parts.return(); }
  });
  const length = prefix.length + Math.ceil(size / 3) * 4 + suffix.length;
  // workerd derives Content-Length from the stream, ignoring a manually set header.
  if (typeof globalThis.FixedLengthStream === 'function') {
    const fixed = new FixedLengthStream(length);
    const written = stream.pipeTo(fixed.writable);
    written.catch(() => {});
    return {body: fixed.readable, written, failure: () => failure};
  }
  return {body: stream, written: Promise.resolve(), failure: () => failure};
}

export async function handleChatUpload(request, env, session, dependencies = {}) {
  if (new URL(request.url).pathname !== '/api/account/chat/uploads') return json({error: '未知的图片接口'}, 404);
  if (request.method !== 'POST') return json({error: '请使用 POST 上传图片'}, 405, {Allow: 'POST'});
  const mime = request.headers.get('content-type'), sha = request.headers.get('x-brclio-image-sha');
  const size = Number(request.headers.get('x-brclio-image-bytes'));
  const length = request.headers.get('content-length');
  if (!Number.isSafeInteger(size) || size <= 0 || size >= maxImageBytes || (length !== null && Number(length) !== size)) {
    return json({error: '每张图片须小于 100 MB，且不能为空'}, 413);
  }
  if (!request.body || !Object.hasOwn(imageFormats, mime) || !/^[a-f0-9]{40}$/.test(sha || '')) return json({error: '图片格式无效'}, 400);
  let name;
  try { name = decodeURIComponent(request.headers.get('x-brclio-image-name') || ''); } catch {}
  if (!name || Array.from(name).length > 120 || /[\p{Cc}\p{Cf}\\/]/u.test(name)) return json({error: '图片名称无效'}, 400);
  if (!await rateLimit(env, 'ACCOUNT_LIMITER', 'chat-image:' + session.id, 120)) return json({error: '上传过于频繁，请稍后重试'}, 429);
  const fetchImpl = dependencies.chatFetchImpl || dependencies.fetchImpl || fetch;
  const tokenProvider = dependencies.chatTokenProvider || githubInstallationToken;
  let encoded;
  try {
    const token = await tokenProvider(env, chatRepository, fetchImpl);
    const headers = {Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
      'User-Agent': 'Brclio-Chat', 'X-GitHub-Api-Version': '2022-11-28'};
    const repo = await fetchImpl(api, {headers, redirect: 'manual', signal: AbortSignal.timeout(10000)});
    if (!repo.ok) { await repo.body?.cancel(); throw new Error('Repository unavailable'); }
    const meta = await repo.json();
    if (meta.private !== true || meta.full_name?.toLowerCase() !== chatRepository.toLowerCase()) throw new Error('Invalid repository');
    encoded = githubBody(request.body.getReader(), size, mime);
    const response = await fetchImpl(api + '/git/blobs', {
      headers: {...headers, 'Content-Type': 'application/json'}, method: 'POST', body: encoded.body,
      redirect: 'manual', duplex: 'half', signal: AbortSignal.any([request.signal, AbortSignal.timeout(600000)])
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Blob upload failed');
    }
    await encoded.written;
    const result = await response.json();
    if (result.sha !== sha) throw rejectUpload('图片校验失败，请重新上传');
    const receipt = await signChatImage(env, session.id, {sha, size, mime, name});
    return json({userId: session.id, sha, receipt});
  } catch (error) {
    const cause = encoded?.failure() || error;
    if (cause.status === 400 || cause.status === 413) return json({error: cause.message}, cause.status);
    return json({error: '图片未能写入 GitHub，请重试'}, 503);
  }
}
