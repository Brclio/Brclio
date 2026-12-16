(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const engine = window.BrclioPath;
  const host = window.BrclioHost;
  // Wait for persisted preferences before allowing an edit or clipboard action.
  document.body.inert = true;
  const samples = {
    darwin: { path: '/Users/brclio/Documents/我的项目/项目说明.md', name: '项目说明.md', kind: 'file' },
    win32: { path: 'C:\\Users\\Brclio\\Documents\\我的项目\\项目说明.md', name: '项目说明.md', kind: 'file' },
    android: { path: '/storage/emulated/0/Documents/我的项目/项目说明.md', name: '项目说明.md', kind: 'file' },
  };
  const platformNames = { darwin: 'macOS 客户端', win32: 'Windows 客户端', android: 'Android 客户端', browser: '浏览器预览', linux: 'Linux 客户端' };
  const viewNames = { feedback: '问题反馈与软件日志', xhs: '小红书工具', parenting: '育儿', copy: '复制路径', tools: '主页', settings: '通用设置' };
  let settings = { ...engine.DEFAULT_SETTINGS };
  let platform = { platform: 'browser', capabilities: {} };
  let integration = { installed: false, supported: false };
  let selectedPaths = [];
  let samplePlatform = 'darwin';
  let output = '';
  let toastTimer;
  let saveQueue = Promise.resolve();
  let changes = 0;
  let shortcutStatus = { supported: false, accelerator: 'Alt+P', registered: false, error: null };
  let shortcutCapture = null;
  let shortcutBusy = false;
  let shortcutPendingValue = '';
  let shortcutMessage = '';
  let shortcutFailed = false;
  let updateProxy = { enabled: true, supported: false, route: 'direct' };
  let proxyPending = false;
  let proxyError = '';
  let proxyRevision = 0;

  function toast(message, error = false) {
    clearTimeout(toastTimer);
    $('#toast span').textContent = message;
    $('#toast').classList.toggle('error', error);
    $('#toast').hidden = false;
    toastTimer = setTimeout(() => { $('#toast').hidden = true; }, error ? 6000 : 3000);
  }
  function setSaveStatus(message, failed = false) {
    const status = $('#save-status');
    status.querySelector('span').textContent = message;
    status.classList.toggle('error', failed);
    if (failed) status.dataset.phase = 'error';
    else if (message === '正在保存…') status.dataset.phase = 'saving';
    else status.dataset.phase = document.body.dataset.ready ? 'saved' : 'idle';
    status.getAnimations().forEach(animation => animation.cancel());
    if (status.dataset.phase === 'saved') {
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
      status.animate(still ? [{ opacity: 1 }, { opacity: 1 }] : [
        { opacity: 1 }, { opacity: 1, offset: .87 }, { opacity: 0 },
      ], { duration: 1700 });
    }
  }
  function savePreferences(shortcutCandidate, candidateSettings = settings) {
    const snapshot = { ...candidateSettings };
    const revision = ++changes;
    setSaveStatus('正在保存…');
    saveQueue = saveQueue.catch(() => {}).then(() => {
      // A queued format edit must use the latest successfully saved shortcut.
      return host.saveSettings({ ...snapshot, copyShortcut: shortcutCandidate ?? settings.copyShortcut });
    }).then(saved => {
      if (shortcutCandidate !== undefined) settings.copyShortcut = saved?.copyShortcut || shortcutCandidate;
      if (revision === changes) setSaveStatus('设置已保存');
      return { saved };
    }).catch(error => {
      if (revision === changes) { setSaveStatus('保存失败', true); if (shortcutCandidate === undefined) toast(error.message, true); }
      return { error };
    });
    return saveQueue;
  }
  function applyControls() {
    $$('input[name="pathMode"]').forEach(input => { input.checked = input.value === settings.pathMode; });
    $$('input[name="separator"]').forEach(input => { input.checked = input.value === settings.separator; });
    $('#base-path').value = settings.basePath;
    $('#quote-mode').value = settings.quoteMode;
    $('#join-with').value = settings.joinWith;
    $('#trailing-slash').checked = settings.trailingSlash;
    $('#launch-at-login').checked = settings.launchAtLogin;
    renderShortcut();
    updatePreview();
  }
  function shortcutSupported() {
    return Boolean(platform.capabilities?.globalShortcut && shortcutStatus.supported && host.suspendShortcut && host.resumeShortcut);
  }
  function displayShortcut(accelerator) {
    const names = platform.platform === 'darwin' ? { Alt: 'Option', Super: 'Command' } : { Super: 'Win' };
    return (accelerator || 'Alt+P').split('+').map(key => names[key] || key).join(' + ');
  }
  function renderShortcut() {
    const supported = shortcutSupported();
    const recording = Boolean(shortcutCapture);
    $('#launch-shortcut').value = recording ? shortcutCapture.ready ? '请按下快捷键…' : '正在准备录制…' : displayShortcut(shortcutPendingValue || settings.copyShortcut);
    if (!recording) {
      const mac = platform.platform === 'darwin';
      const symbols = mac ? { Option: '⌥', Command: '⌘', Shift: '⇧', Ctrl: '⌃' } : {};
      const caps = $('#launch-shortcut').value.split(' + ').map(key => {
        const cap = document.createElement('kbd');
        cap.textContent = symbols[key] || key;
        cap.title = key;
        return cap;
      });
      $('.shortcut-keycaps').replaceChildren(...caps);
    }
    $('#launch-shortcut').disabled = !supported;
    $('#launch-shortcut').classList.toggle('recording', recording);
    $('#record-shortcut').disabled = !supported || shortcutBusy || recording;
    $('#record-shortcut').textContent = shortcutBusy ? '请稍候…' : '修改快捷键';
    $('#reset-shortcut').disabled = !supported || shortcutBusy || recording;
    $('#cancel-shortcut').hidden = !recording;
    $('#shortcut-hint').textContent = !supported
      ? platform.platform === 'android' ? '安卓端不支持全局快捷键，可选择文件或从文件管理器分享后复制。' : '全局快捷键仅支持 macOS 和 Windows 客户端。'
      : recording ? platform.platform === 'darwin' ? '按下包含 Control、Option 或 Command 的组合键，Esc 取消。' : '按下包含 Ctrl、Alt 或 Win 的组合键，Esc 取消。'
        : platform.platform === 'darwin' ? '在 Finder 中选中文件或文件夹后按下，沿用路径格式。默认：Option+P（Windows Alt+P）。首次使用可能需允许 Brclio 方寸控制 Finder。'
          : '在资源管理器中选中文件或文件夹后按下，沿用路径格式。默认：Windows Alt+P · Mac Option+P。';
    const status = $('#shortcut-status');
    status.textContent = shortcutMessage || (supported && !recording && !shortcutBusy && !shortcutStatus.registered ? shortcutStatus.error || '快捷键尚未生效，请重试或设置其他组合键。' : '');
    status.hidden = !status.textContent;
    status.classList.toggle('error', shortcutFailed || Boolean(!shortcutMessage && shortcutStatus.error));
    $('#retry-shortcut').hidden = !supported || recording || shortcutBusy || shortcutStatus.registered;
  }
  async function resumeShortcut() {
    try {
      const status = await host.resumeShortcut();
      shortcutStatus = status || await host.getShortcutStatus();
    } catch (error) { shortcutStatus = { ...shortcutStatus, registered: false, error: error.message }; }
  }
  async function cancelShortcutRecording() {
    const capture = shortcutCapture;
    if (!capture) return;
    shortcutCapture = null;
    shortcutBusy = true;
    shortcutMessage = '';
    shortcutFailed = false;
    renderShortcut();
    await capture.suspension.catch(() => {});
    await resumeShortcut();
    shortcutBusy = false;
    renderShortcut();
  }
  async function recordShortcut() {
    if (!shortcutSupported() || shortcutBusy || shortcutCapture) return;
    shortcutMessage = '';
    shortcutFailed = false;
    const capture = { ready: false, suspension: saveQueue.then(() => host.suspendShortcut()) };
    shortcutCapture = capture;
    renderShortcut();
    $('#cancel-shortcut').focus();
    try {
      await capture.suspension;
      if (shortcutCapture === capture) { capture.ready = true; renderShortcut(); }
    } catch (error) {
      if (shortcutCapture !== capture) return;
      await cancelShortcutRecording();
      shortcutMessage = `无法开始录制：${error.message}`;
      shortcutFailed = true;
      renderShortcut();
    }
  }
  async function saveShortcut(candidate) {
    const capture = shortcutCapture;
    shortcutCapture = null;
    shortcutBusy = true;
    shortcutPendingValue = candidate;
    shortcutMessage = '正在保存快捷键…';
    shortcutFailed = false;
    renderShortcut();
    try {
      if (capture) await capture.suspension;
      const result = await savePreferences(candidate);
      if (result.error) throw result.error;
      shortcutMessage = `已保存 ${displayShortcut(settings.copyShortcut)}`;
    } catch (error) { shortcutMessage = `未修改快捷键：${error.message}`; shortcutFailed = true; }
    finally {
      await resumeShortcut();
      shortcutBusy = false;
      shortcutPendingValue = '';
      if (!shortcutFailed && !shortcutStatus.registered) { shortcutMessage = shortcutStatus.error || '快捷键已保存，但尚未生效，请重试。'; shortcutFailed = true; }
      renderShortcut();
    }
  }
  function shortcutFromEvent(event) {
    let key;
    if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
    else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
    else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(event.code)) key = event.code;
    else key = { Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert', Delete: 'Delete', Backspace: 'Backspace', Tab: 'Tab' }[event.code];
    if (!key || !(event.ctrlKey || event.altKey || event.metaKey)) return null;
    return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Super', key].filter(Boolean).join('+');
  }
  document.addEventListener('keydown', event => {
    if (!shortcutCapture) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.code === 'Escape' || event.key === 'Escape') { void cancelShortcutRecording(); return; }
    if (!shortcutCapture.ready || event.repeat) return;
    const candidate = shortcutFromEvent(event);
    if (candidate) void saveShortcut(candidate);
    else if (!['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight'].includes(event.code)) {
      shortcutMessage = '请使用 Ctrl、Option / Alt 或 Command / Win，加上字母、数字或功能键。';
      shortcutFailed = true;
      renderShortcut();
    }
  }, true);
  $('#record-shortcut').addEventListener('click', recordShortcut);
  $('#cancel-shortcut').addEventListener('click', cancelShortcutRecording);
  $('#reset-shortcut').addEventListener('click', () => { if (shortcutSupported() && !shortcutBusy && !shortcutCapture) void saveShortcut('Alt+P'); });
  $('#retry-shortcut').addEventListener('click', async () => {
    shortcutBusy = true; shortcutMessage = ''; shortcutFailed = false; renderShortcut();
    await resumeShortcut();
    shortcutBusy = false; renderShortcut();
  });
  window.addEventListener('blur', () => { void cancelShortcutRecording(); });
  window.addEventListener('pagehide', () => { void cancelShortcutRecording(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) void cancelShortcutRecording(); });
  document.addEventListener('pointerdown', event => { if (shortcutCapture && !event.target.closest('.shortcut-controls')) void cancelShortcutRecording(); }, true);
  function pathsForPreview() { return selectedPaths.length ? selectedPaths : [samples[samplePlatform]]; }
  function renderPreviewText(value, onePathPerLine) {
    const preview = $('#path-preview');
    // Keep very large clipboard selections a single, selectable text node.
    if (value.length > 8192) {
      preview.textContent = value;
      return;
    }
    const fragment = document.createDocumentFragment();
    // Decorate the finished output, retaining every character and line break.
    for (const [index, line] of value.split('\n').entries()) {
      if (index) fragment.append('\n');
      const parts = line.split(/([/\\]+)/);
      const tail = parts.length - 1;
      const filename = /[^"']/.test(parts[tail]) ? tail : tail - 2;
      parts.forEach((part, position) => {
        const isFilename = onePathPerLine && position === filename;
        if (position % 2 === 0 && !isFilename) {
          fragment.append(part);
          return;
        }
        const token = document.createElement(isFilename ? 'strong' : 'span');
        if (!isFilename) token.className = 'path-separator';
        token.textContent = part;
        fragment.append(token);
      });
    }
    preview.replaceChildren(fragment);
  }
  function updatePreview() {
    $('#base-path-field').hidden = settings.pathMode !== 'relative';
    $('#path-mode-hint').textContent = settings.pathMode === 'relative' ? '从你指定的基准文件夹出发，路径更简洁。' : '无论文件在哪里，都能准确找到它。';
    const entries = pathsForPreview();
    const first = entries[0];
    $('#source-tag').textContent = selectedPaths.length ? '已选路径' : '示例路径';
    $('#sample-name').textContent = first.name || first.path.split(/[\\/]/).pop() || first.path;
    $('#sample-name').title = first.path;
    $('#sample-count').textContent = entries.length > 1 ? `${entries.length} 个项目` : first.kind === 'directory' ? '1 个文件夹' : '1 个文件';
    $('#preview-mode-tag').textContent = settings.pathMode === 'relative' ? '相对路径' : '绝对路径';
    $('#preview-quote-tag').textContent = { none: '无引号', double: '双引号', single: '单引号', auto: '自动引号' }[settings.quoteMode];
    $('#preview-separator-tag').textContent = { native: '系统分隔符', forward: '正斜线 /', backward: '反斜线 \\' }[settings.separator];
    $('#copy-preview').innerHTML = '<svg class="icon"><use href="#i-copy"/></svg>' + (selectedPaths.length ? '复制所选路径' : '复制预览路径');
    $('#preview-footnote').textContent = selectedPaths.length ? entries.some(item => item.isUri) ? '来源提供内容 URI，已保留原始地址。' : '只复制位置，不会读取或移动文件。' : '这是一条示例路径，可放心试试。';
    $('#sample-platforms').hidden = selectedPaths.length > 0;
    $('#clear-paths').hidden = selectedPaths.length === 0 && !$('#manual-paths').value;
    try {
      output = engine.formatPaths(entries, settings);
      renderPreviewText(output, entries.length === 1 || settings.joinWith === 'newline');
      $('#path-preview').hidden = false;
      $('#preview-error').hidden = true;
      $('#copy-preview').disabled = false;
    } catch (error) {
      output = '';
      $('#path-preview').textContent = '';
      $('#path-preview').hidden = true;
      $('#preview-error').textContent = error.message;
      $('#preview-error').hidden = false;
      $('#copy-preview').disabled = true;
    }
  }
  async function copyOutput() {
    if (!output) return;
    try { await host.copyText(output); toast(selectedPaths.length ? `已复制 ${selectedPaths.length} 条路径` : '示例路径已复制'); }
    catch (error) { toast(error.message, true); }
  }
  function acceptPaths(paths, label = '已选择') {
    if (!Array.isArray(paths) || paths.length === 0) return;
    selectedPaths = paths.filter(item => item && typeof item.path === 'string');
    $('#manual-paths').value = selectedPaths.map(item => item.path).join('\n');
    $('#selection-status').textContent = `${label} ${selectedPaths.length} 个项目，复制格式与上方设置一致。`;
    setView('copy');
    updatePreview();
  }
  async function pick(kind) {
    try {
      const paths = await host.pickPaths({ kind });
      if (!paths?.length) return;
      if (kind === 'base') {
        if (paths[0].isUri) throw new Error('此文件夹仅提供内容 URI，无法作为相对路径的基准。请选本机存储中的文件夹。');
        settings.basePath = paths[0].path;
        $('#base-path').value = settings.basePath;
        updatePreview(); savePreferences();
      } else acceptPaths(paths);
    } catch (error) { toast(error.message, true); }
  }
  function setView(name) {
    if (!viewNames[name]) name = 'tools';
    if (name !== 'settings') void cancelShortcutRecording();
    if (name === 'tools' || !$('#view-tools').hidden) window.scrollTo(0, 0);
    $$('.view').forEach(view => { const active = view.id === 'view-' + name; view.hidden = !active; view.classList.toggle('active', active); });
    $$('.nav-item[data-view]').forEach(item => { item.classList.toggle('active', item.dataset.view === name); if (item.dataset.view === name) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current'); });
    $('#breadcrumb-current').textContent = viewNames[name];
    document.title = `Brclio 方寸 · ${viewNames[name]}`;
    if (name === 'settings') void refreshUpdateProxy();
    window.dispatchEvent(new CustomEvent('brclio:view', { detail: { name } }));
  }
  window.addEventListener('brclio:navigate', event => { if (viewNames[event.detail?.name]) setView(event.detail.name); });
  const restoreParenting = window.BrclioParentingWorkspace(host, () => platform.platform, setView, toast);
  function showDialog(id) { void cancelShortcutRecording(); const dialog = $('#' + id); if (!dialog.open) dialog.showModal(); if (id === 'about-dialog') void refreshUpdateProxy(); }
  function refreshIntegration() {
    const available = integration.supported && platform.capabilities?.systemIntegration;
    $('.integration-banner').dataset.ready = String(Boolean(available && integration.installed));
    $('#home-copy-state').textContent = available && integration.installed ? '右键菜单已就绪' : '路径格式可自定义';
    if (available) {
      $('#integration-title').textContent = integration.installed ? '右键菜单已启用，随时复制。' : '让复制路径，出现在右键菜单里';
      $('#integration-description').textContent = integration.description || '在文件或文件夹上右键，按照你的偏好复制路径。';
      $('#integration-button').innerHTML = (integration.installed ? '停用右键菜单' : integration.awaitingApproval ? '重新启用 Finder 扩展' : integration.stale ? '修复右键菜单' : '启用右键菜单') + '<svg class="icon"><use href="#i-arrow"/></svg>';
    } else if (platform.platform === 'android') {
      $('#integration-title').textContent = '选中文件，或从文件管理器分享进来';
      $('#integration-description').textContent = '通过“分享 → Brclio 方寸”导入路径，长按预览也可以复制。';
      $('#integration-button').innerHTML = '选择文件 <svg class="icon"><use href="#i-arrow"/></svg>';
    } else {
      $('#integration-title').textContent = '在客户端，给右键菜单加一点顺手';
      $('#integration-description').textContent = '当前为浏览器预览。你可以修改格式、粘贴路径并直接复制。';
      $('#integration-button').innerHTML = '了解系统入口 <svg class="icon"><use href="#i-arrow"/></svg>';
    }
  }
  function manualEntries() {
    const lines = $('#manual-paths').value.split(/\r?\n/).filter(line => line.length > 0);
    return lines.map(line => {
      // Pasted Explorer/Finder paths may already be wrapped in a matching quote.
      const path = /^(["']).*\1$/.test(line) ? line.slice(1, -1) : line;
      const previous = selectedPaths.find(item => item.path === path);
      return previous || { path, kind: /[\\/]$/.test(path) ? 'directory' : 'file', isUri: /^content:\/\//.test(path) };
    });
  }
  if (host.converterRequest && host.onConverterEvent) {
    $('#tool-results').append($('#converter-card').content.cloneNode(true));
  }
  $$('[data-view]').forEach(button => button.addEventListener('click', () => { setView(button.dataset.view); }));
  const sidebar = $('#app-sidebar');
  const collapseButton = $('#sidebar-collapse');
  const brand = $('.brand');
  const homeLabel = brand.getAttribute('aria-label');
  const desktopLayout = matchMedia('(min-width: 601px)');

  function updateSidebar(userAction) {
    const collapsed = desktopLayout.matches && collapseButton.getAttribute('aria-expanded') === 'false';
    document.body.classList.toggle('sidebar-animated', userAction);
    sidebar.classList.toggle('is-collapsed', collapsed);
    if (collapsed) {
      brand.setAttribute('role', 'button');
      brand.setAttribute('aria-controls', sidebar.id);
      brand.setAttribute('aria-expanded', 'false');
      brand.setAttribute('aria-label', '展开侧栏');
      brand.title = '展开侧栏';
    } else {
      brand.removeAttribute('role');
      brand.removeAttribute('aria-controls');
      brand.removeAttribute('aria-expanded');
      brand.removeAttribute('title');
      brand.setAttribute('aria-label', homeLabel);
    }
    if (userAction) {
      const nextControl = collapsed ? brand : collapseButton;
      nextControl.focus({ preventScroll: true });
    }
  }
  desktopLayout.addEventListener('change', () => updateSidebar(false));
  collapseButton.addEventListener('click', () => {
    collapseButton.setAttribute('aria-expanded', 'false');
    updateSidebar(true);
  });
  brand.addEventListener('keydown', event => {
    if (event.key === ' ' && sidebar.classList.contains('is-collapsed')) {
      event.preventDefault();
      brand.click();
    }
  });
  brand.addEventListener('click', event => {
    event.preventDefault();
    if (!sidebar.classList.contains('is-collapsed')) {
      setView('tools');
      return;
    }
    collapseButton.setAttribute('aria-expanded', 'true');
    updateSidebar(true);
  });
  $$('input[name="pathMode"],input[name="separator"]').forEach(input => input.addEventListener('change', () => { settings[input.name] = input.value; updatePreview(); savePreferences(); }));
  $('#base-path').addEventListener('input', event => { settings.basePath = event.target.value; updatePreview(); savePreferences(); });
  [['quote-mode', 'quoteMode'], ['join-with', 'joinWith']].forEach(([id, key]) => $('#' + id).addEventListener('change', event => { settings[key] = event.target.value; updatePreview(); savePreferences(); }));
  [['trailing-slash', 'trailingSlash'], ['launch-at-login', 'launchAtLogin']].forEach(([id, key]) => $('#' + id).addEventListener('change', event => { settings[key] = event.target.checked; updatePreview(); savePreferences(); }));
  $('#reset-settings').addEventListener('click', () => { settings = { ...engine.DEFAULT_SETTINGS, launchAtLogin: settings.launchAtLogin, copyShortcut: settings.copyShortcut }; applyControls(); savePreferences(); toast('已恢复默认复制偏好'); });
  $$('[data-sample]').forEach(button => button.addEventListener('click', () => { samplePlatform = button.dataset.sample; $$('[data-sample]').forEach(item => item.classList.toggle('active', item === button)); updatePreview(); }));
  $('#copy-preview').addEventListener('click', copyOutput);
  $('#path-preview').addEventListener('contextmenu', event => { event.preventDefault(); clearTimeout(longPress); copyOutput(); });
  $('#pick-files').addEventListener('click', () => pick('file'));
  $('#pick-folders').addEventListener('click', () => pick('directory'));
  $('#pick-base').addEventListener('click', () => pick('base'));
  $('#manual-paths').addEventListener('input', () => {
    selectedPaths = manualEntries();
    $('#selection-status').textContent = selectedPaths.length ? `已输入 ${selectedPaths.length} 条路径。` : '路径只在本机处理，不会上传。';
    updatePreview();
  });
  $('#copy-manual').addEventListener('click', async () => {
    selectedPaths = manualEntries();
    if (!selectedPaths.length) { toast('请先选择文件或粘贴完整路径。', true); $('#manual-paths').focus(); return; }
    updatePreview();
    if (!output) { toast($('#preview-error').textContent, true); return; }
    await copyOutput();
  });
  $('#clear-paths').addEventListener('click', () => { selectedPaths = []; $('#manual-paths').value = ''; $('#selection-status').textContent = '路径只在本机处理，不会上传。'; updatePreview(); });
  $('#integration-button').addEventListener('click', async () => {
    if (platform.platform === 'android') { await pick('file'); return; }
    if (!platform.capabilities?.systemIntegration || !integration.supported) { showDialog('help-dialog'); return; }
    const button = $('#integration-button'); button.disabled = true;
    try {
      const enabling = !integration.installed;
      integration = await host.setIntegration(enabling);
      refreshIntegration(); toast(!enabling ? '已停用右键菜单' : integration.installed ? '右键入口已启用，请在 Finder 或资源管理器中查看。' : 'Finder 扩展已登记，请在系统设置的 Finder 扩展中允许 Brclio 方寸。');
    } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; }
  });
  ['help-button', 'inline-help'].forEach(id => $('#' + id).addEventListener('click', () => {
    showDialog(!$('#view-converter').hidden && $('#converter-help') ? 'converter-help' : 'help-dialog');
  }));
  $('#about-button').addEventListener('click', () => showDialog('about-dialog'));
  $('#open-search').addEventListener('click', () => { showDialog('search-dialog'); $('#global-search').focus(); });
  $$('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
  $$('dialog').forEach(dialog => dialog.addEventListener('click', event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close(); } }));
  const toolSearchTerms = { copy: '复制路径 路径 复制 文件 copy path file', xhs: '小红书 下载 原视频 原图 实况 合成 主页 批量 xhs live photo video', parenting: $('.tool-card[data-view="parenting"]').dataset.toolSearch };
  if (host.youtubeParse && host.youtubeDownload) {
    viewNames.youtube = 'YouTube 原视频下载';
    toolSearchTerms.youtube = 'YouTube 原视频下载 视频链接 短链接 短视频 油管 解析 保存 画质 youtube youtu.be shorts video download';
    $('.home-card[data-view="youtube"]').dataset.toolSearch = toolSearchTerms.youtube;
    $$('[data-youtube-only]').forEach(item => { item.hidden = false; });
  }
  const converterCard = $('.home-card[data-view="converter"]');
  if (converterCard) {
    viewNames.converter = '音视频转换';
    converterCard.dataset.toolSearch = toolSearchTerms.converter = '音视频转换 音频转换 视频转换 视频压缩 视频合并 合并视频 压缩视频 提取音频 音频提取 录屏 屏幕录制 视频录制 转码 格式 字幕 音轨 批量 mp4 mkv mov m4v avi wmv webm flv ts mp3 wav flac m4a aiff ac3 aac converter ffmpeg';
    $$('[data-converter-only]').forEach(item => { item.hidden = false; });
  }
  if (host.chatRequest) {
    viewNames.chat = '聊天室';
    toolSearchTerms.chat = '聊天室 群聊 社区 消息 文字 图片 chat';
    $('.nav-item[data-view="chat"]').hidden = false;
    $('#search-chat').hidden = false;
  }
  if (!window.AndroidBridge?.postMessage) {
    viewNames.suggestions = '功能建议广场';
    toolSearchTerms.suggestions = '新功能建议广场 想法 社区 评论 回复 交流 星级 评分 suggestions';
    $('.nav-item[data-view="suggestions"]').hidden = false;
    $('#search-suggestions').hidden = false;
    $('#about-suggestions-hint').hidden = true;
    const aboutSuggestions = $('#about-suggestions');
    aboutSuggestions.hidden = false;
    aboutSuggestions.addEventListener('click', () => {
      $('#about-dialog').close();
      setView('suggestions');
      $('#view-suggestions').focus();
    });
  }
  function searchMatches(value, terms) { return !value.trim() || terms.toLowerCase().includes(value.trim().toLowerCase()); }
  $('#global-search').addEventListener('input', event => {
    for (const [name, terms] of Object.entries(toolSearchTerms)) $('#search-' + name).hidden = !searchMatches(event.target.value, terms);
    $('#search-empty').hidden = Object.keys(toolSearchTerms).some(name => !$('#search-' + name).hidden);
  });
  $('#global-search').addEventListener('keydown', event => { if (event.key === 'Enter') { const result = $$('.search-result').find(item => !item.hidden); if (result) { event.preventDefault(); result.click(); } } });
  for (const name of Object.keys(toolSearchTerms)) $('#search-' + name).addEventListener('click', () => { $('#search-dialog').close(); setView(name); });
  if (host.openTerminal) {
    viewNames.terminal = 'Brclio 终端';
    const terms = 'Brclio 终端 命令行 分屏 标签页 terminal shell zsh bash powershell cmd';
    toolSearchTerms.terminal = terms;
    $('#terminal-card').dataset.toolSearch = terms;
    $$('[data-terminal-only]').forEach(item => { item.hidden = false; });
    window.BrclioTerminalWorkspace(host, setView);
  }
  const homeCards = $$('#tool-results [data-tool-search]');
  const toolFilter = $('#tool-filter');
  $('.nav-count').textContent = homeCards.length;
  function filterHomeTools() {
    let matches = 0;
    for (const card of homeCards) {
      card.hidden = !searchMatches(toolFilter.value, card.dataset.toolSearch);
      if (!card.hidden) matches++;
    }
    $('#home-directory-title').textContent = toolFilter.value.trim() ? '搜索结果' : '全部工具';
    $('.tool-total').textContent = `${matches} 个工具`;
    $('#no-tools').hidden = matches > 0;
  }
  toolFilter.addEventListener('input', filterHomeTools);
  $('#clear-tool-filter').addEventListener('click', () => {
    toolFilter.value = '';
    filterHomeTools();
    toolFilter.focus();
  });
  filterHomeTools();
  document.addEventListener('keydown', event => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); showDialog('search-dialog'); $('#global-search').focus(); } });
  const zone = $('#drop-zone');
  document.addEventListener('dragover', event => { event.preventDefault(); });
  document.addEventListener('drop', event => { event.preventDefault(); });
  zone.addEventListener('dragover', event => { event.preventDefault(); zone.classList.add('drag-active'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-active'));
  zone.addEventListener('drop', async event => {
    event.preventDefault(); zone.classList.remove('drag-active');
    try {
      if (!host.pathsFromFiles) throw new Error('浏览器无法读取拖入文件的绝对路径，请使用客户端或粘贴路径。');
      const paths = await host.pathsFromFiles([...event.dataTransfer.files]);
      if (!paths.length) throw new Error('未读取到文件路径，请通过“选择文件”重试。');
      acceptPaths(paths, '已拖入');
    } catch (error) { toast(error.message, true); }
  });
  let longPress;
  let touchStart;
  $('#path-preview').addEventListener('touchstart', event => { if (platform.platform !== 'android') return; const touch = event.touches[0]; touchStart = { x: touch.clientX, y: touch.clientY }; longPress = setTimeout(copyOutput, 650); }, { passive: true });
  $('#path-preview').addEventListener('touchmove', event => { const touch = event.touches[0]; if (touchStart && Math.hypot(touch.clientX - touchStart.x, touch.clientY - touchStart.y) > 10) clearTimeout(longPress); }, { passive: true });
  ['touchend', 'touchcancel'].forEach(name => $('#path-preview').addEventListener(name, () => clearTimeout(longPress), { passive: true }));
  let updateState = { status: 'idle' };
  let updatePending = false;
  const startupReminderKey = 'brclio.update.lastPromptedVersion';
  let pendingStartupVersion = '';
  let manualUpdateStarted = false;

  function showPendingStartupUpdate() {
    if (!pendingStartupVersion || document.hidden || proxyPending || document.querySelector('dialog[open]')) return;
    const version = pendingStartupVersion;
    pendingStartupVersion = '';
    if (updateState.status !== 'available' || updateState.version !== version) return;
    try {
      const seen = localStorage.getItem(startupReminderKey);
      if (seen && /^\d+\.\d+\.\d+$/.test(seen) && version.localeCompare(seen, 'en', { numeric: true }) <= 0) return;
      // Quitting with the visible dialog counts as seeing this release.
      localStorage.setItem(startupReminderKey, version);
    } catch { return; }
    $('#startup-update-version').textContent = 'v' + version;
    $('#startup-update-current').textContent = 'v' + platform.version;
    showDialog('startup-update-dialog');
  }

  async function checkForStartupUpdate() {
    if (!host.checkForStartupUpdate || manualUpdateStarted) return;
    try {
      const state = await host.checkForStartupUpdate();
      if (manualUpdateStarted || state?.status !== 'available') return;
      renderUpdate(state);
      pendingStartupVersion = state.version;
      showPendingStartupUpdate();
    } catch { /* A startup check must never interrupt opening the app. */ }
  }

  function renderUpdateProxy() {
    const busy = proxyPending || updatePending || ['checking', 'downloading', 'preparing', 'restarting', 'installing'].includes(updateState.status);
    const detail = proxyError || (!updateProxy.supported ? '更新代理可在客户端中使用。' : updateProxy.route === 'system'
      ? '检测到系统代理，更新沿用系统网络。'
      : updateProxy.enabled ? '检查和下载更新时使用内置代理。' : '内置代理已关闭，更新使用系统网络。');
    const toggle = $('#update-proxy');
    toggle.checked = updateProxy.enabled;
    toggle.disabled = busy || !updateProxy.supported;
    toggle.setAttribute('aria-busy', String(proxyPending));
    $('#update-proxy-status').textContent = detail;
    $('#update-proxy-status').classList.toggle('error', Boolean(proxyError));
  }
  async function refreshUpdateProxy() {
    if (!host.checkForUpdates) return;
    if (!host.getUpdateProxyState || proxyPending) { renderUpdateProxy(); return; }
    const revision = ++proxyRevision;
    try {
      const state = await host.getUpdateProxyState();
      if (revision !== proxyRevision || proxyPending) return;
      updateProxy = state; proxyError = state.error || '';
    }
    catch { if (revision !== proxyRevision || proxyPending) return; proxyError = '暂时无法读取代理状态，请重新打开此面板。'; }
    renderUpdateProxy();
  }
  async function setUpdateProxy(enabled) {
    if (proxyPending || updatePending || !updateProxy.supported) { renderUpdateProxy(); return; }
    ++proxyRevision;
    proxyPending = true; proxyError = ''; renderUpdate(updateState);
    try {
      updateProxy = await host.setUpdateProxyEnabled(enabled);
      proxyError = updateProxy.error || '';
      toast(proxyError || (updateProxy.enabled ? '内置更新代理已开启' : '本次运行已关闭内置更新代理，重启后恢复开启'), Boolean(proxyError));
    } catch (error) { proxyError = error.message; toast(error.message, true); }
    finally { proxyPending = false; renderUpdate(updateState); showPendingStartupUpdate(); }
  }
  function downloadSizeLabel({ downloadedBytes, totalBytes }) {
    if (!Number.isSafeInteger(downloadedBytes) || downloadedBytes < 0) return '';
    const formatMB = bytes => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    const received = `已下载 ${formatMB(downloadedBytes)}`;
    return Number.isSafeInteger(totalBytes) && totalBytes > 0 ? `${received} / ${formatMB(totalBytes)}` : received;
  }

  function renderUpdate(state) {
    updateState = state || { status: 'error', error: '未能读取更新状态。' };
    const status = updateState.status;
    const busy = updatePending || ['checking', 'downloading', 'preparing', 'restarting', 'installing'].includes(status);
    const retryDownload = status === 'error' && updateState.retryStage === 'download' && !updateState.canInstall;
    const canResume = retryDownload && updateState.resumable && Number(updateState.downloadedBytes) > 0;
    const retryCount = Math.min(10, Math.max(0, Number(updateState.retryCount) || 0));
    const retryTitle = ['checking', 'downloading'].includes(status) && retryCount > 0
      ? `正在自动重试（${retryCount}/10）…` : status === 'error' && updateState.retryExhausted && retryCount === 10
        ? canResume ? '自动重试已用完，可继续下载。' : '自动重试已用完，请手动重试。'
        : canResume ? '下载暂未完成，可继续下载。' : null;
    $('#check-update').disabled = busy || proxyPending;
    $('#check-update').textContent = status === 'checking' ? '正在检查…' : '检查更新';
    $('#download-update').hidden = status !== 'available' && !retryDownload;
    $('#download-update').disabled = busy || proxyPending;
    $('#install-update').hidden = status !== 'downloaded' && !(status === 'error' && updateState.canInstall);
    $('#install-update').disabled = busy || proxyPending;
    const percent = Math.max(0, Math.min(100, Number(updateState.progress) || 0));
    const sizeLabel = downloadSizeLabel(updateState);
    const version = updateState.version ? `v${updateState.version}` : '新版本';
    const titles = { idle: '保持顺手，也保持最新。', checking: '正在检查 GitHub 最新版本…', 'up-to-date': '已经是最新版本。', available: `${version} 已经准备好。`, downloading: `正在下载 ${version}…`, downloaded: '安装包已下载，校验通过。', preparing: '正在准备覆盖安装…', restarting: '正在更新，Brclio 方寸即将重新打开…', installed: '更新完成，欢迎回来。', error: '这次更新未完成，可以重试。', unsupported: '请在客户端中检查和安装更新。', installing: '请在系统安装界面中继续。' };
    const details = { idle: platform.platform === 'android' ? '检查新版本后，下载安装包并确认系统安装。完成后如未自动返回，请点击系统“打开”。' : '检查新版本后，点击下载并安装。桌面端会覆盖当前安装并自动打开。', checking: '正在读取最新正式版本。', 'up-to-date': `当前版本 v${updateState.currentVersion || platform.version || '0.2.0'}。`, available: updateState.assetName || '安装包将从 Brclio/Brclio 的 GitHub Release 下载。', downloading: '下载完成并通过 SHA-256 校验后，将继续安装。', downloaded: '点击安装更新，将保留你的设置。', preparing: '正在校验安装包并准备旧版备份，请稍候。', restarting: '将关闭当前窗口、覆盖安装并自动启动新版。', installed: `当前版本 v${platform.version || updateState.currentVersion}。你的设置已保留。`, unsupported: '当前环境无法使用在线更新。', installing: platform.platform === 'android' ? '请确认系统安装。安装完成将尝试自动打开；如未自动返回，请点击系统“打开”。' : '正在完成覆盖安装并重新打开 Brclio 方寸。' };
    const detail = updateState.requiresPermission ? '请在系统设置中允许 Brclio 方寸安装应用，然后返回并再次点击安装。' : status === 'error' ? updateState.error || '网络连接失败，请检查网络后重试。' : updateState.message || details[status] || details.idle;
    // Both entry points reflect the same native update without changing views.
    ['update', 'about-update'].forEach(prefix => {
      $(`#${prefix}-status-title`).textContent = retryTitle || titles[status] || titles.idle;
      $(`#${prefix}-status-detail`).textContent = detail;
      $(`#${prefix}-progress`).hidden = status !== 'downloading' && !canResume;
      $(`#${prefix}-progress-bar`).value = percent;
      $(`#${prefix}-progress-label`).textContent = `${Math.round(percent)}%`;
      const bytes = $(`#${prefix}-progress-bytes`);
      bytes.textContent = sizeLabel;
      bytes.hidden = !sizeLabel;
      $(`#${prefix}-notes`).hidden = !updateState.notes || !['available', 'downloaded'].includes(status);
      $(`#${prefix}-notes`).textContent = (updateState.notes || '').slice(0, 1600);
    });
    const aboutLabels = { checking: '正在检查…', 'up-to-date': '重新检查', available: '下载并安装更新', downloading: `${Number(updateState.resumedBytes) > 0 ? '正在续传' : '正在下载'}… ${Math.round(percent)}%`, downloaded: '安装更新', preparing: '正在准备安装…', restarting: '正在重启…', installing: '正在安装…', error: updateState.canInstall ? '重试安装' : canResume ? '继续下载' : retryDownload ? '重新下载' : '重新检查' };
    $('#about-update').textContent = aboutLabels[status] || '检查更新';
    $('#about-update').disabled = busy || proxyPending;
    $('#about-update').setAttribute('aria-busy', String(busy));
    $('#about-update').classList.toggle('button-primary', status === 'available' || status === 'downloaded' || (status === 'error' && updateState.canInstall));
    $('#about-update').classList.toggle('button-outline', !$('#about-update').classList.contains('button-primary'));
    $('#about-update-status').hidden = status === 'idle';
    $('#download-update').textContent = canResume ? '继续下载并安装' : retryDownload ? '重新下载并安装' : '下载并安装更新';
    $('#install-update').textContent = status === 'error' ? '重试安装' : '安装更新';
    renderUpdateProxy();
  }
  async function performUpdate(method) {
    if (proxyPending || updatePending || ['checking', 'downloading', 'preparing', 'restarting', 'installing'].includes(updateState.status)) return;
    manualUpdateStarted = true;
    pendingStartupVersion = '';
    updatePending = true;
    try {
      if (method === 'checkForUpdates') renderUpdate({ status: 'checking' });
      else if (method === 'downloadUpdate') renderUpdate({ ...updateState, status: 'downloading', ...(!updateState.resumable ? { progress: 0, downloadedBytes: 0, resumedBytes: 0 } : { resumedBytes: updateState.downloadedBytes }), retryCount: 0, retrying: false, retryExhausted: false, message: null, error: null });
      else if (method === 'installUpdate') renderUpdate({ ...updateState, status: 'preparing' });
      const state = await host[method]();
      if (method === 'downloadUpdate' && state?.status === 'downloaded') {
        renderUpdate(state);
        await saveQueue;
        renderUpdate({ ...updateState, status: 'preparing' });
        const installed = await host.installUpdate();
        renderUpdate(installed?.installerOpened ? { ...installed, status: 'installing' } : installed || { ...updateState, status: 'installing' });
      }
      else if (method === 'installUpdate' && state?.installerOpened) renderUpdate({ ...state, status: 'installing' });
      else if (state?.status) {
        renderUpdate(state);
      }
      else if (method === 'installUpdate') renderUpdate({ ...updateState, status: 'installing' });
    } catch (error) { renderUpdate({ ...updateState, status: 'error', error: error.message }); }
    finally { updatePending = false; renderUpdate(updateState); void refreshUpdateProxy(); }
  }
  if (host.checkForUpdates) {
    $('#startup-update-upgrade').addEventListener('click', () => {
      $('#startup-update-dialog').close();
      setView('settings');
      $('#update-title').scrollIntoView({ block: 'center' });
      void performUpdate('downloadUpdate');
    });
    document.addEventListener('visibilitychange', showPendingStartupUpdate);
    document.addEventListener('close', showPendingStartupUpdate, true);
    for (const panel of $$('[data-native-updates]')) panel.hidden = false;
    $('#update-proxy').addEventListener('change', event => { void setUpdateProxy(event.target.checked); });
    $('#check-update').addEventListener('click', () => performUpdate('checkForUpdates'));
    $('#download-update').addEventListener('click', () => performUpdate('downloadUpdate'));
    $('#install-update').addEventListener('click', () => performUpdate('installUpdate'));
    $('#about-update').addEventListener('click', () => performUpdate(updateState.status === 'available' || (updateState.status === 'error' && updateState.retryStage === 'download' && !updateState.canInstall) ? 'downloadUpdate' : updateState.status === 'downloaded' || (updateState.status === 'error' && updateState.canInstall) ? 'installUpdate' : 'checkForUpdates'));
    host.onUpdateState?.(state => {
      renderUpdate(state);
      if (state?.status === 'installed') host.getIntegrationStatus().then(status => { integration = status; refreshIntegration(); }).catch(() => {});
    });
  } else {
    for (const panel of $$('[data-native-updates]')) panel.remove();
  }

  host.onPaths(paths => acceptPaths(paths, '已导入'));
  // Only portable format preferences are synced; local paths and host behavior stay local.
  const portablePreferenceKeys = ['pathMode', 'quoteMode', 'separator', 'trailingSlash', 'joinWith'];
  window.BrclioPreferences = {
    read: async () => { await saveQueue; return Object.fromEntries(portablePreferenceKeys.map(key => [key, settings[key]])); },
    apply: async preferences => {
      await saveQueue;
      const portable = Object.fromEntries(portablePreferenceKeys.filter(key => preferences?.[key] !== undefined).map(key => [key, preferences[key]]));
      const candidate = engine.normalizeSettings({ ...settings, ...portable });
      const candidateSaveRevision = changes + 1;
      const result = await savePreferences(undefined, candidate);
      if (result.error) throw result.error;
      // A later local edit has its own queued save and must remain visible.
      if (candidateSaveRevision === changes) {
        settings = candidate;
        applyControls();
      }
    },
  };
  async function init() {
    try {
      const [info, saved, status, update] = await Promise.all([host.getPlatform(), host.getSettings(), host.getIntegrationStatus(), host.getUpdateState?.()]);
      platform = info; integration = status; settings = engine.normalizeSettings(saved);
      void restoreParenting();
      if (platform.capabilities?.globalShortcut && host.getShortcutStatus) {
        try { shortcutStatus = await host.getShortcutStatus(); }
        catch (error) { shortcutStatus = { supported: true, accelerator: settings.copyShortcut, registered: false, error: error.message }; }
      }
      if (samples[platform.platform]) { samplePlatform = platform.platform; $$('[data-sample]').forEach(button => button.classList.toggle('active', button.dataset.sample === samplePlatform)); }
      $$('.version').forEach(item => { item.textContent = `v${platform.version || '0.2.0'}`; });
      $('#platform-label').textContent = (platformNames[platform.platform] || platform.platform).replace(/ 客户端$/, '');
      if (host.xhsRequest) {
        $('#home-xhs-description').textContent = platform.platform === 'android'
          ? '保存单篇笔记的原图与视频，合成本地实况照片。'
          : '保存笔记原图与视频，批量下载主页，合成实况照片。';
      }
      $('#environment-detail').textContent = `${platformNames[platform.platform] || platform.platform} · v${platform.version || '0.2.0'}`;
      if (platform.platform === 'browser' || platform.platform === 'android' || platform.packaged === false) {
        $('#launch-at-login').disabled = true;
        $('#login-hint').textContent = platform.platform === 'android' ? '安卓端无需常驻，按需打开即可。' : platform.packaged === false ? '开机启动可在安装版客户端中设置。' : '开机启动可在桌面客户端中设置。';
      }
      if (platform.platform === 'win32' || platform.platform === 'android') $('#search-shortcut').textContent = 'Ctrl K';
      $('#home-shortcut').textContent = $('#search-shortcut').textContent;
      applyControls(); refreshIntegration(); setSaveStatus('设置已保存');
      if (host.checkForUpdates) {
        $('#current-version').textContent = `v${platform.version || '0.2.0'}`;
        $('#update-platform-hint').textContent = platform.platform === 'darwin' ? '下载校验后自动覆盖当前安装并重新打开。尚未公证，首次运行可能需要在系统设置中允许打开。' : platform.platform === 'android' ? '需确认系统安装；系统限制自动打开时，请点击安装器的“打开”。' : '下载校验后覆盖当前安装并自动打开，保留设置和右键菜单。';
        renderUpdate(update || { status: 'idle' });
        void refreshUpdateProxy();
      }
      await host.reportReady?.();
      document.body.dataset.initialized = 'true';
    } catch (error) { $('#platform-label').textContent = '设置读取失败'; setSaveStatus('读取失败', true); toast(error.message, true); }
    finally { document.body.inert = false; document.body.dataset.ready = 'true'; }
    if (document.body.dataset.initialized === 'true') void checkForStartupUpdate();
  }
  applyControls();
  init();
})();
