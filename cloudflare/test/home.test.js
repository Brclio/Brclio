import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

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
