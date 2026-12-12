/* Small, independent media tool. Existing Brclio account and preferences stay owned by their modules. */
(() => {
  'use strict';
  const $ = id => document.getElementById('xhs-' + id);
  const host = window.BrclioHost;
  const native = host?.xhsRequest;
  let profileRevision = 0, nativeRefreshRevision = 0, sharedNoteRevision = 0;
  let loginRevision = 0;
  let loginSnapshot = { status: 'unknown' };
  let sessionPauseReason = '';
  let pendingSharedText = '';
  let videoTiming;
  const state = { hostPlatform: 'browser', note: null, parseBusy: false, selected: new Set(), directory: '', profile: null, videoRequest: null, archiveRequest: null, transferRequest: null, profileFilter: 'all', profileVisible: 100, profileRowsKey: '', profileDirty: new Set(), clipboardSeen: '', clipboardPending: '', clipboardChecking: false, previewController: null, fileController: null, liveBusy: false, files: [], fileInfo: null, liveResult: null, liveController: null, previewUrls: [], previewTimer: null, fileRevision: 0 };
  const labels = { idle: '尚未开始', discovering: '正在发现笔记', downloading: '正在下载', waiting: '等待下一次请求', paused: '已暂停', completed: '已完成', canceled: '已停止', cancelled: '已停止', error: '任务出错', pending: '等待中', skipped: '已跳过', failed: '失败' };
  const isNative = typeof native === 'function';
  function diagnostic(action, outcome) {
    try { Promise.resolve(host.recordSoftwareEvent?.(action, outcome)).catch(() => {}); } catch {}
  }
  function message(text, failed = false, reason = '') { $('report-error').hidden = !failed || !text; $('message').textContent = String(text || '').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''); $('message').hidden = !text; $('message').classList.toggle('error', failed); $('message').dataset.reason = reason; }
  async function request(action, input = {}) { if (!isNative) throw new Error('请在 Brclio 方寸桌面客户端中使用此功能。'); if (['saveImages', 'saveNote', 'exportArchive'].includes(action)) input = { ...input, engine: $('engine').value }; const result = await native(action, input); if (result?.ok === false) throw new Error(typeof result.error === 'string' ? result.error : result.error?.message || result.message || '操作未完成，请重试。'); return result; }
  async function run(button, task) {
    const old = button?.disabled;
    if (button) button.disabled = true;
    try { return await task(); }
    catch (error) { message(error.message || '操作未完成，请重试。', true, error.reason); }
    finally {
      if (button) button.disabled = old;
      if ((button?.id?.startsWith('xhs-profile-') || button?.id === 'xhs-choose-directory') && state.profile) renderProfile(state.profile);
      if (button?.id === 'xhs-live-generate' || button?.id === 'xhs-live-preview') syncLiveControls();
      if (button?.closest('#xhs-panel-note') || button?.closest('#xhs-live-result')) syncNativeBusy();
      if (pendingSharedText && !nativeBusy()) receiveSharedNote(pendingSharedText);
    }
  }
  function click(id, task) {
    $(id).addEventListener('click', event => { void run(event.currentTarget, async () => {
      if (!id.startsWith('live-export-')) return task();
      try { const result = await task(); diagnostic('live.export', result?.cancelled || result?.canceled ? 'cancel' : 'ok'); return result; }
      catch (error) { diagnostic('live.export', 'error'); throw error; }
    }); });
  }
  function element(tag, className, value) { const result = document.createElement(tag); if (className) result.className = className; if (value !== undefined) result.textContent = value; return result; }
  function actionButton(text, task, requiresNative = true) { const button = element('button', 'text-button', text); button.type = 'button'; button.addEventListener('click', () => { void run(button, task); }); if (requiresNative) { button.dataset.xhsNative = ''; if (!isNative || nativeBusy()) button.disabled = true; } return button; }
  function mediaURL(url, kind = 'image') { return !isNative ? '' : state.hostPlatform === 'android' ? `https://appassets.androidplatform.net/xhs-media?url=${encodeURIComponent(url)}&kind=${kind}` : `brclio-xhs://local/api/${kind}?url=${encodeURIComponent(url)}`; }
  function videoCandidates() { const originals = (state.note?.originalVideos || []).map(video => ({ ...video, isOriginal: true })); const urls = new Set(originals.map(video => video.url)); return [...originals, ...(state.note?.videos || []).filter(video => !urls.has(video.url))]; }
  function nativeBusy() { return Boolean(state.parseBusy || state.videoRequest || state.archiveRequest || state.transferRequest); }
  function isLiveImage(image) { return Boolean(image.livePhoto || image.liveVideo); }
  function selectedImages() { return (state.note?.images || []).filter((image, i) => state.selected.has(image.index ?? i + 1)); }
  function title() { return String(state.note?.title || '小红书笔记').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120); }
  function noteText() { const note = state.note; if (!note) return ''; const heading = String(note.title || '').trim(), content = String(note.content || '').trim(); return !content ? heading : !heading || content === heading || content.startsWith(heading + '\n') ? content : heading + '\n\n' + content; }
  async function copyText(value) { if (window.BrclioHost?.copyText) await window.BrclioHost.copyText(value); else await navigator.clipboard.writeText(value); message('已复制到剪贴板。'); }
  async function download(blob, filename) {
    await platformReady;
    if (state.hostPlatform === 'android') {
      if (!host.saveGenerated) throw new Error('请更新安卓客户端以导出实况文件。');
      const result = await performTransfer('saveGenerated', {}, '正在准备生成文件并选择保存位置…', requestId => host.saveGenerated(blob, filename, { requestId }));
      message(result?.cancelled || result?.canceled ? '已取消保存。' : '文件已保存。'); return result;
    }
    return performTransfer('saveGenerated', {}, `正在准备导出 ${filename}…`, async () => {
      // Let the progress panel paint before handing the local Blob to the host.
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const url = URL.createObjectURL(blob), anchor = document.createElement('a');
      try { anchor.href = url; anchor.download = filename; document.body.append(anchor); anchor.click(); }
      finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000); }
      return { ok: true, handedOff: true };
    }, false);
  }
  function setTab(name) {
    if (name === 'profile' && state.hostPlatform === 'android') { message('主页批量下载在 macOS 或 Windows 桌面客户端中使用。'); return; }
    const wasProfile = !$('panel-profile').hidden;
    for (const tab of document.querySelectorAll('[data-xhs-tab]')) {
      const active = tab.dataset.xhsTab === name;
      tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1; $('panel-' + tab.dataset.xhsTab).hidden = !active;
    }
    if (name === 'profile' && !wasProfile) void refreshLoginState(true);
    if (name !== 'profile' && wasProfile) loginRevision++;
    if (name === 'live') void loadLiveSupport();
  }
  const tabs = [...document.querySelectorAll('[data-xhs-tab]')];
  for (const tab of tabs) { tab.addEventListener('click', () => setTab(tab.dataset.xhsTab)); tab.addEventListener('keydown', event => { const available = tabs.filter(item => !item.disabled), index = available.indexOf(tab); let next; if (event.key === 'ArrowRight') next = available[(index + 1) % available.length]; if (event.key === 'ArrowLeft') next = available[(index + available.length - 1) % available.length]; if (event.key === 'Home') next = available[0]; if (event.key === 'End') next = available.at(-1); if (next) { event.preventDefault(); setTab(next.dataset.xhsTab); next.focus(); } }); }
  function renderSelection() { const count = selectedImages().length, total = state.note?.images?.length || 0, blocked = nativeBusy(); $('selection-count').textContent = `${count} / ${total} 张`; $('select-all').checked = total > 0 && count === total; $('select-all').indeterminate = count > 0 && count < total; $('copy-images').disabled = !isNative || blocked || count === 0; $('share-images').hidden = state.hostPlatform !== 'android'; $('share-images').disabled = !isNative || blocked || count === 0; $('save-images').disabled = !isNative || blocked || count === 0; $('export-images').disabled = !isNative || blocked || count === 0; $('export-selected').disabled = !isNative || blocked || count === 0; $('copy-image-links').disabled = blocked || count === 0; $('save-live').hidden = !selectedImages().some(image => image.liveVideo?.url); $('export-live').hidden = $('save-live').hidden; }
  function syncNativeBusy() {
    const blocked = nativeBusy();
    for (const button of document.querySelectorAll('#xhs-panel-note button')) button.disabled = blocked || (!isNative && button.hasAttribute('data-xhs-native'));
    for (const input of document.querySelectorAll('#xhs-image-grid input,#xhs-select-all,#xhs-engine,#xhs-share,#xhs-video-select')) input.disabled = blocked;
    $('watch-clipboard').disabled = !isNative || blocked;
    for (const button of document.querySelectorAll('#xhs-live-result button')) button.disabled = blocked;
    renderSelection();
    for (const id of ['save-video','copy-video-link','open-video-link']) $(id).disabled = !isNative || blocked || !videoCandidates().length;
  }
  function showDownloadProgress(kind, description, cancellable = true) {
    message('');
    $('transfer-panel').hidden = false; $('transfer-panel').setAttribute('aria-busy', 'true'); $('transfer-dismiss').hidden = true;
    $('download-detail').textContent = '';
    for (const name of ['video', 'archive', 'transfer']) {
      const active = name === kind;
      $(name + '-status').hidden = !active; $(name + '-progress').hidden = !active;
      $(name === 'transfer' ? 'transfer-cancel' : 'cancel-' + name).hidden = !active || !cancellable;
    }
    $(kind + '-status').textContent = description; $(kind + '-progress').removeAttribute('value');
  }
  function finishDownloadProgress(kind, description, cancelled = false) {
    $(kind + '-status').textContent = description; $(kind + '-progress').hidden = cancelled;
    if (!cancelled) $(kind + '-progress').value = 100;
    const details = cancelled ? [] : ['100%'];
    if (kind === 'video' && videoTiming) {
      details.push(videoElapsed());
      clearInterval(videoTiming.timer);
      videoTiming = undefined;
    }
    $('download-detail').textContent = details.join(' · ');
    $('transfer-panel').setAttribute('aria-busy', 'false'); $('transfer-dismiss').hidden = false;
  }
  click('transfer-dismiss', () => { if (!nativeBusy()) $('transfer-panel').hidden = true; });
  async function performTransfer(action, input, description, operation, cancellable = true) {
    if (nativeBusy()) throw new Error('已有素材正在处理，请完成或取消后重试。');
    const requestId = `transfer-${crypto.randomUUID()}`; state.transferRequest = requestId; syncNativeBusy();
    showDownloadProgress('transfer', description, cancellable);
    try {
      const result = operation ? await operation(requestId) : await request(action, { ...input, requestId });
      if (result?.ok === false) throw new Error(typeof result.error === 'string' ? result.error : result.error?.message || '素材处理失败。');
      finishDownloadProgress('transfer', result?.cancelled || result?.canceled ? '素材处理已取消。' : result?.handedOff ? '文件已交给系统下载，请在下载列表查看保存结果。' : '所选素材已处理完成。', Boolean(result?.cancelled || result?.canceled));
      return result;
    } catch (error) { finishDownloadProgress('transfer', error.message, true); throw error; }
    finally { state.transferRequest = null; $('transfer-cancel').hidden = true; syncNativeBusy(); }
  }
  click('transfer-cancel', async () => { $('transfer-status').textContent = '正在取消素材处理…'; await request('cancelTransfer', { requestId: state.transferRequest }); });
  async function copyOriginalImages(images, multipleSelection = false) {
    const result = await performTransfer('copyImages', { images, title: title() }, '正在复制原图…');
    if (result?.cancelled || result?.canceled) return message('已取消复制。');
    if (result?.kind === 'files') return message(`已复制 ${result.count} 个独立图片文件，可粘贴到文件夹或支持粘贴文件的应用。`);
    message(multipleSelection ? '所选原图已复制。' : '原图已复制。');
  }
  function openOriginal(image, index) {
    if (!isNative) throw new Error('请在客户端中打开原图。');
    $('image-original').src = mediaURL(image.url); $('image-original').alt = `${state.note?.title || '笔记'} · 第 ${index} 张原图`;
    $('image-caption').textContent = `${state.note?.title || '小红书笔记'} · 第 ${index} 张原图`;
    $('image-external').hidden = state.hostPlatform === 'android';
    $('image-external').dataset.url = image.url;
    if (!$('image-dialog').open) $('image-dialog').showModal();
  }
  $('image-close').addEventListener('click', () => $('image-dialog').close());
  click('image-external', () => request('openImage', { url: $('image-external').dataset.url }));
  $('image-dialog').addEventListener('close', () => { $('image-original').removeAttribute('src'); delete $('image-external').dataset.url; });
  function renderNote(note) {
    state.note = { ...note, images: note.images || [], videos: note.videos || [] }; state.selected = new Set(state.note.images.map((image, i) => image.index ?? i + 1));
    $('note-result').hidden = false; $('note-title').textContent = note.title || '小红书笔记'; $('note-content').textContent = note.content || '这篇笔记没有文案。';
    const liveCount = state.note.images.filter(isLiveImage).length;
    $('note-summary').textContent = [`${state.note.images.length} 张原图`, `${videoCandidates().length} 个视频候选`, ...(liveCount ? [`${liveCount} 张实况`] : []), state.hostPlatform === 'android' ? note.engine === 'python' ? 'Python 备用解析' : '本地解析' : note.engine ? `${note.engine === 'python' ? 'Python' : 'Node'} 解析` : ''].filter(Boolean).join(' · ');
    $('images-section').hidden = state.note.images.length === 0; $('image-grid').replaceChildren();
    state.note.images.forEach((image, i) => {
      const index = image.index ?? i + 1, card = element('article', 'xhs-image-card'), label = element('label'), checkbox = element('input', 'xhs-image-select'); checkbox.type = 'checkbox'; checkbox.checked = true; checkbox.setAttribute('aria-label', `选择第 ${index} 张图片`); label.append(checkbox, document.createTextNode(`第 ${index} 张${isLiveImage(image) ? ' · 实况' : ''}`));
      checkbox.addEventListener('change', () => { if (checkbox.checked) state.selected.add(index); else state.selected.delete(index); renderSelection(); });
      const img = element('img'); img.src = mediaURL(image.url); img.alt = `${note.title || '笔记'} 第 ${index} 张原图`; img.loading = 'lazy';
      const actions = element('div', 'xhs-image-actions'); actions.append(actionButton('保存原图', async () => {
        try {
          const singleFile = state.hostPlatform !== 'android';
          const result = await performTransfer('saveImages', { images: [image], title: title(), singleFile }, '正在保存原图…');
          message(result?.cancelled || result?.canceled ? '已取消保存。' : '原图已保存。');
        } catch (error) {
          if (state.hostPlatform !== 'android') throw new Error(`${error.message} 可点击“打开原图”，在浏览器中保存。`);
          throw error;
        }
      }), actionButton('复制原图', () => copyOriginalImages([image])), actionButton('复制链接', () => copyText(image.url), false), actionButton('打开原图', () => openOriginal(image,index), false));
      if (image.liveVideo?.url) actions.append(actionButton('实况 MP4', () => saveVideo(image.liveVideo, `${title()}-${index}-live.mp4`, false)), actionButton('实况素材', () => saveNote('live', [image])), actionButton('实况 ZIP', () => exportArchive('live', [image])));
      card.append(label, img);
      if (isLiveImage(image) && !image.liveVideo?.url) card.append(element('p', 'field-hint', '实况源暂不可用，请重新解析或单独保存原图。'));
      card.append(actions); $('image-grid').append(card);
    });
    const candidates = videoCandidates();
    const playback = candidates.filter(video => !video.isOriginal);
    const defaultFamily = playback.length ? playback : candidates;
    const preferred = defaultFamily.find(video => video.isDefault && video.hasAudio !== false)
      || defaultFamily.find(video => video.hasAudio !== false) || defaultFamily[0];
    $('videos-section').hidden = candidates.length === 0 && note.hasOriginalVideo !== true; $('video-select').replaceChildren();
    candidates.forEach((video, index) => {
      const option = element('option', '', videoLabel(video, index));
      option.value = String(index);
      option.selected = video === preferred;
      $('video-select').append(option);
    });
    $('member-original').hidden = !note.originalLocked;
    $('original-status').textContent = note.originalLocked ? '原视频下载需要 Brclio 会员' : !state.note.originalVideos?.length && note.hasOriginalVideo === true ? '页面声明有原视频，但暂未取得可下载地址' : note.hasOriginalVideo === false ? '未提供原视频' : state.note.originalVideos?.length ? '含原视频候选' : '按可用清晰度保存';
    renderVideo(); renderSelection(); syncNativeBusy(); message('笔记已解析，可以选择媒体并保存。');
  }
  const showMembership = () => window.dispatchEvent(new Event('brclio:open-membership'));
  click('member-original', showMembership);
  click('member-profile', showMembership);
  let membershipUser = '';
  window.addEventListener('brclio:membership-state', ({ detail }) => {
    const previous = membershipUser;
    membershipUser = detail?.userId || '';
    if (previous && previous !== membershipUser) sharedNoteRevision++;
    $('member-profile').hidden = detail?.permissions?.xhsProfileBatch === true;
    if (state.note?.originalVideos?.length && (!detail?.permissions?.xhsOriginalVideo || (previous && previous !== membershipUser))) {
      renderNote({ ...state.note, originalVideos: [], originalLocked: true, hasOriginalVideo: true });
    }
    if (detail?.active && detail?.permissions?.xhsOriginalVideo && state.note?.originalLocked && !nativeBusy()) {
      $('parse-form').requestSubmit();
    }
  });
  function videoLabel(video, index) { return [video.label || video.quality || video.name || `候选 ${index + 1}`, video.original || video.isOriginal ? '原视频' : '', video.width && video.height ? `${video.width} × ${video.height}` : '', video.size ? `${(video.size / 1048576).toFixed(1)} MB` : ''].filter(Boolean).join(' · '); }
  function renderVideo() {
    const preview = $('video-preview'), video = videoCandidates()[Number($('video-select').value || 0)];
    preview.hidden = !video; preview.pause(); preview.removeAttribute('src'); preview.removeAttribute('poster');
    if (video?.url) {
      const cover = state.note?.images?.[0]?.url;
      if (cover) preview.poster = mediaURL(cover);
      preview.src = mediaURL(video.url, 'video');
    }
    syncNativeBusy();
  }
  async function saveNote(format = 'all', images = selectedImages()) { const result = await performTransfer('saveNote', { note: state.note, images, format }, '正在保存笔记素材…'); message((result?.canceled || result?.cancelled) ? '已取消保存。' : '笔记素材已保存。'); return result; }
  async function exportArchive(format, images = selectedImages()) {
    if (nativeBusy()) throw new Error('已有素材正在处理，请完成或取消后重试。');
    const requestId = `archive-${crypto.randomUUID()}`; state.archiveRequest = requestId; syncNativeBusy(); showDownloadProgress('archive', '正在准备下载素材并打包 ZIP…');
    try {
      const result = await request('exportArchive', { requestId, note: state.note, images, format, deviceMemory: navigator.deviceMemory });
      const cancelled = Boolean(result?.canceled || result?.cancelled), failedCount = result?.failedCount || result?.failures?.length || 0;
      const details = (result?.failures || []).map(failure => `第 ${failure.index} 张${failure.kind === 'video' ? '实况视频' : '原图'}：${failure.message}`).join('；');
      const description = cancelled ? 'ZIP 导出已取消。' : failedCount ? `ZIP 已保存：${result.count} 个素材成功，${failedCount} 个未加入。${details}` : 'ZIP 已保存，内含所选素材与笔记文案。';
      finishDownloadProgress('archive', description, cancelled || failedCount > 0); message(description, !cancelled && failedCount > 0); return result;
    }
    catch (error) { finishDownloadProgress('archive', error.message, true); throw error; }
    finally { state.archiveRequest = null; $('cancel-archive').hidden = true; syncNativeBusy(); }
  }
  async function saveVideo(video, filename, requireAudio = true) {
    if (nativeBusy()) throw new Error('已有素材正在处理，请完成或取消后重试。');
    const requestId = crypto.randomUUID(); state.videoRequest = requestId; syncNativeBusy(); showDownloadProgress('video', '准备下载，请选择保存位置…');
    videoTiming = { started: performance.now(), last: { phase: 'preparing' }, transferStart: null, attempt: null };
    videoTiming.timer = setInterval(() => updateDownloadProgress('video', videoTiming.last), 1000);
    try { const result = await request('saveVideo', { requestId, video, filename, requireAudio }); const cancelled = Boolean(result?.canceled || result?.cancelled); finishDownloadProgress('video', cancelled ? '已取消下载。' : '视频已下载并保存。', cancelled); message($('video-status').textContent); }
    catch (error) { finishDownloadProgress('video', error.message, true); throw error; }
    finally { state.videoRequest = null; $('cancel-video').hidden = true; syncNativeBusy(); }
  }
  $('parse-form').addEventListener('submit', event => {
    event.preventDefault(); if (nativeBusy()) return;
    void run($('parse'), async () => {
      const text = $('share').value.trim(); if (!text) throw new Error('请先粘贴笔记链接或分享文案。');
      const revision = sharedNoteRevision;
      state.parseBusy = true; $('parse-form').setAttribute('aria-busy', 'true'); syncNativeBusy(); $('video-preview').pause();
      state.clipboardSeen = text; $('clipboard-notice').hidden = true; message('正在解析笔记…');
      try {
        if ($('engine').value === 'python' && state.hostPlatform !== 'android') await checkPythonAvailability();
        if (revision !== sharedNoteRevision) return;
        const result = await request('parse', { text, engine: $('engine').value });
        if (revision !== sharedNoteRevision) return;
        renderNote({ ...(result.note || result), sourceUrl: (result.note || result).sourceUrl ?? (text.match(/https?:\/\/[^\s<>]+/)?.[0] || '') });
      } catch (error) {
        if (revision === sharedNoteRevision) throw error;
      } finally { state.parseBusy = false; $('parse-form').setAttribute('aria-busy', 'false'); syncNativeBusy(); }
    });
  });
  click('paste', async () => { const result = await request('readClipboard'); $('share').value = typeof result === 'string' ? result : result.text || ''; state.clipboardSeen = $('share').value.trim(); $('clipboard-notice').hidden = true; $('share').focus(); });
  click('copy-content', () => copyText(noteText())); click('export-content', async () => { const { makeNoteTextFileData } = await import('./xhs/lib/archive.js'); const note = state.note; if (!note) throw new Error('请先解析笔记。'); const engine = note.engine === 'python' ? 'Python' : state.hostPlatform === 'android' ? '本地 JavaScript' : 'Node.js'; return download(new Blob([makeNoteTextFileData({ ...note, engine })], { type: 'text/plain;charset=utf-8' }), `${title()}.txt`); });
  click('save-note', () => saveNote()); click('save-images', async () => { const result = await performTransfer('saveImages', { images: selectedImages(), title: title() }, '正在保存所选原图…'); message((result?.canceled || result?.cancelled) ? '已取消保存。' : '所选原图已保存。'); });
  click('export-selected', () => exportArchive('selected')); click('export-images', () => exportArchive('images')); click('export-live', () => exportArchive('live', selectedImages().filter(image => image.liveVideo?.url))); click('cancel-archive', () => request('cancelArchive', { requestId: state.archiveRequest })); click('copy-image-links', () => copyText(selectedImages().map(image => image.url).join('\n')));
  click('invert-selection', () => { state.selected = new Set((state.note?.images || []).map((image, i) => image.index ?? i + 1).filter(index => !state.selected.has(index))); for (const [i, checkbox] of [...$('image-grid').querySelectorAll('input')].entries()) checkbox.checked = state.selected.has(state.note.images[i].index ?? i + 1); renderSelection(); });
  click('share-images', async () => { const result = await performTransfer('shareImages', {images:selectedImages(),title:title()}, '正在准备原图分享…'); message(result?.cancelled || result?.canceled ? '已取消分享。' : '已打开系统分享，请选择接收应用。'); });
  click('copy-images', () => copyOriginalImages(selectedImages(), true)); click('save-live', () => saveNote('live', selectedImages().filter(image => image.liveVideo?.url)));
  $('select-all').addEventListener('change', event => { state.selected = new Set(event.target.checked ? state.note.images.map((image, i) => image.index ?? i + 1) : []); for (const checkbox of $('image-grid').querySelectorAll('input')) checkbox.checked = event.target.checked; renderSelection(); });
  $('video-select').addEventListener('change', renderVideo);
  click('save-video', () => {
    const video = videoCandidates()[Number($('video-select').value || 0)];
    if (!video) throw new Error('没有可下载的视频。');
    const family = video.isOriginal ? state.note.originalVideos || [] : state.note.videos || [];
    const alternatives = family.filter(item => item.url !== video.url && item.hasAudio !== false);
    const backups = state.hostPlatform === 'android' ? video.backupUrls || []
      : [...alternatives.map(item => item.url), ...(video.backupUrls || []), ...alternatives.flatMap(item => item.backupUrls || [])];
    const backupUrls = [...new Set(backups.filter(url => url && url !== video.url))].slice(0, state.hostPlatform === 'android' ? 8 : 19);
    return saveVideo({ ...video, backupUrls }, `${title()}${video.isOriginal ? '-原视频' : ''}.mp4`);
  });
  click('cancel-video', () => request('cancelVideo', { requestId: state.videoRequest }));
  click('copy-video-link', async () => { const video = videoCandidates()[Number($('video-select').value || 0)]; if (!video?.url) throw new Error('没有可复制的视频链接。'); if (video.isOriginal) { await request('copyVideoLink', { url: video.url }); message('已复制到剪贴板。'); }
    else return copyText(video.url); });
  click('open-video-link', () => { const video = videoCandidates()[Number($('video-select').value || 0)]; if (!video?.url) throw new Error('没有可打开的视频链接。'); return request('openVideo', { url: video.url }); });
  const sessionStates = {
    unknown: ['pending', '未确认', '打开登录窗口，确认当前账号。'],
    'logged-out': ['pending', '未登录', '尚未登录小红书，请打开登录窗口。'],
    'logged-in': ['ready', '已就绪', '已登录小红书'],
    'login-required': ['pending', '需登录', '主页要求登录，登录后可继续任务。'],
    restricted: ['warning', '需验证', '主页访问受限，完成验证后可继续任务。'],
    error: ['warning', '检测异常', '暂时无法检测会话，请稍后重试。']
  };
  function updateSessionCard() {
    let status = loginSnapshot.loggedIn ? 'logged-in' : loginSnapshot.status;
    if (sessionPauseReason === 'RATE_LIMITED') status = 'restricted';
    if (sessionPauseReason === 'AUTH_REQUIRED' && status !== 'error') status = 'login-required';
    const [tone, badge, detail] = sessionStates[status] || sessionStates.unknown;
    $('session-card').dataset.session = tone;
    $('session-badge').textContent = badge;
    const description = status === 'logged-in' && loginSnapshot.nickname ? detail + ' · ' + loginSnapshot.nickname : detail;
    $('login-status').textContent = description;
    $('login-status').title = description;
    $('login').classList.toggle('button-primary', tone !== 'ready');
    $('login').classList.toggle('button-outline', tone === 'ready');
  }
  function renderLogin(login) {
    if (!login || typeof login.status !== 'string') return;
    loginRevision++;
    loginSnapshot = login;
    updateSessionCard();
  }
  async function refreshLoginState(checkWebsite) {
    const revision = ++loginRevision;
    await platformReady;
    if (revision !== loginRevision || !isNative || state.hostPlatform === 'android' || !xhsVisible() || (checkWebsite && $('panel-profile').hidden)) return;
    try {
      const login = await request('loginState', checkWebsite ? { checkWebsite: true } : {});
      if (revision === loginRevision) renderLogin(login);
    } catch {
      if (revision === loginRevision && checkWebsite) renderLogin({ status: 'error' });
    }
  }
  click('login', () => request('login', { profileUrl: $('profile-url').value.trim() }));
  click('refresh-login', async () => {
    $('refresh-login').setAttribute('aria-busy', 'true');
    try { await refreshLoginState(true); }
    finally { $('refresh-login').removeAttribute('aria-busy'); }
  });
  click('clear-login', async () => {
    const result = await request('clearLogin');
    if (result?.cancelled || result?.canceled) { message('已取消清除小红书会话。'); return; }
    renderLogin(result?.loginState || result);
    if (result?.profileState) renderProfile(result.profileState);
    message('已清除小红书登录信息与缓存。');
  });
  function setProfileDirectory(directory) {
    state.directory = directory; $('directory').textContent = directory; $('directory').title = directory;
    if ($('message').dataset.reason === 'directory') message('');
  }
  click('choose-directory', async () => {
    const result = await request('chooseDirectory'), directory = typeof result === 'string' ? result : result?.directory;
    if (directory) {
      state.profileDirty.add('directory'); setProfileDirectory(directory);
      const existing = state.profile?.directory;
      message(existing && existing !== directory && ['paused', 'cancelled', 'canceled', 'error'].includes(state.profile?.status)
        ? '保存目录已设置；开始新任务会使用此目录，继续原任务仍使用原目录。' : '保存目录已设置。');
    }
  });
  click('open-directory', () => request('openDirectory', { directory: state.directory || undefined }));
  let profileCountdownTimer;
  function updateProfileCountdown() {
    const label = $('profile-countdown'), next = Number(state.profile?.nextRequestAt);
    const active = state.profile?.status === 'waiting' && Number.isFinite(next) && next > 0 && xhsVisible();
    label.hidden = !active;
    if (active) label.textContent = next > Date.now() ? `还需等待 ${Math.ceil((next - Date.now()) / 1000)} 秒` : '即将继续下一次请求…';
    if (!active && profileCountdownTimer) { clearInterval(profileCountdownTimer); profileCountdownTimer = null; }
    if (active && !profileCountdownTimer) profileCountdownTimer = setInterval(updateProfileCountdown,1000);
  }
  function renderProfile(profile = {}) {
    if (profile !== state.profile) profileRevision++;
    const pauseReason = profile.status === 'paused' ? profile.pauseReason || '' : '';
    if (pauseReason !== sessionPauseReason) {
      sessionPauseReason = pauseReason;
      updateSessionCard();
    }
    state.profile = profile; updateProfileCountdown(); const desktop = isNative && state.hostPlatform !== 'android'; const active = ['discovering', 'downloading', 'waiting'].includes(profile.status);
    if (profile.directory && !state.profileDirty.has('directory')) setProfileDirectory(profile.directory);
    if (profile.profileUrl && !state.profileDirty.has('profile-url') && document.activeElement !== $('profile-url')) $('profile-url').value = profile.profileUrl;
    for (const [id, key] of [['interval', 'intervalSeconds'], ['jitter', 'jitterSeconds']]) if (profile[key] !== undefined && !state.profileDirty.has(id) && document.activeElement !== $(id)) $(id).value = String(profile[key]);
    $('profile-status').textContent = labels[profile.status] || profile.status || '尚未开始';
    $('profile-message').textContent = [profile.message, profile.currentTitle, profile.nextRequestAt ? `下一次请求：${new Date(profile.nextRequestAt).toLocaleTimeString('zh-CN')}` : ''].filter(Boolean).join(' · ');
    const items = profile.items || [], failed = profile.failed ?? items.filter(item => item.status === 'failed').length;
    const total = profile.discovered ?? items.length, processed = ['completed','skipped','failed'].reduce((sum, key) => sum + (profile[key] ?? items.filter(item => item.status === key).length), 0);
    $('profile-progress').hidden = !active && !total;
    if (!profile.discoveryComplete || profile.status === 'discovering' || !total) $('profile-progress').removeAttribute('value');
    else $('profile-progress').value = Math.min(profile.status === 'completed' ? 100 : 99, processed / total * 100);
    $('profile-progress').setAttribute('aria-valuetext', profile.discoveryComplete ? `已处理 ${processed} / ${total} 篇` : `已处理 ${processed} 篇，发现数量仍可能增加`);
    const completeness = $('profile-completeness');
    completeness.hidden = !profile.profileUrl && !total;
    completeness.textContent = profile.discoveryComplete ? `已确认主页末尾，共发现 ${total} 篇。`
      : [`尚未确认主页末尾；当前已发现 ${total} 篇，数量仍可能增加。`,
        profile.discoveryIssue || (active ? '正在读取完整主页列表，确认主页末尾后再开始下载。' : '继续任务会重新扫描、去重并补全列表。')].join(' ');
    $('profile-stats').replaceChildren();
    for (const [key, label] of [['discovered', '已发现'], ['completed', '完成'], ['skipped', '跳过'], ['failed', '失败']]) { const span = element('span', '', label + ' '); span.append(element('strong', '', String(profile[key] ?? (key === 'discovered' ? items.length : items.filter(item => item.status === key).length)))); $('profile-stats').append(span); }
    const resumable = Boolean(profile.profileUrl && profile.directory) && ['paused', 'cancelled', 'canceled', 'error'].includes(profile.status);
    $('profile-start').disabled = !desktop || active; $('profile-pause').disabled = !desktop || !active; $('profile-resume').disabled = !desktop || !resumable; $('profile-cancel').disabled = !desktop || !active && profile.status !== 'paused'; $('profile-retry').disabled = !desktop || active || !failed;
    $('choose-directory').disabled = !desktop || active;
    $('copy-failed').disabled = !failed;
    const filtered = items.map((item,index) => ({...item, sequence:item.sequence || index + 1})).filter(item => state.profileFilter !== 'failed' || item.status === 'failed')
      .sort((a,b) => Number(b.status === 'failed') - Number(a.status === 'failed') || a.sequence - b.sequence);
    const visible = filtered.slice(0, state.profileVisible);
    const remaining = filtered.length - visible.length;
    const countText = `已显示 ${visible.length} / 共 ${filtered.length} 篇`;
    if ($('queue-count').textContent !== countText) $('queue-count').textContent = countText;
    $('queue-filter').value = state.profileFilter;
    $('queue-more').disabled = remaining === 0;
    $('queue-all').disabled = remaining === 0;
    $('queue-all').textContent = remaining ? `展开全部（余 ${remaining} 篇）` : '展开全部';
    $('profile-items').tabIndex = visible.length ? 0 : -1;
    const rowsKey = JSON.stringify([active,desktop,visible.map(({id,url,title,status,error,sequence,directoryName})=>[id,url,title,status,error,sequence,directoryName])]);
    if (rowsKey === state.profileRowsKey) return; state.profileRowsKey = rowsKey;
    const scroll = $('profile-items').scrollTop, fragment = document.createDocumentFragment();
    for (const item of visible) {
      const row = element('li'), detail = element('div', 'xhs-queue-detail');
      const title = element('strong', '', item.title || item.id || '待解析笔记');
      title.title = title.textContent;
      detail.append(title);
      if (item.directoryName) detail.append(element('small', '', `文件夹：${item.directoryName}`)); if (item.error) detail.append(element('small', '', item.error));
      row.append(element('span', 'xhs-queue-number', String(item.sequence).padStart(3, '0')), detail, element('span', 'xhs-queue-state ' + item.status, labels[item.status] || item.status));
      if (item.status === 'failed') { const actions = element('div', 'xhs-queue-actions'), retry = actionButton('重试', async () => { profileRevision++; message(''); const profile = await request('retryItem', { noteId: item.id }); state.profileDirty.delete('directory'); renderProfile(profile); }); retry.disabled = !desktop || active;
        actions.append(retry, actionButton('复制链接', () => copyText(failedURL(item)), false), actionButton('转单篇', () => transferToNote(failedURL(item)), false)); row.append(actions); }
      fragment.append(row);
    }
    $('profile-items').replaceChildren(fragment); $('profile-items').scrollTop = scroll;
  }
  $('queue-filter').addEventListener('change', event => {
    state.profileFilter = event.target.value;
    state.profileVisible = 100;
    $('profile-items').scrollTop = 0;
    renderProfile(state.profile || {});
  });
  $('queue-more').addEventListener('click', () => {
    state.profileVisible += 100;
    renderProfile(state.profile);
  });
  $('queue-all').addEventListener('click', () => {
    state.profileVisible = Infinity;
    renderProfile(state.profile);
  });
  function failedURL(item) { return item.url || `https://www.xiaohongshu.com/explore/${item.id}`; }
  function transferToNote(text) {
    if (nativeBusy()) { message('单篇下载正在处理，请完成后再打开另一篇笔记。'); return false; }
    state.note = null; state.selected.clear();
    $('note-result').hidden = true; $('image-grid').replaceChildren(); $('video-select').replaceChildren();
    if ($('image-dialog').open) $('image-dialog').close();
    renderVideo(); renderSelection();
    setTab('note'); $('share').value = text; $('share').focus();
    $('share').scrollIntoView({ block: 'center', behavior: 'instant' });
    message('链接已填入单篇下载，点击“解析笔记”继续。');
    return true;
  }
  click('copy-failed', () => copyText((state.profile?.items || []).filter(item => item.status === 'failed').map(failedURL).join('\n')));
  for (const id of ['profile-url', 'interval', 'jitter']) $(id).addEventListener('input', () => state.profileDirty.add(id));
  $('profile-form').addEventListener('submit', event => { event.preventDefault(); void run($('profile-start'), async () => { if (!state.directory) throw Object.assign(new Error('请先选择保存目录。'), { reason: 'directory' }); profileRevision++; message(''); const profile = await request('startProfile', { profileUrl: $('profile-url').value.trim(), directory: state.directory, intervalSeconds: Number($('interval').value), jitterSeconds: Number($('jitter').value) }); state.profileDirty.clear(); state.profileFilter = 'all'; state.profileVisible = 100; state.profileRowsKey = ''; renderProfile(profile); }); });
  for (const [id, action] of [['profile-pause', 'pauseProfile'], ['profile-resume', 'resumeProfile'], ['profile-cancel', 'cancelProfile'], ['profile-retry', 'retryFailed']]) click(id, async () => {
    profileRevision++; message(''); const profile = await request(action);
    if (action === 'resumeProfile' || action === 'retryFailed') state.profileDirty.delete('directory');
    renderProfile(profile);
  });
  let liveModulePromise;
  const liveModule = () => liveModulePromise ||= import('./xhs/lib/live-photo-maker.js');
  const liveImageEdits = new WeakMap(), liveImageEditPresets = new WeakMap();
  let livePlan = null, livePlanController = null, livePlanRevision = 0, liveCompatibility = false, livePlanOptionsKey = '';
  let liveEditorModulePromise, imageEditorController;
  const imageEdits = () => state.files.map(file => liveImageEdits.get(file));
  let supportLoaded = false, liveSupportRevision = 0, liveSupportController = null;
  function renderLiveSupport(support) {
    state.liveSupport = support;
    $('live-support').textContent = support.supported ? `支持本地制作 · ${support.heicSupported ? 'JPG / HEIC' : 'JPG'}${support.audioSupported ? ' · 支持保留声音' : ''}` : support.message;
    $('live-format').querySelector('[value="heic"]').disabled = !support.heicSupported;
    if (!support.heicSupported) $('live-format').value = 'jpeg';
    syncLiveControls();
  }
  async function loadLiveSupport() {
    if (supportLoaded) return;
    supportLoaded = true;
    const revision = ++liveSupportRevision, controller = new AbortController(); liveSupportController = controller;
    try {
      const support = await (await liveModule()).checkLivePhotoSupport({ signal: controller.signal });
      if (controller.signal.aborted || revision !== liveSupportRevision) return;
      renderLiveSupport(support);
    } catch (error) {
      if (controller.signal.aborted || revision !== liveSupportRevision) return;
      supportLoaded = false; $('live-support').textContent = error.message;
    } finally { if (liveSupportController === controller) liveSupportController = null; }
  }
  function clearPreview() { state.previewController?.abort(); state.previewController = null; cancelAnimationFrame(state.previewTimer); state.previewTimer = null; $('live-preview-video').pause(); $('live-preview-video').removeAttribute('src'); $('live-preview-video').hidden = true; $('live-preview-image').hidden = true; $('live-preview-canvas').hidden = true; $('live-preview-image').style.transform = ''; for (const url of state.previewUrls) URL.revokeObjectURL(url); state.previewUrls = []; $('live-preview-empty').hidden = false; }
  function objectURL(blob) { const url = URL.createObjectURL(blob); state.previewUrls.push(url); return url; }
  function invalidateLive() { state.liveResult = null; $('live-result').hidden = true; clearPreview(); $('live-status').textContent = ''; livePlanController?.abort(); livePlanController = null; livePlanRevision++; livePlan = null; liveCompatibility = false; $('live-retry').hidden = true; }
  function liveOptions() { return { start: state.fileInfo?.kind === 'video' ? Number($('live-start').value) : 0, duration: Number($('live-duration').value), keyPhotoTime: Number($('live-cover').value), speed: state.fileInfo?.kind === 'video' ? Number($('live-speed').value) : 1, motion: $('live-motion').value, imageEdits: imageEdits(), includeAudio: state.fileInfo?.kind === 'video' && $('live-audio').checked, photoFormat: $('live-format').value, sizePolicy: $('live-size-policy').value, compatibility: liveCompatibility }; }
  async function updateLivePlan() {
    livePlanController?.abort(); livePlan = null;
    livePlanOptionsKey = JSON.stringify(liveOptions());
    const revision = ++livePlanRevision, fileRevision = state.fileRevision;
    $('live-plan').hidden = !state.files.length; $('live-audio-choice').hidden = true;
    if (!state.files.length || !state.fileInfo) { livePlanController = null; syncLiveControls(); return false; }
    liveSupportRevision++; liveSupportController?.abort(); liveSupportController = null;
    const controller = new AbortController(); livePlanController = controller;
    $('live-plan-summary').textContent = '正在检查素材尺寸与当前设备的编码能力…';
    $('live-plan-detail').textContent = ''; syncLiveControls();
    try {
      const module = await liveModule(); controller.signal.throwIfAborted();
      const plan = await module.planLivePhoto([...state.files], liveOptions(), { signal: controller.signal, info: state.fileInfo });
      if (controller.signal.aborted || revision !== livePlanRevision || fileRevision !== state.fileRevision) return false;
      livePlan = plan;
      // This completed plan checked the actual current inputs. A startup probe
      // that hangs or settles later must never override this newer evidence.
      liveSupportRevision++; liveSupportController?.abort(); liveSupportController = null;
      supportLoaded = true; renderLiveSupport(plan.support);
      $('live-plan-summary').textContent = `预计照片 ${plan.photo.width} × ${plan.photo.height} · 动态 ${plan.video.width} × ${plan.video.height}`;
      const changes = [];
      if (plan.video.resized) changes.push('动态部分将等比例缩小以兼容当前设备，保留完整构图。');
      if (plan.photo.resized) changes.push('照片将等比例缩小到上方尺寸。');
      else changes.push('照片保留原始或裁切后的分辨率。');
      changes.push('原文件保持不变。');
      if (liveCompatibility) changes.push('本次使用兼容尺寸重试，保留素材和编辑设置。');
      $('live-plan-detail').textContent = changes.join(' ');
      const audio = plan.audio || {};
      $('live-audio-choice').hidden = !audio.requiresChoice;
      if (audio.requiresChoice) {
        $('live-audio-reason').textContent = audio.reason || '当前设置无法保留声音，请明确选择是否允许无声制作。';
        $('live-keep-audio').hidden = !audio.supported || Number($('live-speed').value) === 1;
      }
      return !audio.requiresChoice;
    } catch (error) {
      if (revision !== livePlanRevision) return false;
      if (controller.signal.aborted) { $('live-plan-summary').textContent = '素材检查已取消'; $('live-plan-detail').textContent = '素材已保留，调整设置后会重新检查。'; return false; }
      $('live-plan-summary').textContent = '当前设置暂不能生成实况';
      $('live-plan-detail').textContent = error.message;
      $('live-retry').hidden = !['SIZE_UNSUPPORTED', 'ENCODER_UNSUPPORTED'].includes(error.code);
      return false;
    } finally { if (livePlanController === controller) { livePlanController = null; syncLiveControls(); } }
  }
  function syncLiveControls() {
    const busy = state.liveBusy, video = state.fileInfo?.kind === 'video';
    if (state.liveSupport) $('live-format').querySelector('[value="heic"]').disabled = !state.liveSupport.heicSupported;
    $('live-start').disabled = busy || !video; $('live-speed').disabled = busy || !video; $('live-motion').disabled = busy || video;
    $('live-audio').disabled = busy || !video || state.fileInfo?.hasAudio === false;
    $('live-generate').disabled = busy || !state.fileInfo || !state.files.length || !livePlan || Boolean(livePlanController) || livePlan.audio?.requiresChoice === true;
    $('live-preview').disabled = busy || !state.fileInfo || !state.files.length || !livePlan || Boolean(livePlanController);
    for (const id of ['live-retry', 'live-keep-audio', 'live-allow-silent']) $(id).disabled = busy || Boolean(livePlanController);
  }
  async function editLiveImage(file) {
    if (state.liveBusy || state.fileInfo?.kind !== 'images') return;
    imageEditorController?.abort(); const controller = new AbortController(); imageEditorController = controller;
    const revision = state.fileRevision; let batchBusy = false;
    try {
      const module = await (liveEditorModulePromise ||= import('./xhs/lib/live-photo-editor.js'));
      if (controller.signal.aborted || revision !== state.fileRevision) return;
      const result = await module.openLivePhotoImageEditor({ file, edit: liveImageEdits.get(file), preset: liveImageEditPresets.get(file), signal: controller.signal });
      if (!result || controller.signal.aborted || revision !== state.fileRevision || !state.files.includes(file)) return;
      let prepared;
      if (result.all) {
        batchBusy = true; setLiveBusy(true);
        prepared = await module.prepareLivePhotoImageEdits([...state.files], result.edit, result.aspectRatio, { signal: controller.signal,
          onProgress: (index, count) => { $('live-status').textContent = `正在统一调整图片 ${index} / ${count}…`; } });
      } else prepared = [[file, result.edit]];
      if (controller.signal.aborted || revision !== state.fileRevision) return;
      const meaningful = edit => edit.crop.x !== 0 || edit.crop.y !== 0 || edit.crop.width !== 1 || edit.crop.height !== 1
        || edit.rotation !== 0 || edit.flipX || edit.flipY || edit.brightness !== 1 || edit.contrast !== 1 || edit.saturation !== 1;
      for (const [target, edit] of prepared) {
        if (meaningful(edit)) liveImageEdits.set(target, edit);
        else liveImageEdits.delete(target);
        if (result.preset && result.preset !== 'free') liveImageEditPresets.set(target, result.preset);
        else liveImageEditPresets.delete(target);
      }
      invalidateLive(); renderFiles(); await updateLivePlan();
      $('live-status').textContent = result.all ? `已将裁切与调整应用到全部 ${state.files.length} 张图片，原文件保留。` : `已保存 ${file.name} 的裁切与调整，原文件保留。`;
    } catch (error) {
      if (controller.signal.aborted) { if (batchBusy && revision === state.fileRevision) $('live-status').textContent = '统一调整已取消，没有保存本次修改。'; }
      else throw error;
    } finally { if (imageEditorController === controller) { imageEditorController = null; if (batchBusy && revision === state.fileRevision) setLiveBusy(false); } }
  }
  function renderFiles() {
    $('live-file-list').replaceChildren();
    state.files.forEach((file, index) => {
      const li = element('li');
      li.append(element('span', '', `${index + 1}. ${file.name} · ${(file.size / 1048576).toFixed(1)} MB${liveImageEdits.has(file) ? ' · 已编辑' : ''}`));
      if (state.fileInfo?.kind === 'images') {
        const edit = element('button', 'xhs-file-edit', '编辑'); edit.type = 'button'; edit.setAttribute('aria-label', `编辑 ${file.name}`);
        edit.disabled = state.liveBusy; edit.addEventListener('click', () => { void run(edit, () => editLiveImage(file)); }); li.append(edit);
      }
      for (const [label, shift] of [['↑', -1], ['↓', 1]]) {
        const button = element('button', '', label); button.type = 'button'; button.setAttribute('aria-label', `将 ${file.name} ${shift < 0 ? '上移' : '下移'}`);
        button.disabled = state.liveBusy || index + shift < 0 || index + shift >= state.files.length;
        button.addEventListener('click', () => { const files = [...state.files]; [files[index], files[index + shift]] = [files[index + shift], files[index]]; selectLiveFiles(files, true); }); li.append(button);
      }
      const remove = element('button', '', '移除'); remove.type = 'button'; remove.setAttribute('aria-label', `移除 ${file.name}`); remove.disabled = state.liveBusy;
      remove.addEventListener('click', () => selectLiveFiles(state.files.filter((_, position) => position !== index))); li.append(remove);
      $('live-file-list').append(li);
    });
  }
  const compressedLiveFiles = new WeakSet();
  function confirmLiveCompression(info, count, signal, limits) {
    signal.throwIfAborted();
    const dialog = $('live-compress-dialog');
    const reasons = [];
    if (info.pixels > limits.maxDecodedPixels) reasons.push(`总像素约 ${(info.pixels / 10000).toLocaleString('zh-CN', { maximumFractionDigits: 0 })} 万，超过 ${limits.maxDecodedPixels / 10000} 万`);
    if (info.bytes > limits.maxBytes) reasons.push(`总大小 ${(info.bytes / 1048576).toFixed(1)} MB，超过 ${limits.maxBytes / 1048576} MB`);
    $('live-compress-description').textContent = `所选 ${count} 张图片${reasons.join('；')}。是否压缩后继续导入？`;
    return new Promise(resolve => {
      const finish = accepted => {
        dialog.removeEventListener('close', closed); signal.removeEventListener('abort', canceled);
        $('live-compress-confirm').removeEventListener('click', confirmed); $('live-compress-cancel').removeEventListener('click', canceled);
        if (dialog.open) dialog.close();
        resolve(accepted && !signal.aborted);
      };
      const closed = () => finish(false), canceled = () => finish(false), confirmed = () => finish(true);
      dialog.addEventListener('close', closed, { once: true }); signal.addEventListener('abort', canceled, { once: true });
      $('live-compress-confirm').addEventListener('click', confirmed); $('live-compress-cancel').addEventListener('click', canceled);
      dialog.showModal();
    });
  }
  function selectLiveFiles(files, preserveOptions = false) {
    const revision = ++state.fileRevision;
    imageEditorController?.abort(); imageEditorController = null;
    state.fileController?.abort(); state.liveController?.abort();
    invalidateLive(); message(''); $('live-progress').hidden = true; state.files = []; state.fileInfo = null; renderFiles();
    $('live-plan').hidden = true;
    if (!files.length) { $('live-source-info').textContent = '素材留在你的设备上。'; setLiveBusy(false); return; }
    const controller = new AbortController(); state.fileController = controller; setLiveBusy(true);
    $('live-source-info').textContent = '正在读取所选素材…';
    void (async () => {
      try {
        const module = await liveModule(); controller.signal.throwIfAborted();
        let info = await module.inspectLivePhotoFiles(files, { signal: controller.signal, allowOversizedImages: true });
        controller.signal.throwIfAborted();
        if (info.requiresCompression) {
          $('live-source-info').textContent = '图片较大，等待确认压缩导入。';
          const accepted = await confirmLiveCompression(info, files.length, controller.signal, module.LIVE_PHOTO_LIMITS);
          controller.signal.throwIfAborted();
          if (!accepted) { diagnostic('live.import', 'cancel'); $('live-source-info').textContent = '已取消导入，可重新选择图片。'; return; }
          $('live-progress').hidden = false; $('live-progress').value = 0;
          files = await module.compressLivePhotoFiles(files, { signal: controller.signal, onProgress: progress => {
            if (revision === state.fileRevision && !controller.signal.aborted) { $('live-progress').value = progress.progress * 100; $('live-source-info').textContent = progress.message; }
          } });
          files.forEach(file => compressedLiveFiles.add(file));
          info = await module.inspectLivePhotoFiles(files, { signal: controller.signal });
        }
        if (revision !== state.fileRevision || controller.signal.aborted) return;
        if (info.kind === 'video' && info.duration < .5) throw new Error('视频至少需要 0.5 秒，请选择更长的片段。');
        state.files = files; state.fileInfo = info;
        $('live-source-info').textContent = `${info.kind === 'video' ? `视频 · ${info.duration.toFixed(2)} 秒` : `${files.length} 张图片`} · ${info.width} × ${info.height}${files.some(file => compressedLiveFiles.has(file)) ? ' · 已压缩导入，原文件保留' : ' · 原始分辨率'}`;
        if (!preserveOptions) { const duration = info.kind === 'video' ? Math.min(3, Math.floor(info.duration * 100) / 100) : 3;
          $('live-duration').value = String(duration); $('live-start').value = '0'; $('live-speed').value = '1'; $('live-cover').value = String(duration / 2);
          $('live-motion').value = 'zoom'; $('live-audio').checked = info.hasAudio !== false; }
        renderFiles(); diagnostic('live.import', 'ok'); void loadLiveSupport(); await updateLivePlan();
      } catch (error) {
        if (revision !== state.fileRevision) return;
        $('live-source-info').textContent = controller.signal.aborted ? '素材读取已取消，请重新选择。' : '素材读取失败，请重新选择。';
        diagnostic('live.import', controller.signal.aborted ? 'cancel' : 'error');
        if (!controller.signal.aborted) message(error.message, true);
      } finally {
        if (state.fileController === controller) { state.fileController = null; if (!state.files.length) $('live-files').value = ''; $('live-progress').hidden = true; setLiveBusy(false); }
      }
    })();
  }
  $('live-files').addEventListener('change', event => selectLiveFiles([...event.target.files]));
  const fileDrop = document.querySelector('[for="xhs-live-files"]');
  for (const type of ['dragenter','dragover']) fileDrop.addEventListener(type, event => { event.preventDefault(); event.stopPropagation(); });
  fileDrop.addEventListener('drop', event => { event.preventDefault(); event.stopPropagation(); if (state.liveBusy) return; $('live-files').value = ''; selectLiveFiles([...event.dataTransfer.files]); });
  for (const id of ['live-start', 'live-duration', 'live-cover', 'live-speed', 'live-motion', 'live-audio', 'live-format', 'live-size-policy']) {
    const changed = () => {
      // Plan while typing. A later blur/change for the same value must not
      // disable a ready Generate button between pointerdown and click.
      if (JSON.stringify(liveOptions()) === livePlanOptionsKey) return;
      invalidateLive();
      if (id === 'live-duration') { const duration = Number($('live-duration').value); if (Number($('live-cover').value) >= duration) $('live-cover').value = String(duration / 2); }
      syncLiveControls(); void updateLivePlan();
    };
    $(id).addEventListener('input', changed); $(id).addEventListener('change', changed);
  }
  click('live-allow-silent', async () => { $('live-audio').checked = false; invalidateLive(); await updateLivePlan(); });
  click('live-keep-audio', async () => { $('live-speed').value = '1'; $('live-audio').checked = true; invalidateLive(); await updateLivePlan(); });
  function assertLiveFiles() { if (!state.files.length || !state.fileInfo) throw new Error('请先选择图片或视频素材。'); }
  async function previewLive() {
    assertLiveFiles(); const module = await liveModule(), raw = liveOptions();
    if (!livePlan || livePlanController) throw new Error('请先完成素材与尺寸检查。');
    const options = { ...raw, ...module.normalizeLivePhotoOptions({ ...raw, kind: state.fileInfo.kind, sourceDuration: state.fileInfo.duration }) };
    clearPreview(); const controller = new AbortController(); state.previewController = controller; $('live-preview-empty').hidden = true;
    if (state.fileInfo.kind === 'video') {
      const video = $('live-preview-video'); video.hidden = false; video.playbackRate = options.speed; video.muted = !options.includeAudio;
      const ready = await new Promise((resolve, reject) => {
        const done = value => { cleanup(); resolve(value); }, failed = () => { cleanup(); reject(new Error('无法预览此视频。')); }, aborted = () => done(false);
        const timer = setTimeout(failed,15000); const cleanup = () => { clearTimeout(timer); video.removeEventListener('loadedmetadata', loaded); video.removeEventListener('error', failed); controller.signal.removeEventListener('abort',aborted); }, loaded = () => done(true);
        video.addEventListener('loadedmetadata',loaded,{once:true}); video.addEventListener('error',failed,{once:true}); controller.signal.addEventListener('abort',aborted,{once:true}); video.src = objectURL(state.files[0]);
      });
      if (!ready || controller.signal.aborted) return;
      // Loading a new source restores the browser's default rate. Apply the
      // selected speed after metadata, immediately before playback begins.
      video.playbackRate = options.speed; video.currentTime = options.start;
      try { await video.play(); } catch (error) { if (controller.signal.aborted) return; throw error; }
      const tick = () => { if (controller.signal.aborted) return; if (video.currentTime >= options.start + options.duration * options.speed) { video.pause(); video.currentTime = options.start + options.keyPhotoTime * options.speed; } else if (!video.paused) state.previewTimer = requestAnimationFrame(tick); }; state.previewTimer = requestAnimationFrame(tick);
    } else {
      let images; try { images = await Promise.all(state.files.map(file => new Promise((resolve,reject) => {
        const image = new Image(), cleanup = () => { image.onload = image.onerror = null; controller.signal.removeEventListener('abort',aborted); };
        const aborted = () => { cleanup(); image.src = ''; reject(controller.signal.reason || new DOMException('预览已取消。','AbortError')); };
        image.onload = () => { cleanup(); resolve(image); }; image.onerror = () => { cleanup(); reject(new Error('图片预览读取失败。')); }; controller.signal.addEventListener('abort',aborted,{once:true}); image.src = objectURL(file);
      }))); } catch (error) { if (controller.signal.aborted) return; throw error; }
      if (controller.signal.aborted) return;
      const canvas = $('live-preview-canvas'), context = canvas.getContext('2d'); canvas.hidden = false;
      const begin = performance.now(), tick = () => {
        if (controller.signal.aborted) return;
        const elapsed = Math.min(options.duration, (performance.now() - begin) / 1000);
        module.drawLivePhotoImageFrame(context, images, { time: elapsed < options.duration ? elapsed : options.keyPhotoTime, duration: options.duration, motion: options.motion, imageEdits: options.imageEdits, size: livePlan?.video });
        if (elapsed < options.duration) state.previewTimer = requestAnimationFrame(tick);
      }; tick();
    }
    $('live-status').textContent = '正在预览所选片段；生成后可检查最终实况与封面。';
  }
  click('live-preview', previewLive);
  function setLiveBusy(busy) {
    state.liveBusy = busy;
    for (const control of document.querySelectorAll('#xhs-panel-live input,#xhs-panel-live select,#xhs-live-file-list button')) control.disabled = busy;
    $('live-cancel').hidden = !busy;
    if (!busy) renderFiles();
    syncLiveControls();
  }
  async function liveCoverPreview(result, signal) {
    signal.throwIfAborted();
    return result.photoPreviewBlob;
  }
  async function generateLive() {
    assertLiveFiles();
    if (!livePlan || livePlan.audio?.requiresChoice) throw new Error('请先完成尺寸检查，并确认声音选项。');
    message('');
    const compatibility = liveCompatibility; invalidateLive(); liveCompatibility = compatibility;
    const controller = new AbortController(), revision = state.fileRevision, files = [...state.files], options = liveOptions();
    state.liveController = controller; setLiveBusy(true); $('live-progress').hidden = false; $('live-progress').value = 0;
    const current = () => { controller.signal.throwIfAborted(); if (revision !== state.fileRevision || state.liveController !== controller) throw new DOMException('素材已变更。', 'AbortError'); };
    try {
      const module = await liveModule(); current();
      const result = await module.createLivePhoto({ files, ...options, signal: controller.signal, onProgress: progress => { if (!controller.signal.aborted && revision === state.fileRevision) { $('live-progress').value = progress.progress * 100; $('live-status').textContent = progress.message; } } });
      current(); let cover;
      try { cover = await liveCoverPreview(result, controller.signal); }
      catch (error) { current(); /* A preview codec failure does not change the exported original. */ }
      current(); clearPreview();
      $('live-preview-empty').hidden = true; $('live-preview-video').hidden = false; $('live-preview-video').defaultPlaybackRate = 1; $('live-preview-video').playbackRate = 1; $('live-preview-video').src = objectURL(result.previewBlob);
      if (cover) { $('live-preview-image').src = objectURL(cover); $('live-preview-image').hidden = false; }
      $('live-preview-image').alt = `实况封面 · ${result.keyPhotoTime.toFixed(2)} 秒`;
      diagnostic('live.generate', 'ok'); state.liveResult = result; $('live-result').hidden = false;
      $('live-result-info').textContent = `${result.duration} 秒 · ${result.photoExtension} + MOV · 照片 ${result.photoWidth} × ${result.photoHeight} · 动态 ${result.width} × ${result.height} · ${result.hasAudio ? '保留声音' : '无声'}`;
      $('live-status').textContent = '实况已生成，照片与 MOV 已写入相同配对标识。';
    } catch (error) {
      if (revision !== state.fileRevision) return;
      diagnostic('live.generate', controller.signal.aborted ? 'cancel' : 'error');
      state.liveResult = null; $('live-result').hidden = true;
      $('live-status').textContent = controller.signal.aborted ? '制作已取消，可以修改设置后重新生成。' : `${error.message} 素材、裁切和设置已保留，可以用兼容尺寸重试。`;
      $('live-retry').hidden = controller.signal.aborted || error.name === 'AbortError' || error.code === 'AUDIO_CHOICE_REQUIRED';
      if (!controller.signal.aborted && error.name !== 'AbortError') throw error;
    } finally { if (state.liveController === controller) { state.liveController = null; if (!state.fileController) { setLiveBusy(false); await updateLivePlan(); } } }
  }
  click('live-generate', generateLive);
  click('live-retry', async () => { liveCompatibility = true; if (await updateLivePlan()) await generateLive(); });
  click('live-cancel', () => { state.liveController?.abort(); state.fileController?.abort(); livePlanController?.abort(); imageEditorController?.abort(); });
  function resultRequired() { if (!state.liveResult) throw new Error('请先生成实况。'); return state.liveResult; }
  click('live-export-package', async () => { const { makeLivePhotoPackage } = await import('./xhs/lib/live-photo-package.js'), pack = makeLivePhotoPackage(resultRequired()); return download(pack.zip, `${pack.stem}.zip`); });
  click('live-export-pair', async () => { const result = resultRequired(), { makeZipBlob } = await import('./xhs/lib/archive.js'), stem = `Brclio-Live-${result.assetIdentifier}`; return download(makeZipBlob([{ name: `${stem}.${result.photoExtension}`, data: result.photo }, { name: `${stem}.MOV`, data: result.mov }]), `${stem}-配对文件.zip`); });
  click('live-export-photo', () => { const result = resultRequired(); return download(new Blob([result.photo], { type: result.photoMimeType }), `Brclio-Live-${result.assetIdentifier}.${result.photoExtension}`); });
  click('live-export-mov', () => { const result = resultRequired(); return download(new Blob([result.mov], { type: 'video/quicktime' }), `Brclio-Live-${result.assetIdentifier}.MOV`); });
  function nativeProgressPercent(value, batch = false) {
    let percent;
    if (Number.isFinite(value.percent)) percent = value.percent;
    else if (Number.isFinite(value.progress)) percent = value.progress <= 1 ? value.progress * 100 : value.progress;
    else if (Number.isFinite(value.totalBytes) && value.totalBytes > 0 && (!batch || !(value.total > 1))) {
      const received = value.loadedBytes ?? value.receivedBytes;
      if (Number.isFinite(received) && received >= 0) percent = received / value.totalBytes * 100;
    }
    // completed/total may describe the active item; they do not prove a batch
    // byte ratio. 100% is published only after the native operation succeeds.
    return Number.isFinite(percent) ? Math.max(0, Math.min(99, percent)) : null;
  }
  function applyNativeProgress(progress, percent) {
    if (percent === null) progress.removeAttribute('value'); else progress.value = percent;
  }
  function readableBytes(value) {
    if (value < 1024) return `${value} B`;
    if (value < 1048576) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1073741824) return `${(value / 1048576).toFixed(1)} MB`;
    return `${(value / 1073741824).toFixed(2)} GB`;
  }
  function videoElapsed() {
    const seconds = Math.floor((performance.now() - videoTiming.started) / 1000);
    return `已耗时 ${seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' : ''}${seconds % 60} 秒`;
  }
  function reportVideoProgress(value) {
    const phase = value.phase || value.stage || 'downloading';
    if (phase === 'downloading' && (videoTiming.transferStart === null || (value.attempt != null && value.attempt !== videoTiming.attempt))) {
      videoTiming.transferStart = performance.now();
      videoTiming.attempt = value.attempt;
    }
    videoTiming.last = value;
    updateDownloadProgress('video', value);
    const stages = { checking: '正在检查视频文件与音轨…', saving: '正在保存视频…', saved: '正在确认保存结果…' };
    const percent = nativeProgressPercent(value);
    $('video-status').textContent = value.message || stages[phase] || (percent === null ? `下载中 · 已接收 ${value.receivedBytes ?? value.loadedBytes ?? 0} 字节` : `下载中 · ${percent.toFixed(1)}%`);
  }
  function updateDownloadProgress(kind, value, batch = false) {
    const percent = nativeProgressPercent(value, batch), parts = [];
    applyNativeProgress($(kind + '-progress'), percent);
    if (percent !== null) parts.push(`${percent.toFixed(1)}%`);
    if (value.total > 1) parts.push(`已完成 ${value.completed || 0} / ${value.total} 个素材`);
    const received = value.receivedBytes ?? value.loadedBytes;
    if (Number.isFinite(received) && received >= 0) parts.push(`已接收 ${readableBytes(received)}${value.totalBytes > 0 && !(batch && value.total > 1) ? ' / ' + readableBytes(value.totalBytes) : ''}`);
    const phase = value.phase || value.stage;
    if (phase === 'archiving') parts.push('正在打包 ZIP');
    else if (['verifying','validating','saving','saved'].includes(phase)) parts.push('正在校验并保存');
    else if (percent === null && Number.isFinite(received) && phase !== 'preparing') parts.push('等待总大小');
    if (kind === 'video' && videoTiming) {
      const seconds = videoTiming.transferStart === null ? 0 : (performance.now() - videoTiming.transferStart) / 1000;
      if ((!phase || phase === 'downloading') && received > 0 && seconds >= 1) parts.push(`平均 ${readableBytes(Math.round(received / seconds))}/秒`);
      parts.push(videoElapsed());
    }
    $('download-detail').textContent = parts.join(' · ');
  }
  host?.onXhsEvent?.(event => {
    const value = event.state || event;
    if (event.type === 'profile') renderProfile(value); if (event.type === 'login') renderLogin(value);
    if (event.type === 'video' && videoTiming && state.videoRequest && (!value.requestId || value.requestId === state.videoRequest)) reportVideoProgress(value);
    if (event.type === 'archive' && state.archiveRequest && (!value.requestId || value.requestId === state.archiveRequest)) { updateDownloadProgress('archive', value, true); $('archive-status').textContent = value.message || (value.phase === 'archiving' || value.stage === 'archiving' ? '素材已下载，正在打包 ZIP…' : '正在下载 ZIP 素材…'); }
    if (['transfer','clipboard'].includes(event.type) && state.transferRequest && (!value.requestId || value.requestId === state.transferRequest)) {
      updateDownloadProgress('transfer', value, true);
      $('transfer-status').textContent = value.message || `正在处理素材 · ${value.completed || 0} / ${value.total || 0} · ${value.receivedBytes ?? value.loadedBytes ?? 0} 字节`;
    }
  });
  const engineStore = 'brclio.xhs.parse-engine.v1';
  let pythonAvailability;
  function checkPythonAvailability() {
    return pythonAvailability ||= request('info').then(info => {
      if (info?.pythonAvailable !== false) return;
      const python = $('engine').querySelector('[value="python"]');
      python.disabled = true; python.textContent = 'Python（当前安装不可用）';
      if ($('engine').value === 'python') {
        $('engine').value = 'node';
        try { localStorage.setItem(engineStore, 'node'); } catch { /* Optional local preference. */ }
      }
    }).catch(() => { pythonAvailability = undefined; });
  }
  try { const saved = localStorage.getItem(engineStore); if (saved === 'node' || saved === 'python') $('engine').value = saved; } catch { /* Local parser preference is optional. */ }
  $('engine').addEventListener('change', () => { try { localStorage.setItem(engineStore, $('engine').value); } catch { /* Local parser preference is optional. */ } });
  const clipboardStore = 'brclio.xhs.clipboard-detection.v1';
  try { $('watch-clipboard').checked = localStorage.getItem(clipboardStore) === 'true'; } catch { /* Optional local preference. */ }
  function xhsVisible() { return !document.getElementById('view-xhs').hidden && !document.hidden; }
  async function checkClipboard() {
    if (!isNative || !xhsVisible() || !$('watch-clipboard').checked || state.clipboardChecking) return;
    state.clipboardChecking = true;
    try {
      const result = await request('readClipboard'); if (!xhsVisible() || !$('watch-clipboard').checked) return;
      const text = (typeof result === 'string' ? result : result?.text || '').trim().slice(0, 20000);
      if (!text || text === state.clipboardSeen || text === $('share').value.trim()) return;
      state.clipboardSeen = text;
      if (!/https?:\/\/(?:(?:www\.)?xiaohongshu\.com\/(?:explore|discovery\/item)\/|(?:www\.)?xhslink\.(?:com|cn)\/)/i.test(text)) return;
      state.clipboardPending = text; $('clipboard-text').textContent = text.length > 140 ? text.slice(0, 140) + '…' : text; $('clipboard-notice').hidden = false;
    } catch { /* A failed optional clipboard check must not disrupt the current task. */ }
    finally { state.clipboardChecking = false; }
  }
  $('watch-clipboard').disabled = !isNative;
  $('watch-clipboard').addEventListener('change', () => { try { localStorage.setItem(clipboardStore, String($('watch-clipboard').checked)); } catch { /* Optional local preference. */ } if ($('watch-clipboard').checked) void checkClipboard(); else { $('clipboard-notice').hidden = true; state.clipboardPending = ''; } });
  click('use-clipboard', () => { if (state.clipboardPending && !transferToNote(state.clipboardPending)) return; $('clipboard-notice').hidden = true; state.clipboardPending = ''; });
  click('dismiss-clipboard', () => { $('clipboard-notice').hidden = true; state.clipboardPending = ''; });
  window.addEventListener('focus', () => { void checkClipboard(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void checkClipboard(); updateProfileCountdown(); });
  async function refreshNativeState() {
    await platformReady; if (!isNative || state.hostPlatform === 'android') return;
    void checkPythonAvailability();
    const revision = profileRevision, refresh = ++nativeRefreshRevision;
    void refreshLoginState(!$('panel-profile').hidden);
    try {
      const profile = await request('profileState');
      if (refresh === nativeRefreshRevision && revision === profileRevision) renderProfile(profile);
    } catch { /* An unavailable profile queue does not block single-note operations. */ }
  }
  window.addEventListener('brclio:view', event => { if (event.detail?.name === 'xhs') { void refreshNativeState(); void checkClipboard(); updateProfileCountdown(); } else { loginRevision++; $('video-preview').pause(); $('live-preview-video').pause(); cancelAnimationFrame(state.previewTimer); updateProfileCountdown(); } });
  window.addEventListener('beforeunload', () => { state.liveController?.abort(); state.fileController?.abort(); livePlanController?.abort(); liveSupportController?.abort(); imageEditorController?.abort(); clearInterval(profileCountdownTimer); clearPreview(); });
  const platformReady = Promise.resolve(host?.getPlatform?.()).then(info => {
    state.hostPlatform = info?.platform || 'browser';
    if (state.hostPlatform === 'android') {
      $('availability').hidden = false; $('availability').textContent = '安卓支持单篇下载和本地实况合成；Python 备用解析会连接公开解析服务。主页批量下载在桌面客户端中使用。';
      $('tab-profile').disabled = true; $('tab-profile').title = '请在桌面客户端使用主页批量下载';
      const python = $('engine').querySelector('[value="python"]'); python.disabled = false; python.textContent = 'Python（备用在线）'; $('engine').querySelector('[value="node"]').textContent = '本地解析'; renderSelection();
      renderProfile(state.profile || {status:'idle',items:[]});
    }
  }).catch(() => {});
  function receiveSharedNote(text) {
    sharedNoteRevision++;
    if (nativeBusy()) {
      pendingSharedText = text;
      message('已收到新分享，当前操作结束后会填入。');
      return;
    }
    pendingSharedText = '';
    window.dispatchEvent(new CustomEvent('brclio:navigate', {detail:{name:'xhs'}}));
    transferToNote(text);
  }
  window.addEventListener('brclio:xhs-share', event => {
    const text = event.detail?.text;
    if (typeof text === 'string' && text.trim()) receiveSharedNote(text.trim().slice(0,3000));
  });
  $('availability').hidden = isNative; if (!isNative) { for (const button of document.querySelectorAll('[data-xhs-native]')) button.disabled = true; $('login-status').textContent = '小红书网页会话在桌面客户端中管理。'; }
  renderProfile({ status: 'idle', message: '选择目录并粘贴主页链接，开始保存。', items: [] }); syncLiveControls(); syncNativeBusy();
})();
