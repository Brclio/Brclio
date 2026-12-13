const tabIcons = [16, 24, 32, 48, 64, 96].map(size =>
  '<link rel="icon" href="/brclio-tab-' + size + '.png?v=6ae906a4" type="image/png" sizes="' + size + 'x' + size + '">'
).join('');

// Public website layout only. Account styles are served through the existing external stylesheet.
export function renderSite(template, page, icon, styles = '') {
  const current = name => page === name ? ' aria-current="page"' : '';
  const target = {home: 'main', account: 'account-controls', admin: 'account-controls', downloads: 'downloads'}[page];
  const header = `<a class="skip" href="#${target}">跳到主要内容</a>
    <header class="site-header"><div class="wrap">
      <a class="brand" href="/" aria-label="Brclio 方寸首页">
        <img src="data:image/png;base64,${icon}" alt="" width="30" height="30">
        <strong lang="en">Brclio</strong> <span class="brand-cn">方寸</span>
      </a>
      <nav class="site-nav" aria-label="主导航">
        <a href="${page === 'home' ? '' : '/'}#tools">工具目录</a>
        <a href="/account"${current('account')}>账号中心</a>
        <a href="/downloads" class="button primary" aria-label="下载客户端"${current('downloads')}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/></svg>
          <span>下载<span class="wide-label">客户端</span></span>
        </a>
      </nav>
    </div></header>`;
  const footer = `<footer class="site-footer"><div class="wrap">
    <p>© 2026 Brclio · <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/" rel="noreferrer">CC BY-NC-SA 4.0</a></p>
    <nav aria-label="更多链接">
      <a href="https://github.com/Brclio/Brclio" rel="noreferrer">项目源码 <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12 12 4M5 4h7v7"/></svg></a>
      <a href="/admin">管理后台</a>
    </nav>
  </div></footer>`;
  return template
    .replace('<!--site-head-->', () => '<meta name="theme-color" content="#f8f8f7">' + tabIcons + (styles ? '<style>' + styles + '</style>' : ''))
    .replace('<!--site-header-->', () => header)
    .replace('<!--site-footer-->', () => footer);
}
