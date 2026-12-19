import { allowedOrigin, hex, HttpError, reply, requestJson, scoreEvidence, sha256 } from './http.mjs';
import { deleteAccount, retryAccountDeletions } from './account-deletion.mjs';
import { privacyPage } from './privacy-web.mjs';
import { SUPABASE_MIRROR_CRON, syncSupabaseMirror } from './supabase-mirror.mjs';
import { issueMultiplayerTicket } from './multiplayer.mjs';
import { acceptTerms, listBlocks, moderationProjection, publicProfile, reportPlayer, requireTermsVersion,
  retryModerationCleanup, safePlayerAlias, setBlock, TERMS_VERSION, validatedDisplayName, visiblePlayerName } from './moderation.mjs';

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const FINISH_ROUTE = new RegExp('^/v1/runs/(' + UUID + ')/finish$');
const LEADERBOARD_ROUTE = /^\/v1\/games\/([^/]+)\/leaderboards\/([^/]+)$/;
const CLIENT_VERSION = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,47}$/;
const MAX_INTEGER = 1_000_000_000;
const CLOCK_ALLOWANCE_MS = 2000;
const MAX_ACTIVE_RUNS = 32;
const EXPIRED_TICKET_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const NOT_FOUND = () => new HttpError(404, 'not_found', 'The requested resource was not found.');
const UNAUTHORIZED = () =>
  new HttpError(401, 'unauthorized', 'Provide a valid player token.', { 'WWW-Authenticate': 'Bearer' });

async function limit(env, key) {
  if (!env.RATE_LIMIT) throw new HttpError(503, 'unavailable', 'Score service is temporarily unavailable.');
  const { success } = await env.RATE_LIMIT.limit({ key });
  if (!success) {
    throw new HttpError(429, 'rate_limited', 'Too many requests. Try again shortly.', { 'Retry-After': '60' });
  }
}

async function playerFor(request, env) {
  const token = request.headers.get('Authorization')?.match(/^Bearer (sv1_[a-f0-9]{64})$/i)?.[1];
  if (!token) throw UNAUTHORIZED();
  const tokenHash = await sha256(token);
  const player = await env.DB.prepare(
    `SELECT ${moderationProjection()} FROM players p WHERE p.token_hash = ? AND p.disabled = 0`
  ).bind(tokenHash).first();
  if (!player) throw UNAUTHORIZED();
  return publicProfile(player);
}

