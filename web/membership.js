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

  window.createBrclioMembership = function ({ panel, request, refreshSession, openAccount, returnOrder, onBadge, onShow, isBusy }) {
    panel.innerHTML = `
      <summary><span>Brclio 会员<small data-member="badge">查看会员与套餐</small></span><span class="account-settings-chevron" aria-hidden="true">⌄</span></summary>
      <div class="membership-content">
        <div class="membership-purchase">
          <p class="account-note">开通后，同一 Brclio 账号在网页、桌面端和 Android 端共享会员有效期。会员可下载小红书笔记的视频原文件，水印以源文件为准。桌面端还支持主页批量下载。<span data-member="launch-policy" hidden>本机在登录和重新打开软件时同步会员。使用期间会员到期，当前任务可以继续。</span></p>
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
    const api = (s, path = '', method = 'GET', body, signal = s.controller.signal) => request(base + path, method, body, signal);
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
      if (!waiting(order) && s.draft?.requestId === order.requestId) remember(s, null);
    }
    const selectedOrder = s => s.orders.find(order => order.id === s.selected);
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
      $('entitlement').textContent = plan?.entitlement || '';
      $('entitlement').hidden = !$('entitlement').textContent;
      $('scan').hidden = provider !== 'wechat';
      $('plans').disabled = $('providers').disabled = s.busy || !plan || pending;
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
        detail += ' 订单号 ' + order.id;
      } else if (s.draft) detail = '下单结果待核对，请先查询或按原报价重试。';
      $('orderDetail').textContent = detail;
      clearTimeout(s.expiryTimer);
      const due = Date.parse(order?.expiresAt) - Date.now();
      if (order?.paymentStatus === 'PENDING' && due > 0) s.expiryTimer = setTimeout(() => render(s), Math.min(due + 10, 2_147_000_000));
      updatePurchaseControls(s);
    }
    async function refreshMember(s, refreshAfterPurchase = false) {
      const revision = ++s.memberRevision;
      const result = await request(base, 'GET', undefined, s.controller.signal, refreshAfterPurchase);
      if (!current(s) || revision !== s.memberRevision) return;
      if (result.userId !== s.userId || typeof result.active !== 'boolean' || !result.permissions) throw new Error('会员信息未能同步。');
      const expires = Date.parse(result.expiresAt);
      s.validForLaunch = result.validForLaunch === true;
      $('launch-policy').hidden = !s.validForLaunch;
      const active = result.active && (s.validForLaunch || expires > Date.now());
      const membership = { ...result, active };
      const status = active ? '会员有效至 ' + date(expires) : '普通账号';
      $('badge').textContent = active ? status : status + ' · 查看套餐';
      onBadge(active, active ? status : '普通账号 · 开通会员');
      window.dispatchEvent(new CustomEvent('brclio:membership-state', { detail: membership }));
      clearTimeout(s.memberTimer);
      if (active && !s.validForLaunch) s.memberTimer = setTimeout(() => {
        if (!current(s)) return;
        if (Date.now() >= expires) {
          $('badge').textContent = '会员已到期'; onBadge(false, '会员已到期');
          window.dispatchEvent(new CustomEvent('brclio:membership-state', { detail: { userId: s.userId, active: false, expiresAt: result.expiresAt, permissions: { xhsOriginalVideo: false, xhsProfileBatch: false } } }));
        }
        void refreshMember(s).catch(() => {});
      }, Math.min(expires - Date.now() + 5, 2_147_000_000));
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
      if (draftOrder && !waiting(draftOrder)) remember(s, null);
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
          await refreshSession();
          if (!current(s) || s.waitToken !== token) return;
          await refreshMember(s, true);
          if (!current(s) || s.waitToken !== token) return;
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
      if (s.loading) return s.loading;
      const task = async () => {
        const result = await Promise.allSettled([refreshMember(s), history(s), ...(panel.open ? [loadCatalog(s)] : [])]);
        if (!current(s)) return;
        if (result.some(item => item.status === 'rejected')) notice('部分会员信息未能同步。请刷新会员与订单后再购买。');
        else if (explicit) notice('会员状态、价格与订单已刷新。');
        if (s.selected && ((explicit && !s.validForLaunch) || s.returned || waitingSelected(s))) watch(s, s.selected);
      };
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
      remember(s, input); render(s);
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
          remember(s, orderInput(s, order)); watch(s, order.id);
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
      $('launch-policy').hidden = true;
      $('plans').replaceChildren(); $('providers').replaceChildren(); $('orders').replaceChildren();
      $('badge').textContent = '查看会员与套餐'; $('history').hidden = true; notice(); onBadge(false, '查看会员状态');
      window.dispatchEvent(new CustomEvent('brclio:membership-state', { detail: null }));
      if (!userId) { panel.open = false; return; }
      const s = session = { userId, controller: new AbortController(), draft: previous(userId), orders: [],
        selected: returnId, returned: Boolean(returnId), catalog: null, busy: false, orderRevision: 0, memberRevision: 0 };
      panel.open = showWhenSignedIn;
      if (showWhenSignedIn) onShow?.();
      showWhenSignedIn = false;
      render(s);
      if (s.returned) watch(s, s.selected);
      void reload(s);
    }
    panel.addEventListener('toggle', () => {
      if (!panel.open || !session) return;
      const s = session;
      if (s.loading) void s.loading.then(() => { if (current(s) && !s.catalog) void loadCatalog(s).catch(() => notice('报价暂不可用，请刷新重试。')); });
      else void reload(s, true);
    });
    $('plans').onchange = $('providers').onchange = () => { if (session) updatePurchaseControls(session); };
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
      const input = order ? orderInput(s, order) : s.draft;
      if (input && validAmount(input.amount)) void buy(s, input);
    };
    async function resume() {
      if (!lifecycleActive || document.hidden) return;
      const revision = ++foregroundRevision;
      const s = session;
      if (s?.waitToken) void check(s, s.waitToken);
      if (s?.validForLaunch) return;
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
      showWhenSignedIn = !session;
      openAccount();
      if (session) { panel.open = true; onShow?.(); panel.scrollIntoView({ block: 'nearest' }); }
    });
    return { setUser, render: () => { if (session) updatePurchaseControls(session); },
      leave() { setUser(null); lifecycleActive = false; }, enter() { lifecycleActive = true; } };
  };
})();
