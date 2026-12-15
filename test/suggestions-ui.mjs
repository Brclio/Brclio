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

async function serveApp(page, dispatch) {
  await page.route('**/*', async route => {
    const input = route.request(), url = new URL(input.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/account/')) {
      const result = await dispatch(new Request(url, {
        headers: await input.allHeaders(), method: input.method(), body: input.postData()
      }));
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
  const errors = [], boardCalls = [], sessionQueries = [];
  page.on('pageerror', error => errors.push(error.message));
  await serveApp(page, request => {
    const {pathname: path, search} = new URL(request.url);
    if (path === '/api/account/session') sessionQueries.push(search);
    if (path.startsWith(endpoint)) boardCalls.push({path, method: request.method});
    return dispatch(request);
  });
  await page.goto(origin);
  await page.locator('body[data-ready=true]').waitFor();
  await page.locator('.nav-item[data-view="copy"]').click();
  await page.locator('#manual-paths').fill('/tmp/suggestion-test.txt');
  assert.deepEqual(boardCalls, []);
  await page.getByRole('button', {name: '关于 Brclio 方寸'}).click();
  const about = page.getByRole('dialog', {name: '关于 Brclio 方寸'});
  await about.getByRole('button', {name: '功能建议广场'}).press('Enter');
  assert.equal(await about.isVisible(), false);
  const board = page.locator('#view-suggestions');
  assert.equal(await board.evaluate(view => view === document.activeElement), true);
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
  const composer = board.getByRole('dialog', {name: '写建议'});
  assert.equal(await composer.evaluate(dialog => dialog.matches(':modal')), true);
  await composer.getByRole('button', {name: '界面优化'}).click();
  assert.equal(await composer.getByLabel('类别（选填）').inputValue(), '界面优化');
  assert.equal(await composer.getByRole('button', {pressed: true}).textContent(), '界面优化');
  await page.keyboard.press('Escape');
  assert.equal(await board.getByRole('button', {name: '写建议'}).evaluate(button => button === document.activeElement), true);
  await board.getByRole('button', {name: '写建议'}).press('Enter');
  assert.equal(await composer.getByLabel('类别（选填）').inputValue(), '界面优化');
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
  assert.equal(first.category, '界面优化');
  assert.equal(first.completed, false);
  assert.equal(await discussion.getByRole('button', {name: /标为.*完成/}).count(), 0);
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
  const bobEntry = discussion.locator('[data-comment-id="' + commentByBob.id + '"]');
  await bobEntry.getByRole('button', {name: /回复/}).click();
  const replyText = '你希望把哪些格式放在一起？';
  await discussion.locator('form textarea').fill(replyText);
  await discussion.getByRole('button', {name: '发表回复'}).click();
  await bobEntry.getByRole('list').getByText(replyText, {exact: true}).waitFor();

  const inboxPath = endpoint + '/notifications';
  const bobInbox = await desktop.request({path: inboxPath});
  assert.equal(bobInbox.unreadCount, 1);
  assert.equal(bobInbox.items[0].type, 'reply');
  assert.equal(bobInbox.items[0].text, replyText);
  const {comment: answer} = await desktop.request({path: detail + '/comments', method: 'POST',
    body: {requestId: crypto.randomUUID(), replyToId: bobInbox.items[0].commentId, text: '我想合并 CSV 和 JSON。'}});
  assert.equal(answer.replyTo.text, replyText);
  await discussion.getByRole('button', {name: '刷新讨论'}).click();
  const replies = bobEntry.getByRole('list');
  const answerEntry = replies.locator('[data-comment-id="' + answer.id + '"]');
  await answerEntry.getByText(answer.text, {exact: true}).waitFor();
  assert.match(await answerEntry.innerText(), /回复\s*@阿梨/);
  assert.deepEqual(await replies.locator(':scope > [data-comment-id]').evaluateAll(nodes => nodes.map(n => n.dataset.commentId)),
    [bobInbox.items[0].commentId, answer.id], 'conversation order follows publication, including replies to replies');
  const roots = discussion.getByRole('list', {name: '评论列表', exact: true}).locator(':scope > [data-comment-id]');
  assert.deepEqual(await roots.evaluateAll(nodes => nodes.map(n => n.dataset.commentId)), saved.comments.map(c => c.id),
    'a later reply stays in its thread and preserves the order of independent comments');
  await replies.locator('[data-comment-id="' + answer.replyTo.id + '"]').getByRole('button', {name: '回复', exact: true}).click();
  await discussion.getByLabel('回复 阿梨').waitFor();
  await discussion.getByRole('button', {name: '取消回复'}).click();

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
  // Reopen the app with two unread comments already in Alice's inbox.
  sessionQueries.length = 0;
  await page.clock.install();
  await page.reload();
  const badge = page.locator('#notification-count');
  await badge.filter({hasText: /^2$/}).waitFor();
  const inboxCalls = () => boardCalls.filter(call => call.path === inboxPath);
  assert.deepEqual(sessionQueries, ['?include=suggestionUnreadCount']);
  assert.deepEqual(inboxCalls(), [], 'the startup badge must not fetch the notification list');
  await page.clock.fastForward(121000);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForLoadState('networkidle');
  assert.deepEqual(inboxCalls(), [], 'elapsed time and returning to the window must not fetch the list');
  await page.locator('#notification-button').click();
  const inbox = page.locator('#notification-dialog');
  const replyNotification = inbox.locator('[data-notification-id]').filter({hasText: answer.text});
  await replyNotification.waitFor();
  assert.ok(sessionQueries.slice(1).every(search => search === ''), 'foreground session checks must not request inbox counts');
  assert.deepEqual(inboxCalls(), [{method: 'GET', path: inboxPath}], 'only opening the bell should fetch the list');
  assert.equal(await badge.textContent(), '2');
  await inbox.locator('#notification-refresh').click();
  await inbox.locator('#notification-refresh:enabled').waitFor();
  assert.equal(inboxCalls().length, 2);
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
    {path: detail + '/completion', method: 'POST'},
    {path: detail + '/completion?cursor=1', method: 'PUT'},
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

test('custom categories and administrator completion stay in sync across the desktop, the author and cached discussions', async t => {
  const author = await fixtureAccount('alice', 'web', '阿梨');
  const admin = await fixtureAccount('bob', 'native', '小波');
  const profile = admin.records['users/bob/profile.json'];
  profile.emailVerified = true;
  const service = {...env, ACCOUNT_ADMIN_EMAIL: profile.email};
  const accounts = repositoryFixture({...author.records, ...admin.records, 'users/_index.json': {emails: {[profile.email]: 'bob'}}});
  const suggestions = repositoryFixture({}, undefined, 'suggestions');
  const dispatch = request => handleAccount(request, service, {accountStore: accounts.store, suggestionStore: suggestions.store});
  const desktop = accountClient.createAccountClient({
    store: {read: async () => admin.token, write: async token => { admin.token = token; }},
    fetch: (url, init) => dispatch(new Request(url, init))
  });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage(), manager = await browser.newPage();
  const errors = [];
  async function openBoard(tab) {
    tab.on('pageerror', error => errors.push(error.message));
    tab.setDefaultTimeout(7000);
    await serveApp(tab, dispatch);
    await tab.goto(origin);
    await tab.locator('body[data-ready=true]').waitFor();
    await tab.locator('[data-view="suggestions"]:visible').first().click();
  }
  await page.context().addCookies([{url: origin, name: '__Host-brclio_user', value: author.token, secure: true, httpOnly: true}]);
  await openBoard(page);
  const compose = page.getByRole('button', {name: '写建议', exact: true});
  await compose.click();
  const form = page.getByRole('dialog', {name: '写建议'});
  const category = form.getByLabel('类别（选填）');
  const custom = form.getByRole('button', {name: '自定义', exact: true});
  await form.getByRole('button', {name: '性能优化'}).click();
  await custom.click();
  assert.equal(await custom.getAttribute('aria-pressed'), 'true');
  assert.equal(await category.inputValue(), '');
  assert.ok(await category.evaluate(field => field === document.activeElement));
  await category.fill('  路径 <批量>  ');
  await form.getByRole('button', {name: '新工具'}).click();
  await custom.click();
  assert.equal(await form.getByRole('button', {pressed: true}).textContent(), '自定义');
  await form.getByLabel('建议名称').fill('批量整理路径');
  await form.getByLabel('描述', {exact: true}).fill('批量移除重复的路径。');
  await form.getByRole('button', {name: '发布建议'}).click();
  const card = page.getByRole('article');
  await card.getByText('路径 <批量>', {exact: true}).waitFor();
  await compose.click();
  assert.equal(await category.inputValue(), '');
  assert.equal(await form.getByRole('button', {pressed: true}).count(), 0);
  await page.keyboard.press('Escape');
  await card.click();
  const viewer = page.getByRole('dialog', {name: '批量整理路径'});
  await viewer.getByText('还没有评论。').waitFor();
  assert.equal(await viewer.getByRole('button', {name: /标为.*完成/}).count(), 0);

  // The desktop starts with only a local identity, then verifies the same account online.
  const verified = Promise.withResolvers();
  await manager.exposeFunction('desktopRequest', async input => {
    if (input.path.startsWith('/api/account/session')) await verified.promise;
    return desktop.request(input);
  });
  await manager.addInitScript(() => {
    window.brclio = {
      accountRequest: async input => input.preferLocalSession ? {user: {id: 'bob'}} : window.desktopRequest(input),
      cachedSuggestionOwner: async () => 'bob', getPlatform: async () => ({platform: 'darwin', capabilities: {}}),
      getSettings: async () => ({}), getIntegrationStatus: async () => ({supported: false}), onPaths() {}
    };
  });
  await openBoard(manager);
  const adminCard = manager.getByRole('article');
  await adminCard.click();
  const discussion = manager.getByRole('dialog', {name: '批量整理路径'});
  const mark = discussion.getByRole('button', {name: '标为已完成'});
  const reopen = discussion.getByRole('button', {name: '标为未完成'});
  await discussion.getByLabel('写评论').fill('保留草稿');
  assert.equal(await mark.count(), 0);
  verified.resolve();
  await mark.waitFor();
  service.ACCOUNT_ADMIN_EMAIL = '';
  await mark.click();
  await discussion.getByText(/仅管理员/).waitFor();
  await discussion.getByText('未完成', {exact: true}).waitFor();
  service.ACCOUNT_ADMIN_EMAIL = profile.email;
  await mark.click();
  await reopen.waitFor();
  assert.equal(await discussion.getByLabel('写评论').inputValue(), '保留草稿');
  await manager.keyboard.press('Escape');
  await adminCard.getByText('已完成', {exact: true}).waitFor();
  await adminCard.click();
  await reopen.waitFor();
  await viewer.getByRole('button', {name: '刷新讨论'}).click();
  await viewer.getByText('已完成', {exact: true}).waitFor();
  assert.equal(await viewer.getByRole('button', {name: /标为.*完成/}).count(), 0);
  await page.keyboard.press('Escape');
  await card.getByText('已完成', {exact: true}).waitFor();
  await reopen.click();
  await mark.waitFor();
  await page.getByRole('button', {name: '刷新', exact: true}).click();
  await card.getByText('未完成', {exact: true}).waitFor();
  await card.click();
  await viewer.getByText('未完成', {exact: true}).waitFor();
  service.ACCOUNT_ADMIN_EMAIL = '';
  await manager.evaluate(() => window.BrclioAccountSession.refresh({fresh: true}));
  assert.equal(await mark.count(), 0);
  assert.equal(await discussion.getByLabel('写评论').inputValue(), '保留草稿');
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
  for (const css of ['design-tokens.css', 'styles.css', 'suggestions.css', 'app-shell.css']) {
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
  await page.setViewportSize({width: 390, height: 750});
  assert.ok(await dialog.locator('.sg-dialog-identity .sg-byline').evaluate(el =>
    el.clientWidth >= el.parentElement.clientWidth - 1), 'the author and time retain the entire row on a narrow screen');
  await page.setViewportSize({width: 640, height: 500});
  const footer = dialog.locator('.sg-comment-form');
  const header = dialog.locator('.sg-dialog-bar');
  const footerBefore = await footer.boundingBox(), headerBefore = await header.boundingBox();
  const scrolled = await dialog.locator('.sg-dialog-body').evaluate(body => {
    body.scrollTop = body.scrollHeight;
    return body.scrollTop;
  });
  assert.ok(scrolled > 0);
  assert.equal((await footer.boundingBox()).y, footerBefore.y);
  assert.equal((await header.boundingBox()).y, headerBefore.y);
  await dialog.getByLabel('更多操作').focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await dialog.getByRole('button', {name: '复制 JSON'}).evaluate(button => button === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await dialog.getByRole('button', {name: '复制 JSON'}).count(), 0);
  await page.setViewportSize({width: 1200, height: 800});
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
  for (const css of ['design-tokens.css', 'styles.css', 'suggestions.css', 'app-shell.css']) {
    await page.addStyleTag({path: fileURLToPath(new URL('../web/' + css, import.meta.url))});
  }
  await page.addScriptTag({path: fileURLToPath(new URL('../web/suggestions.js', import.meta.url))});
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('brclio:view', {detail: {name: 'suggestions'}})));
  const card = page.getByRole('article');
  await card.waitFor();
  assert.ok((await card.boundingBox()).height < 340);
  assert.equal(await card.locator('h3').evaluate(el => el.scrollHeight > el.clientHeight), true);
  assert.equal(await card.locator('.sg-description').evaluate(el => el.scrollHeight > el.clientHeight), true);
  await card.getByRole('button', {name: /评分与讨论/}).click();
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

async function cacheFixture(t, beforeResponse) {
  const alice = await fixtureAccount('alice', 'web', '阿梨');
  const bob = await fixtureAccount('bob', 'web', '小波');
  const accounts = repositoryFixture({...alice.records, ...bob.records});
  const suggestions = repositoryFixture({}, undefined, 'suggestions');
  const dispatch = request => handleAccount(request, env, {accountStore: accounts.store, suggestionStore: suggestions.store});
  const id = crypto.randomUUID(), detailPath = endpoint + '/' + id, title = '缓存讨论';
  const sessions = {alice, bob};
  async function write(user, path, method, body) {
    const response = await dispatch(new Request(origin + path, {method, body: JSON.stringify(body), headers: {
      Origin: origin, 'Content-Type': 'application/json', Cookie: '__Host-brclio_user=' + sessions[user].token, 'X-CSRF-Token': user + '-csrf'
    }}));
    assert.equal(response.status, 200);
    return response.json();
  }
  const addTopic = name => write('bob', endpoint, 'POST', {requestId: crypto.randomUUID(), title: name, description: '缓存回归验证'});
  const addComment = (text, replyToId) => write('bob', detailPath + '/comments', 'POST', {requestId: crypto.randomUUID(), text, replyToId});
  await write('alice', endpoint, 'POST', {requestId: id, title, description: '讨论的原始内容'});
  const {comment: firstComment} = await addComment('第一条评论');
  await write('alice', detailPath + '/rating', 'PUT', {rating: 1});
  await write('bob', detailPath + '/rating', 'PUT', {rating: 5});

  const browser = await launchBrowser();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const useAccount = user => context.addCookies([{url: origin, name: '__Host-brclio_user', value: sessions[user].token, secure: true, httpOnly: true}]);
  await useAccount('alice');
  const failed = new Set(), reads = [];
  await serveApp(context, async request => {
    const url = new URL(request.url), path = url.pathname;
    if (request.method === 'GET' && [endpoint, detailPath].includes(path)) {
      const requestPath = path + url.search;
      reads.push(requestPath);
      if (failed.has(requestPath)) return Response.json({error: '模拟网络中断'}, {status: 503});
    }
    const response = await dispatch(request);
    await beforeResponse?.(request);
    return response;
  });
  const clockDate = hours => new Date(Date.UTC(2026, 0, 10) + hours * 3600000);
  let currentPage;
  async function visit(hours) {
    if (currentPage) await currentPage.close();
    const page = currentPage = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.clock.setFixedTime(clockDate(hours));
    await page.goto(origin);
    await page.locator('body[data-ready=true]').waitFor();
    await page.locator('[data-view="suggestions"]:visible').first().click();
    return page;
  }
  async function discuss(page) {
    await page.getByRole('article').filter({hasText: title}).getByRole('button', {name: /评分与讨论/}).click();
    return page.getByRole('dialog', {name: title, exact: true});
  }
  return {context, visit, discuss, reads, failed, detailPath, addTopic, addComment, firstComment, useAccount, clockDate};
}

test('the inbox reuses a recent first page and refreshes its badge on an existing session check', async t => {
  const f = await cacheFixture(t);
  const page = await f.context.newPage();
  page.setDefaultTimeout(6000);
  const sessionPath = '/api/account/session', inboxPath = endpoint + '/notifications';
  const summaryQuery = '?include=suggestionUnreadCount', sessionQueries = [];
  let listReads = 0;
  page.on('request', request => {
    const {pathname, search} = new URL(request.url());
    if (pathname === sessionPath) sessionQueries.push(search);
    if (pathname === inboxPath) listReads++;
  });
  await page.clock.install();
  await page.goto(origin);
  const badge = page.locator('#notification-count'), bell = page.locator('#notification-button');
  const inbox = page.locator('#notification-dialog');
  await badge.filter({hasText: /^1$/}).waitFor();
  assert.deepEqual(sessionQueries, [summaryQuery]);
  await bell.click();
  await inbox.getByText(f.firstComment.text, {exact: true}).waitFor();
  assert.equal(listReads, 1);
  await page.keyboard.press('Escape');
  await f.addComment('手动刷新时才出现');
  await page.clock.fastForward(45_000);
  await bell.click();
  await inbox.getByText(f.firstComment.text, {exact: true}).waitFor();
  assert.equal(listReads, 1);
  assert.equal(await inbox.getByText('手动刷新时才出现', {exact: true}).count(), 0);
  await inbox.locator('#notification-refresh').click();
  await inbox.getByText('手动刷新时才出现', {exact: true}).waitFor();
  assert.equal(listReads, 2);
  await page.keyboard.press('Escape');
  await f.addComment('缓存过期后出现');
  await page.clock.fastForward(61_000);
  await bell.click();
  await inbox.getByText('缓存过期后出现', {exact: true}).waitFor();
  assert.equal(listReads, 3);
  await page.keyboard.press('Escape');
  await f.addComment('在使用期间收到');

  await page.clock.fastForward(27 * 60_000);
  assert.deepEqual(sessionQueries, [summaryQuery], 'idle time must not initiate an account check');
  await page.evaluate(() => window.BrclioAccountSession.refresh());
  assert.deepEqual(sessionQueries, [summaryQuery, '']);
  await page.clock.fastForward(4 * 60_000);
  assert.deepEqual(sessionQueries, [summaryQuery, '']);
  await page.evaluate(() => Promise.all([window.BrclioAccountSession.refresh(), window.BrclioAccountSession.refresh()]));
  await badge.filter({hasText: /^4$/}).waitFor();
  assert.equal(sessionQueries.filter(q => q === summaryQuery).length, 2, 'concurrent checks need only one fresh count');
  assert.equal(listReads, 3);
  await bell.click();
  await inbox.getByText('在使用期间收到', {exact: true}).waitFor();
  assert.equal(listReads, 4);

  // A second tab verifies Bob's new cookie while Alice's cached inbox is open.
  await f.useAccount('bob');
  const other = await f.context.newPage();
  await other.goto(origin);
  await inbox.waitFor({state: 'hidden'});
  await page.locator('#account-button').filter({hasText: '小波'}).waitFor();
  await badge.waitFor({state: 'hidden'});
  await bell.click();
  await inbox.getByText(/还没有消息/).waitFor();
  assert.equal(await inbox.locator('[data-notification-id]').count(), 0);
  assert.equal(listReads, 5, 'a different member never reuses the cached first page');
});

test('a fresh account check can finish before the startup inbox count', async t => {
  for (const scenario of ['same account', 'changed account', 'marked read']) {
    await t.test(scenario, {timeout: 15000}, async t => {
      const held = Promise.withResolvers(), gate = Promise.withResolvers(), queries = [];
      const f = await cacheFixture(t, async request => {
        const {pathname, search} = new URL(request.url);
        if (pathname !== '/api/account/session') return;
        queries.push(search);
        if (search) {
          held.resolve();
          await gate.promise;
        }
      });
      const page = await f.context.newPage();
      page.setDefaultTimeout(6000);
      await page.goto(origin);
      await held.promise;
      await page.evaluate(() => { window.startupFinished = window.BrclioAccountSession.ready(); });
      const badge = page.locator('#notification-count'), bell = page.locator('#notification-button');
      const inbox = page.locator('#notification-dialog');
      const member = scenario === 'changed account' ? 'bob' : 'alice';
      try {
        if (member === 'bob') await f.useAccount('bob');
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForFunction(id => window.BrclioAccountSession.currentUserId() === id, member);
        assert.equal(await badge.isVisible(), false);
        if (scenario === 'marked read') {
          await bell.click();
          await inbox.getByText(f.firstComment.text, {exact: true}).waitFor();
          await inbox.locator('#notification-read-all').click();
          await badge.waitFor({state: 'hidden'});
          await page.keyboard.press('Escape');
        }
      } finally {
        gate.resolve();
      }
      await page.evaluate(() => window.startupFinished);
      assert.deepEqual(queries, ['?include=suggestionUnreadCount', '']);
      assert.equal(await page.evaluate(() => window.BrclioAccountSession.currentUserId()), member);
      if (scenario === 'same account') {
        await badge.filter({hasText: /^1$/}).waitFor();
      } else {
        assert.equal(await badge.isVisible(), false);
        await bell.click();
        if (scenario === 'marked read') await inbox.locator('[data-unread="false"]').getByText(f.firstComment.text).waitFor();
        else await inbox.getByText(/还没有消息/).waitFor();
      }
    });
  }
});

test('copy JSON exports the selected suggestion with fresh ratings and every page of its discussion', async t => {
  const f = await cacheFixture(t);
  await f.addTopic('另一个帖子的讨论');
  const page = await f.visit(0);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin});
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const card = page.getByRole('article').filter({hasText: '缓存讨论'});
  const copy = container => container.getByRole('button', {name: '复制 JSON', exact: true});
  async function exportFromMenu(dialog) {
    await dialog.getByLabel('更多操作').click();
    await copy(dialog).click();
  }
  const status = container => container.locator('[data-copy-status]');
  await card.getByText('1 条评论', {exact: true}).waitFor();
  assert.equal(await copy(page.getByRole('article')).count(), 0);
  assert.deepEqual(f.reads, [endpoint]);

  const expectedComments = [f.firstComment];
  for (let i = 1; i < 20; i++) {
    expectedComments.push((await f.addComment('导出留言 ' + i)).comment);
  }
  const {comment: reply} = await f.addComment('请保留换行\n和 "JSON"。', f.firstComment.id);
  expectedComments.push(reply);
  const olderPage = f.detailPath + '?cursor=1';
  const discussion = await f.discuss(page);
  await discussion.getByText(reply.text, {exact: true}).waitFor();
  assert.equal(await copy(discussion).count(), 0);
  await exportFromMenu(discussion);
  await status(discussion).filter({hasText: /已复制/}).waitFor();
  assert.deepEqual(f.reads, [endpoint, f.detailPath, f.detailPath, olderPage]);
  const original = await clipboard();
  const packet = JSON.parse(original);
  assert.deepEqual(packet.ratingScale, {min: 0.5, max: 5, step: 0.5});
  assert.equal(packet.suggestion.id, f.detailPath.split('/').at(-1));
  assert.equal(packet.suggestion.title, '缓存讨论');
  assert.equal(packet.suggestion.author, '阿梨');
  assert.equal(packet.suggestion.description, '讨论的原始内容');
  assert.equal(packet.suggestion.averageRating, 3);
  assert.equal(packet.suggestion.ratingCount, 2);
  assert.equal(packet.suggestion.myRating, 1);
  assert.equal(packet.suggestion.commentCount, expectedComments.length);
  assert.deepEqual(packet.comments, expectedComments);
  assert.doesNotMatch(original, /另一个帖子的讨论|@example\.test/);

  await discussion.getByLabel('写评论').fill('尚未发表的草稿');
  const {comment: latest} = await f.addComment('刚刚发表的跟进', reply.id);
  await page.evaluate(path => window.BrclioHost.accountRequest({
    path: path + '/rating', method: 'PUT', body: {rating: 4.5}
  }), f.detailPath);
  f.failed.add(olderPage);
  await exportFromMenu(discussion);
  await status(discussion).filter({hasText: /模拟网络中断/}).waitFor();
  assert.equal(await clipboard(), original, 'a failed second page must never replace the clipboard with a partial discussion');
  f.failed.delete(olderPage);
  await exportFromMenu(discussion);
  await status(discussion).filter({hasText: /已复制/}).waitFor();
  const updated = await clipboard();
  const fresh = JSON.parse(updated);
  assert.deepEqual(fresh.comments, [...expectedComments, latest]);
  assert.equal(fresh.suggestion.commentCount, 22);
  assert.equal(fresh.suggestion.averageRating, 4.75);
  assert.equal(fresh.suggestion.myRating, 4.5);
  assert.doesNotMatch(updated, /尚未发表的草稿/);
  assert.equal(await discussion.getByLabel('写评论').inputValue(), '尚未发表的草稿');

  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException('剪贴板权限已关闭', 'NotAllowedError'); };
  });
  const emptyCard = page.getByRole('article').filter({hasText: '另一个帖子的讨论'});
  await emptyCard.getByRole('button', {name: /评分与讨论/}).click();
  const emptyDiscussion = page.getByRole('dialog', {name: '另一个帖子的讨论', exact: true});
  await exportFromMenu(emptyDiscussion);
  const manual = emptyDiscussion.getByRole('textbox', {name: '手动复制讨论 JSON'});
  await manual.waitFor();
  const empty = JSON.parse(await manual.inputValue());
  assert.equal(empty.suggestion.title, '另一个帖子的讨论');
  assert.equal(empty.suggestion.ratingCount, 0);
  assert.equal(empty.suggestion.averageRating, null);
  assert.deepEqual(empty.comments, []);
  assert.ok(await manual.evaluate(el => el.readOnly && el.selectionStart === 0 && el.selectionEnd === el.value.length));
  assert.equal(await clipboard(), updated);
});

