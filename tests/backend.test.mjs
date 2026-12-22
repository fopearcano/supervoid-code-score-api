import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../src/index.mjs';
import { TERMS_VERSION, safePlayerAlias, validatedDisplayName } from '../src/moderation.mjs';
import { moderationReviewQueries } from '../scripts/moderate.mjs';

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
          execute: () => sqlite.prepare(sql).run(...values),
          first: async () => sqlite.prepare(sql).get(...values) ?? null,
          run: async () => sqlite.prepare(sql).run(...values),
          all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
        });
        return { ...handle(), bind: handle };
      },
      async batch(statements) {
        sqlite.exec('BEGIN');
        try {
          const results = statements.map(statement => statement.execute());
          sqlite.exec('COMMIT');
          return results;
        } catch (error) {
          sqlite.exec('ROLLBACK');
          throw error;
        }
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
    const reply = await send('/v1/players', { method: 'POST', body: { display_name, terms_version: TERMS_VERSION } });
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
  assert.equal(row.terms_version, TERMS_VERSION);
  assert.ok(row.terms_accepted_at > 0);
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
  assert.equal((await send(path, { ...options, body: { ...body, rules: 'distance-v2' } })).status, 400);
  const distanceRoom = room.replace('hard-', 'hard-distance-');
  env.RaceRelay.getByName = queue => {
    assert.equal(queue, 'queue-hard');
    return { reserveRoom(difficulty, racer, color, rules) {
      assert.equal(rules, 'distance-v1');
      assert.equal(racer.id, account.player.id);
      return { ticket, room: distanceRoom };
    } };
  };
  const v2 = await send(path, { ...options, body: { ...body, rules: 'distance-v1' } });
  assert.deepEqual(v2.json, { ticket, room: distanceRoom, rules: 'distance-v1' });
  sqlite.prepare('UPDATE players SET disabled = 1 WHERE id = ?').run(account.player.id);
  assert.equal((await send(path, options)).status, 401);
});

test('authenticated deletion removes only the requested account and scores across games, with retries', async t => {
  const { player, sqlite, send, start, finish, env } = fixture(t);
  const a = await player('Delete Fixture');
  const b = await player('Keep Fixture');
  const trigger = '/v1/me/delete';
  const options = { method: 'POST', token: a.player_token, body: { confirm: 'DELETE' }, origin: fixtureOrigin };
  sqlite.exec("INSERT INTO games (slug, display_name) VALUES ('another-game', 'Another game');");
  sqlite.exec("INSERT INTO boards SELECT 'another-game', slug, display_name, enabled, min_duration_ms, max_duration_ms, ticket_ttl_ms, min_score, max_score, max_score_per_second FROM boards WHERE slug = 'level-1';");
  const pending = await start(a.player_token);
  const localRun = await start(a.player_token, { waited: 250000 });
  const otherGameRun = await start(a.player_token, { game: 'another-game', waited: 250000 });
  const keepRun = await start(b.player_token, { waited: 250000 });
  const score = { score: 1000, duration_ms: 240000 };
  for (const run of [localRun, otherGameRun]) assert.equal((await finish(run, a.player_token, score)).status, 200);
  assert.equal((await finish(keepRun, b.player_token, score)).status, 200);

  assert.equal((await send(trigger, { ...options, token: null })).status, 401);
  assert.equal((await send(trigger, { ...options, body: { confirm: 'yes' } })).status, 400);
  assert.equal((await send(trigger, { ...options, origin: 'https://other.invalid' })).status, 403);
  const rooms = [];
  env.RaceRelay = { getByName(name) { return { erasePlayerSessions: async id => { rooms.push([name, id]); } }; } };
  const pair = await Promise.all([send(trigger, options), send(trigger, options)]);
  assert.ok(pair.every(response => response.status === 200 && response.json.deleted));
  assert.equal((await send('/v1/me', { token: a.player_token })).status, 401);
  assert.equal((await finish(pending, a.player_token, score)).status, 401);
  assert.equal((await send('/v1/runs', { method: 'POST', token: a.player_token, body: {} })).status, 401);
  assert.deepEqual(sqlite.prepare('SELECT id FROM players').all().map(row => row.id), [b.player.id]);
  assert.deepEqual(sqlite.prepare('SELECT id FROM runs').all().map(row => row.id), [keepRun]);
  assert.deepEqual(sqlite.prepare('SELECT player_id FROM best_scores').all().map(row => row.player_id), [b.player.id]);
  assert.ok(rooms.length >= 3 && rooms.every(([, id]) => id === a.player.id));
  const receipts = sqlite.prepare('SELECT * FROM account_deletion_receipts').all();
  assert.equal(receipts.length, 1);
  assert.match(receipts[0].token_hash, /^[a-f0-9]{64}$/);
  assert.equal((await send(trigger, options)).json.deleted, true);
  assert.equal((await send('/v1/me', { token: b.player_token })).status, 200);
});

