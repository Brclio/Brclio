'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { _electron, expect } = require('@playwright/test');
const { offlineLaunchArgs } = require('./electron-update-request-fixture.cjs');
const catalog = require('../web/parenting-catalog.js');

const root = path.join(__dirname, '..');
const firstSong = catalog.find(song => song.id === 'erge-01');
const nextSong = catalog[catalog.indexOf(firstSong) + 1];
const songIds = [firstSong.id, 'erge-45', nextSong.id];
const songPaths = songIds.map(id => new URL(catalog.find(song => song.id === id).audio).pathname);
const redirectedSong = '/media' + songPaths[1];
const playbackTimeout = { timeout: 20000 };

async function play(player, id) {
  await player.locator('[data-track="' + id + '"]').click();
  const audio = player.locator('audio');
  await expect.poll(() => audio.evaluate(node => node.currentTime), playbackTimeout).toBeGreaterThan(0.1);
  assert.equal(await audio.evaluate(node => node.currentSrc), 'brclio-parenting://audio/' + id);
}

async function checkBackgroundPlayer(app, page, player) {
  const mainWindow = await app.browserWindow(page);
  const audio = player.locator('audio');
  await player.locator('#play').click();
  await expect.poll(() => audio.evaluate(node => node.paused)).toBe(true);
  await player.locator('#seek').fill('15.5');
  const currentLines = player.locator('#lyric-lines .is-active span');
  await expect(currentLines).toHaveCount(2);
  const [chinese, english] = await currentLines.allTextContents();
  const windowOpened = app.waitForEvent('window');
  await player.locator('#desktop-lyrics').click();
  const lyrics = await windowOpened;
  const lyricsWindow = await app.browserWindow(lyrics);
  assert.equal(await lyricsWindow.evaluate(win => win.isAlwaysOnTop()), true);
  await expect(lyrics.locator('#primary-line')).toHaveText(chinese);
  await expect(lyrics.locator('#secondary-line')).toHaveText(english);
  await player.locator('#lyric-mode').selectOption('en');
  await expect(lyrics.locator('#primary-line')).toHaveText(english);
  await player.locator('#seek').fill('20');
  await expect(currentLines.first()).not.toHaveText(english);
  await expect(lyrics.locator('#primary-line')).toHaveText(await currentLines.first().textContent());
  await player.locator('#seek').fill('12.5');
  await lyrics.locator('[data-command="toggle"]').click();
  await expect.poll(() => audio.evaluate(node => node.paused)).toBe(false);

  const position = await audio.evaluate(node => node.currentTime);
  await page.locator('.nav-item[data-view="copy"]').click();
  await expect(page.locator('#music-mini')).toBeVisible();
  await expect.poll(() => audio.evaluate(() => navigator.mediaSession.playbackState)).toBe('playing');
  await mainWindow.evaluate(win => win.minimize());
  try {
    await expect.poll(() => mainWindow.evaluate(win => win.isMinimized())).toBe(true);
    await expect.poll(() => audio.evaluate(node => node.currentTime)).toBeGreaterThan(position + 1);
    await expect(lyrics.locator('#primary-line')).toHaveText(english, playbackTimeout);
    await lyrics.locator('[data-command="toggle"]').click();
    await expect.poll(() => audio.evaluate(node => node.paused)).toBe(true);
    await expect.poll(() => audio.evaluate(() => navigator.mediaSession.playbackState)).toBe('paused');
    assert.equal(await mainWindow.evaluate(win => win.isMinimized()), true);
  } finally {
    await mainWindow.evaluate(win => win.restore());
  }

  await page.locator('#music-mini-toggle').click();
  await expect.poll(() => audio.evaluate(node => node.paused)).toBe(false);
  await page.locator('#music-mini-next').click();
  await expect.poll(() => audio.evaluate(node => node.currentSrc)).toBe('brclio-parenting://audio/' + nextSong.id);
  await expect.poll(() => audio.evaluate(() => navigator.mediaSession.metadata?.title)).toBe(nextSong.title);
  await expect(lyrics.locator('#track-title')).toHaveText(nextSong.title);
  await page.locator('#music-mini-previous').click();
  await expect(lyrics.locator('#track-title')).toHaveText(firstSong.title);
  await page.locator('#music-mini-open').click();
  await expect(page.locator('#view-parenting')).toBeVisible();
  await expect.poll(() => audio.evaluate(node => node.currentTime)).toBeGreaterThan(0.1);
  await expect(page.locator('#music-mini')).toBeHidden();
  await player.locator('[data-kind="books"]').click();
  await expect(page.locator('#music-mini')).toBeVisible();
  assert.equal(await audio.evaluate(node => node.paused), false);
  await page.locator('#music-mini-open').click();
  await expect(player.locator('[data-kind="audio"]')).toHaveAttribute('aria-pressed', 'true');
  await lyrics.locator('[data-command="close"]').click();
  await expect.poll(() => lyrics.isClosed()).toBe(true);
  await expect(player.locator('#desktop-lyrics')).toHaveAttribute('aria-pressed', 'false');
  assert.equal(await audio.evaluate(node => node.paused), false);
  const duration = await audio.evaluate(node => node.duration);
  await player.locator('#seek').fill(String(duration - 2));
  await page.locator('.nav-item[data-view="tools"]').click();
  await expect.poll(() => audio.evaluate(node => node.currentSrc), playbackTimeout).toBe('brclio-parenting://audio/' + nextSong.id);
  await expect.poll(() => audio.evaluate(node => node.currentTime)).toBeGreaterThan(0.1);
  await page.locator('#music-mini-stop').click();
  await expect(page.locator('#music-mini')).toBeHidden();
  await expect.poll(() => audio.evaluate(() => navigator.mediaSession.metadata)).toBe(null);
  assert.equal(await audio.evaluate(node => node.paused && !node.hasAttribute('src')), true);
}