test('the board and discussion survive a fresh window until more than 24 hours away from the square', async t => {
  const f = await cacheFixture(t);
  let page = await f.visit(0);
  let discussion = await f.discuss(page);
  await discussion.getByText('第一条评论', {exact: true}).waitFor();
  assert.deepEqual(f.reads, [endpoint, f.detailPath]);
  await f.addTopic('稍后出现的新建议');
  await f.addComment('稍后出现的新评论');
  for (const hours of [23, 47]) {
    // Closing the second window at hour 23 leaves exactly 24 hours before the third visit.
    page = await f.visit(hours);
    discussion = await f.discuss(page);
    await discussion.getByText('第一条评论', {exact: true}).waitFor();
    assert.equal(await discussion.getByText('稍后出现的新评论', {exact: true}).count(), 0);
    assert.deepEqual(f.reads, [endpoint, f.detailPath], 'both pages open entirely from cache');
  }
  await page.clock.setFixedTime(f.clockDate(72));
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('article').count(), 1);
  const copyView = page.locator('[data-view="copy"]:visible').first();
  const squareView = page.locator('[data-view="suggestions"]:visible').first();
  await copyView.click();
  await squareView.click();
  await page.getByRole('heading', {name: '缓存讨论', exact: true}).waitFor();
  assert.equal(await page.getByRole('article').count(), 1, '25 hours in the square and an immediate return do not renew data');
  assert.deepEqual(f.reads, [endpoint, f.detailPath]);
  f.failed.add(endpoint);
  await copyView.click();
  await page.clock.setFixedTime(f.clockDate(97));
  await squareView.click();
  await page.getByText(/模拟网络中断/).waitFor();
  await page.getByRole('heading', {name: '缓存讨论', exact: true}).waitFor();
  f.failed.delete(endpoint);
  page = await f.visit(98);
  await page.getByRole('heading', {name: '缓存讨论', exact: true}).waitFor();
  assert.equal(await page.getByRole('heading', {name: '稍后出现的新建议', exact: true}).count(), 0);
  assert.deepEqual(f.reads, [endpoint, f.detailPath, endpoint], 'short absences do not replay a failed automatic refresh');
  await page.getByRole('button', {name: '刷新', exact: true}).click();
  await page.getByRole('heading', {name: '稍后出现的新建议', exact: true}).waitFor();
  discussion = await f.discuss(page);
  await discussion.getByText('稍后出现的新评论', {exact: true}).waitFor();
  assert.deepEqual(f.reads, [endpoint, f.detailPath, endpoint, endpoint, f.detailPath], 'manual refresh retries the failed renewal');
});

