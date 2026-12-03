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
test('workerd streams a 99,999,999-byte upload and emits the exact GitHub request without buffering the image', async t => {
  const bundled = await build({stdin: {resolveDir: fileURLToPath(new URL('..', import.meta.url)), contents: `
    import {handleChatUpload} from './src/chat-upload.js';
    export default {fetch(req,env){return handleChatUpload(req,env,{id:'alice'},{chatTokenProvider:()=> 'fixture'});}};
  `}, bundle:true, write:false, format:'esm', platform:'browser'});
  const bytes = Buffer.alloc(99_999_999, 0x95);
  png.copy(bytes);
  const sha = shaOf(bytes), hash = createHash('sha256');
  hash.update('{"encoding":"base64","content":"');
  for (let i = 0; i < bytes.length; i += 48_000) hash.update(bytes.subarray(i, i + 48_000).toString('base64'));
  const expected = hash.update('"}').digest('hex');
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules:true, cf:false, log:new Log(LogLevel.NONE), bindings:env,
    compatibilityDate:'2026-10-18', compatibilityFlags:['nodejs_compat'],
    script:bundled.outputFiles[0].text, outboundService: async req => {
      if (!req.url.endsWith('/git/blobs')) return Response.json({private:true,full_name:chatRepository});
      const received = createHash('sha256');
      let length = 0;
      for await (const chunk of req.body) { received.update(chunk); length += chunk.length; }
      assert.equal(length, Number(req.headers.get('content-length')));
      assert.equal(received.digest('hex'), expected);
      return Response.json({sha});
    }
  }));
  t.after(() => worker.dispose());
  const res = await worker.dispatchFetch(address, {method:'POST', headers:headers(bytes), body:bytes});
  const result = await res.json();
  assert.equal(res.status, 200, JSON.stringify(result));
  assert.equal((await verifyChatImage(env, 'alice', result.receipt)).size, bytes.length);
});
