// Android owns the audio session while this view renders the same controls and timed lyrics as desktop.
(() => {
  'use strict';

  function connect({ getQueue, getFilter, onFilter, onTrack, onSettings, onStop }) {
    const owner = window.parent;
    const request = owner.BrclioHost?.parentingAudio;
    if (!request) return null;
    let current = null;
    let acceptedToken = null;
    let sequence = 0;
    let revision = 0;
    let restoringFilter = false;
    let timer;
    const pageId = Math.random().toString(36).slice(2);
    const mode = document.getElementById('lyric-mode');

    function send(action, options = {}) {
      return request({ action, id: current?.item.id, ...options });
    }

    function refreshTimer() {
      clearInterval(timer);
      timer = null;
      if (current?.state === 'playing') {
        timer = setInterval(() => current.node.dispatchEvent(new Event('timeupdate')), 250);
      }
    }

    function localTime(song) {
      const elapsed = song.state === 'playing' ? (performance.now() - song.measured) / 1000 : 0;
      return Math.max(0, Math.min(song.duration || Infinity, song.position + elapsed));
    }

    function apply(state) {
      if (!state || (acceptedToken !== null && state.token !== acceptedToken)) return;
      if (!state.id) {
        if (current?.started) {
          current.started = false;
          current.state = 'idle';
          current.position = 0;
          current.node.removeAttribute('src');
          current.node.dispatchEvent(new Event('emptied'));
          current.node.dispatchEvent(new Event('pause'));
          current.node.dispatchEvent(new Event('timeupdate'));
          refreshTimer();
          onStop?.();
        }
        return;
      }
      if (current?.item.id !== state.id) onTrack(state.id);
      const song = current;
      if (!song || song.item.id !== state.id) return;
      const oldState = song.state;
      const first = !song.started;
      song.started = true;
      song.duration = state.duration || song.item.duration;
      song.position = state.position;
      song.measured = performance.now();
      song.state = state.status;
      song.repeat = Boolean(state.repeat);
      song.muted = Boolean(state.muted);
      song.node.setAttribute('src', song.item.audio);
      onSettings?.({ repeat: song.repeat, muted: song.muted, mode: state.mode });
      const emit = type => song.node.dispatchEvent(new Event(type));
      if (first) emit('loadedmetadata');
      if (song.state !== oldState || first) {
        if (song.state === 'playing') { emit('play'); emit('playing'); }
        else if (song.state === 'loading') { emit('play'); emit('waiting'); }
        else if (song.state === 'paused') emit('pause');
        else if (song.state === 'ended') emit('ended');
        else if (song.state === 'error') emit('error');
      }
      emit('timeupdate');
      refreshTimer();
    }

    function syncSelection(action, values) {
      if (!current?.node.isConnected || (!current.started && current.state !== 'loading')) return;
      void send(action, values).catch(() => { void restore(); });
    }

    function element(item) {
      clearInterval(timer);
      const node = document.createElement('span');
      node.hidden = true;
      const song = { node, item, state: 'idle', started: false, position: 0, measured: performance.now(), duration: item.duration || 0, repeat: false, muted: false };
      current = song;
      Object.defineProperties(node, {
        brclioNativeAudio: { value: true },
        src: { get: () => node.getAttribute('src') || '', set: value => node.setAttribute('src', value) },
        paused: { get: () => !['loading', 'playing'].includes(song.state) },
        ended: { get: () => song.state === 'ended' },
        error: { get: () => song.state === 'error' ? new Error('音频暂时无法播放。') : null },
        readyState: { get: () => song.started ? (song.state === 'playing' ? 4 : 1) : 0 },
        duration: { get: () => song.duration },
        currentTime: {
          get: () => localTime(song),
          set: seconds => {
            song.position = Math.max(0, Number(seconds) || 0);
            song.measured = performance.now();
            if (current === song) syncSelection('seek', { position: song.position });
          }
        },
        muted: {
          get: () => song.muted,
          set: value => {
            song.muted = Boolean(value);
            if (current === song) syncSelection('settings', { muted: song.muted });
          }
        },
        loop: {
          get: () => song.repeat,
          set: value => {
            song.repeat = Boolean(value);
            if (current === song) syncSelection('settings', { repeat: song.repeat });
          }
        }
      });
      node.load = () => {};
      node.play = async () => {
        if (current !== song) return;
        ++revision;
        acceptedToken = pageId + '-' + ++sequence;
        const options = { id: item.id, token: acceptedToken, queue: getQueue(), filter: getFilter?.(), repeat: song.repeat, muted: song.muted, mode: mode?.value || 'both' };
        if (!song.started || song.state === 'ended') options.position = song.state === 'ended' ? 0 : song.position;
        song.state = 'loading';
        node.dispatchEvent(new Event('play'));
        try { await send('play', options); }
        catch (error) {
          if (current === song && acceptedToken === options.token) {
            song.state = 'error';
            node.dispatchEvent(new Event('error'));
          }
          throw error;
        }
      };
      node.pause = () => {
        if (current !== song) return;
        song.position = localTime(song);
        song.state = 'paused';
        refreshTimer();
        void send('pause').catch(() => { void restore(); });
      };
      return node;
    }

    async function restore() {
      const before = revision;
      try {
        const state = await send('state');
        if (revision !== before || state.pending) return;
        // A fresh view may be reconnecting to a background session from its previous Activity.
        if (acceptedToken === null && state.id) acceptedToken = state.token;
        if (state.id && state.token === acceptedToken && state.filter && onFilter) {
          const filter = getFilter?.();
          if (filter?.search !== state.filter.search || filter?.language !== state.filter.language) {
            restoringFilter = true;
            try { onFilter(state.filter); } finally { restoringFilter = false; }
          }
        }
        // The service can disappear while this Activity is stopped. Its empty snapshot has no session token.
        apply(state.id ? state : { ...state, token: acceptedToken });
      } catch { /* A later resume or an explicit play can reconnect. */ }
    }

    const change = event => apply(event.detail);
    const visibility = () => { if (!document.hidden) void restore(); };
    const lyricMode = () => syncSelection('settings', { mode: mode.value });
    owner.addEventListener('brclio:android-audio', change);
    owner.addEventListener('brclio:resume', restore);
    document.addEventListener('visibilitychange', visibility);
    mode?.addEventListener('change', lyricMode);
    window.addEventListener('pagehide', event => {
      clearInterval(timer);
      if (event.persisted) return;
      owner.removeEventListener('brclio:android-audio', change);
      owner.removeEventListener('brclio:resume', restore);
    });
    window.addEventListener('pageshow', event => { if (event.persisted) void restore(); });

    return {
      element, restore,
      updateQueue() { if (!restoringFilter) syncSelection('queue', { queue: getQueue(), filter: getFilter?.() }); },
      stop() {
        ++revision;
        acceptedToken = pageId + '-' + ++sequence;
        clearInterval(timer);
        void send('stop', { token: acceptedToken }).catch(() => { acceptedToken = null; void restore(); });
      }
    };
  }

  window.BrclioAndroidAudio = Object.freeze({ connect });
})();
