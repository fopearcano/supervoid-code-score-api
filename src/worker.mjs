import { routePartykitRequest } from 'partyserver';
import score from './index.mjs';
import { allowedOrigin, HttpError, reply } from './http.mjs';
import { RACE_PATH } from './multiplayer.mjs';

export { RaceRelay } from './race-relay.mjs';

const NATIVE_RACE_ORIGINS = new Set(['null', 'almostc-pc://game', 'almostc-game://localhost']);

export default {
  scheduled: score.scheduled,

  async fetch(request, env) {
    if (!RACE_PATH.test(new URL(request.url).pathname)) return score.fetch(request, env);
    let origin = null;
    try {
      if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        origin = allowedOrigin(request, env.ALLOWED_ORIGINS);
        return reply(origin, 426, { error: { code: 'upgrade_required', message: 'Connect using a WebSocket.' } });
      }
      if (!NATIVE_RACE_ORIGINS.has(request.headers.get('Origin'))) {
        origin = allowedOrigin(request, env.ALLOWED_ORIGINS);
      }
      if (!env.RaceRelay) throw new HttpError(503, 'unavailable', 'Multiplayer is temporarily unavailable.');
      return (await routePartykitRequest(request, { RaceRelay: env.RaceRelay })) ??
        reply(origin, 404, { error: { code: 'not_found', message: 'This multiplayer room is unavailable.' } });
    } catch (error) {
      if (error instanceof HttpError) return reply(origin, error.status, { error: { code: error.code, message: error.message } });
      console.error('Multiplayer connection failed', error?.name);
      return reply(origin, 503, { error: { code: 'unavailable', message: 'Multiplayer is temporarily unavailable.' } });
    }
  },
};
