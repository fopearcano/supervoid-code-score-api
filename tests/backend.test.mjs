import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../src/index.mjs';

const requestOrigin = 'https://appassets.androidplatform.net';
const fixtureOrigin = 'https://score.test';

function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const directory = new URL('../migrations/', import.meta.url);
  for (const migration of readdirSync(directory).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, directory), 'utf8'));
  }
  const env = {
    DB: {
      prepare(sql) {
        const handle = (...values) => ({
          first: async () => sqlite.prepare(sql).get(...values) ?? null,
          run: async () => sqlite.prepare(sql).run(...values),
          all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
        });
        return { ...handle(), bind: handle };
      },
    },
    RATE_LIMIT: { limit: async () => ({ success: true }) },
  };
  async function send(path, { method = 'GET', body, token, origin } = {}) {
    const headers = {};
    if (origin) headers.Origin = origin;
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await worker.fetch(new Request(fixtureOrigin + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
    return { status: response.status, headers: response.headers, json: response.status === 204 ? null : await response.json() };
  }
  async function player(display_name) {
    const reply = await send('/v1/players', { method: 'POST', body: { display_name } });
    assert.equal(reply.status, 201);
    return reply.json;
  }
  async function start(token, { game = 'almost-c', board = 'level-1', waited = 0 } = {}) {
    const reply = await send('/v1/runs', { method: 'POST', token, body: { game, board, client_version: '1.0.0' } });
    assert.equal(reply.status, 201);
    assert.ok(reply.json.seed >= 0 && reply.json.seed <= 0xffffffff);
    if (waited) sqlite.prepare('UPDATE runs SET issued_at = issued_at - ? WHERE id = ?').run(waited, reply.json.run_id);
    return reply.json.run_id;
  }
  async function finish(id, token, body) {
    return send('/v1/runs/' + id + '/finish', { method: 'POST', token, body });
  }
  return { sqlite, env, send, player, start, finish };
}

test('one identity signs in again and the database stores a token digest', async t => {
  const { player, sqlite, send } = fixture(t);
  const { player_token, player: expected } = await player('   Chloé   27 ');
  assert.match(player_token, /^sv1_[a-f0-9]{64}$/);
  const row = sqlite.prepare('SELECT * FROM players WHERE id = ?').get(expected.id);
  assert.equal(row.display_name, 'Chloé 27');
  assert.match(row.token_hash, /^[a-f0-9]{64}$/);
  assert.notEqual(row.token_hash, player_token);

  assert.deepEqual((await send('/v1/me', { token: player_token })).json, { player: expected });
  assert.equal((await send('/v1/me')).status, 401);
  sqlite.prepare('UPDATE players SET disabled = 1 WHERE id = ?').run(expected.id);
  assert.equal((await send('/v1/me', { token: player_token })).status, 401);
});

test('active tickets are capped and cleanup retains scores and recent expired tickets', async t => {
  const { player, sqlite, start, send, finish, env } = fixture(t);
  const { player_token: token } = await player('Pilot Cleanup');
  const day = 24 * 60 * 60 * 1000;
  const acceptedId = await start(token, { waited: 250000 });
  assert.equal((await finish(acceptedId, token, { score: 500, duration_ms: 240000 })).status, 200);
  const tickets = [];
  for (let index = 0; index < 32; index += 1) tickets.push(await start(token));
  const body = { game: 'almost-c', board: 'level-2', client_version: '1.0.0' };
  assert.equal((await send('/v1/runs', { method: 'POST', token, body })).json.error.code, 'too_many_active_runs');

  const recent = tickets[0];
  const stale = tickets[1];
  const now = Date.now();
  sqlite.prepare('UPDATE runs SET issued_at = ?, expires_at = ? WHERE id = ?').run(now - 2 * day, now - day, recent);
  sqlite.prepare('UPDATE runs SET issued_at = ?, expires_at = ? WHERE id = ?').run(now - 9 * day, now - 8 * day, stale);
  await worker.scheduled({ scheduledTime: now }, env);
  const exists = id => Boolean(sqlite.prepare('SELECT id FROM runs WHERE id = ?').get(id));
  assert.ok(exists(recent));
  assert.ok(exists(acceptedId));
  assert.ok(!exists(stale));
  assert.equal((await send('/v1/games/almost-c/leaderboards/level-1')).json.entries.length, 1);
  assert.equal((await send('/v1/runs', { method: 'POST', token, body })).status, 201);
});

test('catalog, leaderboard scopes and pagination isolate games and ranks', async t => {
  const { sqlite, send, player, start, finish } = fixture(t);
  sqlite.exec("INSERT INTO games (slug, display_name) VALUES ('another-game', 'Another game');");
  sqlite.exec("INSERT INTO boards SELECT 'another-game', slug, display_name, enabled, min_duration_ms, max_duration_ms, ticket_ttl_ms, min_score, max_score, max_score_per_second FROM boards WHERE slug = 'level-1';");

  const catalog = await send('/v1/games');
  const almostC = catalog.json.games.find(game => game.slug === 'almost-c');
  assert.equal(almostC.boards.length, 11);
  assert.equal(almostC.boards[0].slug, 'overall');
  assert.equal(almostC.boards[10].slug, 'level-10');
  assert.equal((await send('/health')).json.status, 'ok');

  const { player_token: one } = await player('Pilot One');
  const { player_token: two } = await player('Pilot Two');
  async function earn(token, score, duration_ms, game, board) {
    const id = await start(token, { game, board, waited: duration_ms });
    return (await finish(id, token, { score, duration_ms })).json;
  }
  assert.equal((await earn(one, 1000, 250000)).personal_best, true);
  assert.equal((await earn(two, 1000, 240000)).personal_best, true);
  assert.equal((await earn(one,  999, 240000)).personal_best, false);
  assert.equal((await earn(one, 1000, 230000)).personal_best, true);
  assert.equal((await earn(two, 1200, 240000, 'almost-c', 'level-2')).personal_best, true);
  assert.equal((await earn(two, 1400, 240000, 'another-game', 'level-1')).personal_best, true);

  const level1 = '/v1/games/almost-c/leaderboards/level-1';
  const page1 = (await send(level1 + '?limit=1')).json;
  assert.equal(page1.entries[0].display_name, 'Pilot One');
  assert.equal(page1.entries[0].rank, 1);
  assert.equal(page1.next_offset, 1);
  const page2 = (await send(level1 + '?limit=1&offset=1')).json;
  assert.equal(page2.entries[0].display_name, 'Pilot Two');
  assert.equal(page2.entries[0].rank, 2);
  assert.equal(page2.next_offset, null);
  assert.equal((await send(level1 + '?limit=101')).status, 400);
  assert.equal((await send('/v1/games/another-game/leaderboards/level-1')).json.entries[0].score, 1400);
  assert.equal((await send('/v1/games/almost-c/leaderboards/level-2')).json.entries[0].score, 1200);
  assert.deepEqual((await send('/v1/games/almost-c/leaderboards/overall')).json.entries, []);
});

test('one run belongs to one player, accepts one result and retries the same result', async t => {
  const { sqlite, player, start, finish } = fixture(t);
  const { player_token: owner } = await player('Ticket Owner');
  const { player_token: other } = await player('Other Pilot');
  const id = await start(owner, { waited: 250000 });
  const result = { score: 4321, duration_ms: 240000, evidence: { events: [2, 4], mode: 'normal' } };
  assert.equal((await finish(id, other, result)).status, 404);
  const different = { ...result, score: 4322 };
  const pair = await Promise.all([finish(id, owner, result), finish(id, owner, different)]);
  assert.deepEqual(pair.map(item => item.status).sort(), [200, 409]);
  const accepted = pair[0].status === 200 ? result : different;
  const retry = await finish(id, owner, { ...accepted, evidence: { mode: 'normal', events: [2, 4] } });
  assert.deepEqual(retry.json, { run_id: id, accepted: true, personal_best: true });
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM best_scores').get().count, 1);
});

test('server time, board limits and expiry reject implausible scores without consuming a ticket', async t => {
  const { sqlite, player, start, finish } = fixture(t);
  const { player_token: token } = await player('Timer Pilot');
  const id = await start(token);
  assert.equal((await finish(id, token, { score: 1000, duration_ms: 230000 })).status, 422);
  sqlite.prepare('UPDATE runs SET issued_at = issued_at - 250000 WHERE id = ?').run(id);
  assert.equal((await finish(id, token, { score: 1000, duration_ms: 1000 })).status, 422);
  assert.equal((await finish(id, token, { score: 180000, duration_ms: 230000 })).status, 422);
  assert.equal((await finish(id, token, { score: 1.4, duration_ms: 230000 })).status, 400);
  assert.equal((await finish(id, token, { score: 1000, duration_ms: 230000 })).status, 200);

  const expired = await start(token, { waited: 250000 });
  sqlite.prepare('UPDATE runs SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, expired);
  assert.equal((await finish(expired, token, { score: 1000, duration_ms: 230000 })).status, 410);
});

test('browser origins, body limits and the rate limiter protect request boundaries', async t => {
  const { env, send } = fixture(t);
  const preflight = await send('/v1/runs', { method: 'OPTIONS', origin: requestOrigin });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), requestOrigin);
  assert.equal(preflight.headers.get('Access-Control-Allow-Headers'), 'Authorization, Content-Type');
  const denied = await send('/v1/games', { origin: 'https://elsewhere.test' });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal((await send('/v1/players', { method: 'POST', body: { display_name: 'a'.repeat(8300) } })).status, 413);
  env.RATE_LIMIT = { limit: async () => ({ success: false }) };
  const rateLimited = await send('/v1/games');
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.headers.get('Retry-After'), '60');
  delete env.RATE_LIMIT;
  assert.equal((await send('/v1/games')).status, 503);
});

