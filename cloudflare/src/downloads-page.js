// Brclio Design System · app template and download cards. © Brclio · CC BY-NC-SA 4.0.
const platforms = [
  {id: 'mac-arm64', os: 'macOS', chip: 'Apple Silicon', format: 'DMG', device: '配备 M 系列芯片的 Mac'},
  {id: 'mac-x64', os: 'macOS', chip: 'Intel', format: 'DMG', device: '配备 Intel 处理器的 Mac'},
  {id: 'windows-x64', os: 'Windows', chip: 'x64', format: 'EXE', device: '配备 Intel 或 AMD 64 位处理器的电脑'},
];
const githubLatest = 'https://github.com/Brclio/Brclio/releases/latest';

function platformCard(platform, asset, releaseAvailable) {
  const {id, os, chip, format, device} = platform;
  const description = asset ? format + ' · ' + (asset.size / 1_000_000).toFixed(1) + ' MB'
    : releaseAvailable ? '当前版本未提供此安装包' : '暂未取得安装包信息';
  return `<section class="platform-card" data-platform="${id}" aria-labelledby="platform-${id}">
    <p class="os">${os}</p>
    <h2 id="platform-${id}">${chip}</h2>
    <p class="device">${device}</p>
    <div class="package"><p>${description}</p>
      ${asset ? `<a class="client-download" href="${asset.url}" aria-label="下载 ${os} ${chip} 客户端 ${format}">下载 ${format} <span aria-hidden="true">↓</span></a>` : ''}
    </div>
    <details class="helpers"><summary>使用下载器安装</summary>
      <a href="/downloader/lite/${id}">便捷版下载器</a>
      <a href="/downloader/full/${id}">完整版下载器</a>
    </details>
  </section>`;
}

