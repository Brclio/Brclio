'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createPendingLogout } = require('./pending-logout.cjs');

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-pending-logout-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const secrets = new Map();
  const available = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    async encryptStringAsync(value) {
      const bytes = crypto.randomBytes(24);
      secrets.set(bytes.toString('hex'), value);
      return bytes;
    },
    async decryptStringAsync(bytes) {
      return { result: secrets.get(bytes.toString('hex')) };
    },
  };
  return { directory, folder: path.join(directory, 'pending-logouts'), open(safeStorage = available) {
    const queue = createPendingLogout({ directory, safeStorage });
    t.after(() => queue.close());
    return queue;
  } };
}

test('offline logout persists only wrapped credentials and retries each old login after restart', async t => {
  const f = await fixture(t);
  const first = f.open();
  const old = 'old-local-bearer', revoked = 'already-revoked-bearer';
  await Promise.all([first.enqueue(old), first.enqueue(revoked)]);
  await first.flush(async () => { throw new Error('offline'); });
  first.close();
  const names = await fs.readdir(f.folder);
  assert.equal(names.length, 2);
  for (const name of names) {
    const file = await fs.readFile(path.join(f.folder, name));
    assert.ok(!file.includes(old) && !file.includes(revoked));
  }
  const reopened = f.open(), attempted = [];
  await reopened.flush(async token => {
    attempted.push(token);
    if (token === revoked) throw Object.assign(new Error(), { status: 401 });
  });
  assert.deepEqual(attempted.sort(), [old, revoked].sort());
  assert.deepEqual(await fs.readdir(f.folder), []);
  await reopened.flush(async token => { attempted.push(token); });
  assert.equal(attempted.length, 2);
});

test('unavailable OS storage keeps offline logout only in memory and retries without another login', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t), queue = f.open({ isAsyncEncryptionAvailable: async () => false });
  const token = 'memory-only-bearer';
  await queue.enqueue(token);
  assert.deepEqual(await fs.readdir(f.directory), []);
  const done = Promise.withResolvers();
  let attempts = 0;
  await queue.flush(async value => {
    assert.equal(value, token);
    if (++attempts === 1) throw new Error('network down');
    done.resolve();
  });
  t.mock.timers.tick(5000);
  await done.promise;
  await queue.flush(async () => { attempts++; });
  assert.equal(attempts, 2);
});