test('multiplayer tickets reuse authenticated player identity and browser origin rules', async t => {
  const { player, sqlite, send, env } = fixture(t);
  const account = await player('Pilot Neon');
  const path = '/v1/multiplayer/tickets';
  const body = { difficulty: 'hard', color: 'white' };
  const options = { method: 'POST', body, token: account.player_token, origin: requestOrigin };
  assert.equal((await send(path, { ...options, token: undefined })).status, 401);
  assert.equal((await send(path, { ...options, origin: 'https://other.invalid' })).status, 403);
  assert.equal((await send(path, { ...options, origin: 'null' })).status, 403);
  assert.equal((await send(path, { ...options, origin: 'almostc-pc://game' })).status, 403);
  assert.equal((await send(path, { ...options, body: { ...body, color: 'blue' } })).status, 400);
  assert.equal((await send(path, options)).status, 503);

  const ticket = 'race_' + '1'.repeat(64);
  const room = 'hard-01234567-89ab-4cde-8123-456789abcdef';
  env.RaceRelay = {
    getByName(queue) {
      assert.equal(queue, 'queue-hard');
      return { reserveRoom(difficulty, racer, color) {
        assert.equal(difficulty, 'hard');
        assert.deepEqual(racer, { id: account.player.id, name: account.player.display_name });
        assert.equal(color, 'white');
        return { ticket, room };
      } };
    },
  };
  const issued = await send(path, { ...options, body: { ...body, id: 'spoofed', name: 'Spoofed' } });
  assert.equal(issued.status, 201);
  assert.equal(issued.headers.get('access-control-allow-origin'), requestOrigin);
  assert.equal(issued.headers.get('cache-control'), 'no-store');
  assert.deepEqual(issued.json, { ticket, room });
  sqlite.prepare('UPDATE players SET disabled = 1 WHERE id = ?').run(account.player.id);
  assert.equal((await send(path, options)).status, 401);
});
