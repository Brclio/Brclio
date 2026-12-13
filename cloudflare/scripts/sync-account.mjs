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

// The website owns a circular ICO. Serve its native PNG frames without resampling on requests.
const ico = await readFile(new URL('../assets/favicon.ico', import.meta.url));
const favicons = {'/favicon.ico': ico.toString('base64')};
for (let i = 0; i < ico.readUInt16LE(4); i++) {
  const entry = 6 + 16 * i;
  const size = ico[entry];
  const start = ico.readUInt32LE(entry + 12);
  const end = start + ico.readUInt32LE(entry + 8);
  favicons['/brclio-tab-' + size + '.png'] = ico.subarray(start, end).toString('base64');
}
await Promise.all([
  writeFile(source('account-client.txt'), scripts),
  writeFile(source('account-style.txt'), site + '\n' + styles),
  writeFile(source('site-theme.txt'), site),
  writeFile(source('site-icon.txt'), icon),
  writeFile(source('site-favicons.json'), JSON.stringify(favicons)),
]);
