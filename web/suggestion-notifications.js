/* Brclio suggestion inbox · © 2026 Brclio · CC BY-NC-SA 4.0 */
(() => {
  'use strict';
  const bell = document.getElementById('notification-button');
  if (!bell || window.AndroidBridge?.postMessage) return;

  const dialog = document.getElementById('notification-dialog');
  const badge = document.getElementById('notification-count');
  const summary = document.getElementById('notification-summary');
  const status = document.getElementById('notification-status');
  const list = document.getElementById('notification-list');
  const readAll = document.getElementById('notification-read-all');
  const refresh = document.getElementById('notification-refresh');
  const more = document.getElementById('notification-more');
  const path = '/api/account/suggestions/notifications';
  const formatTime = new Intl.DateTimeFormat('zh-CN', {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
  let owner = null, operation = null, nextCursor = null, latestId = 0, unread = 0;
  let pollTimer, lastAttempt = Date.now();
  bell.hidden = false;

  function message(text = '', error = false) {
    status.hidden = !text;
    status.textContent = text;
    status.classList.toggle('notification-error', error);
  }

  function updateControls() {
    badge.textContent = unread > 99 ? '99+' : String(unread);
    badge.hidden = !unread;
    const label = unread ? '消息通知，' + unread + ' 条未读' : '消息通知';
    bell.title = label;
    bell.setAttribute('aria-label', label);
    summary.textContent = unread ? unread + ' 条未读' : '暂无未读消息';
    readAll.hidden = !unread || !latestId;
    more.hidden = !nextCursor;
    for (const button of [refresh, readAll, more]) button.disabled = Boolean(operation);
    for (const item of list.querySelectorAll('button')) item.disabled = Boolean(operation);
    list.setAttribute('aria-busy', String(Boolean(operation)));
  }

  function clearList() {
    list.replaceChildren();
    nextCursor = null;
    latestId = 0;
    message();
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (owner && !document.hidden && !dialog.open) {
      pollTimer = setTimeout(() => void loadPage(), 120000);
    }
  }

  function acceptOwner(id) {
    if (owner === id) return;
    operation = null;
    clearTimeout(pollTimer);
    owner = id;
    unread = 0;
    if (dialog.open) dialog.close();
    clearList();
    updateControls();
    if (owner && !document.hidden) void loadPage();
  }

  function errorMessage(error) {
    return String(error?.message || '消息暂时无法读取，请重试。').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  }

  function resyncAccount() {
    acceptOwner(null);
    void window.BrclioAccountSession?.refresh().catch(() => {});
  }
  function accountChanged(text) {
    return /请先登录|会话已(?:过期|失效|更新)|账号已(?:变更|切换)|账号状态已变化/.test(text);
  }

  function entry(item) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'notification-item';
    button.dataset.notificationId = item.id;
    button.dataset.unread = String(!item.read);
    const heading = document.createElement('strong');
    const marker = document.createElement('span');
    marker.className = 'notification-marker';
    marker.setAttribute('role', 'img');
    marker.setAttribute('aria-label', '未读');
    heading.append(marker, item.author + (item.type === 'reply' ? ' 回复了你的评论' : ' 评论了你的建议'));
    const excerpt = document.createElement('span');
    excerpt.className = 'notification-excerpt';
    excerpt.textContent = item.text;
    const footer = document.createElement('span');
    footer.className = 'notification-meta';
    const title = document.createElement('span');
    title.textContent = item.topicTitle;
    const time = document.createElement('time');
    const created = new Date(item.createdAt);
    if (Number.isFinite(created.getTime())) {
      time.dateTime = created.toISOString();
      time.textContent = formatTime.format(created);
    }
    footer.append(title, time);
    button.append(heading, excerpt, footer);
    button.onclick = async () => {
      if (operation || !owner) return;
      if (button.dataset.unread === 'true' && !await markRead({id: item.id})) return;
      if (!dialog.open || !owner) return;
      dialog.close();
      window.dispatchEvent(new CustomEvent('brclio:open-suggestion', {detail: {
        topicId: item.topicId, commentId: item.commentId, commentPage: item.commentPage, userId: owner
      }}));
    };
    row.append(button);
    return row;
  }

  async function loadPage(cursor = null) {
    if (!owner || operation) return;
    const token = operation = {fromDialog: dialog.open};
    lastAttempt = Date.now();
    if (dialog.open) message('正在读取消息…');
    updateControls();
    try {
      const result = await window.BrclioHost.accountRequest({path: cursor ? path + '?cursor=' + cursor : path, method: 'GET'});
      if (operation !== token) return;
      // Another browser tab can change the cookie while this toolbar still shows the previous user.
      if (result.userId && result.userId !== owner) { resyncAccount(); return; }
      if (result.userId !== owner || !Array.isArray(result.items)) throw new Error('消息服务暂不可用，请稍后刷新。');
      unread = result.unreadCount;
      if (dialog.open) {
        if (!cursor) {
          list.replaceChildren();
          latestId = result.latestId;
        }
        list.append(...result.items.map(entry));
        nextCursor = result.nextCursor;
        message(list.childElementCount ? '' : '还没有消息。有人评论你的建议或回复你时，会显示在这里。');
      }
    } catch (error) {
      if (operation !== token) return;
      const text = errorMessage(error);
      if (accountChanged(text)) { resyncAccount(); return; }
      if (dialog.open) message(text === '未找到建议页面' ? '当前服务版本暂未提供消息通知。' : text, true);
    } finally {
      if (operation === token) { operation = null; updateControls(); schedulePoll(); }
    }
  }

  async function markRead(selection) {
    if (!owner || operation) return false;
    const token = operation = {fromDialog: true};
    updateControls();
    try {
      const result = await window.BrclioHost.accountRequest({path: path + '/read', method: 'PUT',
        body: {...selection, expectedUserId: owner}});
      if (operation !== token) return false;
      unread = result.unreadCount;
      for (const item of list.querySelectorAll('[data-unread="true"]')) {
        const id = Number(item.dataset.notificationId);
        if (id === selection.id || id <= selection.throughId) item.dataset.unread = 'false';
      }
      message(selection.throughId ? '已标记为已读。' : '');
      return true;
    } catch (error) {
      if (operation === token) {
        const text = errorMessage(error);
        if (accountChanged(text)) resyncAccount();
        else message(text, true);
      }
      return false;
    } finally {
      if (operation === token) { operation = null; updateControls(); }
    }
  }

  window.addEventListener('brclio:account-state', event => acceptOwner(event.detail?.userId || null));
  bell.onclick = () => {
    if (!owner) { document.getElementById('account-button')?.click(); return; }
    clearTimeout(pollTimer);
    clearList();
    dialog.showModal();
    message('正在读取消息…');
    updateControls();
    void loadPage();
  };
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    if (operation?.fromDialog) operation = null;
    clearList();
    updateControls();
    schedulePoll();
  });
  refresh.onclick = () => void loadPage();
  more.onclick = () => void loadPage(nextCursor);
  readAll.onclick = () => void markRead({throughId: latestId});
  function onReturn() {
    if (document.hidden) { clearTimeout(pollTimer); return; }
    if (Date.now() - lastAttempt > 10000) {
      if (owner && !dialog.open) { void loadPage(); return; }
      // Browser sessions can change in another tab, including while this inbox is open.
      if (location.protocol === 'https:') {
        lastAttempt = Date.now();
        void window.BrclioAccountSession?.refresh().catch(() => {});
      }
    }
    schedulePoll();
  }
  document.addEventListener('visibilitychange', onReturn);
  window.addEventListener('focus', onReturn);
  updateControls();
})();
