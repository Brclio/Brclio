// Presentation helpers for the website. Account state and requests belong to web/account.js.
(() => {
  'use strict';
  const {icon} = window.BrclioAccountPanels;
  const symbol = paths => `<svg class="account-panel-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  const crown = symbol('<path d="m3 6 4.5 4L12 4l4.5 6L21 6l-2 11H5L3 6Zm3 14h12"/>');
  const shield = symbol('<path d="m12 3-8 3v5c0 5 3 8 8 10 5-2 8-5 8-10V6Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>');
  const info = symbol('<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.25"/>');
  const benefits = `
    <aside class="auth-benefits" aria-label="账号权益">
      <div class="brand"></div>
      <ul>
        <li><span>${icon('cloud')}</span><div><strong>跨设备同步偏好</strong><p>在不同设备上沿用熟悉的复制格式。</p></div></li>
        <li><span>${crown}</span><div><strong>会员权益互通</strong><p>网页和客户端共享会员有效期。</p></div></li>
        <li><span>${shield}</span><div><strong>订单与账号安全</strong><p>查询订单进度，管理密码和登录方式。</p></div></li>
      </ul>
    </aside>`;
  const securityHint = onboarding => `
    <div class="profile-hint">${info}<div>${onboarding}
      <p>管理密码和第三方登录方式，请前往</p>
      <button type="button" id="account-open-security">登录与安全 →</button>
    </div></div>`;

  function reveal(button, visible) {
    const control = button.previousElementSibling;
    control.type = visible ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(visible));
    button.title = (visible ? '隐藏' : '显示') + control.labels[0].textContent;
    button.setAttribute('aria-label', button.title);
  }
  function hidePasswords(root) {
    for (const button of root.querySelectorAll('.account-reveal[aria-pressed="true"]')) reveal(button, false);
  }
  function bindPasswords(root) {
    for (const input of root.querySelectorAll('.account-input[type="password"]')) {
      let control = input.closest('.account-password-control');
      if (!control) {
        control = document.createElement('div');
        control.className = 'account-password-control';
        input.replaceWith(control);
        control.append(input);
        control.insertAdjacentHTML('beforeend', `<button type="button" class="account-reveal" aria-controls="${input.id}">${icon('eye')}${icon('eyeOff')}</button>`);
      }
      const button = control.querySelector('button');
      reveal(button, false);
      button.addEventListener('click', () => reveal(button, input.type === 'password'));
    }
    root.addEventListener('click', event => {
      if (event.target.closest('[role="tab"], #account-logout, #account-existing-login')) hidePasswords(root);
    });
    root.addEventListener('keydown', event => {
      if (event.target.matches('[role="tab"]') && /^(Arrow|Home|End)/.test(event.key)) hidePasswords(root);
    });
    root.addEventListener('submit', () => hidePasswords(root));
    window.addEventListener('pagehide', () => hidePasswords(root));
  }

  function syncPreview(root) {
    const form = root.querySelector('#account-cloud-form');
    const preferences = {basePath: '/Users/brclio', trailingSlash: form.elements.trailingSlash.checked};
    for (const select of form.querySelectorAll('select')) {
      const key = select.id.slice('account-pref-'.length);
      preferences[key] = select.value;
      form.elements.namedItem(key).value = select.value;
    }
    const examples = ['/Users/brclio/Documents/项目说明.md', {path: '/Users/brclio/Documents/Design Files', kind: 'directory'}];
    root.querySelector('#account-path-preview').textContent = window.BrclioPath.formatPaths(examples, preferences);
  }

  function bindPreferences(root) {
    const form = root.querySelector('#account-cloud-form');
    root.querySelector('#account-sync-title').textContent = '复制偏好';
    const refresh = root.querySelector('#account-refresh');
    refresh.innerHTML = icon('refresh') + '应用同端偏好';
    refresh.title = '刷新账号与云端数据，将已保存的偏好重新应用到本页表单';
    refresh.setAttribute('aria-describedby', 'account-refresh-info');
    root.querySelector('.account-cloud-overview').append(refresh);
    const note = root.querySelector('.account-sync-foot p');
    note.id = 'account-refresh-info';
    note.textContent = '「应用同端偏好」会重新读取云端设置并填入本页。要在客户端使用，请在该设备上应用云端偏好。基准文件夹、文件路径和设备设置仅保留在本机。';
    form.insertAdjacentHTML('afterbegin', `<div class="path-preview">
      <span>实时预览</span><code id="account-path-preview" role="status"></code></div>`);
    // The controller keeps the same fields and option values for loading and saving.
    for (const select of form.querySelectorAll('select')) {
      const group = document.createElement('fieldset');
      group.className = 'preference-group';
      const title = document.createElement('legend');
      title.textContent = select.labels[0].textContent;
      select.labels[0].remove();
      const choices = document.createElement('div');
      choices.className = 'segmented';
      for (const option of select.options) {
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = select.name;
        radio.value = option.value;
        radio.className = 'visually-hidden';
        radio.addEventListener('change', () => { select.value = radio.value; });
        const label = document.createElement('label');
        label.append(radio, option.textContent);
        choices.append(label);
      }
      select.hidden = true;
      select.removeAttribute('name');
      group.append(title, choices);
      select.after(group);
    }
    form.querySelector('.account-check input').setAttribute('role', 'switch');
    form.addEventListener('change', () => syncPreview(root));
    syncPreview(root);
  }

  function bind(root) {
    const brand = root.querySelector('.auth-benefits .brand');
    const header = document.querySelector('.site-header .brand');
    for (const child of header.children) brand.append(child.cloneNode(true));
    root.querySelector('.account-tabs').classList.add('segmented');
    for (const [id, name] of [['google', 'Google'], ['github', 'GitHub']]) {
      const button = root.querySelector('#account-' + id);
      button.classList.add('account-button-secondary');
      button.setAttribute('aria-label', '使用 ' + name + ' 继续');
      button.innerHTML = icon(id) + name;
    }
    root.querySelector('.account-footnote').textContent = '复制路径无需登录。';
    root.querySelector('#account-profile-title').textContent = '个人资料';
    root.querySelector('#account-profile-title').insertAdjacentHTML('afterend', '<p class="account-note">管理你的显示名称和登录账号。修改后，网页和客户端会同步更新。</p>');
    root.querySelector('#account-associations-title').textContent = '第三方登录';
    root.querySelector('#account-delete').textContent = '删除账号与云端数据';
    root.querySelector('#account-open-security').addEventListener('click', () => {
      const tab = root.querySelector('#account-view-security');
      tab.click();
      tab.focus();
    });
    const tabs = root.querySelector('.account-view-nav');
    const narrow = matchMedia('(max-width: 767px)');
    const orient = () => tabs.setAttribute('aria-orientation', narrow.matches ? 'horizontal' : 'vertical');
    orient();
    narrow.addEventListener('change', orient);
    bindPasswords(root);
    bindPreferences(root);
    // The account controller mounts the membership panel after binding the website.
    queueMicrotask(() => {
      const list = root.querySelector('.site-membership .member-benefits');
      if (!list || list.textContent.includes('YouTube')) return;
      const benefit = document.createElement('span');
      const check = list.querySelector('svg');
      if (check) benefit.append(check.cloneNode(true));
      benefit.append('桌面端 YouTube 原视频下载');
      list.append(benefit);
    });
  }

  window.BrclioSiteAccount = Object.freeze({benefits, securityHint, bind, syncPreview, hidePasswords});
})();