test('cached ideas still open while an expired list refresh waits for the network', async t => {
  const f = await cacheFixture(t);
  const firstPage = await f.visit(0);
  const firstDiscussion = await f.discuss(firstPage);
  await firstDiscussion.getByText('第一条评论', {exact: true}).waitFor();
  await firstPage.keyboard.press('Escape');
  await firstPage.locator('[data-view="copy"]:visible').first().click();
  await f.addTopic('网络返回后出现的建议');

  const context = firstPage.context();
  const listUrl = origin + endpoint;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let requests = 0;
  await context.route(listUrl, async route => {
    requests++;
    await gate;
    await route.fallback();
  });
  let page;
  try {
    [page] = await Promise.all([f.visit(25), context.waitForEvent('request', {
      predicate: request => request.url() === listUrl, timeout: 6000
    })]);
    const square = page.locator('[data-view="suggestions"]:visible').first();
    await square.click();
    assert.equal(await page.getByRole('heading', {name: '网络返回后出现的建议', exact: true}).count(), 0);
    const discussion = await f.discuss(page);
    await discussion.getByText('第一条评论', {exact: true}).waitFor();
    await page.keyboard.press('Escape');
    await square.click();
    assert.equal(requests, 1);
  } finally {
    release();
  }
  await page.getByRole('heading', {name: '网络返回后出现的建议', exact: true}).waitFor();
  await page.locator('[data-view="suggestions"]:visible').first().click();
  assert.equal(await page.getByRole('article').count(), 2);
  assert.equal(requests, 1, 'reselecting the active square does not start another refresh');
});

