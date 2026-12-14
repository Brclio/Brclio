'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createMembershipCache } = require('./membership-cache.cjs');

function deviceStorage() {
  const deviceKey = crypto.randomBytes(32);
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    async encryptStringAsync(input) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', deviceKey, iv);
      const bytes = Buffer.concat([cipher.update(input, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    async decryptStringAsync(bytes) {
      const cipher = crypto.createDecipheriv('aes-256-gcm', deviceKey, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return { result: cipher.update(bytes.subarray(28), undefined, 'utf8') + cipher.final('utf8') };
    }
  };
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-membership-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const storage = deviceStorage();
  const open = (safeStorage = storage) => createMembershipCache({ directory, safeStorage });
  return { open, storage, directory, file: path.join(directory, 'membership-cache.v1.json') };
}

const token = 'private-account-bearer-123';
const session = { user: { id: 'alice', username: 'Alice', providers: ['github'] }, passwordEnabled: false, providerUnlinkEnabled: true };
const membership = { userId: 'alice', active: true, expiresAt: '2030-01-12T03:04:05.000Z',
  permissions: { xhsOriginalVideo: true, xhsProfileBatch: false } };

test('confirmed public account and membership survive restart on the original device and login', async t => {
  const f = await fixture(t), cache = f.open();
  await cache.write(token, { session: { ...session, csrf: 'private-csrf', token }, membership });
  const contents = await fs.readFile(f.file, 'utf8');
  assert.ok(!contents.includes(token) && !contents.includes('private-csrf'));
  const saved = JSON.parse(contents);
  const key = (await f.storage.decryptStringAsync(Buffer.from(saved.wrappedKey, 'base64'))).result;
  assert.equal(key.length, 64);
  assert.ok(!contents.includes(key));
  assert.deepEqual(await f.open().read(token), { session, membership });
  assert.equal(await f.open().read('second-login-for-alice'), null);
  assert.equal(await f.open(deviceStorage()).read(token), null);
  const replacement = { ...membership, active: false, permissions: { xhsOriginalVideo: false, xhsProfileBatch: false } };
  await f.open().write(token, { session, membership: replacement });
  assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8')).wrappedKey, saved.wrappedKey);
  assert.deepEqual((await f.open().read(token)).membership, replacement);
});

test('edited entitlements, permissions and identity never verify after reopening', async t => {
  const f = await fixture(t);
  await f.open().write(token, { session, membership });
  const saved = await fs.readFile(f.file, 'utf8');
  for (const change of [
    record => { record.snapshot.membership.expiresAt = '2099-01-01T00:00:00Z'; },
    record => { record.snapshot.membership.permanent = true; },
    record => { record.snapshot.membership.permissions.xhsProfileBatch = true; },
    record => { record.snapshot.session.user.id = 'another-account'; },
    record => { record.mac = '00'; }
  ]) {
    const modified = JSON.parse(saved);
    change(modified);
    await fs.writeFile(f.file, JSON.stringify(modified));
    assert.equal(await f.open().read(token), null);
  }
  await assert.rejects(f.open().write(token, { session, membership: { ...membership, userId: 'other' } }));
});

test('logout queued behind a write removes the snapshot and its device key', async t => {
  const f = await fixture(t), cache = f.open();
  const write = cache.write(token, { session, membership });
  const clear = cache.clear();
  await Promise.all([write, clear]);
  assert.equal(await cache.read(token), null);
  assert.equal(await f.open().read(token), null);
  assert.deepEqual(await fs.readdir(f.directory), []);
});

test('when OS protection is unavailable new state is kept only in memory', async t => {
  const f = await fixture(t);
  await f.open().write(token, { session, membership });
  const cache = f.open({ isAsyncEncryptionAvailable: async () => false });
  assert.equal(await cache.read(token), null);
  await cache.write(token, { session, membership: null });
  assert.deepEqual(await cache.read(token), { session, membership: null });
  assert.deepEqual(await fs.readdir(f.directory), []);
  assert.equal(await f.open().read(token), null);
});

test('activation, renewal and a replacement login each generate a new key', async t => {
  const f = await fixture(t), cache = f.open();
  const savedKey = async () => JSON.parse(await fs.readFile(f.file, 'utf8')).wrappedKey;
  await cache.write(token, { session, membership: { ...membership, active: false } });
  const keys = [await savedKey()];
  await cache.write(token, { session, membership });
  keys.push(await savedKey());
  const renewed = { ...membership, expiresAt: '2031-01-01T00:00:00.000Z' };
  await cache.write(token, { session, membership: renewed });
  keys.push(await savedKey());
  await cache.write(token, { session: { ...session, passwordEnabled: true } });
  assert.equal(await savedKey(), keys.at(-1));
  assert.deepEqual((await cache.read(token)).membership, renewed);
  await cache.write('replacement-bearer', { session, membership: null });
  keys.push(await savedKey());
  assert.equal(new Set(keys).size, 4);
  assert.equal(await cache.read(token), null);
});
