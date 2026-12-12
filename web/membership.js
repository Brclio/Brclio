/* Shared Brclio membership panel. Payment and fulfillment are verified by the account service. */
(() => {
  'use strict';
  const { base, validOrderId, checkout } = window.BrclioMembershipContract;
  const providerNames = { alipay: '支付宝', wechat: '微信' };
  const planOrder = ['member_day', 'member_week', 'member_month', 'member_year'];
  const planRank = sku => planOrder.includes(sku) ? planOrder.indexOf(sku) : planOrder.length;
  const validAmount = value => typeof value === 'string' && /^(?:0|[1-9]\d*)\.\d{2}$/.test(value) && Number(value) > 0;
  const liveOrder = (order, userId) => validOrderId(order?.id) && order.userId === userId && order.mode === 'live'
    && ['PENDING', 'PAID', 'CLOSED'].includes(order.paymentStatus) && ['pending', 'committed'].includes(order.entitlementStatus)
    && (order.entitlementStatus !== 'committed' || order.paymentStatus === 'PAID');
  const waiting = order => !order.quoteChanged && order.paymentStatus !== 'CLOSED' && order.entitlementStatus !== 'committed';
  const option = (label, value) => new Option(label, value);
  const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false });

  const icon = paths => '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
  const checkIcon = icon('<path d="m5 12 4 4L19 6"/>');
  const refreshIcon = icon('<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.4 7a7 7 0 0 1 11.5-.7L20 9M4 15l2.1 2.7a7 7 0 0 0 11.5-.7"/>');
  const clientPanel = `
    <summary class="member-tab-summary">Brclio 会员</summary>
    <div class="member-workspace">
      <div class="member-banner">
        <div class="member-banner-head"><div class="member-standing">
          <span class="member-mark">${icon('<path d="m3 6 4.5 4L12 4l4.5 6L21 6l-2 11H5Z"/><path d="M7 20h10"/>')}</span>
          <strong data-member="badge">正在读取会员状态…</strong>
        </div><button type="button" class="member-icon-button" data-member="refresh" aria-label="刷新会员与订单" title="刷新会员与订单">${refreshIcon}</button></div>
        <ul class="member-benefits"><li>${checkIcon}小红书原视频</li><li>${checkIcon}桌面主页批量下载</li>${window.BrclioHost?.youtubeDownload ? '<li>' + checkIcon + 'YouTube 原视频下载</li>' : ''}<li>${checkIcon}跨端权益互通</li></ul>
        <p class="member-caption">同一账号在网页、桌面和 Android 端共享有效期。视频水印以源文件为准。</p>
        <p class="member-caption" data-member="local-policy" hidden>本机可离线验证会员，到期或退出登录后权益失效。重新启动客户端时会在后台同步一次，也可点击刷新同步其他设备上的续费。</p>
      </div>
      <fieldset class="member-options" data-member="planCards"><legend>会员套餐</legend><div class="member-plans"></div></fieldset>
      <div class="member-payment">
        <fieldset class="member-options" data-member="providerCards"><legend>付款方式</legend><div class="member-methods"></div></fieldset>
        <button type="button" class="account-button member-buy" data-member="buy" disabled>确认金额并付款</button>
      </div>
      <p class="member-caption" data-member="scan" hidden>请用微信扫一扫。手机购买时，可用另一台设备扫码。</p>
      <p class="member-caption" data-member="availability" role="status"></p>
      <select hidden data-member="plans" aria-label="会员套餐"></select>
      <select hidden data-member="providers" aria-label="付款方式"></select>
      <details class="member-order-disclosure" data-member="history" hidden>
        <summary><span>${icon('<path d="M6 3h12v18l-3-2-3 2-3-2-3 2Z"/><path d="M9 8h6m-6 4h4"/>')}<strong data-member="orderCount"></strong></span><small>查看或刷新状态</small>${icon('<path d="m7 10 5 5 5-5"/>')}</summary>
        <div class="member-order-body">
          <label class="account-field">我的会员订单<select class="account-select" data-member="orders"></select></label>
          <div class="member-order-id" data-member="orderRef" hidden><span>订单号</span><code></code>
            <button type="button" class="member-icon-button" aria-label="复制订单号" title="复制订单号" data-member="copyOrder">${icon('<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3"/>')}</button><span data-member="copied" role="status"></span>
          </div>
          <p class="member-order-status" data-member="orderDetail"></p>
          <div class="member-order-actions"><button type="button" class="account-button account-button-secondary" data-member="check">重新检查订单状态</button>
          <button type="button" class="account-button account-button-secondary" data-member="reopen" hidden>打开原订单收银台</button></div>
        </div>
      </details>
      <p class="account-message" role="status" aria-live="polite" data-member="notice" hidden></p>
    </div>`;

  function makeChoice(name, value, title, description, amount) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio'; radio.name = 'membership-' + name; radio.value = value;
    label.append(radio);
    const content = document.createElement('span');
    if (name === 'plans') {
      label.className = 'member-plan';
      content.innerHTML = '<span class="member-plan-copy"><strong></strong><small></small></span><span class="member-plan-price"></span><span class="member-choice-check">' + checkIcon + '</span>';
      content.querySelector('strong').textContent = title;
      content.querySelector('small').textContent = description || '';
      content.querySelector('.member-plan-price').textContent = '¥' + amount;
    } else {
      label.className = 'member-method';
      content.innerHTML = '<span class="member-provider-mark"></span><span></span>';
      const mark = content.firstElementChild;
      mark.setAttribute('aria-hidden', 'true');
      mark.classList.add('member-provider-' + value);
      if (value === 'alipay') mark.textContent = '支';
      else mark.innerHTML = icon('<path d="M13.7 14.9c-.9.4-1.9.6-3 .6l-3.5 2 .7-2.9C5.6 13.6 4 11.8 4 9.7 4 6.5 7.2 4 11.1 4c3.8 0 6.9 2.4 7.1 5.4"/><path d="M21 14.1c0 1.4-.9 2.7-2.2 3.5l.5 2-2.4-1.4c-3.1.5-6-1.3-6-4.1 0-2.2 2.3-4 5.1-4s5 1.8 5 4Z"/>');
      content.lastElementChild.textContent = title;
    }
    label.append(content);
    return label;
  }

  window.createBrclioMembership = function ({ panel, request, nativeAccount, refreshSession, onSessionMissing, openAccount, returnOrder, onBadge, onShow, isBusy }) {
    const client = Boolean(panel.closest('.account-dialog'));
    panel.innerHTML = client ? clientPanel : `
      <summary><span>Brclio 会员<small data-member="badge">查看会员与套餐</small></span><span class="account-settings-chevron" aria-hidden="true">⌄</span></summary>
      <div class="membership-content">
        <div class="membership-purchase">
          <p class="account-note">开通后，同一 Brclio 账号在网页、桌面端和 Android 端共享会员有效期。会员可下载小红书笔记的视频原文件，水印以源文件为准。桌面端还支持主页批量下载。</p>
          <button class="account-cancel membership-refresh" type="button" data-member="refresh">刷新会员与订单</button>
          <label class="account-field">会员套餐<select class="account-select" data-member="plans"></select></label>
          <p class="account-note" data-member="entitlement" hidden></p>
          <label class="account-field">付款方式<select class="account-select" data-member="providers"></select></label>
          <p class="account-note" data-member="scan" hidden>请用微信扫一扫。手机购买时，可用另一台设备扫码。</p>
          <p class="account-note" data-member="availability" role="status"></p>
          <button type="button" class="account-button" data-member="buy" disabled>确认金额并付款</button>
        </div>
        <section class="membership-orders" data-member="history" hidden>
          <label class="account-field">我的会员订单<select class="account-select" data-member="orders"></select></label>
          <p class="account-note" data-member="orderDetail"></p>
          <div class="membership-actions">
            <button type="button" class="account-button account-button-secondary account-button-small" data-member="check">查询付款与权益状态</button>
            <button type="button" class="account-button account-button-secondary account-button-small" data-member="reopen" hidden>打开原订单收银台</button>
          </div>
        </section>
        <p class="account-message" role="status" aria-live="polite" data-member="notice" hidden></p>
      </div>`;
    const $ = key => panel.querySelector('[data-member="' + key + '"]');
    let session, showWhenSignedIn = validOrderId(returnOrder);
    let returnId = showWhenSignedIn ? returnOrder : '';
    let lifecycleActive = true;
    let foregroundRevision = 0;
    function notice(message = '') {
      $('notice').textContent = message;
      $('notice').hidden = !message;
    }
    const current = s => Boolean(s && session === s && !s.controller.signal.aborted);
    async function api(s, path = '', method = 'GET', body, signal = s.controller.signal) {
      try { return await request(base + path, method, body, signal); }
      catch (error) {
        // A native order or catalog request can revoke the bearer while the member panel is open.
        if (nativeAccount && current(s) && !signal.aborted) {
          if (s.syncing) await s.syncing.catch(() => {});
          if (current(s)) await refreshMember(s).catch(() => {});
        }
        throw error;
      }
    }
    const storageKey = userId => 'brclio.membership.order.v1.' + userId;
    // Store only a business reference and the confirmed quote. Never persist the checkout link.
    function remember(s, draft) {
      s.draft = draft;
      try {
        if (draft) localStorage.setItem(storageKey(s.userId), JSON.stringify(draft));
        else localStorage.removeItem(storageKey(s.userId));
      } catch { /* Server-side order history also survives restart. */ }
    }
    function previous(userId) {
      try {
        const draft = JSON.parse(localStorage.getItem(storageKey(userId)));
        return draft?.expectedUserId === userId && typeof draft.requestId === 'string' && validAmount(draft.amount)
          && Object.hasOwn(providerNames, draft.provider) ? draft : null;
      } catch { return null; }
    }
    function stopWait(s) {
      clearTimeout(s.poll);
      clearTimeout(s.deadline);
      s.watchController?.abort();
      s.waitToken = null;
    }
    function selectOrder(s, order) {
      s.orderRevision++;
      s.selected = order.id;
      s.orders = [order, ...s.orders.filter(item => item.id !== order.id)];
      if (!s.draft && (waiting(order) || order.entitlementStatus === 'committed')) {
        remember(s, { ...orderInput(s, order), orderId: order.id });
      } else if (s.draft?.requestId === order.requestId) {
        if (!waiting(order) && order.entitlementStatus !== 'committed') remember(s, null);
        else if (s.draft.orderId !== order.id) remember(s, { ...s.draft, orderId: order.id });
      }
    }
    const selectedOrder = s => s.orders.find(order => order.id === s.selected);
    const pendingCount = s => s.orders.filter(waiting).length +
      Number(Boolean(s.draft && !s.orders.some(order => order.requestId === s.draft.requestId)));
    function reportBadge(s) {
      onBadge(s.badge?.active || false, s.badge?.label || '查看会员状态', {known: Boolean(s.badge), pending: pendingCount(s)});
    }
    function channels(s, provider) {
      const enabled = s.catalog?.channels?.[provider];
      if (!s.catalog?.providers?.includes(provider) || !Array.isArray(enabled)) return [];
      const supported = provider === 'wechat' ? ['native'] : /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? ['wap', 'page'] : ['page', 'wap'];
      return supported.filter(channel => enabled.includes(channel));
    }
    function updatePurchaseControls(s) {
      const plan = s.catalog?.products.find(item => item.sku === $('plans').value);
      const provider = $('providers').value;
      const pending = Boolean(s.draft || s.orders.some(waiting));
      const bound = selectedOrder(s);
      const mayPay = s.catalog?.acceptingPayments === true && !s.busy && !isBusy();
      if (!client) {
        $('entitlement').textContent = plan?.entitlement || '';
        $('entitlement').hidden = !$('entitlement').textContent;
      }
      $('scan').hidden = provider !== 'wechat';
      $('plans').disabled = $('providers').disabled = s.busy || !plan || pending;
      if (client) {
        for (const [field, select] of [['planCards', 'plans'], ['providerCards', 'providers']]) {
          $(field).disabled = $(select).disabled;
          for (const radio of $(field).querySelectorAll('input')) radio.checked = radio.value === $(select).value;
        }
      }
      $('buy').disabled = !mayPay || !s.historyLoaded || !plan || !channels(s, provider).length || pending;
      $('buy').textContent = plan ? '确认支付 ¥' + plan.amount : '确认金额并付款';
      $('availability').textContent = !s.catalog ? '请刷新获取当前价格。'
        : !s.catalog.acceptingPayments ? '收款尚未开放。可查看报价、查询已有订单。'
        : pending ? '已有待处理订单。请先查询原订单，避免重复付款。'
        : !plan || !channels(s, provider).length ? '暂无可购买的套餐或支付方式。' : '';
      const retry = bound ? waiting(bound) && bound.paymentStatus === 'PENDING' && (!bound.paymentBound || Date.parse(bound.expiresAt) > Date.now()) : Boolean(s.draft);
      $('reopen').hidden = !retry;
      $('reopen').disabled = !mayPay;
      $('reopen').textContent = bound?.paymentBound ? '打开原订单收银台' : '按原报价重试';
    }
    function render(s) {
      if (!current(s)) return;
      const order = selectedOrder(s);
      $('history').hidden = !s.draft && !s.orders.length && !validOrderId(s.selected);
      if (client) {
        const count = pendingCount(s);
        $('orderCount').textContent = count ? '有 ' + count + ' 笔待核实订单' : '会员订单' + (s.orders.length ? '（' + s.orders.length + '）' : '');
        const ref = $('orderRef').querySelector('code');
        if (ref.textContent !== s.selected) $('copied').textContent = '';
        ref.textContent = ref.title = s.selected;
        $('orderRef').hidden = !validOrderId(s.selected);
        reportBadge(s);
      }
      $('orders').replaceChildren(...s.orders.map(item => option(
        (item.subject || item.sku) + ' · ¥' + item.amount + (item.createdAt ? ' · ' + date(item.createdAt) : ''), item.id)));
      $('orders').value = s.selected;
      $('orders').disabled = !s.orders.length || s.busy;
      $('check').disabled = s.busy;
      let detail = '';
      if (order) {
        if (order.quoteChanged) detail = '报价已变更。请确认最新目录价格后重新下单。';
        else if (order.paymentStatus === 'CLOSED') detail = '订单已关闭。可重新选择套餐购买，也可继续核对本单。';
        else if (order.entitlementStatus === 'committed') detail = '已付款，本单会员权益已生效。';
        else if (order.paymentStatus === 'PAID') detail = '已付款，正在确认本单会员权益。';
        else if (!order.paymentBound) detail = '业务订单已保留，可按原报价重试。';
        else if (Date.parse(order.expiresAt) <= Date.now()) detail = '本单付款时间已过，请查询最终状态。';
        else detail = '等待付款' + (order.expiresAt ? '，请在 ' + date(order.expiresAt) + ' 前完成。' : '。');
        if (!client) detail += ' 订单号 ' + order.id;
      } else if (s.draft) detail = '下单结果待核对，请先查询或按原报价重试。';
      $('orderDetail').textContent = detail;
      if (client) $('orderDetail').dataset.settled = String(order?.entitlementStatus === 'committed');
      clearTimeout(s.expiryTimer);
      const due = Date.parse(order?.expiresAt) - Date.now();
      if (order?.paymentStatus === 'PENDING' && due > 0) s.expiryTimer = setTimeout(() => render(s), Math.min(due + 10, 2_147_000_000));
      updatePurchaseControls(s);
    }
    function showMember(s, result) {
      const expires = Date.parse(result.expiresAt);
      const active = result.active && expires > Date.now();
      const permissions = active ? result.permissions : { xhsOriginalVideo: false, xhsProfileBatch: false };
      const membership = { ...result, active, permissions };
      if (client) $('local-policy').hidden = result.localCredential !== true;
      const expired = client && !active && expires <= Date.now();
      const status = active ? '会员有效至 ' + date(expires) : expired ? '会员已于 ' + date(expires) + ' 到期' : '普通账号';
      $('badge').textContent = active || client ? status : status + ' · 查看套餐';
      s.badge = { active, label: active || expired ? status : '普通账号 · 开通会员' };
      reportBadge(s);
      window.dispatchEvent(new CustomEvent('brclio:membership-state', { detail: membership }));
      clearTimeout(s.memberTimer);
      if (active) s.memberTimer = setTimeout(() => {
        if (!current(s)) return;
        showMember(s, result);
        if (!nativeAccount && Date.now() >= expires) void refreshMember(s).catch(() => {});
      }, Math.min(expires - Date.now() + 5, 2_147_000_000));
    }
    async function refreshMember(s, sync = false) {
      if (s.syncing) return s.syncing;
      const revision = ++s.memberRevision;
      const options = sync ? { membershipSync: true } : {};
      function acceptResult(result) {
        if (!current(s) || revision !== s.memberRevision) return;
        if (nativeAccount && (result == null || result.user === null)) {
          onSessionMissing(s.userId);
          return;
        }
        if (result.userId !== s.userId || typeof result.active !== 'boolean' || !result.permissions) throw new Error('会员信息未能同步。');
        showMember(s, result);
        return result;
      }
      function unavailable() {
        if (!current(s) || revision !== s.memberRevision) return;
        clearTimeout(s.memberTimer);
        s.badge = null;
        $('badge').textContent = '会员状态待核实';
        if (client) $('local-policy').hidden = true;
        reportBadge(s);
        window.dispatchEvent(new CustomEvent('brclio:membership-state', { detail: null }));
      }
      const read = request(base, 'GET', undefined, s.controller.signal, options).then(acceptResult, async error => {
        // Native transports may report a revoked bearer as an error after removing its local key.
        // Read the native decision again so an unavailable sync preserves a still-valid credential.
        if (nativeAccount && sync && current(s)) {
          await request(base, 'GET', undefined, s.controller.signal).then(acceptResult).catch(unavailable);
        } else if (nativeAccount) unavailable();
        throw error;
      });
      if (nativeAccount && !s.startupRequested) {
        s.startupRequested = true;
        void read.catch(() => {}).then(async () => {
          if (!current(s)) return;
          try {
            await request(base, 'GET', undefined, s.controller.signal, {startupMembershipSync: true});
          } catch { /* The host retains a verified credential when its startup sync is offline. */ }
          // Re-read the latest local decision. A purchase may have extended it while startup was running.
          if (current(s)) await refreshMember(s).catch(() => {});
        });
      }
      if (!sync) return read;
      s.syncing = read.finally(() => { s.syncing = null; });
      return s.syncing;
    }
    async function loadCatalog(s) {
      const data = await api(s, '/catalog');
      if (!current(s)) return;
      if (data.userId !== s.userId || data.mode !== 'live' || data.currency !== 'CNY' || !Array.isArray(data.products) || !Array.isArray(data.providers)) throw new Error('未能获取人民币会员报价。');
      const selectedPlan = $('plans').value, selectedProvider = $('providers').value;
      const products = data.products.filter(p => p.enabled !== false && typeof p.subject === 'string' && typeof p.sku === 'string' && validAmount(p.amount));
      s.catalog = { ...data, products: products.sort((a, b) => planRank(a.sku) - planRank(b.sku)) };
      s.catalogReadAt = Date.now();
      $('plans').replaceChildren(...s.catalog.products.map(p => option(p.subject + ' · ¥' + p.amount, p.sku)));
      $('providers').replaceChildren(...Object.keys(providerNames).filter(p => channels(s, p).length).map(p => option(providerNames[p], p)));
      if (client) {
        const focus = panel.contains(document.activeElement) && document.activeElement.type === 'radio' ? document.activeElement : null;
        $('planCards').querySelector('.member-plans').replaceChildren(...s.catalog.products.map(p => {
          const description = [...new Set([p.entitlement, p.description].filter(Boolean))].join(' · ');
          return makeChoice('plans', p.sku, p.subject, description, p.amount);
        }));
        $('providerCards').querySelector('.member-methods').replaceChildren(...Array.from($('providers').options, p =>
          makeChoice('providers', p.value, p.text)));
        if (focus) Array.from(panel.querySelectorAll('input[type="radio"]')).find(input => input.name === focus.name && input.value === focus.value)?.focus({preventScroll:true});
      }
      if (s.catalog.products.some(p => p.sku === selectedPlan)) $('plans').value = selectedPlan;
      if (channels(s, selectedProvider).length) $('providers').value = selectedProvider;
      render(s);
    }
    async function history(s) {
      const revision = s.orderRevision;
      const result = await api(s, '/orders');
      if (!current(s)) return;
      if (result.userId !== s.userId || !Array.isArray(result.orders)) throw new Error('订单列表未能同步。');
      const rows = result.orders.filter(order => liveOrder(order, s.userId));
      s.historyLoaded = true;
      s.orders = revision === s.orderRevision ? rows : [...s.orders, ...rows.filter(order => !s.orders.some(existing => existing.id === order.id))];
      const draftOrder = s.orders.find(order => order.requestId === s.draft?.requestId);
      if (draftOrder && !waiting(draftOrder) && draftOrder.entitlementStatus !== 'committed') remember(s, null);
      if (!s.selected) s.selected = (draftOrder || (!s.draft && (s.orders.find(waiting) || s.orders[0])))?.id || '';
      render(s);
    }
    async function check(s, token) {
      if (!current(s) || s.waitToken !== token || document.hidden || s.reading === token) return;
      s.reading = token;
      const id = s.selected;
      try {
        const { order } = await api(s, '/orders/' + id, 'GET', undefined, s.watchController.signal);
        if (!current(s) || s.waitToken !== token) return;
        if (!liveOrder(order, s.userId) || order.id !== id) throw new Error('订单状态未能核对。');
        selectOrder(s, order);
        if (returnId === order.id) returnId = '';
        s.returned = false;
        render(s);
        if (order.entitlementStatus === 'committed') {
          if (!nativeAccount) await refreshSession();
          // A manual sync that began before the order committed may still contain the old expiry.
          if (s.syncing) await s.syncing.catch(() => {});
          if (!current(s) || s.waitToken !== token) return;
          const member = await refreshMember(s, true);
          if (!current(s) || s.waitToken !== token) return;
          const expectedEnd = Date.parse(order.entitlementExpiresAt);
          if (expectedEnd > Date.now() && (!member?.active || !(Date.parse(member.expiresAt) >= expectedEnd))) {
            notice('已付款，正在同步本单的会员有效期。');
            return;
          }
          if (s.draft?.requestId === order.requestId) remember(s, null);
          stopWait(s); notice('本单会员权益已生效，账号权限已刷新。');
        } else if (!waiting(order) || !order.paymentBound) {
          stopWait(s); notice();
        } else notice(order.paymentStatus === 'PAID' ? '已付款，正在等待本单权益开通。' : '正在等待付款结果。');
      } catch {
        if (current(s) && s.waitToken === token) notice('暂未取得本单状态。请确认登录的是下单账号，再查询付款与权益。');
      } finally {
        if (s.reading === token) s.reading = null;
        if (current(s) && s.waitToken === token && !document.hidden) {
          clearTimeout(s.poll); s.poll = setTimeout(() => void check(s, token), 15000);
        }
      }
    }
    function watch(s, id) {
      if (!current(s) || !validOrderId(id)) return;
      if (s.selected === id && s.waitToken) { void check(s, s.waitToken); return; }
      stopWait(s);
      s.selected = id;
      s.watchController = new AbortController();
      const token = s.waitToken = {};
      s.deadline = setTimeout(() => {
        if (!current(s) || s.waitToken !== token) return;
        stopWait(s); notice('自动查询已暂停，订单已保留。可手动查询付款与权益状态。');
      }, 300000);
      void check(s, token);
    }
    async function reload(s, explicit = false) {
      if (!current(s)) return;
      if (s.loading) {
        if (explicit && !s.loadingExplicit) {
          await s.loading;
          return reload(s, true);
        }
        return s.loading;
      }
      const task = async () => {
        const result = await Promise.allSettled([refreshMember(s, explicit), history(s), ...(panel.open ? [loadCatalog(s)] : [])]);
        if (!current(s)) return;
        if (result.some(item => item.status === 'rejected')) notice('部分会员信息未能同步。请刷新会员与订单后再购买。');
        else if (explicit) notice('会员状态、价格与订单已刷新。');
        const draftOrder = s.orders.find(order => order.requestId === s.draft?.requestId);
        if (draftOrder?.entitlementStatus === 'committed') watch(s, draftOrder.id);
        else if (s.selected && ((explicit && !nativeAccount) || s.returned || waitingSelected(s))) watch(s, s.selected);
      };
      s.loadingExplicit = explicit;
      s.loading = task().finally(() => { s.loading = null; });
      return s.loading;
    }
    function waitingSelected(s) {
      const order = selectedOrder(s);
      return order && waiting(order) && order.paymentBound;
    }
    async function buy(s, input) {
      if (!current(s) || s.busy || isBusy() || s.catalog?.acceptingPayments !== true) return;
      const retry = s.draft?.requestId === input.requestId || s.orders.some(order => order.requestId === input.requestId);
      if (client) $('history').open = true;
      s.busy = true; render(s);
      if (Date.now() - s.catalogReadAt >= 30000) {
        try {
          await loadCatalog(s);
          if (!current(s)) return;
          if (!s.catalog.acceptingPayments || (!retry && (!s.catalog.products.some(p => p.sku === input.sku && p.amount === input.amount)
              || !channels(s, input.provider).includes(input.channel)))) {
            notice('已刷新报价与付款方式，请核对当前选项。'); s.busy = false; render(s); return;
          }
        } catch {
          if (current(s)) { s.catalog = null; s.busy = false; notice('暂时无法核对报价，请刷新后重试。'); render(s); }
          return;
        }
      }
      if (selectedOrder(s)?.requestId !== input.requestId) { stopWait(s); s.selected = ''; }
      if (s.draft?.requestId !== input.requestId) remember(s, input);
      render(s);
      notice('正在核对报价并创建支付订单。');
      try {
        const result = await api(s, '/orders', 'POST', input);
        if (!current(s)) return;
        const order = result.order;
        if (liveOrder(order, s.userId)) { stopWait(s); selectOrder(s, order); }
        if (result.code === 'QUOTE_CHANGED' || order?.quoteChanged) {
          remember(s, null); s.catalog = null;
          await loadCatalog(s);
          if (current(s)) notice('价格已变化，请核对新的金额后重新确认购买。');
          return;
        }
        if (result.code === 'PAYMENTS_DISABLED') {
          s.catalog = { ...s.catalog, acceptingPayments: false };
          notice('收款尚未开放，原订单已保留。开放后可按原报价重试。');
          return;
        }
        if (result.code === 'OPEN_ORDER' && liveOrder(order, s.userId)) {
          remember(s, { ...orderInput(s, order), orderId: order.id }); watch(s, order.id);
          notice('已有待付款订单，请先查询或打开原订单。');
          return;
        }
        if (['SKU_UNAVAILABLE', 'CHANNEL_UNAVAILABLE'].includes(result.code)) {
          if (!order) remember(s, null);
          s.catalog = null; await loadCatalog(s);
          if (current(s)) notice('原套餐或支付方式已停售，请核对当前选项。');
          return;
        }
        if (!liveOrder(order, s.userId) || order.requestId !== input.requestId || order.sku !== input.sku || order.amount !== input.amount || order.provider !== input.provider) {
          throw new Error('订单与确认的报价不一致，请刷新会员与订单。');
        }
        if (result.code === 'PAYMENT_UNAVAILABLE') {
          notice('支付服务暂不可用，原业务订单已保留。可稍后查询或手动重试。'); return;
        }
        if (order.paymentStatus !== 'PENDING' || order.entitlementStatus === 'committed' || !order.paymentBound || !(Date.parse(order.expiresAt) > Date.now())) {
          watch(s, order.id); return;
        }
        const url = checkout(result.checkoutUrl);
        watch(s, order.id);
        if (window.BrclioHost?.openMembershipCheckout) await window.BrclioHost.openMembershipCheckout(url);
        else location.assign(url);
      } catch {
        if (current(s)) notice('尚未打开收银台，原购买请求已保留。请查询订单或按原报价重试。');
      } finally {
        if (current(s)) { s.busy = false; render(s); }
      }
    }
    function orderInput(s, order) {
      return { expectedUserId: s.userId, requestId: order.requestId, sku: order.sku,
        amount: order.quotedAmount, provider: order.provider, channel: order.channel };
    }
    function setUser(userId) {
      if (!lifecycleActive || (session?.userId || null) === userId) return;
      if (session) {
        stopWait(session); clearTimeout(session.memberTimer); clearTimeout(session.expiryTimer); session.controller.abort();
      }
      session = null;
      if (client) $('local-policy').hidden = true;
      $('plans').replaceChildren(); $('providers').replaceChildren(); $('orders').replaceChildren();
      $('badge').textContent = client ? '正在读取会员状态…' : '查看会员与套餐';
      $('history').hidden = true; notice(); onBadge(false, '查看会员状态', {known:false, pending:0});
      if (client) {
        $('history').open = Boolean(returnId);
        $('planCards').querySelector('.member-plans').replaceChildren();
        $('providerCards').querySelector('.member-methods').replaceChildren();
        $('copied').textContent = '';
      }
      window.dispatchEvent(new CustomEvent('brclio:membership-state', { detail: null }));
      if (!userId) { panel.open = false; return; }
      const s = session = { userId, controller: new AbortController(), draft: previous(userId), orders: [],
        selected: returnId, returned: Boolean(returnId), catalog: null, busy: false, orderRevision: 0, memberRevision: 0 };
      panel.open = showWhenSignedIn;
      if (showWhenSignedIn) onShow?.();
      showWhenSignedIn = false;
      render(s);
      if (s.returned || validOrderId(s.draft?.orderId)) watch(s, s.selected || s.draft.orderId);
      if (!nativeAccount || panel.open || (s.draft && !s.waitToken)) void reload(s);
      else void refreshMember(s).catch(() => notice('暂时无法读取本机会员凭证，请联网刷新。'));
    }
    panel.addEventListener('toggle', event => {
      if (event.target !== panel || !panel.open || !session) return;
      const s = session;
      if (s.loading) void s.loading.then(() => { if (current(s) && !s.catalog) void loadCatalog(s).catch(() => notice('报价暂不可用，请刷新重试。')); });
      else void reload(s);
    });
    $('plans').onchange = $('providers').onchange = () => { if (session) updatePurchaseControls(session); };
    if (client) {
      for (const [field, select] of [['planCards', 'plans'], ['providerCards', 'providers']]) {
        $(field).addEventListener('change', event => {
          if (event.target.type !== 'radio' || $(select).disabled) return;
          $(select).value = event.target.value;
          $(select).dispatchEvent(new Event('change'));
        });
      }
      $('copyOrder').onclick = async () => {
        const s = session, id = s?.selected;
        if (!validOrderId(id)) return;
        let feedback = '已复制';
        try {
          if (window.BrclioHost?.copyText) await window.BrclioHost.copyText(id);
          else await navigator.clipboard.writeText(id);
        } catch { feedback = '复制失败，可选中订单号复制。'; }
        if (current(s) && s.selected === id) $('copied').textContent = feedback;
      };
    }
    $('refresh').onclick = () => { if (session) void reload(session, true); };
    $('orders').onchange = () => {
      if (!session) return;
      watch(session, $('orders').value); render(session);
    };
    $('check').onclick = () => {
      if (!session) return;
      if (validOrderId(session.selected)) watch(session, session.selected);
      else void reload(session, true);
    };
    $('buy').onclick = () => {
      const s = session;
      if (!s || $('buy').disabled || s.draft || s.orders.some(waiting)) return;
      const plan = s.catalog.products.find(item => item.sku === $('plans').value), provider = $('providers').value;
      if (!plan || !channels(s, provider).length) return;
      void buy(s, { requestId: crypto.randomUUID(), expectedUserId: s.userId, sku: plan.sku, amount: plan.amount,
        provider, channel: channels(s, provider)[0] });
    };
    $('reopen').onclick = () => {
      const s = session;
      if (!s || $('reopen').hidden || $('reopen').disabled) return;
      const order = selectedOrder(s);
      if (order?.paymentBound && !(Date.parse(order.expiresAt) > Date.now())) { render(s); return; }
      const draft = order ? orderInput(s, order) : s.draft;
      if (draft && validAmount(draft.amount)) {
        const { orderId, ...input } = draft;
        void buy(s, input);
      }
    };
    async function resume() {
      if (!lifecycleActive || document.hidden) return;
      const revision = ++foregroundRevision;
      const s = session;
      if (s?.waitToken) void check(s, s.waitToken);
      if (nativeAccount) {
        if (validOrderId(s?.draft?.orderId) && !s.waitToken && s.selected !== s.draft.orderId) watch(s, s.draft.orderId);
        if (s?.draft && !s.waitToken && !s.historyLoaded && !s.draft.orderId) void reload(s);
        else if (s) void refreshMember(s).catch(() => {});
        return;
      }
      // Even an anonymous tab may now have a session. The account controller applies
      // the latest session read if a newer foreground transition races an older one.
      try {
        await refreshSession();
        if (revision === foregroundRevision && current(s) && !document.hidden) await refreshMember(s);
      } catch { /* A later focus or a manual refresh can retry. */ }
    }
    window.addEventListener('focus', resume);
    window.addEventListener('brclio:resume', resume);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && session) clearTimeout(session.poll);
      else resume();
    });
    window.addEventListener('brclio:open-membership', () => {
      if (client) { openAccount(); return; }
      showWhenSignedIn = !session;
      openAccount();
      if (session) { panel.open = true; onShow?.(); panel.scrollIntoView({ block: 'nearest' }); }
    });
    return { setUser, render: () => { if (session) updatePurchaseControls(session); },
      leave() { setUser(null); lifecycleActive = false; }, enter() { lifecycleActive = true; } };
  };
})();