test('refresh keeps readable data through an outage and account changes never restore another rating', async t => {
  const f = await cacheFixture(t);
  let page = await f.visit(0);
  let dialog = await f.discuss(page);
  await dialog.getByText('第一条评论', {exact: true}).waitFor();
  assert.equal(await dialog.getByRole('radio', {name: '1 星', exact: true}).isChecked(), true);
  f.failed.add(f.detailPath);
  await dialog.getByRole('button', {name: '刷新讨论'}).click();
  await dialog.getByText(/模拟网络中断/).waitFor();
  await dialog.getByText('第一条评论', {exact: true}).waitFor();
  assert.equal(await dialog.getByRole('radio', {name: '1 星', exact: true}).isChecked(), true);
  f.failed.delete(f.detailPath);
  await f.addComment('网络恢复后新增的评论');
  await dialog.getByRole('button', {name: '重试加载'}).click();
  await dialog.getByText('网络恢复后新增的评论', {exact: true}).waitFor();
  await page.keyboard.press('Escape');
  f.failed.add(endpoint);
  await page.getByRole('button', {name: '刷新', exact: true}).click();
  await page.getByText(/模拟网络中断/).waitFor();
  await page.getByRole('heading', {name: '缓存讨论', exact: true}).waitFor();
  f.failed.delete(endpoint);
  await f.addTopic('网络恢复后新增的想法');
  await page.getByRole('button', {name: '刷新', exact: true}).click();
  await page.getByRole('heading', {name: '网络恢复后新增的想法', exact: true}).waitFor();
  const countAfterRefresh = f.reads.length;
  page = await f.visit(1);
  await page.getByRole('heading', {name: '网络恢复后新增的想法', exact: true}).waitFor();
  dialog = await f.discuss(page);
  await dialog.getByText('网络恢复后新增的评论', {exact: true}).waitFor();
  assert.equal(f.reads.length, countAfterRefresh, 'successful retries replace the saved snapshot');
  await page.keyboard.press('Escape');
  await page.locator('#account-button').click();
  await page.locator('#account-logout').click();
  await page.locator('#account-login-form').waitFor();
  await page.keyboard.press('Escape');
  page = await f.visit(2);
  await page.locator('#view-suggestions').getByRole('button', {name: '登录账号'}).waitFor();
  assert.equal(await page.getByRole('article').count(), 0);
  assert.equal(f.reads.length, countAfterRefresh, 'logging out never reads the cached account’s board');
  await f.useAccount('bob');
  page = await f.visit(3);
  dialog = await f.discuss(page);
  await dialog.getByText('网络恢复后新增的评论', {exact: true}).waitFor();
  assert.equal(await dialog.getByRole('radio', {name: '5 星', exact: true}).isChecked(), true);
  assert.equal(await dialog.getByRole('radio', {name: '1 星', exact: true}).isChecked(), false);
  assert.deepEqual(f.reads.slice(countAfterRefresh), [endpoint, f.detailPath]);
});

