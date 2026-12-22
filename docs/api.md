# SUPERVOID.CODE Score API

The REST API accepts and returns JSON. Use HTTPS in release builds. The API stores submitted runs and publishes each player's best eligible result per game and board. Use `overall` for the whole game and a separate board for each level.

## Player identity

Present the Terms of Use at `GET /almost-c/terms` on the Worker origin and obtain explicit consent before creating a custom public nickname. Create a player once with `POST /v1/players` and the body `{"display_name":"Neon Pilot","terms_version":"2026-12-19"}`. Names use 2–24 characters, with Latin letters, marks, numbers, internal spaces, and simple punctuation. They may repeat. The service validates nicknames and rejects offensive or unsupported text. Legacy apps omitting `terms_version` receive a generated safe alias instead of a custom name.

```json
{
  "player_token": "sv1_<secret>",
  "player": {
    "id": "435923aa-35d3-4f4a-aaff-37ae4a31522d",
    "display_name": "Neon Pilot",
    "terms_version": "2026-12-19"
  }
}
```

Save the returned token to private player settings. Send it as `Authorization: Bearer <player_token>` on authenticated requests. `GET /v1/me` validates an existing token and returns `{"player":{"id":"…","display_name":"…","terms_version":"2026-12-19"}}`. If an existing account has not accepted the current terms, its `terms_version` is null (or a previous version) and its public nickname becomes a generated alias. Importing the same token into another device or SUPERVOID.CODE game restores the same identity. Treat it as a password. The API stores a SHA-256 token digest and cannot return a lost token. The player ID and moderated display name are public in rankings.

After explicit acceptance in the client, send `POST /v1/me/terms` with `{"terms_version":"2026-12-19"}` and the player token. The current player profile is returned in a `player` object. An older approved name may return when it passes the filter, terms are current and no moderation restriction applies.

## Reporting and blocking

The current terms version must be accepted before authenticated reporting or blocking. Clients provide distinct Report and Block controls for public player names.

| Request | Successful response |
| --- | --- |
| `POST /v1/moderation/reports`, body `{"player_id":"…","reason":"offensive_name"}` | `{"reported":true}` |
| `GET /v1/me/blocks` | `{"blocked":[{"player_id":"…","display_name":"…"}]}` |
| `POST /v1/me/blocks`, body `{"player_id":"…","blocked":true}` | `{"blocked":true}` (or false for unblocking) |

Report reasons are `offensive_name`, `harassment`, `cheating` and `other`. Duplicate reports from the same reporter about the same target and category are idempotent. New reports are limited to five per account every 24 hours. An offensive-name report temporarily anonymizes the nickname pending owner review. Blocking filters signed-in rankings and match admission in both directions. The server persists any pending multiplayer cleanup; a 503 `moderation_pending` response means the action was recorded but needs cleanup confirmation.

See the private operator instructions in [moderation.md](moderation.md). No public administration endpoint exists.

## Account deletion

ALMOST-C provides public resources at `GET /almost-c/privacy` and `GET /almost-c/delete-account` on the Worker origin. The deletion form is available outside the app and authenticates using the same private player key.

`POST /v1/me/delete` requires `Authorization: Bearer <player_token>` and the JSON body `{"confirm":"DELETE"}`. The online identity is shared across SUPERVOID.CODE games, so this permanently erases the entire online account, all ranked runs, tickets, best scores, associated reports and blocks, plus configured mirror rows and tracked active multiplayer sessions. Local offline saves are separate.

A successful 200 response is `{"deleted":true}`. An interrupted request can safely be retried with the same key. The server disables the account and removes its D1 score data immediately after accepting the deletion. If an erasure service is temporarily unavailable, it returns 503 with error code `deletion_pending` and `Retry-After: 60`. Pending requests retry automatically on scheduled invocations. Once deletion completes, a digest-only receipt remains usable for seven days to acknowledge a lost success response, then the scheduler removes it. No account data is returned by a receipt.

The Supabase mirror keeps a hashed player-ID erasure guard to prevent previously queued or in-flight writes from recreating deleted results. The hash does not store the original ID, nickname or score. Deletion of a disabled account remains available to the holder of its private player key.

## Games and leaderboards

| Request | Successful response |
| --- | --- |
| `GET /health` | `{"status":"ok"}` once the D1 schema responds. |
| `GET /v1/games` | An object with a `games` array. Each game has `slug`, `display_name`, and `boards`. Each board has `slug` and `display_name`. |
| `GET /v1/games/{game}/leaderboards/{board}?limit=20&offset=0` | The leaderboard page. `limit` ranges from 1 to 100. `offset` ranges from 0 to 10,000. |

