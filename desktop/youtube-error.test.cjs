'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { engineFailure } = require('./youtube-error.cjs');

test('only the final yt-dlp error determines whether to retry', () => {
  const stderr = [
    'WARNING: [youtube] Sign in to confirm your age',
    'ERROR: [youtube] Sign in to confirm you’re not a bot',
    'ERROR: unable to download video data: HTTP Error 403: Forbidden',
    'WARNING: HTTP Error 429: Too Many Requests',
    '',
  ].join('\r\n');
  assert.equal(engineFailure(stderr).code, 'YOUTUBE_MEDIA');
  assert.equal(engineFailure('WARNING: Sign in to confirm you’re not a bot').code, undefined);
  assert.doesNotMatch(engineFailure('WARNING: Sign in\nERROR: Unknown format').message, /登录/);
});

test('explicit visitor checks, expired media links and broken connections are distinguishable', () => {
  for (const [detail, code, message] of [
    ['[youtube] -aB_cD12efG: Sign in to confirm you’re not a bot. Use --cookies-from-browser', 'YOUTUBE_CHALLENGE', /人机验证/],
    ["Sign in to confirm you're not a bot", 'YOUTUBE_CHALLENGE', /人机验证/],
    ['Verify that you are human', 'YOUTUBE_CHALLENGE', /人机验证/],
    ['Video unavailable. YouTube is requiring a captcha challenge before playback', 'YOUTUBE_CHALLENGE', /人机验证/],
    ['unable to download video data: HTTP Error 410: Gone', 'YOUTUBE_MEDIA', /下载地址/],
    ['HTTP 403 Forbidden', 'YOUTUBE_MEDIA', /下载地址/],
    ['The media URL has expired', 'YOUTUBE_MEDIA', /下载地址/],
    ['The read operation timed out', 'YOUTUBE_NETWORK', /网络/],
    ['ERROR: \r[download] Got error: 2345 bytes read. Giving up after 10 retries', 'YOUTUBE_NETWORK', /网络/],
    ['ERROR: \r[download] Got error: HTTP Error 503. Giving up after 10 retries', 'YOUTUBE_NETWORK', /网络/],
    ['ERROR: \n[download] Got error: HTTP Error 403. Giving up after 10 retries', 'YOUTUBE_MEDIA', /下载地址/],
    ['[Errno 54] Connection reset by peer', 'YOUTUBE_NETWORK', /网络/],
    ['Remote end closed connection without response', 'YOUTUBE_NETWORK', /网络/],
    ['[Errno -3] Temporary failure in name resolution', 'YOUTUBE_NETWORK', /网络/],
  ]) {
    const error = engineFailure(detail);
    assert.ok(error instanceof Error);
    assert.equal(error.code, code, detail);
    assert.match(error.message, message);
  }
});

test('access restrictions, rate limits, proxy errors and local failures never trigger retries', () => {
  for (const [detail, message] of [
    ['Sign in to confirm your age', /验证年龄/],
    ['Private video. Sign in if you have been granted access', /私享/],
    ["This video is available to this channel's members only", /频道会员/],
    ['Login required', /登录 YouTube/],
    ['Video unavailable', /不可用/],
    ['HTTP Error 429: Too Many Requests', /频繁/],
    ['\r[download] Got error: HTTP Error 429. Giving up after 10 retries', /频繁/],
    ['\r[download] Got error: HTTP Error 401. Giving up after 10 retries', /无法获取/],
    ['\r[download] Got error: HTTP Error 404. Giving up after 10 retries', /无法获取/],
    ['\r[download] Got error: [Errno 5] Input/output error. Giving up after 10 retries', /保存/],
    ['ProxyError: Tunnel connection failed: 407 Proxy Authentication Required', /代理凭据/],
    ['ProxyError: Unable to connect to proxy. Connection refused', /代理无法连接/],
    ['[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed', /安全连接/],
    ['unable to write data: [Errno 28] No space left on device', /空间不足/],
    ['[WinError 5] Access is denied', /目录权限/],
    ['Postprocessing: error merging HTTP 403.mp4', /合并/],
    ['Unknown error', /无法获取/],
  ]) {
    const error = engineFailure('ERROR: ' + detail + ' https://secret-user:secret-key@example.com/?sig=secret-signature');
    assert.equal(error.code, undefined, detail);
    assert.match(error.message, message);
    assert.doesNotMatch(error.stack + JSON.stringify(error), /secret-|example\.com/);
  }
});