test('older pages of a visited board and discussion are readable in a new window without fetching them twice', async t => {
  const f = await cacheFixture(t);
  for (let i = 1; i <= 10; i++) await f.addTopic('后续想法 ' + i);
  for (let i = 1; i < 20; i++) await f.addComment('后续留言 ' + i);
  const {comment: lastReply} = await f.addComment('对早期留言的回复', f.firstComment.id);
  async function readOlderPages(page) {
    await page.getByRole('heading', {name: '后续想法 10', exact: true}).waitFor();
    const oldestTopic = page.getByRole('heading', {name: '缓存讨论', exact: true});
    if (!await oldestTopic.isVisible()) await page.getByRole('button', {name: '加载更多建议'}).click();
    await oldestTopic.waitFor();
    assert.equal(await page.getByRole('article').count(), 11);
    const discussion = await f.discuss(page);
    const reply = discussion.locator('[data-comment-id="' + lastReply.id + '"]');
    await reply.getByText(lastReply.text, {exact: true}).waitFor();
    const firstComment = discussion.locator('[data-comment-id="' + f.firstComment.id + '"]');
    if (!await firstComment.isVisible()) {
      await discussion.getByText(f.firstComment.text, {exact: false}).waitFor();
      await discussion.getByRole('button', {name: '加载更多评论'}).click();
    }
    await firstComment.getByRole('list').getByText(lastReply.text, {exact: true}).waitFor();
    assert.equal(await discussion.locator('[data-comment-id]').count(), 21);
    assert.equal(await reply.count(), 1, 'loading the parent moves the existing reply into its thread exactly once');
  }
  await readOlderPages(await f.visit(0));
  const expected = [endpoint, endpoint + '?cursor=1', f.detailPath, f.detailPath + '?cursor=1'];
  assert.deepEqual(f.reads, expected);
  const page = await f.visit(1);
  await readOlderPages(page);
  assert.deepEqual(f.reads, expected);
  await page.keyboard.press('Escape');
  await f.addComment('已发布的最新留言');
  await page.getByRole('button', {name: '刷新', exact: true}).click();
  const oldestCard = page.getByRole('article').filter({hasText: '缓存讨论'});
  await oldestCard.getByText('22 条评论', {exact: true}).waitFor();
  assert.equal(await page.getByRole('article').count(), 11);
});

