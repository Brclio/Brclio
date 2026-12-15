'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getFinderRequest, MAX_PAYLOAD_BYTES } = require('./deep-link.cjs');
const { getLaunchRequest } = require('./arguments.cjs');

const encode = paths => Buffer.from(JSON.stringify(paths), 'utf8').toString('base64url');
const link = paths => `brclio://copy-path?payload=${encode(paths)}`;
const fromArgs = argv => getLaunchRequest(argv, 'darwin');
const invalid = value => assert.throws(() => getFinderRequest(value), /Finder 路径请求无效/);

test('Finder URL preserves absolute paths and literal Unicode, spaces, quotes, shell syntax', () => {
  const paths = ['/Users/中文 用户/a b.txt', '/Volumes/Disk/O\'Reilly "file";$(touch x)&.txt', '/Applications/Brclio.app', '/'];
  assert.deepEqual(getFinderRequest(link(paths)), { copyPaths: paths });
  assert.deepEqual(getFinderRequest(link(paths).replace('brclio:', 'BRCLIO:')), { copyPaths: paths });
  assert.deepEqual(getFinderRequest(link(paths).replace('copy-path?', 'copy-path/?')), { copyPaths: paths });
});

test('unrelated arguments and URL schemes do not become Finder copy commands', () => {
  for (const value of [undefined, null, 1, {}, '', '--copy-path', '/tmp/file', 'https://example.com/file']) assert.equal(getFinderRequest(value), null);
  const paths = ['/tmp/file'];
  assert.deepEqual(fromArgs(['electron', '/app', '--flag', link(paths)]), { copyPaths: paths });
  assert.equal(fromArgs(['electron', '/app', 'https://example.com']), null);
  assert.deepEqual(fromArgs([link(paths), link(['/tmp/other'])]), { copyPaths: paths });
  assert.throws(() => fromArgs(['brclio://unsupported', link(paths)]), /Finder 路径请求无效/);
});

test('Finder terminal action carries exactly one path without copying or accepting commands', () => {
  const terminalLink = items => 'brclio://open-terminal?payload=' + encode(items);
  const target = "/tmp/中文 ' $(echo hello)&.txt";
  const url = terminalLink([target]);
  assert.deepEqual(getFinderRequest(url), { terminalPath: target });
  assert.deepEqual(fromArgs(['Brclio', url]), { terminalPath: target });
  assert.equal(getLaunchRequest(['Brclio', url], 'win32'), null);
  for (const items of [[], ['relative'], ['/tmp', '/other'], ['/tmp/\n'], [{ cwd: '/tmp' }]]) invalid(terminalLink(items));
  for (const value of [url + '&command=whoami', url + '#x', url.replace('terminal?', 'terminal/run?')]) invalid(value);
});

test('only the exact copy action and one payload parameter are accepted', () => {
  const payload = encode(['/tmp/file']);
  for (const value of [
    `brclio://other?payload=${payload}`, `brclio://copy-path/action?payload=${payload}`,
    `brclio://copy-path//?payload=${payload}`, `brclio://user@copy-path?payload=${payload}`,
    `brclio://user:password@copy-path?payload=${payload}`, `brclio://copy-path:123?payload=${payload}`,
    `brclio://copy-path?payload=${payload}#fragment`, 'brclio://copy-path',
    `brclio://copy-path?payload=${payload}&payload=${payload}`, `brclio://copy-path?payload=${payload}&extra=1`,
    `brclio://copy-path?Payload=${payload}`, 'brclio://copy-path?payload=', 'brclio://',
  ]) invalid(value);
});

test('payload requires canonical unpadded base64url rather than permissive Buffer decoding', () => {
  const payload = encode(['/ab']); // Seven JSON bytes ensure unused trailing bits.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const alteredBits = payload.slice(0, -1) + alphabet[alphabet.indexOf(payload.at(-1)) + 1];
  assert.deepEqual(Buffer.from(alteredBits, 'base64url'), Buffer.from(payload, 'base64url'));
  for (const encoded of [payload + '=', alteredBits, payload + '!', '+/', 'a', '_', 'not-base64%']) invalid(`brclio://copy-path?payload=${encoded}`);
});

test('payload rejects malformed UTF-8, malformed JSON, and non-array or non-string values', () => {
  const malformedUTF8 = Buffer.from([0x5b, 0x22, 0x2f, 0xc3, 0x28, 0x22, 0x5d]);
  invalid(`brclio://copy-path?payload=${malformedUTF8.toString('base64url')}`);
  invalid(`brclio://copy-path?payload=${Buffer.from('["/missing-bracket"').toString('base64url')}`);
  for (const paths of [null, {}, '/tmp/file', [], [null], [1], [{}], [['/tmp/file']]]) invalid(link(paths));
});

test('payload rejects relative paths and C0, DEL, or C1 control characters', () => {
  for (const paths of [[''], ['relative/file'], ['./file'], ['../file'], ['C:\\file'], ['\\\\server\\file']]) invalid(link(paths));
  for (const character of ['\0', '\t', '\n', '\r', '\x1f', '\x7f', '\u0080', '\u0085', '\u009f']) invalid(link([`/tmp/a${character}b`]));
});

test('payload byte and path-count boundaries are enforced without truncation', () => {
  const thousand = Array.from({ length: 1000 }, (_, index) => `/tmp/${index}`);
  assert.deepEqual(getFinderRequest(link(thousand)), { copyPaths: thousand });
  invalid(link([...thousand, '/tmp/1000']));
  const maximum = ['/' + 'x'.repeat(MAX_PAYLOAD_BYTES - 5)];
  assert.equal(Buffer.byteLength(JSON.stringify(maximum)), MAX_PAYLOAD_BYTES);
  assert.deepEqual(getFinderRequest(link(maximum)), { copyPaths: maximum });
  invalid(link([maximum[0] + 'x']));
  invalid(`brclio://copy-path?payload=${'a'.repeat(MAX_PAYLOAD_BYTES * 2)}`);
  invalid(link(['/' + '中'.repeat(MAX_PAYLOAD_BYTES / 2)]));
});