test('deletion outages leave an erased/disabled local account and the scheduler finishes it', async t => {
  const { player, sqlite, send, env, start } = fixture(t);
  const account = await player('Pending Fixture');
  await start(account.player_token);
  const options = { method: 'POST', token: account.player_token, body: { confirm: 'DELETE' } };
  env.RaceRelay = { getByName() { return { erasePlayerSessions: async () => { throw Error('unavailable'); } }; } };
  let reply = await send('/v1/me/delete', options);
  assert.equal(reply.status, 503);
  assert.equal(reply.json.error.code, 'deletion_pending');
  const pending = sqlite.prepare('SELECT * FROM players WHERE id = ?').get(account.player.id);
  assert.equal(pending.disabled, 1);
  assert.equal(pending.display_name, '');
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM runs WHERE player_id = ?').get(account.player.id).count, 0);
  assert.equal((await send('/v1/me', { token: account.player_token })).status, 401);
  env.RaceRelay = { getByName() { return { erasePlayerSessions: async () => {} }; } };
  await worker.scheduled({ cron: '30 3 * * *', scheduledTime: Date.now() }, env);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM players WHERE id = ?').get(account.player.id).count, 0);
  assert.equal((await send('/v1/me/delete', options)).json.deleted, true);
  sqlite.prepare('UPDATE account_deletion_receipts SET expires_at = 0').run();
  await worker.scheduled({ cron: '30 3 * * *', scheduledTime: Date.now() }, env);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM account_deletion_receipts').get().count, 0);
  assert.equal((await send('/v1/me/delete', options)).status, 401);
});

test('administratively disabled accounts can still be erased by their holder', async t => {
  const { player, sqlite, send } = fixture(t);
  const { player: p, player_token: token } = await player('Disabled Fixture');
  sqlite.prepare('UPDATE players SET disabled = 1 WHERE id = ?').run(p.id);
  assert.equal((await send('/v1/me/delete', { method: 'POST', token, body: { confirm: 'DELETE' } })).json.deleted, true);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM players WHERE id = ?').get(p.id).count, 0);
});

test('a ranked start authenticated before deletion cannot recreate a run after deletion', async t => {
  const { player, sqlite, send, env } = fixture(t);
  const a = await player('Concurrent Fixture');
  const { promise: entered, resolve: enter } = Promise.withResolvers();
  const { promise: release, resolve: resume } = Promise.withResolvers();
  env.RATE_LIMIT = { async limit({ key }) {
    if (key === 'player:' + a.player.id + ':start') {
      enter();
      await release;
    }
    return { success: true };
  } };
  const stale = send('/v1/runs', { method: 'POST', token: a.player_token,
    body: { game: 'almost-c', board: 'level-1', client_version: '1.0' } });
  await entered;
  const deletion = await send('/v1/me/delete', { method: 'POST', token: a.player_token, body: { confirm: 'DELETE' } });
  assert.equal(deletion.json.deleted, true);
  resume();
  assert.equal((await stale).status, 401);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM runs WHERE player_id = ?').get(a.player.id).count, 0);
});

