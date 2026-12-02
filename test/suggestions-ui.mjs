import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {chromium} from '@playwright/test';
import {handleAccount} from '../cloudflare/src/accounts.js';
import {digest, seal} from '../cloudflare/src/accounts-crypto.js';
import {repositoryFixture} from '../cloudflare/test/fixtures/private-record-store.js';
import accountClient from '../desktop/account.cjs';

const origin = 'https://brclio-suggestions.test';
const endpoint = '/api/account/suggestions';
const allow = {limit: async () => ({success: true})};
const env = {
  SESSION_SECRET: 'isolated-suggestions-browser-test-secret',
  ACCOUNT_LIMITER: allow, ACCOUNT_AUTH_LIMITER: allow
};

function launchBrowser() {
  return chromium.launch({
    executablePath: process.env.BRCLIO_CHROME || (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  });
}

async function fixtureAccount(id, mode, nickname) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const sid = id + '-test-session';
  const token = await seal({typ: 'account', id, sid, csrf: id + '-csrf', mode, exp}, env.SESSION_SECRET);
  return {token, records: {
    [`users/${id}/credentials.json`]: {sessions: {[await digest(sid)]: {mode, exp}}},
    [`users/${id}/profile.json`]: {id, username: id, nickname, email: id + '@example.test'}
  }};
}

