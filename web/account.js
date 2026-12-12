/* Shared browser, desktop and Android accounts. © 2026 Brclio · CC BY-NC-SA 4.0 */
(() => {
  'use strict';
  const host = window.BrclioHost;
  const nativeAccount = Boolean(window.brclio || window.AndroidBridge?.postMessage);
  const page = document.querySelector('[data-account-page]');
  const trigger = document.getElementById('account-button');
  if (!page && !trigger) return;
  const sessionPath = '/api/account/session';
  const unreadSessionPath = sessionPath + '?include=suggestionUnreadCount';
  const hasSuggestionBell = Boolean(document.getElementById('notification-button') && !window.AndroidBridge?.postMessage);
  const pageParams = new URLSearchParams(page ? location.search : '');
  const deviceId = pageParams.get('device') || '';
  const oauthError = pageParams.get('error');
  const deviceLinkStatus = pageParams.get('link_device');
  const providers = { google: 'Google', github: 'GitHub' };
  const state = { user: null, csrf: '', enabledProviders: [], passwordEnabled: false, tab: 'login', busy: false, oauthPending: false, cloud: null, cloudLoaded: false, cooldown: 0, deviceApproved: false, existingEmail: '' };
  let profileOwner = null;
  let profileDirty = false;
  let activeLink = null;
  let pendingUnlink = null;
  let passwordChoiceOwner = null;
  let passwordFormVersion = 0;
  const portableKeys = ['pathMode', 'quoteMode', 'separator', 'trailingSlash', 'joinWith'];
  const defaults = { pathMode: 'absolute', quoteMode: 'none', separator: 'native', trailingSlash: false, joinWith: 'newline' };
  const websiteViews = [
    { id: 'profile', label: '个人资料', meta: '昵称与账号', icon: '<circle cx="12" cy="8" r="3.25"/><path d="M5.5 20v-1.5a6.5 6.5 0 0 1 13 0V20"/>' },
    { id: 'security', label: '登录与安全', meta: '登录方式', icon: '<path d="M12 3 4.5 6v5c0 5 3.1 8.4 7.5 10 4.4-1.6 7.5-5 7.5-10V6Z"/><path d="m8.8 11.8 2.2 2.3 4.3-4.6"/>' },
    { id: 'membership', label: '会员与订单', meta: '查看会员状态', icon: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3 10h18M7 15h4"/>' },
    { id: 'preferences', label: '复制偏好', meta: '云端设置', icon: '<path d="M4 7h3m5 0h8M4 17h9m5 0h2"/><circle cx="9.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/>' },
  ];
  const views = page ? websiteViews : [
    { id: 'profile', label: '个人资料', icon: websiteViews[0].icon },
    { id: 'membership', label: 'Brclio 会员', icon: '<path d="m3 6 4.5 4L12 4l4.5 6L21 6l-2 11H5L3 6Zm3 14h12"/>' },
    { id: 'preferences', label: '云端同步', icon: '<path d="M7.5 18a5 5 0 1 1 .3-10 6.3 6.3 0 0 1 12 2 4 4 0 0 1-.8 8Z"/>' },
    { id: 'security', label: '账号与安全', icon: websiteViews[1].icon },
  ];
  const icon = (paths, css = '') => `<svg class="${css}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  function viewTab({ id, label, meta, icon: paths }) {
    return `<button class="account-view" type="button" role="tab" id="account-view-${id}" data-account-view="${id}"
      aria-controls="account-panel-${id}" aria-selected="${id === 'profile'}" tabindex="${id === 'profile' ? 0 : -1}"
      aria-labelledby="account-label-${id}" ${meta ? `aria-describedby="account-meta-${id}"` : ''}>
      ${icon(paths, 'account-view-icon')}
      <span class="account-view-label" id="account-label-${id}">${label}</span>
      ${meta ? `<small class="account-view-meta" id="account-meta-${id}">${meta}</small>` : id === 'membership' ? '<i id="account-membership-dot" aria-hidden="true" hidden></i>' : ''}
    </button>`;
  }
  function viewPanel(id, content) {
    return `<section class="account-view-panel" role="tabpanel" data-panel="${id}" id="account-panel-${id}" aria-labelledby="account-view-${id}" ${id === 'profile' ? '' : 'hidden'}>${content}</section>`;
  }

  const onboarding = `<p class="account-onboarding" id="account-oauth-onboarding" hidden></p>`;
  const memberPanel = `<details class="account-settings membership-panel" id="account-membership"></details>`;
  const profileForm = `
    <form class="account-form" id="account-profile-form" aria-labelledby="account-profile-title">
      <h3 class="account-form-title" id="account-profile-title">个人资料</h3>
      <div class="account-field"><label for="account-nickname">昵称</label><input class="account-input" id="account-nickname" name="nickname" autocomplete="nickname" maxlength="40" placeholder="你希望显示的名字（选填）"><small>最多 40 个字符。留空时显示你的账号。</small></div>
      <div class="account-field"><label for="account-edit-username">账号</label><input class="account-input" id="account-edit-username" name="username" autocomplete="username" minlength="3" maxlength="32" pattern="[\\p{L}\\p{N}][\\p{L}\\p{N}_.\\-]{2,31}" title="3–32 位字符，以文字或数字开头，可包含下划线、点或短横线" required autocapitalize="none" spellcheck="false"><small>3–32 位字符，以文字或数字开头，可含 _ . -；修改后使用新账号登录，邮箱保持不变。</small></div>
      <button class="account-button account-button-secondary" type="submit">保存个人资料</button>
    </form>`;
  const passwordForm = `
    <form class="account-form account-password-form" id="account-password-form" aria-labelledby="account-password-title">
      <h3 class="account-form-title" id="account-password-title">登录密码</h3>
      <p class="account-note" id="account-password-hint">设置密码后，可以使用账号或邮箱加密码登录。</p>
      <div class="account-field" id="account-current-password-field" hidden><label for="account-current-password">当前密码</label><input class="account-input" id="account-current-password" name="currentPassword" type="password" autocomplete="current-password" maxlength="128" disabled></div>
      <div class="account-field"><label for="account-new-password">新密码</label><input class="account-input" id="account-new-password" name="newPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" placeholder="8–128 位字符" required></div>
      <div class="account-field"><label for="account-confirm-password">确认新密码</label><input class="account-input" id="account-confirm-password" name="confirmPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" placeholder="再次输入新密码" required></div>
      <button class="account-button" id="account-save-password" type="submit">设置密码</button>
    </form>`;
  const providerSettings = `
    ${Object.entries(providers).map(([id, name]) => `<section id="account-${id}-link-settings" class="account-form account-password-form" aria-labelledby="account-${id}-link-title">
      <h3 class="account-form-title" id="account-${id}-link-title">${name} 登录</h3>
      <p class="account-note" id="account-${id}-link-status"></p>
      <button class="account-button account-button-secondary" id="account-link-${id}" type="button" hidden>关联 ${name}</button>
    </section>`).join('')}
    <div class="account-device" id="account-link-review" hidden>
      <p id="account-link-identity" role="status"></p>
      <button class="account-button" id="account-confirm-link" type="button" aria-describedby="account-link-identity" hidden>确认关联</button>
      <button class="account-cancel" id="account-cancel-link" type="button">取消关联</button>
    </div>`;
  const preferenceSettings = `
    <div class="account-sync-heading"><h3>我的复制偏好</h3><span class="account-cloud-state" id="account-cloud-state">尚未同步</span></div>
    <p class="account-note">保存在私有仓库的个人目录中。仅同步路径类型、引号、分隔符和多选格式；基准文件夹、文件路径及设备设置留在本机。</p>
    <div class="account-sync-actions" id="account-local-sync" hidden><button class="account-button" id="account-upload" type="button">上传本机偏好</button><button class="account-button account-button-secondary" id="account-apply" type="button">应用云端偏好</button></div>
    <form class="account-form account-cloud-form" id="account-cloud-form" hidden>
      <div class="account-field"><label for="account-pref-pathMode">路径类型</label><select class="account-select" id="account-pref-pathMode" name="pathMode"><option value="absolute">绝对路径</option><option value="relative">相对路径</option></select><small>相对路径的基准文件夹需在每台设备中单独设置。</small></div>
      <div class="account-field"><label for="account-pref-quoteMode">路径引号</label><select class="account-select" id="account-pref-quoteMode" name="quoteMode"><option value="none">不加引号</option><option value="double">双引号</option><option value="single">单引号</option><option value="auto">有空格时加双引号</option></select></div>
      <div class="account-field"><label for="account-pref-separator">路径分隔符</label><select class="account-select" id="account-pref-separator" name="separator"><option value="native">系统默认</option><option value="forward">正斜线 /</option><option value="backward">反斜线 \\</option></select></div>
      <div class="account-field"><label for="account-pref-joinWith">多选路径的连接方式</label><select class="account-select" id="account-pref-joinWith" name="joinWith"><option value="newline">每条路径一行</option><option value="space">用空格连接</option><option value="comma">用逗号连接</option></select></div>
      <label class="account-check"><input type="checkbox" id="account-pref-trailingSlash" name="trailingSlash">文件夹末尾保留分隔符</label>
      <button class="account-button" type="submit">保存云端偏好</button>
    </form>
    <p class="account-sync-time" id="account-sync-time"></p><div class="account-sync-actions"><button class="account-button account-button-secondary account-button-small" id="account-refresh" type="button">刷新账号与云端数据</button></div>`;

  const panels = !page && window.BrclioAccountPanels;
  const accountSections = page ? `
    <div class="account-view-nav" role="tablist" aria-label="账号中心分区">${views.map(viewTab).join('')}</div>
    ${viewPanel('profile', profileForm + onboarding)}
    ${viewPanel('security', passwordForm + `<div class="account-providers" ${deviceId ? 'hidden' : ''}><h3 class="account-form-title">第三方登录</h3>${providerSettings}</div>`)}
    ${viewPanel('membership', '<h3 class="account-form-title">会员套餐</h3>' + memberPanel)}
    ${viewPanel('preferences', preferenceSettings)}` : [
    viewPanel('profile', panels.profileForm + panels.providerSettings + onboarding),
    viewPanel('membership', memberPanel),
    viewPanel('preferences', panels.preferenceSettings),
    viewPanel('security', panels.passwordForm + panels.dangerZone),
  ].join('');

  const authTabs = `<div class="account-tabs" role="tablist" aria-label="登录或注册"><button type="button" role="tab" id="account-login-tab" aria-controls="account-login-panel" aria-selected="true" data-account-tab="login">登录</button><button type="button" role="tab" id="account-register-tab" aria-controls="account-register-panel" aria-selected="false" tabindex="-1" data-account-tab="register">注册新账号</button></div>`;
  const feedback = `
    <p class="account-message" id="account-message" role="status" aria-live="polite" hidden></p>
    <button class="account-existing-login" id="account-existing-login" type="button" hidden>去登录 →</button>
    <section class="account-device" id="account-device" hidden aria-labelledby="account-device-title"><strong id="account-device-title">登录 Brclio 方寸客户端</strong><p id="account-device-detail">请先登录账号，再确认将当前账号用于刚刚发起登录的客户端。</p><button class="account-button" id="account-device-approve" type="button" hidden>使用此账号登录客户端</button></section>`;
  const anonymous = `
    <div id="account-anonymous">
      ${page ? authTabs : ''}
      <section id="account-login-panel" role="tabpanel" aria-labelledby="account-login-tab"><form class="account-form" id="account-login-form">
        <div class="account-field"><label for="account-identifier">账号或邮箱</label><input class="account-input" id="account-identifier" name="username" autocomplete="username" placeholder="输入账号或邮箱地址" maxlength="254" required autocapitalize="none" spellcheck="false"></div>
        <div class="account-field"><label for="account-login-password">密码</label><input class="account-input" id="account-login-password" name="password" type="password" autocomplete="current-password" placeholder="输入你的密码" maxlength="128" required></div>
        <button class="account-button" type="submit">登录账号</button>
      </form></section>
      <section id="account-register-panel" role="tabpanel" aria-labelledby="account-register-tab" hidden><form class="account-form" id="account-register-form">
        <div class="account-field"><label for="account-username">账号</label><input class="account-input" id="account-username" name="username" autocomplete="username" placeholder="为自己起一个账号名" minlength="3" maxlength="32" pattern="[\\p{L}\\p{N}][\\p{L}\\p{N}_.\\-]{2,31}" title="3–32 位字符，以文字或数字开头，可包含下划线、点或短横线" required autocapitalize="none" spellcheck="false"><small>3–32 位字符，以文字或数字开头，可含 _ . -</small></div>
        <div class="account-field"><label for="account-email">邮箱</label><input class="account-input" id="account-email" name="email" type="email" autocomplete="email" placeholder="用来接收注册验证码" maxlength="254" required autocapitalize="none" spellcheck="false"></div>
        <div class="account-field"><label for="account-code">邮箱验证码</label><div class="account-code-row"><input class="account-input" id="account-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="6 位验证码" pattern="[0-9]{6}" maxlength="6" minlength="6" required><button class="account-button account-button-secondary account-button-small" id="account-send-code" type="button">获取验证码</button></div></div>
        <div class="account-field"><label for="account-register-password">设置密码</label><input class="account-input" id="account-register-password" name="password" type="password" autocomplete="new-password" placeholder="8–128 位字符" minlength="8" maxlength="128" required><small>建议使用不同于其他网站的密码。</small></div>
        <button class="account-button" type="submit">注册并登录</button>
      </form></section>
      <div class="account-divider" id="account-oauth-divider" hidden>或使用第三方账号</div>
      <button class="account-button account-provider" id="account-google" type="button" hidden disabled><span class="account-google-mark" aria-hidden="true">G</span><span>使用 Google 继续</span></button>
      <button class="account-button account-provider" id="account-github" type="button" hidden disabled>使用 GitHub 继续</button>
      <button class="account-cancel" id="account-cancel-oauth" type="button" hidden>取消浏览器登录</button>
      <p class="account-footnote">复制路径无需登录。登录后，可将复制格式偏好保存到你的专属用户目录，并在其他设备手动应用。</p>
    </div>`;
  const logout = `<button id="account-logout" type="button">${page ? '' : icon('<path d="M9 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4m7-13 5 5-5 5m5-5H9"/>')}退出登录</button>`;
  const identity = `<div class="account-profile"><span class="account-avatar" id="account-avatar" aria-hidden="true"></span><div class="account-identity"><strong id="account-profile-name"></strong><p id="account-profile-username" hidden></p><p id="account-profile-email"></p>
        ${page ? '' : '<span class="account-tier" id="account-tier">会员状态待核实</span>'}</div>${page ? logout : ''}</div>`;
  const signedIn = `<section id="account-signed-in" hidden aria-label="当前账号与云端偏好">${page ? identity : ''}${accountSections}</section>`;
  const choice = `
    <dialog class="account-dialog account-password-choice" id="account-password-choice" aria-labelledby="account-choice-title" aria-describedby="account-choice-detail">
      <h2 id="account-choice-title">修改密码后，保留设备登录吗？</h2>
      <p id="account-choice-detail">退出所有设备会同时退出当前设备。离线设备将在下次联网验证时退出。</p>
      <div class="account-choice-actions">
        <button type="button" class="account-button" value="keepAll">保留所有设备登录</button>
        <button type="button" class="account-button account-button-secondary" value="signOutAll">退出所有设备</button>
        <button type="button" class="account-button account-choice-cancel" value="cancel" autofocus>取消</button>
      </div>
    </dialog>`;
  const unlinkChoice = `
    <dialog class="account-dialog account-unlink-choice" id="account-unlink-choice" aria-labelledby="account-unlink-title" aria-describedby="account-unlink-detail">
      <h2 id="account-unlink-title">解除绑定</h2>
      <p id="account-unlink-detail"></p>
      <div class="account-choice-actions">
        <button type="button" class="account-button account-button-secondary" id="account-cancel-unlink" autofocus>取消</button>
        <button type="button" class="account-button" id="account-confirm-unlink">确认解除绑定</button>
      </div>
    </dialog>`;
  const root = document.createElement('div');
  root.className = 'account-root';
  root.innerHTML = page
    ? `<div class="account-heading"><h2 id="account-title">你的 Brclio 账号</h2></div>${feedback}${anonymous}${signedIn}${choice}`
    : `<aside class="account-rail" aria-label="账号导航">
        <div class="account-rail-guest"><img src="assets/icon.png" width="40" height="40" alt=""><strong>Brclio 方寸</strong></div>
        ${identity}
        <div id="account-auth-navigation">${authTabs}</div>
        <div class="account-view-nav" role="tablist" aria-label="账号中心分区" aria-orientation="vertical" hidden>${views.map(viewTab).join('')}</div>
        <div class="account-rail-footer" hidden>${logout}</div>
      </aside>
      <div class="account-main">
        <header class="account-heading"><h2 id="account-title">登录账号</h2>
          <button class="account-close" type="button" aria-label="关闭账号窗口">${icon('<path d="m6 6 12 12M18 6 6 18"/>')}</button>
        </header>
        <div class="account-scroll">${feedback}${anonymous}${signedIn}</div>
      </div>${choice}${unlinkChoice}`;
  let dialog;
  const profile = root.querySelector('.account-profile');
  if (page) {
    const heading = document.createElement('div');
    heading.className = 'account-workspace-heading';
    const intro = document.querySelector('.account-page-intro');
    if (intro) heading.append(intro);
    heading.append(profile);
    root.prepend(heading);
    page.replaceChildren(root);
  } else {
    dialog = document.createElement('dialog');
    dialog.id = 'account-dialog'; dialog.className = 'account-dialog'; dialog.setAttribute('aria-label', '你的 Brclio 账号');
    dialog.append(root); document.body.append(dialog);
    panels.bind(root);
    const narrowLayout = matchMedia('(max-width: 670px)');
    const orientTabs = () => root.querySelectorAll('[role="tablist"]').forEach(tabs => {
      tabs.setAttribute('aria-orientation', narrowLayout.matches ? 'horizontal' : 'vertical');
    });
    orientTabs();
    narrowLayout.addEventListener('change', orientTabs);
  }
  const $ = id => root.querySelector('#account-' + id);
  const passwordChoice = $('password-choice');
  function closePasswordChoice() {
    passwordFormVersion++;
    passwordChoiceOwner = null;
    if (passwordChoice.open) passwordChoice.close();
  }
  const viewTabs = [...root.querySelectorAll('[data-account-view]')];
  let selectedView = 'profile';
  let requestedView = null;
  function selectView(view) {
    const next = views.find(item => item.id === view);
    if (!next || $('view-' + view).hidden) return;
    const changed = selectedView !== view;
    selectedView = view;
    if (dialog && state.user) $('title').textContent = next.label;
    if (changed && dialog) {
      root.querySelector('.account-scroll').scrollTop = 0;
      if ($('message').dataset.error !== 'true') message();
    }
    for (const tab of viewTabs) {
      const id = tab.dataset.accountView;
      const selected = id === view;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      $('panel-' + id).hidden = !selected;
    }
    $('membership').open = view === 'membership';
  }
  for (const tab of viewTabs) {
    tab.addEventListener('click', () => selectView(tab.dataset.accountView));
    tab.addEventListener('keydown', event => {
      const available = viewTabs.filter(item => !item.hidden && !item.disabled);
      const index = available.indexOf(tab);
      if (index < 0) return;
      let next;
      switch (event.key) {
        case 'Home': next = 0; break;
        case 'End': next = available.length - 1; break;
        case 'ArrowUp':
        case 'ArrowLeft': next = (index - 1 + available.length) % available.length; break;
        case 'ArrowDown':
        case 'ArrowRight': next = (index + 1) % available.length; break;
        default: return;
      }
      event.preventDefault();
      selectView(available[next].dataset.accountView);
      available[next].focus();
    });
  }
  const localPreferences = () => window.BrclioPreferences;
  const portable = source => Object.fromEntries(portableKeys.filter(key => source?.[key] !== undefined).map(key => [key, source[key]]));
  const displayName = user => user?.nickname || user?.username || user?.email || 'Brclio 用户';
  const linkedProviders = () => Object.keys(providers).filter(provider => state.user?.providers?.includes(provider));
  const hasOtherLogin = provider => state.passwordEnabled || linkedProviders().some(id =>
    id !== provider && state.enabledProviders.includes(id));
  const providerNames = (ids, separator = ' 或 ') => ids.map(id => providers[id]).join(separator);

  async function request(path, method = 'GET', body, signal, options = {}) {
    let result;
    if (host?.accountRequest) {
      const input = { path, method, ...(body === undefined ? {} : { body }), ...(nativeAccount ? options : {}) };
      result = signal && !window.brclio && !window.AndroidBridge ? await host.accountRequest(input, signal) : await host.accountRequest(input);
    }
    else {
      const response = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000), headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(state.csrf && method !== 'GET' ? { 'X-CSRF-Token': state.csrf } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      try { result = await response.json(); } catch { throw new Error('账号服务暂不可用，请稍后重试。'); }
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('账号服务响应无效，请稍后重试。');
      if (!response.ok && window.BrclioMembershipContract?.purchaseError(path, result)) return { code: result.code, order: result.order };
      if (!response.ok) { const error = new Error(typeof result.error === 'string' ? result.error : result.error?.message || '操作未完成，请稍后重试。'); error.status = response.status; if (result.code === 'EMAIL_EXISTS') error.code = result.code; throw error; }
    }
    if (path !== sessionPath && path !== unreadSessionPath && result && Object.hasOwn(result, 'csrf')) state.csrf = typeof result.csrf === 'string' ? result.csrf : '';
    if (method !== 'GET') activeSessionRequest = null;
    return result;
  }
  function message(text = '', error = false) {
    state.existingEmail = '';
    $('message').textContent = text;
    $('message').hidden = !text;
    $('message').dataset.error = String(error);
  }
  const returnedOrder = pageParams.get('order');
  let memberBadge = false;
  const membership = !deviceId && !deviceLinkStatus && window.createBrclioMembership?.({
    panel: $('membership'), request, nativeAccount, refreshSession: () => refreshSession(false, {fresh: true}), isBusy: () => state.busy || Boolean(activeLink),
    onSessionMissing(owner) {
      if (state.user?.id !== owner) return;
      state.user = null; state.csrf = ''; state.cloud = null; state.cloudLoaded = false; sessionKnown = true;
      syncProfileFields(); render();
      void refreshSession(false, {fresh: true, preferLocalSession: true}).catch(() => {});
    },
    returnOrder: returnedOrder, openAccount: () => openAccount('membership'),
    onShow: () => selectView('membership'),
    onBadge(active, status, availability) {
      memberBadge = active;
      if (page) $('meta-membership').textContent = status;
      else {
        $('tier').textContent = active ? 'Pro 会员' : availability?.known ? '普通会员' : '会员状态待核实';
        $('tier').dataset.active = String(active);
        $('tier').title = status;
        $('membership-dot').hidden = !(availability?.pending || (availability?.known && !active));
      }
      if (trigger && state.user) trigger.querySelector('span').textContent = displayName(state.user) + (active ? ' · 会员' : '');
    },
  });
  $('membership').hidden = !membership;
  $('view-membership').hidden = !membership;
  function render(suggestionUnreadCount) {
    const signedIn = Boolean(state.user);
    if (membership) {
      membership.setUser(state.user?.id || null);
      if (signedIn && dialog) $('membership').open = selectedView === 'membership';
    }
    if (trigger) window.dispatchEvent(new CustomEvent('brclio:account-state', { detail: {
      userId: state.user?.id || null, known: sessionKnown, suggestionUnreadCount,
    } }));
    $('anonymous').hidden = signedIn;
    $('signed-in').hidden = !signedIn;
    profile.hidden = !signedIn;
    if (dialog) {
      root.querySelector('.account-rail-guest').hidden = signedIn;
      $('auth-navigation').hidden = signedIn;
      root.querySelector('.account-view-nav').hidden = !signedIn;
      root.querySelector('.account-rail-footer').hidden = !signedIn;
      $('title').textContent = signedIn ? views.find(item => item.id === selectedView).label :
        state.tab === 'login' ? '登录账号' : '注册新账号';
    }
    for (const tab of root.querySelectorAll('[data-account-tab]')) {
      const selected = tab.dataset.accountTab === state.tab;
      tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
    }
    $('login-panel').hidden = state.tab !== 'login'; $('register-panel').hidden = state.tab !== 'register';
    const accountButtons = [...root.querySelectorAll('button')].filter(button =>
      !button.closest('.membership-panel, .account-password-choice') && !button.hasAttribute('data-account-unavailable'));
    for (const button of accountButtons) {
      if (dialog && button.matches('.account-close, [data-account-view]')) {
        button.disabled = !button.matches('.account-close') && Boolean(activeLink);
      } else {
        button.disabled = state.busy;
      }
    }
    $('cancel-oauth').hidden = !state.oauthPending; $('cancel-oauth').disabled = false;
    for (const provider of Object.keys(providers)) {
      const enabled = state.enabledProviders.includes(provider);
      $(provider).hidden = !enabled;
      $(provider).disabled = state.busy || !enabled;
    }
    $('oauth-divider').hidden = !state.enabledProviders.length;
    $('send-code').disabled = state.busy || state.cooldown > 0;
    $('send-code').textContent = state.cooldown > 0 ? `${state.cooldown} 秒后重发` : '获取验证码';
    $('existing-login').hidden = signedIn || !state.existingEmail;
    root.setAttribute('aria-busy', String(state.busy));
    if (trigger) {
      trigger.querySelector('span').textContent = signedIn ? displayName(state.user) + (memberBadge ? ' · 会员' : '') : '登录 / 注册';
      trigger.setAttribute('aria-label', signedIn ? `打开账号：${displayName(state.user)}` : '登录或注册账号');
    }
    if (signedIn) {
      const name = displayName(state.user);
      $('profile-name').textContent = name; $('profile-email').textContent = state.user.email || '';
      $('profile-username').textContent = '账号：' + (state.user.username || '');
      $('profile-username').hidden = !state.user.nickname || state.user.nickname === state.user.username;
      $('avatar').textContent = Array.from(name)[0].toUpperCase();
      $('profile-name').title = state.user.username && name !== state.user.username ? name + ' · ' + state.user.username : name;
      $('profile-email').title = state.user.email || '';
      updateProfileButton();
      const linked = linkedProviders();
      for (const [id, name] of Object.entries(providers)) {
        const bound = linked.includes(id);
        const enabled = state.enabledProviders.includes(id);
        $(id + '-link-settings').hidden = Boolean(deviceId);
        if (dialog) $(id + '-linked').hidden = !bound;
        $('link-' + id).hidden = bound || !enabled || (Boolean(host) && !host.accountLinkOAuth);
        $(id + '-link-status').textContent = (bound ? '已关联' : '未关联') +
          (!enabled ? ` · ${name} 登录暂不可用。` : bound ? ` · 可使用 ${name} 登录此账号。` :
            host && !host.accountLinkOAuth ? ' · 请在网页「登录与安全」中关联。' : ` · 关联后可使用 ${name} 登录此账号。`);
        if (dialog) {
          const unlink = $('unlink-' + id);
          unlink.hidden = !bound;
          unlink.disabled = state.busy || Boolean(activeLink) || !state.providerUnlinkEnabled || !hasOtherLogin(id);
          if (bound && !hasOtherLogin(id)) {
            $(id + '-link-status').textContent = '这是当前唯一的登录方式。先设置密码或关联另一种登录方式，即可解绑。';
          } else if (bound && !state.providerUnlinkEnabled) {
            $(id + '-link-status').textContent += ' 当前账号服务暂不支持解绑。';
          }
        }
      }
      $('link-review').hidden = !activeLink;
      if (activeLink) {
        const name = providers[activeLink.provider];
        $('link-identity').textContent = activeLink.email
          ? `将 ${name} 账号 ${activeLink.email} 关联到当前 Brclio 账号 ${state.user.email}？`
          : `请在系统浏览器中授权 ${name}，然后返回这里确认关联。`;
        $('confirm-link').hidden = !activeLink.email;
        $('confirm-link').disabled = state.busy;
        $('cancel-link').disabled = Boolean(activeLink.confirming);
      }
      $('oauth-onboarding').hidden = state.passwordEnabled || !linked.length;
      const onboardingHint = page ? '如需使用密码登录，请前往「登录与安全」设置密码。' : '可在「账号与安全」中设置登录密码。';
      $('oauth-onboarding').textContent = `已关联 ${providerNames(linked, ' 和 ')}。${onboardingHint}`;
      $('current-password-field').hidden = !state.passwordEnabled;
      for (const input of root.querySelectorAll('#account-profile-form input, #account-password-form input')) input.disabled = state.busy;
      $('current-password').required = state.passwordEnabled;
      $('current-password').disabled = state.busy || !state.passwordEnabled;
      const available = linked.filter(provider => state.enabledProviders.includes(provider));
      $('password-hint').textContent = (state.passwordEnabled ? '已设置 · 可使用账号或邮箱加密码登录。修改密码需要验证当前密码。' : '未设置 · 设置后可使用账号或邮箱加密码登录。') + (available.length ? `你也可以使用 ${providerNames(available)} 登录。` : '');
      $('save-password').textContent = state.passwordEnabled ? '修改密码' : '设置密码';
      const local = Boolean(localPreferences());
      $('local-sync').hidden = !local; $('cloud-form').hidden = local;
      const hasCloudPreferences = Object.keys(portable(state.cloud?.preferences)).length > 0;
      $('apply').disabled = state.busy || !hasCloudPreferences;
      $('cloud-state').textContent = !state.cloudLoaded ? '尚未读取' : hasCloudPreferences ? '已保存到账号' : '尚无云端偏好';
      if (dialog) $('cloud-state').dataset.saved = String(hasCloudPreferences);
      if (page) {
        $('meta-security').textContent = state.passwordEnabled ? '已设置密码' : linked.length ? '已关联 ' + providerNames(linked, '、') : '尚未设置密码';
        $('meta-preferences').textContent = $('cloud-state').textContent;
      }
      const updated = hasCloudPreferences ? state.cloud?.updatedAt : null;
      const date = updated ? new Date(updated) : null;
      $('sync-time').textContent = date && !Number.isNaN(date.getTime()) ? `云端保存时间：${date.toLocaleString('zh-CN')}` : state.cloudLoaded ? '点击保存或上传，将偏好带到其他设备。' : '';
      // Keep the membership controller's own button availability when an identity review ends.
      $('membership').inert = Boolean(activeLink?.email);
      if (activeLink?.email) {
        for (const button of accountButtons) {
          if (button !== $('confirm-link') && button !== $('cancel-link') && !button.matches('.account-close')) button.disabled = true;
        }
      }
    }
    $('device').hidden = !deviceId;
    $('device-approve').hidden = !signedIn || state.deviceApproved;
    if (state.deviceApproved) $('device-detail').textContent = '已确认客户端登录。请返回 Brclio 方寸客户端，你现在可以关闭此页面。';
    else if (signedIn) $('device-detail').textContent = `将使用 ${displayName(state.user)} 登录刚刚发起请求的 Brclio 方寸客户端。`;
    if (membership) membership.render();
  }
  async function run(action) {
    if (state.busy) return;
    state.busy = true; render(); message();
    try { await action(); }
    catch (error) {
      if (state.user) { try { await refreshSession(false); } catch {} }
      message(error?.message || '操作未完成，请重试。', true);
      if (!state.user && (error?.code === 'EMAIL_EXISTS' || error?.message?.startsWith('该邮箱已注册'))) state.existingEmail = $('email').value.trim();
    }
    finally { state.busy = false; render(); }
  }
  function setCloudFields() {
    const preferences = { ...defaults, ...portable(state.cloud?.preferences) };
    for (const key of portableKeys) {
      const input = $('pref-' + key);
      if (key === 'trailingSlash') input.checked = preferences[key]; else input.value = preferences[key];
    }
  }
  function clearPasswordFields() {
    for (const id of ['current-password', 'new-password', 'confirm-password']) $(id).value = '';
    $('confirm-password').setCustomValidity('');
    if (dialog) panels.resetPasswordVisibility(root);
  }
  function syncProfileFields(force = false) {
    const owner = state.user?.id || null;
    const changed = owner !== profileOwner;
    if (changed) {
      closePasswordChoice();
      closeUnlinkChoice();
      if (activeLink && activeLink.userId !== owner) cancelLink();
      clearPasswordFields();
      profileDirty = false;
      profileOwner = owner;
      selectView(owner && requestedView ? requestedView : 'profile');
      if (owner) requestedView = null;
    }
    if (force || changed || !profileDirty) {
      $('nickname').value = state.user?.nickname || '';
      $('edit-username').value = state.user?.username || '';
      profileDirty = false;
    }
  }
  async function loadCloud() {
    const expectedId = state.user?.id;
    if (!expectedId) throw new Error('请先登录账号。');
    const cloud = await request('/api/account/data');
    if (state.user?.id !== expectedId || cloud.userId !== expectedId) {
      state.cloud = null; state.cloudLoaded = false;
      throw new Error('账号状态已变化，请确认当前账号后重试。');
    }
    state.cloud = cloud; state.cloudLoaded = true; setCloudFields();
  }
  let latestSessionRequest, activeSessionRequest, initialSession, latestUnreadRequest;
  let sessionKnown = false;
  const unreadInterval = 30 * 60 * 1000;
  let lastUnreadAttempt = null, inboxRevision = 0;
  window.addEventListener('brclio:suggestion-inbox-updated', () => { inboxRevision++; });
  const webSessionSignal = 'brclio.account.verified-user';
  if (!window.brclio && !window.AndroidBridge) {
    window.addEventListener('storage', event => {
      if (event.key === webSessionSignal) window.dispatchEvent(new CustomEvent('brclio:external-account-change', {
        detail: { userId: event.newValue || null },
      }));
    });
  }
  async function refreshSession(load = true, {fresh = false, includeSuggestionUnreadCount = false, preferLocalSession = false} = {}) {
    if (fresh || includeSuggestionUnreadCount) activeSessionRequest = null;
    if (includeSuggestionUnreadCount) {
      // A request started before a login or cookie change cannot verify the new identity.
      sessionKnown = false;
    }
    if (!activeSessionRequest) {
      const now = Date.now();
      const due = lastUnreadAttempt === null || now - lastUnreadAttempt >= unreadInterval || now < lastUnreadAttempt;
      const include = hasSuggestionBell && (includeSuggestionUnreadCount || (due && (!sessionKnown || state.user)));
      if (include) lastUnreadAttempt = now;
      const options = preferLocalSession ? { preferLocalSession: true } : {};
      activeSessionRequest = latestSessionRequest = {inboxRevision, include, preferLocalSession,
        response: request(include ? unreadSessionPath : sessionPath, 'GET', undefined, undefined, options)};
      if (include) latestUnreadRequest = activeSessionRequest;
    }
    let pending = activeSessionRequest, session, unreadResponse;
    try {
      for (;;) {
        try {
          session = await pending.response;
          if (pending === latestUnreadRequest) unreadResponse = {request: pending, session};
        } catch (error) {
          if (pending === latestUnreadRequest) latestUnreadRequest = null;
          if (pending === latestSessionRequest) throw error;
        }
        if (pending === latestSessionRequest) break;
        pending = latestSessionRequest;
      }
    } finally {
      if (activeSessionRequest === pending) activeSessionRequest = null;
    }
    if (Object.hasOwn(session, 'csrf')) state.csrf = typeof session.csrf === 'string' ? session.csrf : '';
    const previousId = state.user?.id;
    state.user = session.user || null;
    sessionKnown = true;
    const userId = state.user?.id || null;
    // A fresh foreground check may finish before the counted request it superseded.
    // Remember the first verified owner during that request and discard it on another switch.
    if (latestUnreadRequest) {
      if (latestUnreadRequest.verifiedOwner === undefined) latestUnreadRequest.verifiedOwner = userId;
      else if (latestUnreadRequest.verifiedOwner !== userId) latestUnreadRequest = null;
    }
    if (state.user?.id !== previousId && !pending.include && !latestUnreadRequest) lastUnreadAttempt = null;
    if (!window.brclio && !window.AndroidBridge) {
      try { localStorage.setItem(webSessionSignal, state.user?.id || ''); } catch { /* Restricted origin. */ }
    }
    state.enabledProviders = Object.keys(providers).filter(provider =>
      session[provider + 'Enabled'] && (!host || host.accountOAuth || (provider === 'google' && host.accountGoogle)));
    state.passwordEnabled = Boolean(session.passwordEnabled);
    state.providerUnlinkEnabled = session.providerUnlinkEnabled === true;
    syncProfileFields();
    if (!state.user || state.user.id !== previousId) { state.cloud = null; state.cloudLoaded = false; setCloudFields(); }
    let count, refreshUnread = false;
    if (unreadResponse && unreadResponse.request === latestUnreadRequest) {
      if ((unreadResponse.session.user?.id || null) !== userId) lastUnreadAttempt = null;
      else if (latestUnreadRequest.inboxRevision === inboxRevision || state.user?.id !== previousId) {
        count = unreadResponse.session.suggestionUnreadCount;
        refreshUnread = Boolean(userId && latestUnreadRequest.preferLocalSession && !Number.isSafeInteger(count));
      }
      latestUnreadRequest = null;
    }
    render(count);
    if (refreshUnread) {
      // Signed account summaries have no inbox count. Render offline rights first, then update the bell.
      void refreshSession(false, {includeSuggestionUnreadCount: true}).catch(() => {});
    }
    if (state.user && load) { await loadCloud(); render(); }
    return session;
  }
  async function ensureCurrentUser() {
    const expectedId = state.user?.id;
    const session = await refreshSession(false, {fresh: true});
    if (!expectedId || state.user?.id !== expectedId) {
      if (state.user) await loadCloud();
      throw new Error('账号状态已变化，请确认当前账号后重试。');
    }
    return session;
  }
  function showLinkResult() {
    const linked = pageParams.get('linked');
    const linkError = Object.keys(providers).find(id => oauthError === id + '_link');
    if (Object.hasOwn(providers, linked) && linkedProviders().includes(linked)) {
      selectView('security');
      message(`已关联 ${providers[linked]}，可使用它登录当前 Brclio 账号。`);
    } else if (linkError) {
      if (state.user) selectView('security');
      message(`${providers[linkError]} 关联未完成。请确认当前 Brclio 账号，重新授权并选择尚未关联其他 Brclio 账号的第三方账号。`, true);
    } else return false;
    return true;
  }
  async function afterSignIn() {
    $('login-password').value = ''; $('register-password').value = ''; $('code').value = '';
    await refreshSession(true, {includeSuggestionUnreadCount: true});
    if (page && showLinkResult()) return;
    if (oauthError === 'google_email_proof' && !deviceId && !$('link-google').hidden) {
      selectView('security');
      message('登录成功。请在「登录与安全」中选择「关联 Google」。');
    } else message(deviceId ? '登录成功，请确认下方的客户端登录。' : '登录成功。');
  }
  function updateProfileButton() {
    if (!dialog || !state.user) return;
    const edited = $('nickname').value.trim() !== (state.user.nickname || '') ||
      $('edit-username').value.trim() !== (state.user.username || '');
    $('save-profile').disabled = !edited || state.busy || Boolean(activeLink?.email);
  }
  for (const id of ['nickname', 'edit-username']) $(id).addEventListener('input', () => {
    profileDirty = true;
    updateProfileButton();
  });
  for (const id of ['new-password', 'confirm-password']) $(id).addEventListener('input', () => $('confirm-password').setCustomValidity(''));
  $('profile-form').addEventListener('submit', event => { event.preventDefault(); void run(async () => {
    await ensureCurrentUser();
    const userId = state.user.id;
    const result = await request('/api/account/profile', 'PUT', { nickname: $('nickname').value.trim(), username: $('edit-username').value.trim() });
    if (result.user?.id !== userId) throw new Error('账号状态已变化，请确认当前账号后重试。');
    await refreshSession(false, {fresh: true});
    if (state.user?.id !== userId) throw new Error('账号状态已变化，请确认当前账号后重试。');
    syncProfileFields(true);
    message('个人资料已更新。下次可使用新账号或邮箱登录。');
  }); });
  async function savePassword(owner, policy) {
    try {
      const path = policy ? '/api/account/password/devices' : '/api/account/password';
      const result = await request(path, 'POST', { newPassword: $('new-password').value,
        ...(policy ? { currentPassword: $('current-password').value, sessionPolicy: policy, expectedUserId: owner } : {}) });
      if (policy && (result.ok !== true || result.sessionPolicy !== policy || (result.signedOutAll === true) !== (policy === 'signOutAll'))) {
        throw new Error('未能确认设备登录状态，请刷新账号后查看。');
      }
      if (policy === 'signOutAll') {
        if (state.user && state.user.id !== owner) throw new Error('账号状态已变化，请确认当前账号。');
        state.user = null; state.cloud = null; state.cloudLoaded = false; state.csrf = ''; state.tab = 'login'; sessionKnown = true;
        syncProfileFields(); render();
        await refreshSession(false, {fresh: true}).catch(() => {});
        message('密码已修改，所有设备均已退出登录。');
        if (!state.user) $('identifier').focus();
        return;
      }
      await refreshSession(false, {fresh: true});
      if (state.user?.id !== owner) throw new Error('账号状态已变化，请确认当前账号后重试。');
      message(policy ? '密码已修改。所有设备已保留登录。' : '密码已设置。现在可以使用账号或邮箱加密码登录。');
    } finally { clearPasswordFields(); }
  }
  const unsupportedPolicy = '当前账号服务暂不支持选择设备登录状态，请稍后再修改密码。';
  $('password-form').addEventListener('submit', event => {
    event.preventDefault();
    if ($('new-password').value !== $('confirm-password').value) {
      $('confirm-password').setCustomValidity('两次输入的新密码不一致。'); $('confirm-password').reportValidity(); return;
    }
    const formVersion = passwordFormVersion;
    void run(async () => {
      const session = await ensureCurrentUser();
      if (passwordFormVersion !== formVersion || (dialog && !dialog.open)) return;
      if (!state.passwordEnabled) return savePassword(state.user.id);
      if (session.passwordSessionPolicies !== true) throw new Error(unsupportedPolicy);
      passwordChoiceOwner = state.user.id;
      passwordChoice.showModal();
    });
  });
  passwordChoice.addEventListener('cancel', event => {
    event.preventDefault(); closePasswordChoice(); $('save-password').focus();
  });
  passwordChoice.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || !passwordChoice.open) return;
    const owner = passwordChoiceOwner, policy = button.value;
    closePasswordChoice();
    $('save-password').focus();
    if (policy === 'cancel') return;
    const formVersion = passwordFormVersion;
    void run(async () => {
      const session = await ensureCurrentUser();
      if (state.user?.id !== owner || !state.passwordEnabled) throw new Error('账号状态已变化，请确认当前账号后重试。');
      if (passwordFormVersion !== formVersion || (dialog && !dialog.open)) return;
      if (session.passwordSessionPolicies !== true) throw new Error(unsupportedPolicy);
      await savePassword(owner, policy);
    });
  });
  window.addEventListener('pagehide', closePasswordChoice);
  $('existing-login').addEventListener('click', () => {
    const email = state.existingEmail;
    state.tab = 'login'; $('identifier').value = email; $('login-password').value = ''; $('register-password').value = ''; $('code').value = '';
    const alternative = state.enabledProviders.length ? `，也可以使用已关联的 ${providerNames(state.enabledProviders)} 账号` : '';
    message(`此邮箱已有账号，请使用密码登录${alternative}。`); render(); $('login-password').focus();
  });
  for (const tab of root.querySelectorAll('[data-account-tab]')) {
    tab.addEventListener('click', () => { if (!state.busy) { state.tab = tab.dataset.accountTab; render(); message(); } });
    tab.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', ...(dialog ? ['ArrowUp', 'ArrowDown'] : [])].includes(event.key) || state.busy) return;
      event.preventDefault(); state.tab = event.key === 'Home' ? 'login' : event.key === 'End' ? 'register' : state.tab === 'login' ? 'register' : 'login';
      render(); $(state.tab + '-tab').focus(); message();
    });
  }
  $('login-form').addEventListener('submit', event => {
    event.preventDefault(); void run(async () => { await request('/api/account/login', 'POST', { identifier: $('identifier').value.trim(), password: $('login-password').value }); await afterSignIn(); });
  });
  $('register-form').addEventListener('submit', event => {
    event.preventDefault(); void run(async () => { await request('/api/account/register', 'POST', { username: $('username').value.trim(), email: $('email').value.trim(), code: $('code').value.trim(), password: $('register-password').value }); await afterSignIn(); });
  });
  $('send-code').addEventListener('click', () => {
    if (!$('email').reportValidity()) return;
    void run(async () => {
      const result = await request('/api/account/code', 'POST', { email: $('email').value.trim() });
      message(result.message || '若该邮箱可以注册，验证码已发送，请查看收件箱或垃圾邮件文件夹。'); state.cooldown = 60;
      const timer = setInterval(() => { state.cooldown = Math.max(0, state.cooldown - 1); render(); if (!state.cooldown) clearInterval(timer); }, 1000);
      $('code').focus();
    });
  });
  for (const provider of Object.keys(providers)) {
    $(provider).addEventListener('click', () => { void run(async () => {
      if (!host) {
        location.assign(`/api/account/${provider}/start` + (deviceId ? '?device=' + encodeURIComponent(deviceId) : ''));
        return;
      }
      state.oauthPending = true; render(); message(`请在系统浏览器中完成 ${providers[provider]} 登录，完成后回到这里。`);
      try {
        const result = host.accountOAuth ? await host.accountOAuth(provider) : await host.accountGoogle();
        if (!result?.redirecting) await afterSignIn();
      } finally { state.oauthPending = false; }
    }); });
  }
  $('cancel-oauth').addEventListener('click', () => {
    if (host?.accountCancelOAuth) void host.accountCancelOAuth();
    else void host?.accountCancelGoogle?.();
  });
  function cancelLink() {
    const link = activeLink;
    activeLink = null;
    if (link?.nativeStarted) Promise.resolve(host.accountCancelOAuth?.()).catch(() => {});
  }
  for (const [provider, name] of Object.entries(providers)) {
    $('link-' + provider).addEventListener('click', () => { void run(async () => {
      if (activeLink || !state.user || deviceId) return;
      const link = { provider, userId: state.user.id };
      activeLink = link;
      try {
        await ensureCurrentUser();
        if (activeLink !== link) return;
        if (!state.enabledProviders.includes(provider) || linkedProviders().includes(provider)) return;
        if (!host) {
          location.assign(`/api/account/${provider}/start?` + new URLSearchParams({link: '1', expectedUserId: link.userId}));
          return;
        }
        if (!host.accountLinkOAuth) throw new Error('请在网页「登录与安全」中关联此登录方式。');
        link.nativeStarted = true;
        render();
        const result = await host.accountLinkOAuth(provider, link.userId);
        if (activeLink !== link || result?.redirecting) return;
        if (!result?.linkReady || result.provider !== provider || typeof result.email !== 'string' || !result.email) throw new Error(`${name} 授权未完成，请重新关联。`);
        await ensureCurrentUser();
        if (activeLink !== link) return;
        link.email = result.email;
        message('请核对下方的第三方账号并确认关联。');
        requestAnimationFrame(() => { if (activeLink === link) $('confirm-link').focus(); });
      } catch (error) {
        if (activeLink === link || state.user?.id !== link.userId) throw error;
      } finally {
        if (activeLink === link && !link.email) cancelLink();
      }
    }); });
  }
  $('cancel-link').addEventListener('click', () => {
    if (!activeLink || activeLink.confirming) return;
    cancelLink(); render(); message('已取消关联。');
  });
  $('confirm-link').addEventListener('click', () => { void run(async () => {
    const link = activeLink;
    if (!link?.email) return;
    link.confirming = true;
    render();
    try {
      await ensureCurrentUser();
      if (activeLink !== link || state.user?.id !== link.userId) throw new Error('账号状态已变化，请重新发起关联。');
      const result = await host.accountConfirmLinkOAuth(link.provider, link.userId);
      if (!result?.ok || result.user?.id !== link.userId) throw new Error('无法确认关联结果，请刷新账号后查看。');
      await refreshSession(false, {fresh: true});
      if (state.user?.id !== link.userId || !linkedProviders().includes(link.provider)) throw new Error('无法确认关联结果，请刷新账号后查看。');
      activeLink = null;
      message(`已关联 ${providers[link.provider]}，可使用它登录当前 Brclio 账号。`);
    } finally {
      if (activeLink === link) cancelLink();
    }
  }); });
  function closeUnlinkChoice() {
    pendingUnlink = null;
    if (dialog && $('unlink-choice').open) $('unlink-choice').close();
  }
  if (dialog) {
    for (const [provider, name] of Object.entries(providers)) {
      $('unlink-' + provider).addEventListener('click', () => {
        if (!state.user || !state.providerUnlinkEnabled || !linkedProviders().includes(provider) || !hasOtherLogin(provider)) return;
        pendingUnlink = { provider, owner: state.user.id };
        $('unlink-title').textContent = `解除 ${name} 绑定？`;
        $('unlink-detail').textContent = `解除后，${name} 将无法登录当前 Brclio 账号（${state.user.email || displayName(state.user)}）。你仍可使用其他已设置的方式登录，也可以稍后重新关联。`;
        $('unlink-choice').showModal();
      });
    }
    $('cancel-unlink').addEventListener('click', closeUnlinkChoice);
    $('unlink-choice').addEventListener('cancel', event => {
      event.preventDefault();
      if (!state.busy) closeUnlinkChoice();
    });
    $('confirm-unlink').addEventListener('click', () => { void run(async () => {
      const intent = pendingUnlink;
      if (!intent) return;
      const {provider, owner} = intent;
      try {
        await ensureCurrentUser();
        if (state.user?.id !== owner || intent !== pendingUnlink || !dialog.open) return;
        if (!state.providerUnlinkEnabled) throw new Error('当前账号服务暂不支持解绑。');
        if (!hasOtherLogin(provider)) throw new Error('请先设置密码或关联另一种登录方式。');
        const result = await request('/api/account/oauth/unlink', 'POST', {provider, expectedUserId: owner, confirmed: true});
        if (result?.ok !== true || result.user?.id !== owner) throw new Error('未能确认解绑结果，请刷新账号后查看。');
        await refreshSession(false, {fresh: true});
        if (state.user?.id !== owner || linkedProviders().includes(provider)) throw new Error('未能确认解绑结果，请刷新账号后查看。');
        message(`已解除 ${providers[provider]} 绑定。`);
      } finally {
        closeUnlinkChoice();
        requestAnimationFrame(() => {
          if (dialog.open && state.user?.id === owner && selectedView === 'profile') {
            const target = $(linkedProviders().includes(provider) ? 'unlink-' + provider : 'link-' + provider);
            (target.hidden || target.disabled ? $('view-profile') : target).focus();
          }
        });
      }
    }); });
    window.addEventListener('pagehide', closeUnlinkChoice);
  }
  $('logout').addEventListener('click', () => { void run(async () => {
    const native = Boolean(window.brclio || window.AndroidBridge);
    if (!native) await ensureCurrentUser();
    if (membership) membership.leave();
    try {
      await request('/api/account/logout', 'POST', {}); state.user = null; state.cloud = null; state.cloudLoaded = false;
    } finally { if (membership) membership.enter(); }
    if (native) {
      sessionKnown = true; state.csrf = ''; render();
      void refreshSession(false, {fresh: true}).catch(() => {});
    } else await refreshSession(false, {fresh: true});
    message('已退出登录。');
  }); });
  $('refresh').addEventListener('click', () => { void run(async () => { await refreshSession(); message('账号与云端偏好已刷新。'); }); });
  $('upload').addEventListener('click', () => { void run(async () => {
    await ensureCurrentUser();
    if (!state.cloudLoaded) await loadCloud();
    const preferences = portable(await localPreferences().read());
    state.cloud = await request('/api/account/data', 'PUT', { preferences, ...(Number.isSafeInteger(state.cloud?.revision) ? { revision: state.cloud.revision } : {}) }); state.cloudLoaded = true;
    if (!state.cloud?.preferences) await loadCloud();
    message('本机的复制格式已保存到你的账号。');
  }); });
  $('apply').addEventListener('click', () => { void run(async () => {
    await ensureCurrentUser();
    await loadCloud();
    if (!Object.keys(portable(state.cloud?.preferences)).length) throw new Error('账号中还没有复制偏好，请先在任一设备上传。');
    await localPreferences().apply(portable(state.cloud.preferences)); message('已应用云端偏好，之后复制将使用这些格式。');
  }); });
  $('cloud-form').addEventListener('submit', event => { event.preventDefault(); void run(async () => {
    await ensureCurrentUser();
    if (!state.cloudLoaded) await loadCloud();
    const preferences = Object.fromEntries(portableKeys.map(key => [key, key === 'trailingSlash' ? $('pref-' + key).checked : $('pref-' + key).value]));
    state.cloud = await request('/api/account/data', 'PUT', { preferences, ...(Number.isSafeInteger(state.cloud?.revision) ? { revision: state.cloud.revision } : {}) }); state.cloudLoaded = true;
    if (!state.cloud?.preferences) await loadCloud();
    message('云端偏好已保存。在客户端登录后，可以手动应用。');
  }); });
  $('device-approve').addEventListener('click', () => { void run(async () => {
    await ensureCurrentUser();
    await request('/api/account/device/approve', 'POST', { id: deviceId }); state.deviceApproved = true; message('客户端登录已确认。');
  }); });
  function openAccount(view = 'profile') {
    if (!dialog) return;
    if (!activeLink && !passwordChoice.open && !pendingUnlink) {
      const target = views.find(item => item.id === view && !$('view-' + item.id).hidden)?.id || 'profile';
      requestedView = state.user ? null : target;
      selectView(target);
    }
    if (!dialog.open) {
      dialog.showModal();
      if (state.user) $('view-' + selectedView).focus();
      else $(state.tab === 'register' ? 'username' : 'identifier').focus();
    }
    void run(async () => { await refreshSession(); });
  }
  if (dialog) {
    window.BrclioAccountSession = {
      open: openAccount,
      refresh: options => refreshSession(false, options),
      ready: () => initialSession || refreshSession(false, {preferLocalSession: nativeAccount}),
      currentUserId: () => sessionKnown ? state.user?.id || null : undefined,
    };
    trigger.addEventListener('click', () => openAccount());
    root.querySelector('.account-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => { if (event.target === dialog) { const bounds = dialog.getBoundingClientRect(); if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close(); } });
    dialog.addEventListener('close', () => {
      requestedView = null;
      closePasswordChoice();
      closeUnlinkChoice();
      if (activeLink && !activeLink.confirming) cancelLink();
      $('login-password').value = ''; $('register-password').value = ''; clearPasswordFields(); render();
    });
  }
  render();
  if (membership) {
    window.addEventListener('pagehide', () => membership.leave());
    window.addEventListener('pageshow', event => {
      if (event.persisted) { membership.enter(); void refreshSession(false).catch(() => {}); }
    });
  }
  if (page && ['ready', 'error'].includes(deviceLinkStatus)) {
    $('anonymous').hidden = true; $('device').hidden = true;
    $('title').textContent = '关联客户端登录方式';
    const ready = deviceLinkStatus === 'ready';
    message(ready ? '第三方授权已完成。请返回发起关联的 Brclio 方寸客户端，核对账号后点击「确认关联」。' :
      '第三方授权未完成。请返回 Brclio 方寸客户端取消本次关联，然后重新发起。', !ready);
  } else if (page) void run(async () => {
    await refreshSession();
    if (!state.user && window.BrclioMembershipContract?.validOrderId(returnedOrder)) {
      message('请登录下单时使用的 Brclio 账号查询本单权益，也可以返回原客户端查看。');
    }
    if (showLinkResult()) return;
    if (oauthError === 'google_email_proof') {
      if (state.user && !deviceId && !$('link-google').hidden) selectView('security');
      const signIn = state.user ? '' : '新用户请在「注册新账号」用该邮箱接收验证码。已有账号请先用原来的方式登录。';
      const link = deviceId ? '请先在本页确认客户端登录，再打开网页「登录与安全」选择「关联 Google」。' : '请在网页「登录与安全」选择「关联 Google」。';
      message(`此 Google 账号使用的邮箱需要验证归属。${signIn}${link}`, true);
    } else if (Object.hasOwn(providers, oauthError)) message(`${providers[oauthError]} 登录未完成，请重试或使用账号和密码登录。`, true);
  });
  else if (window.brclio || window.AndroidBridge || location.protocol === 'https:') {
    initialSession = refreshSession(false, {preferLocalSession: nativeAccount}).finally(() => { initialSession = null; });
    void initialSession.catch(() => {});
  }
})();
