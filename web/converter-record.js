(() => {
  'use strict';
  window.BrclioConverterRecord = (root, { request, clock, prettyError, renderTabs, onImport }) => {
    root.innerHTML = `
      <div class="cv-bar"><h2>屏幕录制</h2><time>00:00</time></div>
      <p class="cv-note">录制整个屏幕或指定窗口。保存为 WebM 后，可以直接加入视频转换。</p>
      <div class="cv-screen">
        <svg class="icon" aria-hidden="true"><use href="#i-monitor"/></svg>
        <video muted playsinline autoplay hidden></video>
      </div>
      <div class="cv-bar">
        <button class="button button-outline" data-record="list">选择屏幕或窗口</button>
        <select class="app-select" aria-label="录制来源" hidden></select>
        <label><input type="checkbox">录制麦克风</label>
      </div>
      <div class="cv-bar">
        <span role="status" class="cv-note">首次使用时，请允许系统的屏幕录制权限。</span>
        <div class="cv-actions">
          <button class="button button-outline" data-record="cancel" hidden>取消</button>
          <button class="button button-outline" data-record="pause" hidden>暂停</button>
          <button class="button button-outline" data-record="reveal" hidden>定位</button>
          <button class="button button-primary" data-record="import" hidden>加入视频转换</button>
          <button class="button button-primary" data-record="start" disabled>选择保存位置</button>
        </div>
      </div>`;
    const el = key => root.querySelector(key);
    const button = key => el('[data-record="' + key + '"]');
    const video = el('video'), select = el('select'), mic = el('input'), label = el('[role=status]');
    let stream, recorder, timer, state = 'idle', writes, elapsed, intervalStart, failure;
    const active = () => !['idle', 'saved'].includes(state);
    function update(next, text) {
      state = next;
      const live = next === 'live' || next === 'paused';
      const nav = document.querySelector('.nav-item[data-view=converter]');
      nav.classList.toggle('cv-recording', live);
      nav.title = live ? next === 'paused' ? '录屏已暂停' : '正在录屏' : '音视频转换';
      select.disabled = mic.disabled = button('list').disabled = active();
      button('list').textContent = select.hidden ? '选择屏幕或窗口' : '刷新来源';
      button('pause').hidden = !live;
      button('pause').textContent = next === 'paused' ? '继续' : '暂停';
      button('reveal').hidden = button('import').hidden = next !== 'saved';
      button('cancel').hidden = next !== 'ready';
      button('start').textContent = live ? '停止并保存' : next === 'ready' ? '开始录制' : next === 'saved' ? '再次录制' : '选择保存位置';
      button('start').disabled = !select.value || ['saving', 'waiting'].includes(next);
      video.hidden = !live;
      el('svg').toggleAttribute('hidden', live);
      if (text !== undefined) label.textContent = text;
      renderTabs();
    }

    function stopTracks() {
      clearInterval(timer);
      stream?.getTracks().forEach(track => track.stop());
      stream = null;
      video.srcObject = null;
    }
    async function save() {
      stopTracks();
      update('saving', '正在保存录屏…');
      await writes;
      try {
        const result = await request('recordFinish');
        const path = result?.output;
        update(result ? 'saved' : 'idle', [failure, path ? '已保存到 ' + path : '没有录到画面，请重试。'].filter(Boolean).join(' '));
      } catch (error) { update('idle', prettyError(error)); }
    }
    function stop() {
      if (!recorder || recorder.state === 'inactive') return;
      update('saving', '正在结束录制…');
      recorder.stop();
      stopTracks();
    }
    async function start() {
      update('waiting', '正在获取录制权限…');
      failure = '';
      writes = Promise.resolve();
      try {
        await request('recordArm');
        stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
        stream.getVideoTracks()[0].onended = stop;
        if (mic.checked) {
          const sound = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.addTrack(sound.getAudioTracks()[0]);
        }
        if (!stream.getVideoTracks().some(track => track.readyState === 'live')) throw new Error('屏幕共享已结束。');
        video.srcObject = stream;
        recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
        recorder.ondataavailable = ({ data }) => {
          writes = writes.then(async () => {
            if (failure) return;
            for (let offset = 0; offset < data.size; offset += 1024 * 1024) {
              const chunk = new Uint8Array(await data.slice(offset, offset + 1024 * 1024).arrayBuffer());
              await request('recordWrite', { data: chunk });
            }
          }).catch(error => { failure = prettyError(error); stop(); });
        };
        recorder.onerror = () => { failure = '录制中断，已尝试保留录制的片段。'; stop(); };
        recorder.onstop = save;
        recorder.start(1000);
        elapsed = 0;
        intervalStart = performance.now();
        el('time').textContent = '00:00';
        timer = setInterval(() => {
          if (state === 'live') el('time').textContent = clock((elapsed + performance.now() - intervalStart) / 1000);
        }, 250);
        update('live', mic.checked ? '正在录制画面和麦克风' : '正在录制画面');
      } catch (error) {
        stopTracks();
        await request('recordFinish');
        update('idle', '无法开始录制。请检查系统的屏幕录制和麦克风权限，再重新选择来源。' + prettyError(error));
      }
    }
    async function action(name) {
      if (name === 'list') {
        select.replaceChildren();
        select.hidden = true;
        button('start').disabled = button('list').disabled = true;
        const sources = await request('recordSources');
        select.replaceChildren(...sources.map(item => new Option(item.name, item.id)));
        select.hidden = !sources.length;
        update(state, sources.length ? '请确认录制来源，并选择保存位置。' : '没有可用来源，请检查系统屏幕录制权限。');
      } else if (name === 'start') {
        if (state === 'live' || state === 'paused') return stop();
        if (state === 'ready') return start();
        const result = await request('recordPrepare', { id: select.value });
        if (result) update('ready', '将保存到 ' + result.output);
      } else if (name === 'cancel') {
        await request('recordFinish'); update('idle', '已取消。');
      } else if (name === 'pause') {
        if (state === 'live') {
          elapsed += performance.now() - intervalStart;
          recorder.pause(); update('paused', '已暂停');
        } else {
          intervalStart = performance.now();
          recorder.resume(); update('live', '正在录制');
        }
      } else if (name === 'reveal') await request('recordReveal');
      else if (name === 'import') await onImport();
    }
    root.addEventListener('click', event => {
      const name = event.target.closest('[data-record]')?.dataset.record;
      if (name) void action(name).catch(error => update(state, prettyError(error)));
    });
    return { active };
  };
})();
