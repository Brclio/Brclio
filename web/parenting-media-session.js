// Let the system transport control the same element and queue as the player.
window.BrclioParentingMediaSession = function (handlers) {
  'use strict';
  const session = navigator.mediaSession;
  let selected = null;
  function actions(enabled) {
    for (const [name, handler] of Object.entries(handlers)) {
      try { session.setActionHandler(name, enabled ? handler : null); }
      catch { /* The available transport actions vary by platform. */ }
    }
  }
  return {
    select(track) {
      if (!session || selected === track) return;
      session.setPositionState?.();
      if (track) {
        if (!selected) actions(true);
        session.metadata = new MediaMetadata({
          title: track.title, artist: track.artist, album: track.category,
          artwork: [{ src: new URL(track.cover, location.href).href }]
        });
      } else {
        actions(false);
        session.metadata = null;
        session.playbackState = 'none';
      }
      selected = track;
    },
    sync(media, position) {
      if (!selected || !media) return;
      session.playbackState = media.paused || media.ended || media.error ? 'paused' : 'playing';
      const duration = media.duration;
      if (Number.isFinite(duration) && duration > 0 && Number.isFinite(position)) {
        session.setPositionState?.({ duration, position: Math.min(duration, Math.max(0, position)), playbackRate: media.playbackRate });
      }
    }
  };
};
