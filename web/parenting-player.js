(() => {
  "use strict";

  const byId = id => document.getElementById(id);
  const catalog = window.BrclioParentingCatalog || [];
  const lyrics = window.BrclioParentingLyrics;
  const languageNames = { zh: "中文原声", en: "英文原声", "zh-en": "中英原声", ja: "日语原声" };
  const tabs = document.querySelectorAll("[data-kind]");
  const list = byId("track-list");
  const query = byId("song-search");
  const language = byId("song-language");
  const mode = byId("lyric-mode");
  const timeline = byId("seek");
  const lyricBox = byId("lyric-lines");
  const play = byId("play");
  const bufferButton = byId("buffer-original");
  const bufferProgress = byId("buffer-progress");
  const host = new URLSearchParams(location.search).get("host");
  const desktopAudioBase = "brclio-parenting://audio/";
  const bufferBases = new Map([
    ["desktop", "brclio-parenting://video/"],
    ["android", "https://appassets.androidplatform.net/parenting-video/"]
  ]);
  const bufferBase = bufferBases.get(host);
  const pendingReleases = new Map();
  let kind = "audio";
  let track = null;
  let media = null;
  let queue = [];
  let cues = null;
  let activeLine = -1;
  let pendingSeek = null;
  let muted = false;
  let repeat = false;
  let currentRow = null;
  let lyricLoad = 0;
  let savedPosition = 0;
  let bufferNotice = null;
  let bufferTask = null;
  let books = false;
  let engaged = false;
  let lastState = '';
  let desktopLyrics = false;
  let lyricsVisible = false;
  let viewVisible = true;
  const androidAudio = host === 'android' ? window.BrclioAndroidAudio?.connect({
    getQueue: () => queue.map(item => item.id),
    getFilter: () => ({ search: query.value, language: language.value }),
    onFilter: filter => {
      query.value = filter.search;
      language.value = filter.language;
      renderList();
    },
    onTrack: id => {
      const item = catalog.find(entry => entry.id === id);
      if (item && kind === 'audio' && track !== item) choose(item);
    },
    onStop: () => {
      if (kind === 'audio' && engaged && track) choose(track);
    },
    onSettings: settings => {
      muted = settings.muted;
      repeat = settings.repeat;
      byId('repeat').setAttribute('aria-pressed', String(repeat));
      byId('mute').setAttribute('aria-pressed', String(muted));
      setIcon(byId('mute'), muted ? 'muted' : 'volume', muted ? '取消静音' : '静音');
      if (['zh', 'en', 'both'].includes(settings.mode) && mode.value !== settings.mode) {
        mode.value = settings.mode;
        renderLyrics();
      }
    }
  }) : null;
  const systemPlayer = !androidAudio && window.BrclioParentingMediaSession({
    play: () => start(), pause: () => media?.pause(), stop: () => stopAudio(),
    previoustrack: () => step(-1), nexttrack: () => step(1),
    seekto: event => moveTo(event.seekTime),
    seekbackward: event => moveTo(media.currentTime - (event.seekOffset || 10)),
    seekforward: event => moveTo(media.currentTime + (event.seekOffset || 10))
  });

  function lyricFields() {
    if (mode.value !== 'both') return [mode.value];
    return track?.language === 'zh' ? ['zh', 'en'] : ['en', 'zh'];
  }

  function publishState() {
    if (window.parent === window) return;
    const cue = kind === 'audio' && cues?.[activeLine];
    const state = {
      type: 'brclio:parenting:state', kind, books, engaged,
      title: kind === 'audio' ? track?.title || '' : '', artist: kind === 'audio' ? track?.artist || '' : '',
      lines: cue ? lyricFields().map(field => cue[field]).filter(Boolean) : [],
      playing: Boolean(kind === 'audio' && media && !media.paused && !media.error && !media.ended),
      canSkip: kind === 'audio' && queue.length > 0, status: kind === 'audio' ? byId('play-status').textContent : ''
    };
    const serialized = JSON.stringify(state);
    if (serialized === lastState) return;
    lastState = serialized;
    window.parent.postMessage(state, '*');
  }

  function syncSystemPlayer() {
    if (!systemPlayer) return;
    systemPlayer.select(kind === 'audio' && engaged ? track : null);
    systemPlayer.sync(media, pendingSeek ?? media?.currentTime);
  }

  function clock(seconds) {
    const value = Math.max(0, Math.floor(seconds || 0));
    return Math.floor(value / 60) + ":" + String(value % 60).padStart(2, "0");
  }

  function setIcon(button, icon, label) {
    button.querySelector("use").setAttribute("href", "#i-" + icon);
    button.setAttribute("aria-label", label);
    button.title = label;
  }

  function setStatus(text, error = false, offerBuffer = false) {
    clearTimeout(bufferNotice);
    bufferNotice = null;
    const status = byId("play-status");
    status.textContent = text;
    status.classList.toggle("error", error);
    bufferButton.hidden = !bufferTask && !(offerBuffer && bufferBase && kind === "video" && track?.video);
    bufferButton.textContent = bufferTask ? "返回在线播放" : "缓冲原片";
    publishState();
  }

  function showLoading(text) {
    setStatus(text);
    if (kind !== "video") return;
    const current = media;
    bufferNotice = setTimeout(() => {
      if (media === current && !current.paused && !current.error && current.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        setStatus("正在缓冲，较大的视频首次载入可能需要一些时间。", false, true);
      }
    }, 10000);
  }

  function selectRow() {
    currentRow?.removeAttribute("aria-current");
    currentRow = track && list.querySelector('[data-track="' + CSS.escape(track.id) + '"]');
    currentRow?.setAttribute("aria-current", "true");
  }

  function renderList() {
    const term = query.value.trim().toLocaleLowerCase();
    queue = catalog.filter(item => item[kind] && (!language.value || language.value === item.language)
      && (!term || [item.title, item.fullTitle, item.artist, item.category].join(" ").toLocaleLowerCase().includes(term)));
    const rows = document.createDocumentFragment();
    for (const item of queue) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "track-row";
      row.dataset.track = item.id;
      row.title = item.fullTitle || item.title;
      const cover = document.createElement("img");
      cover.src = item.cover;
      cover.alt = "";
      cover.width = 40;
      cover.height = 40;
      cover.loading = "lazy";
      const text = document.createElement("span");
      text.className = "track-text";
      const title = document.createElement("span");
      title.className = "track-name";
      title.textContent = item.title;
      const detail = document.createElement("span");
      detail.className = "track-detail";
      detail.textContent = [languageNames[item.language], item.category].filter(Boolean).join(" · ");
      text.append(title, detail);
      row.append(cover, text);
      const entry = document.createElement("li");
      entry.append(row);
      rows.append(entry);
    }
    list.replaceChildren(rows);
    list.scrollTop = 0;
    selectRow();
    byId("no-results").hidden = Boolean(queue.length);
    byId("track-count").textContent = queue.length + (kind === "video" ? " 个视频" : " 首");
    byId("previous").disabled = !queue.length;
    byId("next").disabled = !queue.length;
    androidAudio?.updateQueue();
    publishState();
  }

  function updateLine(reposition = false) {
    if (!media || !cues?.length) return;
    const time = pendingSeek ?? media.currentTime;
    const index = lyrics.activeIndex(cues, time);
    if (index === activeLine && !reposition) return;
    activeLine = index;
    publishState();
    if (!viewVisible || books || document.hidden) return;
    lyricBox.querySelector(".is-active")?.classList.remove("is-active");
    let target = index;
    if (index < 0) {
      if (!reposition) return;
      const next = cues.findIndex(cue => cue.start > time);
      target = next >= 0 ? next : cues.length - 1;
    }
    const row = lyricBox.querySelector('[data-cue="' + target + '"]');
    if (!row) return;
    row.classList.toggle("is-active", index >= 0);
    const top = Math.max(0, row.offsetTop - (lyricBox.clientHeight - row.offsetHeight) / 2);
    lyricBox.scrollTo({ top, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }

  function renderLyrics() {
    if (!cues) return;
    activeLine = -1;
    const rows = document.createDocumentFragment();
    cues.forEach((cue, index) => {
      const fields = lyricFields();
      const row = document.createElement("button");
      row.className = "lyric-line";
      row.type = "button";
      row.dataset.cue = index;
      row.title = "跳到 " + clock(cue.start);
      for (const field of fields) {
        if (!cue[field]) continue;
        const line = document.createElement("span");
        line.lang = field === "zh" ? "zh-CN" : "en";
        line.textContent = cue[field];
        row.append(line);
      }
      if (row.childElementCount) rows.append(row);
    });
    const hasLyrics = Boolean(rows.childNodes.length);
    lyricBox.replaceChildren(rows);
    lyricBox.scrollTop = 0;
    if (!hasLyrics) lyricBox.textContent = "暂无此语言的同步歌词。";
    updateLine(true);
    publishState();
  }

  async function loadLyrics(item) {
    const request = ++lyricLoad;
    cues = null;
    activeLine = -1;
    lyricBox.textContent = "正在读取歌词…";
    publishState();
    try {
      const lines = await lyrics.load(item);
      if (request !== lyricLoad) return;
      cues = lines;
      renderLyrics();
    } catch {
      if (request === lyricLoad) lyricBox.textContent = "歌词暂时无法读取。";
    }
  }

  function updateTime(reposition = false) {
    if (!media) return;
    const duration = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : track.duration;
    const current = pendingSeek ?? media.currentTime;
    byId("elapsed").textContent = clock(current);
    byId("duration").textContent = duration ? clock(duration) : "--:--";
    timeline.disabled = !duration;
    timeline.max = duration || 0;
    timeline.value = current;
    timeline.setAttribute("aria-valuetext", clock(current));
    updateLine(reposition);
  }

  function moveTo(seconds) {
    if (!media || !Number.isFinite(seconds)) return;
    seconds = Math.max(0, seconds);
    const duration = media.duration;
    if (Number.isFinite(duration) && media.readyState >= HTMLMediaElement.HAVE_METADATA) {
      media.currentTime = Math.max(0, Math.min(seconds, duration));
      pendingSeek = null;
    } else {
      pendingSeek = seconds;
    }
    updateTime(true);
    syncSystemPlayer();
  }

  function expandVideo(expanded) {
    document.querySelector(".now-playing").classList.toggle("expanded-video", expanded);
    document.body.classList.toggle("video-open", expanded);
    const button = byId("fullscreen");
    button.setAttribute("aria-pressed", String(expanded));
    setIcon(button, "full", expanded ? "收起视频" : "全屏播放");
  }

  function notifyBuffer(task, active) {
    if (window.parent !== window) window.parent.postMessage({ type: "brclio:parenting:buffer", id: task.id, active }, "*");
  }

  function releaseBuffer() {
    const task = bufferTask;
    if (!task) return;
    bufferTask = null;
    clearTimeout(task.timer);
    task.controller.abort();
    bufferProgress.hidden = true;
    // A rapid return to the same song must wait for its previous deletion.
    const release = Promise.allSettled([
      pendingReleases.get(task.url),
      fetch(task.url, { method: "DELETE", keepalive: true })
    ]);
    pendingReleases.set(task.url, release);
    release.then(() => {
      if (pendingReleases.get(task.url) === release) pendingReleases.delete(task.url);
    });
    notifyBuffer(task, false);
  }

  function renderProgress(received, total) {
    const format = bytes => (bytes / 1048576).toFixed(1) + " MB";
    const meter = bufferProgress.querySelector("progress");
    if (total > 0) {
      meter.max = total;
      meter.value = received;
    } else {
      meter.removeAttribute("value");
    }
    bufferProgress.querySelector("span").textContent = total > 0 ? format(received) + " / " + format(total) : format(received);
    bufferProgress.hidden = false;
  }

  async function checkBuffer(task, first) {
    try {
      if (first) await pendingReleases.get(task.url);
      if (bufferTask !== task) return;
      const response = await fetch(task.url + (first ? "/status?start=1" : "/status"), {
        cache: "no-store", signal: task.controller.signal
      });
      if (!response.ok) throw new Error("无法读取原片缓冲状态");
      const status = await response.json();
      if (bufferTask !== task) return;
      if (status.state === "ready") {
        task.ready = true;
        play.disabled = false;
        byId("fullscreen").disabled = false;
        bufferProgress.hidden = true;
        start();
      } else if (status.state === "loading") {
        renderProgress(Number(status.received) || 0, Number(status.total) || 0);
        task.timer = setTimeout(() => checkBuffer(task, false), 750);
      } else {
        throw new Error("原片缓冲已停止");
      }
    } catch {
      if (bufferTask !== task) return;
      task.failed = true;
      bufferProgress.hidden = true;
      play.disabled = false;
      setIcon(play, "play", "重试缓冲");
      setStatus("原片缓冲失败，可重试或返回在线播放。", true);
    }
  }

  function beginBuffer() {
    if (!bufferBase || kind !== "video" || !track?.video || !media) return;
    choose(track, false, pendingSeek ?? media.currentTime);
    const task = { id: track.id, url: bufferBase + encodeURIComponent(track.id), controller: new AbortController(), ready: false, failed: false, timer: null };
    bufferTask = task;
    notifyBuffer(task, true);
    play.disabled = true;
    byId("fullscreen").disabled = true;
    setStatus("正在将原片缓冲到临时文件，完成后会继续播放。可随时返回在线播放。");
    renderProgress(0, 0);
    void checkBuffer(task, true);
  }

  function releaseMedia() {
    expandVideo(false);
    const old = media;
    media = null;
    clearTimeout(bufferNotice);
    if (old) {
      if (!old.brclioNativeAudio) {
        old.pause();
        if (old.hasAttribute("src")) {
          old.removeAttribute("src");
          old.load();
        }
      }
      old.remove();
    }
    releaseBuffer();
  }

  function failure() {
    if (media?.src.startsWith(desktopAudioBase)) {
      // Give the online fallback a fresh element so late cache errors cannot interrupt it.
      choose(track, false, pendingSeek ?? media.currentTime);
      media.src = track.audio;
      start();
      return;
    }
    setIcon(play, "play", "重试播放");
    setStatus(bufferTask ? "暂时无法播放缓存的原片，可重试或返回在线播放。" : "暂时无法播放，请检查网络后重试。", true, true);
  }

  function start() {
    const current = media;
    if (!current || (!current.paused && !current.ended && !current.error)) return;
    if (bufferTask && (bufferTask.failed || current.error)) {
      beginBuffer();
      return;
    }
    if (bufferTask && !bufferTask.ready) return;
    if (kind === 'audio') engaged = true;
    syncSystemPlayer();
    if (!current.hasAttribute("src") || current.error) {
      current.src = host === "desktop" && kind === "audio" ? desktopAudioBase + encodeURIComponent(track.id)
        : bufferTask?.url || track[kind];
      current.load();
    }
    showLoading("正在载入…");
    current.play().catch(error => {
      if (current !== media || error.name === "AbortError") return;
      if (error.name === "NotAllowedError") {
        setStatus("轻点播放继续。");
        setIcon(play, "play", "播放");
      } else {
        failure();
      }
      syncSystemPlayer();
    });
  }

  function step(delta, automatic = false) {
    if (!queue.length) return;
    const index = queue.findIndex(item => item.id === track?.id);
    if (automatic && (index < 0 || index === queue.length - 1)) return;
    const next = index < 0 ? (delta > 0 ? 0 : queue.length - 1) : (index + delta + queue.length) % queue.length;
    choose(queue[next], true);
  }

  function attachMediaEvents(current) {
    function on(event, action) {
      current.addEventListener(event, () => { if (current === media) action(); });
    }
    on("loadedmetadata", () => {
      if (pendingSeek !== null) moveTo(pendingSeek);
      updateTime();
      syncSystemPlayer();
    });
    on("timeupdate", updateTime);
    on("durationchange", () => { updateTime(); syncSystemPlayer(); });
    on("seeked", () => { updateTime(true); syncSystemPlayer(); });
    on("playing", () => {
      setIcon(play, "pause", "暂停");
      setStatus("");
    });
    on("play", () => {
      if (kind === 'audio') engaged = true;
      setIcon(play, "pause", "暂停");
      syncSystemPlayer();
      publishState();
    });
    on("pause", () => {
      if (current.brclioNativeAudio && current.hasAttribute('src')) engaged = true;
      syncSystemPlayer();
      if (current.error) {
        failure();
        return;
      }
      setIcon(play, "play", "播放");
      setStatus("");
    });
    on("waiting", () => { if (!current.paused) showLoading("正在缓冲…"); });
    on("error", failure);
    on("ended", () => {
      setIcon(play, "play", "重新播放");
      setStatus("播放完毕。");
      syncSystemPlayer();
      if (!current.brclioNativeAudio) step(1, true);
    });
  }

  function choose(item, autoplay = false, seconds = 0) {
    releaseMedia();
    track = item;
    cues = null;
    activeLine = -1;
    engaged = false;
    pendingSeek = seconds > 0 ? seconds : null;
    const video = kind === "video";
    const current = !video && androidAudio ? androidAudio.element(item) : document.createElement(video ? "video" : "audio");
    current.preload = "none";
    current.muted = muted;
    current.loop = repeat;
    current.setAttribute("aria-label", item.title);
    if (video) {
      current.playsInline = true;
      current.poster = item.cover;
      byId("theater-backdrop").src = item.cover;
    }
    media = current;
    attachMediaEvents(current);
    byId("stage").replaceChildren(current);
    document.querySelector(".now-playing").classList.toggle("has-video", video);
    const cover = byId("cover");
    cover.hidden = video;
    cover.src = item.cover;
    byId("track-source").textContent = item.artist;
    byId("track-title").textContent = item.title;
    byId("track-title").title = item.fullTitle || item.title;
    byId("track-meta").textContent = [languageNames[item.language], item.category].filter(Boolean).join(" · ");
    byId("fullscreen").hidden = !video;
    byId("desktop-lyrics").hidden = video || !desktopLyrics;
    byId("fullscreen").disabled = false;
    play.disabled = false;
    setIcon(play, "play", "播放");
    setStatus("");
    selectRow();
    if (currentRow) {
      const rowTop = currentRow.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (rowTop < 0 || rowTop + currentRow.offsetHeight > list.clientHeight) list.scrollTop += rowTop;
    }
    loadLyrics(item);
    updateTime();
    if (autoplay) start();
    else syncSystemPlayer();
  }

  function suspendVideo() {
    if (kind !== 'video' || !media) return;
    savedPosition = pendingSeek ?? media.currentTime;
    ++lyricLoad;
    releaseMedia();
    publishState();
  }

  function stopAudio() {
    if (kind !== 'audio' || !media) return;
    androidAudio?.stop();
    choose(track);
    if (lyricsVisible) window.parent.postMessage({ type: 'brclio:parenting:lyrics', visible: false }, '*');
  }

  function openKind(next) {
    if (next === (books ? 'books' : kind)) return;
    books = next === 'books';
    for (const tab of tabs) tab.setAttribute("aria-pressed", String(tab.dataset.kind === next));
    byId("music-panel").hidden = books;
    byId("books-panel").hidden = !books;
    if (books) {
      suspendVideo();
      publishState();
      return;
    }
    if (next === kind && media) {
      updateTime(true);
      publishState();
      return;
    }
    const wasPlaying = Boolean(media && !media.paused && !media.ended);
    const seconds = media ? (pendingSeek ?? media.currentTime) : savedPosition;
    const previous = track;
    if (kind === 'audio') androidAudio?.stop();
    kind = next;
    byId("library-title").textContent = kind === "video" ? "视频曲库" : "儿歌曲库";
    const available = new Set(catalog.filter(item => item[kind]).map(item => item.language));
    for (const option of language.options) option.hidden = Boolean(option.value && !available.has(option.value));
    language.value = "";
    query.value = "";
    renderList();
    const item = previous?.[kind] ? previous : queue[0];
    if (item) choose(item, wasPlaying && item === previous, item === previous ? seconds : 0);
  }

  for (const tab of tabs) tab.addEventListener("click", () => openKind(tab.dataset.kind));
  query.addEventListener("input", renderList);
  language.addEventListener("change", renderList);
  mode.addEventListener("change", renderLyrics);
  list.addEventListener("click", event => {
    const row = event.target.closest("[data-track]");
    if (!row) return;
    const item = queue.find(entry => entry.id === row.dataset.track);
    if (!item) return;
    if (item === track && media) start();
    else choose(item, true);
    if (window.matchMedia("(max-width: 630px)").matches) byId("player-panel").scrollIntoView({ block: "start" });
  });
  byId("show-library").addEventListener("click", () => byId("library").scrollIntoView({ block: "start" }));
  byId('desktop-lyrics').addEventListener('click', () => {
    window.parent.postMessage({ type: 'brclio:parenting:lyrics', visible: !lyricsVisible }, '*');
  });
  window.addEventListener('message', event => {
    if (event.source !== window.parent || window.parent === window) return;
    const data = event.data;
    if (data?.type === 'brclio:parenting:view') {
      viewVisible = data.visible;
      desktopLyrics = data.desktopLyrics === true;
      lyricsVisible = data.lyricsVisible === true;
      byId('desktop-lyrics').hidden = kind !== 'audio' || !desktopLyrics;
      byId('desktop-lyrics').setAttribute('aria-pressed', String(lyricsVisible));
      if (!data.visible) suspendVideo();
      else if (!books && kind === 'video' && !media && track) choose(track, false, savedPosition);
      else if (!books && media) updateLine(true);
    }
    if (data?.type !== 'brclio:parenting:command' || kind !== 'audio') return;
    switch (data.action) {
      case 'toggle': play.click(); break;
      case 'previous': step(-1); break;
      case 'next': step(1); break;
      case 'stop': stopAudio(); break;
      case 'show-audio': openKind('audio'); break;
    }
  });
  bufferButton.addEventListener("click", () => {
    if (!bufferTask) {
      beginBuffer();
      return;
    }
    const resume = !bufferTask.ready || Boolean(media.error) || (!media.paused && !media.ended);
    choose(track, resume, pendingSeek ?? media.currentTime);
  });
  play.addEventListener("click", () => {
    if (!media) return;
    if (media.paused || media.error) {
      start();
    } else {
      media.pause();
      setStatus("");
      setIcon(play, "play", "播放");
    }
  });
  byId("previous").addEventListener("click", () => step(-1));
  byId("next").addEventListener("click", () => step(1));
  timeline.addEventListener("input", () => { if (media) moveTo(Number(timeline.value)); });
  lyricBox.addEventListener("click", event => {
    const row = event.target.closest("[data-cue]");
    if (!row || !media) return;
    moveTo(cues[Number(row.dataset.cue)].start);
    if (media.paused) start();
  });
  byId("repeat").addEventListener("click", () => {
    repeat = !repeat;
    if (media) media.loop = repeat;
    byId("repeat").setAttribute("aria-pressed", String(repeat));
  });
  byId("mute").addEventListener("click", () => {
    muted = !muted;
    if (media) media.muted = muted;
    const button = byId("mute");
    button.setAttribute("aria-pressed", String(muted));
    setIcon(button, muted ? "muted" : "volume", muted ? "取消静音" : "静音");
  });
  byId("fullscreen").addEventListener("click", async () => {
    const current = media;
    if (!current || kind !== "video") return;
    if (document.body.classList.contains("video-open")) {
      expandVideo(false);
      return;
    }
    try {
      if (!current.hasAttribute("src")) start();
      if (document.fullscreenEnabled) {
        current.controls = true;
        await current.requestFullscreen();
      } else if (current.webkitEnterFullscreen) {
        current.webkitEnterFullscreen();
      } else {
        expandVideo(true);
      }
    } catch {
      if (current !== media) return;
      current.controls = false;
      expandVideo(true);
    }
  });
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && media) media.controls = false;
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && viewVisible && !books) updateTime(true);
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && document.body.classList.contains("video-open")) {
      expandVideo(false);
      byId("fullscreen").focus();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k" && window.parent !== window) {
      event.preventDefault();
      window.parent.postMessage("brclio:parenting:search", "*");
    }
  });
  window.addEventListener("pagehide", () => {
    if (media) savedPosition = pendingSeek ?? media.currentTime;
    releaseMedia();
    if (systemPlayer) systemPlayer.select(null);
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted && track && !media && (!books || kind === 'audio')) {
      choose(track, false, kind === 'audio' && androidAudio ? 0 : savedPosition);
    }
  });
  renderList();
  if (queue.length) {
    choose(queue[0]);
    androidAudio?.restore();
  }
  else {
    play.disabled = true;
    setStatus("曲库暂时无法读取。", true);
  }
})();