async function newPlayer(request, env) {
  const input = await requestJson(request);
  const id = crypto.randomUUID();
  const termsAccepted = input.terms_version !== undefined;
  if (termsAccepted) requireTermsVersion(input.terms_version);
  const name = validatedDisplayName(input.display_name);
  if (!name) {
    throw new HttpError(400, 'invalid_display_name',
      'Choose a respectful name of 2–24 Latin letters, numbers, spaces or simple punctuation. Avoid contact information, impersonation and offensive words.');
  }
  // An older installed client cannot present the current consent screen. It
  // still gets a usable account and a generated alias, never a custom name.
  const player = { id, display_name: termsAccepted ? name : safePlayerAlias(id),
    terms_version: termsAccepted ? TERMS_VERSION : null };
  const player_token = 'sv1_' + hex(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO players (id, display_name, token_hash, created_at, terms_version, terms_accepted_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(player.id, player.display_name, await sha256(player_token), now,
    player.terms_version, termsAccepted ? now : null).run();
  return { player_token, player };
}

async function boardFor(env, game, board) {
  if (!SLUG.test(game) || !SLUG.test(board)) throw NOT_FOUND();
  const result = await env.DB.prepare(
    'SELECT b.* FROM boards b JOIN games g ON g.slug = b.game_slug WHERE b.game_slug = ? AND b.slug = ? AND b.enabled = 1 AND g.enabled = 1'
  ).bind(game, board).first();
  if (!result) throw NOT_FOUND();
  return result;
}

async function gameCatalog(env) {
  const { results } = await env.DB.prepare(
    'SELECT g.slug AS game, g.display_name AS game_name, b.slug AS board, b.display_name AS board_name ' +
    'FROM games g JOIN boards b ON b.game_slug = g.slug WHERE g.enabled = 1 AND b.enabled = 1 ' +
    "ORDER BY g.slug, b.slug <> 'overall', length(b.slug), b.slug"
  ).all();
  const games = new Map();
  for (const row of results) {
    let game = games.get(row.game);
    if (!game) {
      game = { slug: row.game, display_name: row.game_name, boards: [] };
      games.set(row.game, game);
    }
    game.boards.push({ slug: row.board, display_name: row.board_name });
  }
  return { games: [...games.values()] };
}

function boundedQuery(query, name, fallback, min, max) {
  const value = query.get(name);
  if (value === null) return fallback;
  const parsed = Number(value);
  if (!/^[0-9]{1,5}$/.test(value) || parsed < min || parsed > max) {
    throw new HttpError(400, 'invalid_pagination', 'Use a limit from 1 to 100 and an offset from 0 to 10,000.');
  }
  return parsed;
}

async function leaderboard(env, game, board, query, viewer) {
  const size = boundedQuery(query, 'limit', 20, 1, 100);
  const offset = boundedQuery(query, 'offset', 0, 0, 10_000);
  await boardFor(env, game, board);
  const blockVisibility = viewer ? 'AND NOT EXISTS (SELECT 1 FROM player_blocks b WHERE ' +
    '(b.blocker_id = ? AND b.blocked_id = p.id) OR (b.blocked_id = ? AND b.blocker_id = p.id)) ' : '';
  const bindings = viewer ? [game, board, viewer.id, viewer.id, size + 1, offset] : [game, board, size + 1, offset];
  const { results } = await env.DB.prepare(
    `SELECT s.player_id, ${moderationProjection()}, s.score, s.duration_ms, s.submitted_at ` +
    'FROM best_scores s JOIN players p ON p.id = s.player_id ' +
    'WHERE s.game_slug = ? AND s.board_slug = ? AND p.disabled = 0 ' + blockVisibility +
    'ORDER BY s.score DESC, s.duration_ms ASC, s.submitted_at ASC, s.player_id ASC LIMIT ? OFFSET ?'
  ).bind(...bindings).all();
  return {
    game,
    board,
    limit: size,
    offset,
    next_offset: results.length > size && offset + size <= 10_000 ? offset + size : null,
    entries: results.slice(0, size).map((entry, index) => ({
      rank: offset + index + 1, player_id: entry.player_id, display_name: visiblePlayerName(entry),
      score: entry.score, duration_ms: entry.duration_ms, submitted_at: entry.submitted_at,
    })),
  };
}

async function startRun(request, env, player) {
  const { game, board, client_version } = await requestJson(request);
  if (typeof game !== 'string' || typeof board !== 'string' ||
      typeof client_version !== 'string' || !CLIENT_VERSION.test(client_version)) {
    throw new HttpError(400, 'invalid_run', 'Provide a game, board and client version.');
  }
  const rules = await boardFor(env, game, board);
  const run_id = crypto.randomUUID();
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  const issued_at = Date.now();
  const expires_at = issued_at + rules.ticket_ttl_ms;
  const created = await env.DB.prepare(
    'INSERT INTO runs (id, game_slug, board_slug, player_id, client_version, seed, issued_at, expires_at) ' +
    'SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM runs ' +
    'WHERE player_id = ? AND submitted_at IS NULL AND expires_at >= ?) < ? ' +
    'AND EXISTS (SELECT 1 FROM players WHERE id = ? AND disabled = 0) RETURNING id'
  ).bind(run_id, game, board, player.id, client_version, seed, issued_at, expires_at,
    player.id, issued_at, MAX_ACTIVE_RUNS, player.id).first();
  if (!created) {
    if (!await env.DB.prepare('SELECT id FROM players WHERE id = ? AND disabled = 0').bind(player.id).first()) throw UNAUTHORIZED();
    throw new HttpError(429, 'too_many_active_runs', 'Finish an active run or wait for its ticket to expire.');
  }
  return { run_id, seed, issued_at, expires_at };
}

function completedRun(id, row, expectedHash) {
  if (row.submission_hash !== expectedHash) {
    throw new HttpError(409, 'run_already_submitted', 'A different result was already submitted for this run.');
  }
  return { run_id: id, accepted: true, personal_best: row.personal_best === 1 };
}

function validateScore(run, score, duration, now) {
  if (now > run.expires_at) throw new HttpError(410, 'run_expired', 'This run ticket has expired.');
  if (!run.board_enabled || !run.game_enabled) throw NOT_FOUND();
  const plausibilityLimit = Math.floor(run.max_score_per_second * duration / 1000);
  if (score < run.min_score || score > run.max_score || score > plausibilityLimit ||
      duration < run.min_duration_ms || duration > run.max_duration_ms ||
      duration > now - run.issued_at + CLOCK_ALLOWANCE_MS) {
    throw new HttpError(422, 'invalid_score', 'This result is outside the scoring rules for the board.');
  }
}

async function finishRun(request, env, player, id) {
  const { score, duration_ms, evidence } = await requestJson(request);
  if (!Number.isInteger(score) || score < 0 || score > MAX_INTEGER ||
      !Number.isInteger(duration_ms) || duration_ms < 1 || duration_ms > MAX_INTEGER) {
    throw new HttpError(400, 'invalid_result', 'Provide a non-negative integer score and a positive integer duration in milliseconds.');
  }
  const evidenceJson = scoreEvidence(evidence);
  const hash = await sha256(JSON.stringify([score, duration_ms, evidenceJson]));
  const run = await env.DB.prepare(
    'SELECT r.*, b.min_score, b.max_score, b.max_score_per_second, b.min_duration_ms, b.max_duration_ms, ' +
    'b.enabled AS board_enabled, g.enabled AS game_enabled ' +
    'FROM runs r JOIN boards b ON b.game_slug = r.game_slug AND b.slug = r.board_slug ' +
    'JOIN games g ON g.slug = r.game_slug WHERE r.id = ? AND r.player_id = ?'
  ).bind(id, player.id).first();
  if (!run) throw NOT_FOUND();
  if (run.submission_hash) return completedRun(id, run, hash);
  const now = Date.now();
  validateScore(run, score, duration_ms, now);
  // The write claims the ticket and the D1 trigger updates its leaderboard in the same transaction.
  const updated = await env.DB.prepare(
    'UPDATE runs SET submitted_at = ?, score = ?, duration_ms = ?, evidence = ?, submission_hash = ?, ' +
    'personal_best = NOT EXISTS (' +
    'SELECT 1 FROM best_scores s WHERE s.game_slug = runs.game_slug AND s.board_slug = runs.board_slug ' +
    'AND s.player_id = runs.player_id AND (s.score > ? OR (s.score = ? AND s.duration_ms <= ?))) ' +
    'WHERE id = ? AND player_id = ? AND submitted_at IS NULL ' +
    'AND EXISTS (SELECT 1 FROM players WHERE id = runs.player_id AND disabled = 0) ' +
    'RETURNING submission_hash, personal_best'
  ).bind(now, score, duration_ms, evidenceJson, hash, score, score, duration_ms, id, player.id).first();
  const result = updated ?? await env.DB.prepare(
    'SELECT submission_hash, personal_best FROM runs WHERE id = ? AND player_id = ?'
  ).bind(id, player.id).first();
  if (!result?.submission_hash) throw NOT_FOUND();
  return completedRun(id, result, hash);
}

function routeFor(path) {
  if (path === '/health') return { method: 'GET', route: 'health' };
  if (path === '/v1/games') return { method: 'GET', route: 'games' };
  if (path === '/v1/me') return { method: 'GET', route: 'me' };
  if (path === '/v1/me/delete') return { method: 'POST', route: 'delete' };
  if (path === '/v1/me/terms') return { method: 'POST', route: 'terms' };
  if (path === '/v1/me/blocks') return { method: ['GET', 'POST'], route: 'blocks' };
  if (path === '/v1/moderation/reports') return { method: 'POST', route: 'report' };
  if (path === '/v1/players') return { method: 'POST', route: 'player' };
  if (path === '/v1/multiplayer/tickets') return { method: 'POST', route: 'multiplayer' };
  if (path === '/v1/runs') return { method: 'POST', route: 'start' };
  const leaderboard = path.match(LEADERBOARD_ROUTE);
  if (leaderboard) return { method: 'GET', route: 'leaderboard', params: leaderboard.slice(1) };
  const finish = path.match(FINISH_ROUTE);
  if (finish) return { method: 'POST', route: 'finish', params: finish.slice(1) };
  throw NOT_FOUND();
}

export default {
  async scheduled(controller, env) {
    await retryAccountDeletions(env, controller.scheduledTime);
    await retryModerationCleanup(env);
    if (controller.cron === SUPABASE_MIRROR_CRON) {
      await syncSupabaseMirror(env);
      return;
    }
    const cutoff = controller.scheduledTime - EXPIRED_TICKET_RETENTION_MS;
    await env.DB.prepare(
      'DELETE FROM runs WHERE id IN (SELECT id FROM runs WHERE submitted_at IS NULL AND expires_at < ? ' +
      'ORDER BY expires_at LIMIT 5000)'
    ).bind(cutoff).run();
  },

  async fetch(request, env) {
    let origin = null;
    try {
      const page = privacyPage(request);
      if (page) return page;
      const { pathname, searchParams, origin: workerOrigin } = new URL(request.url);
      // The public deletion page sends the bearer key to this exact origin.
      origin = pathname === '/v1/me/delete' && request.headers.get('Origin') === workerOrigin
        ? workerOrigin : allowedOrigin(request, env.ALLOWED_ORIGINS);
      const { method, route, params = [] } = routeFor(pathname);
      const methods = Array.isArray(method) ? method : [method];
      if (request.method === 'OPTIONS' && origin) {
        return reply(origin, 204, null, {
          'Access-Control-Allow-Methods': methods.join(', ') + ', OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600',
        });
      }
      if (!methods.includes(request.method)) {
        throw new HttpError(405, 'method_not_allowed', 'Use ' + methods.join(' or ') + ' for this resource.', { Allow: methods.join(', ') + ', OPTIONS' });
      }

      const ip = request.headers.get('CF-Connecting-IP') || 'local';
      await limit(env, 'ip:' + ip + ':' + route);
      switch (route) {
        case 'health':
          await env.DB.prepare('SELECT slug FROM games LIMIT 1').first();
          return reply(origin, 200, { status: 'ok' });
        case 'games':
          return reply(origin, 200, await gameCatalog(env));
        case 'leaderboard':
          return reply(origin, 200, await leaderboard(env, ...params, searchParams,
            request.headers.has('Authorization') ? await playerFor(request, env) : null));
        case 'player':
          return reply(origin, 201, await newPlayer(request, env));
        case 'delete':
          return reply(origin, 200, await deleteAccount(request, env));
      }

      const player = await playerFor(request, env);
      await limit(env, 'player:' + player.id + ':' + route);
      if (route === 'me') return reply(origin, 200, { player });
      if (route === 'terms') return reply(origin, 200, await acceptTerms(request, env, player));
      if (route === 'blocks') {
        return reply(origin, 200, request.method === 'GET' ? await listBlocks(env, player) : await setBlock(request, env, player));
      }
      if (route === 'report') return reply(origin, 200, await reportPlayer(request, env, player));
      if (route === 'multiplayer') return reply(origin, 201, await issueMultiplayerTicket(request, env, player));
      if (route === 'start') return reply(origin, 201, await startRun(request, env, player));
      return reply(origin, 200, await finishRun(request, env, player, params[0]));
    } catch (error) {
      if (error instanceof HttpError) {
        return reply(origin, error.status, { error: { code: error.code, message: error.message } }, error.headers);
      }
      console.error('Score API request failed', error?.name);
      return reply(origin, 500, { error: { code: 'internal_error', message: 'Score service could not complete the request.' } });
    }
  },
};