// release is either the validated releaseSummary from releases.js or null.
export function renderPage(release) {
  const cards = platforms.map(platform => {
    const asset = release?.assets.find(file => file.platform === platform.id);
    return platformCard(platform, asset, Boolean(release));
  }).join('');
  const checksum = release?.assets.find(file => platforms.some(platform => platform.id === file.platform))?.checksumURL;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#fefcf6">
  <meta name="description" content="下载 Brclio 方寸桌面客户端，选择适用于 macOS 或 Windows 电脑的正式安装包。">
  <title>下载 Brclio 方寸桌面客户端</title>
  <style>
    :root {
      color-scheme: light;
      --paper: #fefcf6; --ink: #1a2232; --muted: #555d62; --rule: #d6d3c7;
      --blue: #245f9e; --navy: #233b54; --yellow: #f4d758;
      --serif: Georgia, 'Noto Serif SC', 'Songti SC', SimSun, serif;
    }
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; background: var(--paper); color: var(--ink); font: 16px/1.6 'Noto Sans SC', -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif; }
    ::selection { color: var(--ink); background: var(--yellow); }
    a { color: var(--blue); text-underline-offset: 4px; }
    :focus-visible { outline: 3px solid var(--blue); outline-offset: 4px; }
    .wrap { width: min(100% - 2 * clamp(16px, 4vw, 64px), 1180px); margin-inline: auto; }
    .skip { position: absolute; z-index: 1; background: var(--yellow); color: var(--ink); padding: 8px 14px; }
    .skip:not(:focus) { clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
    header, footer { border-color: var(--rule); border-style: solid; border-width: 0; }
    header { border-bottom-width: 1px; }
    header .wrap { min-height: 66px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; }
    .brand { display: inline-flex; align-items: center; gap: 8px; color: var(--ink); text-decoration: none; font: bold italic 28px/1 Georgia, serif; }
    .brand strong { font: inherit; font-style: normal; white-space: nowrap; }
    .brand span { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 7px 7px 7px 2px; background: var(--yellow); font-size: 22px; }
    nav { display: flex; gap: clamp(10px, 2vw, 26px); font-size: .88rem; font-weight: 600; }
    nav a { color: var(--ink); text-decoration: none; padding-block: 10px; }
    nav a:hover { color: var(--blue); text-decoration: underline; }
    main { flex: 1; padding-block: clamp(28px, 5vw, 66px); }
    h1, h2, p { margin: 0; }
    h1 { font: 700 clamp(2rem, 4.2vw, 3.45rem)/1.2 var(--serif); letter-spacing: -.035em; }
    h1 span { display: inline-block; }
    .release { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 16px; margin-block: 14px 28px; font-size: .88rem; color: var(--muted); }
    .cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: clamp(12px, 1.6vw, 22px); align-items: start; }
    .platform-card { min-width: 0; padding: clamp(18px, 2.4vw, 32px); border: 1px solid var(--rule); border-top: 3px solid var(--navy); border-radius: 6px; background: #fffdf8; }
    .os { display: inline-block; padding: 2px 8px; background: #faedaa; border-radius: 3px; font-size: .78rem; font-weight: 650; }
    h2 { margin-top: 18px; font: bold clamp(1.65rem, 2.8vw, 2.45rem)/1.2 var(--serif); }
    .device { margin-top: 6px; min-height: 3.2em; color: var(--muted); font-size: .92rem; }
    .package { margin-top: 16px; font-size: .83rem; color: var(--muted); }
    .client-download { display: inline-flex; align-items: center; justify-content: space-between; gap: 20px; padding: 9px 16px; margin-top: 8px; border-radius: 5px; background: var(--navy); color: var(--paper); font-size: .94rem; text-decoration: none; font-weight: 650; }
    .client-download:hover { background: var(--blue); }
    .helpers { border-top: 1px solid var(--rule); margin-top: 23px; padding-top: 10px; font-size: .84rem; }
    .helpers summary { cursor: pointer; color: var(--muted); padding-block: 5px; }
    .helpers a { display: inline-block; margin: 5px 15px 0 0; padding-block: 4px; }
    .hint { color: var(--muted); margin-top: 19px; font-size: .86rem; }
    footer { border-top-width: 1px; padding-block: 18px; color: var(--muted); font-size: .76rem; }
    footer a { color: inherit; }
    @media (max-width: 760px) {
      .cards { grid-template-columns: minmax(0, 1fr); }
      .platform-card { display: grid; grid-template-columns: 1fr auto; align-items: start; gap: 0 14px; }
      .os, .device, h2 { grid-column: 1; }
      .os { justify-self: start; }
      h2 { margin-top: 8px; }
      .device { min-height: 0; }
      .package { grid-area: 1 / 2 / 4 / 3; align-self: center; margin: 0; }
      .helpers { grid-column: 1 / -1; margin-top: 14px; }
    }
    @media (max-width: 370px) {
      .platform-card { display: block; }
      .package { margin-top: 12px; }
      .brand { font-size: 23px; }
      nav { font-size: .8rem; }
    }
  </style>
</head>
<body>
  <a class="skip" href="#downloads">跳到下载选项</a>
  <header><div class="wrap"><a class="brand" href="/" aria-label="Brclio 方寸首页"><span aria-hidden="true">b</span><strong><i lang="en">Brclio</i> 方寸</strong></a>
    <nav aria-label="网站导航"><a href="/#tools">工具目录</a><a href="/account">账号中心</a></nav>
  </div></header>
  <main class="wrap" id="downloads" tabindex="-1">
    <h1>下载 <span>Brclio 方寸</span><span>桌面客户端</span></h1>
    <div class="release">${release ? `<span>正式版 v${release.version}</span><a href="${release.releaseURL}">发布说明</a>` : `<span>暂时无法读取最新版本。</span><a href="${githubLatest}">在 GitHub 查看最新正式版</a>`}
      ${checksum ? `<a href="${checksum}">SHA-256 校验清单</a>` : ''}
    </div>
    <div class="cards">${cards}</div>
    <p class="hint">在 Mac 上，打开苹果菜单中的“关于本机”，即可查看芯片或处理器型号。</p>
  </main>
  <footer><div class="wrap">© Brclio · <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/">CC BY-NC-SA 4.0</a></div></footer>
</body>
</html>`;
}