test('browser and desktop users share suggestions, ratings, replies and private notifications', async t => {
  const alice = await fixtureAccount('alice', 'web', '阿梨');
  const bob = await fixtureAccount('bob', 'native', '小波');
  const accounts = repositoryFixture({...alice.records, ...bob.records});
  const suggestions = repositoryFixture({}, undefined, 'suggestions');
  const deps = {accountStore: accounts.store, suggestionStore: suggestions.store};
  const dispatch = request => handleAccount(request, env, deps);
  const desktop = accountClient.createAccountClient({
    store: {read: async () => bob.token, write: async () => assert.fail('suggestions must preserve the session')},
    fetch: (url, init) => dispatch(new Request(url, init))
  });

  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [], boardCalls = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const input = route.request(), url = new URL(input.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/account/')) {
      const result = await dispatch(new Request(url, {
        headers: await input.allHeaders(), method: input.method(), body: input.postData()
      }));
      if (url.pathname.startsWith(endpoint)) boardCalls.push({path: url.pathname, method: input.method()});
      return route.fulfill({status: result.status, headers: Object.fromEntries(result.headers), body: await result.text()});
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const contentTypes = {html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', svg: 'image/svg+xml'};
    try {
      await route.fulfill({contentType: contentTypes[file.split('.').pop()], body: await readFile(new URL('../web/' + file, import.meta.url))});
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await route.fulfill({status: 404, body: ''});
    }
  });
  const openBoard = () => page.locator('[data-view="suggestions"]:visible').first().click();
  await page.goto(origin);
  await page.locator('body[data-ready=true]').waitFor();
  await page.locator('#manual-paths').fill('/tmp/suggestion-test.txt');
  assert.deepEqual(boardCalls, []);
  await openBoard();
  const board = page.locator('#view-suggestions');
  await board.getByRole('button', {name: '登录账号'}).waitFor();
  assert.equal(await board.getByRole('button', {name: '发布建议'}).isVisible(), false);

  await page.context().addCookies([{url: origin, name: '__Host-brclio_user', value: alice.token, secure: true, httpOnly: true}]);
  await page.locator('#account-button').click();
  await page.locator('#account-logout').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-view="copy"]:visible').first().click();
  assert.equal(await page.locator('#manual-paths').inputValue(), '/tmp/suggestion-test.txt');
  await page.locator('#open-search').click();
  await page.locator('#global-search').fill('评分');
  await page.locator('#global-search').press('Enter');
  await board.getByRole('button', {name: '写建议'}).click();
  await board.getByLabel('建议名称').fill('导出自选格式');
  await board.getByLabel('描述', {exact: true}).fill('保留 <draft> 的换行和空格。');
  await board.getByRole('button', {name: '发布建议'}).click();
  const article = board.getByRole('article').filter({hasText: '导出自选格式'});
  await article.getByText('保留 <draft> 的换行和空格。', {exact: true}).waitFor();
  await article.getByRole('button', {name: /评分与讨论/}).click();

  const discussion = page.locator('dialog.sg-discussion[open]');
  const radio = stars => discussion.getByRole('radio', {name: stars + ' 星', exact: true});
  async function rate(stars) {
    const receipt = page.waitForResponse(response => response.url().endsWith('/rating') && response.request().method() === 'PUT');
    await radio(stars).click();
    const response = await receipt;
    assert.equal(response.status(), 200);
    return (await response.json()).suggestion;
  }
  const first = await rate(0.5);
  assert.equal(first.ratingCount, 1);
  assert.equal(first.averageRating, 0.5);
  const {items} = await desktop.request({path: endpoint});
  assert.equal(items.length, 1);
  assert.equal(items[0].id, first.id);
  assert.equal(items[0].author, '阿梨');
  const detail = endpoint + '/' + first.id;
  const second = await desktop.request({path: detail + '/rating', method: 'PUT', body: {rating: 5}});
  assert.equal(second.suggestion.ratingCount, 2);
  assert.equal(second.suggestion.averageRating, 2.75);
  await discussion.getByRole('button', {name: '刷新讨论'}).click();
  await discussion.getByText('2.75 / 5', {exact: true}).waitFor();
  const changed = await rate(4);
  assert.equal(changed.averageRating, 4.5);
  assert.equal(changed.ratingCount, 2);
  assert.equal(changed.myRating, 4);
  await discussion.getByText('4.5 / 5', {exact: true}).waitFor();
  await discussion.getByText('2 人评分', {exact: true}).waitFor();
  const draft = '我也需要这个功能。';
  await discussion.getByLabel('写评论').fill(draft);
  const {comment: commentByBob} = await desktop.request({path: detail + '/comments', method: 'POST',
    body: {requestId: crypto.randomUUID(), text: '希望支持合并导出。'}});
  await discussion.getByRole('button', {name: '刷新讨论'}).click();
  await discussion.getByText(commentByBob.text, {exact: true}).waitFor();
  assert.equal(await discussion.getByLabel('写评论').inputValue(), draft);
  assert.equal(await discussion.getByRole('radio').count(), 10);
  assert.equal(await radio(4).isChecked(), true);
  await discussion.getByRole('button', {name: '发表评论'}).click();
  await discussion.getByText(draft, {exact: true}).waitFor();
  const saved = await desktop.request({path: detail});
  assert.equal(saved.suggestion.commentCount, 2);
  assert.equal(saved.suggestion.myRating, 5);
  assert.deepEqual(saved.comments.map(comment => [comment.author, comment.text]), [
    ['阿梨', '我也需要这个功能。'], ['小波', '希望支持合并导出。']
  ]);
  assert.equal(JSON.stringify(saved).includes('@example.test'), false);
  const bobEntry = discussion.getByRole('listitem').filter({hasText: commentByBob.text});
  await bobEntry.getByRole('button', {name: /回复/}).click();
  const replyText = '你希望把哪些格式放在一起？';
  await discussion.locator('form textarea').fill(replyText);
  await discussion.getByRole('button', {name: '发表回复'}).click();
  await discussion.getByText(replyText, {exact: true}).waitFor();

  const inboxPath = endpoint + '/notifications';
  const bobInbox = await desktop.request({path: inboxPath});
  assert.equal(bobInbox.unreadCount, 1);
  assert.equal(bobInbox.items[0].type, 'reply');
  assert.equal(bobInbox.items[0].text, replyText);
  const {comment: answer} = await desktop.request({path: detail + '/comments', method: 'POST',
    body: {requestId: crypto.randomUUID(), replyToId: bobInbox.items[0].commentId, text: '我想合并 CSV 和 JSON。'}});
  assert.equal(answer.replyTo.text, replyText);

  // Move both the topic and target comment off their newest pages before following the notification.
  for (let i = 0; i < 18; i++) {
    await page.evaluate(input => window.BrclioHost.accountRequest(input), {path: detail + '/comments', method: 'POST',
      body: {requestId: crypto.randomUUID(), text: '后续记录 ' + i}});
  }
  for (let i = 0; i < 10; i++) {
    await desktop.request({path: endpoint, method: 'POST', body: {requestId: crypto.randomUUID(), title: '想法 ' + i, description: '其他讨论'}});
  }
  await page.keyboard.press('Escape');
  await page.locator('[data-view="copy"]:visible').first().click();
  await page.locator('#notification-button').click();
  const inbox = page.locator('#notification-dialog');
  const replyNotification = inbox.locator('[data-notification-id]').filter({hasText: answer.text});
  await replyNotification.waitFor();
  assert.equal(await page.locator('#notification-count').textContent(), '2');
  await replyNotification.click();
  const target = discussion.locator('[data-comment-id="' + answer.id + '"]');
  await target.getByText(answer.text, {exact: true}).waitFor();
  assert.ok(await target.evaluate(node => document.activeElement === node));
  assert.equal(await board.isVisible(), true);
  await page.keyboard.press('Escape');
  await page.locator('#notification-button').click();
  await inbox.locator('#notification-read-all').click();
  await page.locator('#notification-count').waitFor({state: 'hidden'});
  const myInbox = await page.evaluate(path => window.BrclioHost.accountRequest({path}), inboxPath);
  assert.equal(myInbox.unreadCount, 0);
  assert.equal((await desktop.request({path: inboxPath})).unreadCount, 1);
  await page.keyboard.press('Escape');
  const invalidRequests = [
    {path: endpoint, method: 'DELETE'},
    {path: detail + '/rating', method: 'POST'},
    {path: detail + '/comments', method: 'GET'},
    {path: endpoint + '?cursor=0'},
    {path: endpoint + '?limit=10'},
    {path: endpoint + '/unregistered'},
    {path: inboxPath, method: 'POST'},
    {path: inboxPath + '/read', method: 'GET'},
    {path: inboxPath + '?cursor=0'},
    {path: inboxPath + '/read?cursor=1', method: 'PUT'}
  ];
  const callCount = boardCalls.length;
  for (const input of invalidRequests) {
    await assert.rejects(desktop.request(input), /路径或方法/);
    const rejected = await page.evaluate(input => window.BrclioHost.accountRequest(input)
      .then(() => false, error => /路径或方法/.test(error.message)), input);
    assert.equal(rejected, true);
  }
  assert.equal(boardCalls.length, callCount);
  assert.equal(accounts.updates.length, 0);
  await page.locator('#account-button').click();
  await page.locator('#account-logout').click();
  await page.locator('#account-login-form').waitFor();
  await page.keyboard.press('Escape');
  await board.getByRole('button', {name: '登录账号'}).waitFor();
  assert.equal(await board.getByRole('article').count(), 0);
  assert.deepEqual(errors, []);
});

