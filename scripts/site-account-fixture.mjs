// Exercise the standalone UI with the same page, assets and component order as the Worker.
import '../cloudflare/scripts/sync-account.mjs';
import {readFile} from 'node:fs/promises';
import {renderSite} from '../cloudflare/src/site-shell.js';

const read = name => readFile(new URL('../cloudflare/src/' + name, import.meta.url), 'utf8');
const [template, icon, script, style, tabIcon] = await Promise.all([
  'account.html', 'site-icon.txt', 'account-client.txt', 'account-style.txt', 'favicon-32.txt',
].map(read));

export const siteIcons = {
  '/brclio-tab-32.png': {contentType: 'image/png', body: Buffer.from(tabIcon, 'base64')},
};

export const accountPage = {
  ...siteIcons,
  '/account': {contentType: 'text/html', body: renderSite(template, 'account', icon)},
  '/account.js': {contentType: 'text/javascript', body: script},
  '/account.css': {contentType: 'text/css', body: style},
};
