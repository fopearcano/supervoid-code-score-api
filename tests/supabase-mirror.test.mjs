import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../src/index.mjs';
import {
  SUPABASE_MIRROR_CRON, deletePlayerMirror, isSupabaseSecretKey, supabaseProjectOrigin, syncSupabaseMirror,
} from '../src/supabase-mirror.mjs';

const playerId = 'c3e1a674-1b2b-402d-81c0-fc404064f076';
const projectOrigin = 'https://abcdefghijklmnopqrst.supabase.co';
const submittedAt = 1_798_000_000_000;

function fixture(t, { applyMirror = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const migrate = name => sqlite.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  migrate('0001_score_schema.sql');
  migrate('0002_almost_c.sql');
  const migrateMirror = () => migrate('0004_score_mirror.sql');
  if (applyMirror) migrateMirror();
  sqlite.prepare('INSERT INTO players VALUES (?, ?, ?, ?, 0)')
    .run(playerId, 'Test Pilot', 'fixture_token_hash', submittedAt - 300000);
  const add = sqlite.prepare(
    'INSERT INTO runs (id, game_slug, board_slug, player_id, client_version, seed, issued_at, expires_at, ' +
      'submitted_at, score, duration_ms, evidence, submission_hash, personal_best) ' +
    "VALUES (?, 'almost-c', 'level-1', ?, '1.0', 13, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const env = {
    SUPABASE_URL: projectOrigin,
    SUPABASE_SECRET_KEY: 'sb_secret_fixture_only_not_a_credential',
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async all() { return { results: sqlite.prepare(sql).all(...args) }; },
              async run() { return sqlite.prepare(sql).run(...args); },
            };
          },
        };
      },
    },
  };
  return {
    env,
    migrateMirror,
    run(serial, time = submittedAt) {
      const id = `00000000-0000-4000-8000-${String(serial).padStart(12, '0')}`;
      const accepted = time !== null;
      add.run(id, playerId, submittedAt - 300000, submittedAt + 300000, time, accepted ? 177238 : null,
        accepted ? 283633 : null, accepted ? '{"private_trace":true}' : null,
        accepted ? 'fixture_submission_hash' : null, accepted ? 1 : null);
      return id;
    },
    delivered(id) {
      return sqlite.prepare('SELECT supabase_mirrored_at FROM runs WHERE id = ?').get(id).supabase_mirrored_at;
    },
  };
}

test('optional mirror does no work without configuration and rejects an unsafe credential destination', async () => {
  const request = () => assert.fail('Unexpected outbound request');
  await worker.scheduled({ cron: SUPABASE_MIRROR_CRON, scheduledTime: submittedAt }, {});
  await syncSupabaseMirror({}, request);
  await assert.rejects(syncSupabaseMirror({ SUPABASE_URL: projectOrigin }, request), /server secret key/);
  await assert.rejects(syncSupabaseMirror({
    SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co.example.test',
    SUPABASE_SECRET_KEY: 'sb_secret_fixture',
  }, request), /hosted Supabase project origin/);
  assert.equal(supabaseProjectOrigin(projectOrigin + '/'), projectOrigin);
  assert.equal(supabaseProjectOrigin(projectOrigin + '/rest/v1'), null);
  assert.equal(supabaseProjectOrigin('http://abcdefghijklmnopqrst.supabase.co'), null);
  assert.ok(!isSupabaseSecretKey('sb_publishable_fixture'));
});

test('only accepted scores are mirrored with an insert-only idempotency key and marked in D1', async t => {
  const { env, run, delivered, migrateMirror } = fixture(t, { applyMirror: false });
  const older = run(1, submittedAt);
  migrateMirror();
  const newer = run(2, submittedAt + 1);
  const unfinished = run(3, null);
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    return new Response(null, { status: 201 });
  };
  await syncSupabaseMirror(env, request);
  await syncSupabaseMirror(env, request);

  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  assert.equal(url, projectOrigin + '/rest/v1/score_run_mirror?on_conflict=run_id');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.apikey, env.SUPABASE_SECRET_KEY);
  assert.equal(options.headers.Authorization, undefined);
  assert.equal(options.headers.Prefer, 'resolution=ignore-duplicates,return=minimal');
  assert.equal(options.redirect, 'manual');
  assert.ok(options.signal instanceof AbortSignal);
  const [first, second] = JSON.parse(options.body);
  assert.deepEqual(first, {
    run_id: older, game_slug: 'almost-c', board_slug: 'level-1', player_id: playerId,
    display_name: 'Test Pilot', score: 177238, duration_ms: 283633, submitted_at: submittedAt,
  });
  assert.equal(second.run_id, newer);
  assert.ok(delivered(newer) >= submittedAt + 1);
  assert.ok(delivered(older) >= submittedAt);
  assert.equal(delivered(unfinished), null);
});