test('terms adoption keeps old identities, uses safe aliases until consent and validates names', async t => {
  const { player, sqlite, send, start, finish } = fixture(t);
  const legacy = (await send('/v1/players', { method: 'POST', body: { display_name: 'Old Racer' } })).json;
  assert.equal(legacy.player.terms_version, null);
  assert.equal(legacy.player.display_name, safePlayerAlias(legacy.player.id));
  assert.equal(sqlite.prepare('SELECT display_name FROM players WHERE id = ?').get(legacy.player.id).display_name, legacy.player.display_name);
  sqlite.prepare('UPDATE players SET display_name = ? WHERE id = ?').run('Original Pilot', legacy.player.id);
  const opts = { token: legacy.player_token, method: 'POST' };
  const id = await start(legacy.player_token, { waited: 250000 });
  assert.equal((await finish(id, legacy.player_token, { score: 1000, duration_ms: 240000 })).status, 200);
  const scores = '/v1/games/almost-c/leaderboards/level-1';
  assert.equal((await send(scores)).json.entries[0].display_name, safePlayerAlias(legacy.player.id));
  assert.equal((await send('/v1/me', { token: legacy.player_token })).json.player.display_name, safePlayerAlias(legacy.player.id));
  assert.equal((await send('/v1/me/terms', { ...opts, body: { terms_version: 'old' } })).status, 400);
  const accepted = await send('/v1/me/terms', { ...opts, body: { terms_version: TERMS_VERSION } });
  assert.deepEqual(accepted.json.player, { id: legacy.player.id, display_name: 'Original Pilot', terms_version: TERMS_VERSION });
  assert.equal((await send(scores)).json.entries[0].display_name, 'Original Pilot');
  assert.equal((await send(scores)).json.entries[0].score, 1000);
  sqlite.prepare('UPDATE players SET display_name = ? WHERE id = ?').run('f.u.c.k', legacy.player.id);
  assert.equal((await send(scores)).json.entries[0].display_name, safePlayerAlias(legacy.player.id));
  for (const display_name of ['f.u.c.k', 'F4gg0t', 'https example', 'Administrator', 'bad@example.org', 'X\u202e', 'Adolf Hitler', 'nigg3r']) {
    assert.equal((await send('/v1/players', { method: 'POST', body: { display_name, terms_version: TERMS_VERSION } })).status, 400, display_name);
  }
  assert.equal(validatedDisplayName('Chloé 27'), 'Chloé 27');
  assert.equal(validatedDisplayName('Scunthorpe'), 'Scunthorpe');
  assert.equal((await player('Cosmic Racer')).player.terms_version, TERMS_VERSION);
});

test('reports quarantine names temporarily, enforce terms and daily limits, and allow review dismissal', async t => {
  const { player, sqlite, send, start, finish, env } = fixture(t);
  const reporter = await player('First Pilot');
  const target = await player('Second Pilot');
  const others = await Promise.all(['Third Pilot', 'Fourth Pilot', 'Fifth Pilot', 'Sixth Pilot', 'Seventh Pilot'].map(player));
  const legacy = (await send('/v1/players', { method: 'POST', body: { display_name: 'Old Racer' } })).json;
  const requests = [];
  env.RaceRelay = { getByName(name) { return { erasePlayerSessions: async id => { requests.push([name, id]); } }; } };
  const sendReport = (actor, who, reason = 'offensive_name') => send('/v1/moderation/reports', {
    method: 'POST', token: actor.player_token, body: { player_id: who.player.id, reason },
  });
  assert.equal((await sendReport(legacy, target)).status, 403);
  assert.equal((await sendReport(reporter, reporter)).status, 400);
  assert.equal((await sendReport(reporter, target, 'invalid')).status, 400);
  const rank = await start(target.player_token, { waited: 250000 });
  assert.equal((await finish(rank, target.player_token, { score: 500, duration_ms: 240000 })).status, 200);
  const board = '/v1/games/almost-c/leaderboards/level-1';
  assert.equal((await send(board)).json.entries[0].display_name, 'Second Pilot');
  assert.deepEqual((await sendReport(reporter, target)).json, { reported: true });
  assert.equal((await send(board)).json.entries[0].display_name, safePlayerAlias(target.player.id));
  assert.equal((await send(board)).json.entries[0].score, 500);
  assert.equal((await send('/v1/me', { token: target.player_token })).status, 200);
  assert.deepEqual((await sendReport(reporter, target)).json, { reported: true });
  assert.equal(requests.length, 3, 'duplicate reports must not repeatedly kick the same player');
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM moderation_reports').get().count, 1);
  for (const other of others.slice(0, 4)) assert.equal((await sendReport(reporter, other, 'cheating')).status, 200);
  assert.equal((await sendReport(reporter, others[4])).status, 429);
  assert.equal((await sendReport(reporter, target)).status, 200, 'a duplicate remains retryable after reaching the cap');
  sqlite.prepare("UPDATE moderation_reports SET status = 'dismissed', reviewed_at = ? WHERE target_id = ?").run(Date.now(), target.player.id);
  assert.equal((await send(board)).json.entries[0].display_name, 'Second Pilot');
  sqlite.prepare('UPDATE players SET name_hidden = 1 WHERE id = ?').run(target.player.id);
  assert.equal((await send(board)).json.entries[0].display_name, safePlayerAlias(target.player.id));
});

