const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const source = readFileSync(require.resolve('../web/parenting-android-audio.js'), 'utf8');
class Element extends EventTarget {
  attributes = new Map();
  isConnected = true;
  getAttribute(key) { return this.attributes.get(key); }
  setAttribute(key, value) { this.attributes.set(key, value); }
  removeAttribute(key) { this.attributes.delete(key); }
}

function fixture() {
  const owner = new EventTarget();
  const window = new EventTarget();
  const document = new EventTarget();
  document.createElement = () => new Element();
  document.getElementById = () => Object.assign(new Element(), { value: 'both' });
  const commands = [];
  let state = { id: '', status: 'idle' };
  let filter = { search: '', language: '' };
  let stopped = 0;
  let node;
  owner.BrclioHost = { parentingAudio: async input => {
    commands.push(input);
    return input.action === 'state' ? state : { ok: true };
  } };
  window.parent = owner;
  vm.runInNewContext(source, { window, document, Event, performance, setInterval, clearInterval });
  const adapter = window.BrclioAndroidAudio.connect({
    getQueue: () => ['first', 'second'],
    getFilter: () => filter,
    onFilter(next) { filter = next; adapter.updateQueue(); },
    onTrack(id) { node = adapter.element({ id, audio: 'catalog-' + id, duration: 120 }); },
    onStop() { ++stopped; }
  });
  node = adapter.element({ id: 'first', audio: 'catalog-first', duration: 120 });
  return {
    adapter, commands, get node() { return node; }, get filter() { return filter; }, get stopped() { return stopped; },
    set state(next) { state = next; },
    notify(next) { owner.dispatchEvent(Object.assign(new Event('brclio:android-audio'), { detail: next })); }
  };
}

test('a recreated player restores native track and filters without overwriting the service queue', async () => {
  const f = fixture();
  f.state = { id: 'second', token: 'old-activity', status: 'paused', position: 23, duration: 120,
    repeat: true, muted: false, filter: { search: 'test', language: 'en' } };
  await f.adapter.restore();
  assert.deepEqual(f.filter, { search: 'test', language: 'en' });
  assert.equal(f.node.src, 'catalog-second');
  assert.equal(f.node.currentTime, 23);
  assert.equal(f.node.loop, true);
  assert.deepEqual(f.commands.map(command => command.action), ['state']);
});

test('late events and pending starts cannot clear a song, while a service that ended in the background can', async () => {
  const f = fixture();
  await f.node.play();
  const token = f.commands[0].token;
  const paused = { id: 'first', token, status: 'paused', position: 22, duration: 120 };
  f.notify(paused);
  f.notify({ id: '', token: 'previous-song', status: 'idle' });
  f.state = { id: '', status: 'idle', pending: true };
  await f.adapter.restore();
  assert.equal(f.stopped, 0);
  assert.equal(f.node.currentTime, 22);
  f.state = { id: '', status: 'idle', pending: false };
  await f.adapter.restore();
  assert.equal(f.stopped, 1);
  assert.equal(f.node.currentTime, 0);
  assert.equal(f.node.src, '');
});
