import {digest} from './accounts-crypto.js';
import {uuidPattern} from './feedback-store.js';
import {json, rateLimit, readJSON} from './http.js';
import {isVerifiedAdmin} from './membership.js';
import {commentPagePath, createSuggestionStore, headPath, indexPath, SuggestionError, topicDirectory} from './suggestion-store.js';
import {listNotifications, loadInbox, markNotifications, notifyComment} from './suggestion-inbox.js';

export const suggestionPrefix = '/api/account/suggestions';
// At the maximum text lengths both responses fit the desktop bridge's 128 KiB limit.
const topicsPerPage = 10, commentsPerPage = 20;
const maxPage = 99999999;
const routeMethods = {
  topics: ['GET', 'POST'], detail: ['GET'], rating: ['PUT'], completion: ['PUT'], comments: ['POST'],
  notifications: ['GET'], markRead: ['PUT']
};

function suggestionRoute(suffix) {
  if (!suffix) return {action: 'topics'};
  if (suffix === '/notifications') return {action: 'notifications'};
  if (suffix === '/notifications/read') return {action: 'markRead'};
  const match = /^\/([0-9a-f-]{36})(?:\/(rating|completion|comments))?$/.exec(suffix);
  if (!match || !uuidPattern.test(match[1])) throw new SuggestionError('未找到建议页面', 404);
  return {id: match[1], action: match[2] || 'detail'};
}

