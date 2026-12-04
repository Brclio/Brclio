import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const [html, script] = await Promise.all(['home.html', 'home-client.txt'].map(file =>
  readFile(new URL('../src/' + file, import.meta.url), 'utf8')));

test('homepage offers account access, a tool directory and an interactive path sample', () => {
  for (const destination of ['#tools', '/account']) assert.ok(html.includes('href="' + destination + '"'), destination);
  for (const id of ['tools', 'sample-path', 'copy-sample', 'sample-status']) assert.ok(html.includes('id="' + id + '"'), id);
  const platforms = Array.from(html.matchAll(/<button\b[^>]*\bdata-platform="([^"]+)"/g), match => match[1]);
  assert.deepEqual(platforms.sort(), ['android', 'mac', 'windows']);
});

test('static markup and interactive script contain no installer, fallback or release loader', () => {
  for (const [name, source] of [['markup', html], ['script', script]]) {
    const obsolete = source.match(/download-grid|release-fallback|android-stable-download|data-download-platform|github\.com\/Brclio\/Brclio\/releases|\/api\/releases\/latest|\/downloader\b/i);
    assert.equal(obsolete?.[0], undefined, 'Unexpected installer entry in homepage ' + name);
  }
  for (const [, href] of html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)) {
    assert.doesNotMatch(href, /(?:#downloads?\b|\.(?:dmg|exe|apk|msi)(?:$|[?#]))/i);
  }
});
