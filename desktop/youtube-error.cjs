'use strict';

function retryable(code, message) {
  return Object.assign(new Error(message), { code });
}

function engineFailure(stderr) {
  // yt-dlp can warn about an unused player client before the actual failure.
  // Never pass its diagnostics (including signed URLs and proxy details) to IPC.
  // The native HTTP downloader emits "ERROR: \r[download] Got error: ...".
  const lines = String(stderr || '').replace(/^ERROR:[ \t]*[\r\n]+(?=\[download\])/gim, 'ERROR: ')
    .split(/[\r\n]+/).map(line => line.trim());
  const line = lines.findLast(value => /^ERROR:/i.test(value))
    || lines.findLast(value => value && !/^WARNING:/i.test(value)) || '';

  if (/no space left|not enough space|disk (?:is )?full|disk quota exceeded|ENOSPC/i.test(line))
    return new Error('目标磁盘空间不足。');
  if (/permission denied|access is denied|read-only file system|EACCES/i.test(line))
    return new Error('无法写入所选目录，请检查目录权限。');
  if (/postprocessing:|unable to (?:open for writing|write|rename)|file name too long|input\/output error/i.test(line))
    return new Error('无法合并或保存视频，请检查保存目录和下载组件。');

  const status = /\bHTTP(?: Error|\/\d(?:\.\d)?)?\s*:?\s*(\d{3})\b/i.exec(line)?.[1];
  if (status === '407' || /407\b.*proxy|proxy authentication required/i.test(line))
    return new Error('系统代理要求身份验证，请检查代理凭据后重试。');
  if (/certificate|cert_verify_failed|SSLError|\[SSL:|TLS handshake failed/i.test(line))
    return new Error('无法验证 YouTube 的安全连接，请检查网络或代理设置。');
  if (/proxyerror|connect to proxy|proxy connection|tunnel connection failed/i.test(line))
    return new Error('所选代理无法连接 YouTube，请检查代理后重试。');
  if (status === '429' || /too many requests|rate.limit(?:ed| exceeded)/i.test(line))
    return new Error('YouTube 请求过于频繁，请稍后再试。');

  if (/confirm your age|verify your age|age.restrict(?:ed|ion)|age verification/i.test(line))
    return new Error('此视频需要在 YouTube 验证年龄，无法匿名下载。');
  if (/private video|video is private/i.test(line))
    return new Error('此视频为私享视频，无法匿名下载。');
  if (/members.only|channel[’']s members|join this channel/i.test(line))
    return new Error('此视频仅限 YouTube 频道会员观看，无法匿名下载。');
  if (/captcha challenge before playback|(?:confirm|verify) (?:that )?you(?:['’]re| are) (?:not a (?:bot|robot)|(?:a )?human)\b/i.test(line))
    return retryable('YOUTUBE_CHALLENGE', 'YouTube 要求当前网络连接完成人机验证，请稍后再试或更换网络。');
  if (/sign in|log in|login required/i.test(line))
    return new Error('此视频需要登录 YouTube 才能观看，无法匿名下载。');
  if (/video unavailable|video (?:is )?not available|video has been removed/i.test(line))
    return new Error('此视频已下架、受限或暂时不可用。');

  if (status === '403' || status === '410' || /(?:media|video|download) (?:url|link) (?:has |is )?expired/i.test(line))
    return retryable('YOUTUBE_MEDIA', 'YouTube 下载地址已失效或被拒绝，请重新解析视频。');
  if (['408', '500', '502', '503', '504'].includes(status) ||
      /timed? ?out|connection (?:reset|aborted|refused|closed|broken)|remote end closed|network is unreachable|resolve host|name resolution|getaddrinfo failed|ECONNRESET|IncompleteRead|\d+ bytes read|content too short/i.test(line))
    return retryable('YOUTUBE_NETWORK', '连接 YouTube 失败，请检查网络后重试。');
  return new Error('无法获取 YouTube 视频，请重试或检查链接是否可以公开播放。');
}

module.exports = { engineFailure };