test('redirects and HTTP or D1 failures leave scores eligible for safe retries', async t => {
  const { env, run, delivered } = fixture(t);
  const id = run(1);
  const errorSecret = env.SUPABASE_SECRET_KEY;
  await assert.rejects(syncSupabaseMirror(env, async () => {
    throw new Error('Failure contains ' + errorSecret);
  }), { message: 'Supabase mirror request failed.' });
  await assert.rejects(syncSupabaseMirror(env, async () => new Response(errorSecret, { status: 503 })),
    { message: 'Supabase mirror returned HTTP 503.' });
  assert.equal(delivered(id), null);
  await assert.rejects(syncSupabaseMirror(env, async () => Response.redirect('https://elsewhere.example/', 302)),
    { message: 'Supabase mirror returned HTTP 302.' });
  assert.equal(delivered(id), null);

  const remote = new Set();
  let deliveries = 0;
  const request = async (url, options) => {
    for (const row of JSON.parse(options.body)) remote.add(row.run_id);
    deliveries++;
    return new Response(null, { status: 201 });
  };
  const failingMarker = {
    ...env,
    DB: {
      prepare(sql) {
        if (sql.startsWith('UPDATE runs')) throw new Error('D1 temporarily unavailable');
        return env.DB.prepare(sql);
      },
    },
  };
  await assert.rejects(syncSupabaseMirror(failingMarker, request), /temporarily unavailable/);
  assert.equal(delivered(id), null);
  await syncSupabaseMirror(env, request);
  assert.ok(delivered(id) >= submittedAt);
  assert.deepEqual([...remote], [id]);
  assert.equal(deliveries, 2);
});

test('overlapping mirror invocations can acknowledge the same run without creating duplicate rows', { timeout: 5000 }, async t => {
  const { env, run, delivered } = fixture(t);
  const id = run(1);
  const { promise: bothArrived, resolve } = Promise.withResolvers();
  const remote = new Set();
  let attempts = 0;
  const request = async (url, options) => {
    for (const row of JSON.parse(options.body)) remote.add(row.run_id);
    if (++attempts === 2) resolve();
    await bothArrived;
    return new Response(null, { status: 201 });
  };
  await Promise.all([syncSupabaseMirror(env, request), syncSupabaseMirror(env, request)]);
  assert.equal(attempts, 2);
  assert.deepEqual([...remote], [id]);
  assert.ok(delivered(id) >= submittedAt);
});

test('a backlog is sent in bounded batches and the next invocation resumes it', async t => {
  const { env, run, delivered } = fixture(t);
  const ids = Array.from({ length: 405 }, (_, index) => run(index + 1));
  const batches = [];
  const request = async (url, options) => {
    batches.push(JSON.parse(options.body).map(row => row.run_id));
    return new Response(null, { status: 201 });
  };
  await syncSupabaseMirror(env, request);
  assert.equal(batches.length, 8);
  assert.ok(batches.every(batch => batch.length === 50));
  assert.deepEqual(batches.flat(), ids.slice(0, 400));
  assert.ok(delivered(ids[399]));
  assert.equal(delivered(ids[400]), null);

  await syncSupabaseMirror(env, request);
  assert.deepEqual(batches.at(-1), ids.slice(400));
  assert.ok(ids.every(id => delivered(id) >= submittedAt));
});

test('mirror erasure calls only the restricted RPC on the configured origin', async t => {
  const { env } = fixture(t);
  const calls = [];
  await deletePlayerMirror({}, playerId, () => assert.fail('Unexpected outbound request'));
  await deletePlayerMirror(env, playerId, async (url, options) => {
    calls.push({ url, options });
    return new Response('true', { status: 200 });
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, projectOrigin + '/rest/v1/rpc/delete_score_player');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.apikey, env.SUPABASE_SECRET_KEY);
  assert.equal(calls[0].options.redirect, 'manual');
  assert.deepEqual(JSON.parse(calls[0].options.body), { target_player_id: playerId });
  for (const response of [
    new Response('false', { status: 200 }),
    new Response(env.SUPABASE_SECRET_KEY, { status: 503 }),
    Response.redirect('https://elsewhere.example/', 302),
  ]) {
    await assert.rejects(deletePlayerMirror(env, playerId, async () => response), { message: 'Supabase erasure request failed.' });
  }
});
