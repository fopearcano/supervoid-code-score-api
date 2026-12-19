import { HttpError, requestJson } from './http.mjs';
import { eraseRaceSessions } from './account-deletion.mjs';

export const TERMS_VERSION = '2026-12-19';
export const REPORT_REASONS = new Set(['offensive_name', 'harassment', 'cheating', 'other']);
const PLAYER_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_DAILY_REPORTS = 5;

// Use a restricted, normalizable alphabet for public nicknames. This also
// prevents mixed-script lookalikes, formatting controls, emoji and links.
const FOLD = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };
const DIGITS = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b' };
const RESTRICTED_WORDS = new Set([
  'ass', 'arse', 'asshole', 'bastard', 'bitch', 'bitches', 'bollocks', 'boner',
  'cazzo', 'coglione', 'coglioni', 'cul', 'culo', 'dick', 'dicks', 'dildo',
  'fag', 'faggot', 'fica', 'figa', 'fick', 'fottere', 'fuck', 'fucker', 'fucking',
  'hitler', 'hure', 'joder', 'kike', 'merda', 'merde', 'mierda', 'motherfucker', 'nazi',
  'nazis', 'neger', 'negro', 'nigger', 'nigga', 'paki', 'pene', 'penis', 'piss',
  'porn', 'porno', 'putain', 'puta', 'puttana', 'rape', 'rapist', 'rimming',
  'scheisse', 'schlampe', 'scopare', 'sex', 'shit', 'shits', 'slut', 'spastic',
  'spic', 'tits', 'troia', 'vaffanculo', 'vagina', 'wank', 'whore', 'xxx',
  'admin', 'administrator', 'moderator', 'staff', 'official', 'supervoid', 'support',
]);
// Highly unambiguous forms are also rejected inside a compact name so that
// inserting separators, common substitutions, or a suffix cannot hide them.
const RESTRICTED_COMPACT = [
  /fuck|motherfucker|faggot|nig{1,2}[ae]r?|vaffanculo|puttana|porn|heilhitler|adolfhitler|whitesuprem|killall|sexwith|childporn/,
  /^(?:kkk|nazi|nazis|hitler|admin|administrator|moderator|supervoid|official|support|penis|vagina|asshole|shit|slut|whore|rapist|cunt)(?:\d+)?$/,
];

export function safePlayerAlias(id) {
  const identifier = typeof id === 'string' ? id.replace(/[^a-f0-9]/gi, '').slice(0, 12).toUpperCase() : '';
  return identifier ? 'Proton-' + identifier : 'Proton';
}

