'use strict';

const {createHash} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {maxImageBytes, imagePartBytes, detectImageMime, imageFormats} = require('../core/chat-image.cjs');

function gitHash(bytes) {
  return createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

// Two concurrent requests bound memory and leave capacity for other account operations.
async function forEachImagePart(count, operation) {
  for (let i = 0; i < count; i += 2) {
    const batch = [operation(i)];
    if (i + 1 < count) batch.push(operation(i + 1));
    const results = await Promise.allSettled(batch);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}

function checkedReceipt(result, sha) {
  if (result.sha !== sha || typeof result.receipt !== 'string' || !result.receipt) throw new Error('图片上传未确认，请重试。');
  return result.receipt;
}

async function uploadChatImage({bytes, name, mime, ownerId, request, signal}) {
  signal?.throwIfAborted();
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length >= maxImageBytes) throw new Error('每张图片须小于 100 MB，且不能为空。');
  const type = detectImageMime(bytes.subarray(0, 256));
  if (!type || (mime && type !== mime)) throw new Error('请选择 PNG、JPEG、GIF、WebP 或 AVIF 图片。');
  const filename = (name || '').split(/[\\/]/u).at(-1).replace(/[\p{Cc}\p{Cf}\ud800-\udfff]/gu, '').trim();
  const safeName = Array.from(filename).slice(0, 120).join('') || '图片.' + imageFormats[type];
  const sha = gitHash(bytes);
  const headers = {'Content-Type': type, 'X-Brclio-Image-Bytes': String(bytes.length),
    'X-Brclio-Image-Name': encodeURIComponent(safeName), 'X-Brclio-Image-Sha': sha};
  const path = '/api/account/chat/uploads';
  if (bytes.length <= imagePartBytes) return checkedReceipt(await request(path, bytes, headers), sha);

  const receipts = new Array(Math.ceil(bytes.length / imagePartBytes));
  await forEachImagePart(receipts.length, async index => {
    signal?.throwIfAborted();
    const part = bytes.subarray(index * imagePartBytes, (index + 1) * imagePartBytes);
    const partSha = gitHash(part);
    const partHeaders = {...headers, 'X-Brclio-Part-Index': String(index), 'X-Brclio-Part-Sha': partSha};
    let result;
    try { result = await request(path + '/parts', part, partHeaders); }
    catch (error) {
      if (![502, 503, 504].includes(error.status)) throw error;
      await delay(1000, undefined, {signal});
      result = await request(path + '/parts', part, partHeaders);
    }
    receipts[index] = checkedReceipt(result, partSha);
  });
  return checkedReceipt(await request(path + '/complete', {expectedUserId: ownerId, receipts}), sha);
}

module.exports = {uploadChatImage, gitHash, forEachImagePart};
