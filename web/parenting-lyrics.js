(() => {
  'use strict';

  const pending = new Map();
  const partial = new Set(['FejjRyuOcYw', 'nrrA9j51tQ0']);
  const packs = {
    original: { filename: 'parenting-lyrics-original.js', name: 'BrclioParentingOriginalLyrics' },
    singles: { filename: 'parenting-lyrics-singles.js', name: 'BrclioParentingSinglesLyrics' }
  };

  // Local scripts work in the web preview, Electron file: pages and Android assets.
  // Load only the chosen collection, sharing an in-flight request across selections.
  function loadPack(pack) {
    if (window[pack.name]) return Promise.resolve(window[pack.name]);
    if (pending.has(pack)) return pending.get(pack);
    const request = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = pack.filename;
      script.onload = () => {
        script.remove();
        if (window[pack.name]) resolve(window[pack.name]);
        else reject(new Error('歌词文件缺少曲库数据'));
      };
      script.onerror = () => {
        script.remove();
        reject(new Error('未能读取随包歌词'));
      };
      document.head.append(script);
    }).finally(() => pending.delete(pack));
    pending.set(pack, request);
    return request;
  }

  async function load(track) {
    const id = track?.id;
    if (typeof id !== 'string' || !id) return [];
    const pack = await loadPack(id.startsWith('erge-') ? packs.original : packs.singles);
    if (!Object.hasOwn(pack.tracks, id)) return [];
    const values = pack.tracks[id];
    const lines = [];
    for (let i = 0; i < values.length; i += 3) {
      const [en, zh] = pack.phrases[values[i + 2]];
      lines.push({ start: values[i] / 1000, end: values[i + 1] / 1000, en, zh });
    }
    return lines;
  }

  // Search anew after seeking or switching media. Intros and breaks have no active line.
  function activeIndex(lines, seconds) {
    let left = 0;
    let right = lines.length;
    while (left < right) {
      const middle = (left + right) >>> 1;
      if (lines[middle].start <= seconds) left = middle + 1;
      else right = middle;
    }
    const index = left - 1;
    return index >= 0 && seconds < lines[index].end ? index : -1;
  }

  function isPartial(track) {
    return partial.has(track?.id);
  }

  window.BrclioParentingLyrics = Object.freeze({ load, activeIndex, isPartial });
})();
