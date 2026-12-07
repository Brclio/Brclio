'use strict';
// Exercise the production main/preload/renderer and native filesystem with
// deterministic HTTPS fixtures. Never reads or writes the user's account data.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { _electron, expect } = require('@playwright/test');
const root = path.resolve(__dirname, '..');
const artifacts = path.join(root, 'artifacts');
const noteId = 'abcdef1234567890abcdef12';
const imageURL = 'https://ci.xiaohongshu.com/fixture-image?imageView2/format/png';
const videoURL = 'https://sns-video-bd.xhscdn.com/spectrum/fixture-original.mp4';
const liveURL = 'https://sns-video-bd.xhscdn.com/spectrum/fixture-live.mp4';
const playbackURL = 'https://sns-video-bd.xhscdn.com/spectrum/fixture-playback.mp4';
const noteURL = `https://www.xiaohongshu.com/explore/${noteId}`;

async function main() {
  await fs.mkdir(artifacts, { recursive: true });
  const platformName = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform];
  const bundledPython = path.join(root, 'runtime', `${platformName}-${process.arch}`, 'python', process.platform === 'win32' ? 'xhs-python.exe' : 'xhs-python');
  assert.equal((await fs.stat(bundledPython)).isFile(), true, 'Run npm run prepare:xhs before verifying the frozen native parser.');
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-xhs-native-'));
  const output = path.join(temporary, 'downloads'); await fs.mkdir(output);
  const videoPath = path.join(temporary, 'fixture.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '0.8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', videoPath], { timeout: 30000, stdio: 'pipe' });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
  const note = { noteId, title: '本地验证笔记', desc: '完整中文文案 #Brclio', imageList: [
    { urlDefault: imageURL, livePhoto: true, stream: { h264: [{ masterUrl: liveURL, width: 160, height: 96, audioCodec: 'aac' }] } },
    { urlDefault: imageURL },
  ], video: { consumer: { originVideoKey: videoURL }, media: { stream: { h264: [{ masterUrl: playbackURL, width: 160, height: 96, audioCodec: 'aac' }] } } } };
  const html = `<!doctype html><title>Fixture</title><script>window.__INITIAL_STATE__=${JSON.stringify({ note: { noteDetailMap: { [noteId]: { note } } } })}</script><p>Offline fixture</p>`;
  const userData = path.join(temporary, 'user-data');
  await fs.mkdir(userData);
  await fs.writeFile(path.join(userData, 'account-session.json'), JSON.stringify({token: 'fixture-desktop-account-session'}), {mode: 0o600});
  const bootstrap = path.join(temporary, 'bootstrap.cjs');
  const metadata = require('../package.json');
  await fs.writeFile(path.join(temporary, 'package.json'), JSON.stringify({ name: metadata.name, version: metadata.version, main: 'bootstrap.cjs' }));
  await fs.writeFile(bootstrap, `
const {app,session,dialog,net,clipboard}=require('electron');
// Observe this application's writes without reading or changing the user's
// clipboard. Copies made in another app during the test are unrelated.
global.__xhsClipboardWrites=[];
clipboard.readText=()=>'isolated verification clipboard';
for(const method of ['writeText','writeImage','writeBuffer','writeHTML','writeRTF','writeBookmark','write','clear']) {
 clipboard[method]=()=>{global.__xhsClipboardWrites.push(method);};
}
// UI fixture transports are explicit; verify-xhs-redirects.cjs covers real TLS/network.
const {mockElectronRequest}=require(${JSON.stringify(path.join(root, 'test/electron-update-request-fixture.cjs'))});
globalThis.fetch=(url,options)=>fixtureResponse({url:String(url),headers:new Headers(options?.headers)});
global.__nativeRequests=[];
net.fetch=globalThis.fetch;
net.request=mockElectronRequest((url,options)=>{global.__nativeRequests.push(url);return globalThis.fetch(url,options);});
const fs=require('node:fs');
app.getAppPath=()=>${JSON.stringify(root)};
global.__xhsNetwork=[];
global.__xhsSavePath=${JSON.stringify(path.join(output, '原视频.mp4'))};
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[${JSON.stringify(output)}]});
dialog.showSaveDialog=async()=>({canceled:false,filePath:global.__xhsSavePath});
dialog.showMessageBox=async()=>({response:0});
const observed=new WeakSet();
function mock(value){
 if(observed.has(value))return;observed.add(value);
 for(const scheme of ['https','http'])value.protocol.handle(scheme,fixtureResponse);
}
function fixtureResponse(request){
  global.__xhsNetwork.push(request.url);
  const url=new URL(request.url);
  if(url.hostname==='xhslink.cn'&&url.pathname==='/blocked')return new Response(null,{status:302,headers:{location:'https://foreign.example/private-path?xsec_token=private-query#private-fragment'}});
  if(process.env.BRCLIO_FIXTURE_OFFLINE==='1' && url.hostname==='tools.brclio.com') return new Response(null,{status:503});
  if(url.hostname==='tools.brclio.com'&&url.pathname==='/api/account/session'&&request.headers.get('Authorization')==='Bearer fixture-desktop-account-session')return Response.json({user:{id:'fixture-account'}});
  if(url.hostname==='tools.brclio.com'&&url.pathname==='/api/account/membership'&&request.headers.get('Authorization')==='Bearer fixture-desktop-account-session')return Response.json(require(${JSON.stringify(path.join(root, 'test/xhs-membership-fixture.cjs'))})());
  if(url.hostname==='tools.brclio.com'&&url.pathname.startsWith('/api/account/'))return Response.json({user:null,csrf:'fixture-csrf',googleEnabled:false});
  if(url.hostname==='www.xiaohongshu.com')return new Response(${JSON.stringify(html)},{headers:{'content-type':'text/html;charset=utf-8'}});
  let data,type;
  if(url.hostname==='ci.xiaohongshu.com'){data=Buffer.from(${JSON.stringify(png.toString('base64'))},'base64');type='image/png';}
  else if(url.hostname==='sns-video-bd.xhscdn.com'){if(global.__xhsFailVideo)return new Response('<html>not a video</html>',{headers:{'content-type':'text/html'}});data=fs.readFileSync(${JSON.stringify(videoPath)});type='video/mp4';}
  else return new Response('Offline fixture refuses unknown destination',{status:403});
  const range=request.headers.get('range');let status=200;const headers={'content-type':type,'accept-ranges':'bytes'};
  if(range){const [,start,end]=/^bytes=(\\d+)-(\\d*)$/.exec(range)||[];const from=Number(start),to=end?Math.min(Number(end),data.length-1):data.length-1;headers['content-range']='bytes '+from+'-'+to+'/'+data.length;data=data.subarray(from,to+1);status=206;}
  headers['content-length']=String(data.length);return new Response(data,{status,headers});
}
app.on('session-created',mock);app.whenReady().then(()=>mock(session.defaultSession));
require(${JSON.stringify(path.join(root, 'desktop/main.cjs'))});
`);
  let app;
  const report = { passed: false, testedAt: new Date().toISOString(), platform: process.platform, checks: [], consoleErrors: [] };
  const launch = offline => _electron.launch({ executablePath: require('electron'), args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), temporary], cwd: root,
    env: { ...process.env, BRCLIO_USER_DATA: userData, BRCLIO_FIXTURE_OFFLINE: offline ? '1' : '0', ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' }, timeout: 30000 });
  try {
    app = await launch(false);
    const page = await app.firstWindow(); page.setDefaultTimeout(20000);
    page.on('pageerror', error => report.consoleErrors.push(error.message));
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    assert.equal(await page.locator('#view-tools').isVisible(), true);
    const settingsBefore = await page.evaluate(() => window.brclio.getSettings());
    assert.ok(!(await app.evaluate(() => global.__xhsNetwork)).some(url => new URL(url).hostname.includes('xiaohongshu')),
      'opening the home page must not initiate XHS browsing');
    await page.locator('[data-view="xhs"]').first().click();
    const info = await page.evaluate(() => window.brclio.xhsRequest('info'));
    assert.equal(info.pythonAvailable, true, 'the actual bundled Python worker must start');
    report.checks.push('main/preload IPC and native Python runtime health');
    await page.locator('#xhs-share').fill('https://xhslink.cn/blocked');
    await page.locator('#xhs-parse').click();
    await expect(page.locator('#xhs-message.error')).toContainText('第 1 次跳转（foreign.example）');
    await page.locator('#xhs-engine').selectOption('python');
    await page.locator('#xhs-share').fill('https://private-user:private-password@xhslink.cn/private-path?xsec_token=private-query');
    await page.locator('#xhs-parse').click();
    await expect(page.locator('#xhs-message.error')).toContainText('原始链接（xhslink.cn）。网址内嵌了用户名或密码');
    assert.doesNotMatch(await page.locator('#xhs-message').textContent(), /Error invoking|private-|xsec_token/);
    await page.locator('#xhs-report-error').click();
    await expect(page.locator('#feedback-preview')).toContainText('XHS_URL_CREDENTIALS');
    const logs = await page.evaluate(() => window.brclio.getSoftwareLogs());
    const failures = logs.logs.filter(entry => entry.action === 'xhs.parse' && entry.level === 'ERROR').map(entry => entry.fields);
    assert.ok(failures.some(fields => fields.engine === 'node' && fields.code === 'XHS_URL_HOST' && fields.stage === 'redirect'
      && fields.hop === 1 && fields.host === 'foreign.example'));
    assert.ok(failures.some(fields => fields.engine === 'python' && fields.code === 'XHS_URL_CREDENTIALS'
      && fields.stage === 'input' && fields.hop === 0 && fields.host === 'xhslink.cn'));
    assert.doesNotMatch(logs.text + await page.locator('#feedback-preview').textContent(), /private-|xsec_token|Error invoking/);
    await page.locator('[data-view="xhs"]').first().click();
    await page.locator('#xhs-engine').selectOption('node');
    report.checks.push('Node redirect and frozen Python input failures reach the feedback preview through main/preload with redacted reasons');
    await page.locator('#xhs-share').fill(noteURL);
    await page.locator('#xhs-parse').click();
    await expect(page.locator('#xhs-note-title')).toHaveText('本地验证笔记');
    await expect(page.locator('#xhs-image-grid article')).toHaveCount(2);
    await page.waitForFunction(() => [...document.querySelectorAll('#xhs-image-grid img')].every(image => image.complete && image.naturalWidth > 0));
    assert.match(await page.locator('#xhs-video-select option').first().textContent(), /原视频/);
    const previewSource = async () => new URL(await page.locator('#xhs-video-preview').getAttribute('src')).searchParams.get('url');
    assert.equal(await previewSource(), playbackURL);
    await page.locator('#xhs-image-grid input').last().uncheck();
    await page.locator('#xhs-save-images').click();
    await expect(page.locator('#xhs-message')).toContainText('已保存');
    const noteFolders = await fs.readdir(output);
    assert.equal(noteFolders.length, 1);
    const selectedFiles = await fs.readdir(path.join(output, noteFolders[0]));
    assert.equal(selectedFiles.filter(name => /^image-/.test(name)).length, 1);
    report.checks.push('production Node parse + original candidates + custom-protocol image decoding + selected native image save');
    await page.locator('#xhs-save-note').click();
    await expect(page.locator('#xhs-message')).toContainText('笔记素材已保存');
    const folderNames = await fs.readdir(output);
    let textFile;
    for (const name of folderNames) {
      const candidate = path.join(output, name, '笔记.txt');
      if (await fs.stat(candidate).catch(() => null)) textFile = candidate;
    }
    assert.ok(textFile); assert.match(await fs.readFile(textFile, 'utf8'), /完整中文文案/);
    const savedVideo = path.join(output, '原视频.mp4');
    for (const [expectedURL, destination] of [[playbackURL, path.join(output, '播放视频.mp4')], [videoURL, savedVideo]]) {
      if (expectedURL === videoURL) await page.locator('#xhs-video-select').selectOption('0');
      assert.equal(await previewSource(), expectedURL);
      await app.evaluate((_electron, filename) => { global.__nativeRequests = []; global.__xhsSavePath = filename; }, destination);
      await page.locator('#xhs-save-video').click();
      await expect.poll(() => fs.stat(destination).then(() => true, () => false)).toBe(true);
      await expect(page.locator('#xhs-video-status')).toContainText('视频已下载并保存');
      assert.deepEqual(await app.evaluate(() => global.__nativeRequests), [expectedURL]);
      assert.deepEqual(await fs.readFile(destination), await fs.readFile(videoPath));
    }
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', savedVideo], { encoding: 'utf8', timeout: 10000 }));
    assert.ok(probe.streams.some(stream => stream.codec_type === 'video'));
    assert.ok(probe.streams.some(stream => stream.codec_type === 'audio'));
    report.checks.push('native whole-note save, default playback and explicitly selected original use the previewed URL and save the exact media bytes with valid H.264/AAC tracks');
    for (const [button, format] of [['xhs-export-images', 'images'], ['xhs-export-live', 'live'], ['xhs-export-selected', 'selected']]) {
      if (format === 'selected') await page.locator('#xhs-image-grid input').last().check();
      const zipPath = path.join(output, `${format}.zip`);
      await app.evaluate((_electron, filename) => { global.__xhsSavePath = filename; }, zipPath);
      await page.locator(`#${button}`).click();
      await expect.poll(async () => Boolean(await fs.stat(zipPath).catch(() => null))).toBe(true);
      const python = process.platform === 'win32' ? 'python' : 'python3';
      const entries = JSON.parse(execFileSync(python, ['-c', 'import sys,zipfile,json\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n print(json.dumps({"files":z.namelist(),"text":z.read("笔记.txt").decode("utf-8-sig")},ensure_ascii=False))', zipPath], { encoding: 'utf8', timeout: 10000 }));
      assert.match(entries.text, /完整中文文案/);
      assert.equal(entries.files.filter(name => /\.(?:png|jpe?g|webp)$/i.test(name)).length, format === 'selected' ? 2 : 1);
      assert.equal(entries.files.some(name => /\.mp4$/i.test(name)), format !== 'images');
    }
    report.checks.push('native selected-image and paired-live ZIP exports independently unpack with valid CRC and note text');
    const goodVideo = await fs.readFile(savedVideo);
    await app.evaluate((_electron, filename) => { global.__xhsFailVideo = true; global.__xhsSavePath = filename; }, savedVideo);
    await page.locator('#xhs-save-video').click();
    await expect(page.locator('#xhs-message.error')).toBeVisible();
    assert.deepEqual(await fs.readFile(savedVideo), goodVideo);
    assert.ok(!/视频已下载并保存/.test(await page.locator('#xhs-video-status').textContent()));
    report.checks.push('invalid media cannot report success or replace the previously saved video');
    const denied = await page.evaluate(async () => {
      const response = await fetch('brclio-xhs://local/api/image?url=https%3A%2F%2F127.0.0.1%2Fprivate');
      return { status: response.status, result: await response.json() };
    });
    assert.equal(denied.result.success, false);
    assert.ok(denied.status >= 400);
    await page.locator('#xhs-tab-profile').click();
    await page.locator('#xhs-choose-directory').click();
    await expect(page.locator('#xhs-directory')).toHaveText(await fs.realpath(output));
    const before = await page.evaluate(() => window.brclio.xhsRequest('profileState'));
    assert.equal(before.status, 'idle');
    assert.equal(await page.evaluate(() => window.brclio.xhsRequest('openDirectory', { directory: '/tmp' }).then(() => false, () => true)), true);
    report.checks.push('native folder approval + persisted queue IPC + private-host and unapproved-directory rejection');
    await page.locator('[data-view="copy"]').first().click();
    assert.deepEqual(await page.evaluate(() => window.brclio.getSettings()), settingsBefore);
    assert.deepEqual(await app.evaluate(() => global.__xhsClipboardWrites), []);
    await page.locator('#account-button').click();
    await expect(page.locator('#account-signed-in')).toBeVisible();
    report.checks.push('existing copy preferences, clipboard and Brclio login remain intact');
    assert.deepEqual(report.consoleErrors, []);
    report.network = await app.evaluate(() => global.__xhsNetwork);
    assert.equal(report.network.filter(url => new URL(url).pathname === '/api/account/membership').length, 1,
      'all native XHS actions share a single membership lookup');
    if (await app.evaluate(async ({ safeStorage }) => await safeStorage.isAsyncEncryptionAvailable() &&
        (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'))) {
      await app.close();
      app = await launch(true);
      const offline = await app.firstWindow();
      await offline.waitForFunction(() => document.body.dataset.ready === 'true');
      const restored = await offline.evaluate(async () => {
        const session = await window.brclio.accountRequest({ path: '/api/account/session' });
        const member = await window.brclio.accountRequest({ path: '/api/account/membership' });
        return { userId: session.user?.id, active: member?.active, owner: member?.userId };
      });
      assert.deepEqual(restored, { userId: 'fixture-account', active: true, owner: 'fixture-account' });
      report.checks.push('offline Electron relaunch restored login and signed membership through the system key store');
    }
    report.passed = true;
  } finally {
    if (app && !report.passed) report.failureContext = await app.firstWindow().then(async page => ({
      message: await page.locator('#xhs-message').textContent(),
      network: await app.evaluate(() => global.__xhsNetwork),
    })).catch(() => null);
    if (app) await app.close();
    await fs.writeFile(path.join(artifacts, 'xhs-desktop-verification.json'), JSON.stringify(report, null, 2) + '\n');
    await fs.rm(temporary, { recursive: true, force: true });
  }
  console.log(JSON.stringify(report, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