test('block relationships filter both players’ leaderboards, survive retry and are erased on account deletion', async t => {
  const { player, sqlite, send, start, finish, env } = fixture(t);
  const a = await player('Pilot Alpha');
  const b = await player('Pilot Beta');
  const board = '/v1/games/almost-c/leaderboards/level-1';
  for (const account of [a, b]) {
    const run = await start(account.player_token, { waited: 250000 });
    assert.equal((await finish(run, account.player_token, { score: 500, duration_ms: 240000 })).status, 200);
  }
  const blocks = '/v1/me/blocks';
  const opts = { token: a.player_token, method: 'POST', body: { player_id: b.player.id, blocked: true } };
  env.RaceRelay = { getByName() { return { erasePlayerSessions: async () => { throw Error('unavailable'); } }; } };
  const blocked = await send(blocks, opts);
  assert.equal(blocked.status, 503);
  assert.equal(blocked.json.error.code, 'moderation_pending');
  assert.deepEqual((await send(blocks, { token: a.player_token })).json.blocked, [{ player_id: b.player.id, display_name: 'Pilot Beta' }]);
  // The committed block is effective for rankings even during a relay outage.
  for (const account of [a, b]) {
    const rows = (await send(board, { token: account.player_token })).json.entries;
    assert.deepEqual(rows.map(row => row.player_id), [account.player.id]);
  }
  assert.equal((await send(board)).json.entries.length, 2);
  env.RaceRelay = { getByName() { return { erasePlayerSessions: async () => {} }; } };
  assert.deepEqual((await send(blocks, opts)).json, { blocked: true });
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM moderation_session_cleanup').get().count, 0);
  assert.deepEqual((await send(blocks, { ...opts, body: { ...opts.body, blocked: false } })).json, { blocked: false });
  assert.equal((await send(board, { token: b.player_token })).json.entries.length, 2);
  await send('/v1/moderation/reports', { method: 'POST', token: a.player_token,
    body: { player_id: b.player.id, reason: 'offensive_name' } });
  await send(blocks, opts);
  assert.equal((await send('/v1/me/delete', { method: 'POST', token: b.player_token, body: { confirm: 'DELETE' } })).json.deleted, true);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM moderation_reports').get().count, 0);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM player_blocks').get().count, 0);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM players').get().count, 1);
  assert.equal((await send(board)).json.entries.length, 1);
});

test('owner-local review actions target only the specified pending report and queue relay cleanup', async t => {
  const { player, sqlite, send, env } = fixture(t);
  const a = await player('Owner Pilot');
  const b = await player('Other Pilot');
  const c = await player('Third Pilot');
  for (const target of [b, c]) {
    assert.equal((await send('/v1/moderation/reports', { method: 'POST', token: a.player_token,
      body: { player_id: target.player.id, reason: 'offensive_name' } })).status, 200);
  }
  const reports = sqlite.prepare('SELECT * FROM moderation_reports ORDER BY target_id').all();
  const hide = reports.find(row => row.target_id === b.player.id);
  const dismiss = reports.find(row => row.target_id === c.player.id);
  assert.throws(() => moderationReviewQueries('hide-name', hide.id + "'; DROP TABLE players;"), /exact pending report UUID/);
  function review(action, id) {
    sqlite.exec('BEGIN');
    for (const { sql, params } of moderationReviewQueries(action, id)) {
      sqlite.prepare(sql).all(...params);
    }
    sqlite.exec('COMMIT');
  }
  review('hide-name', hide.id);
  review('dismiss', dismiss.id);
  assert.equal(sqlite.prepare('SELECT name_hidden FROM players WHERE id = ?').get(b.player.id).name_hidden, 1);
  assert.equal(sqlite.prepare('SELECT name_hidden FROM players WHERE id = ?').get(c.player.id).name_hidden, 0);
  assert.equal((await send('/v1/me', { token: b.player_token })).json.player.display_name, safePlayerAlias(b.player.id));
  assert.equal((await send('/v1/me', { token: c.player_token })).json.player.display_name, 'Third Pilot');
  review('suspend', dismiss.id); // Already resolved, so no additional action.
  assert.equal((await send('/v1/me', { token: c.player_token })).status, 200);
  assert.deepEqual(sqlite.prepare('SELECT player_id FROM moderation_session_cleanup').all().map(row => row.player_id), [b.player.id]);
  const rooms = [];
  env.RaceRelay = { getByName() { return { erasePlayerSessions: async id => { rooms.push(id); } }; } };
  await worker.scheduled({ cron: '30 3 * * *', scheduledTime: Date.now() }, env);
  assert.deepEqual(rooms, Array(3).fill(b.player.id));
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM moderation_session_cleanup').get().count, 0);
});
