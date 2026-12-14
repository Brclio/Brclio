(() => {
  'use strict';

  const view = document.getElementById('view-youtube');
  if (!view) return;

  view.innerHTML = `
    <div class="page-heading">
      <div class="tool-icon"><svg class="icon" aria-hidden="true"><use href="#i-video"/></svg></div>
      <div><h1 id="youtube-title">YouTube 原视频下载</h1>
        <p>按最高可用画质保存公开视频，无需登录 YouTube。</p></div>
    </div>
    <div class="youtube-workspace">
      <form class="youtube-panel" id="youtube-form">
        <div class="youtube-membership" id="youtube-membership" hidden>
          <p id="youtube-member-status" role="status"></p>
          <button class="button button-outline" type="button" id="youtube-open-member">查看会员</button>
        </div>
        <label class="youtube-label" for="youtube-url">视频链接</label>
        <div class="youtube-input-row">
          <input class="app-input" id="youtube-url" type="text" inputmode="url" autocomplete="off" spellcheck="false"
            placeholder="粘贴 YouTube 视频链接" maxlength="4096" aria-describedby="youtube-hint" required>
          <button class="button button-primary" type="submit" id="youtube-parse">解析视频</button>
        </div>
        <p class="youtube-hint" id="youtube-hint">支持观看页、短链接、Shorts、直播回放和嵌入链接。<span id="youtube-route">优先使用系统代理，未配置时自动使用内置代理。</span></p>
      </form>
      <section class="youtube-panel youtube-result" id="youtube-result" aria-labelledby="youtube-video-title" hidden>
        <div class="youtube-summary">
          <img id="youtube-thumbnail" alt="" hidden>
          <div><h2 id="youtube-video-title"></h2><p class="youtube-meta" id="youtube-meta"></p></div>
        </div>
        <div class="youtube-actions">
          <button class="button button-primary" id="youtube-download" type="button">下载原视频</button>
          <button class="button button-outline" id="youtube-cancel" type="button" hidden>取消下载</button>
        </div>
      </section>
      <div class="youtube-feedback">
        <p id="youtube-status" role="status" aria-live="polite" aria-atomic="true"></p>
        <progress id="youtube-progress" max="100" aria-label="当前媒体流下载进度" hidden></progress>
      </div>
    </div>`;

  const host = window.BrclioHost;
  const element = name => document.getElementById('youtube-' + name);
  const form = element('form');
  const input = element('url');
  const parse = element('parse');
  const result = element('result');
  const thumbnail = element('thumbnail');
  const download = element('download');
  const cancel = element('cancel');
  const progress = element('progress');
  const status = element('status');
  const route = element('route');
  const routeHint = route.textContent;
  const available = typeof host?.youtubeParse === 'function' && typeof host?.youtubeDownload === 'function';
  let video = null;
  let busy = '';
  let cancelRequested = false;
  let userId = window.BrclioAccountSession?.currentUserId?.() || null;
  let membership = null;
  let ownerRevision = 0;
  let jobRevision = 0;
  let expiryTimer;

  function canUse() {
    return Boolean(userId && membership?.userId === userId && membership.active === true && Date.parse(membership.expiresAt) > Date.now());
  }

  function openMembership() {
    window.dispatchEvent(new Event('brclio:open-membership'));
  }

  function refreshControls() {
    input.disabled = !available || Boolean(busy);
    const allowed = canUse();
    element('membership').hidden = !available || allowed;
    element('member-status').textContent = !userId ? '登录 Brclio 会员账号后可解析和下载视频。'
      : membership?.expiresAt && Date.parse(membership.expiresAt) <= Date.now() ? '会员已到期，续费后可继续解析和下载。'
      : '解析和下载 YouTube 视频需要有效的 Brclio 会员。';
    element('open-member').textContent = userId ? '查看会员' : '登录账号';
    parse.disabled = input.disabled || !input.value.trim() || !allowed;
    parse.textContent = busy === 'parse' ? '正在解析…' : '解析视频';
    form.setAttribute('aria-busy', String(busy === 'parse'));
    download.disabled = Boolean(busy) || !video || !allowed;
    cancel.hidden = busy !== 'download' || typeof host?.youtubeCancel !== 'function';
    cancel.disabled = cancelRequested;
  }

  function message(text, failed = false) {
    status.textContent = text;
    status.classList.toggle('youtube-error', failed);
  }

  function showError(error, fallback) {
    const detail = String(error?.message || error || '').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim();
    if (/Brclio 会员|有效会员|会员已到期|请先登录 Brclio/.test(detail)) {
      membership = null;
      refreshControls();
    }
    message(detail || fallback, true);
  }

  function durationText(seconds) {
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const pad = value => String(value).padStart(2, '0');
    return (hours ? hours + ':' + pad(minutes) : minutes) + ':' + pad(total % 60);
  }

  function renderVideo(info) {
    element('video-title').textContent = info.title || 'YouTube 视频';
    const duration = Number.isFinite(info.duration) && info.duration >= 0 ? durationText(info.duration) : '';
    const hasDimensions = [info.width, info.height].every(value => Number.isSafeInteger(value) && value > 0);
    const resolution = hasDimensions ? info.width + ' × ' + info.height : '';
    const frameRate = Number.isFinite(info.fps) && info.fps > 0 ? Number(info.fps.toFixed(2)) + ' fps' : '';
    element('meta').textContent = [info.channel, duration, resolution, frameRate, info.dynamicRange].filter(Boolean).join(' · ');
    if (/^data:image\/(?:jpeg|png|webp);base64,/.test(info.thumbnail)) {
      thumbnail.src = info.thumbnail;
      thumbnail.hidden = false;
    }
    result.hidden = false;
  }

  function clearResult() {
    video = null;
    thumbnail.hidden = true;
    thumbnail.removeAttribute('src');
    route.textContent = routeHint;
    result.hidden = true;
    progress.hidden = true;
    message('');
  }

  function updateMembership(detail) {
    clearTimeout(expiryTimer);
    membership = detail;
    refreshControls();
    if (canUse()) {
      const delay = Math.min(Date.parse(detail.expiresAt) - Date.now() + 1, 2_147_000_000);
      expiryTimer = setTimeout(() => updateMembership(detail), delay);
    }
  }

  window.addEventListener('brclio:account-state', ({ detail }) => {
    const next = detail?.known && typeof detail.userId === 'string' ? detail.userId || null : null;
    if (next === userId) return;
    // Preserve a guest's link when signing in. Remove the previous account's link on logout or switch.
    if (userId) input.value = '';
    userId = next;
    ownerRevision++;
    clearResult();
    updateMembership(null);
  });
  window.addEventListener('brclio:membership-state', ({ detail }) => {
    if (detail && detail.userId !== userId) return;
    if (!detail) {
      ownerRevision++;
      clearResult();
    }
    updateMembership(detail);
  });
  element('open-member').addEventListener('click', openMembership);
  thumbnail.addEventListener('error', () => { thumbnail.hidden = true; });
  input.addEventListener('input', () => {
    clearResult();
    refreshControls();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const url = input.value.trim();
    if (!available || busy || !url) return;
    if (!canUse()) { openMembership(); return; }
    jobRevision = ownerRevision;
    busy = 'parse';
    clearResult();
    refreshControls();
    message('正在获取视频信息…');
    try {
      const info = await host.youtubeParse(url);
      if (jobRevision !== ownerRevision) return;
      if (!info?.url) throw new Error('未能取得视频信息，请检查链接后重试。');
      renderVideo(info);
      video = info;
      message('解析完成，可以下载。');
    } catch (error) {
      if (jobRevision === ownerRevision) showError(error, '解析失败，请检查视频链接后重试。');
    } finally {
      busy = '';
      refreshControls();
    }
  });

  host?.onYoutubeProgress?.(event => {
    if (!busy || cancelRequested || jobRevision !== ownerRevision) return;
    if (event?.phase === 'route') {
      if (event.route === 'system') route.textContent = '本次连接使用系统代理。';
      if (event.route === 'builtin') route.textContent = '本次连接使用内置代理。';
      return;
    }
    if (event?.phase === 'retrying') {
      progress.removeAttribute('value');
      message(busy === 'parse' ? '正在重新获取视频信息…' : '正在重新获取下载地址…');
      return;
    }
    if (busy !== 'download') return;
    progress.hidden = false;
    if (event?.phase === 'resuming') {
      message('连接中断，正在尝试续传…');
      return;
    }
    if (event?.phase === 'preparing' || event?.phase === 'merging') {
      progress.removeAttribute('value');
      message(event.phase === 'preparing' ? '正在准备下载…' : '正在合并音视频…');
      return;
    }
    if (Number.isFinite(event?.percent)) {
      progress.value = Math.max(0, Math.min(100, event.percent));
      message('正在下载媒体流 · ' + Math.floor(progress.value) + '%');
    } else {
      progress.removeAttribute('value');
      message('正在下载媒体流…');
    }
  });

  download.addEventListener('click', async () => {
    if (!video || busy) return;
    if (!canUse()) { openMembership(); return; }
    jobRevision = ownerRevision;
    busy = 'download';
    route.textContent = routeHint;
    cancelRequested = false;
    refreshControls();
    progress.removeAttribute('value');
    progress.hidden = false;
    message('请选择保存位置…');
    try {
      const saved = await host.youtubeDownload(video.url);
      if (jobRevision !== ownerRevision) return;
      if (saved?.canceled) message('已取消下载。');
      else if (saved?.path) message('已保存到 ' + saved.path);
      else throw new Error('未收到保存结果，请检查目标文件夹。');
    } catch (error) {
      if (jobRevision === ownerRevision) showError(error, '下载失败，请重试。');
    } finally {
      busy = '';
      cancelRequested = false;
      progress.hidden = true;
      refreshControls();
    }
  });

  cancel.addEventListener('click', async () => {
    if (busy !== 'download' || cancelRequested) return;
    cancelRequested = true;
    refreshControls();
    message('正在取消下载…');
    try {
      await host.youtubeCancel();
    } catch (error) {
      if (busy !== 'download' || jobRevision !== ownerRevision) return;
      cancelRequested = false;
      refreshControls();
      showError(error, '取消失败，请重试。');
    }
  });

  if (!available) message('请在 Brclio 方寸桌面客户端中解析和下载 YouTube 视频。');
  refreshControls();
})();
