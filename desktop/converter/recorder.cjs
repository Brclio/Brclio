'use strict';

const fs = require('node:fs/promises');
const { lstatSync } = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const { fileURLToPath } = require('node:url');
const { isLocalDocument } = require('../trusted-url.cjs');

// The list is only fetched on request. A selection can grant one capture to
// the local, top-level Brclio window, never to an embedded document.
function createRecorder({ getWindow, indexURL, dialog, desktopCapturer, ffmpeg, shell }) {
  let sources = [], pending, recording, finished, disposed = false;
  function lastFile() {
    if (!finished) return;
    try {
      const stat = lstatSync(finished.output, { bigint: true });
      if (stat.isFile() && ['dev', 'ino', 'size', 'mtimeNs', 'birthtimeNs'].every(k => stat[k] === finished.stat[k])) {
        return finished.output;
      }
    } catch { /* Removed or no longer accessible. */ }
    finished = undefined;
  }
  const session = getWindow().webContents.session;
  session.setDisplayMediaRequestHandler((request, callback) => {
    const frame = getWindow()?.webContents.mainFrame;
    if (!pending || !frame || frame !== request.frame || !isLocalDocument(frame.url, fileURLToPath(indexURL)) ||
        !request.userGesture || !request.videoRequested || request.audioRequested || Date.now() > pending.until) {
      callback(null);
      return;
    }
    const { source } = pending;
    pending = null;
    recording.captured = true;
    callback({ video: source });
  });

  async function prepare(id) {
    if (recording) throw new Error('请先停止当前录制。');
    const source = sources.find(item => item.id === id);
    if (!source) throw new Error('请重新选择屏幕或窗口。');
    const result = await dialog.showSaveDialog(getWindow(), {
      title: '选择录屏保存位置', defaultPath: 'Brclio 录屏 ' + new Date().toISOString().replace(/[:.]/g, '-') + '.webm',
      filters: [{ name: 'WebM 视频', extensions: ['webm'] }],
    });
    if (disposed || result.canceled || !result.filePath) return null;
    const output = /\.webm$/i.test(result.filePath) ? result.filePath : result.filePath + '.webm';
    if (await fs.lstat(output).catch(() => null)) throw new Error('同名文件已存在，请更换文件名。');
    const stage = await fs.mkdtemp(path.join(path.dirname(output), '.brclio-record-'));
    const raw = path.join(stage, 'stream.webm');
    try {
      const file = await fs.open(raw, 'wx', 0o600);
      if (disposed || recording || !sources.includes(source)) { await file.close(); throw new Error('录制已取消。'); }
      finished = undefined;
      recording = { stage, raw, output, source, file, bytes: 0, writing: Promise.resolve() };
      return { output };
    } catch (error) {
      await fs.rm(stage, { recursive: true, force: true });
      throw error;
    }
  }

  async function finish() {
    pending = null;
    const current = recording;
    if (!current) return null;
    if (current.closing) return current.closing;
    const { file, raw, stage, output } = current;
    current.closing = (async () => {
      try {
        try { await current.writing; } finally { await file.close(); }
        if (!current.bytes) return null;
        // MediaRecorder writes a live WebM without a seek index. Remux in a
        // private directory, retaining the original stream if remuxing fails.
        const indexed = path.join(stage, 'indexed.webm');
        let source = raw;
        try {
          await run(ffmpeg, ['-nostdin', '-n', '-abort_on', 'empty_output', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'matroska',
            '-i', raw, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', indexed], { windowsHide: true });
          source = indexed;
        } catch { /* The live stream is still playable. */ }
        try { await fs.link(source, output); }
        catch (error) {
          if (error.code === 'EEXIST') throw error;
          await fs.copyFile(source, output, fs.constants.COPYFILE_EXCL);
        }
        const stat = await fs.lstat(output, { bigint: true });
        if (!stat.isFile() || !stat.size) throw new Error('录制文件无效。');
        current.published = true;
        finished = { output, stat };
        return { output, indexed: source === indexed };
      } catch {
        throw new Error('无法保存录屏。可从以下位置找回已录制的片段\n' + raw);
      } finally {
        if (!current.wrote || current.published) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
        recording = null;
      }
    })();
    return current.closing;
  }

  async function request(action, payload = {}) {
    if (disposed) throw new Error('录制工具已关闭。');
    switch (action) {
      case 'recordSources':
        sources = [];
        sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
        return sources.map(({ id, name }) => ({ id, name }));
      case 'recordPrepare': return prepare(payload.id);
      case 'recordArm':
        if (!recording || recording.closing || recording.armed) throw new Error('请先选择录屏保存位置。');
        recording.armed = true;
        pending = { source: recording.source, until: Date.now() + 15000 };
        return;
      case 'recordWrite': {
        const entry = recording;
        const data = payload.data;
        if (!entry?.captured || entry.closing || !(data instanceof Uint8Array) || !data.length || data.length > 4 * 1024 * 1024) {
          throw new Error('录制数据无效。');
        }
        entry.wrote = true;
        entry.writing = entry.writing.then(async () => { await entry.file.writeFile(data); entry.bytes += data.length; });
        return entry.writing;
      }
      case 'recordFinish': return finish();
      case 'recordReveal': {
        const output = lastFile();
        if (output) shell.showItemInFolder(output);
        return;
      }
      default: throw new Error('未知的录制操作。');
    }
  }
  return {
    request, hasActive: () => Boolean(recording), lastFile,
    async dispose() {
      disposed = true;
      sources = [];
      session.setDisplayMediaRequestHandler(null);
      await finish();
    },
  };
}
module.exports = { createRecorder };
