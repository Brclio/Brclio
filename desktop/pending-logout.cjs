'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { protectionAvailable } = require('./membership-cache.cjs');

const tokenId = token => crypto.createHash('sha256').update(token).digest('hex');

function createPendingLogout({ directory, safeStorage }) {
  const folder = path.join(directory, 'pending-logouts');
  const tokens = new Map();
  let running, timer, requested = false, closed = false, delay = 5000;

  async function enqueue(token) {
    if (typeof token !== 'string' || !token) return;
    const id = tokenId(token);
    tokens.set(id, token);
    const temporary = path.join(folder, crypto.randomUUID() + '.tmp');
    try {
      if (!await protectionAvailable(safeStorage)) return;
      const encrypted = await safeStorage.encryptStringAsync(token);
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, encrypted, { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, path.join(folder, id));
    } catch { /* Continue in memory if the OS keychain or disk is unavailable. */ }
    finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
  }

  async function drain(revoke) {
    const ids = new Set(tokens.keys());
    let retry = false;
    try {
      for (const name of await fs.readdir(folder)) if (/^[a-f0-9]{64}$/.test(name)) ids.add(name);
    } catch (error) { retry = error.code !== 'ENOENT'; }
    for (const id of ids) {
      if (closed) break;
      const file = path.join(folder, id);
      try {
        let token = tokens.get(id);
        if (!token) {
          if (!await protectionAvailable(safeStorage)) { retry = true; continue; }
          if ((await fs.stat(file)).size > 64 * 1024) continue;
          token = (await safeStorage.decryptStringAsync(await fs.readFile(file))).result;
          if (typeof token !== 'string' || tokenId(token) !== id) continue;
        }
        // The caller sends only this queued credential, even after an account switch.
        try { await revoke(token); }
        catch (error) { if (error?.status !== 401) throw error; }
        await fs.rm(file, { force: true });
        tokens.delete(id);
      } catch { retry = true; }
    }
    return retry;
  }

  function flush(revoke) {
    if (closed) return Promise.resolve();
    clearTimeout(timer);
    if (running) { requested = true; return running; }
    running = (async () => {
      let retry;
      do {
        requested = false;
        retry = await drain(revoke);
      } while (requested && !closed);
      if (retry && !closed) {
        timer = setTimeout(() => void flush(revoke), delay);
        timer.unref?.();
        delay = Math.min(300000, delay * 2);
      } else delay = 5000;
    })().finally(() => { running = null; });
    return running;
  }

  return { enqueue, flush, close() { closed = true; clearTimeout(timer); } };
}

module.exports = { createPendingLogout };
