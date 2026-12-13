import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {createSession,sessionFrom,safeEqual,sameOrigin,clearSessionCookie} from '../src/auth.js';
const env={ADMIN_EMAIL:'admin@example.com',SESSION_SECRET:'test-session-secret-with-at-least-32-characters'};
test('admin sessions are signed, HttpOnly Secure Strict and reject tampering or identity changes',async()=>{
  const session=await createSession(env);assert.match(session.cookie,/^__Host-brclio_admin=/);assert.match(session.cookie,/HttpOnly; Secure; SameSite=Strict/);
  const cookie=session.cookie.split(';')[0];const request=new Request('https://updates.example/api/admin/config',{headers:{cookie}});
  assert.equal((await sessionFrom(request,env)).csrf,session.csrf);
  assert.equal(await sessionFrom(new Request(request,{headers:{cookie:cookie.replace(/\.([A-Za-z0-9_-])/,(_,char)=>'.'+(char==='A'?'B':'A'))}}),env),null);
  assert.equal(await sessionFrom(request,{...env,ADMIN_EMAIL:'changed@example.com'}),null);
  assert.equal(await sessionFrom(request,{...env,SESSION_SECRET:'different-secret-with-at-least-32-characters'}),null);
  assert.match(clearSessionCookie(),/Max-Age=0/);
});
test('account-only signatures are incompatible with old console validators, while existing console sessions survive upgrades', async () => {
  const settings = {...env, ACCOUNT_ADMIN_EMAIL:env.ADMIN_EMAIL, GOOGLE_CLIENT_ID:'id', GOOGLE_CLIENT_SECRET:'secret'};
  const legacySignature = payload => createHmac('sha256', settings.SESSION_SECRET).update(payload).digest('base64url');
  const read = token => sessionFrom(new Request('https://updates.example/api/admin/accounts', {
    headers:{cookie:'__Host-brclio_admin=' + token}
  }), settings);
  const {cookie} = await createSession(settings, 'accounts');
  const token = cookie.split(';')[0].split('=')[1];
  const [payload, signature] = token.split('.');
  assert.equal((await read(token)).scope, 'accounts');
  assert.notEqual(signature, legacySignature(payload));
  assert.equal(await read(payload + '.' + legacySignature(payload)), null);
  const legacy = Buffer.from(JSON.stringify({email:env.ADMIN_EMAIL, exp:Math.floor(Date.now()/1000)+600, csrf:'legacy'})).toString('base64url');
  assert.equal((await read(legacy + '.' + legacySignature(legacy))).csrf, 'legacy');
});
test('credentials use fixed digest comparisons and origin protection excludes cross-origin mutations',async()=>{
  assert.equal(await safeEqual('correct','correct'),true);assert.equal(await safeEqual('wrong','correct'),false);
  assert.equal(sameOrigin(new Request('https://updates.example/api/admin/login',{headers:{origin:'https://updates.example'}})),true);
  assert.equal(sameOrigin(new Request('https://updates.example/api/admin/login',{headers:{origin:'https://evil.example'}})),false);
  assert.equal(sameOrigin(new Request('https://updates.example/api/admin/login')),false);
});
