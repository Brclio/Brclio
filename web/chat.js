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
  const dayLabel = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'long'});
  const clockLabel = new Intl.DateTimeFormat('zh-CN', {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
  let room, sessionVersion = 0, imageVersion = 0, imageUrl;
  const composers = new Map(), pendingDraftWrites = new Set();
  const draftStore = window.BrclioChatDraftStore;
  const thumbnails = new Map(), queuedThumbnails = new Set();
  let loadingThumbnails = 0;
  const thumbnailObserver = new IntersectionObserver(entries => {
    for (const {target, isIntersecting} of entries) {
      const state = thumbnails.get(target);
      if (!state) continue;
      state.visible = isIntersecting && !root.hidden;
      if (!state.visible) releaseThumbnail(state);
      else if (!state.pending && !state.blob) queuedThumbnails.add(state);
    }
    loadVisibleThumbnails();
  }, {root: history});

  function time(value) {
    const when = new Date(value);
    return Number.isFinite(when.getTime()) ? date.format(when) : '';
  }
  function fileSize(bytes) {
    return bytes >= 1000000 ? (bytes / 1000000).toFixed(1) + ' MB' : Math.max(1, Math.ceil(bytes / 1000)) + ' KB';
  }
  function status(text = '', error = false) {
    const draftError = room?.composer.error;
    get('status').textContent = [text, draftError].filter(Boolean).join(' ');
    get('status').classList.toggle('error', error || Boolean(draftError));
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
  async function thumbnailBlob(source) {
    const bitmap = await createImageBitmap(source);
    const canvas = document.createElement('canvas');
    try {
      const scale = Math.min(1, 320 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d', {alpha: false});
      context.fillStyle = '#fefcf6';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    } finally { bitmap.close(); }
    for (const quality of [0.78, 0.54]) {
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob?.size && blob.size <= 65536 && blob.type === 'image/jpeg') return blob;
    }
    throw new Error('无法生成缩略图');
  }
  function releaseThumbnail(state) {
    queuedThumbnails.delete(state);
    if (state.url) URL.revokeObjectURL(state.url);
    state.blob = state.url = null;
    state.image.removeAttribute('src');
    state.image.hidden = true;
    state.label.hidden = false;
    state.label.textContent = '图片预览';
  }
  function resetThumbnails(discard) {
    thumbnailObserver.disconnect();
    thumbnailObserver.takeRecords();
    for (const state of thumbnails.values()) {
      state.visible = false;
      releaseThumbnail(state);
    }
    if (discard) thumbnails.clear();
  }
  function loadVisibleThumbnails() {
    while (loadingThumbnails < 2 && queuedThumbnails.size) {
      const [state] = queuedThumbnails;
      queuedThumbnails.delete(state);
      state.pending = true;
      loadingThumbnails++;
      void loadThumbnail(state);
    }
  }
  async function loadThumbnail(state) {
    const visible = () => state.visible && room?.owner === state.request.ownerId && !root.hidden;
    try {
      const result = await host.chatRequest('thumbnail', state.request);
      if (!visible()) return;
      if (!result?.bytes?.byteLength) throw new Error();
      let blob = new Blob([result.bytes], {type: result.mime});
      if (result.original) {
        blob = await thumbnailBlob(blob);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!visible()) return;
        void host.chatRequest('cacheThumbnail', {...state.request, bytes}).catch(() => {});
      }
      state.blob = blob;
      const url = state.url = URL.createObjectURL(blob);
      state.image.src = url;
      try { await state.image.decode(); }
      catch (error) { if (state.url === url) throw error; }
      if (state.url === url) {
        const ratio = state.image.naturalWidth / state.image.naturalHeight;
        state.image.closest('.chat-picture').style.setProperty('--picture-ratio', Math.max(.5, Math.min(3, ratio)));
        state.image.hidden = false;
        state.label.hidden = true;
      } else if (visible()) queuedThumbnails.add(state);
    } catch {
      if (state.visible) {
        releaseThumbnail(state);
        state.label.textContent = '查看原图';
      }
    } finally {
      state.pending = false;
      loadingThumbnails--;
      loadVisibleThumbnails();
    }
  }
  function clearImage() {
    imageVersion++;
    get('image-retry').onclick = null;
    get('image-retry').hidden = true;
    get('image-title').textContent = '查看图片';
    get('image-size').textContent = get('image-status').textContent = '';
    displayedImage.removeAttribute('src');
    displayedImage.alt = '';
    displayedImage.hidden = true;
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = null;
  }
  dialog.addEventListener('close', () => { if (!dialog.open) clearImage(); });
  get('image-close').onclick = () => dialog.close();
  get('image-stage').onclick = event => { if (event.target === event.currentTarget) dialog.close(); };
  async function showImage(image, state) {
    clearImage();
    const current = room, ticket = imageVersion;
    const active = () => room === current && ticket === imageVersion && !root.hidden && dialog.open;
    const note = get('image-status'), retry = get('image-retry');
    const name = image.name || '聊天图片';
    get('image-title').textContent = displayedImage.alt = name;
    get('image-size').textContent = fileSize(image.size);
    note.textContent = '正在加载原图…';
    retry.hidden = true;
    if (state.blob) {
      imageUrl = URL.createObjectURL(state.blob);
      displayedImage.src = imageUrl;
      displayedImage.hidden = false;
    }
    if (!dialog.open) dialog.showModal();
    try {
      const result = await host.chatRequest('image', state.request);
      if (!active()) return;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = URL.createObjectURL(new Blob([result.bytes], { type: result.mime }));
      displayedImage.src = imageUrl;
      await displayedImage.decode();
      if (active()) {
        displayedImage.hidden = false;
        note.textContent = '';
      }
    } catch (error) {
      if (!active()) return;
      note.textContent = '原图加载失败。' + errorText(error);
      retry.hidden = false;
      retry.onclick = () => { void showImage(image, state); };
    }
  }
  function groupMessage(item, previous) {
    const sameDay = item.dataset.day === previous?.dataset.day;
    item.classList.toggle('chat-new-day', !sameDay);
    item.classList.toggle('chat-continuation', sameDay && item.dataset.author === previous?.dataset.author);
  }
  function messageItem(message, previous = list.lastElementChild) {
    const mine = message.author.id === room.owner;
    const item = node('li', mine ? 'chat-item mine' : 'chat-item');
    item.dataset.seq = String(message.seq);
    const created = new Date(message.createdAt);
    const validDate = Number.isFinite(created.getTime());
    item.dataset.day = validDate ? dayLabel.format(created) : '';
    item.dataset.author = message.author.id;
    groupMessage(item, previous);
    const divider = node('div', 'chat-day');
    divider.append(node('span', '', item.dataset.day));
    const author = message.author.name || '用户';
    const avatar = node('span', 'chat-avatar', Array.from(author.trim())[0]?.toLocaleUpperCase() || '·');
    avatar.setAttribute('aria-hidden', 'true');
    avatar.dataset.tone = String((message.author.id.codePointAt(0) || 0) % 4);
    const line = node('div', 'chat-line'), stack = node('div', 'chat-stack');
    const meta = node('div', 'chat-meta'), bubble = node('div', 'chat-bubble');
    const timestamp = node('time', '', validDate ? clockLabel.format(created) : '');
    timestamp.dateTime = String(message.createdAt);
    timestamp.title = time(message.createdAt);
    meta.append(node('strong', '', mine ? '我' : message.author.name), timestamp);
    if (message.text) bubble.append(node('p', '', message.text));
    message.images.forEach((image, index) => {
      const button = node('button', 'chat-picture');
      button.type = 'button';
      const name = image.name || '聊天图片', size = fileSize(image.size);
      button.setAttribute('aria-label', '查看原图 · ' + name + ' · ' + size);
      button.setAttribute('aria-haspopup', 'dialog');
      const frame = node('span', 'chat-picture-frame');
      const preview = node('img'), label = node('span', 'chat-picture-placeholder', '图片预览');
      preview.alt = '';
      preview.hidden = true;
      frame.append(preview, label);
      const caption = node('span', 'chat-picture-caption');
      caption.append(node('span', 'chat-picture-name', name), node('span', 'chat-picture-size', size));
      button.append(frame, caption);
      const state = {request: {ownerId: room.owner, seq: message.seq, index}, image: preview, label};
      thumbnails.set(button, state);
      if (!root.hidden) thumbnailObserver.observe(button);
      button.onclick = () => { void showImage(image, state); };
      bubble.append(button);
    });
    stack.append(meta, bubble);
    line.append(avatar, stack);
    item.append(divider, line);
    return item;
  }
  function forgetInactiveComposer(draft) {
    if (room?.composer !== draft && composers.get(draft.owner) === draft && !draft.dirty && !draft.restoring && !draft.sending) {
      composers.delete(draft.owner);
    }
  }
  function releaseDraftURLs(draft) {
    for (const image of draft.images) {
      if (image.url) URL.revokeObjectURL(image.url);
      delete image.url;
    }
  }
  async function restoreComposer(draft) {
    const retry = draft.readFailed;
    draft.restoring = true;
    draft.readFailed = false;
    draft.error = '';
    try {
      const saved = await draftStore.load(draft.owner);
      if (saved) Object.assign(draft, saved);
    } catch {
      draft.readFailed = true;
      draft.error = '无法读取本机草稿，请重试。';
    } finally {
      draft.restoring = false;
      if (room?.composer === draft) {
        editor.value = draft.text;
        renderDrafts();
        get('retry').hidden = !draft.readFailed;
        if (draft.readFailed || retry) status();
      }
      forgetInactiveComposer(draft);
    }
  }
  function composerFor(owner) {
    let draft = composers.get(owner);
    if (!draft) {
      draft = {owner, text: '', images: [], clientId: null, revision: 0};
      composers.set(owner, draft);
      void restoreComposer(draft);
    }
    return draft;
  }
  function markDraftDirty(draft) {
    clearTimeout(draft.timer);
    draft.revision++;
    draft.dirty = true;
  }
  function saveDraft(draft) {
    clearTimeout(draft.timer);
    if (!draft.dirty) return Promise.resolve();
    if (draft.writing?.revision === draft.revision) return draft.writing.task;
    const revision = draft.revision;
    const operation = draft.clearId ? draftStore.clear(draft.owner, draft.clearId) : draftStore.save(draft.owner, {
      text: draft.text, clientId: draft.clientId, images: draft.images,
    });
    const task = operation.then(() => {
      if (draft.revision === revision) {
        draft.dirty = false;
        draft.clearId = null;
        if (draft.error) {
          draft.error = '';
          if (room?.composer === draft) status();
        }
      }
    }, error => {
      if (draft.revision === revision) {
        draft.error = draft.clearId ? '消息已发送，本机草稿清理失败。' : '草稿未能保存到本机。';
        if (room?.composer === draft) status();
      }
      throw error;
    }).finally(() => {
      pendingDraftWrites.delete(task);
      if (draft.writing?.revision === revision) draft.writing = null;
      forgetInactiveComposer(draft);
    });
    pendingDraftWrites.add(task);
    draft.writing = {revision, task};
    return task;
  }
  function draftEdited(draft, debounce = false) {
    draft.clientId = draft.clearId = null;
    markDraftDirty(draft);
    const save = () => { void saveDraft(draft).catch(() => {}); };
    if (debounce) draft.timer = setTimeout(save, 250);
    else save();
  }
  function dirtyComposers() { return Array.from(composers.values()).filter(draft => draft.dirty); }
  let blockedDraftUnload = false;
  async function flushDrafts() {
    while (pendingDraftWrites.size || dirtyComposers().length) {
      const latest = dirtyComposers().map(saveDraft);
      await Promise.all([...latest, Promise.allSettled(pendingDraftWrites)]);
    }
  }
  window.BrclioChatDrafts = {
    flush: flushDrafts,
    async flushOnUnload() {
      if (!blockedDraftUnload) return false;
      blockedDraftUnload = false;
      await flushDrafts();
      return true;
    },
  };
  window.addEventListener('beforeunload', event => {
    if (pendingDraftWrites.size || dirtyComposers().length) {
      blockedDraftUnload = true;
      event.preventDefault();
      event.returnValue = false;
    }
  });
  function composerLocked(draft) { return draft.restoring || draft.readFailed || draft.sending; }
  function controls() {
    if (!room) return;
    const draft = room.composer;
    get('refresh').disabled = get('older').disabled = room.busy;
    get('refresh').setAttribute('aria-busy', String(room.busy && !draft.sending));
    editor.disabled = get('attach').disabled = Boolean(composerLocked(draft));
    get('send').disabled = room.busy || composerLocked(draft) || !(draft.text.trim() || draft.images.length);
    get('send').textContent = draft.sending ? '发送中…' : '发送';
    for (const button of get('drafts').querySelectorAll('button')) button.disabled = Boolean(composerLocked(draft));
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
      if (!older) resetThumbnails(true);
      const rows = [];
      for (const message of result.messages) rows.push(messageItem(message, rows.at(-1) || null));
      current.loaded = true;
      if (older) {
        const first = list.firstElementChild, anchor = first?.querySelector('.chat-line'), originalTop = anchor?.getBoundingClientRect().top;
        list.prepend(...rows);
        if (first && rows.length) groupMessage(first, rows.at(-1));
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
    if (room?.owner === owner && owner) {
      get('retry').hidden = !room.composer.readFailed;
      return;
    }
    const previous = room?.composer;
    if (previous) {
      releaseDraftURLs(previous);
      void saveDraft(previous).catch(() => {});
    }
    if (dialog.open) dialog.close();
    clearImage();
    resetThumbnails(true);
    workspace.hidden = !owner;
    get('login').hidden = Boolean(owner);
    get('retry').hidden = get('older').hidden = get('drafts').hidden = true;
    get('drafts').replaceChildren();
    list.replaceChildren();
    editor.value = files.value = '';
    get('sync-time').textContent = '首次进入同步最近 7 天的消息。';
    room = owner ? {owner, composer: composerFor(owner), loaded: false, busy: false} : null;
    status();
    if (previous) forgetInactiveComposer(previous);
    if (room) {
      editor.value = room.composer.text;
      renderDrafts();
      get('retry').hidden = !room.composer.readFailed;
      void loadPage('open');
    }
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
    const composer = room.composer;
    drafts.replaceChildren(...composer.images.map(draft => {
      const item = node('li', 'chat-draft'), image = node('img'), name = node('span', '', draft.file.name);
      image.src = draft.url ||= URL.createObjectURL(draft.file);
      image.alt = '';
      name.title = draft.file.name;
      const remove = node('button', 'text-button', '移除');
      remove.type = 'button';
      remove.setAttribute('aria-label', '移除 ' + draft.file.name);
      remove.onclick = () => {
        if (room?.composer !== composer || composerLocked(composer)) return;
        URL.revokeObjectURL(draft.url);
        composer.images = composer.images.filter(entry => entry !== draft);
        draftEdited(composer);
        renderDrafts();
      };
      item.append(image, name, remove);
      return item;
    }));
    drafts.hidden = !composer.images.length;
    controls();
  }
  function addFiles(chosen) {
    const composer = room?.composer;
    if (!composer || composerLocked(composer) || !chosen.length) return;
    const pending = [];
    for (const file of chosen) {
      const mime = file.type.toLowerCase() || formats[file.name.split('.').pop().toLowerCase()];
      if (!Object.values(formats).includes(mime)) { status('请选择 JPEG、PNG、GIF、WebP 或 AVIF 图片。', true); return; }
      if (!file.size || file.size >= 100000000) { status('每张图片须大于 0 字节且小于 100 MB。', true); return; }
      pending.push({id: crypto.randomUUID(), file, mime});
    }
    if (pending.length + composer.images.length > 8) { status('每条消息最多可添加 8 张图片。', true); return; }
    composer.images.push(...pending);
    draftEdited(composer);
    status();
    renderDrafts();
  }
  async function send() {
    const current = room, composer = current?.composer;
    if (!composer || current.busy || composerLocked(composer)) return;
    const text = composer.text.trim();
    if (!(composer.images.length || text)) return;
    current.busy = composer.sending = true;
    if (!composer.clientId) {
      composer.clientId = crypto.randomUUID();
      markDraftDirty(composer);
    }
    const clientId = composer.clientId;
    controls();
    try {
      // Persist the request ID before sending so an unknown result can be retried after a restart.
      await saveDraft(composer);
      if (current !== room) return;
      for (const [index, draft] of composer.images.entries()) {
        if (draft.receipt) continue;
        status('正在上传图片 ' + (index + 1) + ' / ' + composer.images.length + '…');
        const thumbnail = await thumbnailBlob(draft.file).catch(() => null);
        const thumbnailBytes = thumbnail && new Uint8Array(await thumbnail.arrayBuffer());
        const bytes = new Uint8Array(await draft.file.arrayBuffer());
        if (current !== room) return;
        const result = await host.chatRequest('upload', { ownerId: current.owner, name: draft.file.name, mime: draft.mime, bytes,
          ...(thumbnailBytes && {thumbnailBytes}) });
        if (current !== room) return;
        draft.receipt = result.receipt;
        draft.thumbnailReceipt = result.thumbnailReceipt;
      }
      status('正在发送消息…');
      const thumbnailReceipts = composer.images.map(draft => draft.thumbnailReceipt ?? null);
      const { message } = await host.chatRequest('send', {
        ownerId: current.owner, clientId, text, images: composer.images.map(draft => draft.receipt),
        ...(thumbnailReceipts.some(Boolean) && {thumbnails: thumbnailReceipts}),
      });
      if (composer.clientId !== clientId) return;
      releaseDraftURLs(composer);
      composer.images = [];
      composer.text = '';
      composer.clientId = null;
      composer.clearId = clientId;
      markDraftDirty(composer);
      if (room?.composer === composer) {
        editor.value = '';
        renderDrafts();
        if (!Array.from(list.children).some(item => Number(item.dataset.seq) === message.seq)) list.append(messageItem(message));
        history.scrollTop = history.scrollHeight;
        status('已发送');
      }
      await saveDraft(composer);
    } catch (error) {
      if (current !== room) return;
      if (composer.error) { status(); return; }
      const message = errorText(error);
      if (message.includes('CHAT_IMAGE_RECEIPT_INVALID')) {
        composer.images.forEach(draft => { delete draft.receipt; delete draft.thumbnailReceipt; });
        status('图片上传凭据已过期，请重新发送。', true);
      } else status(message, true);
    } finally {
      current.busy = composer.sending = false;
      if (room?.composer === composer) {
        controls();
        if (!root.hidden) editor.focus();
      }
      forgetInactiveComposer(composer);
    }
  }
  get('login-button').onclick = () => document.getElementById('account-button').click();
  get('retry').onclick = () => {
    if (room?.composer.readFailed) {
      void restoreComposer(room.composer);
      get('retry').hidden = true;
      controls();
    } else void enter(true);
  };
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
  editor.oninput = () => {
    const draft = room?.composer;
    if (!draft || composerLocked(draft) || draft.text === editor.value) return;
    draft.text = editor.value;
    draftEdited(draft, true);
    controls();
  };
  editor.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void send();
  };
  form.onsubmit = event => { event.preventDefault(); void send(); };
  window.addEventListener('brclio:view', event => {
    if (event.detail?.name === 'chat') {
      for (const button of thumbnails.keys()) thumbnailObserver.observe(button);
      void enter();
    } else {
      sessionVersion++;
      if (room) void saveDraft(room.composer).catch(() => {});
      if (dialog.open) dialog.close();
      clearImage();
      resetThumbnails(false);
    }
  });
  window.addEventListener('brclio:account-state', event => {
    if (!event.detail?.known) return;
    sessionVersion++;
    const owner = event.detail.userId || null;
    if (!root.hidden) showOwner(owner);
    else if (room && room.owner !== owner) showOwner(null);
  });
})();