export function validatedDisplayName(input) {
  if (typeof input !== 'string') return null;
  const name = input.normalize('NFKC').trim().replace(/ +/g, ' ');
  const length = Array.from(name).length;
  if (length < 2 || length > 24 ||
      !/^[\p{Script=Latin}0-9][\p{Script=Latin}\p{M}0-9 ._'-]*$/u.test(name)) return null;
  const folded = name.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[ßæœøłđðþı]/g, character => FOLD[character]);
  if (!/^[a-z0-9 ._'-]+$/.test(folded) || /https?|www|\d{7,}/.test(folded)) return null;
  const leet = folded.replace(/[0134578]/g, digit => DIGITS[digit]);
  for (const candidate of [folded, leet]) {
    const words = candidate.split(/[^a-z0-9]+/).filter(Boolean);
    if (words.some(word => RESTRICTED_WORDS.has(word) || RESTRICTED_WORDS.has(word.replace(/\d+$/, '')))) return null;
    const compact = words.join('');
    if (RESTRICTED_COMPACT.some(rule => rule.test(compact))) return null;
  }
  return name;
}

export function visiblePlayerName(player) {
  if (player.terms_version === TERMS_VERSION && !player.name_hidden && !player.name_quarantined) {
    const safeName = validatedDisplayName(player.display_name);
    if (safeName) return safeName;
  }
  return safePlayerAlias(player.id ?? player.player_id);
}

export function moderationProjection(alias = 'p') {
  if (!/^[a-z]+$/.test(alias)) throw new TypeError('Invalid SQL alias');
  return `${alias}.id, ${alias}.display_name, ${alias}.terms_version, ${alias}.name_hidden, ` +
    `EXISTS (SELECT 1 FROM moderation_reports mr WHERE mr.target_id = ${alias}.id AND mr.status = 'pending' AND mr.reason = 'offensive_name') AS name_quarantined`;
}

export function publicProfile(player) {
  return { id: player.id, display_name: visiblePlayerName(player), terms_version: player.terms_version ?? null };
}

export function requireTermsVersion(value) {
  if (value !== TERMS_VERSION) {
    throw new HttpError(400, 'terms_version', 'Read and accept the current Terms of Use.');
  }
}

function requireAcceptedTerms(player) {
  if (player.terms_version !== TERMS_VERSION) {
    throw new HttpError(403, 'terms_required', 'Accept the current Terms of Use to use reporting and blocking.');
  }
}

function otherPlayerId(input, player) {
  if (typeof input !== 'string' || !PLAYER_ID.test(input) || input === player.id) {
    throw new HttpError(400, 'invalid_player', 'Choose another valid player.');
  }
  return input;
}

export async function activeModeratedPlayer(env, id) {
  return env.DB.prepare(`SELECT ${moderationProjection()} FROM players p WHERE p.id = ? AND p.disabled = 0`)
    .bind(id).first();
}

export async function acceptTerms(request, env, player) {
  const { terms_version } = await requestJson(request);
  requireTermsVersion(terms_version);
  const result = await env.DB.prepare(
    'UPDATE players SET terms_version = ?, terms_accepted_at = CASE WHEN terms_version = ? ' +
    'THEN coalesce(terms_accepted_at, ?) ELSE ? END WHERE id = ? AND disabled = 0 RETURNING id'
  ).bind(TERMS_VERSION, TERMS_VERSION, Date.now(), Date.now(), player.id).first();
  if (!result) throw new HttpError(401, 'unauthorized', 'Provide a valid player token.');
  const updated = await activeModeratedPlayer(env, player.id);
  if (!updated) throw new HttpError(401, 'unauthorized', 'Provide a valid player token.');
  return { player: publicProfile(updated) };
}

async function completeSessionCleanup(env, playerId) {
  const task = await env.DB.prepare('SELECT requested_at FROM moderation_session_cleanup WHERE player_id = ?')
    .bind(playerId).first();
  if (!task) return;
  await eraseRaceSessions(env, playerId);
  await env.DB.prepare('DELETE FROM moderation_session_cleanup WHERE player_id = ? AND requested_at = ?')
    .bind(playerId, task.requested_at).run();
}

async function attemptSessionCleanup(env, playerId) {
  try { await completeSessionCleanup(env, playerId); }
  catch { throw new HttpError(503, 'moderation_pending', 'Your request was recorded. Retry to confirm completion.', { 'Retry-After': '60' }); }
}

export async function retryModerationCleanup(env) {
  if (!env.DB) return;
  const { results } = await env.DB.prepare(
    'SELECT player_id FROM moderation_session_cleanup ORDER BY requested_at LIMIT 8'
  ).all();
  for (const { player_id } of results) {
    try { await completeSessionCleanup(env, player_id); }
    catch { console.error('Moderation session cleanup pending'); }
  }
}

export async function reportPlayer(request, env, player) {
  requireAcceptedTerms(player);
  const { player_id, reason } = await requestJson(request);
  const targetId = otherPlayerId(player_id, player);
  if (!REPORT_REASONS.has(reason)) throw new HttpError(400, 'invalid_report_reason', 'Choose a supported reason.');
  const now = Date.now();
  const reportId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO moderation_reports (id, reporter_id, target_id, reason, created_at) ' +
      'SELECT ?, source.id, target.id, ?, ? FROM players source, players target WHERE source.id = ? AND target.id = ? ' +
      'AND source.disabled = 0 AND target.disabled = 0 AND source.terms_version = ? ' +
      'AND (SELECT count(*) FROM moderation_reports WHERE reporter_id = source.id AND created_at >= ?) < ? ' +
      'ON CONFLICT(reporter_id, target_id, reason) DO NOTHING'
    ).bind(reportId, reason, now, player.id, targetId, TERMS_VERSION, now - REPORT_WINDOW_MS, MAX_DAILY_REPORTS),
    env.DB.prepare(
      'INSERT INTO moderation_session_cleanup (player_id, requested_at) SELECT target_id, ? FROM moderation_reports ' +
      "WHERE id = ? AND reason = 'offensive_name' AND status = 'pending' ON CONFLICT(player_id) DO UPDATE SET " +
      'requested_at = max(moderation_session_cleanup.requested_at, excluded.requested_at)'
    ).bind(now, reportId),
  ]);
  const existing = await env.DB.prepare(
    'SELECT id FROM moderation_reports WHERE reporter_id = ? AND target_id = ? AND reason = ?'
  ).bind(player.id, targetId, reason).first();
  if (!existing) {
    const recent = await env.DB.prepare('SELECT count(*) AS count FROM moderation_reports WHERE reporter_id = ? AND created_at >= ?')
      .bind(player.id, now - REPORT_WINDOW_MS).first();
    if (recent.count >= MAX_DAILY_REPORTS) {
      throw new HttpError(429, 'report_limit', 'You have reached the daily report limit. Contact support if you need urgent help.');
    }
    throw new HttpError(404, 'not_found', 'The player is unavailable.');
  }
  if (reason === 'offensive_name') {
    // Hide the reported name temporarily, not the player or their results.
    // A reviewer can dismiss the report and restore an approved name. A duplicate
    // report retries incomplete cleanup without kicking the target a second time.
    await attemptSessionCleanup(env, targetId);
  }
  return { reported: true };
}

