// Public post-deploy verification. No account or repository credentials are needed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validateIndex } from './worker.mjs';

const site = 'https://tools.brclio.com/downloader/';
const downloads = 'https://tools.brclio.com/downloads';
const gh = 'https://github.com/Brclio/Brclio/releases/download/';
async function read(url, redirect = 'follow', method = 'GET') {
  const response = await fetch(url,{method,redirect,signal:AbortSignal.timeout(90000),headers:{'User-Agent':'Brclio-Downloader-Verification'}});
  assert.ok(!response.headers.get('cf-mitigated'),'unexpected Cloudflare challenge at '+url);
  return response;
}
async function json(url) {
  const response = await read(url);
  assert.equal(response.status,200,url);
  return response.json();
}

for (const oldPage of [site.slice(0,-1), site, site+'index.html?platform=mac']) {
  for (const method of ['GET','HEAD']) {
    const response = await read(oldPage, 'manual', method);
    assert.equal(response.status, 302, oldPage);
    assert.equal(response.headers.get('location'), downloads);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), '');
  }
}
const main = await json('https://tools.brclio.com/api/releases/latest');
assert.match(main.tag,/^v\d+\.\d+\.\d+$/);
assert.equal(main.releaseURL,'https://github.com/Brclio/Brclio/releases/tag/'+main.tag);
const desktop = await read(downloads, 'manual');
assert.equal(desktop.status, 200);
const html = await desktop.text();
const links = [...html.matchAll(/href="([^"]+)"/g)].map(match => match[1]);
assert.equal(links.some(url => /android|\.apk(?:$|[?#])/i.test(url)), false);
for (const id of ['mac-arm64', 'mac-x64', 'windows-x64']) {
  const file = main.assets.find(asset => asset.platform === id);
  assert.ok(file, 'The current release must have the desktop installer for ' + id);
  assert.ok(links.includes(file.url), 'Missing direct installer link for ' + id);
  assert.ok(links.includes('/downloader/lite/' + id) && links.includes('/downloader/full/' + id));
  const installer = await read(file.url, 'follow', 'HEAD');
  assert.equal(installer.status, 200, file.name);
  const length = installer.headers.get('content-length');
  if (length !== null) assert.equal(Number(length), file.size, file.name);
  console.log('Desktop client installer verified', file.name);
}
const lite = validateIndex(await json(gh+'lite-stable/latest.json'),'lite');
const full = validateIndex(await json(gh+'downloader-stable/latest.json'),'full');
for(const file of lite.assets){
  const path = site+'lite/'+file.id;
  const res = await read(path,'manual');
  assert.equal(res.status,200,path);
  assert.equal(res.headers.get('content-type'),'application/octet-stream');
  assert.equal(res.headers.get('x-checksum-sha256'),file.sha256);
  assert.equal(res.headers.get('content-disposition'),'attachment; filename="'+file.name+'"');
  const hash = createHash('sha256'); let size=0;
  for await(const chunk of res.body){
    size+=chunk.length; assert.ok(size<=file.size); hash.update(chunk);
  }
  assert.equal(size,file.size); assert.equal(hash.digest('hex'),file.sha256);
  console.log(file.name,size,file.sha256);
}
for(const file of full.assets){
  const res = await read(site+'full/'+file.id,'manual');
  assert.equal(res.status,302); assert.equal(res.headers.get('location'),file.url);
  console.log('Full release link verified',file.name);
}
const homepage = await read('https://tools.brclio.com/','manual');
assert.equal(homepage.status,200); assert.match(await homepage.text(),/href="\/downloads"/);
const health = await json('https://tools.brclio.com/api/health');
assert.equal(health.ok,true); assert.equal(health.service,'brclio-client-services');
console.log('Existing client service healthy; latest stable client:',main.tag);
