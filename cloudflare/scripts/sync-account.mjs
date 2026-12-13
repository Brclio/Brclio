import {readFile, writeFile} from 'node:fs/promises';

// Reuse the native account controller, form components, path formatter and official icon.
// Only the website bundles its own layout, controls and light theme.
const source = name => new URL('../src/' + name, import.meta.url);
const project = name => new URL('../../' + name, import.meta.url);
const join = async urls => (await Promise.all(urls.map(url => readFile(url, 'utf8')))).join('\n');
const scripts = await join([
  project('core/path-engine.cjs'), project('web/membership-contract.js'), project('web/membership.js'),
  project('web/account-panels.js'), source('site-account.js'), project('web/account.js'),
]);
// Import only the shared light tokens. The site has its own header height, insets and shadows.
const desktop = await readFile(project('web/design-tokens.css'), 'utf8');
const light = desktop.match(/:root\s*\{([^}]+)\}/)[1];
const tokens = ['bg-canvas', 'bg-surface', 'bg-hover', 'accent-primary', 'accent-hover', 'text-primary',
  'text-secondary', 'text-tertiary', 'font-sans', 'font-mono', 'ease', 'radius-card', 'radius-inset'];
const shared = tokens.map(name => {
  const declaration = light.match(new RegExp('--' + name + ':\\s*[^;]+;'));
  if (!declaration) throw new Error('Missing desktop design token --' + name);
  return declaration[0];
});
const site = ':root {\n  ' + shared.join('\n  ') + '\n}\n' + await readFile(source('site-style.txt'), 'utf8');
const styles = await join(['site-account.css', 'site-membership.css'].map(source));
const icon = await readFile(project('web/assets/icon.png'), 'base64');

// Keep the existing small PNG frames without adding the app-sized images to each favicon request.
function favicon(ico) {
  const entries = [];
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const offset = 6 + i * 16;
    const entry = ico.subarray(offset, offset + 16);
    if ((entry[0] || 256) <= 64) entries.push(entry);
  }
  if (!entries.length) throw new Error('Missing small Brclio icon sizes');
  const header = ico.subarray(0, 6);
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length + entries.length * 16;
  const frames = entries.map(entry => {
    const start = entry.readUInt32LE(12);
    const frame = ico.subarray(start, start + entry.readUInt32LE(8));
    entry.writeUInt32LE(offset, 12);
    offset += frame.length;
    return frame;
  });
  const png = frames[entries.findIndex(entry => entry[0] === 32 && entry[1] === 32)];
  if (!png) throw new Error('Missing 32x32 Brclio tab icon');
  return {
    ico: Buffer.concat([header, ...entries, ...frames]).toString('base64'),
    png: png.toString('base64'),
  };
}
const tabIcon = favicon(await readFile(project('resources/icon.ico')));
await Promise.all([
  writeFile(source('account-client.txt'), scripts),
  writeFile(source('account-style.txt'), site + '\n' + styles),
  writeFile(source('site-theme.txt'), site),
  writeFile(source('site-icon.txt'), icon),
  writeFile(source('favicon.txt'), tabIcon.ico),
  writeFile(source('favicon-32.txt'), tabIcon.png),
]);
