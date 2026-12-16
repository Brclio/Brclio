'use strict';

// Isolated app profile, generated inputs, native conversion service and packaged
// FFmpeg. Stub file pickers and use a synthetic window for recording so the
// desktop, microphone and personal media are never captured.
const { _electron: electron, expect } = require('@playwright/test');
const { offlineLaunchArgs } = require('../test/electron-update-request-fixture.cjs');
const { probe } = require('../desktop/converter/engine.cjs');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');

async function verify() {
  const root = path.resolve(__dirname, '..');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-converter-'));
  const shots = path.join(root, 'artifacts', 'converter');
  const output = path.join(tmp, '导出');
  const inputs = path.join(tmp, '素材');
  const executablePath = process.env.BRCLIO_CONVERTER_APP;
  const ffmpeg = path.join(root, 'runtime', (process.platform === 'darwin' ? 'mac-' : 'win-') + process.arch,
    'youtube-tools', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const first = path.join(inputs, '山谷 剪辑 01.mp4');
  const second = path.join(inputs, '山谷 剪辑 02.mp4');
  const subtitle = path.join(tmp, '对话字幕.srt');
  const recording = path.join(output, '模拟录屏.webm');
  let app;
  const errors = [];
  try {
    for (const dir of [shots, output, inputs]) await fs.mkdir(dir, { recursive: true });
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac', first]);
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:size=240x320:rate=25', '-t', '1.5', '-c:v', 'libx264', second]);
    await fs.writeFile(subtitle, '1\n00:00:00,100 --> 00:00:02,000\nBrclio\n');
    app = await electron.launch({ cwd: root, ...(executablePath ? { executablePath } : {}),
      args: [...(executablePath ? [] : [root]), ...offlineLaunchArgs],
      env: { ...process.env, BRCLIO_USER_DATA: path.join(tmp, 'profile') }, timeout: 45000 });
    const page = await app.firstWindow();
    page.on('pageerror', e => { errors.push(e.message); console.error(e); });
    await page.waitForSelector('body[data-initialized=true]');
    page.setDefaultTimeout(10000);
    await app.evaluate(async ({ dialog, desktopCapturer, session, BrowserWindow }, { first, output, inputs, subtitle, recording }) => {
      dialog.showOpenDialog = async (_win, opts) => ({ canceled: false, filePaths: [
        opts.title.includes('字幕') ? subtitle : opts.title.includes('保存') ? output : opts.title.includes('文件夹') ? inputs : first,
      ] });
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: recording });
      dialog.showMessageBoxSync = () => 1;
      dialog.showMessageBox = async () => ({ response: 0 });
      desktopCapturer.getSources = async () => [{ id: 'screen:test', name: '合成画面' }];
      const win = new BrowserWindow({ show: false, width: 320, height: 240,
        webPreferences: { backgroundThrottling: false, sandbox: true } });
      await win.loadURL('data:text/html,<style>body{background:teal;animation:p 1s infinite}@keyframes p{to{background:gray}}</style>');
      const ses = session.defaultSession;
      const register = ses.setDisplayMediaRequestHandler.bind(ses);
      ses.setDisplayMediaRequestHandler = handler => register(handler && ((req, callback) => {
        handler(req, result => callback(result?.video ? { video: win.webContents.mainFrame } : null));
      }));
    }, { first, output, inputs, subtitle, recording });
    const $ = selector => page.locator(selector);
    const cv = name => $('[data-cv="' + name + '"]:visible').first();
    const tab = name => $('[data-mode="' + name + '"]').click();
    const snap = async name => {
      await page.mouse.move(0, 0);
      await page.screenshot({ path: path.join(shots, name + '.png'), animations: 'disabled', scale: 'css', fullPage: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    };
    const done = async count => {
      await expect($('.cv-row[data-status=completed]')).toHaveCount(count, { timeout: 30000 });
      assert.equal(await $('#cv-notice').isVisible(), false);
    };
    const name = $('#cv-name'), panel = $('#cv-options');
    await snap('home');
    await $('.home-card[data-view=converter]').click();
    await expect(panel.locator('[name=format]')).toHaveValue('mp4');
    await snap('empty');
    await $('#help-button').click();
    await expect($('#converter-help')).toBeVisible();
    await page.keyboard.press('Escape');
    await cv('prefs').click();
    await expect($('#cv-form [name=previewSeconds]')).toHaveValue('30');
    await expect($('#cv-form [name=videoLimit]')).toHaveValue('2');
    await expect($('#cv-form [name=audioLimit]')).toHaveValue('5');
    await expect($('#cv-form [name=trash]')).not.toBeChecked();
    await expect($('#cv-form [name=trashCompressed]')).not.toBeChecked();
    const videoPreset = $('#cv-form [name=videoPreset]');
    const audioPreset = $('#cv-form [name=audioPreset]');
    await videoPreset.selectOption('device/iphone/480p');
    await audioPreset.selectOption('audio/mp3/high');
    await expect($('#cv-form [name=audio]')).toHaveValue('mp3');
    await $('#cv-form [name=video]').selectOption('mkv');
    await expect(videoPreset).toHaveValue('');
    await $('#cv-form [name=video]').selectOption('mp4');
    await audioPreset.selectOption('');
    await cv('shorter').click();
    await expect($('#cv-seconds')).toHaveValue('20');
    await cv('longer').click();
    await expect($('#cv-seconds')).toHaveValue('30');
    await $('#cv-form [name=previewSeconds]').fill('2');
    await $('#cv-form [name=audioLimit]').selectOption('3');
    await $('#cv-form [name=preserveTime]').check();
    await snap('preferences');
    await $('#cv-form [type=submit]').click();
    // Use an actual OS-backed File for the drag-and-drop preload bridge.
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.type = 'file'; input.id = 'test-file'; input.hidden = true;
      document.body.append(input);
    });
    const drop = async file => {
      await $('#test-file').setInputFiles(file);
      await page.evaluate(() => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(document.querySelector('#test-file').files[0]);
        document.querySelector('#cv-drop').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }));
      });
    };
    const broken = path.join(tmp, '损坏样片.mp4');
    await fs.writeFile(broken, 'invalid media');
    await drop(broken);
    await expect($('#cv-notice')).toBeVisible();
    await expect($('#cv-list .cv-row')).toHaveCount(0);
    await drop(first);
    await expect($('#cv-list .cv-row')).toHaveCount(1);
    await expect($('#cv-notice')).toBeHidden();
    await cv('choose').click();
    await cv('edit-audio').click();
    await $('#cv-draft [name=preset]').selectOption('audio/mp3/high');
    await cv('apply').click();
    await expect(panel.locator('[name=format]')).toHaveValue('mp3');
    await cv('clear').click();
    await tab('video');
    await expect($('#cv-list .cv-row')).toHaveCount(1);
    await cv('clear').click();
    await expect($('#cv-list .cv-row')).toHaveCount(0);
    await cv('directory').click();
    await cv('folder').click();
    await expect($('#cv-list .cv-row')).toHaveCount(2);
    await $('#cv-select').check();
    await cv('choose').click();
    await $('#cv-draft [name=preset]').selectOption('social/youtube/1440p');
    await page.keyboard.press('Escape');
    await expect(panel.locator('[name=fps]')).toHaveValue('0');
    await cv('choose').click();
    await $('#cv-draft [name=preset]').selectOption('video/mp4/480p');
    await cv('apply').click();
    await expect(panel.locator('[name=fps]')).toHaveValue('24');
    await cv('reset').click();
    await panel.locator('[name=format]').selectOption('mkv');
    await expect($('.cv-description').filter({ hasText: 'MKV' })).toHaveCount(2);
    await $('#cv-select').uncheck();
    await $('#cv-list .cv-file').first().click();
    await name.fill('山谷 · 成片');
    await panel.locator('details[data-group=tracks] summary').click();
    await panel.locator('[name=subtitleTrack]').selectOption('pick');
    await expect(panel.locator('[name=subtitleTrack]')).toHaveValue('external');
    const subtitleMode = panel.locator('[name=subtitleMode]');
    await subtitleMode.selectOption('burn');
    await expect(panel).toContainText('导出后无法关闭');
    await subtitleMode.selectOption('track');
    await expect(panel).toContainText('可在播放器中开关');
    await snap('queue');
    await cv('preview').click();
    await page.waitForFunction(() => document.querySelector('#cv-player video')?.readyState >= 2);
    await snap('preview');
    await page.keyboard.press('Escape');
    await cv('start').click();
    await done(2);
    const final = path.join(output, '山谷 · 成片.mkv');
    assert.equal((await probe({ ffmpeg, input: final })).subtitleTracks.length, 1);
    assert.ok(Math.abs((await fs.stat(final)).mtimeMs - (await fs.stat(first)).mtimeMs) < 10);
    await snap('completed');
    await tab('compress');
    await cv('files').click();
    await expect(name).toBeVisible();
    await panel.locator('[name=compression]').selectOption('percent');
    await name.fill('压缩');
    await panel.locator('details[data-group=codecs] summary').click();
    await snap('compress');
    await cv('start').click();
    await done(1);
    assert.ok((await fs.stat(path.join(output, '压缩.mp4'))).size < (await fs.stat(first)).size);
    await tab('merge');
    await cv('files').click();
    await expect($('#cv-merge [data-row=start]')).toBeDisabled();
    await expect(cv('start')).toBeDisabled();
    await expect(cv('preview')).toBeDisabled();
    await cv('clear').click();
    await cv('folder').click();
    await expect($('#cv-merge [data-row=start]')).toBeEnabled();
    await expect($('#cv-list .cv-row')).toHaveCount(2);
    await $('[data-row=up]').last().click();
    await expect($('.cv-file strong').first()).toHaveText(path.basename(second));
    await snap('merge');
    await cv('start').click();
    await done(1);
    const merged = await probe({ ffmpeg, input: path.join(output, '合并视频.mp4') });
    assert.ok(merged.duration > 4 && merged.width === 240 && merged.audioTracks.length);
    await tab('audio');
    await cv('files').click();
    await expect(name).toBeVisible();
    await panel.locator('[name=format]').selectOption('flac');
    await cv('preview').click();
    await page.waitForFunction(() => document.querySelector('#cv-player audio')?.readyState >= 2);
    await page.keyboard.press('Escape');
    await cv('start').click();
    await done(1);
    assert.equal((await probe({ ffmpeg, input: path.join(output, baseName(first) + '.flac') })).audioCodec, 'flac');
    await page.evaluate(() => document.getElementById('appearance-dark').click());
    await snap('audio-dark');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setSize(780, 620));
    await tab('video');
    await snap('narrow');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setSize(1220, 850));
    await page.evaluate(() => document.getElementById('appearance-dark').click());
    await tab('record');
    await snap('record');
    const record = action => $('[data-record=' + action + ']').click();
    await record('list');
    await expect($('[data-record=start]')).toBeEnabled();
    await app.evaluate(({ desktopCapturer }) => {
      const list = desktopCapturer.getSources;
      desktopCapturer.getSources = async () => {
        desktopCapturer.getSources = list;
        throw new Error('模拟来源失效');
      };
    });
    await record('list');
    await expect($('#cv-record [role=status]')).toContainText('模拟来源失效');
    await expect($('[data-record=start]')).toBeDisabled();
    await expect($('#cv-record select')).toBeHidden();
    await record('list'); await record('start');
    await expect($('[data-record=start]')).toHaveText('开始录制');
    await record('cancel');
    // Feed a private in-memory oscillator to the microphone branch. No hardware
    // is opened and the test signal is never connected to the speakers.
    await page.evaluate(() => {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
        const ctx = new AudioContext();
        const source = ctx.createOscillator(), dest = ctx.createMediaStreamDestination();
        source.connect(dest);
        source.start();
        await ctx.resume();
        return dest.stream;
      } });
    });
    await $('#cv-record input[type=checkbox]').check();
    await record('start');
    await expect($('[data-record=start]')).toHaveText('开始录制');
    await record('start');
    await expect($('[data-record=pause]')).toBeVisible();
    await expect($('#cv-record .cv-screen svg')).toBeHidden();
    await expect($('#cv-record time')).toHaveText('00:01', { timeout: 6000 });
    await record('pause');
    await expect($('[data-record=pause]')).toHaveText('继续');
    await snap('record-paused');
    await record('pause'); await record('start');
    await expect($('[data-record=import]')).toBeVisible();
    const capture = await probe({ ffmpeg, input: recording });
    assert.ok(capture.duration >= 0.8);
    assert.equal(capture.audioTracks.length, 1);
    await record('import');
    await expect($('#cv-list .cv-row')).toHaveCount(3);
    await $('#open-search').click();
    await $('#global-search').fill('音频提取');
    await expect($('#search-converter')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect($('#view-converter')).toBeVisible();
    await page.reload();
    await page.waitForSelector('body[data-initialized=true]');
    await $('.nav-item[data-view=converter]').click();
    await expect($('#cv-location span')).toHaveText(await fs.realpath(output));
    await cv('prefs').click();
    await expect($('#cv-form [name=audioLimit]')).toHaveValue('3');
    await page.keyboard.press('Escape');
    assert.deepEqual(errors, []);
    console.log('PASS: desktop navigation, preferences, folder, batch, previews, real video/audio, compression, ordered merge, recording a synthetic window, restart and light/dark layouts');
  } catch (error) {
    const page = app?.windows()[0];
    if (page) {
      console.error(await page.locator('#view-converter').innerText().catch(() => ''));
      await page.screenshot({ path: path.join(shots, 'failure.png'), scale: 'css' }).catch(() => {});
    }
    throw error;
  } finally {
    if (app) await app.close();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
function baseName(file) { return path.parse(file).name; }
verify().catch(error => { console.error(error); process.exitCode = 1; });
