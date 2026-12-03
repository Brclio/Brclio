import {copyFile, readFile, writeFile} from 'node:fs/promises';

// Bundle exactly the same account interface into the website and native clients.
const sources = ['membership-contract.js', 'membership.js', 'account.js'];
const scripts = await Promise.all(sources.map(name => readFile(new URL(`../../web/${name}`, import.meta.url), 'utf8')));
await writeFile(new URL('../src/account-client.txt', import.meta.url), scripts.join('\n'));
await copyFile(new URL('../../web/account.css', import.meta.url), new URL('../src/account-style.txt', import.meta.url));