test('compact cards adapt to the viewport and load only the selected discussion', async t => {
  const items = Array.from({length: 10}, (_, index) => ({
    id: crypto.randomUUID(), title: '建议 ' + index, description: '完整描述'.repeat(200), category: '使用体验', author: '测试用户',
    createdAt: new Date().toISOString(), ratingCount: 0, averageRating: null, commentCount: 1
  }));
  let listing = items.slice(0, 1);
  let gate;
  const calls = [];
  const desktop = accountClient.createAccountClient({
    store: {read: async () => 'fixture-native-token', write: async () => assert.fail('read-only test')},
    fetch: async url => {
      const path = new URL(url).pathname;
      if (path === '/api/account/session') return Response.json({user: {id: 'viewer'}});
      if (path === endpoint) return Response.json({items: listing, nextCursor: null});
      const topic = items.find(item => path === endpoint + '/' + item.id);
      assert.ok(topic);
      calls.push(topic.id);
      await gate;
      return Response.json({suggestion: {...topic, myRating: null}, nextCursor: null,
        comments: [{id: topic.id, author: topic.author, createdAt: topic.createdAt, text: '关于' + topic.title}]});
    }
  });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1200, height: 800}});
  page.setDefaultTimeout(10000);
  await page.exposeFunction('fixtureAccountRequest', input => desktop.request(input));
  await page.setContent('<section id="view-suggestions"></section>');
  await page.evaluate(() => { window.BrclioHost = {accountRequest: window.fixtureAccountRequest}; });
  for (const css of ['styles.css', 'suggestions.css']) {
    await page.addStyleTag({path: fileURLToPath(new URL('../web/' + css, import.meta.url))});
  }
  await page.addScriptTag({path: fileURLToPath(new URL('../web/suggestions.js', import.meta.url))});
  const navigate = name => page.evaluate(name => window.dispatchEvent(new CustomEvent('brclio:view', {detail: {name}})), name);
  await navigate('suggestions');
  const cards = page.getByRole('article');
  await cards.first().waitFor();
  const single = await cards.first().boundingBox();
  assert.ok(single.width < 480 && single.height < 420, 'one long idea fits in a compact card');
  listing = items;
  await page.getByRole('button', {name: '刷新', exact: true}).click();
  await cards.last().getByText(items.at(-1).title, {exact: true}).waitFor();
  const first = await cards.nth(0).boundingBox(), second = await cards.nth(1).boundingBox();
  assert.equal(first.y, second.y);
  assert.ok(second.x >= first.x + first.width);
  assert.deepEqual(calls, []);

  const dialog = page.getByRole('dialog');
  const show = i => cards.nth(i).getByRole('button', {name: /评分与讨论/}).click();
  await show(0);
  await dialog.getByText('关于建议 0', {exact: true}).waitFor();
  const draft = '仅保留在第一条想法里的草稿';
  await dialog.getByLabel('写评论').fill(draft);
  await page.keyboard.press('Escape');
  await show(1);
  await dialog.getByText('关于建议 1', {exact: true}).waitFor();
  assert.equal(await dialog.getByLabel('写评论').inputValue(), '');
  let finish;
  gate = new Promise(resolve => { finish = resolve; });
  await dialog.getByRole('button', {name: '刷新讨论'}).click();
  try {
    assert.equal((await desktop.request({path: '/api/account/session'})).user.id, 'viewer');
    await navigate('copy');
  } finally { finish(); }
  await dialog.waitFor({state: 'hidden'});
  await navigate('suggestions');
  await show(0);
  await dialog.getByText('关于建议 0', {exact: true}).waitFor();
  assert.equal(await dialog.getByLabel('写评论').inputValue(), draft);
  assert.ok(calls.every(id => id === items[0].id || id === items[1].id));
  await page.setViewportSize({width: 320, height: 750});
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.keyboard.press('Escape');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
});

