(() => {
  'use strict';

  const host = window.BrclioHost;
  if (!host?.converterRequest || !host.onConverterEvent) return;
  const view = document.getElementById('view-converter');
  const formats = window.ConverterOptions;
  const modes = {
    video: ['视频转换', 'video', '拖入视频或文件夹', '支持 MP4、MOV、MKV、AVI、WebM 等格式'],
    compress: ['视频压缩', 'compress', '拖入要压缩的视频', '按画质、分辨率、比例或目标大小压缩'],
    merge: ['视频合并', 'layers', '拖入两个或更多视频', '按列表顺序合并，可在导出前调整顺序'],
    audio: ['音频转换', 'music', '拖入音频、视频或文件夹', '转换音频格式，或从视频中提取声音'],
    record: ['屏幕录制', 'monitor'],
  };
  const $ = id => view.querySelector('#cv-' + id);
  const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const prettyError = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
  const request = (action, input) => host.converterRequest(action, input);
  const busy = job => ['queued', 'running'].includes(job.status);
  const key = 'brclio.converter.preferences.v1';
  let prefs = { video: 'mp4', audio: 'mp3', compression: 'quality', codec: 'libx264',
    previewSeconds: 30, videoLimit: 2, audioLimit: 5, preserveTime: false, customDirectory: false };
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    for (const k in prefs) if (typeof saved?.[k] === typeof prefs[k]) prefs[k] = saved[k];
  } catch { /* Use local defaults when storage is unavailable. */ }

  const pages = new Map(), jobs = new Map();
  let mode = 'video', directory, cleanup, previewId, previewURL, recorder;
  function defaults(type) {
    const settings = formats.defaults(type, type === 'audio' ? prefs.audio : type === 'compress' ? 'mp4' : prefs.video);
    if (type === 'audio') settings.quality = 'high';
    if (type === 'compress') Object.assign(settings, { compression: prefs.compression, videoCodec: prefs.codec });
    return settings;
  }
  function task(options, name = '') {
    return { options: { ...options }, name, id: crypto.randomUUID(), status: 'idle' };
  }
  function page(type = mode) {
    if (!pages.has(type)) pages.set(type, {
      type, items: [], selected: new Set(), current: null, template: task(defaults(type)),
      merged: task(defaults(type), '合并视频'), importing: false, error: '',
    });
    return pages.get(type);
  }
  const inputs = (p, job) => job === p.merged ? p.items.map(item => item.file) : job.file ? [job.file] : [];
  const selected = p => p.type === 'merge' ? [p.merged] : p.selected.size ? [...p.selected] : [p.current || p.template];
  const all = p => p.type === 'merge' ? [p.merged] : p.items;
  const candidates = p => p.selected.size ? [...p.selected] : all(p).filter(item => !busy(item) && item.status !== 'completed');
  const base = name => name.replace(/\.[^.]+$/, '');
  const formatSize = bytes => {
    if (!bytes) return '—';
    const n = Math.min(3, Math.max(0, Math.floor(Math.log(bytes) / Math.log(1024))));
    return Number((bytes / 1024 ** n).toFixed(1)) + ' ' + ['B', 'KB', 'MB', 'GB'][n];
  };
  const clock = seconds => {
    const total = Math.floor(seconds || 0);
    return [Math.floor(total / 3600) || null, Math.floor(total / 60) % 60, total % 60]
      .filter(n => n !== null).map(n => String(n).padStart(2, '0')).join(':');
  };
  const options = list => list.map(v => `<option value="${v}">${String(v).toUpperCase()}</option>`).join('');
  const limits = n => options(Array.from({ length: n }, (_, i) => i + 1));
  const closeButton = `<button type="button" data-cv="close" class="icon-button" aria-label="关闭">${icon('close')}</button>`;
  function alertUser(error, p = page()) {
    p.error = error ? prettyError(error) : '';
    if (p.type !== mode) return;
    $('error').textContent = p.error;
    $('notice').hidden = !p.error;
  }
  function savePrefs() {
    try { localStorage.setItem(key, JSON.stringify(prefs)); }
    catch { alertUser('当前设置仅在本次使用期间有效。'); }
  }
  function renderLayout() {
    view.innerHTML = `
      <svg class="icon-defs" aria-hidden="true"><defs>
        <symbol id="i-compress" viewBox="0 0 24 24"><path d="m3 3 6 6M9 4v5H4m17 12-6-6m0 5v-5h5M3 21l6-6m-5 0h5v5M21 3l-6 6m5 0h-5V4"/></symbol>
        <symbol id="i-cv-add" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
      </defs></svg>
      <div class="page-heading">
        <div class="tool-icon">${icon('convert')}</div>
        <div><h1 id="converter-title">音视频转换</h1><p>在本机处理音视频，文件无需上传。</p></div>
        <button class="button button-outline" data-cv="prefs">${icon('sliders')}转换偏好</button>
      </div>
      <div class="cv-tabs segmented" role="group" aria-label="处理方式">
        ${Object.entries(modes).map(([key, [text, glyph]]) => `<button type="button" data-mode="${key}">${icon(glyph)}${text}<small hidden></small></button>`).join('')}
      </div>
      <div id="cv-notice" role="alert" hidden><span id="cv-error"></span>${closeButton}</div>
      <div id="cv-grid">
        <section class="cv-panel" id="cv-queue" aria-labelledby="cv-list-title">
          <div class="cv-bar"><h2 id="cv-list-title">任务列表</h2><span class="cv-count" id="cv-count"></span>
            <div class="cv-actions" id="cv-add"><button class="button button-outline" data-cv="folder">${icon('folder')}文件夹</button>
              <button class="button button-outline" data-cv="files">${icon('cv-add')}添加文件</button></div>
          </div>
          <div id="cv-empty">
            <button data-cv="files" id="cv-drop">
              <span class="cv-art">${icon('convert')}</span><strong></strong><small></small>
            </button>
            <div class="cv-actions"><button class="button button-primary" data-cv="files">${icon('cv-add')}添加文件</button>
              <button class="button button-outline" data-cv="folder">${icon('folder')}添加文件夹</button></div>
          </div>
          <div class="cv-bar" id="cv-selection" hidden>
            <label><input type="checkbox" id="cv-select">全选</label>
            <span class="cv-note" id="cv-batch"></span>
            <button class="text-button" data-cv="stop-all" hidden>全部取消</button>
            <button class="text-button" data-cv="clear">清空列表</button>
          </div>
          <div id="cv-importing" role="status" hidden>正在读取媒体信息…</div>
          <div id="cv-list"></div>
          <div id="cv-merge" hidden></div>
          <footer class="cv-footer">
            <div class="cv-bar cv-folder">
              <span>保存到</span><button data-cv="directory" id="cv-location">${icon('folder')}<span></span></button>
              <button class="text-button" data-cv="original">恢复原目录</button>
            </div>
            <div class="cv-bar">
              <span class="cv-note" id="cv-summary" role="status"></span>
              <div class="cv-actions">
                <button class="button button-outline" data-cv="preview">${icon('video')}预览</button>
                <button class="button button-primary" data-cv="start"></button>
              </div>
            </div>
          </footer>
        </section>
        <section class="cv-panel" id="cv-settings" aria-labelledby="cv-editor-title">
          <div class="cv-bar"><h2 id="cv-editor-title">输出设置</h2><span class="cv-note" id="cv-scope"></span>
            <button class="text-button" data-cv="reset">重置</button></div>
          <div id="cv-name-row" hidden><label for="cv-name">输出文件名</label><div><input id="cv-name" class="app-input" maxlength="150" autocomplete="off"><span id="cv-ext"></span></div></div>
          <div id="cv-options"></div>
          <div class="cv-estimate" id="cv-estimate"></div>
        </section>
      </div>
      <section id="cv-record" class="cv-panel" hidden></section>
      <dialog class="modal-content" id="cv-preview">
        <div class="dialog-heading"><h2>导出预览</h2>${closeButton}</div>
        <p id="cv-preview-name"></p><div id="cv-player"></div><p id="cv-preview-state" role="status"></p>
        <button class="button button-outline" data-cv="close">取消预览</button>
      </dialog>
      <dialog class="modal-content" id="cv-stop">
        <div class="dialog-heading"><h2>取消当前列表的所有任务？</h2>${closeButton}</div>
        <p class="cv-note">正在处理和排队中的任务都会停止。已完成的导出文件会保留。</p>
        <div class="cv-actions"><button class="button button-outline" data-cv="close">继续处理</button>
          <button class="button button-primary" data-cv="confirm-stop">全部取消</button></div>
      </dialog>
      <dialog class="modal-content" id="cv-prefs">
        <form id="cv-form">
          <div class="dialog-heading"><h2>转换偏好</h2>${closeButton}</div>
          <div class="cv-pairs">
            <label>默认视频格式<select class="app-select" name="video">${options(Object.keys(formats.videoFormats))}</select></label>
            <label>默认音频格式<select class="app-select" name="audio">${options(Object.keys(formats.audioFormats))}</select></label>
            <label>默认压缩模式<select class="app-select" name="codec"><option value="libx264">标准 · H.264</option><option value="libx265">深度 · H.265</option></select></label>
            <label>默认压缩策略<select class="app-select" name="compression"><option value="quality">降低画质</option><option value="resolution">降低分辨率</option></select></label>
            <label>视频并行任务数<select class="app-select" name="videoLimit">${limits(5)}</select></label>
            <label>音频并行任务数<select class="app-select" name="audioLimit">${limits(10)}</select></label>
          </div>
          <label class="cv-pref">预览时长（秒）<input type="number" name="previewSeconds" class="app-input" min="1" max="60" required></label>
          <label class="cv-pref">保留原文件的修改时间<input type="checkbox" class="switch" name="preserveTime"></label>
          <label class="cv-pref">转换成功后将原文件移入回收站<input type="checkbox" class="switch" name="trash"></label>
          <label class="cv-pref">压缩成功后将原文件移入回收站<input type="checkbox" class="switch" name="trashCompressed"></label>
          <p class="cv-note">默认格式仅用于新添加的文件。移入回收站仅本次会话有效，每批导出前需再次确认。</p>
          <div class="cv-actions"><button type="button" class="button button-outline" data-cv="close">取消</button><button type="submit" class="button button-primary">保存偏好</button></div>
        </form>
      </dialog>
      <dialog class="modal-content" id="converter-help">
        <div class="dialog-heading"><h2>音视频转换使用指南</h2>${closeButton}</div>
        <div class="guide-steps">
          <div><span>01</span><section><h3>选择处理方式</h3><p>拖入本地文件或文件夹。音频转换也能从视频中提取声音。各模式单独保留当前窗口里的任务。</p></section></div>
          <div><span>02</span><section><h3>设置输出格式</h3><p>点击文件单独编辑，勾选多项统一修改。合并时用上下箭头排序，按首个视频确定默认画幅。导出前可预览开头片段。</p></section></div>
          <div><span>03</span><section><h3>选择保存位置</h3><p>默认另存到原文件所在目录，重名自动编号。压缩大小为估算值，实际大小会随画面和声音变化。</p></section></div>
        </div>
        <button class="button button-primary" data-cv="close">知道了</button>
      </dialog>`;
  }

  const button = action => view.querySelector(`[data-cv="${action}"]`);
  const setText = (node, label) => { if (node.textContent !== label) node.textContent = label; };
  function statusText(job) {
    switch (job.status) {
      case 'queued': return '排队中';
      case 'running': return `处理中 ${Math.floor(job.progress * 100)}%` + (job.remaining ? ' · 剩余 ' + clock(job.remaining) : '');
      case 'completed': return '已完成 · ' + formatSize(job.size);
      case 'cancelled': return '已取消';
      case 'failed': return '失败';
      default: return '';
    }
  }
  function enoughInputs(p) {
    const count = p.items.length;
    return p.type === 'merge' ? count >= 2 && count <= 64 : count > 0;
  }
  function updateRow(p, job) {
    const row = job.row;
    if (!row) return;
    row.dataset.status = job.status;
    const description = row.querySelector('.cv-description');
    const detail = job.status === 'completed' ? job.output.split(/[\\/]/).pop() : formats.describe(p.type, job.options);
    setText(description, detail);
    description.title = job.output || detail;
    setText(row.querySelector('.cv-state'), statusText(job));
    const warning = row.querySelector('.cv-warning');
    setText(warning, job.error || job.warning || '');
    warning.hidden = !warning.textContent;
    const progress = row.querySelector('progress');
    progress.hidden = !busy(job);
    progress.value = job.progress || 0;
    const actions = row.querySelector('.cv-row-actions');
    if (actions.dataset.status === job.status) return;
    actions.dataset.status = job.status;
    const action = (id, label, title) => `<button data-row="${id}" title="${title || label}" class="text-button">${label}</button>`;
    actions.innerHTML = (busy(job) ? action('cancel', '取消') : job.status === 'completed'
      ? action('open', '打开') + action('reveal', '定位', '在文件夹中显示') + action('again', '再导出')
      : action('start', job.status === 'idle' ? '开始' : '重试')) +
      (p.type !== 'merge' && !busy(job) ? action('remove', icon('close'), '从列表移除') : '');
  }

  function makeRow(p, job, index) {
    const row = document.createElement('div');
    const clip = p.type === 'merge' && job !== p.merged;
    row.className = 'cv-row';
    row.dataset.job = job.id;
    job.row = row;
    const file = job.file;
    const name = file ? file.name : '合并输出';
    row.innerHTML = `
      ${clip ? '<span class="cv-index">' + (index + 1) + '</span>' : file ? '<input type="checkbox">' : ''}
      <div class="cv-row-body">
        <button class="cv-file" data-row="edit"><strong></strong><span class="cv-meta"></span></button>
        ${clip ? '' : '<div class="cv-description"></div><progress max="1" aria-label="导出进度" hidden></progress><p class="cv-warning" hidden></p>'}
      </div>
      <div class="cv-row-end"><span class="cv-state"></span><div class="cv-row-actions"></div></div>`;
    const title = row.querySelector('.cv-file');
    title.title = file ? [name, file.title, file.artist, file.album,
      file.bitrate ? file.bitrate + ' kbps' : '', file.audioTracks.length + ' 条音轨',
      file.subtitleTracks.length + ' 条字幕'].filter(Boolean).join(' · ') : name;
    title.querySelector('strong').textContent = name;
    if (file) row.querySelector('.cv-meta').textContent = [
      file.width && file.height ? file.width + ' × ' + file.height : '',
      file.videoCodec || file.audioCodec, file.fps ? Number(file.fps.toFixed(2)) + ' fps' : '',
      clock(file.duration), formatSize(file.size),
    ].filter(Boolean).join(' · ');
    if (clip) {
      title.disabled = true;
      const arrows = row.querySelector('.cv-row-actions');
      arrows.innerHTML = `<button data-row="up" title="上移" aria-label="上移">${icon('chevron')}</button>
        <button data-row="down" title="下移" aria-label="下移">${icon('chevron')}</button>
        <button data-row="remove" title="从列表移除" aria-label="从列表移除">${icon('close')}</button>`;
      arrows.children[0].disabled = !index;
      arrows.children[1].disabled = index === p.items.length - 1;
      arrows.inert = busy(p.merged);
    } else {
      if (file) {
        const select = row.querySelector('input');
        select.setAttribute('aria-label', '选择 ' + name);
        select.checked = p.selected.has(job);
        select.disabled = busy(job);
        row.classList.toggle('cv-current', p.selected.size ? select.checked : p.current === job);
      }
      updateRow(p, job);
    }
    return row;
  }

  function renderTabs() {
    for (const tab of view.querySelectorAll('[data-mode]')) {
      const type = tab.dataset.mode;
      tab.setAttribute('aria-pressed', type === mode);
      const n = type === 'record' ? (recorder?.active() ? '●' : '') : all(page(type)).filter(busy).length;
      tab.querySelector('small').hidden = !n;
      setText(tab.querySelector('small'), String(n || ''));
    }
  }

  function renderControls() {
    if (mode === 'record') return;
    const p = page(), count = p.items.length, merge = mode === 'merge';
    const active = all(p).filter(busy).length;
    const done = all(p).filter(job => job.status === 'completed').length;
    const enough = enoughInputs(p);
    const next = candidates(p);
    $('add').hidden = !count;
    $('empty').hidden = !!count;
    $('selection').hidden = !count;
    $('selection').querySelector('label').hidden = merge;
    $('importing').hidden = !p.importing;
    $('count').textContent = count;
    $('select').checked = !!p.selected.size && p.selected.size === count - active;
    $('select').indeterminate = !!p.selected.size && !$('select').checked;
    $('select').disabled = count === active;
    $('merge').hidden = !merge || !count;
    $('batch').textContent = merge ? '按列表顺序合并 · 2–64 个视频' : p.selected.size ? '已选 ' + p.selected.size + ' 项，统一修改设置' : count > 1 ? '勾选可批量修改' : '';
    button('stop-all').hidden = active < 2;
    button('clear').textContent = p.selected.size ? '移除所选' : '清空列表';
    button('clear').disabled = !!active && !p.selected.size;
    for (const el of view.querySelectorAll('[data-cv="files"],[data-cv="folder"]')) el.disabled = p.importing || (merge && !!active);
    $('location').querySelector('span').textContent = directory?.path ||
      (prefs.customDirectory ? '重新选择保存目录' : merge ? '首个视频所在目录' : '原文件所在目录');
    $('location').title = directory?.path || '点击选择保存目录';
    button('original').hidden = !prefs.customDirectory;
    button('preview').disabled = !enough || busy(selected(p)[0]) || !!previewId || p.importing;
    button('preview').title = '预览' + (p.selected.size > 1 ? '所选第一项' : '') + '前 ' + prefs.previewSeconds + ' 秒';
    button('start').textContent = merge ? '开始合并' : p.selected.size ? '开始所选' : count > 1 ? '全部开始' : mode === 'compress' ? '开始压缩' : '开始转换';
    const blocked = !enough || p.importing || !!p.starting || (prefs.customDirectory && !directory);
    button('start').disabled = blocked || !next.length;
    for (const el of view.querySelectorAll('[data-row=start]')) {
      if (el.disabled !== blocked) el.disabled = blocked;
    }
    const size = p.items.reduce((n, job) => n + job.file.size, 0);
    $('summary').textContent = [!count ? '同名文件自动编号' : active ? active + ' 项处理中' : done ? '已完成 ' + done + ' 项'
      : count + ' 个文件 · ' + formatSize(size), trashEnabled(mode) && count ? '导出后移入回收站' : ''].filter(Boolean).join(' · ');
    $('summary').classList.toggle('cv-caution', !!(trashEnabled(mode) && count));
    renderTabs();
  }

  function renderList() {
    const p = page();
    const list = $('list');
    const scroll = list.scrollTop;
    list.replaceChildren(...p.items.map((job, index) => makeRow(p, job, index)));
    list.scrollTop = scroll;
    $('merge').replaceChildren(...(mode === 'merge' && p.items.length ? [makeRow(p, p.merged, -1)] : []));
    renderControls();
  }

  function estimate() {
    const p = page(), focus = selected(p);
    const total = focus.reduce((n, job) => n + formats.estimate(mode, job.options, inputs(p, job)), 0);
    const source = focus.flatMap(job => inputs(p, job)).reduce((sum, input) => sum + input.size, 0);
    const saving = source && total ? Math.round((1 - total / source) * 100) : 0;
    $('estimate').hidden = !total;
    $('estimate').textContent = '预计输出 ' + formatSize(total) + (saving > 0 ? ' · 减少约 ' + saving + '%' : saving < 0 ? ' · 比原文件大约 ' + -saving + '%' : '');
    $('ext').textContent = '.' + focus[0].options.format;
  }

  function resetResult(job) {
    if (job.status === 'completed') void request('forget', { id: job.id }).catch(() => {});
    Object.assign(job, { status: 'idle', progress: 0, output: '', warning: '', error: '' });
  }
  function edit() {
    cleanup?.();
    const p = page(), focus = selected(p), first = focus[0], merge = mode === 'merge';
    const locked = focus.some(busy);
    $('scope').textContent = locked ? '处理中' : focus.length > 1 ? '批量 · ' + focus.length + ' 项' : merge ? '合并文件' : first.file ? '当前文件' : '新任务';
    $('options').inert = locked;
    button('reset').disabled = locked;
    $('name-row').hidden = !p.items.length || focus.length > 1;
    $('name').disabled = locked;
    $('name').value = first.name;
    $('options').replaceChildren();
    cleanup = formats.mount($('options'), {
      mode, options: { ...first.options }, inputs: focus.flatMap(job => inputs(p, job)),
      async onSubtitle() {
        try { return await request('subtitle'); }
        catch (error) { alertUser(error, p); return null; }
      },
      onChange(options) {
        if (p.type !== mode || focus.some(busy)) return;
        for (const job of focus) {
          resetResult(job);
          job.options = { ...options };
          updateRow(p, job);
        }
        estimate();
        renderControls();
      },
    });
    estimate();
  }

  function render() {
    cleanup?.();
    cleanup = null;
    renderTabs();
    $('grid').hidden = mode === 'record';
    $('record').hidden = mode !== 'record';
    alertUser(page().error);
    if (mode === 'record') return;
    $('drop').querySelector('strong').textContent = modes[mode][2];
    $('drop').querySelector('small').textContent = modes[mode][3];
    $('drop').querySelector('use').setAttribute('href', '#i-' + modes[mode][1]);
    renderList();
    edit();
  }

  async function add(kind, files) {
    const p = page(kind === 'recordImport' ? 'video' : mode);
    if (p.importing || (p.type === 'merge' && busy(p.merged))) return;
    p.importing = true;
    alertUser('', p);
    renderControls();
    try {
      const result = kind === 'drop' ? await host.converterDrop(files, p.type)
        : kind === 'recordImport' ? await request(kind) : await request('import', { kind, mode: p.type });
      if (result.files.length) {
        const added = result.files.map(file => ({ ...task(p.template.options, base(file.name)), file }));
        p.items.push(...added);
        p.current = added[0];
        p.selected.clear();
        if (p.type === 'merge') resetResult(p.merged);
        if (kind === 'recordImport') mode = 'video';
        if (p.type === mode) {
          render();
          p.current.row?.scrollIntoView({ block: 'nearest' });
        }
      }
      if (result.errors.length) alertUser(result.errors.slice(0, 3).join('\n') +
        (result.errors.length > 3 ? '\n另有 ' + (result.errors.length - 3) + ' 项未添加。' : ''), p);
    } catch (error) { alertUser(error, p); }
    finally { p.importing = false; renderControls(); }
  }

  function remove(items) {
    const p = page();
    if (items.some(busy) || (mode === 'merge' && busy(p.merged))) return;
    const removed = new Set(items);
    for (const job of removed) { resetResult(job); p.selected.delete(job); }
    p.items = p.items.filter(job => !removed.has(job));
    if (removed.has(p.current)) p.current = p.items[0];
    if (mode === 'merge') resetResult(p.merged);
    void request('release', { inputIds: items.map(job => job.file.id) }).catch(() => {});
    alertUser('');
    render();
  }

  const sessionPrefs = { trash: false, trashCompressed: false };
  const trashEnabled = type => type === 'compress' ? sessionPrefs.trashCompressed : type !== 'merge' && sessionPrefs.trash;
  async function start(tasks, preview = false) {
    const p = page();
    if (p.starting || !tasks.length || tasks.some(busy) || p.importing || !enoughInputs(p)) return;
    if (!preview && prefs.customDirectory && !directory) {
      alertUser('请先重新选择保存目录，或点击恢复原目录。');
      return;
    }
    const invalid = $('options').querySelector(':invalid');
    if (invalid) { invalid.reportValidity(); return; }
    p.starting = true;
    renderControls();
    alertUser('');
    try {
      const inputIds = job => inputs(p, job).map(file => file.id);
      const trashOriginal = trashEnabled(p.type) && !preview;
      const trashToken = trashOriginal ? await request('confirmTrash', { inputIds: tasks.flatMap(inputIds) }) : undefined;
      if (trashOriginal && !trashToken) return;
      if (preview) {
        previewId = crypto.randomUUID();
        $('preview-name').textContent = tasks[0].name + '.' + tasks[0].options.format + ' · 前 ' + prefs.previewSeconds + ' 秒';
        $('preview-state').textContent = '正在生成预览…';
        $('preview').querySelector('.button').textContent = '取消预览';
        $('preview').showModal();
      }
      // Register every row before invoking IPC. The main process may emit its
      // first progress event before the corresponding promise has resolved.
      const requests = tasks.map(job => {
        const id = preview ? previewId : job.id;
        if (!preview) {
          resetResult(job);
          job.status = 'queued';
          jobs.set(id, { p, job });
          p.selected.delete(job);
        }
        return request(preview ? 'preview' : 'start', {
          id, mode: p.type, inputIds: inputIds(job), name: job.name, options: job.options,
          directoryId: directory?.id, trashOriginal, trashToken, preserveTime: prefs.preserveTime,
          videoLimit: prefs.videoLimit, audioLimit: prefs.audioLimit, previewSeconds: prefs.previewSeconds,
        }).catch(error => receive({ id, status: 'failed', error: prettyError(error) }));
      });
      if (p.type === mode && !preview) { renderList(); edit(); }
      await Promise.all(requests);
    } finally { p.starting = false; renderControls(); }
  }

  function receive(event) {
    if (event.status === 'showRecording') {
      window.dispatchEvent(new CustomEvent('brclio:navigate', { detail: { name: 'converter' } }));
      mode = 'record';
      render();
      return;
    }
    if (event.id === previewId && previewId) {
      $('preview-state').textContent = event.error || (busy(event) ? '正在生成预览 · ' + statusText(event) : '');
      if (event.preview) {
        previewURL = URL.createObjectURL(new Blob([event.preview], { type: event.mime }));
        const media = document.createElement(event.mime.startsWith('audio') ? 'audio' : 'video');
        media.controls = true;
        media.autoplay = true;
        media.src = previewURL;
        media.addEventListener('error', () => { $('preview-state').textContent = '无法播放预览，请检查输出设置。'; });
        $('player').replaceChildren(media);
      }
      if (!busy(event)) {
        previewId = null;
        $('preview').querySelector('.button').textContent = '关闭';
        renderControls();
      }
      return;
    }
    const entry = jobs.get(event.id);
    if (!entry) return;
    const { p, job } = entry;
    Object.assign(job, event);
    if (!busy(event)) jobs.delete(event.id);
    if (p.type !== mode) { renderTabs(); return; }
    updateRow(p, job);
    if (!busy(event)) {
      if (p.type === 'merge') renderList();
      else job.row.querySelector('input').disabled = false;
      if (selected(p).includes(job)) edit();
    }
    renderControls();
  }

  async function rowClick(action, row) {
    const p = page();
    const item = p.type === 'merge' && row.dataset.job === p.merged.id ? p.merged
      : p.items.find(item => item.id === row.dataset.job);
    if (!item) return;
    if (['open', 'reveal', 'cancel'].includes(action)) return request(action, { id: item.id });
    if (action === 'remove') return remove([item]);
    if (action === 'start') return start([item]);
    if (action === 'up' || action === 'down') {
      const index = p.items.indexOf(item), dest = index + (action === 'up' ? -1 : 1);
      if (busy(p.merged) || !p.items[dest]) return;
      [p.items[index], p.items[dest]] = [p.items[dest], item];
      resetResult(p.merged);
      renderList(); edit();
      item.row.querySelector('[data-row="' + action + '"]').focus();
    } else if (action === 'edit' || action === 'again') {
      if (action === 'again') resetResult(item);
      if (p.type !== 'merge') p.current = item;
      p.selected.clear();
      renderList(); edit();
    }
  }

  async function click(event) {
    const control = event.target.closest('button');
    if (!control) return;
    if (control.dataset.mode) {
      mode = control.dataset.mode;
      render();
      return;
    }
    if (control.dataset.row) return rowClick(control.dataset.row, control.closest('.cv-row'));
    const p = page();
    switch (control.dataset.cv) {
      case 'close':
        if (control.closest('dialog')) control.closest('dialog').close();
        else alertUser('');
        break;
      case 'files': case 'folder': return add(control.dataset.cv);
      case 'clear': remove(p.selected.size ? [...p.selected] : p.items); break;
      case 'stop-all': $('stop').showModal(); break;
      case 'confirm-stop':
        $('stop').close();
        return Promise.all(all(p).filter(busy).map(job => request('cancel', { id: job.id })));
      case 'start': return start(candidates(p));
      case 'preview': return start([selected(p)[0]], true);
      case 'directory': case 'original': {
        const next = control.dataset.cv === 'directory' ? await request('directory') : null;
        if (!next && control.dataset.cv === 'directory') break;
        directory = next;
        prefs.customDirectory = !!directory;
        savePrefs(); renderControls(); break;
      }
      case 'reset':
        for (const job of selected(p)) {
          resetResult(job);
          job.options = defaults(mode);
          if (job.file) job.name = base(job.file.name);
          if (job === p.merged) job.name = '合并视频';
        }
        renderList(); edit(); break;
      case 'prefs':
        for (const el of $('form').elements) {
          if (!el.name) continue;
          if (el.type === 'checkbox') el.checked = sessionPrefs[el.name] ?? prefs[el.name];
          else el.value = prefs[el.name];
        }
        $('prefs').showModal();
        break;
    }
  }

  function bind() {
    for (const dialog of view.querySelectorAll('dialog')) dialog.addEventListener('click', e => {
      if (e.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dialog.close();
    });
    view.addEventListener('click', e => { void click(e).catch(error => alertUser(error)); });
    $('form').addEventListener('submit', e => {
      e.preventDefault();
      for (const el of e.currentTarget.elements) {
        if (Object.hasOwn(sessionPrefs, el.name)) sessionPrefs[el.name] = el.checked;
        else if (Object.hasOwn(prefs, el.name)) prefs[el.name] = el.type === 'checkbox' ? el.checked :
          typeof prefs[el.name] === 'number' ? Number(el.value) : el.value;
      }
      savePrefs();
      for (const p of pages.values()) {
        p.template.options = defaults(p.type);
        if (!p.items.length) p.merged.options = defaults(p.type);
      }
      $('prefs').close();
      render();
    });
    $('name').addEventListener('input', e => {
      const job = selected(page())[0];
      if (busy(job)) return;
      resetResult(job);
      job.name = e.target.value;
      updateRow(page(), job);
      renderControls();
    });
    $('preview').addEventListener('close', () => {
      if (previewId) void request('cancel', { id: previewId }).catch(() => {});
      previewId = null;
      const player = $('player').firstElementChild;
      if (player) { player.pause(); player.removeAttribute('src'); player.load(); player.remove(); }
      if (previewURL) URL.revokeObjectURL(previewURL);
      previewURL = null;
      renderControls();
    });
    $('queue').addEventListener('change', event => {
      const control = event.target, p = page();
      if (control === $('select')) p.selected = new Set(control.checked ? p.items.filter(job => !busy(job)) : []);
      else if (control.matches('.cv-row input')) {
        const item = p.items.find(job => job.id === control.closest('.cv-row').dataset.job);
        if (control.checked) p.selected.add(item);
        else p.selected.delete(item);
        p.current = item;
      } else return;
      renderList(); edit();
    });
    view.addEventListener('dragover', e => {
      if (mode !== 'record' && e.dataTransfer.types.includes('Files')) {
        e.preventDefault(); $('queue').classList.add('cv-drag');
      }
    });
    view.addEventListener('dragleave', e => {
      if (!view.contains(e.relatedTarget)) $('queue').classList.remove('cv-drag');
    });
    view.addEventListener('drop', e => {
      $('queue').classList.remove('cv-drag');
      if (mode === 'record' || !e.dataTransfer.files.length) return;
      e.preventDefault(); void add('drop', [...e.dataTransfer.files]);
    });
    window.addEventListener('resize', () => {
      if (!view.hidden) document.querySelector('.nav-item[data-view=converter]').scrollIntoView({ block: 'nearest' });
    });
    host.onConverterEvent(receive);
  }

  window.addEventListener('brclio:view', e => {
    if (e.detail.name !== 'converter') return;
    document.querySelector('.nav-item[data-view=converter]').scrollIntoView({ block: 'nearest' });
    if ($('grid')) return;
    renderLayout();
    bind();
    recorder = window.BrclioConverterRecord($('record'), { request, clock, prettyError, renderTabs,
      onImport: () => add('recordImport') });
    render();
    if (prefs.customDirectory) request('lastDirectory').then(saved => {
      if (directory || !prefs.customDirectory) return;
      if (!saved) alertUser('上次使用的目录已不可用，请重新选择保存位置。');
      directory = saved;
      renderControls();
    }).catch(error => alertUser(error));
  });
})();
