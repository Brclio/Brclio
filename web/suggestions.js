/* Brclio shared suggestions · © 2026 Brclio · CC BY-NC-SA 4.0 */
(() => {
  'use strict';
  const root = document.getElementById('view-suggestions');
  if (!root || window.AndroidBridge?.postMessage) return;

  const base = '/api/account/suggestions';
  const request = (path, method = 'GET', body) =>
    window.BrclioHost.accountRequest({ path, method, ...(body === undefined ? {} : { body }) });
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

  // The shell and all account requests are lazy. Visiting the other tools does not load the square.
  let active = false, sessionVersion = 0, summaryVersion = 0, owner, mounted, pendingTarget;
  let workspace, loginPanel, sessionStatus, sessionRetry;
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
    sessionRetry.onclick = checkSession;
  }
  function setOwner(id, refresh = false) {
    if (owner !== id) {
      owner = id;
      workspace.replaceChildren();
      mounted = id ? mountBoard(id) : null;
    } else if (refresh && id) void mounted.refresh();
    notice(sessionStatus);
    sessionRetry.hidden = true;
    loginPanel.hidden = Boolean(id);
    workspace.hidden = !id;
    if (pendingTarget) {
      if (active && id && pendingTarget.userId === id) mounted.open(pendingTarget.topicId, pendingTarget);
      pendingTarget = null;
    }
  }
  async function checkSession() {
    const version = ++sessionVersion;
    workspace.hidden = loginPanel.hidden = sessionRetry.hidden = true;
    notice(sessionStatus, '正在读取账号…');
    try {
      const session = await (window.BrclioAccountSession?.refresh() ?? request('/api/account/session'));
      if (version === sessionVersion) setOwner(session.user?.id || null, true);
    } catch (error) {
      if (version !== sessionVersion) return;
      notice(sessionStatus, errorText(error), true);
      sessionRetry.hidden = false;
    }
  }
  window.addEventListener('brclio:view', event => {
    active = event.detail?.name === 'suggestions';
    if (active) { prepare(); void checkSession(); }
    else { sessionVersion++; pendingTarget = null; mounted?.close(); }
  });
  window.addEventListener('brclio:account-state', event => {
    const id = event.detail?.userId || null;
    if (!workspace || id === owner) return;
    sessionVersion++;
    if (active) setOwner(id);
    else { owner = undefined; mounted = null; workspace.replaceChildren(); }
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
        <h2>全部建议</h2><span class="sg-order">最新发布</span>
        <button class="text-button" data-refresh type="button">刷新</button>
        <button class="button button-primary" data-compose type="button" aria-expanded="false" aria-controls="suggestions-form">写建议</button>
      </div>
      <form class="sg-form sg-composer" id="suggestions-form" hidden>
        <h2>写建议</h2>
        <div class="sg-fields">
          <label>建议名称<input name="title" maxlength="100" required placeholder="用一句话概括你想要的功能"></label>
          <label>类别（选填）<input name="category" maxlength="40" placeholder="如：复制路径、界面体验"></label>
        </div>
        <label>描述<textarea name="description" rows="4" maxlength="3000" required placeholder="你在什么场景下需要它？希望怎样使用？"></textarea></label>
        <div class="sg-actions"><button type="submit" class="button button-primary">发布建议</button>
          <button type="button" class="text-button" data-cancel>收起</button></div>
        <p class="sg-status" role="status" hidden></p>
      </form>
      <p class="sg-status" role="status" data-published hidden></p>
      <div class="sg-list" aria-label="功能建议"></div>
      <p class="sg-status" role="status" data-list-status hidden></p>
      <button class="button button-outline sg-more" type="button" data-more hidden>加载更多建议</button>`;
    workspace.append(board);
    const find = selector => board.querySelector(selector);
    const form = find('form'), compose = find('[data-compose]'), refresh = find('[data-refresh]');
    const list = find('.sg-list'), more = find('[data-more]'), listStatus = find('[data-list-status]');
    const cards = new Map(), discussions = new Map();
    let selected;
    function openDiscussion(id, target) {
      let discussion = discussions.get(id);
      if (!discussion) {
        discussion = makeDiscussion(id, userId, board, item => cardFor(item), () => {
          if (selected === discussion) selected = null;
          if (!discussion.keep() && discussions.get(id) === discussion) {
            discussion.remove(); discussions.delete(id);
          }
        });
        discussions.set(id, discussion);
      }
      if (selected && selected !== discussion) selected.close();
      selected = discussion;
      discussion.open(cards.get(id)?.item, target);
    }
    let cursor = null, listing = false, posting = false, postId;
    function controls() {
      refresh.disabled = more.disabled = listing || posting;
      form.querySelector('button[type=submit]').disabled = listing || posting;
      compose.disabled = posting;
      for (const field of form.querySelectorAll('input,textarea,[data-cancel]')) field.disabled = posting;
    }
    function toggleForm(open) {
      form.hidden = !open;
      compose.setAttribute('aria-expanded', String(open));
      if (open) { form.elements.title.focus(); notice(find('[data-published]')); }
      else compose.focus();
    }
    compose.onclick = () => toggleForm(form.hidden);
    find('[data-cancel]').onclick = () => toggleForm(false);
    form.oninput = () => { postId = undefined; notice(form.querySelector('[role=status]')); };

    function cardFor(item, version = summaryVersion) {
      let card = cards.get(item.id);
      if (!card) {
        card = makeCard(() => openDiscussion(item.id));
        cards.set(item.id, card);
      }
      if (card.version <= version) card.update(item);
      return card;
    }
    async function loadList(append = false) {
      if (listing || posting) return;
      listing = true; controls();
      const version = summaryVersion;
      notice(listStatus, '正在加载建议…');
      try {
        const result = await request(pagePath(base, append && cursor));
        if (!board.isConnected) return;
        if (!append) {
          const ids = new Set(result.items.map(item => item.id));
          for (const id of cards.keys()) if (!ids.has(id) && !discussions.has(id)) cards.delete(id);
        }
        const pageCards = result.items.map(item => cardFor(item, version));
        if (append) {
          for (const card of pageCards) {
            if (!list.contains(card.node)) list.append(card.node);
          }
        } else {
          list.replaceChildren(...pageCards.map(card => card.node));
        }
        cursor = result.nextCursor;
        more.hidden = !cursor;
        notice(listStatus, list.childElementCount ? '' : '还没有功能建议。点击「写建议」，发布第一个想法。');
      } catch (error) { notice(listStatus, errorText(error) + ' 可再次加载或刷新。', true); }
      finally { listing = false; controls(); }
    }
    refresh.onclick = () => loadList();
    more.onclick = () => loadList(true);
    form.onsubmit = async event => {
      event.preventDefault();
      if (posting || listing) return;
      const { title, category, description } = form.elements;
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
        list.prepend(cardFor(result.suggestion).node);
        postId = undefined; form.reset(); form.hidden = true;
        compose.setAttribute('aria-expanded', 'false');
        notice(status); notice(listStatus); notice(find('[data-published]'), '建议已发布。');
      } catch (error) { notice(status, errorText(error), true); }
      finally { posting = false; controls(); if (board.isConnected && form.hidden) compose.focus(); }
    };
    void loadList();
    return { refresh: loadList, open: openDiscussion, close: () => selected?.close() };
  }

  function scoreText(item) {
    return item.ratingCount ? Number(item.averageRating.toFixed(2)) + ' / 5' : '暂无评分';
  }
  function makeCard(open) {
    const node = document.createElement('article');
    node.className = 'sg-card';
    node.innerHTML = `
      <div class="sg-card-meta"><span class="sg-category" hidden></span><time></time></div>
      <h3></h3><p class="sg-description"></p><p class="sg-byline"></p>
      <footer class="sg-card-footer">
        <span class="sg-score"></span>
        <button type="button" class="text-button sg-toggle" aria-haspopup="dialog">
          <svg class="icon" aria-hidden="true"><use href="#i-discussion"/></svg><span></span>
        </button>
      </footer>`;
    const find = selector => node.querySelector(selector);
    const toggle = find('.sg-toggle');
    toggle.onclick = open;
    node.onclick = event => {
      if (toggle.contains(event.target) || window.getSelection()?.toString()) return;
      toggle.focus({ preventScroll: true }); toggle.click();
    };
    return {
      node, version: 0,
      update(item) {
        this.item = item; this.version = ++summaryVersion;
        find('h3').textContent = item.title;
        find('.sg-category').textContent = item.category;
        find('.sg-category').hidden = !item.category;
        const time = find('time');
        time.dateTime = item.createdAt;
        time.textContent = dateText(item.createdAt).split(' ')[0];
        time.title = dateText(item.createdAt);
        find('.sg-description').textContent = item.description;
        find('.sg-byline').textContent = item.author;
        const score = find('.sg-score');
        score.textContent = scoreText(item); score.title = item.ratingCount + ' 人评分';
        toggle.querySelector('span').textContent = item.commentCount + ' 条评论';
        toggle.setAttribute('aria-label', item.title + '，评分与讨论（' + item.commentCount + '）');
      }
    };
  }

  function makeDiscussion(topicId, userId, board, updateCard, onIdle) {
    const dialog = document.createElement('dialog');
    dialog.className = 'modal-content sg-discussion';
    const titleId = 'sg-title-' + topicId;
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.innerHTML = `
      <header class="sg-dialog-bar">
        <strong>评分与讨论</strong>
        <button type="button" class="text-button" data-refresh-discussion>刷新讨论</button>
        <button type="button" class="icon-button" data-dismiss aria-label="关闭">
          <svg class="icon" aria-hidden="true"><use href="#i-close"/></svg>
        </button>
      </header>
      <div class="sg-dialog-body">
        <h2 tabindex="-1" data-title>建议详情</h2>
        <p class="sg-byline" data-byline></p>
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
          <form class="sg-form sg-comment-form">
            <div class="sg-reply-target" hidden><p></p><button class="text-button" type="button" data-cancel-reply>取消回复</button></div>
            <label><span data-input-label>写评论</span><textarea name="comment" rows="2" maxlength="1000" required placeholder="说说你的看法…"></textarea></label>
            <div><button type="submit" class="button button-outline">发表评论</button></div>
            <p class="sg-status" role="status" hidden></p>
          </form>
          <ol class="sg-comments" aria-label="评论列表"></ol>
          <p class="sg-status" data-comments-status role="status" hidden></p>
          <button class="text-button" type="button" data-more-comments hidden>加载更多评论</button>
        </div>
      </div>`;
    board.append(dialog);
    const find = selector => dialog.querySelector(selector);
    find('[data-title]').id = titleId;
    const path = base + '/' + encodeURIComponent(topicId);
    const retry = find('[data-retry]'), more = find('[data-more-comments]'), comments = find('.sg-comments');
    const form = find('form'), submit = form.querySelector('[type=submit]'), input = form.elements.comment;
    const replyPreview = find('.sg-reply-target'), cancelReply = find('[data-cancel-reply]');
    const rating = find('fieldset'), stars = find('.sg-stars'), starNodes = [];
    const entries = new Map();
    let generation = 0, cursor, loading = false, writing = false, pendingRead, failedRead;
    let replyTo, commentId, myRating = null, openedAtPage, supportsReplies = false;
    const currentAccount = () => board.isConnected && owner === userId;
    const keep = () => dialog.open || writing || Boolean(input.value || replyTo);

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
      find('[data-byline]').textContent = [item.category, item.author, dateText(item.createdAt)].filter(Boolean).join(' · ');
      find('.sg-full-description').textContent = item.description;
      find('.sg-score').textContent = scoreText(item);
      find('.sg-score-total small').textContent = item.ratingCount + ' 人评分';
      find('.sg-discussion-title span').textContent = item.commentCount;
    }
    function controls() {
      rating.disabled = more.disabled = find('[data-refresh-discussion]').disabled = loading || writing;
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
    async function saveRating(value) {
      if (writing || loading) return;
      writing = true; controls(); paint(value);
      const status = find('[data-rating-status]');
      notice(status, '正在保存评分…');
      try {
        const result = await request(path + '/rating', 'PUT', { rating: value, expectedUserId: userId });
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
    function addComment(item, prepend = false) {
      if (entries.has(item.id)) return;
      const entry = document.createElement('li');
      entry.tabIndex = -1;
      entry.dataset.commentId = item.id;
      entries.set(item.id, entry);
      const head = element('div', 'sg-comment-head', '');
      head.append(element('strong', 'sg-comment-author', item.author), element('span', 'sg-comment-date', dateText(item.createdAt)));
      entry.append(head);
      if (item.replyTo) {
        entry.append(element('p', 'sg-comment-quote', '回复 ' + item.replyTo.author + '：' + item.replyTo.text));
      }
      const reply = element('button', 'text-button sg-reply', '回复');
      reply.type = 'button';
      reply.onclick = () => { if (!writing && supportsReplies) { selectReply(item); input.focus(); } };
      entry.append(element('p', 'sg-comment-text', item.text), reply);
      if (prepend) comments.prepend(entry);
      else comments.append(entry);
    }
    async function loadDetail(options = {}) {
      if (loading || writing) { pendingRead = options; return; }
      loading = true; controls(); retry.hidden = true;
      const opened = generation, session = sessionVersion;
      const current = () => active && currentAccount() && session === sessionVersion && opened === generation && dialog.open;
      const status = find(options.append ? '[data-comments-status]' : '[data-detail-status]');
      notice(status, '正在加载讨论…');
      try {
        const page = options.append ? cursor : options.commentPage;
        const result = await scheduleDetailRead(() => current() ? request(pagePath(path, page)) : null);
        if (!result || !current()) return;
        // Older services accept the comments endpoint but ignore the reply target.
        supportsReplies = result.supportsReplies === true;
        if (replyTo && !supportsReplies) {
          notice(form.querySelector('[role=status]'), '当前服务暂不支持定向回复。草稿已保留，可取消回复后发表评论。');
        }
        if (!options.append) {
          setRating(result.suggestion.myRating);
          updateCard(result.suggestion); updateSummary(result.suggestion);
          comments.replaceChildren(); entries.clear();
          openedAtPage = options.commentPage;
          find('[data-detail]').hidden = false;
        }
        result.comments.forEach(item => addComment(item));
        cursor = result.nextCursor; more.hidden = !cursor;
        notice(status); notice(find('[data-comments-status]'), entries.size ? '' : '还没有评论。');
        if (options.commentId) {
          const entry = entries.get(options.commentId);
          if (entry) {
            entry.classList.add('sg-target');
            entry.focus({ preventScroll: true }); entry.scrollIntoView({ block: 'center' });
          } else notice(status, '未找到这条评论，可以刷新讨论查看最新留言。');
        }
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
        updateCard(result.suggestion); updateSummary(result.suggestion); setRating(result.suggestion.myRating);
        addComment(result.comment, true);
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
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
    };
    dialog.onclose = () => { if (!dialog.open) { generation++; pendingRead = null; onIdle(); } };
    return {
      keep, close: () => dialog.close(), remove: () => dialog.remove(),
      open(item, target) {
        generation++;
        if (item) updateSummary(item);
        if (!dialog.open) dialog.showModal();
        dialog.scrollTop = 0;
        find('[data-title]').focus({ preventScroll: true });
        void loadDetail(target);
      }
    };
  }
})();
