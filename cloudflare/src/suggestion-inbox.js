import {inboxPath, SuggestionError} from './suggestion-store.js';

const pageSize = 20;
const pageOf = id => Math.ceil(id / pageSize);
const emptyInbox = () => ({version: 1, latestId: 0, readThrough: 0, unreadCount: 0, lastOpenedId: 0, items: []});

export async function loadInbox(state, member) {
  const inbox = await state.read(inboxPath(member), emptyInbox());
  const {latestId, readThrough, unreadCount, lastOpenedId, items} = inbox;
  if (![latestId, readThrough, unreadCount, lastOpenedId].every(value => Number.isSafeInteger(value) && value >= 0) ||
    pageOf(latestId) > 99999999 || readThrough > latestId || lastOpenedId > latestId || unreadCount > latestId - readThrough ||
    !Array.isArray(items) || items.length !== (latestId ? (latestId - 1) % pageSize + 1 : 0)) throw new Error('Invalid suggestion inbox');
  return inbox;
}

// Keep the newest page in the head so badge reads and most comment writes
// touch a single inbox record. Full pages keep their number when archived.
export async function notifyComment(tx, member, event) {
  const inbox = await loadInbox(tx, member);
  if (inbox.items.length === pageSize) {
    const path = inboxPath(member, pageOf(inbox.latestId));
    if (await tx.read(path) !== null) throw new Error('Occupied inbox page');
    tx.write(path, {version: 1, items: inbox.items});
    inbox.items = [];
  }
  inbox.latestId++;
  if (pageOf(inbox.latestId) > 99999999) throw new Error('Suggestion inbox full');
  inbox.unreadCount++;
  inbox.items.unshift({...event, id: inbox.latestId, read: false});
  tx.write(inboxPath(member), inbox);
}

async function getPage(state, member, inbox, page) {
  if (page === pageOf(inbox.latestId)) return inbox;
  const record = await state.read(inboxPath(member, page));
  if (record?.items?.length !== pageSize) throw new Error('Missing inbox page');
  return record;
}

export async function listNotifications(store, member, cursor) {
  const state = await store.snapshot(), inbox = await loadInbox(state, member);
  const latestPage = pageOf(inbox.latestId), page = cursor ?? latestPage;
  if (page > latestPage) throw new SuggestionError('此分页不存在', 404);
  const {items} = await getPage(state, member, inbox, page);
  return {
    items: items.map(item => ({...item, read: item.read || item.id <= inbox.readThrough})),
    nextCursor: page > 1 ? page - 1 : null, latestId: inbox.latestId, unreadCount: inbox.unreadCount
  };
}

export function markNotifications(store, member, input) {
  const all = input.throughId !== undefined;
  const id = all ? input.throughId : input.id;
  if ((all && input.id !== undefined) || !Number.isSafeInteger(id) || id < (all ? 0 : 1)) throw new SuggestionError('消息编号无效');
  return store.transaction(async tx => {
    const inbox = await loadInbox(tx, member);
    if (id > inbox.latestId) throw new SuggestionError('未找到这条消息', 404);
    if (id <= inbox.readThrough) return {unreadCount: inbox.unreadCount};
    if (all) {
      // A new delivery since the list was opened remains unread. If another
      // device has also opened a newer item, refresh the stale list first.
      if (id < inbox.lastOpenedId) throw new SuggestionError('消息已有更新，请刷新后重试', 409);
      inbox.readThrough = id;
      inbox.unreadCount = inbox.latestId - id;
    } else {
      const page = pageOf(id), record = await getPage(tx, member, inbox, page);
      const item = record.items.find(item => item.id === id);
      if (!item) throw new Error('Missing indexed notification');
      if (item.read) return {unreadCount: inbox.unreadCount};
      item.read = true;
      inbox.lastOpenedId = Math.max(id, inbox.lastOpenedId);
      inbox.unreadCount--;
      if (record !== inbox) tx.write(inboxPath(member, page), record);
    }
    tx.write(inboxPath(member), inbox);
    return {unreadCount: inbox.unreadCount};
  });
}