function textField(value, limit, label, optional = false) {
  if (optional && value == null) return '';
  if (typeof value !== 'string' || value.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)) {
    throw new SuggestionError(label + '格式无效或超过 ' + limit + ' 字');
  }
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (!optional && !text) throw new SuggestionError('请填写' + label);
  return text;
}
function requestId(input) {
  if (typeof input.requestId !== 'string' || !uuidPattern.test(input.requestId)) throw new SuggestionError('提交编号无效');
  return input.requestId;
}
function authorName(profile) {
  for (const value of [profile.nickname, profile.username]) {
    if (typeof value !== 'string' || value.length > 80) continue;
    const name = value.trim();
    if (name && !/[\p{Cc}\p{Zl}\p{Zp}\ud800-\udfff]/u.test(name) && !/[^\s@]+@[^\s@]+/.test(name.normalize('NFKC'))) return name;
  }
  return 'Brclio 用户';
}
function pageNumber(value) { return Number.isInteger(value) && value > 0 && value <= maxPage; }
function parseCursor(url) {
  const values = url.searchParams.getAll('cursor');
  if (!values.length) return null;
  if (values.length !== 1 || !/^[1-9][0-9]{0,7}$/.test(values[0])) throw new SuggestionError('分页参数无效');
  return Number(values[0]);
}
function total(head) {
  if (head === null) return 0;
  if (!Number.isSafeInteger(head.count) || head.count < 1) throw new Error('Invalid suggestion count');
  return head.count;
}
async function listPage(state, count, size, pathFor, cursor) {
  const last = Math.ceil(count / size);
  if (!last && cursor === null) return {items: [], nextCursor: null};
  const number = cursor ?? last;
  if (number > last) throw new SuggestionError('此分页不存在', 404);
  const page = await state.read(pathFor(number));
  if (!Array.isArray(page?.items) || page.items.length !== Math.min(size, count - size * (number - 1))) throw new Error('Invalid suggestion page');
  return {items: page.items, nextCursor: number > 1 ? number - 1 : null};
}
async function appendItem(tx, count, size, pathFor, item) {
  const number = Math.floor(count / size) + 1;
  if (!pageNumber(number)) throw new Error('Suggestion index full');
  const path = pathFor(number), existing = await tx.read(path);
  const offset = count % size;
  if (offset === 0 ? existing !== null : !Array.isArray(existing?.items) || existing.items.length !== offset) throw new Error('Invalid suggestion page');
  tx.write(path, {version: 1, items: [item, ...(existing?.items || [])]});
  return number;
}
async function locateTopic(state, id, location) {
  if (!location) throw new SuggestionError('未找到这条建议', 404);
  if (!pageNumber(location.page)) throw new Error('Invalid suggestion location');
  const path = indexPath(location.page), page = await state.read(path);
  const topic = page?.items.find(item => item.id === id);
  if (!topic) throw new Error('Missing indexed suggestion');
  return {topic, page, path};
}
function publicTopic(topic) {
  const {id, title, category, description, author, createdAt, ratingCount, commentCount} = topic;
  return {id, title, category, description, author, createdAt, ratingCount, commentCount, completed: topic.completed === true,
    averageRating: ratingCount ? topic.ratingUnits / (ratingCount * 2) : null};
}
const votePath = (directory, member) => directory + '/ratings/' + member + '.json';
async function personalTopic(state, topic, directory, member) {
  const vote = await state.read(votePath(directory, member));
  return {...publicTopic(topic), myRating: vote?.rating ?? null};
}
async function listTopics(store, cursor) {
  const state = await store.snapshot();
  const page = await listPage(state, total(await state.read(headPath)), topicsPerPage, indexPath, cursor);
  return {items: page.items.map(publicTopic), nextCursor: page.nextCursor};
}
async function detail(store, id, directory, member, cursor) {
  const state = await store.snapshot();
  const {topic} = await locateTopic(state, id, await state.read(directory + '/location.json'));
  const [suggestion, comments] = await Promise.all([
    personalTopic(state, topic, directory, member),
    listPage(state, topic.commentCount, commentsPerPage, page => commentPagePath(directory, page), cursor)
  ]);
  return {suggestion, comments: comments.items, nextCursor: comments.nextCursor, supportsReplies: true};
}
async function createTopic(store, input, member, author) {
  const id = requestId(input), directory = topicDirectory(id), locationPath = directory + '/location.json';
  const title = textField(input.title, 100, '建议名称'), category = textField(input.category, 40, '类别', true);
  const description = textField(input.description, 3000, '描述');
  const createdAt = new Date().toISOString();
  return store.transaction(async tx => {
    const location = await tx.read(locationPath);
    if (location) {
      const {topic} = await locateTopic(tx, id, location);
      if (topic.member !== member || topic.title !== title || topic.category !== category || topic.description !== description) throw new SuggestionError('提交编号已使用', 409);
      return {suggestion: await personalTopic(tx, topic, directory, member)};
    }
    const topic = {id, title, category, description, member, author, createdAt, completed: false, ratingCount: 0, ratingUnits: 0, commentCount: 0};
    const count = total(await tx.read(headPath));
    const page = await appendItem(tx, count, topicsPerPage, indexPath, topic);
    tx.write(locationPath, {version: 1, page});
    tx.write(headPath, {version: 1, count: count + 1});
    return {suggestion: {...publicTopic(topic), myRating: null}};
  });
}
function canManageSuggestions(session, env) {
  return isVerifiedAdmin(session.snapshot, session.id, session.profile, env);
}
async function setCompletion(store, id, directory, member, completed) {
  if (typeof completed !== 'boolean') throw new SuggestionError('建议完成状态无效');
  return store.transaction(async tx => {
    const {topic, path, page} = await locateTopic(tx, id, await tx.read(directory + '/location.json'));
    if ((topic.completed === true) !== completed) {
      topic.completed = completed;
      tx.write(path, page);
    }
    return {suggestion: await personalTopic(tx, topic, directory, member)};
  });
}
async function rateTopic(store, id, directory, member, rating) {
  if (typeof rating !== 'number' || !Number.isInteger(rating * 2) || rating < 0.5 || rating > 5) throw new SuggestionError('请按半星选择 0.5 至 5 星');
  return store.transaction(async tx => {
    const {topic, path, page} = await locateTopic(tx, id, await tx.read(directory + '/location.json'));
    const vote = votePath(directory, member), previous = await tx.read(vote);
    if (previous?.rating !== rating) {
      topic.ratingUnits += (rating - (previous?.rating || 0)) * 2;
      if (!previous) topic.ratingCount++;
      tx.write(vote, {version: 1, rating});
      tx.write(path, page);
    }
    return {suggestion: {...publicTopic(topic), myRating: rating}};
  });
}
const receiptPath = (directory, id) => directory + '/comments/by-id/' + id + '.json';
const excerpt = text => Array.from(text).slice(0, 120).join('');

async function storedComment(tx, directory, id, receipt) {
  if (!pageNumber(receipt.page)) throw new Error('Invalid comment location');
  const comments = await tx.read(commentPagePath(directory, receipt.page));
  const comment = comments?.items.find(item => item.id === id);
  if (!comment) throw new Error('Missing indexed comment');
  return comment;
}

