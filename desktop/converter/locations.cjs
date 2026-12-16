'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Keep the selected destination and the list of explicitly chosen folders together.
// IDs are session-local capabilities. Only native picker results can extend the list.
function createLocations({ userData, pick, directoryPath, signal }) {
  const store = path.join(userData, 'converter-directory.json');
  const entries = new Map();
  let active = null;
  let loaded = false;
  let transactions = Promise.resolve();

  async function load() {
    if (loaded) return;
    let saved;
    try { saved = JSON.parse(await fs.readFile(store, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    const paths = new Set([saved?.path, ...(Array.isArray(saved?.folders) ? saved.folders : [])]);
    for (const folder of paths) {
      if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.includes('\0')) continue;
      const id = randomUUID();
      entries.set(id, folder);
      if (saved.path === folder) active = id;
    }
    loaded = true;
  }

  async function persist(next, selected) {
    const temporary = store + '.' + randomUUID();
    try {
      const data = { path: next.get(selected) || null, folders: [...next.values()] };
      await fs.writeFile(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
      signal.throwIfAborted();
      await fs.rename(temporary, store);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    entries.clear();
    for (const [id, folder] of next) entries.set(id, folder);
    active = selected;
  }

  async function available(folder) {
    try { return (await directoryPath(folder)) === folder; }
    catch { return false; }
  }

  async function update(action, id, chosen) {
    signal.throwIfAborted();
    await load();
    signal.throwIfAborted();
    if (action === 'folders') {
      return Promise.all([...entries].map(async ([id, folder]) =>
        ({ id, path: folder, available: await available(folder) })));
    }
    if (action === 'lastDirectory') {
      const folder = entries.get(active);
      return folder && await available(folder) ? { id: active, path: folder } : null;
    }
    const next = new Map(entries);
    if (action === 'removeFolder') {
      if (!next.delete(id)) throw new Error('未找到已添加的文件夹。');
      await persist(next, active === id ? null : active);
      return;
    }
    let folder;
    if (action === 'useFolder') {
      folder = next.get(id);
      if (!folder || !await available(folder)) throw new Error('文件夹不可用，请重新添加。');
    } else {
      folder = await directoryPath(chosen);
      id = [...next].find(([, stored]) => stored === folder)?.[0] || randomUUID();
      next.set(id, folder);
    }
    const onlyAdd = action === 'addFolder';
    await persist(next, onlyAdd ? active : id);
    return onlyAdd ? { id, path: folder, available: true } : { id, path: folder };
  }

  async function request(action, id) {
    let chosen;
    if (action === 'directory' || action === 'addFolder') {
      [chosen] = await pick({
        title: action === 'directory' ? '选择保存目录' : '添加可用文件夹',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (!chosen) return null;
    }
    const task = transactions.then(() => update(action, id, chosen));
    transactions = task.catch(() => {});
    return task;
  }

  return { request, get: id => entries.get(id), async dispose() { await transactions; entries.clear(); } };
}

module.exports = { createLocations };