test('another window signing out clears the previous member’s returning or open square', async t => {
  const f = await cacheFixture(t);
  const page = await f.visit(0);
  const discussion = await f.discuss(page);
  await discussion.getByText('第一条评论', {exact: true}).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-view="copy"]:visible').first().click();
  const other = await page.context().newPage();
  await other.goto(origin);
  await other.locator('#account-button').click();
  await other.locator('#account-logout').click();
  await other.locator('#account-login-form').waitFor();
  await page.bringToFront();
  await page.locator('[data-view="suggestions"]:visible').first().click();
  await page.locator('#view-suggestions').getByRole('button', {name: '登录账号'}).waitFor();
  assert.equal(await page.getByRole('article').count(), 0);
  assert.deepEqual(f.reads, [endpoint, f.detailPath]);

  await f.useAccount('bob');
  await page.locator('[data-view="copy"]:visible').first().click();
  await page.locator('[data-view="suggestions"]:visible').first().click();
  const openDiscussion = await f.discuss(page);
  await openDiscussion.getByText('第一条评论', {exact: true}).waitFor();
  assert.equal(await openDiscussion.getByRole('radio', {name: '5 星', exact: true}).isChecked(), true);
  await other.keyboard.press('Escape');
  await other.locator('#account-button').click();
  await other.locator('#account-logout').click();
  await other.locator('#account-login-form').waitFor();
  // The first window stays on its discussion, without focus or navigation to prompt revalidation.
  await openDiscussion.waitFor({state: 'hidden'});
  await page.locator('#view-suggestions').getByRole('button', {name: '登录账号'}).waitFor();
  assert.equal(await page.getByRole('article').count(), 0);
  assert.deepEqual(f.reads, [endpoint, f.detailPath, endpoint, f.detailPath]);
});
