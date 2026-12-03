// Server-only adapter for the brclio-v1 payment protocol.
export const paymentOrigin = 'https://pay.bornforthis.cn';
export const paymentClientId = 'brclio';
export const paymentIdPattern = /^pay_[a-f0-9]{32}$/;
export const businessIdPattern = /^br_[A-Za-z0-9_-]{43}$/;
export const validAmount = value => typeof value === 'string' && /^(?:0|[1-9]\d{0,5})\.\d{2}$/.test(value) && value !== '0.00';
export const supportedChannels = {alipay: ['page', 'wap'], wechat: ['native']};
const utf8 = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');

export class PaymentError extends Error {
  constructor(code, message, status, order = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.order = order;
  }
}
export const disabled = order => new PaymentError('PAYMENTS_DISABLED', '在线收款尚未开放', 503, order);
export const unavailable = order => new PaymentError('PAYMENT_UNAVAILABLE', '支付服务暂时不可用，请稍后查询原订单', 503, order);
async function key(secret, usage) {
  if (typeof secret !== 'string' || secret.length < 32) throw unavailable();
  return crypto.subtle.importKey('raw', utf8.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, [usage]);
}

export function createPaymentClient(env, fetchPayment = fetch) {
  async function call(method, path, payload) {
    if (env.BRCLIO_PAY_CLIENT_ID !== paymentClientId) throw unavailable();
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = hex(crypto.getRandomValues(new Uint8Array(24)));
    const checksum = hex(await crypto.subtle.digest('SHA-256', utf8.encode(body)));
    const signature = hex(await crypto.subtle.sign('HMAC', await key(env.BRCLIO_PAY_API_SECRET, 'sign'),
      utf8.encode([method, path, timestamp, nonce, checksum].join('\n'))));
    const response = await fetchPayment(paymentOrigin + path, {method, redirect: 'manual', cache: 'no-store',
      signal: AbortSignal.timeout(30000), headers: {'Content-Type': 'application/json', 'X-Brclio-Client': paymentClientId,
        'X-Brclio-Timestamp': timestamp, 'X-Brclio-Nonce': nonce, 'X-Brclio-Signature': signature}, ...(body ? {body} : {})});
    const result = await response.json();
    if (!response.ok) {
      if (result?.error?.code === 'PAYMENTS_DISABLED') throw disabled();
      throw unavailable();
    }
    return result;
  }
  return {
    catalog: () => call('GET', '/api/v1/catalog'),
    create: order => call('POST', '/api/v1/orders', {
      productOrderId: order.id, sku: order.quotedSku, provider: order.provider,
      returnUrl: 'https://tools.brclio.com/account?order=' + order.id
    }),
    get(id) {
      if (!paymentIdPattern.test(id)) throw unavailable();
      return call('GET', '/api/v1/orders/' + id);
    }
  };
}
export async function readPaymentEvent(request, env) {
  if (env.BRCLIO_PAY_CLIENT_ID !== paymentClientId) throw unavailable();
  const verifyKey = await key(env.BRCLIO_PAY_WEBHOOK_SECRET, 'verify');
  const timestamp = request.headers.get('X-Brclio-Timestamp') || '';
  const signature = request.headers.get('X-Brclio-Signature') || '';
  const invalid = () => new PaymentError('INVALID_EVENT', '付款通知无效', 401);
  if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now()/1000 - Number(timestamp)) > 300 ||
      !/^[a-f0-9]{64}$/i.test(signature)) throw invalid();
  const limit = 16384;
  if (Number(request.headers.get('content-length')) > limit) throw invalid();
  const reader = request.body?.getReader();
  if (!reader) throw invalid();
  const prefix = utf8.encode(timestamp + '.'), bytes = new Uint8Array(prefix.length + limit);
  bytes.set(prefix);
  let end = prefix.length;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (end + chunk.value.length > bytes.length) throw invalid();
      bytes.set(chunk.value, end);
      end += chunk.value.length;
    }
  } finally { await reader.cancel().catch(() => {}); }
  const signatureBytes = Uint8Array.from(signature.match(/../g), pair => parseInt(pair, 16));
  if (!await crypto.subtle.verify('HMAC', verifyKey, signatureBytes, bytes.subarray(0, end))) throw invalid();
  let event;
  try { event = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(prefix.length, end))); }
  catch { throw invalid(); }
  const data = event?.data;
  if (event?.type !== 'payment.paid' || event.mode !== 'live' || !data || !paymentIdPattern.test(data.orderId) ||
      event.id !== 'evt_' + data.orderId || event.id !== request.headers.get('X-Brclio-Event') ||
      data.clientId !== paymentClientId || data.currency !== 'CNY' || !Object.hasOwn(supportedChannels, data.provider) ||
      !businessIdPattern.test(data.productOrderId) || typeof data.sku !== 'string' || !validAmount(data.amount) ||
      typeof data.tradeNo !== 'string' || !/^\d{10,64}$/.test(data.tradeNo) || !Number.isFinite(Date.parse(data.paidAt))) throw invalid();
  return event;
}
