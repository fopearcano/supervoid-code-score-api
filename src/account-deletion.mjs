import { HttpError, requestJson, sha256 } from './http.mjs';
import { deletePlayerMirror } from './supabase-mirror.mjs';

const RECEIPT_MS = 7 * 24 * 60 * 60 * 1000;
const UNAUTHORIZED = () =>
  new HttpError(401, 'unauthorized', 'Provide a valid player token.', { 'WWW-Authenticate': 'Bearer' });

const pendingByToken = (env, hash) => env.DB.prepare(
  'SELECT r.player_id FROM account_deletion_requests r JOIN players p ON p.id = r.player_id WHERE p.token_hash = ?'
).bind(hash).first();

const receipt = (env, hash, now) => env.DB.prepare(
  'SELECT 1 AS deleted FROM account_deletion_receipts WHERE token_hash = ? AND expires_at > ?'
).bind(hash, now).first();

async function beginDeletion(env, hash, now) {
  // D1 batches are transactional. Even a disabled profile can be erased
  // by a person who still holds its private player key.
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO account_deletion_requests (player_id, requested_at) SELECT id, ? FROM players ' +
      'WHERE token_hash = ? ON CONFLICT(player_id) DO NOTHING'
    ).bind(now, hash),
    env.DB.prepare(
      "UPDATE players SET disabled = 1, display_name = '', created_at = 0, terms_version = NULL, terms_accepted_at = NULL WHERE token_hash = ? AND " +
      'id IN (SELECT player_id FROM account_deletion_requests)'
    ).bind(hash),
    env.DB.prepare(
      'DELETE FROM best_scores WHERE player_id IN (SELECT p.id FROM players p JOIN account_deletion_requests r ' +
      'ON r.player_id = p.id WHERE p.token_hash = ?)'
    ).bind(hash),
    env.DB.prepare(
      'DELETE FROM runs WHERE player_id IN (SELECT p.id FROM players p JOIN account_deletion_requests r ' +
      'ON r.player_id = p.id WHERE p.token_hash = ?)'
    ).bind(hash),
    env.DB.prepare(
      'DELETE FROM moderation_reports WHERE reporter_id IN (SELECT p.id FROM players p JOIN account_deletion_requests r ' +
      'ON r.player_id = p.id WHERE p.token_hash = ?) OR target_id IN (SELECT p.id FROM players p JOIN account_deletion_requests r ' +
      'ON r.player_id = p.id WHERE p.token_hash = ?)'
    ).bind(hash, hash),
    env.DB.prepare(
      'DELETE FROM player_blocks WHERE blocker_id IN (SELECT p.id FROM players p JOIN account_deletion_requests r ' +
      'ON r.player_id = p.id WHERE p.token_hash = ?) OR blocked_id IN (SELECT p.id FROM players p JOIN account_deletion_requests r ' +
      'ON r.player_id = p.id WHERE p.token_hash = ?)'
    ).bind(hash, hash),
    env.DB.prepare(
      'DELETE FROM moderation_session_cleanup WHERE player_id IN (SELECT p.id FROM players p JOIN account_deletion_requests r ' +
      'ON r.player_id = p.id WHERE p.token_hash = ?)'
    ).bind(hash),
  ]);
  return pendingByToken(env, hash);
}

export async function eraseRaceSessions(env, playerId) {
  if (!env.RaceRelay) return;
  await Promise.all(['easy', 'medium', 'hard'].map(difficulty =>
    env.RaceRelay.getByName('queue-' + difficulty).erasePlayerSessions(playerId)));
}

async function completeDeletion(env, playerId, now) {
  // Both erasure services are idempotent. If either is unavailable, the profile
  // stays disabled and the pending row is retried by the next request or cron.
  await Promise.all([
    deletePlayerMirror(env, playerId),
    eraseRaceSessions(env, playerId),
  ]);
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO account_deletion_receipts (token_hash, expires_at) ' +
      'SELECT p.token_hash, ? FROM players p JOIN account_deletion_requests r ON r.player_id = p.id ' +
      'WHERE p.id = ? ON CONFLICT(token_hash) DO NOTHING'
    ).bind(now + RECEIPT_MS, playerId),
    env.DB.prepare('DELETE FROM account_deletion_requests WHERE player_id = ?').bind(playerId),
    env.DB.prepare('DELETE FROM players WHERE id = ? AND disabled = 1').bind(playerId),
  ]);
}

export async function deleteAccount(request, env) {
  const { confirm } = await requestJson(request);
  if (confirm !== 'DELETE') {
    throw new HttpError(400, 'confirmation_required', 'Explicitly confirm permanent account deletion.');
  }
  const token = request.headers.get('Authorization')?.match(/^Bearer (sv1_[a-f0-9]{64})$/i)?.[1];
  if (!token) throw UNAUTHORIZED();
  const hash = await sha256(token);
  const now = Date.now();
  if (await receipt(env, hash, now)) return { deleted: true };

  const pending = await pendingByToken(env, hash) ?? await beginDeletion(env, hash, now);
  if (!pending) {
    // Another request may have finished between the first receipt lookup and
    // the transactional start. Confirm the receipt again before rejecting.
    if (await receipt(env, hash, Date.now())) return { deleted: true };
    throw UNAUTHORIZED();
  }
  try {
    await completeDeletion(env, pending.player_id, Date.now());
  } catch {
    // Never log a selector, player key, or network error carrying credentials.
    console.error('Account erasure pending');
    throw new HttpError(503, 'deletion_pending',
      'Account deletion has started. Retry with your private player key to confirm completion.', { 'Retry-After': '60' });
  }
  return { deleted: true };
}

export async function retryAccountDeletions(env, now) {
  if (!env.DB) return;
  const { results } = await env.DB.prepare(
    'SELECT player_id FROM account_deletion_requests ORDER BY requested_at LIMIT 8'
  ).all();
  for (const { player_id } of results) {
    try {
      await completeDeletion(env, player_id, now);
    } catch {
      console.error('Account erasure pending');
    }
  }
  await env.DB.prepare('DELETE FROM account_deletion_receipts WHERE expires_at <= ?').bind(now).run();
}
