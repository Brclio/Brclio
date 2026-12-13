import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {directory} from '../src/site-tools.js';

const html = await readFile(new URL('../src/home.html', import.meta.url), 'utf8');

test('homepage offers account access, a tool directory and an interactive path sample', () => {
  for (const destination of ['#tools', '/downloads', '/account']) assert.ok(html.includes('href="' + destination + '"'), destination);
  for (const id of ['tools', 'sample-path', 'copy-sample', 'sample-status']) assert.ok(html.includes('id="' + id + '"'), id);
  const platforms = Array.from(html.matchAll(/<button\b[^>]*\bdata-platform="([^"]+)"/g), match => match[1]);
  assert.deepEqual(platforms.sort(), ['android', 'mac', 'windows']);
});

test('the previous homepage downloads bookmark still leads to the desktop download entry', () => {
  assert.match(html, /id=["']downloads["']/);
  assert.doesNotMatch(html, /href=["'][^"']*\.apk(?:[?#][^"']*)?["']/i);
});

test('the public directory includes the desktop tools even without JavaScript', () => {
  const cards = Array.from(directory.matchAll(/<article [^>]*data-devices="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g));
  const devices = title => cards.find(([, , body]) => body.includes('<h3>' + title + '</h3>'))?.[1];
  for (const name of ['YouTube 原视频下载', 'Brclio 终端', '聊天室', '功能建议广场']) {
    assert.equal(devices(name), '桌面', name);
  }
  for (const name of ['复制路径', '小红书素材', '育儿', '通用设置']) {
    assert.equal(devices(name), '桌面 · Android', name);
  }
});