test('mixed server versions keep ratings and ordinary comments usable without misdirecting a reply', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 320, height: 750}});
  page.setDefaultTimeout(5000);
  const id = crypto.randomUUID();
  const topic = {id, title: '长'.repeat(100), category: 'X'.repeat(40), description: 'A'.repeat(3000),
    author: '旧账号', createdAt: new Date().toISOString(), ratingCount: 0, averageRating: null, commentCount: 1};
  const comments = [{id: crypto.randomUUID(), author: topic.author, createdAt: topic.createdAt, text: '旧版评论'}];
  let upgraded = false;
  const writes = [];
  await page.exposeFunction('fixtureAccountRequest', ({path, method, body}) => {
    if (path === '/api/account/session') return {user: {id: 'viewer'}};
    if (path === endpoint) return {items: [topic], nextCursor: null};
    if (path === endpoint + '/' + id) {
      return {suggestion: topic, comments, nextCursor: null, ...(upgraded ? {supportsReplies: true} : {})};
    }
    writes.push({method, body});
    if (path === endpoint + '/' + id + '/rating') {
      topic.ratingCount = 1; topic.averageRating = topic.myRating = body.rating;
      return {suggestion: topic};
    }
    assert.equal(path, endpoint + '/' + id + '/comments');
    const comment = {id: body.requestId, author: '测试用户', createdAt: topic.createdAt, text: body.text};
    comments.unshift(comment); topic.commentCount++;
    return {suggestion: topic, comment};
  });
  await page.route(origin + '/', route => route.fulfill({contentType: 'text/html', body: '<section id="view-suggestions"></section>'}));
  await page.goto(origin);
  await page.evaluate(() => { window.BrclioHost = {accountRequest: window.fixtureAccountRequest}; });
  for (const css of ['styles.css', 'suggestions.css']) {
    await page.addStyleTag({path: fileURLToPath(new URL('../web/' + css, import.meta.url))});
  }
  await page.addScriptTag({path: fileURLToPath(new URL('../web/suggestions.js', import.meta.url))});
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('brclio:view', {detail: {name: 'suggestions'}})));
  const card = page.getByRole('article');
  await card.waitFor();
  assert.ok((await card.boundingBox()).height < 340);
  assert.equal(await card.locator('h3').evaluate(el => el.scrollHeight > el.clientHeight), true);
  assert.equal(await card.locator('.sg-description').evaluate(el => el.scrollHeight > el.clientHeight), true);
  await card.getByRole('button').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('旧版评论', {exact: true}).waitFor();
  assert.equal(await dialog.getByRole('button', {name: '回复', exact: true}).count(), 0);
  assert.equal(await dialog.locator('[data-title]').textContent(), topic.title);
  assert.equal(await dialog.locator('.sg-full-description').textContent(), topic.description);
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await dialog.getByRole('radio', {name: '3.5 星', exact: true}).click();
  await dialog.getByText('评分已保存。', {exact: true}).waitFor();

  upgraded = true;
  const refresh = dialog.getByRole('button', {name: '刷新讨论'});
  await refresh.click();
  await dialog.getByRole('button', {name: '回复', exact: true}).click();
  await dialog.getByLabel('回复 旧账号').fill('同意这个想法');
  upgraded = false;
  await refresh.click();
  await dialog.getByText(/当前服务暂不支持定向回复/).waitFor();
  assert.equal(await dialog.getByRole('button', {name: '发表回复'}).isDisabled(), true);
  assert.equal(await dialog.getByRole('button', {name: '回复', exact: true}).count(), 0);
  await dialog.getByRole('button', {name: '取消回复'}).click();
  assert.equal(await dialog.getByLabel('写评论').inputValue(), '同意这个想法');
  await dialog.getByRole('button', {name: '发表评论'}).click();
  await dialog.getByText('评论已发表。', {exact: true}).waitFor();
  assert.equal(writes.length, 2);
  assert.equal(writes[0].body.rating, 3.5);
  assert.equal(writes[1].body.text, '同意这个想法');
  assert.equal(Object.hasOwn(writes[1].body, 'replyToId'), false);
});
