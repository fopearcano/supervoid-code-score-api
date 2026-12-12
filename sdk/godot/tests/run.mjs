import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const godot = process.argv[2] ?? process.env.GODOT ?? 'godot';
const project = fileURLToPath(new URL('../', import.meta.url));
const token = 'fixture_player_token_00000000000000000000';
const player = { id: 'p-6', display_name: 'Pilot Six' };
const runId = 'c3ca24ab-186b-4754-9065-53475e93423f';
const problems = [];
const finishes = [];
let redirectsFollowed = 0;

const trap = createServer((request, response) => {
  redirectsFollowed += 1;
  response.writeHead(500).end();
});
trap.listen(0, '127.0.0.1');
await once(trap, 'listening');

const fixture = createServer(async (request, response) => {
  const respond = (status, data) => {
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  };
  try {
    const url = new URL(request.url, 'http://localhost');
    let payload = null;
    if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }

    switch (`${request.method} ${url.pathname}`) {
      case 'GET /v1/games':
        assert.equal(request.headers.authorization, undefined);
        respond(200, { games: [{ slug: 'almost-c', display_name: 'ALMOST-C',
          boards: [{ slug: 'level-4', display_name: 'Level 4' }] }] });
        return;
      case 'POST /v1/players':
        assert.deepEqual(payload, { display_name: player.display_name });
        assert.equal(request.headers.authorization, undefined);
        respond(201, { player_token: token, player });
        return;
      case 'GET /v1/me':
        if (request.headers.authorization === 'Bearer redirect_test_token_00000000000000000000') {
          response.writeHead(302, { Location: `http://127.0.0.1:${trap.address().port}/` }).end();
          return;
        }
        assert.equal(request.headers.authorization, `Bearer ${token}`);
        respond(200, { player });
        return;
      case 'POST /v1/runs':
        assert.equal(request.headers.authorization, `Bearer ${token}`);
        assert.deepEqual(payload, { game: 'almost-c', board: 'level-4', client_version: '1.2.3' });
        respond(201, { run_id: runId, seed: 123, issued_at: 1700000000000, expires_at: 1700000300000 });
        return;
      case `POST /v1/runs/${runId}/finish`:
        assert.equal(request.headers.authorization, `Bearer ${token}`);
        assert.deepEqual(payload, { score: 3210, duration_ms: 100000, evidence: { steps: 14 } });
        finishes.push(payload);
        if (finishes.length === 1) {
          respond(503, { error: { code: 'temporarily_unavailable', message: 'Please retry.' } });
          return;
        }
        respond(200, { run_id: runId, accepted: true, personal_best: true });
        return;
      case 'GET /v1/games/almost-c/leaderboards/level-4':
        assert.equal(request.headers.authorization, undefined);
        assert.deepEqual([...url.searchParams], [['limit', '10'], ['offset', '0']]);
        respond(200, { entries: [{ rank: 1, player_id: player.id, display_name: player.display_name,
          score: 3210, duration_ms: 100000, submitted_at: 1700000100000 }] });
        return;
      default:
        respond(404, { error: { code: 'not_found', message: 'Route not found.' } });
    }
  } catch (error) {
    problems.push(error);
    respond(500, { error: { code: 'fixture_error', message: 'Unexpected request.' } });
  }
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');

try {
  const child = spawn(godot, ['--headless', '--path', project, '--script', 'res://tests/smoke.gd'], {
    stdio: 'inherit',
    env: { ...process.env, SUPERVOID_SCORE_TEST_URL: `http://127.0.0.1:${fixture.address().port}` },
  });
  const timer = setTimeout(() => child.kill(), 30_000);
  let exit;
  try {
    [exit] = await once(child, 'exit');
  } finally {
    clearTimeout(timer);
  }
  assert.deepEqual(problems, []);
  assert.equal(exit, 0);
  assert.equal(redirectsFollowed, 0);
  assert.equal(finishes.length, 2);
  assert.deepEqual(finishes[1], finishes[0]);
  process.stdout.write('Godot score SDK integration smoke passed.\n');
} finally {
  fixture.close();
  trap.close();
}
