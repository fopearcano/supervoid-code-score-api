import { HttpError, requestJson } from './http.mjs';
import { TERMS_VERSION, visiblePlayerName } from './moderation.mjs';
import { DISTANCE_RULES } from './distance-race.mjs';

export const COLORS = Object.freeze(['green', 'fuchsia', 'cyan', 'amber', 'white']);
const DIFFICULTIES = new Set(['easy', 'medium', 'hard']);
const STATUSES = new Set(['running', 'paused', 'finished']);
const ROUTES = new Set([null, 'wide', 'fast']);
const ROOM = '(easy|medium|hard)(?:-distance)?-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
export const RACE_PATH = new RegExp('^/parties/race-relay/' + ROOM + '$');
export const RACE_ROOM = new RegExp('^' + ROOM + '$');
export const TICKET = /^race_[a-f0-9]{64}$/;
export const MAX_PLAYERS = 5;
export const TICKET_MS = 90_000;

export async function issueMultiplayerTicket(request, env, player) {
  const { difficulty, color, rules } = await requestJson(request);
  if (!DIFFICULTIES.has(difficulty) || !COLORS.includes(color) || (rules !== undefined && rules !== DISTANCE_RULES)) {
    throw new HttpError(400, 'invalid_multiplayer_options', 'Choose a supported difficulty and color.');
  }
  if (!env.RaceRelay) throw new HttpError(503, 'unavailable', 'Multiplayer is temporarily unavailable.');
  const queue = env.RaceRelay.getByName('queue-' + difficulty);
  const result = await queue.reserveRoom(difficulty, { id: player.id, name: player.display_name }, color, rules ?? null);
  if (!result) throw new HttpError(503, 'matchmaking_busy', 'Multiplayer is busy. Try again shortly.', { 'Retry-After': '1' });
  return rules === DISTANCE_RULES ? { ...result, rules } : result;
}

export function publicPlayer({ id, name, color, nameModerationVersion }) {
  // Rooms that were already stored before moderation shipped can contain an
  // older unchecked name. Never expose it from a hibernated legacy room.
  return { id, name: nameModerationVersion === TERMS_VERSION ? name : visiblePlayerName({ id }), color };
}

export function chooseColor(preferred, members) {
  const used = new Set(members.map(member => member.color));
  return used.has(preferred) ? COLORS.find(color => !used.has(color)) : preferred;
}

const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;

export function parseRaceMessage(message) {
  if (typeof message !== 'string' || message.length > 1024) return null;
  let input;
  try { input = JSON.parse(message); } catch { return null; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.type === 'ping') return { type: 'ping' };
  if (input.type !== 'state') return null;
  const { level, lap, course, x, pace, status, route = null, protected: protectedState = false } = input;
  if (!Number.isInteger(level) || !within(level, 1, 10) ||
      !Number.isInteger(lap) || !within(lap, 1, 64) ||
      !within(course, 0, 1000) || !within(x, -8, 8) || !within(pace, 0, 16) ||
      !ROUTES.has(route) || !STATUSES.has(status) || typeof protectedState !== 'boolean' ||
      (status === 'finished' && level !== 10)) return null;
  return { type: 'state', level, lap, course, x, pace, route, status, protected: protectedState };
}
