// Presentation only. The media player can outlive its page while audio is playing.
(() => {
  const root = document.documentElement;
  function applyTheme(dark) {
    root.dataset.theme = dark ? 'dark' : 'light';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = getComputedStyle(root).getPropertyValue('--bg-canvas').trim();
  }
  const request = 'brclio:appearance:request';
  const update = 'brclio:appearance:update';
  if (window.parent !== window) {
    window.addEventListener('message', event => {
      if (event.source === window.parent && event.data?.type === update) applyTheme(event.data.dark === true);
    });
    window.parent.postMessage({ type: request }, '*');
    return;
  }
  const switcher = document.getElementById('appearance-dark');
  if (!switcher) return;
  function render() {
    applyTheme(switcher.checked);
    document.querySelector('#view-parenting iframe')?.contentWindow.postMessage({ type: update, dark: switcher.checked }, '*');
  }
  switcher.addEventListener('change', render);
  window.addEventListener('message', event => {
    if (event.data?.type === request && event.source === document.querySelector('#view-parenting iframe')?.contentWindow) render();
  });
  render();
})();
