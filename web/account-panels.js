/* Signed-in client account panels. © 2026 Brclio · CC BY-NC-SA 4.0 */
(() => {
  'use strict';

  const paths = {
    cloud: '<path d="M20 16.6A4.5 4.5 0 0 0 17.4 8a6.5 6.5 0 0 0-12.5 2A4 4 0 0 0 6 18h11a4.5 4.5 0 0 0 3-1.4Z"/>',
    upload: '<path d="M7 17H6a4.5 4.5 0 0 1-.8-8.9A6.5 6.5 0 0 1 17.7 7a5 5 0 0 1 .3 10h-1"/><path d="M12 21V11m-3.5 3.5L12 11l3.5 3.5"/>',
    download: '<path d="M7 17H6a4.5 4.5 0 0 1-.8-8.9A6.5 6.5 0 0 1 17.7 7a5 5 0 0 1 .3 10h-1"/><path d="M12 11v10m-3.5-3.5L12 21l3.5-3.5"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 7a7 7 0 0 1 11.5-1L20 9M4 15l2.4 3A7 7 0 0 0 18 17"/>',
    eye: '<path d="M2.5 12s3.4-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.4 6.5-9.5 6.5S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.75"/>',
    eyeOff: '<path d="m3 3 18 18M10.7 5.6l1.3-.1c6.1 0 9.5 6.5 9.5 6.5a18 18 0 0 1-3 3.8M6.1 6.4A19 19 0 0 0 2.5 12s3.4 6.5 9.5 6.5c1.4 0 2.7-.3 3.9-.9M10.1 10.1a2.7 2.7 0 0 0 3.8 3.8"/>',
    github: '<path fill="currentColor" stroke="none" d="M12 .8a11.3 11.3 0 0 0-3.6 22c.56.1.77-.24.77-.54v-2.14c-3.14.68-3.8-1.33-3.8-1.33-.51-1.3-1.26-1.65-1.26-1.65-1.02-.7.08-.69.08-.69 1.14.08 1.74 1.18 1.74 1.18 1 1.73 2.64 1.23 3.28.94.11-.74.4-1.23.72-1.52-2.51-.29-5.15-1.25-5.15-5.59 0-1.23.44-2.24 1.16-3.03-.12-.28-.5-1.43.11-2.99 0 0 .96-.3 3.12 1.16a10.8 10.8 0 0 1 5.68 0c2.16-1.46 3.1-1.16 3.1-1.16.62 1.56.24 2.71.12 2.99.73.79 1.16 1.8 1.16 3.03 0 4.35-2.64 5.29-5.17 5.58.41.35.77 1.04.77 2.1v3.12c0 .3.2.65.78.54A11.3 11.3 0 0 0 12 .8Z"/>',
    google: '<g stroke="none"><path fill="#4285f4" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.7h5.5a4.7 4.7 0 0 1-2.1 3.1v2.6h3.3c2-1.8 3.1-4.4 3.1-7.4Z"/><path fill="#34a853" d="M12 22c2.7 0 5-.9 6.7-2.4L15.4 17c-.9.6-2 .9-3.4.9-2.7 0-5-1.8-5.8-4.2H2.8v2.7A10 10 0 0 0 12 22Z"/><path fill="#fbbc04" d="M6.2 13.7a6 6 0 0 1 0-3.4V7.6H2.8a10 10 0 0 0 0 8.8Z"/><path fill="#ea4335" d="M12 6.1c1.5 0 2.8.5 3.8 1.5l2.9-2.8A9.6 9.6 0 0 0 12 2a10 10 0 0 0-9.2 5.6l3.4 2.7C7 7.9 9.3 6.1 12 6.1Z"/></g>',
  };
  const icon = name => '<svg class="account-panel-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' + paths[name] + '</svg>';

  const profileForm = `
    <form class="account-form account-detail-form" id="account-profile-form" aria-labelledby="account-profile-title">
      <h3 class="account-section-title" id="account-profile-title">基本信息</h3>
      <div class="account-fields-pair">
        <div class="account-field"><label for="account-nickname">昵称</label><input class="account-input" id="account-nickname" name="nickname" autocomplete="nickname" maxlength="40" placeholder="你希望显示的名字（选填）" aria-describedby="account-nickname-hint"><small id="account-nickname-hint">最多 40 个字符。留空时显示账号。</small></div>
        <div class="account-field"><label for="account-edit-username">账号</label><input class="account-input" id="account-edit-username" name="username" autocomplete="username" minlength="3" maxlength="32" pattern="[\\p{L}\\p{N}][\\p{L}\\p{N}_.\\-]{2,31}" title="3–32 位字符，以文字或数字开头，可包含下划线、点或短横线" required autocapitalize="none" spellcheck="false" aria-describedby="account-username-hint"><small id="account-username-hint">3–32 位，以文字或数字开头，可含 _ . -。修改后用新账号登录，邮箱保持不变。</small></div>
      </div>
      <div class="account-panel-actions"><button class="account-button" id="account-save-profile" type="submit">保存个人资料</button></div>
    </form>`;

  function providerRow(id, name) {
    return `<div class="account-provider-row" id="account-${id}-link-settings">
      <span class="account-provider-symbol">${icon(id)}</span>
      <div><h4 id="account-${id}-link-title">${name}</h4><p class="account-note" id="account-${id}-link-status"></p></div>
      <div class="account-provider-actions">
        <span class="account-linked-chip" id="account-${id}-linked" hidden>已关联</span>
        <button class="account-button account-button-secondary" id="account-link-${id}" type="button" hidden>关联 ${name}</button>
        <button class="account-button account-button-secondary" id="account-unlink-${id}" type="button" aria-label="解除 ${name} 关联" hidden>解绑</button>
      </div>
    </div>`;
  }
  const providerSettings = `<section class="account-associations" aria-labelledby="account-associations-title">
    <h3 class="account-section-title" id="account-associations-title">账号关联</h3>
    <div class="account-provider-list">${providerRow('google', 'Google')}${providerRow('github', 'GitHub')}</div>
    <div class="account-device" id="account-link-review" hidden>
      <p id="account-link-identity" role="status"></p>
      <div class="account-panel-actions"><button class="account-cancel" id="account-cancel-link" type="button">取消关联</button><button class="account-button" id="account-confirm-link" type="button" aria-describedby="account-link-identity" hidden>确认关联</button></div>
    </div>
  </section>`;

  const preferenceSettings = `
    <section class="account-cloud-overview" aria-labelledby="account-sync-title">
      <span class="account-cloud-symbol">${icon('cloud')}</span>
      <div class="account-cloud-description"><h3 class="account-section-title" id="account-sync-title">复制偏好云端同步</h3><p>在设备间同步路径格式、引号与分隔符。</p></div>
      <span class="account-cloud-state" id="account-cloud-state">尚未读取</span>
      <p class="account-sync-time" id="account-sync-time"></p>
    </section>
    <div class="account-sync-directions" id="account-local-sync" hidden>
      <section>${icon('upload')}<h4>本机 → 云端</h4><p>将这台设备的复制格式保存到账号，更新云端备份。</p><button class="account-button" id="account-upload" type="button">上传本机偏好</button></section>
      <section>${icon('download')}<h4>云端 → 本机</h4><p>使用云端备份覆盖这台设备当前的复制格式。</p><button class="account-button account-button-secondary" id="account-apply" type="button">应用云端偏好</button></section>
    </div>
    <form class="account-form account-detail-form" id="account-cloud-form" hidden>
      <div class="account-fields-pair">
        <div class="account-field"><label for="account-pref-pathMode">路径类型</label><select class="account-select" id="account-pref-pathMode" name="pathMode"><option value="absolute">绝对路径</option><option value="relative">相对路径</option></select><small>相对路径的基准文件夹需在每台设备中单独设置。</small></div>
        <div class="account-field"><label for="account-pref-quoteMode">路径引号</label><select class="account-select" id="account-pref-quoteMode" name="quoteMode"><option value="none">不加引号</option><option value="double">双引号</option><option value="single">单引号</option><option value="auto">有空格时加双引号</option></select></div>
        <div class="account-field"><label for="account-pref-separator">路径分隔符</label><select class="account-select" id="account-pref-separator" name="separator"><option value="native">系统默认</option><option value="forward">正斜线 /</option><option value="backward">反斜线 \\</option></select></div>
        <div class="account-field"><label for="account-pref-joinWith">多选路径的连接方式</label><select class="account-select" id="account-pref-joinWith" name="joinWith"><option value="newline">每条路径一行</option><option value="space">用空格连接</option><option value="comma">用逗号连接</option></select></div>
      </div>
      <label class="account-check"><input type="checkbox" id="account-pref-trailingSlash" name="trailingSlash">文件夹末尾保留分隔符</label>
      <div class="account-panel-actions"><button class="account-button" type="submit">保存云端偏好</button></div>
    </form>
    <div class="account-sync-foot"><p>偏好保存在账号的私有目录，包含路径类型、引号、分隔符及多选格式。基准文件夹、文件路径和设备设置保留在本机。</p><button class="account-button account-button-secondary" id="account-refresh" type="button">${icon('refresh')}刷新账号与云端数据</button></div>`;

  const passwordForm = `
    <form class="account-form account-detail-form" id="account-password-form" aria-labelledby="account-password-title">
      <h3 class="account-section-title" id="account-password-title">登录密码</h3>
      <div class="account-field" id="account-current-password-field" hidden><label for="account-current-password">当前密码</label>
        <div class="account-password-control"><input class="account-input" id="account-current-password" name="currentPassword" type="password" autocomplete="current-password" maxlength="128" disabled><button class="account-reveal" id="account-reveal-password" type="button" aria-controls="account-current-password" aria-pressed="false" aria-label="显示当前密码" title="显示当前密码">${icon('eye')}${icon('eyeOff')}</button></div>
      </div>
      <div class="account-fields-pair">
        <div class="account-field"><label for="account-new-password">新密码</label><input class="account-input" id="account-new-password" name="newPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" placeholder="8–128 位字符" required></div>
        <div class="account-field"><label for="account-confirm-password">确认新密码</label><input class="account-input" id="account-confirm-password" name="confirmPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" placeholder="再次输入新密码" required></div>
      </div>
      <div class="account-panel-actions"><p class="account-note" id="account-password-hint">设置密码后，可以使用账号或邮箱加密码登录。</p><button class="account-button" id="account-save-password" type="submit">设置密码</button></div>
    </form>`;

  const dangerZone = `<section class="account-danger" aria-labelledby="account-delete-title">
    <div><h3 class="account-section-title" id="account-delete-title">删除账号与云端数据</h3><p id="account-delete-detail">删除后，账号信息和云端偏好备份无法恢复。当前版本暂不支持自助删除。</p></div>
    <button class="account-button account-button-secondary" id="account-delete" type="button" data-account-unavailable disabled aria-describedby="account-delete-detail">删除账号</button>
  </section>`;

  function setPasswordVisibility(root, visible) {
    const toggle = root.querySelector('#account-reveal-password');
    if (!toggle) return;
    const field = root.querySelector('#account-current-password');
    field.type = visible ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(visible));
    toggle.title = visible ? '隐藏当前密码' : '显示当前密码';
  }
  function bind(root) {
    const toggle = root.querySelector('#account-reveal-password');
    toggle?.addEventListener('click', () => setPasswordVisibility(root, toggle.getAttribute('aria-pressed') !== 'true'));
  }

  window.BrclioAccountPanels = Object.freeze({
    profileForm, providerSettings, preferenceSettings, passwordForm, dangerZone, bind, icon,
    resetPasswordVisibility: root => setPasswordVisibility(root, false),
  });
})();
