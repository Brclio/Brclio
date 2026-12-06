/* Brclio desktop chat drafts · © Brclio · CC BY-NC-SA 4.0 */
(() => {
  'use strict';
  const formats = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);
  const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
  let opening;

  function database() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const request = indexedDB.open('brclio-chat-drafts-v1', 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('drafts');
          request.result.createObjectStore('images');
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); opening = undefined; };
          db.onclose = () => { opening = undefined; };
          resolve(db);
        };
      }).catch(error => { opening = undefined; throw error; });
    }
    return opening;
  }

  function read(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function transact(owner, mode, operation) {
    if (!validId(owner)) throw new Error('聊天草稿缺少账号');
    const db = await database();
    const tx = db.transaction(['drafts', 'images'], mode, {durability: 'strict'});
    const drafts = tx.objectStore('drafts'), images = tx.objectStore('images');
    const finished = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error('本机草稿事务已中断'));
    });
    const work = read(drafts.get(owner)).then(previous => operation(previous, drafts, images)).catch(error => {
      // A synchronous put/clone error must also roll back any earlier requests in this transaction.
      try { tx.abort(); } catch { /* Already aborted by IndexedDB. */ }
      throw error;
    });
    const [result] = await Promise.all([work, finished]);
    return result;
  }

  function load(owner) {
    return transact(owner, 'readonly', async (record, _drafts, images) => {
      if (!record) return null;
      const restored = await Promise.all(record.imageIds.map(async id => {
        const image = await read(images.get([owner, id]));
        if (!image) throw new Error('本机草稿图片缺失');
        const file = new File([image.blob], image.name, {type: image.mime, lastModified: image.lastModified});
        return {id, mime: image.mime, file};
      }));
      return {text: record.text, clientId: record.clientId, images: restored};
    });
  }

  async function save(owner, draft) {
    const {text, clientId} = draft;
    if (typeof text !== 'string' || text.length > 4000 || (clientId !== null && !validId(clientId)) ||
        !Array.isArray(draft.images) || draft.images.length > 8) throw new Error('聊天草稿格式无效');
    // Capture the form at call time. A later keystroke or removal may mutate it before the database opens.
    const items = draft.images.map(({id, file, mime}) => {
      if (!validId(id) || !(file instanceof File) || !formats.has(mime) ||
          file.size <= 0 || file.size >= 100000000) throw new Error('聊天草稿图片格式或大小无效');
      return {id, file, mime};
    });
    const imageIds = items.map(item => item.id);
    if (new Set(imageIds).size !== items.length) throw new Error('聊天草稿图片编号重复');
    await transact(owner, 'readwrite', (previous, drafts, images) => {
      const previousIds = previous?.imageIds || [];
      for (const id of previousIds) {
        if (!imageIds.includes(id)) images.delete([owner, id]);
      }
      for (const {id, file, mime} of items) {
        if (previousIds.includes(id)) continue;
        images.put({blob: file.slice(), name: file.name, mime, lastModified: file.lastModified}, [owner, id]);
      }
      if (text || imageIds.length) drafts.put({text, clientId, imageIds}, owner);
      else drafts.delete(owner);
    });
  }

  async function clear(owner, expectedClientId) {
    if (!validId(expectedClientId)) throw new Error('聊天草稿缺少发送编号');
    return transact(owner, 'readwrite', (previous, drafts, images) => {
      if (!previous || previous.clientId !== expectedClientId) return false;
      for (const id of previous.imageIds) images.delete([owner, id]);
      drafts.delete(owner);
      return true;
    });
  }

  window.BrclioChatDraftStore = {load, save, clear};
})();
