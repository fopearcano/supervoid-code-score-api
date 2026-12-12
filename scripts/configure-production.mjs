import { readFile, writeFile } from 'node:fs/promises';

const config = JSON.parse(await readFile(new URL('../wrangler.json', import.meta.url), 'utf8'));
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
const databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID?.trim();
const accountPattern = /^[a-f0-9]{32}$/i;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
if (!accountPattern.test(accountId ?? '') || /^0+$/.test(accountId)) {
  throw new Error('Set CLOUDFLARE_ACCOUNT_ID to the Cloudflare account ID.');
}
if (!uuidPattern.test(databaseId ?? '') || databaseId === config.d1_databases[0].database_id) {
  throw new Error('Set CLOUDFLARE_D1_DATABASE_ID to the production D1 database UUID.');
}

const origins = new Set(['https://appassets.androidplatform.net']);
for (const value of (process.env.CLOUDFLARE_ALLOWED_ORIGINS ?? '').split(',')) {
  const origin = value.trim();
  if (!origin) continue;
  const url = new URL(origin);
  if (url.protocol !== 'https:' || ![url.origin, url.origin + '/'].includes(origin)) {
    throw new Error('CLOUDFLARE_ALLOWED_ORIGINS must contain only HTTPS origins without a path.');
  }
  origins.add(url.origin);
}
config.account_id = accountId;
config.d1_databases[0].database_id = databaseId;
config.vars.ALLOWED_ORIGINS = [...origins].join(',');

await writeFile(new URL('../wrangler.production.json', import.meta.url), JSON.stringify(config, null, 2) + '\n');
