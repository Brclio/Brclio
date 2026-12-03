import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Log, LogLevel, Miniflare, convertV4MiniflareOptions} from 'miniflare';
import {chatRepository, handleChatUpload, verifyChatImage} from '../src/chat-upload.js';
import desktop from '../../desktop/chat-image-upload.cjs';

const env = {SESSION_SECRET: 'chat-test-session-secret-of-at-least-32-characters'};
const address = 'https://chat.test/api/account/chat/uploads';
const png = Buffer.from([137,80,78,71,13,10,26,10,19,32,0,255]);
const shaOf = bytes => createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
function headers(bytes) {
  return {'Content-Type': 'image/png', 'X-Brclio-Image-Bytes': String(bytes.length),
    'X-Brclio-Image-Name': encodeURIComponent('图.png'), 'X-Brclio-Image-Sha': shaOf(bytes)};
}
function input(bytes, overrides = {}) {
  return new Request(address, {method: 'POST', headers: {...headers(bytes), ...overrides}, body: bytes});
}
function github(isPrivate = true) {
  return {chatTokenProvider: () => 'fixture', chatFetchImpl: async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    if (url.endsWith('/git/blobs')) {
      const blob = await new Response(init.body).json();
      assert.equal(blob.encoding, 'base64');
      return Response.json({sha: shaOf(Buffer.from(blob.content, 'base64'))});
    }
    return Response.json({full_name: chatRepository, private: isPrivate});
  }};
}
test('desktop and Worker agree on image bytes, names, digest and account-bound receipt', async () => {
  const receipt = await desktop.uploadChatImage({bytes: png, mime: 'image/png', name: '图.png',
    request: async (path, body, headers) => {
      const req = new Request('https://chat.test'+path, {method: 'POST', headers, body});
      const res = await handleChatUpload(req, env, {id:'alice'}, github());
      assert.equal(res.status, 200); return res.json();
    }});
  assert.deepEqual(await verifyChatImage(env, 'alice', receipt), {size: png.length, mime: 'image/png', name: '图.png', sha: shaOf(png)});
  await assert.rejects(verifyChatImage(env, 'bob', receipt));
  await assert.rejects(verifyChatImage(env, 'alice', 'bad'));
});
test('invalid type, wrong digest, truncated bodies, public repo and 100 MB boundary fail without receipts', async () => {
  for (const [req, status, privateRepo] of [
    [input(png, {'Content-Type': 'video/mp4'}),400,true],
    [input(png, {'X-Brclio-Image-Bytes': '100000000'}),413,true],
    [input(Buffer.from('plain text')),400,true], [input(png, {'X-Brclio-Image-Sha':'a'.repeat(40)}),400,true],
    [input(png, {'X-Brclio-Image-Bytes':'9'}),413,true], [input(png, {'X-Brclio-Image-Bytes':'99'}),400,true],
    [input(png),503,false]
  ]) {
    const res = await handleChatUpload(req, env, {id:'alice'}, github(privateRepo));
    assert.equal(res.status, status); assert.equal((await res.json()).receipt, undefined);
  }
});
test('workerd stages 99,999,999 bytes as 25 bounded Git blobs and signs an account-bound compact image receipt', async t => {
  const bundled = await build({stdin: {resolveDir: fileURLToPath(new URL('..', import.meta.url)), contents: `
    import {handleChatUpload} from './src/chat-upload.js';
    export default {fetch(req,env){return handleChatUpload(req,env,{id:'alice'},{chatTokenProvider:()=> 'fixture'});}};
  `}, bundle:true, write:false, format:'esm', platform:'browser'});
  const bytes = Buffer.alloc(99_999_999, 0x95);
  png.copy(bytes);
  const sha = shaOf(bytes), sizes = [];
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules:true, cf:false, log:new Log(LogLevel.NONE), bindings:env,
    compatibilityDate:'2026-10-18', compatibilityFlags:['nodejs_compat'],
    script:bundled.outputFiles[0].text, outboundService: async req => {
      if (!req.url.endsWith('/git/blobs')) return Response.json({private:true,full_name:chatRepository});
      assert.ok(Number(req.headers.get('content-length')) < 5_400_000);
      const blob = await req.json(), decoded = Buffer.from(blob.content, 'base64');
      sizes.push(decoded.length);
      return Response.json({sha: shaOf(decoded)});
    }
  }));
  t.after(() => worker.dispose());
  const receipts = [], name = '🍵'.repeat(116) + '.png';
  async function complete(list) {
    return worker.dispatchFetch(address + '/complete', {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({expectedUserId: 'alice', receipts: list})});
  }
  assert.equal((await worker.dispatchFetch(address, {method:'POST', headers:headers(bytes), body:png})).status, 413);
  for (let index = 0; index < 25; index++) {
    const part = bytes.subarray(index * 4_000_000, (index + 1) * 4_000_000), partSha = shaOf(part);
    const res = await worker.dispatchFetch(address + '/parts', {method:'POST', headers: {
      'Content-Type':'image/png', 'X-Brclio-Image-Bytes':String(bytes.length), 'X-Brclio-Image-Name': encodeURIComponent(name),
      'X-Brclio-Image-Sha':sha, 'X-Brclio-Part-Index':String(index), 'X-Brclio-Part-Sha':partSha}, body:part});
    const result = await res.json();
    assert.equal(res.status, 200, JSON.stringify(result)); assert.equal(result.sha, partSha);
    receipts.push(result.receipt);
  }
  assert.deepEqual(sizes, [...Array(24).fill(4_000_000), 3_999_999]);
  assert.equal((await complete(receipts.slice(1))).status, 400);
  assert.equal((await complete([...receipts].reverse())).status, 400);
  assert.equal((await complete(receipts.map((r, i) => i === 9 ? 'invalid' : r))).status, 400);
  const done = await complete(receipts), result = await done.json();
  assert.equal(done.status, 200, JSON.stringify(result)); assert.equal(result.sha, sha);
  assert.ok(result.receipt.length < 4096);
  const image = await verifyChatImage(env, 'alice', result.receipt);
  assert.equal(image.size, bytes.length); assert.equal(image.name, name);
  assert.equal(image.parts.length, 25);
  assert.match(image.manifest, /^[a-f0-9]{64}$/);
  await assert.rejects(verifyChatImage(env, 'bob', result.receipt));
});