```json
{
  "game": "almost-c",
  "board": "level-1",
  "limit": 20,
  "offset": 0,
  "next_offset": null,
  "entries": [
    {
      "rank": 1,
      "player_id": "435923aa-35d3-4f4a-aaff-37ae4a31522d",
      "display_name": "Neon Pilot",
      "score": 2000,
      "duration_ms": 285000,
      "submitted_at": 1797120000000
    }
  ]
}
```

Ranks are ordinal within the visible results. Higher score wins, then lower active duration, earlier submission, and player ID. Concurrent improvements can move entries between pages. Include the optional player bearer token to exclude blocked accounts in both directions. Anonymous results use moderated names and aliases.

## Record a run

1. Authenticate and call `POST /v1/runs` at the start of the attempt with `{"game":"almost-c","board":"level-1","client_version":"1.0.0"}`. A 201 response contains `run_id` (UUID), `seed` (unsigned 32-bit integer), `issued_at`, and `expires_at` (epoch milliseconds). Use the server seed for deterministic ranked courses where the game implements them.
2. Measure active play in the game. A game can keep distinct tickets open concurrently for an overall attempt and the current level.
3. Call `POST /v1/runs/{run_id}/finish` with integer `score` and `duration_ms`. Optional `evidence` is a JSON object of up to 4,096 encoded bytes. The entire request body has an 8,192-byte limit. Send game metrics only in evidence.
4. A 200 response contains `{"run_id":"…","accepted":true,"personal_best":true}`. An identical retry is safe, including after the ticket expires. Changing the accepted result returns 409. Hold the original result payload if retrying a request after a connection loss.

ALMOST-C ranks finished levels and a completed ten-level campaign. Its level boards accept active durations of 210 to 2,100 seconds and tickets remain open for up to 90 minutes. Its overall board accepts active durations of 2,100 to 14,400 seconds and tickets remain open for up to eight hours. Score ceilings and points-per-second bounds are set independently for each board from the bundled courses, soundtrack lengths, and RF combo progression. [ALMOST-C board rules](../migrations/0003_almost_c_score_bounds.sql)

Each player can have up to 32 unexpired, unsubmitted tickets at a time. Unused tickets are eligible for cleanup seven days after expiration.

## ALMOST-C multiplayer

Call `POST /v1/multiplayer/tickets` with the usual player bearer token and `{"difficulty":"medium","color":"green"}`. Difficulties are `easy`, `medium`, and `hard`. Colors are `green`, `fuchsia`, `cyan`, `amber`, and `white`. The server assigns a free color when the preferred color is taken.

A successful 201 response contains `{ "ticket": "race_<opaque value>", "room": "medium-<id>" }`. Open the reservation within 25 seconds. The credential expires after 90 seconds and can only open its assigned room. Put this credential in the PartySocket query. Send the player bearer token only in the authenticated HTTP request.

```js
const socket = new PartySocket({
  host: scoreApiOrigin,
  party: 'race-relay',
  room,
  query: { ticket },
});
```

The WebSocket route is `/parties/race-relay/{room}`. A race can contain two to five people. The room broadcasts updated `lobby` messages with `players`, `selfId`, `countdownAt`, and `now`. Each player has `id`, `name`, and `color`. Once enough players are connected, the room begins a short countdown. It sends `start` with the common `seed`, `startAt`, `players`, `selfId`, and `now` at least three seconds before starting. Times are epoch milliseconds.

After `startAt`, send a `state` message with `level` (1–10), `lap` (1–64), `course` (0–1,000), `x` (−8–8), `pace` (0–16), `route` (`null`, `wide`, or `fast`), and `status` (`running`, `paused`, or `finished`). Optional `protected` must be a boolean. Send `finished` only at the end of Level 10. The server relays up to eight snapshots per second per connection as `{ "type": "state", "player": { "id": "…", "name": "…", "color": "…", "level": 1, "lap": 1, "course": 10.2, "x": 0.3, "pace": 2.1, "route": null, "status": "running", "protected": false } }`. The racer identity comes from the authenticated reservation.

- `leave` contains the departed racer's `id`.
- `standings` contains finish entries with `id`, `name`, `color`, `place`, and `finishedAt`.
- `error` contains a `message`.
- An optional client `{ "type": "ping" }` receives `{ "type": "pong", "now": 1797120000000 }` subject to the same packet interval.

