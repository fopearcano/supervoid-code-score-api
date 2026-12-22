import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import PartySocket from 'partysocket';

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
const sockets = [];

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

  const ticketPath = '/v1/multiplayer/tickets';
  const options = { difficulty: 'easy', color: 'green' };
  async function raceTicket(account, body = options) {
    return request(ticketPath, { body, token: account.player_token, expect: 201,
      origin: 'https://appassets.androidplatform.net' });
  }
  function connectRace({ room, ticket }) {
    const socket = new PartySocket({ host: base, party: 'race-relay', room, query: { ticket }, startClosed: true, maxRetries: 0 });
    const messages = [];
    const peer = { socket, messages, closed: false };
    socket.addEventListener('message', event => messages.push(JSON.parse(event.data)));
    socket.addEventListener('close', () => { peer.closed = true; });
    sockets.push(socket);
    socket.reconnect();
    return peer;
  }
  async function nextMessage(peer, filter) {
    for (let tries = 0; tries < 240; tries++) {
      const message = peer.messages.find(filter);
      if (message) return message;
      if (peer.closed) break;
      await sleep(30);
    }
    throw new Error('Expected race message was not delivered: ' + JSON.stringify(peer.messages));
  }

  function upgradeStatus({ room, ticket }, origin) {
    const url = new URL(`/parties/race-relay/${room}`, base);
    if (ticket) url.searchParams.set('ticket', ticket);
    return new Promise((resolveStatus, reject) => {
      const attempt = httpRequest(url, { headers: { Origin: origin, Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'Sec-WebSocket-Version': '13' } });
      attempt.on('upgrade', (response, socket) => {
        socket.destroy();
        resolveStatus(response.statusCode);
      });
      attempt.on('response', response => {
        response.resume();
        resolveStatus(response.statusCode);
      });
      attempt.on('error', reject);
      attempt.setTimeout(5000, () => attempt.destroy(new Error('WebSocket handshake timed out')));
      attempt.end();
    });
  }
  const tokenA = await raceTicket(alpha);
  const tokenB = await raceTicket(beta);
  assert.match(tokenA.ticket, /^race_[a-f0-9]{64}$/);
  assert.equal(tokenA.room, tokenB.room);
  assert.notEqual(tokenA.ticket, alpha.player_token);
  assert.equal(await upgradeStatus(tokenA, 'https://unknown.invalid'), 403);
  for (const origin of ['null', 'almostc-pc://game', 'almostc-game://localhost']) {
    assert.equal(await upgradeStatus({ room: tokenA.room }, origin), 401);
  }
  assert.equal(await upgradeStatus({ room: tokenA.room, ticket: 'race_' + '0'.repeat(64) }, 'null'), 401);
  const approvedNative = await raceTicket(alpha, { difficulty: 'medium', color: 'white' });
  for (const origin of ['null', 'almostc-pc://game', 'almostc-game://localhost']) {
    assert.equal(await upgradeStatus(approvedNative, origin), 101);
  }
  const one = connectRace(tokenA);
  await nextMessage(one, message => message.type === 'lobby' && message.players.length === 1);
  const two = connectRace(tokenB);
  const lobby = await nextMessage(two, message => message.type === 'lobby' && message.players.length === 2);
  assert.equal(lobby.selfId, beta.player.id);
  assert.deepEqual(lobby.players.map(racer => racer.color), ['green', 'fuchsia']);
  assert.ok(lobby.countdownAt > lobby.now);
  const starts = await Promise.all([one, two].map(peer => nextMessage(peer, message => message.type === 'start')));
  assert.equal(starts[0].seed, starts[1].seed);
  assert.equal(starts[0].startAt, starts[1].startAt);
  assert.ok(starts[0].startAt - starts[0].now >= 3000);
  assert.equal(starts[0].players[1].name, beta.player.display_name);
  assert.ok(!JSON.stringify(starts).includes(tokenA.ticket));

  const stranger = await request('/v1/players', { body: { display_name: 'Smoke Gamma' }, expect: 201 });
  const otherRoom = await raceTicket(stranger);
  assert.notEqual(otherRoom.room, tokenA.room);
  const otherDifficulty = await raceTicket(beta, { difficulty: 'hard', color: 'cyan' });
  assert.match(otherDifficulty.room, /^hard-/);
  await sleep(Math.max(0, starts[0].startAt - Date.now()) + 30);
  const ordinary = { type: 'state', level: 1, lap: 1, course: 10, x: -0.5, pace: 2, route: null,
    status: 'running', protected: true, id: 'forged', name: 'forged' };
  one.socket.send(JSON.stringify(ordinary));
  for (let i = 0; i < 5; i++) one.socket.send(JSON.stringify({ ...ordinary, course: 11 + i }));
  const relay = await nextMessage(two, message => message.type === 'state');
  assert.equal(relay.player.id, alpha.player.id);
  assert.equal(relay.player.name, alpha.player.display_name);
  assert.equal(relay.player.course, 10);
  assert.equal(relay.player.protected, true);
  await sleep(80);
  assert.equal(two.messages.filter(message => message.type === 'state').length, 1);

  await sleep(60);
  one.socket.send(JSON.stringify({ ...ordinary, protected: 'true' }));
  await nextMessage(one, message => message.type === 'error');
  two.socket.close();
  await nextMessage(one, message => message.type === 'leave' && message.id === beta.player.id);
  assert.ok(one.messages.filter(message => message.type === 'standings').every(message => message.standings.length === 0));
  const reconnect = await raceTicket(beta);
  assert.equal(reconnect.room, tokenB.room);
  assert.notEqual(reconnect.ticket, tokenB.ticket);
  const restored = connectRace(reconnect);
  const restoredStart = await nextMessage(restored, message => message.type === 'start');
  assert.equal(restoredStart.seed, starts[0].seed);

  one.socket.send(JSON.stringify({ ...ordinary, level: 10, status: 'finished' }));
  await nextMessage(restored, message => message.type === 'standings' && message.standings.length === 1);
  restored.socket.send(JSON.stringify({ ...ordinary, level: 10, status: 'finished' }));
  const podium = await nextMessage(one, message => message.type === 'standings' && message.standings.length === 2);
  assert.deepEqual(podium.standings.map(({ id, place }) => [id, place]), [[alpha.player.id, 1], [beta.player.id, 2]]);
  const queued = [alpha, beta, stranger];
  for (const display_name of ['Smoke Delta', 'Smoke Epsilon', 'Smoke Zeta']) {
    queued.push(await request('/v1/players', { body: { display_name }, expect: 201 }));
  }
  const invitations = await Promise.all(queued.map(account => raceTicket(account, { difficulty: 'hard', color: 'cyan' })));
  const counts = new Map();
  for (const invitation of invitations) counts.set(invitation.room, (counts.get(invitation.room) ?? 0) + 1);
  assert.deepEqual([...counts.values()].sort(), [1, 5]);
  const mainRoom = [...counts.entries()].find(([, size]) => size === 5)[0];
  const peers = invitations.filter(invitation => invitation.room === mainRoom).map(connectRace);
  const five = await nextMessage(peers[0], message => message.type === 'lobby' && message.players.length === 5);
  assert.equal(new Set(five.players.map(racer => racer.color)).size, 5);
  console.log('Local PartySocket race passed lobby, unique colors, synchronized start, relay, reconnect and finish checks.');

  const deletion = await request('/v1/me/delete', {
    body: { confirm: 'DELETE' }, token: alpha.player_token, origin: base,
  });
  assert.equal(deletion.deleted, true);
  await nextMessage(restored, message => message.type === 'leave' && message.id === alpha.player.id);
  for (let tries = 0; !one.closed && tries < 40; tries++) await sleep(50);
  assert.ok(one.closed, 'deleted player connection closed');
  assert.equal(await upgradeStatus(tokenA, 'null'), 401);
  assert.equal(await upgradeStatus(approvedNative, 'null'), 401);
  const retryDeletion = await request('/v1/me/delete', { body: { confirm: 'DELETE' }, token: alpha.player_token });
  assert.equal(retryDeletion.deleted, true);
  await request('/v1/me', { token: alpha.player_token, expect: 401 });
  const retained = (await request('/v1/games/smoke-test/leaderboards/overall')).entries;
  assert.deepEqual(retained.map(row => row.player_id), [beta.player.id]);
  assert.equal((await request('/v1/me', { token: beta.player_token })).player.id, beta.player.id);
  console.log('Local account erasure passed D1, active race closure, other account preservation and idempotent retry checks.');

  // Blocking is directional for the account API, but room admission must be
  // bidirectional. Keep an unrelated third racer in the original lobby after
  // the blocker leaves, and make both players' new reservations safe.
  const moderateAccounts = [];
  for (const display_name of ['Block One', 'Block Two', 'Block Three', 'Block Four']) {
    moderateAccounts.push(await request('/v1/players', {
      body: { display_name, terms_version: '2026-12-19' }, expect: 201,
    }));
  }
  const [blocker, target, neutral, newcomer] = moderateAccounts;
  const middle = { difficulty: 'medium', color: 'green' };
  const moderateInvites = [];
  for (const account of [blocker, target, neutral]) moderateInvites.push(await raceTicket(account, middle));
  assert.equal(new Set(moderateInvites.map(invite => invite.room)).size, 1);
  const sharedRoom = moderateInvites[0].room;
  const [blockingPeer, targetPeer, neutralPeer] = moderateInvites.map(connectRace);
  await Promise.all([blockingPeer, targetPeer, neutralPeer].map(peer => nextMessage(peer,
    message => message.type === 'lobby' && message.players.length === 3)));
  await request('/v1/me/blocks', { token: blocker.player_token,
    body: { player_id: target.player.id, blocked: true } });
  await Promise.all([targetPeer, neutralPeer].map(peer => nextMessage(peer,
    message => message.type === 'leave' && message.id === blocker.player.id)));
  for (let tries = 0; blockingPeer.socket.readyState < WebSocket.CLOSING && !blockingPeer.closed && tries < 40; tries++) await sleep(50);
  // Closing may wait for the remote transport handshake; the leave event and
  // ticket revocation independently prove the room membership was removed.
  assert.ok(blockingPeer.closed || blockingPeer.socket.readyState >= WebSocket.CLOSING,
    `blocking player left their existing room (state ${blockingPeer.socket.readyState})`);
  assert.ok(!targetPeer.closed && !neutralPeer.closed, 'unrelated room members remained connected');
  assert.equal(await upgradeStatus(moderateInvites[0], 'null'), 401, 'old blocked room ticket was revoked');

  const separate = await raceTicket(blocker, middle);
  assert.notEqual(separate.room, sharedRoom, 'blocker cannot rejoin a room with the target');
  const easyBlocker = await raceTicket(blocker, options);
  const easyTarget = await raceTicket(target, options);
  assert.notEqual(easyBlocker.room, easyTarget.room, 'target cannot join a room containing their blocker');
  const newcomerInvite = await raceTicket(newcomer, options);
  assert.equal(newcomerInvite.room, easyBlocker.room, 'unblocked newcomer can still join the original open room');
  console.log('Local player blocking passed active room separation, unrelated-peer retention, both admission directions, and revoked ticket checks.');

  // Keep the legacy Easy lobby open while the same difficulty starts a distance race.
  const distanceOptions = { ...options, rules: 'distance-v1' };
  const distanceAccounts = [];
  for (const display_name of ['Circuit North', 'Circuit South']) {
    distanceAccounts.push(await request('/v1/players', {
      body: { display_name, terms_version: '2026-12-19' }, expect: 201,
    }));
  }
  const [north, south] = distanceAccounts;
  const legacyInvite = await raceTicket(north);
  const northInvite = await raceTicket(north, distanceOptions);
  const southInvite = await raceTicket(south, distanceOptions);
  for (const invite of [northInvite, southInvite]) {
    assert.equal(invite.rules, distanceOptions.rules);
    assert.match(invite.ticket, /^race_[a-f0-9]{64}$/);
    assert.match(invite.room, /^easy-distance-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert.notEqual(invite.room, legacyInvite.room);
  }
  assert.equal(northInvite.room, southInvite.room);
  const distancePeers = [northInvite, southInvite].map(connectRace);
  const distanceStarts = await Promise.all(distancePeers.map(peer => nextMessage(peer, m => m.type === 'start')));
  const { startAt } = distanceStarts[0];
  for (const [i, start] of distanceStarts.entries()) {
    assert.equal(start.selfId, distanceAccounts[i].player.id);
    assert.equal(start.rules, distanceOptions.rules);
    assert.equal(start.startAt, startAt);
    assert.equal(start.seed, distanceStarts[0].seed);
    assert.deepEqual(start.players.map(p => p.id).sort(), [north.player.id, south.player.id].sort());
  }

  const [northPeer, southPeer] = distancePeers;
  const sample = { type: 'state', level: 1, lap: 1, course: 0.5, x: 0, pace: 1, route: null,
    protected: false, status: 'running', stageTicks: 30, trackSide: 0, distance: 0.5 };
  async function checkBoard(tick, expected) {
    for (const peer of distancePeers) {
      const board = await nextMessage(peer, m => m.type === 'distance-board' && m.tick === tick);
      assert.deepEqual(board.standings.map(({ id, place, distance }) => [id, place, distance]), expected);
    }
  }
  await sleep(Math.max(0, startAt + 530 - Date.now()));
  northPeer.socket.send(JSON.stringify(sample));
  const sentNorth = await nextMessage(southPeer, m => m.type === 'state');
  assert.equal(sentNorth.player.id, north.player.id);
  assert.equal(sentNorth.player.stageTicks, 30);
  assert.equal(sentNorth.player.trackSide, 0);
  assert.equal(sentNorth.player.distance, 0.5);
  assert.ok(distancePeers.every(peer => !peer.messages.some(m => m.type === 'distance-board' && m.tick === 30)),
    'one racer cannot publish a complete distance board');
  southPeer.socket.send(JSON.stringify({ ...sample, stageTicks: 33, trackSide: 1, course: 0.825, pace: 1.5, distance: 0.75 }));
  const sentSouth = await nextMessage(northPeer, m => m.type === 'state');
  assert.equal(sentSouth.player.id, south.player.id);
  assert.equal(sentSouth.player.stageTicks, 33);
  assert.equal(sentSouth.player.trackSide, 1);
  assert.equal(sentSouth.player.distance, 0.75);
  await checkBoard(30, [[south.player.id, 1, 0.75], [north.player.id, 2, 0.5]]);

  // An early finish must be rejected without eliminating the sender or ending the race.
  assert.ok(!northPeer.messages.some(m => m.type === 'error'));
  await sleep(150);
  northPeer.socket.send(JSON.stringify({ ...sample, level: 10, stageTicks: 10800, status: 'finished' }));
  await nextMessage(northPeer, m => m.type === 'error');
  await sleep(Math.max(150, startAt + 1030 - Date.now()));
  // A rejoin can move South farther along the tunnel without earning that distance.
  southPeer.socket.send(JSON.stringify({ ...sample, stageTicks: 60, trackSide: 1, course: 2, distance: 1.25 }));
  northPeer.socket.send(JSON.stringify({ ...sample, stageTicks: 60, course: 1.5, pace: 2, distance: 1.5 }));
  await checkBoard(60, [[north.player.id, 1, 1.5], [south.player.id, 2, 1.25]]);
  for (const peer of distancePeers) {
    assert.ok(!peer.messages.some(m => m.type === 'standings' && m.standings.length > 0));
  }

  for (const account of distanceAccounts) {
    const result = await request('/v1/me/delete', { body: { confirm: 'DELETE' }, token: account.player_token });
    assert.equal(result.deleted, true);
    if (account === north) await nextMessage(southPeer, m => m.type === 'leave' && m.id === north.player.id);
  }
  assert.equal(await upgradeStatus(legacyInvite, 'null'), 401);
  assert.equal(await upgradeStatus(northInvite, 'null'), 401);
  console.log('Local distance race passed queue isolation, synchronized boards, early finish rejection and account erasure.');
} catch (error) {
  if (workerLog) console.error(workerLog);
  throw error;
} finally {
  for (const socket of sockets) socket.close();
  if (worker && worker.exitCode === null) worker.kill();
  if (workerExit) {
    await Promise.race([workerExit, sleep(3000, undefined, { ref: false })]).catch(() => {});
  }
  await rm(state, { recursive: true, force: true, maxRetries: 3 });
}
