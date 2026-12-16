'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { request } = require('../desktop/converter/integration.cjs');

test('toolbox only resolves its fixed entries and never forwards renderer arguments', async () => {
  const urls = [], calls = [];
  const dependencies = {
    platform: 'darwin',
    shell: { openExternal: async url => urls.push(url) },
    run: async (cmd, args) => { calls.push([cmd, ...args]); throw new Error('App absent'); },
  };
  const list = await request('tools', null, dependencies);
  assert.equal(list.length, 10);
  assert.equal(new Set(list.map(item => item.id)).size, 10);
  for (const { id } of list) {
    assert.equal(await request('openTool', { id, url: 'file:///bad', path: '/bad' }, dependencies), 'store');
    const [cmd, flag, bundle] = calls.at(-1);
    assert.equal(cmd, '/usr/bin/open');
    assert.equal(flag, '-b');
    assert.match(bundle, /^com\.[a-z.]+$/);
    assert.match(urls.at(-1), /^https:\/\/apps\.apple\.com\/app\/id\d+$/);
  }
  assert.equal(new Set(urls).size, 10);
  for (const id of ['__proto__', '../', 'https://invalid', null, 1, {}]) {
    await assert.rejects(request('openTool', { id }, dependencies), /未知工具/);
  }
  assert.equal(calls.length, 10);
  assert.equal(urls.length, 10);
  dependencies.run = async () => {};
  assert.equal(await request('openTool', { id: 'player' }, dependencies), 'opened');
  assert.equal(urls.length, 10);
  dependencies.platform = 'win32';
  assert.equal(await request('openTool', { id: 'player' }, dependencies), 'store');
  assert.equal(urls.at(-1), 'https://apps.apple.com/app/id1470926410');
});
