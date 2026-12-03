import {test} from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';import vm from 'node:vm';import {setImmediate} from 'node:timers/promises';
import {releaseSummary} from '../src/releases.js';
const script=await readFile(new URL('../src/home-client.txt',import.meta.url),'utf8');
function fixture(version){const tag='v'+version,base='https://github.com/Brclio/Brclio/releases/';return{version,tag,publishedAt:'2026-10-18T00:00:00Z',releaseURL:base+'tag/'+tag,assets:[{platform:'android',name:'Brclio-'+version+'-android.apk',size:4096,url:base+'download/'+tag+'/Brclio-'+version+'-android.apk',checksumURL:base+'download/'+tag+'/SHA256SUMS.txt'}]};}
async function render(version,{available=true,summary=fixture(version),legacyHTML=false}={}){
 const elements=new Map();function element(){return{textContent:'',hidden:false,dataset:{},children:[],addEventListener(){},append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;}};}
 const document={getElementById(id){if(legacyHTML && id==='android-stable-download')return null;if(!elements.has(id))elements.set(id,element());return elements.get(id);},querySelectorAll(){return[];},createElement:element};
 document.getElementById('development-note').textContent='neutral pending release metadata';
 vm.runInNewContext(script,{document,navigator:{clipboard:{writeText:async()=>{}}},URL,AbortController,setTimeout,clearTimeout,fetch:async()=>available?Response.json(summary):new Response('{}',{status:502})});
 await setImmediate();return elements;
}
test('homepage states proxy support only for validated published stable releases at or above 0.1.9',async()=>{
 for(const version of ['0.0.99','0.1.7','0.1.8']){const elements=await render(version);assert.match(elements.get('development-note').textContent,/尚未包含/);assert.doesNotMatch(elements.get('development-note').textContent,/已包含/);}
 for(const version of ['0.1.9','0.1.10','0.2.0','1.0.0']){const elements=await render(version);const text=elements.get('development-note').textContent;assert.match(text,/已包含内置更新代理/);assert.match(text,/系统代理优先/);assert.match(text,/临时关闭/);assert.match(text,/重新启动后恢复默认开启/);}
});
test('homepage makes no new-release capability claim before or after failed metadata validation',async()=>{
 const failed=await render('0.1.9',{available:false});assert.equal(failed.get('development-note').textContent,'neutral pending release metadata');assert.equal(failed.get('download-grid').hidden,true);
 const html=await readFile(new URL('../src/home.html',import.meta.url),'utf8');assert.match(html,/支持情况将在确认正式版本后显示/);assert.doesNotMatch(html,/当前公开发布的 v0\.1\.8/);
});
test('homepage installers link to validated official assets and separate release notes',async()=>{
 const elements=await render('0.1.9');const links=elements.get('download-grid').children[0].children[2].children;
 assert.equal(links[0].href,fixture('0.1.9').assets[0].url);assert.equal(links[0].dataset.downloadPlatform,'android');
 assert.equal(links[1].href,fixture('0.1.9').releaseURL);assert.equal(links[1].textContent,'发布说明 ↗');
 assert.ok(!links.some(link=>link.href.includes('/api/update')));
 assert.equal(elements.get('download-integrity').children[0].href,fixture('0.1.9').assets[0].checksumURL);
 assert.equal(elements.get('android-stable-download').hidden,true);
});

test('desktop-only latest lists its three installers alongside the separately versioned signed Android package', async () => {
  const version = '0.2.22', tag = 'v' + version;
  const base = 'https://github.com/Brclio/Brclio/releases/';
  const names = ['mac-arm64.dmg', 'mac-arm64.zip', 'mac-x64.dmg', 'mac-x64.zip', 'windows-x64.exe']
    .map(suffix => 'Brclio-' + version + '-' + suffix);
  const summary = releaseSummary({tag_name:tag, html_url:base+'tag/'+tag, published_at:'2026-12-03T10:00:00Z',
    draft:false, prerelease:false, assets:[...names, 'SHA256SUMS.txt'].map(name =>
      ({name, size:4096, browser_download_url:base+'download/'+tag+'/'+name}))});
  assert.deepEqual(summary.assets.map(asset => asset.platform), ['mac-arm64', 'mac-x64', 'windows-x64']);
  const elements = await render(version, {summary});
  const cards = elements.get('download-grid').children;
  assert.equal(cards.length, 4);
  for (const [i, asset] of summary.assets.entries()) assert.equal(cards[i].children[2].children[0].href, asset.url);
  assert.equal(cards[3], elements.get('android-stable-download'));
  assert.equal(cards[3].hidden, false);
  const legacy = await render(version, {summary, legacyHTML: true});
  assert.equal(legacy.get('download-grid').hidden, false);
  assert.equal(legacy.get('download-grid').children.length, 3);
  assert.equal(legacy.get('release-fallback').hidden, true);
  const html = await readFile(new URL('../src/home.html',import.meta.url),'utf8');
  const card = html.match(/<article id="android-stable-download" class="download-card">([\s\S]*?)<\/article>/)?.[1];
  assert.ok(card);
  const links = Array.from(card.matchAll(/href="([^"]+)"/g), match => match[1]);
  assert.deepEqual(links, [base+'download/v0.2.21/Brclio-0.2.21-android.apk', base+'tag/v0.2.21', base+'download/v0.2.21/SHA256SUMS.txt']);
});