export async function listBlocks(env, player) {
  requireAcceptedTerms(player);
  const { results } = await env.DB.prepare(
    `SELECT ${moderationProjection()} FROM player_blocks b JOIN players p ON p.id = b.blocked_id ` +
    'WHERE b.blocker_id = ? AND p.disabled = 0 ORDER BY b.created_at, p.id'
  ).bind(player.id).all();
  return { blocked: results.map(row => ({ player_id: row.id, display_name: visiblePlayerName(row) })) };
}

export async function setBlock(request, env, player) {
  requireAcceptedTerms(player);
  const { player_id, blocked } = await requestJson(request);
  const targetId = otherPlayerId(player_id, player);
  if (typeof blocked !== 'boolean') throw new HttpError(400, 'invalid_block', 'Choose whether to block or unblock this player.');
  if (!blocked) {
    await env.DB.prepare('DELETE FROM player_blocks WHERE blocker_id = ? AND blocked_id = ?')
      .bind(player.id, targetId).run();
    return { blocked: false };
  }
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO player_blocks (blocker_id, blocked_id, created_at) SELECT source.id, target.id, ? ' +
      'FROM players source, players target WHERE source.id = ? AND target.id = ? ' +
      'AND source.disabled = 0 AND target.disabled = 0 AND source.terms_version = ? ' +
      'ON CONFLICT(blocker_id, blocked_id) DO NOTHING'
    ).bind(now, player.id, targetId, TERMS_VERSION),
    env.DB.prepare(
      'INSERT INTO moderation_session_cleanup (player_id, requested_at) SELECT blocker_id, ? FROM player_blocks ' +
      'WHERE blocker_id = ? AND blocked_id = ? AND created_at = ? ON CONFLICT(player_id) DO UPDATE SET ' +
      'requested_at = max(moderation_session_cleanup.requested_at, excluded.requested_at)'
    ).bind(now, player.id, targetId, now),
  ]);
  const existing = await env.DB.prepare('SELECT 1 FROM player_blocks WHERE blocker_id = ? AND blocked_id = ?')
    .bind(player.id, targetId).first();
  if (!existing) throw new HttpError(404, 'not_found', 'The player is unavailable.');
  // The blocker leaves any current room immediately; future reservations
  // reject both directions of the relationship, protecting both accounts.
  await attemptSessionCleanup(env, player.id);
  return { blocked: true };
}
