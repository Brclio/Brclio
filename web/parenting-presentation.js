// Expand the existing player so the same controls and synchronized lyrics stay available.
(() => {
  const panel = document.getElementById('player-panel');
  const presentationMessage = 'brclio:parenting:sing-along-layout';
  if (!panel) {
    window.addEventListener('message', event => {
      if (event.data?.type !== presentationMessage) return;
      const frame = document.querySelector('#view-parenting iframe');
      if (frame && event.source === frame.contentWindow) {
        frame.classList.toggle('sing-along-frame', event.data.expanded === true);
      }
    });
    return;
  }
  const toggle = document.getElementById('sing-along');
  const label = toggle.querySelector('span');

  function updateButton() {
    const inWindow = panel.classList.contains('immersive');
    const expanded = document.fullscreenElement === panel || inWindow;
    toggle.setAttribute('aria-pressed', String(expanded));
    label.textContent = expanded ? '退出欢唱' : '全屏欢唱';
    if (window.parent !== window) {
      window.parent.postMessage({ type: presentationMessage, expanded: inWindow }, '*');
    }
  }

  toggle.addEventListener('click', async () => {
    if (document.fullscreenElement === panel) {
      await document.exitFullscreen();
    } else if (panel.classList.contains('immersive')) {
      panel.classList.remove('immersive');
    } else if (document.fullscreenEnabled) {
      try { await panel.requestFullscreen(); }
      catch { panel.classList.add('immersive'); }
    } else {
      panel.classList.add('immersive');
    }
    updateButton();
  });
  document.addEventListener('fullscreenchange', updateButton);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && panel.classList.contains('immersive')) {
      panel.classList.remove('immersive');
      updateButton();
      toggle.focus();
    }
  });
})();