function songOrigin() {
  const requests = [];
  let finishSong;
  let offline = false;
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    if (offline) {
      response.writeHead(503).end();
      return;
    }
    if (request.url === songPaths[1]) {
      response.writeHead(302, { Location: redirectedSong }).end();
      return;
    }
    const index = [songPaths[0], redirectedSong, songPaths[2]].indexOf(request.url);
    if (index === -1) {
      response.writeHead(404).end();
      return;
    }
    // A 384-byte MPEG-1 Layer III frame at 48 kHz / 128 kbps encodes 24 ms of silence.
    const frame = Buffer.alloc(384);
    frame.writeUInt32BE(0xfffb9400);
    const bytes = Buffer.alloc(frame.length * (1000 + 500 * index), frame);
    const filename = decodeURIComponent(songPaths[index].slice(1));
    response.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      // Node writes header strings as Latin-1. Send the same raw UTF-8 octets as the song host.
      'Content-Disposition': Buffer.from('inline; filename="' + filename + '"').toString('latin1'),
      'Content-Length': bytes.length,
    });
    response.flushHeaders();
    if (index === 0) {
      const split = Math.floor(bytes.length / 2);
      response.write(bytes.subarray(0, split));
      finishSong = () => response.end(bytes.subarray(split));
    } else {
      response.end(bytes);
    }
  });
  return { server, requests, finishSong: () => finishSong(), goOffline: () => { offline = true; } };
}

test('desktop songs keep playing across views, sync desktop lyrics, and seek offline after restart', async () => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-song-smoke-'));
  const executable = process.env.BRCLIO_SMOKE_EXECUTABLE;
  const origin = songOrigin();
  try {
    await new Promise((resolve, reject) => origin.server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const baseUrl = 'http://127.0.0.1:' + origin.server.address().port;
    for (const offline of [false, true]) {
      const app = await _electron.launch({
        cwd: root,
        executablePath: executable ? path.resolve(root, executable) : require('electron'),
        args: [...(executable ? [] : [root]), '--mute-audio', ...offlineLaunchArgs],
        env: { ...process.env, BRCLIO_USER_DATA: profile },
        timeout: 60000,
      });
      try {
        if (offline) origin.goOffline();
        const startRequests = origin.requests.length;
        await app.evaluate(async ({ app, session }, { ids, baseUrl }) => {
          await session.defaultSession.clearCache();
          // Change only the fixture origin. Keep the shipped protocol handler, network transport
          // and native response-header decoding in the path, including when testing an installed app.
          const appRequire = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
          for (const track of appRequire('./web/parenting-catalog.js')) {
            if (ids.includes(track.id)) track.audio = baseUrl + new URL(track.audio).pathname;
          }
        }, { ids: songIds, baseUrl });
        const page = await app.firstWindow();
        await page.locator('body[data-ready="true"]').waitFor({ state: 'attached', timeout: 90000 });
        await page.locator('.nav-item[data-view="parenting"]').click();
        const player = page.frameLocator('#view-parenting iframe');
        await player.locator('#song-search').fill('小白兔');
        await player.locator('#song-search').fill('');
        assert.equal(origin.requests.length, startRequests);
        await play(player, songIds[0]);
        if (offline) {
          await player.locator('#seek').fill('17');
          await expect.poll(() => player.locator('audio').evaluate(node => node.currentTime), playbackTimeout).toBeGreaterThan(17.1);
          await play(player, songIds[1]);
          assert.equal(origin.requests.length, startRequests);
        } else {
          await play(player, songIds[1]);
          origin.finishSong();
          const cache = path.join(profile, 'parenting-audio-cache');
          await expect.poll(async () => (await fs.readdir(cache)).filter(name => name.endsWith('.mp3')).length, playbackTimeout).toBe(2);
          await play(player, songIds[0]);
          await checkBackgroundPlayer(app, page, player);
          assert.deepEqual(origin.requests, [songPaths[0], songPaths[1], redirectedSong, songPaths[2]]);
        }
      } finally {
        await app.close();
      }
    }
  } finally {
    origin.server.closeAllConnections();
    await new Promise(resolve => origin.server.close(resolve));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});
