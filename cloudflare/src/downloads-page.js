// Brclio 方寸 · desktop downloads. © Brclio · CC BY-NC-SA 4.0.
const platforms = [
  {id: 'mac-arm64', os: 'macOS', chip: 'Apple Silicon', format: 'DMG', device: '配备 M 系列芯片的 Mac'},
  {id: 'mac-x64', os: 'macOS', chip: 'Intel', format: 'DMG', device: '配备 Intel 处理器的 Mac'},
  {id: 'windows-x64', os: 'Windows', chip: 'x64', format: 'EXE', device: '配备 Intel 或 AMD 64 位处理器的电脑'},
];
const githubLatest = 'https://github.com/Brclio/Brclio/releases/latest';

const icon = paths => `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
const symbols = {
  macOS: '<path d="M17.05 12.55c-.03-2.8 2.29-4.17 2.4-4.23a5.17 5.17 0 0 0-4.06-2.2c-1.71-.18-3.37 1.03-4.24 1.03-.89 0-2.23-1.01-3.68-.98a5.43 5.43 0 0 0-4.56 2.78C.94 12.35 2.4 17.34 4.3 20.1c.95 1.35 2.05 2.84 3.49 2.78 1.42-.05 1.94-.89 3.65-.89 1.7 0 2.19.89 3.67.85 1.52-.02 2.48-1.35 3.39-2.71a11 11 0 0 0 1.55-3.17c-.04-.01-2.97-1.13-3-4.41Zm-2.78-8.24A5.03 5.03 0 0 0 15.43.64a5.15 5.15 0 0 0-3.38 1.74 4.86 4.86 0 0 0-1.2 3.52 4.3 4.3 0 0 0 3.42-1.59Z"/>',
  Windows: '<path d="M2 2h9.3v9.3H2zm10.7 0H22v9.3h-9.3zM2 12.7h9.3V22H2zm10.7 0H22V22h-9.3z"/>',
};
const download = icon('<path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>');
const copy = icon('<rect x="8" y="8" width="13" height="13" rx="2.5"/><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1h1"/>');
const check = icon('<path d="m5 12 4 4L19 6"/>');
const file = icon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 12h8m-8 4h6"/>');
const shield = icon('<path d="m12 2 8 3v6c0 6-5 9.5-8 11-3-1.5-8-5-8-11V5Z"/><path d="m8.5 11.5 2.5 2.6 4.8-5"/>');

function helperLink(id, channel, label) {
  const url = `/downloader/${channel}/${id}`;
  return `<div class="helper-link">
    <a href="${url}">${download}${label}</a>
    <code class="mono">${url}</code>
    <button type="button" class="helper-copy" aria-label="复制${label}链接" title="复制${label}链接" hidden>${copy}${check}</button>
    <span role="status"></span>
  </div>`;
}

function platformCard(platform, asset, releaseAvailable) {
  const {id, os, chip, format, device} = platform;
  const description = asset ? format + ' · ' + (asset.size / 1_000_000).toFixed(1) + ' MB'
    : releaseAvailable ? '当前版本未提供此安装包' : '暂未取得安装包信息';
  return `<section class="platform-card surface" data-platform="${id}" aria-labelledby="platform-${id}">
    <div class="platform-head">
      <svg aria-hidden="true" width="32" height="32" viewBox="0 0 24 24" fill="currentColor">${symbols[os]}</svg>
      <span class="os">${os}</span>
      <span class="recommendation" hidden>推荐用于本机</span>
    </div>
    <h2 id="platform-${id}">${chip}</h2>
    <p class="device">${device}</p>
    <div class="package">
      <p class="${asset ? 'mono' : 'unavailable'}">${description}</p>
      ${asset ? `<a class="client-download button primary" href="${asset.url}" aria-label="下载 ${os} ${chip} 客户端 ${format}">下载 ${format} ${download}</a>` : ''}
    </div>
    <details class="helpers">
      <summary>使用下载器安装${icon('<path d="m6 9 6 6 6-6"/>')}</summary>
      ${helperLink(id, 'lite', '便捷版下载器')}
      ${helperLink(id, 'full', '完整版下载器')}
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
  <meta name="description" content="下载 Brclio 方寸桌面客户端，选择适用于 macOS 或 Windows 电脑的正式安装包。">
  <title>下载 Brclio 方寸桌面客户端</title>
  <!--site-head-->
  <style>
    .downloads-page main { padding-block: clamp(48px, 7vw, 88px) 72px; }
    .download-intro { text-align: center; }
    .release, .release-links a, .platform-card .os, .recommendation, .package p, .download-hint {
      display: inline-flex; align-items: center; gap: 7px; border-radius: 999px;
      color: var(--text-secondary); font-size: 12px; line-height: 1.5;
    }
    .release {
      padding: 5px 12px; gap: 9px; background: var(--bg-surface); border: 1px solid var(--hairline);
      box-shadow: 0 1px 2px rgba(0,0,0,.03); overflow-wrap: anywhere;
    }
    .download-intro h1 {
      margin-top: 16px; font-size: clamp(36px, 3.7vw, 40px);
      line-height: 1.22; font-weight: 700; letter-spacing: -.035em;
    }
    .download-intro h1 span { display: inline-block; }
    .release-links { display: flex; flex-wrap: wrap; justify-content: center; gap: 4px; margin-top: 12px; }
    .release-links a { padding: 8px 12px; font-size: 13px; transition: background .18s, color .18s; }
    .release-links a:hover { background: rgba(24,24,27,.05); color: var(--text-primary); }
    .download-cards {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 20px; align-items: start;
      margin-block: clamp(32px, 4vw, 48px) 28px;
    }
    .platform-card { display: flex; min-width: 0; flex-direction: column; padding: 24px 24px 8px; }
    .platform-card.recommended { border-color: var(--accent-primary); }
    .platform-head { display: flex; align-items: center; gap: 10px; }
    .platform-card .os, .package p { padding: 3px 9px; background: var(--bg-subtle); }
    .recommendation { margin-left: auto; padding: 3px 9px; color: var(--text-primary); font-weight: 550; background: var(--bg-subtle); }
    .platform-card h2 { margin-top: 22px; font-size: 24px; line-height: 1.26; font-weight: 700; letter-spacing: -.03em; }
    .platform-card .device { margin-top: 6px; color: var(--text-secondary); font-size: 13.5px; line-height: 1.6; }
    .package { margin-top: 24px; }
    .package .unavailable { background: none; padding-inline: 0; }
    .platform-card .client-download { width: 100%; height: 42px; margin-top: 14px; border-radius: 11px; }
    .client-download svg { transition: transform .2s var(--ease); }
    .client-download:hover svg { transform: translateY(1.5px); }
    .helpers { margin-top: 20px; border-top: 1px solid var(--hairline); font-size: 13px; }
    .helpers summary {
      display: flex; align-items: center; justify-content: space-between; min-height: 48px;
      list-style: none; cursor: pointer; color: var(--text-secondary); transition: color .18s;
    }
    .helpers summary::-webkit-details-marker { display: none; }
    .helpers summary:hover, .helpers[open] summary { color: var(--text-primary); }
    .helpers summary svg { transition: transform .24s var(--ease); }
    .helpers[open] summary svg { transform: rotate(180deg); }
    @media (prefers-reduced-motion: no-preference) {
      .helpers::details-content {
        interpolate-size: allow-keywords; overflow: clip; block-size: 0; opacity: 0;
        transition: block-size .26s var(--ease), opacity .2s, content-visibility .26s allow-discrete;
      }
      .helpers[open]::details-content { block-size: auto; opacity: 1; }
    }
    .helper-link { position: relative; margin-bottom: 12px; padding: 10px 12px; background: var(--bg-subtle); border-radius: 11px; }
    .helper-link a { display: inline-flex; align-items: center; gap: 6px; padding: 7px 0; margin-block: -7px; font-weight: 550; }
    .helper-link a:hover { color: var(--text-secondary); }
    .helper-link code {
      display: block; overflow-wrap: anywhere; margin-top: 6px; font-size: 12px; line-height: 1.5;
      color: var(--text-secondary); -webkit-user-select: all; user-select: all;
    }
    .helper-copy {
      position: absolute; right: 4px; top: 3px; display: grid; place-items: center; width: 36px; height: 36px;
      border-radius: 9px; color: var(--text-secondary); transition: color .18s, background .18s;
    }
    .helper-copy:hover { background: var(--bg-surface); color: var(--text-primary); }
    .helper-copy svg { grid-area: 1 / 1; transition: transform .18s var(--ease), opacity .18s; }
    .helper-copy:not(.copied) svg:last-child, .helper-copy.copied svg:first-child { opacity: 0; transform: scale(.5); }
    .helper-copy.copied, .helper-copy.copied + [role="status"] { color: #147651; }
    .helper-link [role="status"]:not(:empty) { display: block; font-size: 12px; margin: 6px 0 0; }
    .helper-link .copied + [role="status"]:not(:empty) { position: absolute; top: 5px; right: 38px; }
    .download-help { text-align: center; }
    .download-hint { background: var(--bg-subtle); padding: 9px 16px; text-align: left; line-height: 1.65; }
    .download-hint svg { flex: none; }
    @media (min-width: 768px) and (max-width: 940px) {
      .download-cards { gap: 14px; }
      .platform-card { padding: 18px 16px 6px; }
      .platform-card .device { min-height: 3.2em; }
      .platform-head { gap: 6px; }
      .platform-head svg { width: 27px; }
      .recommendation { padding-inline: 6px; font-size: 11px; }
      .helper-link code { font-size: 11px; }
    }
    @media (max-width: 767px) {
      .downloads-page main { padding-block: 40px 48px; }
      .download-intro h1 { font-size: clamp(28px, 6vw, 36px); }
      .download-cards { grid-template-columns: minmax(0, 1fr); margin-block: 28px 20px; gap: 16px; }
      .platform-card { padding: 20px 20px 4px; }
      .platform-card h2, .package { margin-top: 16px; }
      .helpers { margin-top: 16px; }
      .download-hint { border-radius: 14px; align-items: flex-start; }
      .download-hint svg { margin-top: 2px; }
    }
    @media (max-width: 480px) {
      .download-intro h1 span { display: block; }
      .release-links a { padding-inline: 8px; }
    }
  </style>
  <script src="/home.js" defer></script>
</head>
<body class="downloads-page">
  <!--site-header-->
  <main class="wrap" id="downloads" tabindex="-1">
    <div class="download-intro">
      ${release ? `<p class="release mono"><span class="signal" aria-hidden="true"></span>正式版 v${release.version}</p>` : '<p class="release">暂时无法读取最新版本。</p>'}
      <h1>下载 Brclio 方寸<span>桌面客户端</span></h1>
      <div class="release-links">
        ${release ? `<a href="${release.releaseURL}">${file}发布说明</a>` : `<a href="${githubLatest}">${file}在 GitHub 查看最新正式版</a>`}
        ${checksum ? `<a href="${checksum}">${shield}<span><span class="mono">SHA-256</span> 校验清单</span></a>` : ''}
      </div>
    </div>
    <div class="download-cards">${cards}</div>
    <div class="download-help">
      <p class="download-hint">${icon('<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.25"/>')}在 Mac 上，打开左上角苹果菜单中的“关于本机”，即可查看芯片或处理器型号。</p>
    </div>
  </main>
  <!--site-footer-->
</body>
</html>`;
}
