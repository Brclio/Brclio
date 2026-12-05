'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { _electron, expect } = require('@playwright/test');
const { offlineLaunchArgs } = require('./electron-update-request-fixture.cjs');
const catalog = require('../web/parenting-catalog.js');

const root = path.join(__dirname, '..');
const songIds = ['erge-01', 'erge-02'];
const songs = songIds.map(id => catalog.find(song => song.id === id).audio);
const playbackTimeout = { timeout: 20000 };

async function play(player, id) {
  await player.locator('[data-track="' + id + '"]').click();
  const audio = player.locator('audio');
  await expect.poll(() => audio.evaluate(node => node.currentTime), playbackTimeout).toBeGreaterThan(0.1);
  assert.equal(await audio.evaluate(node => node.currentSrc), 'brclio-parenting://audio/' + id);
}

test('desktop streams a song, finishes saving after switching songs, and seeks offline after restart', async () => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-song-smoke-'));
  const executable = process.env.BRCLIO_SMOKE_EXECUTABLE;
  try {
    for (const offline of [false, true]) {
      const app = await _electron.launch({
        cwd: root,
        executablePath: executable ? path.resolve(root, executable) : require('electron'),
        args: [...(executable ? [] : [root]), '--mute-audio', ...offlineLaunchArgs],
        env: { ...process.env, BRCLIO_USER_DATA: profile },
        timeout: 60000,
      });
      try {
        await app.evaluate(async ({ net, session }, { songs, offline }) => {
          await session.defaultSession.clearCache();
          globalThis.songRequests = [];
          const originalFetch = net.fetch.bind(net);
          net.fetch = async (url, options) => {
            const index = songs.indexOf(url);
            if (index === -1) return originalFetch(url, options);
            globalThis.songRequests.push(url);
            if (offline) throw new Error('Song origin is offline.');
            // A 384-byte MPEG-1 Layer III stereo frame at 48 kHz / 128 kbps holds
            // 24 ms of silence with zeroed side information and no spectral data.
            const frame = Buffer.alloc(384);
            frame.writeUInt32BE(0xfffb9400);
            const bytes = Buffer.alloc(frame.length * (1000 + 500 * index), frame);
            const headers = { 'Content-Type': 'audio/mpeg', 'Content-Length': String(bytes.length) };
            if (index === 1) return new Response(bytes, { headers });
            const split = Math.floor(bytes.length / 2);
            return new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(bytes.subarray(0, split));
                globalThis.finishSong = () => { controller.enqueue(bytes.subarray(split)); controller.close(); };
              },
            }), { headers });
          };
        }, { songs, offline });
        const page = await app.firstWindow();
        await page.locator('body[data-ready="true"]').waitFor({ state: 'attached', timeout: 90000 });
        await page.locator('.nav-item[data-view="parenting"]').click();
        const player = page.frameLocator('#view-parenting iframe');
        await player.locator('#song-search').fill('小白兔');
        await player.locator('#song-search').fill('');
        assert.deepEqual(await app.evaluate(() => globalThis.songRequests), []);
        await play(player, songIds[0]);
        if (offline) {
          await player.locator('#seek').fill('17');
          await expect.poll(() => player.locator('audio').evaluate(node => node.currentTime), playbackTimeout).toBeGreaterThan(17.1);
          await play(player, songIds[1]);
          assert.deepEqual(await app.evaluate(() => globalThis.songRequests), []);
        } else {
          await play(player, songIds[1]);
          await app.evaluate(() => globalThis.finishSong());
          const cache = path.join(profile, 'parenting-audio-cache');
          await expect.poll(async () => (await fs.readdir(cache)).filter(name => name.endsWith('.mp3')).length, playbackTimeout).toBe(2);
          await play(player, songIds[0]);
          assert.deepEqual(await app.evaluate(() => globalThis.songRequests), songs);
        }
      } finally {
        await app.close();
      }
    }
  } finally {
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});
