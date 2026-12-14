/* Shared membership transport boundaries for the website and the packaged clients. */
(() => {
  'use strict';
  const base = '/api/account/membership';
  const validOrderId = id => typeof id === 'string' && /^br_[A-Za-z0-9_-]{43}$/.test(id);
  function permits(path, method) {
    if (method === 'POST') return [base + '/orders', base + '/trial', base + '/invite'].includes(path);
    if (method !== 'GET' || typeof path !== 'string') return false;
    return [base, base + '/catalog', base + '/orders', base + '/rewards'].includes(path)
      || (path.startsWith(base + '/orders/') && validOrderId(path.slice((base + '/orders/').length)));
  }
  function checkout(value) {
    if (typeof value !== 'string' || value.length > 4096) throw new Error('收银台地址无效。');
    let url;
    try { url = new URL(value); } catch { throw new Error('收银台地址无效。'); }
    if (url.origin !== 'https://pay.bornforthis.cn' || url.username || url.password || !new URLSearchParams(url.hash.slice(1)).get('token')) {
      throw new Error('收银台地址无效。');
    }
    return url.href;
  }
  function purchaseError(path, body) {
    return path === base + '/orders' && ['QUOTE_CHANGED', 'PAYMENTS_DISABLED', 'OPEN_ORDER', 'CHANNEL_UNAVAILABLE',
      'SKU_UNAVAILABLE', 'PAYMENT_UNAVAILABLE', 'PERMANENT_MEMBER'].includes(body?.code);
  }
  const contract = { base, validOrderId, permits, checkout, purchaseError };
  if (typeof module !== 'undefined' && module.exports) module.exports = contract;
  else window.BrclioMembershipContract = contract;
})();
