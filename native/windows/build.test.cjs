'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { manifestVersion, renderManifest } = require('../../scripts/windows-build-shell.cjs');
const afterPack = require('../../scripts/windows-after-pack.cjs');
const { CLSID, TERMINAL_CLSID } = require('../../desktop/windows-shell.cjs');

test('Windows packaging hook rejects unsupported architectures before compiling', async () => {
  await afterPack({ electronPlatformName: 'darwin' });
  for (const arch of [0, 3, undefined, 'ia32', 'arm64']) {
    await assert.rejects(afterPack({ electronPlatformName: 'win32', arch }), /x64 application build/);
  }
});

test('both native x64 commands use the same versioned DLL in all three Explorer contexts', () => {
  const manifest = renderManifest('0.1.6', 'CN=Brclio');
  assert.match(manifest, /<Identity Name="Brclio.Toolbox.Shell" Publisher="CN=Brclio"\s+Version="0\.1\.6\.0" ProcessorArchitecture="x64"/);
  assert.match(manifest, /<uap10:AllowExternalContent>true<\/uap10:AllowExternalContent>/);
  assert.match(manifest, /<DisplayName>Brclio 方寸<\/DisplayName>/);
  assert.match(manifest, /Executable="Brclio\.exe"/);
  assert.match(manifest, /<com:SurrogateServer/);
  assert.equal(CLSID, 'CFD1E4D4-3973-45D3-8542-45A77E6C58C9');
  assert.equal(TERMINAL_CLSID, '979A6AB9-81C6-4FA8-BD91-4B731E06B811');
  const classes = [...manifest.matchAll(/<com:Class Id="([^"]+)"\s+Path="resources\\windows-shell\\0\.1\.6\.0\\BrclioExplorerCommand\.dll" ThreadingModel="STA"/g)];
  assert.deepEqual(classes.map(match => match[1]), [CLSID, TERMINAL_CLSID]);
  const contexts = [...manifest.matchAll(/<desktop5:ItemType Type="([^"]+)">([\s\S]*?)<\/desktop5:ItemType>/g)];
  assert.deepEqual(contexts.map(match => match[1]), ['*', 'Directory', 'Directory\\Background']);
  for (const [, , verbs] of contexts) {
    assert.ok(verbs.includes(`<desktop5:Verb Id="BrclioCopyPath" Clsid="${CLSID}" />`));
    assert.ok(verbs.includes(`<desktop5:Verb Id="BrclioOpenTerminal" Clsid="${TERMINAL_CLSID}" />`));
  }
  assert.equal((manifest.match(/<desktop5:Verb/g) || []).length, 6);
  for (const match of manifest.matchAll(/<desktop5:Verb Id="([^"]+)"/g)) assert.match(match[1], /^[A-Za-z0-9]+$/);
  assert.doesNotMatch(manifest, /__VERSION__/);
});

test('manifest publisher is escaped and Appx version components are bounded', () => {
  assert.equal(manifestVersion('65535.0.42'), '65535.0.42.0');
  for (const version of ['1.2', '1.2.3.4', '1.2.3-beta', '65536.1.2', '01.2.3', '<bad>']) {
    assert.throws(() => manifestVersion(version));
  }
  assert.ok(renderManifest('1.2.3', 'CN=A&B, O="Tools"').includes('Publisher="CN=A&amp;B, O=&quot;Tools&quot;"'));
  assert.throws(() => renderManifest('1.2.3', 'CN=A\nB'));
});

test('Windows 11 22H2+ adds drive and desktop terminal commands without raising the minimum version', () => {
  const manifest = renderManifest('0.2.56', 'CN=Brclio');
  assert.match(manifest, /MinVersion="10\.0\.22000\.0"/);
  assert.ok(manifest.includes('xmlns:desktop10="http://schemas.microsoft.com/appx/manifest/desktop/windows10/10"'));
  assert.match(manifest, /IgnorableNamespaces="[^"]*\bdesktop10\b[^"]*"/);
  const contexts = [...manifest.matchAll(/<desktop10:ItemType Type="([^"]+)">([\s\S]*?)<\/desktop10:ItemType>/g)];
  assert.deepEqual(contexts.map(match => match[1]), ['Drive', 'DesktopBackground']);
  for (const [, , verbs] of contexts) {
    assert.equal(verbs.trim(), `<desktop10:Verb Id="BrclioOpenTerminal" Clsid="${TERMINAL_CLSID}" />`);
  }
});

test('sparse package logo assets have the Windows manifest dimensions', () => {
  for (const [name, size] of [['StoreLogo', 50], ['Square44x44Logo', 44], ['Square150x150Logo', 150]]) {
    const bytes = fs.readFileSync(path.join(__dirname, 'Assets', `${name}.png`));
    assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }
});
