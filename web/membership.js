/* Shared Brclio membership panel. Payment and fulfillment are verified by the account service. */
(() => {
  'use strict';
  const { base, validOrderId, checkout } = window.BrclioMembershipContract;
  const PAYMENT_METHODS = [
    { id: 'wechat', label: '微信', enabled: true, disabledTag: '', disabledReason: '' },
    { id: 'alipay', label: '支付宝', enabled: false, disabledTag: '暂不可用', disabledReason: '支付宝通道暂不可用，请先使用微信支付' },
  ];
  const paymentMethod = id => PAYMENT_METHODS.find(method => method.id === id);
  const providerEnabled = id => paymentMethod(id)?.enabled === true;
  const planOrder = ['member_day', 'member_week', 'member_month', 'member_year'];
  const planRank = sku => planOrder.includes(sku) ? planOrder.indexOf(sku) : planOrder.length;
  const validAmount = value => typeof value === 'string' && /^(?:0|[1-9]\d*)\.\d{2}$/.test(value) && Number(value) > 0;
  const liveOrder = (order, userId) => validOrderId(order?.id) && order.userId === userId && order.mode === 'live'
    && ['PENDING', 'PAID', 'CLOSED'].includes(order.paymentStatus) && ['pending', 'committed'].includes(order.entitlementStatus)
    && (order.entitlementStatus !== 'committed' || order.paymentStatus === 'PAID');
  const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false });

  const icon = paths => '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
  const checkIcon = icon('<path d="m5 12 4 4L19 6"/>');
  const refreshIcon = icon('<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.4 7a7 7 0 0 1 11.5-.7L20 9M4 15l2.1 2.7a7 7 0 0 0 11.5-.7"/>');
  const arrowIcon = icon('<path d="m6 9 6 6 6-6"/>');
  const copyIcon = icon('<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3"/>');
  const rewardsPanel = `
    <section class="member-rewards" data-member="rewards" aria-label="会员福利" hidden>
      <div class="member-reward-actions">
        <strong>${icon('<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M5 12v9h14v-9M12 8v13M12 8C3 8 5 3 7.5 3S12 8 12 8Zm0 0c9 0 7-5 4.5-5S12 8 12 8Z"/>')}会员福利</strong>
        <button type="button" class="account-button account-button-secondary" data-member="trial" hidden>免费领取 1 天体验</button>
        <span data-member="claimed" role="status" hidden>1 天体验已领取</span>
        <button type="button" class="account-button account-button-secondary" data-member="invite" aria-live="polite">生成邀请码</button>
      </div>
      <p>好友注册后，你得 2 天会员。好友首次付费开通，你再得套餐时长的一半。</p>
      <div class="member-invite" data-member="inviteDetails" hidden>
        <span>邀请码 <code data-member="inviteCode"></code></span>
        <span data-member="rewardStats"></span>
      </div>
      <p role="status" data-member="rewardNotice"></p>
    </section>`;
  const orderBody = checkLabel => `
    <div class="member-order-body">
      <div class="member-order-picker">
        <div data-member="singleOrder"></div>
        <button type="button" data-member="orders" title="切换会员订单" aria-haspopup="listbox" aria-controls="member-order-list" aria-expanded="false" hidden>
          <span data-member="currentOrder"></span>${arrowIcon}
        </button>
        <div role="listbox" id="member-order-list" data-member="orderList" aria-label="会员订单" hidden></div>
      </div>
      <div class="member-order-actions">
        <div class="member-order-id" data-member="orderRef" hidden>订单号<code></code>
          <button type="button" class="member-icon-button" aria-label="复制订单号" title="复制订单号" data-member="copyOrder">${copyIcon}${checkIcon}</button>
        </div>
        <button type="button" class="account-button account-button-secondary" data-member="check">${checkLabel}</button>
        <button type="button" class="account-button account-button-secondary" data-member="reopen" hidden>打开原订单收银台</button>
      </div>
      <p data-member="copied" role="status"></p>
      <p class="member-order-status" data-member="orderDetail"></p>
    </div>`;

  const sitePanel = `
    <summary hidden>会员与订单</summary>
    <div class="site-membership">
      <div class="member-heading">
        <h4 data-member="heading">开通 / 续费会员</h4>
        <span data-member="badge">正在读取会员状态…</span>
        <button type="button" class="membership-refresh" data-member="refresh" title="刷新会员与订单" aria-label="刷新会员与订单">${refreshIcon}</button>
      </div>
      <div class="member-benefits">
        <span>${checkIcon}跨端共享有效期</span>
        <span>${checkIcon}小红书原视频</span>
        <span>${checkIcon}桌面端主页批量下载</span>
      </div>
      ${rewardsPanel}
      <fieldset class="member-options" data-member="plans">
        <legend>会员套餐</legend>
        <div class="member-plans"></div>
        <p class="account-note" data-member="entitlement" hidden></p>
      </fieldset>
      <div class="member-payment" data-member="payment">
        <fieldset class="member-options" data-member="providers">
          <legend>付款方式</legend>
          <div class="member-methods"></div>
        </fieldset>
        <button type="button" class="account-button member-buy" data-member="buy" disabled>确认金额并付款</button>
      </div>
      <p class="account-note" data-member="scan" hidden>请用微信扫一扫。手机购买时，可用另一台设备扫码。</p>
      <p class="account-note" data-member="availability" role="status"></p>
      <section class="membership-orders" data-member="history" hidden>
        <h4>我的会员订单 <span data-member="orderCount"></span></h4>
        ${orderBody('重新检查并修复到账')}
      </section>
      <p class="account-message" role="status" aria-live="polite" data-member="notice" hidden></p>
    </div>`;

  const clientPanel = `
    <summary class="member-tab-summary">Brclio 会员</summary>
    <div class="member-workspace">
      <div class="member-banner">
        <div class="member-banner-head">
          <span class="member-mark">${icon('<path d="m3 6 4.5 4L12 4l4.5 6L21 6l-2 11H5Z"/><path d="M7 20h10"/>')}</span>
          <strong data-member="badge">正在读取会员状态…</strong>
          <span class="member-caption" data-member="billing"><span>单次付费，</span>到期不自动续费</span>
          <button type="button" class="member-icon-button" data-member="refresh" aria-label="刷新会员状态" title="刷新会员状态">${refreshIcon}</button>
        </div>
        <div class="member-benefits">
          <span>${checkIcon}小红书原视频</span><span>${checkIcon}主页批量下载</span>
          ${window.BrclioHost?.youtubeDownload ? '<span>' + checkIcon + 'YouTube 原视频</span>' : ''}
          <span>${checkIcon}跨端共享</span>
          <div class="member-info">
            <button type="button" aria-describedby="member-rules">${icon('<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.25"/>')}说明</button>
            <div id="member-rules" role="tooltip">
              <p data-member="rules"></p>
              <p>同一账号在网页、桌面和 Android 端共享有效期。视频水印以源文件为准。</p>
              <p data-member="local-policy" hidden></p>
            </div>
          </div>
        </div>
      </div>
      <fieldset class="member-options" data-member="plans"><legend>会员套餐</legend><div class="member-plans"></div></fieldset>
      <div class="member-payment" data-member="payment">
        <fieldset class="member-options" data-member="providers"><legend>付款方式</legend><div class="member-methods"></div></fieldset>
        <button type="button" class="account-button member-buy" data-member="buy" disabled>确认金额并付款</button>
      </div>
      <p class="member-caption" data-member="scan" hidden>请用微信扫一扫。手机购买时，可用另一台设备扫码。</p>
      <p class="member-caption" data-member="availability" role="status"></p>
      ${rewardsPanel}
      <details class="member-order-disclosure" data-member="history" hidden>
        <summary>
          ${icon('<path d="M6 3h12v18l-3-2-3 2-3-2-3 2Z"/><path d="M9 8h6m-6 4h4"/>')}
          <strong data-member="orderCount"></strong>
          <span class="member-expand">展开</span><span class="member-collapse">收起</span>${arrowIcon}
        </summary>
        ${orderBody('核查状态')}
      </details>
      <p class="member-caption" role="status" aria-live="polite" data-member="notice" hidden></p>
    </div>`;

  const shortTitle = text => text.trim().replace(/^(?:Brclio\s+)+/i, '') || text;

  function planTerms(plan) {
    // Live catalog copy starts with the term. Never interpret a refund deadline as the membership period.
    const term = /^(?:有效期|时长)?\s*(\d+)\s*(小时|天)/.exec(plan.entitlement);
    const days = term && Number(term[1]) / (term[2] === '小时' ? 24 : 1);
    if (!days) return { period: '见套餐说明', hint: '单次付费' };
    const cents = Number(plan.amount.replace('.', ''));
    const daily = Math.round(cents / days) / 100;
    return { period: term[1] + ' ' + term[2], hint: days <= 1 ? '短期尝鲜' : '约 ¥' + daily.toFixed(2) + '/天' };
  }

  function makeChoice(name, value, checked, { plan, recommended, site } = {}) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio'; radio.name = 'membership-' + name; radio.value = value; radio.checked = checked;
    const content = document.createElement('span');
    if (plan) {
      label.className = 'member-plan';
      const { period, hint } = planTerms(plan);
      content.innerHTML = '<span class="member-plan-title"><strong></strong>' + (recommended ? '<small>推荐</small>' : '') + '</span>' +
        '<span class="member-period"></span><span class="member-plan-price"><small>¥</small></span><span class="member-value"></span>';
      const title = content.querySelector('strong');
      title.textContent = title.title = shortTitle(plan.subject);
      content.querySelector('.member-period').textContent = period;
      content.querySelector('.member-plan-price').append(plan.amount);
      content.querySelector('.member-value').textContent = hint;
    } else {
      const method = paymentMethod(value);
      label.className = 'member-method';
      content.innerHTML = '<span class="member-provider-mark"></span><span></span>';
      const mark = content.firstElementChild;
      mark.setAttribute('aria-hidden', 'true');
      mark.classList.add('member-provider-' + value);
      if (site && value === 'alipay') {
        mark.innerHTML = icon('<path d="M4 6h16M12 3v7M6 10h11c-1 5-4.8 10-9.7 10-5.8 0-6.4-6.5-.5-6.5 4.3 0 10.7 4.3 15.2 5.2"/>');
      } else if (value === 'alipay') mark.textContent = '支';
      else mark.innerHTML = icon('<path d="M13.7 14.9c-.9.4-1.9.6-3 .6l-3.5 2 .7-2.9C5.6 13.6 4 11.8 4 9.7 4 6.5 7.2 4 11.1 4c3.8 0 6.9 2.4 7.1 5.4"/><path d="M21 14.1c0 1.4-.9 2.7-2.2 3.5l.5 2-2.4-1.4c-3.1.5-6-1.3-6-4.1 0-2.2 2.3-4 5.1-4s5 1.8 5 4Z"/>');
      content.lastElementChild.textContent = site && value === 'wechat' ? '微信支付' : method.label;
      if (!method.enabled) {
        radio.disabled = true;
        radio.setAttribute('aria-disabled', 'true');
        radio.setAttribute('aria-label', method.label);
        const tag = document.createElement('small');
        tag.className = 'member-method-tag';
        tag.textContent = method.disabledTag;
        const tooltip = document.createElement('span');
        tooltip.id = 'member-method-reason-' + value;
        tooltip.setAttribute('role', 'tooltip');
        tooltip.textContent = method.disabledReason;
        radio.setAttribute('aria-describedby', tooltip.id);
        content.append(tag, tooltip);
      }
    }
    label.append(radio, content);
    return label;
  }

  function orderLine(order, site) {
    const line = document.createElement('span');
    line.className = 'member-order-line';
    line.innerHTML = '<strong></strong><span></span><time></time><span class="member-order-badge"></span>';
    const [name, amount, created, status] = line.children;
    name.textContent = shortTitle(order.subject || order.sku || '会员套餐');
    amount.textContent = '¥' + order.amount;
    if (order.createdAt) {
      created.dateTime = order.createdAt;
      created.textContent = date(order.createdAt);
    }
    status.dataset.status = order.quoteChanged ? 'changed' : order.paymentStatus;
    status.textContent = { CLOSED: '已关闭', PENDING: '待支付', PAID: '已支付', changed: '报价已变更' }[status.dataset.status];
    if (site && !order.quoteChanged && order.entitlementStatus === 'committed') status.textContent = '已生效';
    return line;
  }

  function createOrderPicker(panel, $, choose, site) {
    const trigger = $('orders'), list = $('orderList'), picker = trigger.parentElement;
    const dialog = panel.closest('dialog');
    function close(restoreFocus = false) {
      list.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus({ preventScroll: true });
    }
    function focusItem(item) {
      item.focus({ preventScroll: true });
      item.scrollIntoView({ block: 'nearest' });
    }
    function open() {
      if (!list.childElementCount) return;
      trigger.setAttribute('aria-expanded', 'true');
      list.hidden = false;
      focusItem(list.querySelector('[aria-selected="true"]') || list.firstElementChild);
    }
    trigger.onclick = () => list.hidden ? open() : close();
    trigger.onkeydown = event => {
      if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); open(); }
    };
    list.onkeydown = event => {
      const item = event.target;
      const next = {
        ArrowDown: item.nextElementSibling || list.firstElementChild,
        ArrowUp: item.previousElementSibling || list.lastElementChild,
        Home: list.firstElementChild, End: list.lastElementChild,
      }[event.key];
      if (event.key === 'Escape' || next) {
        event.preventDefault();
        if (next) focusItem(next);
        else close(true);
      }
    };
    list.onclick = event => {
      const item = event.target.closest('[role="option"]');
      if (!item || trigger.disabled) return;
      close(true);
      choose(item.value);
    };
    picker.addEventListener('focusout', event => {
      if (!picker.contains(event.relatedTarget)) close();
    });
    (dialog || document).addEventListener('pointerdown', event => { if (!picker.contains(event.target)) close(); });
    dialog?.addEventListener('close', () => close());
    $('history').addEventListener('toggle', () => { if (!$('history').open) close(); });
    panel.addEventListener('toggle', () => { if (!panel.open) close(); });

    return function renderPicker(orders, selected, busy) {
      const multiple = orders.length > 1 || (!selected && orders.length > 0);
      picker.hidden = !orders.length;
      trigger.hidden = !multiple;
      trigger.disabled = busy;
      $('singleOrder').hidden = multiple;
      if (!multiple || busy) close();
      $('singleOrder').replaceChildren(!multiple && selected ? orderLine(selected, site) : '');
      $('currentOrder').replaceChildren(multiple && selected ? orderLine(selected, site) : '查看历史订单');
      // Polling can reorder the list while it is open. Keep the keyboard cursor on the same order.
      const focused = list.contains(document.activeElement) ? document.activeElement.value : null;
      if (focused && !list.hidden) trigger.focus({ preventScroll: true });
      const items = multiple ? orders.map(order => {
        const item = document.createElement('button');
        item.type = 'button'; item.tabIndex = -1; item.value = order.id;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(order.id === selected?.id));
        item.innerHTML = checkIcon;
        item.prepend(orderLine(order, site));
        return item;
      }) : [];
      list.replaceChildren(...items);
      if (focused && !list.hidden) focusItem(items.find(item => item.value === focused) || items[0]);
    };
  }

  window.createBrclioMembership = function ({ panel, request, nativeAccount, refreshSession, onSessionMissing, openAccount, returnOrder, onBadge, onShow, isBusy }) {
    const client = Boolean(panel.closest('.account-dialog'));
    // Match createOrder's ten-minute duplicate guard. Never expire a bound payment or an unsettled grant locally.
    function unboundDeadline(order) {
      if (order.paymentStatus !== 'PENDING' || order.paymentBound !== false || order.expiresAt ||
          paymentMethod(order.provider)?.enabled !== false) return NaN;
      return Date.parse(order.createdAt) + 10 * 60_000;
    }
    const waiting = order => !order.quoteChanged && order.paymentStatus !== 'CLOSED' &&
      order.entitlementStatus !== 'committed' && !(unboundDeadline(order) <= Date.now());
    panel.innerHTML = client ? clientPanel : sitePanel;
    const $ = key => panel.querySelector('[data-member="' + key + '"]');
    const choice = key => $(key).querySelector('input:checked')?.value;
    const renderPicker = createOrderPicker(panel, $, chooseOrder, !client);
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
          && paymentMethod(draft.provider) ? draft : null;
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
      onBadge(s.badge?.active || false, s.badge?.label || '查看会员状态',
        {known: Boolean(s.badge), permanent: Boolean(s.badge?.permanent), pending: pendingCount(s)});
    }
    function channels(s, provider) {
      const enabled = s.catalog?.channels?.[provider];
      if (!providerEnabled(provider) || !s.catalog?.providers?.includes(provider) || !Array.isArray(enabled)) return [];
      const supported = provider === 'wechat' ? ['native'] : /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? ['wap', 'page'] : ['page', 'wap'];
      return supported.filter(channel => enabled.includes(channel));
    }
    const canPurchase = s => Boolean(s.badge && !s.badge.permanent);
    function updatePurchaseControls(s) {
      updateRewardControls(s);
      const sku = choice('plans'), provider = choice('providers');
      const plan = s.catalog?.products.find(item => item.sku === sku);
      const count = pendingCount(s);
      const pending = Boolean(s.draft || count);
      const bound = selectedOrder(s);
      const permanent = Boolean(s.badge?.permanent);
      const mayPay = canPurchase(s) && s.catalog?.acceptingPayments === true && !s.busy && !isBusy();
      $('plans').hidden = $('payment').hidden = $('availability').hidden = permanent;
      if (!client) {
        $('heading').textContent = permanent ? '我的会员权益' : '开通 / 续费会员';
        $('entitlement').textContent = plan?.entitlement || '';
        $('entitlement').hidden = !$('entitlement').textContent;
      }
      $('scan').hidden = permanent || provider !== 'wechat';
      $('plans').disabled = $('providers').disabled = permanent || s.busy || !plan || pending;
      if (client) {
        $('billing').hidden = permanent;
        $('rules').textContent = permanent ? '永久会员无需续费。' : [...new Set([plan?.entitlement, plan?.description].filter(Boolean))].join('\n');
        $('buy').setAttribute('aria-busy', String(s.busy));
      }
      $('buy').disabled = !mayPay || !s.historyLoaded || !plan || !channels(s, provider).length || pending;
      $('buy').textContent = client && s.busy ? '支付处理中…' : plan ? '确认支付 ¥' + plan.amount : '确认金额并付款';
      $('availability').textContent = !s.catalog ? '请刷新获取当前价格。'
        : !s.catalog.acceptingPayments ? '收款尚未开放。可查看报价、查询已有订单。'
        : pending && !client ? '已有待处理订单。请先查询原订单，避免重复付款。'
        : pending && !count ? '已付款，会员权益待同步。'
        : pending && !s.busy ? '有 ' + count + ' 笔待核实订单，请先核查状态。'
        : !plan || !channels(s, provider).length ? '暂无可购买的套餐或支付方式。'
        : !client && !s.historyLoaded ? '尚未读取订单记录，核对完成后可付款。' : '';
      const retry = bound ? waiting(bound) && bound.paymentStatus === 'PENDING' && (!bound.paymentBound || Date.parse(bound.expiresAt) > Date.now()) : Boolean(s.draft);
      $('reopen').hidden = permanent || !retry;
      $('reopen').disabled = !mayPay || (retry && !providerEnabled((bound || s.draft)?.provider));
      $('reopen').textContent = bound?.paymentBound ? '打开原订单收银台' : '按原报价重试';
    }
    function render(s) {
      if (!current(s)) return;
      const now = Date.now();
      let nextDeadline = Infinity;
      for (const item of s.orders) {
        const deadline = unboundDeadline(item);
        if (deadline > now) nextDeadline = Math.min(nextDeadline, deadline);
        else if (deadline <= now && s.draft?.requestId === item.requestId) remember(s, null);
      }
      const order = selectedOrder(s);
      const empty = !s.draft && !s.orders.length && !validOrderId(s.selected);
      $('history').hidden = empty && !s.historyLoaded;
      $('orderCount').textContent = client ? '会员订单 (' + s.orders.length + ')' : String(s.orders.length);
      renderPicker(s.orders, order, s.busy);
      const ref = $('orderRef').querySelector('code');
      if (ref.textContent !== s.selected) resetCopy();
      ref.textContent = ref.title = s.selected;
      $('orderRef').hidden = !validOrderId(s.selected);
      $('check').hidden = empty;
      if (client) reportBadge(s);
      $('check').disabled = s.busy;
      let detail = '';
      if (s.badge?.permanent && order?.paymentStatus !== 'PAID' && (order || s.draft)) {
        detail = order?.quoteChanged ? '报价已变更。' : order?.paymentStatus === 'CLOSED' ? '订单已关闭。' : '本单待核实。你已是永久会员，无需付款。';
      } else if (order) {
        if (order.quoteChanged) detail = '报价已变更。请确认最新目录价格后重新下单。';
        else if (order.paymentStatus === 'CLOSED') detail = client ? '订单已关闭，可重新选择套餐购买。' : '订单已关闭。可重新选择套餐购买，也可继续核对本单。';
        else if (order.entitlementStatus === 'committed') detail = '已付款，本单会员权益已生效。';
        else if (order.paymentStatus === 'PAID') detail = '已付款，正在确认本单会员权益。';
        else if (!order.paymentBound && !providerEnabled(order.provider)) {
          detail = waiting(order) ? '原付款方式暂不可用，请稍后核查订单状态。' : '本单未生成支付流水，可重新选择付款方式下单。';
        }
        else if (!order.paymentBound) detail = '业务订单已保留，可按原报价重试。';
        else if (Date.parse(order.expiresAt) <= Date.now()) detail = '本单付款时间已过，请查询最终状态。';
        else detail = '等待付款' + (order.expiresAt ? '，请在 ' + date(order.expiresAt) + ' 前完成。' : '。');
      } else if (s.draft && !(client && s.busy)) detail = '下单结果待核对，请先查询或按原报价重试。';
      else if (empty) detail = '暂无会员订单';
      $('orderDetail').textContent = detail;
      clearTimeout(s.expiryTimer);
      const expires = Date.parse(order?.expiresAt);
      if (order?.paymentStatus === 'PENDING' && expires > now) nextDeadline = Math.min(nextDeadline, expires);
      if (Number.isFinite(nextDeadline)) s.expiryTimer = setTimeout(() => render(s), Math.min(nextDeadline - now + 10, 2_147_000_000));
      updatePurchaseControls(s);
    }
    function showMember(s, result) {
      const expires = Date.parse(result.expiresAt);
      s.memberExpiry = expires;
      const active = result.active && expires > Date.now();
      // Older desktop snapshots persisted the compatibility date alone.
      // This fallback controls the panel only. Access still requires a valid grant.
      const permanent = active && (result.permanent === true || result.expiresAt === '9999-12-31T09:59:59.999Z');
      const changedTerm = permanent !== Boolean(s.badge?.permanent);
      const permissions = active ? result.permissions : { xhsOriginalVideo: false, xhsProfileBatch: false };
      const membership = { ...result, active, permissions, ...(permanent ? {permanent: true} : {}) };
      if (client) {
        $('local-policy').hidden = result.localCredential !== true;
        $('local-policy').textContent = permanent
          ? '本机可离线验证会员，退出登录后本地凭证失效。重启客户端或点击刷新可同步会员状态。'
          : '本机可离线验证会员，到期或退出登录后权益失效。重启客户端或点击刷新可同步其他设备上的续费。';
      }
      const expired = client && !active && expires <= Date.now();
      const status = permanent ? '永久会员' : active ? '会员有效至 ' + date(expires) : expired ? '会员已于 ' + date(expires) + ' 到期' : '普通账号';
      $('badge').textContent = status;
      s.badge = { active, permanent, label: active || expired ? status : '普通账号 · 开通会员' };
      reportBadge(s);
      if (changedTerm) { notice(); render(s); }
      else updatePurchaseControls(s);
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
        render(s);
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
    function updateRewardControls(s) {
      $('trial').hidden = Boolean(s.badge?.permanent) || s.rewards?.trial !== 'eligible';
      $('trial').disabled = $('invite').disabled = Boolean(s.rewardAction || isBusy());
      $('trial').textContent = s.rewardAction === 'trial' ? '领取中…' : '免费领取 1 天体验';
      $('invite').textContent = s.inviteCopied ? '链接已复制' : s.rewardAction === 'invite' ? '生成中…'
        : s.rewards?.inviteCode ? '复制邀请链接' : '生成邀请码';
    }
    function showRewards(data) {
      $('rewards').hidden = !data;
      $('claimed').hidden = data?.trial !== 'claimed';
      $('inviteDetails').hidden = !data?.inviteCode;
      $('inviteCode').textContent = data?.inviteCode || '';
      $('rewardNotice').textContent = '';
      $('rewardStats').textContent = data?.inviteCode
        ? `已邀请 ${data.invitedCount} 人 · 首购 ${data.firstPurchaseCount} 人 · 累计获赠 ${data.rewardHours / 24} 天` : '';
    }
    // Rewards have their own loading state. A missing rewards endpoint must
    // leave the catalog, payment watcher and local membership usable.
    async function rewards(s, action = '') {
      if (!current(s) || !panel.open || s.rewardAction || (action && isBusy())) return;
      const revision = ++s.rewardRevision;
      s.rewardAction = action;
      updateRewardControls(s);
      try {
        const data = action ? await api(s, '/' + action, 'POST', { expectedUserId: s.userId }) : await api(s, '/rewards');
        if (!current(s) || revision !== s.rewardRevision) return;
        if (data?.userId !== s.userId || !['eligible', 'claimed', 'ineligible'].includes(data.trial)
            || (data.inviteCode !== null && (typeof data.inviteCode !== 'string' || !/^[A-F0-9]{12}$/.test(data.inviteCode)))
            || ![data.invitedCount, data.firstPurchaseCount, data.rewardHours].every(n => Number.isSafeInteger(n) && n >= 0)
            || (action === 'trial' && data.trial !== 'claimed') || (action === 'invite' && !data.inviteCode)) {
          throw new Error('会员福利信息未能核实。');
        }
        s.rewards = data;
        showRewards(data);
        // A friend can register while this client is running. Only the
        // authenticated membership sync can install the new local credential.
        const newerGift = nativeAccount && (data.rewardHours || data.trial === 'claimed') &&
          Date.parse(data.expiresAt) > Math.max(Date.now(), s.memberExpiry || 0);
        const changedTerm = nativeAccount && Boolean(data.permanent) !== Boolean(s.badge?.permanent);
        if (action === 'trial' || newerGift || changedTerm) {
          // A refresh that started before the claim may still have the old expiry.
          if (action === 'trial' && s.syncing) await s.syncing.catch(() => {});
          if (!current(s)) return;
          const member = await refreshMember(s, true).catch(() => null);
          if (!current(s)) return;
          if (!member?.active && (action === 'trial' || newerGift)) $('rewardNotice').textContent = '福利已到账，请刷新同步会员有效期。';
        }
      } catch {
        if (current(s) && revision === s.rewardRevision && s.rewards) {
          $('rewardNotice').textContent = action ? '暂未确认操作结果，请刷新会员状态后重试。' : '福利信息未能更新，请稍后刷新。';
        }
      } finally {
        if (current(s) && revision === s.rewardRevision) {
          s.rewardAction = '';
          updateRewardControls(s);
        }
      }
    }
    async function loadCatalog(s) {
      const data = await api(s, '/catalog');
      if (!current(s)) return;
      if (data.userId !== s.userId || data.mode !== 'live' || data.currency !== 'CNY' || !Array.isArray(data.products) || !Array.isArray(data.providers)) throw new Error('未能获取人民币会员报价。');
      const selectedPlan = choice('plans'), selectedProvider = choice('providers');
      const products = data.products.filter(p => p.enabled !== false && typeof p.subject === 'string' && typeof p.sku === 'string' && validAmount(p.amount));
      s.catalog = { ...data, products: products.sort((a, b) => planRank(a.sku) - planRank(b.sku)) };
      s.catalogReadAt = Date.now();
      const providers = PAYMENT_METHODS.map(method => method.id).filter(id => channels(s, id).length);
      const sku = products.some(p => p.sku === selectedPlan) ? selectedPlan : products[0]?.sku;
      const provider = providers.includes(selectedProvider) ? selectedProvider : providers[0];
      const focus = panel.contains(document.activeElement) && document.activeElement.type === 'radio' ? document.activeElement : null;
      const recommended = products.find(p => p.recommended === true) || products.find(p => p.sku === 'member_year');
      $('plans').querySelector('.member-plans').replaceChildren(...products.map(plan =>
        makeChoice('plans', plan.sku, plan.sku === sku, { plan, recommended: plan === recommended })));
      const methods = PAYMENT_METHODS.filter(method => !method.enabled || providers.includes(method.id));
      $('providers').querySelector('.member-methods').replaceChildren(...methods.map(({ id }) =>
        makeChoice('providers', id, id === provider, { site: !client })));
      if (focus) Array.from(panel.querySelectorAll('input[type="radio"]')).find(input => input.name === focus.name && input.value === focus.value)?.focus({preventScroll:true});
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
      // A request ID is bound to its original provider. Only release an unmatched local attempt after checking history.
      if (s.draft && !s.draft.orderId && !draftOrder && !providerEnabled(s.draft.provider)) remember(s, null);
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
          if (s.draft?.requestId === order.requestId) {
            remember(s, null);
            updatePurchaseControls(s);
          }
          stopWait(s); notice('本单会员权益已生效，账号权限已刷新。');
        } else if (!waiting(order) || !order.paymentBound) {
          stopWait(s); notice();
        } else if (s.badge?.permanent) notice('正在核对本单状态。');
        else notice(order.paymentStatus === 'PAID' ? '已付款，正在等待本单权益开通。' : '正在等待付款结果。');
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
        if (s.badge?.permanent) {
          if (result[0].status === 'rejected' || result[1].status === 'rejected') notice('部分会员信息未能同步，请稍后刷新。');
          else if (explicit) notice('会员状态与订单已刷新。');
        } else if (result.some(item => item.status === 'rejected')) notice('部分会员信息未能同步。请刷新会员与订单后再购买。');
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
      if (!current(s) || !canPurchase(s) || s.busy || isBusy() || s.catalog?.acceptingPayments !== true || !providerEnabled(input.provider)) return;
      const retry = s.draft?.requestId === input.requestId || s.orders.some(order => order.requestId === input.requestId);
      if (client) $('history').open = true;
      s.busy = true; render(s);
      if (Date.now() - s.catalogReadAt >= 30000) {
        try {
          await loadCatalog(s);
          if (!current(s)) return;
          if (!canPurchase(s)) { s.busy = false; render(s); return; }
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
        if (result.code === 'PERMANENT_MEMBER') {
          if (!order) remember(s, null);
          await refreshMember(s, true).catch(() => {});
          if (current(s)) notice('当前账号已是永久会员，无需续费。');
          return;
        }
        if (!canPurchase(s)) return;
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
        stopWait(session); clearTimeout(session.memberTimer); clearTimeout(session.expiryTimer);
        clearTimeout(session.inviteCopied); session.controller.abort();
      }
      session = null;
      showRewards(null);
      $('badge').textContent = '正在读取会员状态…';
      $('history').hidden = true; notice(); onBadge(false, '查看会员状态', {known:false, pending:0});
      if (client) {
        $('local-policy').hidden = true;
        $('history').open = Boolean(returnId);
      }
      $('plans').querySelector('.member-plans').replaceChildren();
      $('providers').querySelector('.member-methods').replaceChildren();
      renderPicker([], null, false);
      resetCopy();
      window.dispatchEvent(new CustomEvent('brclio:membership-state', { detail: null }));
      if (!userId) { panel.open = false; return; }
      const s = session = { userId, controller: new AbortController(), draft: previous(userId), orders: [],
        selected: returnId, returned: Boolean(returnId), catalog: null, busy: false, orderRevision: 0, memberRevision: 0, rewardRevision: 0 };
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
      void rewards(s);
      if (s.loading) void s.loading.then(() => { if (current(s) && !s.catalog && !s.badge?.permanent) void loadCatalog(s).catch(() => notice('报价暂不可用，请刷新重试。')); });
      else void reload(s);
    });
    $('plans').onchange = $('providers').onchange = () => { if (session) updatePurchaseControls(session); };
    let copyTimer;
    function resetCopy() {
      clearTimeout(copyTimer);
      $('copyOrder').removeAttribute('data-copied');
      $('copyOrder').title = '复制订单号';
      $('copied').textContent = '';
    }
    if (client) $('history').addEventListener('toggle', () => { if (!$('history').open) resetCopy(); });
    $('copyOrder').onclick = async () => {
      const s = session, id = s?.selected;
      if (!validOrderId(id)) return;
      resetCopy();
      try {
        if (window.BrclioHost?.copyText) await window.BrclioHost.copyText(id);
        else await navigator.clipboard.writeText(id);
        if (!current(s) || s.selected !== id) return;
        $('copyOrder').dataset.copied = 'true';
        $('copyOrder').title = $('copied').textContent = '已复制';
        copyTimer = setTimeout(resetCopy, 1800);
      } catch {
        if (current(s) && s.selected === id) $('copied').textContent = '复制失败，可选中订单号复制。';
      }
    };
    $('trial').onclick = () => {
      if (session?.rewards?.trial === 'eligible' && !session.badge?.permanent) void rewards(session, 'trial');
    };
    $('invite').onclick = async () => {
      const s = session;
      if (!s?.rewards || $('invite').disabled) return;
      const code = s.rewards.inviteCode;
      if (!code) return rewards(s, 'invite');
      const link = 'https://tools.brclio.com/account?invite=' + code;
      try {
        if (window.BrclioHost?.copyText) await window.BrclioHost.copyText(link);
        else await navigator.clipboard.writeText(link);
        if (!current(s)) return;
        $('rewardNotice').textContent = '';
        clearTimeout(s.inviteCopied);
        s.inviteCopied = setTimeout(() => {
          s.inviteCopied = null;
          if (current(s)) updateRewardControls(s);
        }, 1800);
        updateRewardControls(s);
      } catch {
        if (current(s)) $('rewardNotice').textContent = '复制失败，可选中邀请码手动复制。';
      }
    };
    $('refresh').onclick = () => {
      if (!session) return;
      void rewards(session);
      void reload(session, true);
    };
    function chooseOrder(id) {
      if (!session) return;
      watch(session, id); render(session);
    }
    $('check').onclick = () => {
      if (!session) return;
      if (validOrderId(session.selected)) watch(session, session.selected);
      else void reload(session, true);
    };
    $('buy').onclick = () => {
      const s = session;
      if (!s || $('buy').disabled || s.draft || s.orders.some(waiting)) return;
      const sku = choice('plans'), provider = choice('providers');
      const plan = s.catalog.products.find(item => item.sku === sku);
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
