export const DISTANCE_RULES = 'distance-v1';

// Protocol constants shared with ALMOST-C's config.mjs and match-clock.mjs.
// Changing the schedule requires a new rules version and separate matchmaking.
const TICKS_PER_SECOND = 60;
const SAMPLE_TICKS = 30;
const MAX_PACE = 4.5;
const MILLI_PER_TICK = MAX_PACE * 1000 / TICKS_PER_SECOND;
const LEVEL_SECONDS = [160, 168, 165, 174, 170, 178, 173, 180, 176, 180];
const LEVEL_START = [0];
for (const seconds of LEVEL_SECONDS) {
  LEVEL_START.push(LEVEL_START.at(-1) + seconds * TICKS_PER_SECOND);
}
const MATCH_TICKS = LEVEL_START.at(-1);
const MAX_LEAD_MS = 500;
const MAX_LAG_MS = 2000;
const FINISH_GRACE_MS = 45_000;

const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;

// A rejoin can move the beam to a different lap or bore without covering
// that ground. Only sampled distance earns rank. Its upper bound follows
// the shared clock, independent of how often the relay receives packets.
export function distancePacket(message, previous, elapsedMs) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.type !== 'state' ||
      !Number.isFinite(elapsedMs) || elapsedMs < 0) return null;
  const { level, lap, course, x, pace, route = null, protected: protectedState = false,
    status, stageTicks, trackSide, distance } = message;
  if (!Number.isInteger(level) || !within(level, 1, LEVEL_SECONDS.length) ||
      !Number.isInteger(lap) || !within(lap, 1, 64) || !within(course, 0, 1000) ||
      !within(x, -2.5, 2.5) || !within(pace, 0, MAX_PACE) ||
      (route !== null && route !== 'wide' && route !== 'fast') || typeof protectedState !== 'boolean' ||
      (status !== 'running' && status !== 'paused' && status !== 'finished') ||
      (trackSide !== 0 && trackSide !== 1) || !Number.isInteger(stageTicks) || stageTicks < 0) return null;

  // Every boundary belongs to the new level. The last tick of Level 10
  // is the only terminal timestamp, including after a reconnect.
  const tick = LEVEL_START[level - 1] + stageTicks;
  const finishing = status === 'finished';
  if (finishing ? level !== LEVEL_SECONDS.length || tick !== MATCH_TICKS : tick >= LEVEL_START[level]) return null;
  const lagMs = elapsedMs - tick * 1000 / TICKS_PER_SECOND;
  if (lagMs < -MAX_LEAD_MS || lagMs > (finishing ? FINISH_GRACE_MS : MAX_LAG_MS)) return null;

  const sampleTick = Math.floor(tick / SAMPLE_TICKS) * SAMPLE_TICKS;
  if (!within(distance, 0, sampleTick * MILLI_PER_TICK / 1000)) return null;
  // Compare integer thousandths, including when two reports of the same
  // checkpoint have different instantaneous positions or activity states.
  const milli = Math.round(distance * 1000);
  if (distance !== milli / 1000) return null;
  if (previous) {
    const ticks = sampleTick - previous.sampleTick;
    const gain = milli - Math.round(previous.distance * 1000);
    if (!within(gain, 0, ticks * MILLI_PER_TICK)) return null;
  }
  return { type: 'state', level, lap, course, x, pace, route, protected: protectedState,
    status, stageTicks, trackSide, distance, sampleTick };
}

export function rankDistances(entries) {
  return [...entries].sort((a, b) => b.distance - a.distance || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((entry, index) => ({ ...entry, place: index + 1 }));
}
