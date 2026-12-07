'use strict';

const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  const primary = document.getElementById('primary-line');
  const secondary = document.getElementById('secondary-line');
  const artist = document.getElementById('artist');
  const toggle = document.querySelector('[data-command="toggle"]');
  for (const button of document.querySelectorAll('[data-command]')) {
    button.addEventListener('click', () => ipcRenderer.send('brclio:lyrics:control', button.dataset.command));
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') ipcRenderer.send('brclio:lyrics:control', 'close');
  });
  ipcRenderer.on('brclio:lyrics:state', (_event, state) => {
    document.getElementById('track-title').textContent = state.title || '桌面歌词';
    artist.textContent = state.artist;
    artist.hidden = !state.artist;
    primary.textContent = state.lines[0] || state.status || state.title || '选择歌曲后显示歌词';
    primary.classList.toggle('long', primary.textContent.length > 54);
    secondary.textContent = state.lines[1] || '';
    secondary.hidden = !secondary.textContent;
    toggle.disabled = !state.title;
    toggle.setAttribute('aria-label', toggle.title = state.playing ? '暂停' : '播放');
    document.getElementById('play-icon').setAttribute('d', state.playing ? 'M6 5h4v14H6zM14 5h4v14h-4z' : 'M7 4v16l13-8z');
    for (const button of document.querySelectorAll('[data-command="previous"], [data-command="next"]')) {
      button.disabled = !state.title || !state.canSkip;
    }
  });
}, { once: true });