async function addComment(store, id, directory, input, member, author) {
  const commentId = requestId(input), text = textField(input.text, 1000, '评论');
  const parentId = input.replyToId ?? null;
  if (parentId !== null && (typeof parentId !== 'string' || !uuidPattern.test(parentId) || parentId === commentId)) throw new SuggestionError('回复的评论编号无效');
  const createdAt = new Date().toISOString();
  const result = await store.transaction(async tx => {
    const {topic, path, page} = await locateTopic(tx, id, await tx.read(directory + '/location.json'));
    // The caller's rating only shapes the response. Read it once from the
    // successful attempt's pinned snapshot after the atomic commit.
    const loadSuggestion = () => personalTopic(tx, topic, directory, member);
    const receipt = await tx.read(receiptPath(directory, commentId));
    if (receipt) {
      const stored = await storedComment(tx, directory, commentId, receipt);
      if (receipt.member !== member || stored.text !== text || (stored.replyTo?.id ?? null) !== parentId) throw new SuggestionError('提交编号已使用', 409);
      return {loadSuggestion, comment: stored};
    }
    let parentMember = null, replyTo = null;
    if (parentId) {
      const parentReceipt = await tx.read(receiptPath(directory, parentId));
      if (!parentReceipt) throw new SuggestionError('未找到要回复的评论', 404);
      const parent = await storedComment(tx, directory, parentId, parentReceipt);
      replyTo = {id: parent.id, author: parent.author, text: excerpt(parent.text)};
      parentMember = parentReceipt.member;
    }
    const comment = {id: commentId, author, text, createdAt, replyTo};
    const number = await appendItem(tx, topic.commentCount, commentsPerPage, n => commentPagePath(directory, n), comment);
    topic.commentCount++;
    tx.write(path, page);
    tx.write(receiptPath(directory, commentId), {version: 1, page: number, member});
    const notification = {topicId: id, topicTitle: topic.title, commentId, commentPage: number, author, text: excerpt(text), createdAt};
    if (parentMember && parentMember !== member) {
      await notifyComment(tx, parentMember, {...notification, type: 'reply'});
    }
    if (topic.member !== member && topic.member !== parentMember) {
      await notifyComment(tx, topic.member, {...notification, type: 'comment'});
    }
    return {loadSuggestion, comment};
  }, parentId ? 2 : 3); // Replies can read an older parent page and roll an inbox page in one attempt.
  return {suggestion: await result.loadSuggestion(), comment: result.comment};
}

function suggestionStore(env, dependencies, signal) {
  return dependencies.suggestionStore || createSuggestionStore(env, dependencies.suggestionFetchImpl || dependencies.fetchImpl, undefined, signal);
}

// Optional board information must not hold up sign-in when a repository is slow.
async function withSessionDeadline(read) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(controller.signal.reason);
    }, 2500);
  });
  try { return await Promise.race([read(controller.signal), deadline]); }
  finally { clearTimeout(timer); }
}

export function suggestionManagementHint(session, env) {
  return withSessionDeadline(() => canManageSuggestions(session, env)).catch(() => false);
}

export function suggestionUnreadCount(env, dependencies, userId) {
  return withSessionDeadline(async signal => {
    const state = await suggestionStore(env, dependencies, signal).snapshot();
    signal.throwIfAborted();
    const inbox = await loadInbox(state, await digest(userId));
    return inbox.unreadCount;
  });
}

export async function handleSuggestions(request, env, session, dependencies) {
  try {
    const url = new URL(request.url), suffix = url.pathname.slice(suggestionPrefix.length);
    const {id, action} = suggestionRoute(suffix), methods = routeMethods[action];
    if (!methods.includes(request.method)) return json({error: '不支持的请求方法'}, 405, {Allow: methods.join(', ')});
    if ([...url.searchParams.keys()].some(key => request.method !== 'GET' || key !== 'cursor')) throw new SuggestionError('查询参数无效');
    const store = suggestionStore(env, dependencies);
    const directory = id && topicDirectory(id);
    if (request.method === 'GET') {
      const cursor = parseCursor(url);
      if (action === 'notifications') return json({userId: session.id, ...await listNotifications(store, await digest(session.id), cursor)});
      return json(id ? await detail(store, id, directory, await digest(session.id), cursor) : await listTopics(store, cursor));
    }
    let input;
    try { input = await readJSON(request, 32768); }
    catch (error) { throw new SuggestionError('请求格式或大小无效', error instanceof RangeError ? 413 : 400); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SuggestionError('请求格式无效');
    if ((action === 'completion' || input.expectedUserId !== undefined) && input.expectedUserId !== session.id) throw new SuggestionError('当前账号已变更，请重新打开建议广场', 409);
    const bucket = action === 'markRead' ? 'suggestion-inbox:' : 'suggestions:';
    if (!await rateLimit(env, 'ACCOUNT_AUTH_LIMITER', bucket + session.id, 10)) return json({error: '操作过于频繁，请稍后重试'}, 429, {'Retry-After': '60'});
    const member = await digest(session.id), author = authorName(session.profile);
    if (action === 'markRead') return json(await markNotifications(store, member, input));
    if (!id) return json(await createTopic(store, input, member, author));
    if (action === 'completion') {
      if (!await canManageSuggestions(session, env)) throw new SuggestionError('仅管理员可标记建议完成状态', 403);
      return json(await setCompletion(store, id, directory, member, input.completed));
    }
    if (action === 'rating') return json(await rateTopic(store, id, directory, member, input.rating));
    return json(await addComment(store, id, directory, input, member, author));
  } catch (error) {
    if (error instanceof SuggestionError) return json({error: error.message}, error.status);
    return json({error: '建议广场暂不可用，请稍后重试'}, 503);
  }
}
