/* Brclio shared suggestions · © 2026 Brclio · CC BY-NC-SA 4.0 */
(() => {
  'use strict';
  const root = document.getElementById('view-suggestions');
  if (!root || window.AndroidBridge?.postMessage) return;

  const base = '/api/account/suggestions';
  const request = (path, method = 'GET', body) =>
    window.BrclioHost.accountRequest({ path, method, ...(body === undefined ? {} : { body }) });
  // Use a separate database so a long discussion history does not consume the
  // localStorage space used by settings. Some embedded origins disable IndexedDB.
  const suggestionCache = (() => {
    let opening;
    function database() {
      if (opening) return opening;
      opening = new Promise(resolve => {
        try {
          const request = indexedDB.open('brclio-suggestions-v1', 1);
          request.onupgradeneeded = () => request.result.createObjectStore('snapshots');
          request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => { db.close(); opening = null; };
            resolve(db);
          };
          request.onerror = request.onblocked = () => resolve(null);
        } catch { resolve(null); }
      });
      return opening;
    }
    const pending = new Map();
    const memory = new Map();
    function backup(key) {
      if (memory.has(key)) return memory.get(key);
      try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
    }
    return {
      async get(key) {
        if (pending.has(key)) await pending.get(key);
        const fallback = backup(key);
        if (fallback != null) return fallback;
        const db = await database();
        if (!db) return null;
        return new Promise(resolve => {
          try {
            const request = db.transaction('snapshots').objectStore('snapshots').get(key);
            request.onsuccess = () => resolve(request.result ?? null);
            request.onerror = () => resolve(null);
          } catch { resolve(null); }
        });
      },
      async put(key, value, merge) {
        const snapshot = structuredClone(value);
        // A newer accepted vote or comment must be written after the older read.
        const previous = pending.get(key);
        const saving = (async () => {
          if (previous) await previous;
          const db = await database();
          // The read and merge share a transaction, so separate app windows
          // cannot discard each other's already-fetched pages.
          const fallback = backup(key);
          let record = snapshot, merged = false;
          const saved = db && await new Promise(resolve => {
            try {
              const tx = db.transaction('snapshots', 'readwrite');
              const snapshots = tx.objectStore('snapshots');
              if (merge) {
                const read = snapshots.get(key);
                read.onsuccess = () => {
                  record = merge(fallback ?? read.result, snapshot);
                  merged = true;
                  snapshots.put(record, key);
                };
              } else snapshots.put(record, key);
              tx.oncomplete = () => resolve(true);
              tx.onabort = tx.onerror = () => resolve(false);
            } catch { resolve(false); }
          });
          if (saved) {
            memory.delete(key);
            try { localStorage.removeItem(key); } catch { /* No fallback store. */ }
          } else {
            if (merge && !merged) record = merge(fallback, snapshot);
            try { localStorage.setItem(key, JSON.stringify(record)); memory.delete(key); }
            catch { memory.set(key, record); }
          }
        })();
        pending.set(key, saving);
        try { await saving; }
        finally { if (pending.get(key) === saving) pending.delete(key); }
      },
    };
  })();
  // The desktop account bridge shares eight request slots with login, votes and comments.
  // Leave slots free for account actions when someone switches quickly between ideas.
  let availableDetailReads = 3;
  const waitingDetailReads = [];
  async function scheduleDetailRead(read) {
    if (availableDetailReads) availableDetailReads--;
    else await new Promise(resolve => waitingDetailReads.push(resolve));
    try { return await read(); }
    finally {
      const next = waitingDetailReads.shift();
      if (next) next();
      else availableDetailReads++;
    }
  }
  const pagePath = (path, cursor) => cursor ? path + '?cursor=' + encodeURIComponent(cursor) : path;
  const formatTime = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
  });
  function dateText(value) {
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? '' : formatTime.format(date);
  }
  function notice(node, message = '', error = false) {
    node.textContent = message;
    node.hidden = !message;
    node.classList.toggle('sg-error', error);
  }
  function errorText(error) {
    return String(error?.message || '请求失败，请重试。').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  }
  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }
  const refreshIcon = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 1 0-1.8 7.6M20 4v6h-6"/></svg>';
  const closeIcon = '<svg class="icon" aria-hidden="true"><use href="#i-close"/></svg>';
  const completionBadge = `<span class="sg-completion" hidden>
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg><span></span>
  </span>`;
  function showCompletion(node, completed) {
    node.hidden = false;
    node.dataset.completed = String(completed);
    node.querySelector('span').textContent = completed ? '已完成' : '未完成';
  }
  function showCategory(node, category) {
    node.textContent = category || '功能建议';
    node.title = node.textContent;
    node.dataset.tone = /体验|效率|优化/.test(category) ? 'green' : /功能|新工具/.test(category) ? 'blue' : 'neutral';
  }
  function showAvatar(node, author) {
    const initial = Array.from(author?.trim() || '用')[0];
    node.textContent = initial;
    node.dataset.color = String(Array.from(author || initial).reduce((sum, letter) => sum + letter.codePointAt(0), 0) % 4);
    node.setAttribute('aria-hidden', 'true');
  }
  function clickedBackdrop(event, dialog) {
    if (event.target !== dialog) return false;
    const box = dialog.getBoundingClientRect();
    return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
  }

  // The shell and all account requests are lazy. Visiting the other tools does not load the square.
  let active = false, sessionVersion = 0, summaryVersion = 0, owner, mounted, pendingTarget;
  let workspace, loginPanel, sessionStatus, sessionRetry, visited = false;
  function prepare() {
    if (workspace) return;
    root.innerHTML = `
      <div class="page-heading">
        <span class="tool-icon" aria-hidden="true"><svg class="icon"><use href="#i-discussion"/></svg></span>
        <div><h1 id="suggestions-heading">功能建议广场</h1><p>在这里提出新功能，看看其他用户的评分和讨论。</p></div>
      </div>
      <p class="sg-status" role="status" data-session-status></p>
      <button type="button" class="button button-outline" data-session-retry hidden>重试连接</button>
      <div class="sg-welcome" data-login-panel hidden>
        <div><h2>登录后加入广场</h2><p>所有登录用户都可以查看建议、给建议打分和留言。</p></div>
        <button type="button" class="button button-primary">登录账号</button>
      </div>
      <div data-workspace hidden></div>`;
    workspace = root.querySelector('[data-workspace]');
    loginPanel = root.querySelector('[data-login-panel]');
    sessionStatus = root.querySelector('[data-session-status]');
    sessionRetry = root.querySelector('[data-session-retry]');
    loginPanel.querySelector('button').onclick = () => document.getElementById('account-button')?.click();
    sessionRetry.onclick = () => checkSession();
  }
  function setOwner(id, canManage = false) {
    if (owner !== id) {
      if (visited) mounted?.leave();
      visited = false;
      owner = id;
      workspace.replaceChildren();
      mounted = id ? mountBoard(id) : null;
    }
    mounted?.setManagement(canManage);
    notice(sessionStatus);
    sessionRetry.hidden = true;
    loginPanel.hidden = Boolean(id);
    workspace.hidden = !id;
    if (mounted && !visited) {
      visited = true;
      void mounted.visit();
    }
    if (pendingTarget) {
      if (active && id && pendingTarget.userId === id) mounted.open(pendingTarget.topicId, pendingTarget);
      pendingTarget = null;
    }
  }
  async function checkSession(fresh = false) {
    const version = ++sessionVersion;
    const account = window.BrclioAccountSession;
    workspace.hidden = loginPanel.hidden = sessionRetry.hidden = true;
    notice(sessionStatus, '正在读取账号…');
    try {
      // A restarted desktop can identify its own previously verified cache
      // locally while the normal startup session request is still in flight.
      const localId = await window.BrclioHost?.cachedSuggestionOwner?.().catch(() => null);
      if (version !== sessionVersion) return;
      const known = account?.currentUserId?.();
      if (localId && (known === undefined || known === localId)) {
        setOwner(localId, known === localId && account?.canManageSuggestions?.());
        if (known === localId) return;
      }
      const startup = !fresh && account?.ready ? account.ready() : null;
      const session = await (startup ?? account?.refresh() ?? request('/api/account/session'));
      if (version === sessionVersion) setOwner(session.user?.id || null, session.canManageSuggestions);
    } catch (error) {
      if (version !== sessionVersion || !workspace.hidden) return;
      notice(sessionStatus, errorText(error), true);
      sessionRetry.hidden = false;
    }
  }
  function enter() {
    active = true;
    prepare();
    void checkSession();
  }
  function leave() {
    active = false;
    sessionVersion++;
    pendingTarget = null;
    if (visited) mounted?.leave();
    visited = false;
  }
  window.addEventListener('brclio:view', event => {
    const next = event.detail?.name === 'suggestions';
    if (next === active) return;
    if (next) enter();
    else leave();
  });
  window.addEventListener('pagehide', () => { if (active) leave(); });
  window.addEventListener('pageshow', event => {
    if (event.persisted && !root.hidden && !active) enter();
  });
  window.addEventListener('brclio:account-state', event => {
    const id = event.detail?.userId || null;
    if (event.detail?.known === false || !workspace) return;
    const canManage = window.BrclioAccountSession?.canManageSuggestions?.();
    // A verified online session can arrive after the same user's offline identity.
    if (id === owner) { mounted?.setManagement(canManage); return; }
    sessionVersion++;
    if (active) setOwner(id, canManage);
    else { owner = undefined; mounted = null; workspace.replaceChildren(); }
  });

  window.addEventListener('brclio:external-account-change', event => {
    if (!active || owner === undefined || owner === event.detail.userId) return;
    // Another web tab changed the shared cookie. Detach the old account and its
    // pending reads before accepting a new rating or restoring another cache.
    setOwner(null);
    void checkSession(true);
  });

  window.addEventListener('brclio:open-suggestion', event => {
    const target = event.detail;
    if (!target?.topicId || !target.userId) return;
    if (active && mounted && !workspace.hidden && owner === target.userId) {
      mounted.open(target.topicId, target);
    } else {
      pendingTarget = target;
      window.dispatchEvent(new CustomEvent('brclio:navigate', { detail: { name: 'suggestions' } }));
    }
  });

  function mountBoard(userId) {
    const board = document.createElement('div');
    board.innerHTML = `
      <div class="sg-toolbar">
        <h2>全部建议 <span class="sg-count" hidden></span></h2><span class="sg-order">最新发布</span>
        <button class="icon-button sg-icon-btn" data-refresh type="button" aria-label="刷新" title="刷新建议">${refreshIcon}</button>
        <button class="button button-primary" data-compose type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="suggestions-form"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>写建议</button>
      </div>
      <dialog class="modal-content sg-compose-dialog" aria-labelledby="sg-compose-title">
      <form class="sg-form sg-composer" id="suggestions-form" hidden>
        <header class="sg-compose-heading"><h2 id="sg-compose-title">写建议</h2></header>
        <div class="sg-fields">
          <label>建议名称<input name="title" maxlength="100" required placeholder="用一句话概括你想要的功能"></label>
          <label>类别（选填）<input name="category" maxlength="40" placeholder="选择下方类别或自定义"></label>
        </div>
        <div class="sg-category-options" role="group" aria-label="常用类别">
          <button type="button" data-category-option>效率体验</button><button type="button" data-category-option>新工具</button><button type="button" data-category-option>界面优化</button>
          <button type="button" data-category-option>功能改进</button><button type="button" data-category-option>性能优化</button><button type="button" data-category-option>账号同步</button>
          <button type="button" data-category-option data-custom-category>自定义</button>
        </div>
        <label>描述<textarea name="description" rows="4" maxlength="3000" required placeholder="你在什么场景下需要它？希望怎样使用？"></textarea></label>
        <p class="sg-status" role="status" hidden></p>
        <div class="sg-actions"><button type="button" class="button button-outline" data-cancel>取消</button>
          <button type="submit" class="button button-primary">发布建议</button></div>
      </form></dialog>
      <p class="sg-status" role="status" data-published hidden></p>
      <div class="sg-list" aria-label="功能建议"></div>
      <p class="sg-status" role="status" data-list-status hidden></p>
      <button class="button button-outline sg-more" type="button" data-more hidden>加载更多建议</button>`;
    workspace.append(board);
    const find = selector => board.querySelector(selector);
    const form = find('form'), compose = find('[data-compose]'), refresh = find('[data-refresh]');
    const composeDialog = form.closest('dialog');
    const list = find('.sg-list'), more = find('[data-more]'), listStatus = find('[data-list-status]');
    const cards = new Map(), discussions = new Map();
    // The service numbers stable pages from oldest to newest. The first request
    // returns the newest page, whose number is the preceding cursor plus one.
    const pages = new Map();
    const prefix = 'brclio.suggestions.list.v1.';
    const accountKey = encodeURIComponent(userId);
    const cacheKey = prefix + 'pages.' + accountKey;
    const visitKey = prefix + 'visit.' + accountKey;
    const day = 24 * 60 * 60 * 1000;
    let visitedAt = 0, refreshAfter = 0, visitVersion = 0;
    let restoring, restored = false, rendered = false;
    let selected, canManage = false;
    function setManagement(allowed = false) {
      if (canManage === allowed) return;
      canManage = allowed === true;
      selected?.controls();
    }
    function validTopics(items) {
      return Array.isArray(items) && items.every(item => item && typeof item.id === 'string' &&
        typeof item.title === 'string' && (!item.ratingCount || Number.isFinite(item.averageRating)));
    }
    function savedPages(value) {
      const records = Array.isArray(value) ? value.filter(row => Array.isArray(row) &&
        Number.isSafeInteger(row[0]) && row[0] > 0 && validTopics(row[1])) : [];
      return new Map(records);
    }
    function restoreCache() {
      restoring ??= suggestionCache.get(cacheKey).then(saved => {
        if (!board.isConnected) return;
        for (const [number, items] of savedPages(saved)) {
          // A deep link may already have supplied a newer topic summary.
          pages.set(number, items.map(item => cards.get(item.id)?.item ?? item));
        }
        restored = true; controls();
      });
      return restoring;
    }
    function recordVisit(entering) {
      const now = Date.now();
      try {
        const saved = JSON.parse(localStorage.getItem(visitKey));
        if (Number.isFinite(saved?.visitedAt)) visitedAt = Math.max(visitedAt, saved.visitedAt);
        if (Number.isFinite(saved?.refreshAfter)) refreshAfter = Math.max(refreshAfter, saved.refreshAfter);
      } catch { /* Keep the in-memory record if persistent storage is unavailable. */ }
      const expired = entering && (!visitedAt || now - visitedAt > day);
      if (expired) refreshAfter = now;
      visitedAt = Math.max(visitedAt, now);
      try { localStorage.setItem(visitKey, JSON.stringify({ visitedAt, refreshAfter })); }
      catch { /* The in-memory visit state still applies. */ }
      return expired;
    }
    function pageNumbers(records = pages) { return Array.from(records.keys()).sort((a, b) => b - a); }
    function applyListChange(records, change) {
      if (change.pages) {
        for (const number of change.removed) records.delete(number);
        for (const [number, items] of change.pages) records.set(number, items);
        return;
      }
      const topic = change.topic;
      for (const items of records.values()) {
        const index = items.findIndex(item => item.id === topic.id);
        if (index !== -1) { items[index] = topic; return; }
      }
      if (change.published) {
        // A successful local post joins the newest page, following the API's
        // ten-topic page size until the next read confirms its server position.
        let number = pageNumbers(records)[0] || 1;
        if (records.get(number)?.length >= 10) number++;
        records.set(number, [topic, ...(records.get(number) || [])]);
      }
    }
    function saveChange(change) {
      applyListChange(pages, change);
      return suggestionCache.put(cacheKey, change, (stored, patch) => {
        const latest = savedPages(stored);
        applyListChange(latest, patch);
        return Array.from(latest);
      });
    }
    async function updateSummary(item) {
      const card = cardFor(item);
      await restoreCache();
      if (board.isConnected) await saveChange({ topic: card.item });
    }
    function openDiscussion(id, target) {
      if (composeDialog.open) toggleForm(false);
      let discussion = discussions.get(id);
      if (!discussion) {
        discussion = makeDiscussion(id, userId, board, updateSummary, () => {
          if (selected === discussion) selected = null;
          if (!discussion.keep() && discussions.get(id) === discussion) {
            discussion.remove(); discussions.delete(id);
          }
        }, () => refreshAfter, () => canManage);
        discussions.set(id, discussion);
      }
      if (selected && selected !== discussion) selected.close();
      selected = discussion;
      discussion.open(cards.get(id)?.item, target);
    }
    let cursor = null, listing = false, posting = false, postId;
    function controls() {
      refresh.disabled = more.disabled = listing || posting;
      form.querySelector('button[type=submit]').disabled = !restored || listing || posting;
      compose.disabled = posting;
      for (const field of form.querySelectorAll('input,textarea,[data-cancel],[data-category-option]')) field.disabled = posting;
    }
    function toggleForm(open) {
      form.hidden = !open;
      compose.setAttribute('aria-expanded', String(open));
      if (open) {
        composeDialog.showModal(); form.elements.title.focus(); notice(find('[data-published]'));
      } else {
        composeDialog.close(); compose.focus();
      }
    }
    compose.onclick = () => toggleForm(form.hidden);
    find('[data-cancel]').onclick = () => toggleForm(false);
    composeDialog.addEventListener('cancel', event => {
      event.preventDefault();
      if (!posting) toggleForm(false);
    });
    composeDialog.addEventListener('click', event => {
      if (!posting && clickedBackdrop(event, composeDialog)) toggleForm(false);
    });
    const category = form.elements.category;
    const presets = Array.from(form.querySelectorAll('[data-category-option]:not([data-custom-category])'));
    const custom = find('[data-custom-category]');
    let customCategory = '';
    function updateCategoryOptions() {
      const value = category.value.trim();
      const preset = presets.find(option => option.textContent === value);
      for (const option of presets) option.setAttribute('aria-pressed', String(option === preset));
      if (!preset) customCategory = category.value;
      custom.setAttribute('aria-pressed', String(!preset && Boolean(value)));
    }
    category.oninput = updateCategoryOptions;
    updateCategoryOptions();
    for (const option of presets) {
      option.onclick = () => {
        category.value = option.textContent;
        category.dispatchEvent(new Event('input', { bubbles: true }));
        form.elements.description.focus();
      };
    }
    custom.onclick = () => {
      category.value = customCategory;
      category.dispatchEvent(new Event('input', { bubbles: true }));
      custom.setAttribute('aria-pressed', 'true');
      category.focus();
    };
    form.oninput = () => { postId = undefined; notice(form.querySelector('[role=status]')); };

    function cardFor(item, version = summaryVersion) {
      let card = cards.get(item.id);
      if (!card) {
        card = makeCard(() => openDiscussion(item.id));
        cards.set(item.id, card);
      }
      if (card.item !== item && card.version <= version) card.update(item);
      return card;
    }
    function renderPages() {
      rendered = true;
      const numbers = pageNumbers(), ids = new Set(), nodes = [];
      for (const number of numbers) {
        for (const item of pages.get(number)) {
          if (ids.has(item.id)) continue;
          ids.add(item.id); nodes.push(cardFor(item).node);
        }
      }
      for (const id of cards.keys()) if (!ids.has(id) && !discussions.has(id)) cards.delete(id);
      list.replaceChildren(...nodes);
      const count = find('.sg-count');
      const newest = numbers[0];
      count.textContent = newest ? String((newest - 1) * 10 + pages.get(newest).length) : '0';
      count.hidden = false;
      cursor = numbers[0] || 0;
      while (cursor && pages.has(cursor)) cursor--;
      more.hidden = !cursor;
      notice(listStatus, ids.size ? '' : '还没有功能建议。点击「写建议」，发布第一个想法。');
    }
    async function loadList(append = false) {
      if (listing || posting || (append && !cursor)) return;
      listing = true; controls();
      if (!pages.size || append) notice(listStatus, '正在加载建议…');
      try {
        await restoreCache();
        if (!board.isConnected || !active) return;
        if (!rendered && pages.size) renderPages();
        const version = summaryVersion;
        const result = await request(pagePath(base, append && cursor));
        if (!board.isConnected || !active) return;
        const number = (result.nextCursor ?? 0) + 1;
        if (!Number.isSafeInteger(number) || number < 1 || (append && number !== cursor) || !validTopics(result.items)) {
          throw new Error('建议列表数据无效。');
        }
        const fetched = new Map([[number, result.items]]);
        if (!append) {
          // Refresh only pages the reader has already retrieved. A gap after
          // many new posts remains available through the normal paging button.
          for (const previous of pageNumbers()) {
            if (previous >= number) continue;
            const page = await request(pagePath(base, previous));
            if (!board.isConnected || !active) return;
            if ((page.nextCursor ?? 0) + 1 !== previous || !validTopics(page.items)) throw new Error('建议列表数据无效。');
            fetched.set(previous, page.items);
          }
        }
        for (const [key, items] of fetched) fetched.set(key, items.map(item => cardFor(item, version).item));
        // Only prune pages this window already knew were beyond the server head.
        // Another window may have published a new page since our read began.
        const removed = append ? [] : pageNumbers().filter(previous => previous > number);
        await saveChange({ pages: Array.from(fetched), removed });
        if (board.isConnected) renderPages();
      } catch (error) {
        if (!board.isConnected) return;
        notice(listStatus, errorText(error) + ' 可再次加载或刷新。', true);
      } finally { listing = false; controls(); }
    }
    async function visit() {
      const current = ++visitVersion;
      // Set the renewal boundary before a notification can open its discussion.
      const expired = recordVisit(true);
      await restoreCache();
      if (current !== visitVersion || !board.isConnected || !active) return;
      if (!rendered && pages.size) renderPages();
      if (expired || !pages.size) return loadList();
    }
    function leave() {
      visitVersion++;
      recordVisit(false);
      selected?.close();
      if (composeDialog.open) toggleForm(false);
    }
    refresh.onclick = () => loadList();
    more.onclick = () => loadList(true);
    form.onsubmit = async event => {
      event.preventDefault();
      if (!restored || posting || listing) return;
      const { title, description } = form.elements;
      const status = form.querySelector('[role=status]');
      if (!title.value.trim() || !description.value.trim()) {
        notice(status, '请填写建议名称和描述。', true); return;
      }
      posting = true; controls(); notice(status, '正在发布…');
      try {
        postId ||= crypto.randomUUID();
        const result = await request(base, 'POST', { expectedUserId: userId, requestId: postId,
          title: title.value.trim(), category: category.value.trim(), description: description.value.trim() });
        if (!board.isConnected) return;
        await saveChange({ topic: result.suggestion, published: true });
        if (!board.isConnected) return;
        renderPages();
        postId = undefined; form.reset(); updateCategoryOptions(); toggleForm(false);
        notice(status); notice(listStatus); notice(find('[data-published]'), '建议已发布。');
      } catch (error) { notice(status, errorText(error), true); }
      finally { posting = false; controls(); if (board.isConnected && form.hidden) compose.focus(); }
    };
    controls();
    return { visit, leave, open: openDiscussion, setManagement };
  }

  const scoreNumber = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 2 });

  async function readDiscussionExport(topicId, current) {
    const path = base + '/' + encodeURIComponent(topicId);
    const comments = [], ids = new Set();
    let cursor = null, suggestion, exportedAt;
    do {
      const page = await scheduleDetailRead(() => current() ? request(pagePath(path, cursor)) : null);
      if (!current()) return;
      if (page?.suggestion?.id !== topicId || !Array.isArray(page.comments)) {
        throw new Error('讨论数据不完整，请重试。');
      }
      // The first page pins the totals. Older numbered pages are full and immutable,
      // even if someone posts or changes a rating while the copy is in progress.
      if (!suggestion) {
        const {id, title, category, description, author, createdAt, ratingCount, averageRating, myRating = null, commentCount} = page.suggestion;
        if (!Number.isSafeInteger(commentCount) || commentCount < 0) throw new Error('评论总数无效，请重试。');
        suggestion = {id, title, category, description, author, createdAt, ratingCount, averageRating, myRating, commentCount};
        exportedAt = new Date().toISOString();
      }
      for (const {id, author, text, createdAt, replyTo} of page.comments) {
        if (typeof id !== 'string' || !id || ids.has(id)) throw new Error('评论编号无效或重复，请重试。');
        ids.add(id);
        comments.push({id, author, text, createdAt, replyTo: replyTo ? {id: replyTo.id, author: replyTo.author, text: replyTo.text} : null});
      }
      const next = page.nextCursor;
      if (next !== null && (!Number.isSafeInteger(next) || next < 1 || next > suggestion.commentCount - comments.length ||
        (cursor !== null && next !== cursor - 1))) {
        throw new Error('评论分页无效，请重试。');
      }
      cursor = next;
    } while (cursor !== null);
    if (comments.length !== suggestion.commentCount) throw new Error('评论数量与帖子记录不符，请重试。');
    return {schemaVersion: 1, source: 'Brclio 功能建议广场', exportedAt, ratingScale: {min: 0.5, max: 5, step: 0.5},
      suggestion, comments: comments.reverse()};
  }

  let copyVersion = 0;
  function bindDiscussionCopy(container, topicId) {
    const button = container.querySelector('[data-copy-json]'), status = container.querySelector('[data-copy-status]');
    const dialog = container.closest('dialog');
    let manual;
    button.onclick = async () => {
      const version = ++copyVersion, session = sessionVersion;
      const current = () => active && version === copyVersion && session === sessionVersion && container.isConnected && (!dialog || dialog.open);
      button.disabled = true;
      manual?.remove();
      manual = null;
      notice(status, '正在读取完整讨论…');
      try {
        const data = await readDiscussionExport(topicId, current);
        if (!current()) return;
        const json = JSON.stringify(data, null, 2);
        try {
          await window.BrclioHost.copyText(json);
        } catch {
          if (!current()) return;
          manual = document.createElement('textarea');
          manual.className = 'app-input sg-copy-manual';
          manual.readOnly = true;
          manual.setAttribute('aria-label', '手动复制讨论 JSON');
          manual.value = json;
          status.after(manual);
          manual.focus();
          manual.select();
          notice(status, '剪贴板写入失败。请手动复制下方已选中的 JSON。', true);
          return;
        }
        if (current()) notice(status, '已复制完整讨论 JSON。');
      } catch (error) {
        if (current()) notice(status, '复制失败：' + errorText(error), true);
      } finally {
        button.disabled = false;
        if (!current()) notice(status);
      }
    };
  }

  function makeCard(open) {
    const node = document.createElement('article');
    node.className = 'sg-card';
    node.innerHTML = `
      <div class="sg-card-meta"><span class="sg-category"></span>${completionBadge}<time></time></div>
      <div class="sg-card-body"><h3></h3><p class="sg-description"></p></div>
      <footer class="sg-card-footer">
        <span class="sg-author"><span class="sg-avatar"></span><span class="sg-byline"></span></span>
        <span class="sg-score"></span>
        <button type="button" class="text-button sg-toggle" aria-haspopup="dialog">
          <svg class="icon" aria-hidden="true"><use href="#i-discussion"/></svg><span></span>
        </button>
      </footer>`;
    const find = selector => node.querySelector(selector);
    const toggle = find('.sg-toggle');
    toggle.onclick = open;
    node.onclick = event => {
      if (event.target.closest('button,textarea') || window.getSelection()?.toString()) return;
      toggle.focus({ preventScroll: true }); toggle.click();
    };
    return {
      node, version: 0,
      update(item) {
        this.item = item; this.version = ++summaryVersion;
        find('h3').textContent = item.title;
        showCategory(find('.sg-category'), item.category);
        showCompletion(find('.sg-completion'), item.completed === true);
        const time = find('time');
        time.dateTime = item.createdAt;
        time.textContent = dateText(item.createdAt).split(' ')[0];
        time.title = dateText(item.createdAt);
        find('.sg-description').textContent = item.description;
        find('.sg-byline').textContent = item.author;
        showAvatar(find('.sg-avatar'), item.author);
        const score = find('.sg-score');
        score.textContent = item.ratingCount ? scoreNumber.format(item.averageRating) : '暂无评分';
        score.title = item.ratingCount + ' 人评分';
        toggle.querySelector('span').textContent = item.commentCount + ' 条评论';
        toggle.setAttribute('aria-label', item.title + '，评分与讨论（' + item.commentCount + '）');
      }
    };
  }

  const detailCachePrefix = 'brclio:suggestions:detail:v1:';
  const commentsPerPage = 20; // The service numbers stable pages from the oldest comment.
  function commentThreads(commentsById) {
    const threads = [], threadById = new Map();
    // Pages arrive newest first. Build each conversation in publication order.
    for (const comment of Array.from(commentsById.values()).reverse()) {
      let root = comment;
      const path = new Set();
      while (root.replyTo?.id && !threadById.has(root.id) && !path.has(root.id)) {
        path.add(root.id);
        // The saved excerpt provides context until the parent's page is loaded.
        root = commentsById.get(root.replyTo.id) ?? root.replyTo;
      }
      let thread = threadById.get(root.id);
      if (!thread) {
        thread = { root, excerpt: !commentsById.has(root.id), replies: [] };
        threads.push(thread);
        threadById.set(root.id, thread);
      }
      for (const id of path) threadById.set(id, thread);
      if (comment.id !== thread.root.id) thread.replies.push(comment);
    }
    return threads.reverse();
  }

  async function readDiscussionCache(key, topicId) {
    const value = await suggestionCache.get(key);
    if (value?.suggestion?.id === topicId && (!value.suggestion.ratingCount || Number.isFinite(value.suggestion.averageRating))
      && Array.isArray(value.pages) && value.pages.every(p =>
        p && (p.number === null || Number.isSafeInteger(p.number)) && Number.isFinite(p.fetchedAt) &&
        Array.isArray(p.comments) && p.comments.every(c => c && typeof c.id === 'string'))) return value;
    return { pages: [] };
  }
  function mergeDiscussionCache(stored, change) {
    if (stored?.suggestion?.id !== change.suggestion.id || !Array.isArray(stored.pages)) stored = null;
    const updates = [...(stored?.pages || []), ...change.pages];
    const headNumber = p => (p.nextCursor ?? 0) + 1;
    let newest = 0;
    for (const p of updates) if (p?.number === null) newest = Math.max(newest, headNumber(p));
    const pages = new Map();
    for (let p of updates) {
      if (!Array.isArray(p?.comments) || !p.comments.every(c => c && typeof c.id === 'string')) continue;
      if (p.number === null && headNumber(p) < newest) {
        p = { ...p, number: headNumber(p), older: p.comments.length === commentsPerPage };
      }
      const previous = pages.get(p.number);
      if (previous) {
        // A numbered page only gains comments. Preserve the fuller copy even if
        // another window refreshes a different part of the discussion later.
        const fuller = previous.comments.length > p.comments.length;
        const newer = (previous.updatedAt ?? previous.fetchedAt) > (p.updatedAt ?? p.fetchedAt);
        const selected = fuller || (previous.comments.length === p.comments.length && newer) ? previous : p;
        const other = selected === previous ? p : previous;
        const ids = new Set(selected.comments.map(c => c.id));
        const missing = other.comments.filter(c => !ids.has(c.id));
        // Two windows can each have an accepted comment that the other has not read.
        const comments = missing.length ? [...selected.comments, ...missing]
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))) : selected.comments;
        p = { ...selected, comments, attemptedAfter: Math.max(previous.attemptedAfter || 0, p.attemptedAfter || 0) };
      }
      pages.set(p.number, p);
    }
    const summary = stored && ((stored.summaryAt || 0) > change.summaryAt ||
      (stored.summaryAt === change.summaryAt && !change.observedSummary)) ? stored : change;
    return { suggestion: summary.suggestion, supportsReplies: summary.supportsReplies,
      summaryAt: summary.summaryAt, pages: Array.from(pages.values()) };
  }

  function makeDiscussion(topicId, userId, board, updateCard, onIdle, refreshAfter, canManage) {
    const dialog = document.createElement('dialog');
    dialog.className = 'modal-content sg-discussion';
    const titleId = 'sg-title-' + topicId;
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.innerHTML = `
      <header class="sg-dialog-bar">
        <div class="sg-dialog-identity"><span class="sg-category">评分与讨论</span>
          <span class="sg-byline"><span data-byline></span><time></time></span>${completionBadge}</div>
        <button type="button" class="icon-button sg-icon-btn" data-refresh-discussion aria-label="刷新讨论" title="刷新讨论">${refreshIcon}</button>
        <details class="sg-action-menu">
          <summary class="sg-icon-btn" aria-label="更多操作" title="更多操作"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><g fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></g></svg></summary>
          <div class="sg-menu-items"><button type="button" data-copy-json><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>复制 JSON</button></div>
        </details>
        <button type="button" class="icon-button sg-icon-btn" data-dismiss aria-label="关闭" title="关闭">${closeIcon}</button>
      </header>
      <div class="sg-copy-feedback"><p class="sg-status" role="status" data-copy-status hidden></p></div>
      <div class="sg-dialog-body">
        <div class="sg-topic-heading">
          <h2 tabindex="-1" data-title>建议详情</h2>
          <button type="button" class="button button-outline" data-set-completion hidden></button>
        </div>
        <p class="sg-full-description"></p>
        <p class="sg-status" data-detail-status role="status" hidden></p>
        <button type="button" class="button button-outline" data-retry hidden>重试加载</button>
        <div data-detail hidden>
          <div class="sg-rating-panel">
            <fieldset class="sg-rating"><legend>我的评分</legend>
              <div class="sg-rating-row"><div class="sg-stars" role="radiogroup" aria-label="我的评分"></div><span class="sg-value"></span></div>
            </fieldset>
            <div class="sg-score-total"><strong class="sg-score"></strong><small></small></div>
          </div>
          <p class="sg-status" data-rating-status role="status" hidden></p>
          <h3 class="sg-discussion-title">评论 <span></span></h3>
          <ol class="sg-comments" aria-label="评论列表"></ol>
          <p class="sg-status" data-comments-status role="status" hidden></p>
          <button class="text-button" type="button" data-more-comments hidden>加载更多评论</button>
        </div>
      </div>
      <form class="sg-form sg-comment-form">
        <div class="sg-reply-target" hidden><p></p><button class="text-button" type="button" data-cancel-reply>取消回复</button></div>
        <label><span data-input-label>写评论</span><textarea name="comment" rows="2" maxlength="1000" required placeholder="说说你的看法…"></textarea></label>
        <button type="submit" class="button button-primary">发表评论</button>
        <p class="sg-status" role="status" hidden></p>
      </form>`;
    board.append(dialog);
    bindDiscussionCopy(dialog, topicId);
    const find = selector => dialog.querySelector(selector);
    const menu = find('.sg-action-menu'), summary = menu.querySelector('summary');
    function closeMenu() {
      menu.open = false;
      summary.focus({ preventScroll: true });
    }
    menu.addEventListener('keydown', event => {
      if (event.key === 'Escape' && menu.open) {
        event.preventDefault(); event.stopPropagation(); closeMenu();
      } else if (event.key === 'ArrowDown' && event.target === summary) {
        event.preventDefault(); menu.open = true; find('[data-copy-json]').focus();
      }
    });
    menu.addEventListener('focusout', event => {
      if (event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false;
    });
    menu.addEventListener('click', event => { if (event.target.closest('[data-copy-json]')) closeMenu(); });
    find('[data-title]').id = titleId;
    const path = base + '/' + encodeURIComponent(topicId);
    const retry = find('[data-retry]'), more = find('[data-more-comments]'), comments = find('.sg-comments');
    const completion = find('.sg-completion'), mark = find('[data-set-completion]');
    completion.setAttribute('role', 'status');
    const form = find('form'), submit = form.querySelector('[type=submit]'), input = form.elements.comment;
    const replyPreview = find('.sg-reply-target'), cancelReply = find('[data-cancel-reply]');
    const rating = find('fieldset'), stars = find('.sg-stars'), starNodes = [];
    let commentsById = new Map(), highlightedCommentId, completed;
    const cacheKey = detailCachePrefix + JSON.stringify([userId, topicId]);
    let cached, restoring;
    let generation = 0, cursor, loading = false, writing = false, pendingRead, failedRead;
    let replyTo, commentId, myRating = null, openedAtPage, supportsReplies = false;
    const currentAccount = () => board.isConnected && owner === userId;
    const keep = () => dialog.open || writing || Boolean(input.value || replyTo);
    function persist(pages, observedAt) {
      if (observedAt !== undefined) cached.summaryAt = observedAt;
      const change = { suggestion: cached.suggestion, supportsReplies: cached.supportsReplies,
        summaryAt: cached.summaryAt || 0, observedSummary: observedAt !== undefined, pages };
      return suggestionCache.put(cacheKey, change, mergeDiscussionCache);
    }

    function paint(value) {
      starNodes.forEach((star, i) => {
        star.dataset.fill = value >= i + 1 ? 'full' : value === i + 0.5 ? 'half' : 'empty';
      });
      find('.sg-value').textContent = value ? value + ' 星' : '尚未评分';
    }
    function setRating(value) {
      myRating = value;
      for (const radio of stars.querySelectorAll('input')) radio.checked = Number(radio.value) === value;
      paint(value);
    }
    function updateSummary(item) {
      find('[data-title]').textContent = item.title;
      showCategory(find('.sg-dialog-identity .sg-category'), item.category);
      completed = item.completed === true;
      showCompletion(completion, completed);
      mark.textContent = completed ? '标为未完成' : '标为已完成';
      find('[data-byline]').textContent = item.author;
      const time = find('.sg-dialog-identity time');
      time.dateTime = item.createdAt; time.textContent = dateText(item.createdAt);
      find('.sg-full-description').textContent = item.description;
      find('.sg-score').textContent = item.ratingCount ? scoreNumber.format(item.averageRating) + ' / 5' : '暂无评分';
      find('.sg-score-total small').textContent = item.ratingCount + ' 人评分';
      find('.sg-discussion-title span').textContent = item.commentCount;
    }
    function controls() {
      rating.disabled = more.disabled = find('[data-refresh-discussion]').disabled = !cached || loading || writing;
      mark.hidden = !canManage() || completed === undefined;
      mark.disabled = !cached?.suggestion || loading || writing;
      input.disabled = cancelReply.disabled = writing;
      submit.disabled = loading || writing || Boolean(replyTo && !supportsReplies);
      for (const button of comments.querySelectorAll('button')) {
        button.hidden = !supportsReplies; button.disabled = writing;
      }
    }
    function finishAction() {
      controls();
      if (!dialog.open) { onIdle(); return; }
      if (pendingRead && !loading && !writing) {
        const options = pendingRead;
        pendingRead = null; void loadDetail(options);
      }
    }
    mark.onclick = async () => {
      if (!canManage() || !currentAccount() || !cached?.suggestion || loading || writing) return;
      // The list may have been refreshed more recently than this discussion.
      const next = !completed;
      const status = find('[data-detail-status]');
      writing = true; controls(); notice(status, '正在保存完成状态…');
      try {
        const { suggestion } = await request(path + '/completion', 'PUT', { expectedUserId: userId, completed: next });
        if (!currentAccount()) return;
        if (suggestion?.id !== topicId || suggestion.completed !== next) throw new Error('未能确认完成状态，请刷新讨论。');
        cached.suggestion = suggestion;
        await Promise.all([persist([], Date.now()), updateCard(suggestion)]);
        if (!currentAccount()) return;
        updateSummary(suggestion); setRating(suggestion.myRating);
        notice(status);
      } catch (error) {
        if (currentAccount()) notice(status, errorText(error), true);
      } finally { writing = false; finishAction(); }
    };
    async function saveRating(value) {
      if (writing || loading) return;
      writing = true; controls(); paint(value);
      const status = find('[data-rating-status]');
      notice(status, '正在保存评分…');
      try {
        const result = await request(path + '/rating', 'PUT', { rating: value, expectedUserId: userId });
        if (!currentAccount()) return;
        cached.suggestion = result.suggestion;
        await persist([], Date.now());
        if (!currentAccount()) return;
        updateCard(result.suggestion); updateSummary(result.suggestion); setRating(result.suggestion.myRating);
        notice(status, '评分已保存。');
      } catch (error) { setRating(myRating); notice(status, errorText(error), true); }
      finally {
        writing = false; finishAction();
        if (dialog.open && (document.activeElement === dialog || document.activeElement === document.body)) {
          stars.querySelector('input[value="' + value + '"]').focus({ preventScroll: true });
        }
      }
    }
    for (let i = 1; i <= 5; i++) {
      const star = element('span', 'sg-star', '');
      starNodes.push(star); stars.append(star);
      for (const value of [i - 0.5, i]) {
        const radio = document.createElement('input');
        radio.type = 'radio'; radio.name = 'suggestion-rating-' + topicId; radio.value = String(value);
        radio.setAttribute('aria-label', value + ' 星'); radio.title = value + ' 星';
        radio.onpointerenter = event => { if (!writing && event.pointerType === 'mouse') paint(value); };
        radio.onchange = () => { if (radio.checked) void saveRating(value); };
        star.append(radio);
      }
    }
    stars.onpointerleave = () => { if (!writing) paint(myRating); };
    function selectReply(item) {
      if (replyTo?.id !== item?.id) commentId = undefined;
      replyTo = item; replyPreview.hidden = !item;
      replyPreview.querySelector('p').textContent = item ? item.author + '：' + item.text : '';
      find('[data-input-label]').textContent = item ? '回复 ' + item.author : '写评论';
      submit.textContent = item ? '发表回复' : '发表评论';
      controls();
      notice(form.querySelector('[role=status]'));
    }
    cancelReply.onclick = () => { selectReply(null); input.focus(); };
    function commentEntry(item, excerpt = false) {
      const entry = document.createElement('li');
      const content = element('div', 'sg-comment-content', '');
      entry.append(content);
      const head = element('div', 'sg-comment-head', '');
      const avatar = element('span', 'sg-avatar', '');
      showAvatar(avatar, item.author);
      content.prepend(avatar);
      head.append(element('strong', 'sg-comment-author', item.author));
      if (item.replyTo?.author) {
        const target = element('span', 'sg-comment-to', '回复 ');
        target.append(element('span', 'sg-mention', '@' + item.replyTo.author));
        head.append(target);
      }
      content.append(head, element('p', 'sg-comment-text', item.text));
      if (excerpt) {
        head.append(element('span', 'sg-comment-to', '原评论摘录'));
        return entry;
      }
      entry.tabIndex = -1;
      entry.dataset.commentId = item.id;
      if (item.id === highlightedCommentId) entry.classList.add('sg-target');
      const date = element('time', 'sg-comment-date', dateText(item.createdAt));
      date.dateTime = item.createdAt;
      const reply = element('button', 'text-button sg-reply', '回复');
      reply.type = 'button';
      reply.onclick = () => { if (!writing && supportsReplies) { selectReply(item); input.focus(); } };
      head.append(date, reply);
      return entry;
    }
    function renderComments() {
      const fragment = document.createDocumentFragment();
      for (const thread of commentThreads(commentsById)) {
        const root = commentEntry(thread.root, thread.excerpt);
        if (thread.replies.length) {
          const replies = element('ol', 'sg-replies', '');
          replies.setAttribute('aria-label', thread.root.author + '的评论下的回复');
          for (const item of thread.replies) replies.append(commentEntry(item));
          root.append(replies);
        }
        fragment.append(root);
      }
      comments.replaceChildren(fragment);
    }
    function cachedPage(number) { return cached.pages.find(p => p.number === number); }
    function rememberPage(page) {
      cached.pages = [page, ...cached.pages.filter(p => p.number !== page.number)];
    }
    function renderPages(first, options) {
      if (!options.append) {
        setRating(cached.suggestion.myRating);
        updateSummary(cached.suggestion);
        commentsById.clear();
        highlightedCommentId = options.commentId;
        openedAtPage = first.number;
        find('[data-detail]').hidden = false;
      }
      supportsReplies = cached.supportsReplies === true;
      if (replyTo && !supportsReplies) {
        notice(form.querySelector('[role=status]'), '当前服务暂不支持定向回复。草稿已保留，可取消回复后发表评论。');
      }
      const olderPages = new Map(cached.pages.filter(p => p.older).map(p => [p.number, p]));
      let page = first;
      do {
        for (const item of page.comments) {
          if (!commentsById.has(item.id)) commentsById.set(item.id, item);
        }
        cursor = page.nextCursor;
        // Pages previously fetched by "加载更多" were already full when read.
        page = cursor && cursor < (page.number ?? Infinity) && olderPages.get(cursor);
      } while (page);
      renderComments();
      more.hidden = !cursor;
      notice(find('[data-comments-status]'), commentsById.size ? '' : '还没有评论。');
      if (options.commentId) {
        const entry = comments.querySelector('.sg-target');
        if (entry) {
          entry.focus({ preventScroll: true });
          entry.querySelector('.sg-comment-content').scrollIntoView({ block: 'center' });
        } else notice(find('[data-detail-status]'), '未找到这条评论，可以刷新讨论查看最新留言。');
      }
      controls();
    }
    async function loadDetail(options = {}) {
      if (loading || writing) { pendingRead = options; return; }
      loading = true; controls(); retry.hidden = true;
      const opened = generation, session = sessionVersion, startedAt = Date.now();
      const current = () => active && currentAccount() && session === sessionVersion && opened === generation && dialog.open;
      const status = find(options.append ? '[data-comments-status]' : '[data-detail-status]');
      notice(status, '正在加载讨论…');
      try {
        const page = options.append ? cursor : options.commentPage ?? null;
        const result = await scheduleDetailRead(() => current() ? request(pagePath(path, page)) : null);
        if (!result || !current()) return;
        // Older services accept the comments endpoint but ignore the reply target.
        cached.supportsReplies = result.supportsReplies === true;
        cached.suggestion = result.suggestion;
        const newest = Math.max(1, Math.ceil(result.suggestion.commentCount / commentsPerPage));
        // A notification may point directly at the latest page, which can then serve a regular reopen.
        const loaded = { number: page === newest ? null : page, nextCursor: result.nextCursor, comments: result.comments,
          older: page !== null && page < newest, fetchedAt: Date.now(), updatedAt: startedAt };
        const previousHead = cachedPage(null);
        if (loaded.number === null && previousHead) {
          const previousNumber = (previousHead.nextCursor ?? 0) + 1;
          if (previousNumber < newest && !cachedPage(previousNumber)?.older) {
            // A formerly partial head still contains readable comments. A later
            // "加载更多" fetches the rest before treating that page as complete.
            rememberPage({ ...previousHead, number: previousNumber, older: previousHead.comments.length === commentsPerPage });
          }
        }
        rememberPage(loaded);
        await persist([loaded], startedAt);
        if (!current()) return;
        updateCard(result.suggestion);
        if (options.append) { updateSummary(result.suggestion); setRating(result.suggestion.myRating); }
        notice(status);
        renderPages(loaded, options);
      } catch (error) {
        if (current()) { notice(status, errorText(error), true); failedRead = options; retry.hidden = Boolean(options.append); }
      } finally { loading = false; finishAction(); }
    }
    retry.onclick = () => loadDetail(failedRead);
    more.onclick = () => loadDetail({ append: true });
    find('[data-refresh-discussion]').onclick = () => loadDetail();
    form.oninput = () => { commentId = undefined; notice(form.querySelector('[role=status]')); };
    form.onsubmit = async event => {
      event.preventDefault();
      if (writing || loading) return;
      if (replyTo && !supportsReplies) return;
      const text = input.value.trim(), status = form.querySelector('[role=status]');
      if (!text) { notice(status, '请填写评论内容。', true); return; }
      writing = true; controls(); notice(status, '正在发表…');
      try {
        commentId ||= crypto.randomUUID();
        const result = await request(path + '/comments', 'POST', {
          requestId: commentId, expectedUserId: userId, text, ...(replyTo ? { replyToId: replyTo.id } : {})
        });
        if (!currentAccount()) return;
        const head = cachedPage(null);
        if (head && !head.comments.some(c => c.id === result.comment.id)) {
          const previousPage = (head.nextCursor ?? 0) + 1;
          const newest = Math.ceil(result.suggestion.commentCount / commentsPerPage);
          if (previousPage < newest) {
            rememberPage({ ...head, number: previousPage, older: head.comments.length === commentsPerPage });
            head.comments = [];
            head.nextCursor = newest - 1;
          }
          head.comments.unshift(result.comment);
        }
        const acceptedAt = Date.now();
        if (head) head.updatedAt = acceptedAt;
        cached.suggestion = result.suggestion;
        await persist(head ? [head] : [], acceptedAt);
        if (!currentAccount()) return;
        updateCard(result.suggestion); updateSummary(result.suggestion); setRating(result.suggestion.myRating);
        if (!commentsById.has(result.comment.id)) {
          commentsById = new Map([[result.comment.id, result.comment], ...commentsById]);
          renderComments();
        }
        if (openedAtPage && dialog.open) pendingRead = {};
        let receipt = '评论已发表。';
        if (replyTo) receipt = result.comment.replyTo?.id === replyTo.id ? '回复已发表。' : '评论已发表，当前服务未关联回复对象。';
        commentId = undefined; form.reset(); selectReply(null);
        notice(status, receipt); notice(find('[data-comments-status]'));
      } catch (error) { notice(status, errorText(error), true); }
      finally { writing = false; finishAction(); }
    };
    find('[data-dismiss]').onclick = () => dialog.close();
    dialog.onclick = event => {
      if (menu.open && !menu.contains(event.target)) menu.open = false;
      if (clickedBackdrop(event, dialog)) dialog.close();
    };
    dialog.onclose = () => { if (!dialog.open) { menu.open = false; generation++; pendingRead = null; onIdle(); } };
    return {
      keep, controls, close: () => dialog.close(), remove: () => dialog.remove(),
      async open(item, target) {
        const opened = ++generation;
        pendingRead = null;
        retry.hidden = true;
        notice(find('[data-detail-status]'));
        if (item) updateSummary(item);
        if (!dialog.open) dialog.showModal();
        find('.sg-dialog-body').scrollTop = 0;
        find('[data-title]').focus({ preventScroll: true });
        find('[data-detail]').hidden = true;
        if (!cached) {
          controls();
          notice(find('[data-detail-status]'), '正在读取讨论…');
          restoring ||= readDiscussionCache(cacheKey, topicId);
          const saved = await restoring;
          if (!active || !currentAccount() || !dialog.open || generation !== opened) return;
          cached = saved;
          notice(find('[data-detail-status]'));
        }
        const page = target?.commentId
          ? cached.pages.find(p => p.comments.some(c => c.id === target.commentId))
          : cachedPage(null);
        if (!page) { void loadDetail(target); return; }
        renderPages(page, target || {});
        if (item) updateSummary(item);
        const since = refreshAfter();
        if (Math.max(page.fetchedAt, page.attemptedAfter || 0) < since) {
          page.attemptedAfter = since;
          void persist([page]);
          void loadDetail(target);
        }
      }
    };
  }
})();
