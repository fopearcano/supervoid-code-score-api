import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const temp = resolve(tmpdir());
const state = await mkdtemp(join(temp, 'supervoid-score-smoke-'));
assert.equal(dirname(state), temp);
const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' };
const local = ['--local', '--persist-to', state];
let worker;
let workerExit;
let workerLog = '';

function wrangler(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

async function availablePort() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolveClose, reject) => {
    listener.close(error => error ? reject(error) : resolveClose());
  });
  return port;
}

try {
  wrangler(['d1', 'migrations', 'apply', 'DB', ...local]);
  // This catalog exists only in the temporary SQLite-backed test database.
  wrangler(['d1', 'execute', 'DB', ...local, '--command', `
    INSERT INTO games (slug, display_name) VALUES ('smoke-test', 'Integration Fixture');
    INSERT INTO boards (game_slug, slug, display_name, min_duration_ms, max_duration_ms,
      ticket_ttl_ms, min_score, max_score, max_score_per_second)
    VALUES ('smoke-test', 'overall', 'Overall', 1, 60000, 120000, 0, 100000, 100000),
      ('smoke-test', 'level-1', 'Level 1', 1, 60000, 120000, 0, 100000, 100000);
  `]);
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  worker = spawn(process.execPath, [cli, 'dev', ...local, '--ip', '127.0.0.1', '--port', String(port)],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  workerExit = once(worker, 'close');
  workerExit.catch(() => {});
  for (const stream of [worker.stdout, worker.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { workerLog = (workerLog + chunk).slice(-6000); });
  }

  const deadline = Date.now() + 30000;
  while (true) {
    const health = await fetch(base + '/health', { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (health?.ok) break;
    if (Date.now() > deadline || worker.exitCode !== null) throw new Error('Local Worker did not start.');
    await sleep(250);
  }

  async function request(path, { body, token, expect = 200, origin } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    if (origin) headers.Origin = origin;
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    });
    const data = await response.json();
    assert.ok([expect].flat().includes(response.status), JSON.stringify({ path, status: response.status, error: data.error }));
    if (origin) assert.equal(response.headers.get('access-control-allow-origin'), origin);
    return data;
  }

  const catalog = await request('/v1/games', { origin: 'https://appassets.androidplatform.net' });
  assert.ok(catalog.games.some(game => game.slug === 'almost-c'));
  const alpha = await request('/v1/players', { body: { display_name: 'Smoke Alpha' }, expect: [200, 201] });
  const beta = await request('/v1/players', { body: { display_name: 'Smoke Beta' }, expect: [200, 201] });
  assert.equal((await request('/v1/me', { token: alpha.player_token })).player.id, alpha.player.id);

  async function rank(account, board, score) {
    const token = account.player_token;
    const ticket = await request('/v1/runs', {
      token, body: { game: 'smoke-test', board, client_version: '1.0.0' }, expect: [200, 201],
    });
    await sleep(25);
    const finish = { score, duration_ms: 10, evidence: { fixture: true } };
    const path = '/v1/runs/' + ticket.run_id + '/finish';
    const result = await request(path, { token, body: finish, expect: [200, 201] });
    assert.equal(result.accepted, true);
    const repeat = await request(path, { token, body: finish, expect: [200, 201] });
    assert.equal(repeat.run_id, result.run_id);
    assert.equal(repeat.personal_best, result.personal_best);
  }

  await rank(alpha, 'overall', 120);
  await rank(alpha, 'overall', 45);
  await rank(beta, 'overall', 80);
  await rank(beta, 'level-1', 64);

  const ranks = (await request('/v1/games/smoke-test/leaderboards/overall')).entries;
  assert.deepEqual(ranks.map(({ rank, player_id, score }) => [rank, player_id, score]),
    [[1, alpha.player.id, 120], [2, beta.player.id, 80]]);
  const level = (await request('/v1/games/smoke-test/leaderboards/level-1')).entries;
  assert.deepEqual(level.map(({ player_id, score }) => [player_id, score]), [[beta.player.id, 64]]);
  console.log('Local Worker and D1 passed the two-player ranking smoke test.');
} catch (error) {
  if (workerLog) console.error(workerLog);
  throw error;
} finally {
  if (worker && worker.exitCode === null) worker.kill();
  if (workerExit) {
    await Promise.race([workerExit, sleep(3000, undefined, { ref: false })]).catch(() => {});
  }
  await rm(state, { recursive: true, force: true, maxRetries: 3 });
}
