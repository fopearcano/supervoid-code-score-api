import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../src/index.mjs';

const migration = (name) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');

function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(migration('0001_score_schema.sql'));
  sqlite.exec(migration('0002_almost_c.sql'));
  sqlite.exec(migration('0007_player_moderation.sql'));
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
  async function send(path, body, token) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    const request = new Request('https://score.test' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const response = await worker.fetch(request, env);
    return { status: response.status, json: await response.json() };
  }
  async function start(token, board, elapsed = 0) {
    const result = await send('/v1/runs', { game: 'almost-c', board, client_version: '1.0.0' }, token);
    assert.equal(result.status, 201);
    const { run_id } = result.json;
    sqlite.prepare('UPDATE runs SET issued_at = issued_at - ? WHERE id = ?').run(elapsed, run_id);
    return run_id;
  }
  return {
    sqlite,
    send,
    start,
    finish: (token, runId, score, duration_ms) => send('/v1/runs/' + runId + '/finish', { score, duration_ms }, token),
    migrate: () => sqlite.exec(migration('0003_almost_c_score_bounds.sql')),
  };
}

test('the migrated rules accept the Hard Level 1 replay and preserve player and board records', async t => {
  const { sqlite, send, start, finish, migrate } = fixture(t);
  const registered = await send('/v1/players', { display_name: 'RF Pilot' });
  assert.equal(registered.status, 201);
  const { player, player_token: token } = registered.json;

  sqlite.exec(`
    INSERT INTO games (slug, display_name) VALUES ('another-game', 'Another game');
    INSERT INTO boards SELECT 'another-game', slug, display_name, enabled, min_duration_ms,
      max_duration_ms, ticket_ttl_ms, min_score, max_score, max_score_per_second
      FROM boards WHERE game_slug = 'almost-c' AND slug = 'level-1';
    INSERT INTO boards SELECT 'almost-c', 'custom', display_name, enabled, min_duration_ms,
      max_duration_ms, ticket_ttl_ms, min_score, max_score, max_score_per_second
      FROM boards WHERE game_slug = 'almost-c' AND slug = 'level-1';
  `);
  const unchanged = () => ({
    players: sqlite.prepare('SELECT * FROM players ORDER BY id').all(),
    runs: sqlite.prepare('SELECT * FROM runs ORDER BY id').all(),
    scores: sqlite.prepare('SELECT * FROM best_scores ORDER BY player_id').all(),
    otherBoards: sqlite.prepare("SELECT * FROM boards WHERE game_slug <> 'almost-c' OR slug = 'custom' ORDER BY game_slug").all(),
    timers: sqlite.prepare('SELECT game_slug, slug, display_name, enabled, min_duration_ms, max_duration_ms, ticket_ttl_ms, min_score FROM boards ORDER BY game_slug, slug').all(),
  });
  const priorRun = await start(token, 'level-1', 284000);
  assert.equal((await finish(token, priorRun, 27431, 283633)).status, 200);
  const expert = await start(token, 'level-1', 284000);
  assert.equal((await finish(token, expert, 177238, 283633)).status, 422);

  const before = unchanged();
  migrate();
  assert.deepEqual(unchanged(), before);
  assert.deepEqual((await send('/v1/me', undefined, token)).json, { player });
  assert.deepEqual((await finish(token, priorRun, 27431, 283633)).json, {
    run_id: priorRun, accepted: true, personal_best: true,
  });
  assert.deepEqual((await finish(token, expert, 177238, 283633)).json, {
    run_id: expert, accepted: true, personal_best: true,
  });
  const { json: rankings } = await send('/v1/games/almost-c/leaderboards/level-1');
  assert.equal(rankings.entries.length, 1);
  assert.equal(rankings.entries[0].player_id, player.id);
  assert.equal(rankings.entries[0].score, 177238);
});

test('late-level and campaign envelopes retain separate score, rate and clock limits', async t => {
  const { send, sqlite, start, finish, migrate } = fixture(t);
  migrate();
  const { json: { player_token: token } } = await send('/v1/players', { display_name: 'Campaign Pilot' });
  const late = await start(token, 'level-10', 333000);
  const overall = await start(token, 'overall', 3061000);
  const fresh = await start(token, 'level-10');
  const expired = await start(token, 'level-10', 333000);
  sqlite.prepare('UPDATE runs SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, expired);

  async function reject(id, score, duration, status, code) {
    const result = await finish(token, id, score, duration);
    assert.equal(result.status, status);
    assert.equal(result.json.error.code, code);
  }
  await reject(late, 8500001, 332255, 422, 'invalid_score');
  await reject(late, 8000000, 283633, 422, 'invalid_score');
  await reject(overall, 33000001, 3060000, 422, 'invalid_score');
  await reject(overall, 31259275, 2650000, 422, 'invalid_score');
  await reject(fresh, 1000, 332255, 422, 'invalid_score');
  await reject(expired, 1000, 332255, 410, 'run_expired');

  assert.equal((await finish(token, late, 8063326, 332267)).status, 200);
  assert.equal((await finish(token, overall, 31259275, 3060000)).status, 200);
});

test('shorter ALMOST-C runs accept the full clock and reject an early finish', async t => {
  const { send, sqlite, start, finish, migrate } = fixture(t);
  migrate();
  sqlite.exec(`
    INSERT INTO games (slug, display_name) VALUES ('another-game', 'Another game');
    INSERT INTO boards SELECT 'another-game', slug, display_name, enabled, min_duration_ms,
      max_duration_ms, ticket_ttl_ms, min_score, max_score, max_score_per_second
      FROM boards WHERE game_slug = 'almost-c' AND slug = 'level-1';
  `);
  const boards = () => sqlite.prepare('SELECT * FROM boards ORDER BY game_slug, slug').all().map(row => ({ ...row }));
  const before = boards();
  sqlite.exec(migration('0005_almost_c_shorter_levels.sql'));
  const seconds = [160, 168, 165, 174, 170, 178, 173, 180, 176, 180];
  const clocks = new Map(seconds.map((value, index) => [`level-${index + 1}`, value * 1000]));
  clocks.set('overall', seconds.reduce((sum, value) => sum + value, 0) * 1000);
  assert.deepEqual(boards(), before.map(board => board.game_slug === 'almost-c'
    ? { ...board, min_duration_ms: clocks.get(board.slug) }
    : board));

  const { json: { player_token: token } } = await send('/v1/players', { display_name: 'Race Clock Pilot' });
  for (const [board, duration] of clocks) {
    const ticket = await start(token, board, duration);
    const short = await finish(token, ticket, 2000, duration - 1);
    assert.equal(short.status, 422, board);
    assert.equal(short.json.error.code, 'invalid_score');
    assert.equal((await finish(token, ticket, 2000, duration)).status, 200, board);
  }
});
