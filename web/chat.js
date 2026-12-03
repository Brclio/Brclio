/* Brclio desktop chat · © Brclio · CC BY-NC-SA 4.0 */
(() => {
  'use strict';
  const host = window.BrclioHost;
  const root = document.getElementById('view-chat');
  if (!root || !host?.chatRequest) return;
  const get = id => document.getElementById('chat-' + id);
  const list = get('messages'), history = get('history'), form = get('form');
  const editor = get('text'), files = get('files'), workspace = get('workspace');
  const dialog = get('image-dialog'), displayedImage = get('full-image');
  const formats = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
  const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  let room, sessionVersion = 0, imageVersion = 0, imageUrl;

  function time(value) {
    const when = new Date(value);
    return Number.isFinite(when.getTime()) ? date.format(when) : '';
  }
  function fileSize(bytes) {
    return bytes >= 1000000 ? (bytes / 1000000).toFixed(1) + ' MB' : Math.max(1, Math.ceil(bytes / 1000)) + ' KB';
  }
  function status(text = '', error = false) {
    get('status').textContent = text;
    get('status').classList.toggle('error', error);
  }
  function errorText(error) {
    return String(error?.message || '操作失败，请重试。').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  }
  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function clearImage() {
    imageVersion++;
    displayedImage.removeAttribute('src');
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = null;
  }
  dialog.addEventListener('close', clearImage);
  get('image-close').onclick = () => dialog.close();
  async function showImage(message, index, button) {
    const current = room, ticket = ++imageVersion, label = button.textContent;
    button.textContent = '正在读取图片…';
    button.disabled = true;
    try {
      const result = await host.chatRequest('image', { ownerId: current.owner, seq: message.seq, index });
      if (room !== current || ticket !== imageVersion || root.hidden) return;
      imageUrl = URL.createObjectURL(new Blob([result.bytes], { type: result.mime }));
      const name = message.images[index].name || '聊天图片';
      get('image-title').textContent = name;
      displayedImage.alt = name;
      displayedImage.src = imageUrl;
      dialog.showModal();
    } catch (error) {
      if (room === current && ticket === imageVersion) status(errorText(error), true);
    } finally {
      button.textContent = label;
      button.disabled = false;
    }
  }
  function messageItem(message) {
    const mine = message.author.id === room.owner;
    const item = node('li', mine ? 'chat-item mine' : 'chat-item');
    item.dataset.seq = String(message.seq);
    const meta = node('div', 'chat-meta'), bubble = node('div', 'chat-bubble');
    const timestamp = node('time', '', time(message.createdAt));
    timestamp.dateTime = String(message.createdAt);
    meta.append(node('strong', '', mine ? '我' : message.author.name), timestamp);
    if (message.text) bubble.append(node('p', '', message.text));
    message.images.forEach((image, index) => {
      const button = node('button', 'chat-picture', '查看图片 · ' + image.name + ' · ' + fileSize(image.size));
      button.type = 'button';
      button.onclick = () => { void showImage(message, index, button); };
      bubble.append(button);
    });
    item.append(meta, bubble);
    return item;
  }
  function controls() {
    if (!room) return;
    get('refresh').disabled = get('older').disabled = room.busy;
    editor.disabled = get('attach').disabled = room.sending;
    get('send').disabled = room.busy || !(editor.value.trim() || room.drafts.length);
    get('send').textContent = room.sending ? '发送中…' : '发送';
    for (const button of get('drafts').querySelectorAll('button')) button.disabled = room.sending;
    get('empty').hidden = !room.loaded || Boolean(list.children.length) || room.busy;
  }
  async function loadPage(action) {
    const current = room;
    if (!current || current.busy) return;
    const older = action === 'older';
    const before = Number(list.firstElementChild?.dataset.seq);
    current.busy = true;
    controls();
    status(older ? '正在读取本机记录…' : action === 'refresh' ? '正在同步群消息…' : '正在打开聊天记录…');
    try {
      const result = await host.chatRequest(action, { ownerId: current.owner, ...(older ? { before } : {}) });
      if (current !== room) return;
      const rows = result.messages.map(messageItem);
      current.loaded = true;
      if (older) {
        const anchor = list.firstElementChild, originalTop = anchor?.getBoundingClientRect().top;
        list.prepend(...rows);
        get('older').hidden = !result.hasOlder;
        if (anchor) history.scrollTop += anchor.getBoundingClientRect().top - originalTop;
      } else {
        list.replaceChildren(...rows);
        get('older').hidden = !result.hasOlder;
        history.scrollTop = history.scrollHeight;
      }
      if (result.lastSyncedAt) get('sync-time').textContent = '上次同步 ' + time(result.lastSyncedAt);
      status();
    } catch (error) {
      if (current === room) status(errorText(error), true);
    } finally {
      if (current === room) { current.busy = false; controls(); }
    }
  }
  function showOwner(owner) {
    if (room?.owner === owner && owner) return;
    if (room) room.drafts.forEach(draft => URL.revokeObjectURL(draft.url));
    if (dialog.open) dialog.close();
    clearImage();
    workspace.hidden = !owner;
    get('login').hidden = Boolean(owner);
    get('retry').hidden = get('older').hidden = get('drafts').hidden = true;
    get('drafts').replaceChildren();
    list.replaceChildren();
    editor.value = files.value = '';
    get('sync-time').textContent = '首次进入同步最近 7 天的消息。';
    status();
    room = owner ? { owner, drafts: [], loaded: false, busy: false, sending: false, clientId: null } : null;
    if (room) void loadPage('open');
  }
  async function enter(fresh = false) {
    const generation = ++sessionVersion, account = window.BrclioAccountSession;
    get('retry').hidden = true;
    try {
      const known = account.currentUserId();
      if (!fresh && known !== undefined) { showOwner(known); return; }
      if (!room) status('正在读取账号…');
      if (!fresh && known === undefined && !room) {
        const localOwner = await host.cachedSuggestionOwner?.().catch(() => null);
        if (generation !== sessionVersion) return;
        if (localOwner) showOwner(localOwner);
      }
      const session = await (fresh ? account.refresh() : account.ready());
      if (generation === sessionVersion) showOwner(session.user?.id || null);
    } catch (error) {
      // The desktop stores the last verified identity alongside its session token.
      const verified = await host.cachedSuggestionOwner?.().catch(() => null);
      if (generation !== sessionVersion) return;
      if (room) return;
      if (verified) { showOwner(verified); return; }
      status(errorText(error), true);
      get('retry').hidden = false;
    }
  }
  function renderDrafts() {
    const drafts = get('drafts');
    drafts.replaceChildren(...room.drafts.map(draft => {
      const item = node('li', 'chat-draft'), image = node('img'), name = node('span', '', draft.file.name);
      image.src = draft.url;
      image.alt = '';
      name.title = draft.file.name;
      const remove = node('button', 'text-button', '移除');
      remove.type = 'button';
      remove.setAttribute('aria-label', '移除 ' + draft.file.name);
      remove.onclick = () => {
        URL.revokeObjectURL(draft.url);
        room.drafts = room.drafts.filter(entry => entry !== draft);
        room.clientId = null;
        renderDrafts();
      };
      item.append(image, name, remove);
      return item;
    }));
    drafts.hidden = !room.drafts.length;
    controls();
  }
  function addFiles(chosen) {
    if (!room || room.sending || !chosen.length) return;
    const pending = [];
    for (const file of chosen) {
      const mime = file.type.toLowerCase() || formats[file.name.split('.').pop().toLowerCase()];
      if (!Object.values(formats).includes(mime)) { status('请选择 JPEG、PNG、GIF、WebP 或 AVIF 图片。', true); return; }
      if (!file.size || file.size >= 100000000) { status('每张图片须大于 0 字节且小于 100 MB。', true); return; }
      pending.push({ file, mime });
    }
    if (pending.length + room.drafts.length > 8) { status('每条消息最多可添加 8 张图片。', true); return; }
    room.clientId = null;
    for (const draft of pending) room.drafts.push({ ...draft, url: URL.createObjectURL(draft.file) });
    status();
    renderDrafts();
  }
  async function send() {
    const current = room, text = editor.value.trim();
    if (!current || current.busy || !(current.drafts.length || text)) return;
    current.busy = current.sending = true;
    current.clientId ||= crypto.randomUUID();
    controls();
    try {
      for (const [index, draft] of current.drafts.entries()) {
        if (draft.receipt) continue;
        status('正在上传图片 ' + (index + 1) + ' / ' + current.drafts.length + '…');
        const bytes = new Uint8Array(await draft.file.arrayBuffer());
        if (current !== room) return;
        const result = await host.chatRequest('upload', { ownerId: current.owner, name: draft.file.name, mime: draft.mime, bytes });
        if (current !== room) return;
        draft.receipt = result.receipt;
      }
      status('正在发送消息…');
      const { message } = await host.chatRequest('send', {
        ownerId: current.owner, clientId: current.clientId, text, images: current.drafts.map(draft => draft.receipt),
      });
      if (current !== room) return;
      if (!Array.from(list.children).some(item => Number(item.dataset.seq) === message.seq)) list.append(messageItem(message));
      current.drafts.forEach(draft => URL.revokeObjectURL(draft.url));
      current.drafts = []; current.clientId = null;
      editor.value = '';
      renderDrafts();
      history.scrollTop = history.scrollHeight;
      status('已发送');
    } catch (error) {
      if (current !== room) return;
      const message = errorText(error);
      if (message.includes('CHAT_IMAGE_RECEIPT_INVALID')) {
        current.drafts.forEach(draft => { delete draft.receipt; });
        status('图片上传凭据已过期，请重新发送。', true);
      } else status(message, true);
    } finally {
      if (current === room) {
        current.busy = current.sending = false;
        controls();
        if (!root.hidden) editor.focus();
      }
    }
  }
  get('login-button').onclick = () => document.getElementById('account-button').click();
  get('retry').onclick = () => { void enter(true); };
  get('refresh').onclick = () => { void loadPage('refresh'); };
  get('older').onclick = () => { void loadPage('older'); };
  get('attach').onclick = () => files.click();
  files.onchange = () => { addFiles(Array.from(files.files)); files.value = ''; };
  document.addEventListener('paste', event => {
    if (root.hidden || !room || document.querySelector('dialog[open]')) return;
    const images = Array.from(event.clipboardData?.files || []);
    if (images.length) { event.preventDefault(); addFiles(images); }
  });
  workspace.addEventListener('dragover', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault(); workspace.classList.add('drag-active');
  });
  workspace.addEventListener('dragleave', event => {
    if (!workspace.contains(event.relatedTarget)) workspace.classList.remove('drag-active');
  });
  workspace.addEventListener('drop', event => {
    workspace.classList.remove('drag-active');
    event.preventDefault();
    addFiles(Array.from(event.dataTransfer.files));
  });
  editor.oninput = () => { if (room) { room.clientId = null; controls(); } };
  editor.onkeydown = event => {
    if (!event.isComposing && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send(); }
  };
  form.onsubmit = event => { event.preventDefault(); void send(); };
  window.addEventListener('brclio:view', event => {
    if (event.detail?.name === 'chat') void enter();
    else { sessionVersion++; imageVersion++; if (dialog.open) dialog.close(); }
  });
  window.addEventListener('brclio:account-state', event => {
    if (!event.detail?.known) return;
    sessionVersion++;
    const owner = event.detail.userId || null;
    if (!root.hidden) showOwner(owner);
    else if (room && room.owner !== owner) showOwner(null);
  });
})();
