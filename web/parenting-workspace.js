// The frame owns playback. Navigation and the two compact players send commands to it.
window.BrclioParentingWorkspace = function (host, getPlatform, setView, reportError) {
  'use strict';
  const byId = id => document.getElementById(id);
  const view = byId('view-parenting');
  const mini = byId('music-mini');
  let frame = null;
  let state = null;
  let bufferedVideo = null;
  let lyricsVisible = false;

  function send(type, detail = {}) {
    frame?.contentWindow.postMessage({ type: 'brclio:parenting:' + type, ...detail }, '*');
  }

  function renderMini() {
    mini.hidden = !(state?.engaged && state.kind === 'audio' && (view.hidden || state.books));
    if (mini.hidden) return;
    byId('music-mini-title').textContent = state.title;
    byId('music-mini-artist').textContent = state.artist;
    byId('music-mini-open').setAttribute('aria-label', '返回播放器，' + state.title);
    const toggle = byId('music-mini-toggle');
    toggle.title = state.playing ? '暂停' : '播放';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.querySelector('use').setAttribute('href', state.playing ? '#music-pause' : '#music-play');
    byId('music-mini-previous').disabled = byId('music-mini-next').disabled = !state.canSkip;
  }

  function syncView() {
    send('view', { visible: !view.hidden, desktopLyrics: Boolean(host.setDesktopLyricsVisible), lyricsVisible });
  }

  function mount() {
    if (frame) return;
    frame = document.createElement('iframe');
    frame.title = '育儿播放器';
    frame.src = 'parenting-player.html' + (host.releaseParentingVideo
      ? (host.parentingAudio || getPlatform() === 'android' ? '?host=android' : '?host=desktop') : '');
    frame.allow = 'autoplay; fullscreen';
    frame.allowFullscreen = true;
    frame.addEventListener('load', syncView);
    view.append(frame);
  }

  window.addEventListener('brclio:view', event => {
    if (event.detail.name === 'parenting') mount();
    else {
      if (bufferedVideo) {
        void host.releaseParentingVideo(bufferedVideo).catch(() => {});
        bufferedVideo = null;
      }
      if (!host.releaseParentingVideo && frame) {
        frame.remove();
        frame = null;
        state = null;
      }
    }
    syncView();
    renderMini();
  });

  const command = action => send('command', { action });
  for (const action of ['previous', 'toggle', 'next', 'stop']) {
    byId('music-mini-' + action).addEventListener('click', () => command(action));
  }
  byId('music-mini-open').addEventListener('click', () => {
    setView('parenting');
    command('show-audio');
  });
  window.addEventListener('brclio:navigate', event => {
    if (event.detail?.name === 'parenting' && event.detail.music) command('show-audio');
  });
  host.onDesktopLyricsCommand?.(command);
  host.onDesktopLyricsVisible?.(visible => {
    lyricsVisible = visible;
    if (visible && state?.kind === 'video') void showLyrics(false);
    syncView();
  });

  async function showLyrics(visible) {
    try { await host.setDesktopLyricsVisible(visible); }
    catch { reportError('桌面歌词切换失败，请重试。', true); }
  }

  window.addEventListener('message', event => {
    if (!frame || event.source !== frame.contentWindow) return;
    if (event.origin !== location.origin && !(location.protocol === 'file:' && event.origin === 'null')) return;
    const data = event.data;
    if (data === 'brclio:parenting:search') byId('open-search').click();
    if (data?.type === 'brclio:parenting:buffer' && host.releaseParentingVideo && /^[A-Za-z0-9_-]{11}$/.test(data.id)) {
      if (data.active === true) bufferedVideo = data.id;
      else if (bufferedVideo === data.id) bufferedVideo = null;
    }
    if (data?.type === 'brclio:parenting:lyrics' && host.setDesktopLyricsVisible && typeof data.visible === 'boolean') {
      void showLyrics(data.visible);
    }
    if (data?.type === 'brclio:parenting:state') {
      state = data;
      renderMini();
      if (data.kind !== 'audio' && lyricsVisible) void showLyrics(false);
      if (host.updateDesktopLyrics) {
        void host.updateDesktopLyrics(data).catch(() => {});
      }
    }
  });

  // Android can recreate the Activity while the music service is still playing.
  return async function restore() {
    if (host.parentingAudio && !frame) {
      const snapshot = await host.parentingAudio({ action: 'state' }).catch(() => null);
      if (snapshot?.id) mount();
    }
  };
};