The lobby closes after two minutes if it cannot start. During a race, a racer who reconnects within 45 seconds keeps the same room and color. Request a fresh authenticated multiplayer ticket if the first credential expired. The server sends the same `start` data on reconnection. New entrants receive a different room once a match is locked. Live positions and finish order stay in multiplayer rooms. Submit ranked scores through `/v1/runs` as before.

### Shared clock and distance standings

Include `"rules":"distance-v1"` in the multiplayer ticket request for a timed distance race. Tickets, lobby and start messages echo this version. Rooms use `<difficulty>-distance-<uuid>`. Older clients omit the field and retain the original rooms, messages and receipt-based finish order. Both room types use the same account deletion, blocking and moderation controls.

Use the common `startAt` from the relay. The ten levels last 160, 168, 165, 174, 170, 178, 173, 180, 176 and 180 seconds. Each level begins automatically, including during a pause, lock or beam loss. A client can estimate its offset before the start with ping/pong round trips. The finish is tick 103440 at 60 ticks per second.

Distance rooms extend ordinary state messages with these fields.

| Field | Meaning |
|---|---|
| `stageTicks` | Elapsed ticks in the current level. At each boundary report tick zero of the next level. The final state is Level 10, tick 10800, status `finished`. |
| `trackSide` | 0 for floor, 1 for ceiling. Send the actual lateral coordinate in `x` from −2.5 through 2.5, and actual `pace` from 0 through 4.5. |
| `distance` | Cumulative distance driven since race start, sampled at the last whole multiple of 30 global ticks and rounded to three decimal places. Hold the value until the next sample. Rejoining, waiting or changing levels adds no distance. |

The relay checks timing, distance bounds, monotonicity and the maximum gain between samples. These checks constrain client-reported movement. They do not simulate the racing physics. Every connected player receives the same `distance-board` with a global `tick` and `standings` entries containing `id`, `place` and `distance`. Keep the previous complete board while waiting for a delayed sample. A silent player can be held at the last distance while the others continue. The final `standings` entries include total `distance`, ordered from highest to lowest with ties broken by ascending player ID. Receipt timestamps are informational.

## Rejections

Errors use `{"error":{"code":"invalid_score","message":"This result is outside the scoring rules for the board."}}`.

| Status | Meaning |
| --- | --- |
| 400 | Malformed request or invalid fields. |
| 401 | No active player matches the bearer token. |
| 403 | The browser origin is outside the configured allowlist. |
| 404 | Unknown route, inactive board, or ticket unavailable to this player. |
| 405 | The route uses another HTTP method. |
| 409 | The ticket already has a different result. |
| 410 | The unsubmitted ticket expired. |
| 413 | The body or evidence exceeds its size limit. |
| 415 | The request body needs `application/json`. |
| 422 | The score, duration, or scoring rate is outside the board's rules or server elapsed time. |
| 429 | Rate limited. Wait until the `Retry-After` delay elapses. |
| 500 / 503 | The API or a required binding is unavailable. Retry transient failures with backoff. |

Score acceptance requires an active profile, a ticket for that profile and board, and board limits on score and duration. Claimed active time can exceed server elapsed time by up to two seconds. Cloudflare's edge limiter applies per IP, per player for authenticated routes, and per endpoint. Edge rate limits are approximate per Cloudflare location. D1 atomically records one result per run and one ranked best per player and board. Client metrics and evidence remain untrusted. A modified client can still submit a plausible result after waiting; games that need verified competition need a game-specific replay verifier or authoritative simulation. [Cloudflare Workers rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)

## Register another game

Add a D1 migration that inserts a `games` row and `boards` rows, one for each scope you intend to rank. Slugs contain 1–48 lowercase ASCII letters, numbers, or internal hyphens. Set the duration range, ticket lifetime, score range, and maximum score per second using limits measured in the game.

```sql
INSERT INTO games (slug, display_name) VALUES ('example-game', 'Example Game');
INSERT INTO boards
  (game_slug, slug, display_name, min_duration_ms, max_duration_ms, ticket_ttl_ms,
   min_score, max_score, max_score_per_second)
VALUES
  ('example-game', 'overall', 'Complete game', 60000, 5400000, 7200000, 0, 900000, 800),
  ('example-game', 'level-1', 'Level 1', 5000, 600000, 1800000, 0, 100000, 800);
```

Allow a game website's HTTPS origin through the `ALLOWED_ORIGINS` Worker variable. It accepts a comma-separated list. Native clients generally send no browser origin. Set `boards.enabled` or `games.enabled` to 0 to take a board or game out of the public catalog. Setting `players.disabled` to 1 revokes the token and hides that player's public scores.
