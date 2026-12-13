import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isSupabaseSecretKey, supabaseProjectOrigin, SUPABASE_MIRROR_CRON } from '../src/supabase-mirror.mjs';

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

const mirrorUrl = process.env.SUPABASE_URL?.trim();
const githubOutput = process.env.GITHUB_OUTPUT;
const secretPath = '.wrangler/supabase-deploy-secrets.json';
if (mirrorUrl) {
  const projectOrigin = supabaseProjectOrigin(mirrorUrl);
  if (!projectOrigin) {
    throw new Error('SUPABASE_URL must be a hosted HTTPS Supabase project origin.');
  }
  config.vars.SUPABASE_URL = projectOrigin;
  config.triggers.crons.push(SUPABASE_MIRROR_CRON);

  if (githubOutput) {
    const secret = process.env.SUPABASE_SECRET_KEY;
    if (!isSupabaseSecretKey(secret)) {
      throw new Error('Set the GitHub production secret SUPABASE_SECRET_KEY to the project’s server-side secret key.');
    }
    await mkdir(new URL('../.wrangler/', import.meta.url), { recursive: true, mode: 0o700 });
    await writeFile(new URL('../' + secretPath, import.meta.url), JSON.stringify({ SUPABASE_SECRET_KEY: secret }),
      { flag: 'wx', mode: 0o600 });
  }
}

await writeFile(new URL('../wrangler.production.json', import.meta.url), JSON.stringify(config, null, 2) + '\n');
if (githubOutput && mirrorUrl) {
  await appendFile(githubOutput, 'deploy_args=--secrets-file ' + secretPath + '\n');
}
