const {createHash} = require('node:crypto');
const {maxImageBytes, detectImageMime, imageFormats} = require('../core/chat-image.cjs');

async function uploadChatImage({bytes, name, mime, request, signal}) {
  signal?.throwIfAborted();
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length >= maxImageBytes) throw new Error('每张图片须小于 100 MB，且不能为空。');
  const type = detectImageMime(bytes.subarray(0, 256));
  if (!type || (mime && type !== mime)) throw new Error('请选择 PNG、JPEG、GIF、WebP 或 AVIF 图片。');
  const filename = (name || '').split(/[\\/]/u).at(-1).replace(/[\p{Cc}\p{Cf}\ud800-\udfff]/gu, '').trim();
  const safeName = Array.from(filename).slice(0, 120).join('') || '图片.' + imageFormats[type];
  const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  const result = await request('/api/account/chat/uploads', bytes, {
    'Content-Type': type, 'X-Brclio-Image-Bytes': String(bytes.length),
    'X-Brclio-Image-Name': encodeURIComponent(safeName), 'X-Brclio-Image-Sha': sha
  });
  if (result.sha !== sha || typeof result.receipt !== 'string' || !result.receipt) throw new Error('图片上传未确认，请重试。');
  return result.receipt;
}

module.exports = {uploadChatImage};
