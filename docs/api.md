# SUPERVOID.CODE Score API

The REST API accepts and returns JSON. Use HTTPS in release builds. The API stores submitted runs and publishes each player's best eligible result per game and board. Use `overall` for the whole game and a separate board for each level.

## Player identity

Create a player once with `POST /v1/players` and the body `{"display_name":"Neon Pilot"}`. Names use 2–24 characters, with letters, marks, numbers, internal spaces, and simple punctuation. Display names may repeat.

```json
{
  "player_token": "sv1_<secret>",
  "player": {
    "id": "435923aa-35d3-4f4a-aaff-37ae4a31522d",
    "display_name": "Neon Pilot"
  }
}
```

Save the returned token to private player settings. Send it as `Authorization: Bearer <player_token>` on authenticated requests. `GET /v1/me` validates an existing token and returns `{"player":{"id":"…","display_name":"…"}}`. Importing the same token into another device or SUPERVOID.CODE game restores the same identity. Treat it as a password. The API stores a SHA-256 token digest and cannot return a lost token. The player ID and display name are public in rankings.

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

Ranks are ordinal. Higher score wins, then lower active duration, earlier submission, and player ID. Concurrent improvements can move entries between pages.

## Record a run

1. Authenticate and call `POST /v1/runs` at the start of the attempt with `{"game":"almost-c","board":"level-1","client_version":"1.0.0"}`. A 201 response contains `run_id` (UUID), `seed` (unsigned 32-bit integer), `issued_at`, and `expires_at` (epoch milliseconds). Use the server seed for deterministic ranked courses where the game implements them.
2. Measure active play in the game. A game can keep distinct tickets open concurrently for an overall attempt and the current level.
3. Call `POST /v1/runs/{run_id}/finish` with integer `score` and `duration_ms`. Optional `evidence` is a JSON object of up to 4,096 encoded bytes. The entire request body has an 8,192-byte limit. Send game metrics only in evidence.
4. A 200 response contains `{"run_id":"…","accepted":true,"personal_best":true}`. An identical retry is safe, including after the ticket expires. Changing the accepted result returns 409. Hold the original result payload if retrying a request after a connection loss.

ALMOST-C ranks finished levels and a completed ten-level campaign. Its level boards accept active durations of 210 to 2,100 seconds and tickets remain open for up to 90 minutes. Its overall board accepts active durations of 2,100 to 14,400 seconds and tickets remain open for up to eight hours. Score ceilings and points-per-second bounds are set independently for each board from the bundled courses, soundtrack lengths, and RF combo progression. [ALMOST-C board rules](../migrations/0003_almost_c_score_bounds.sql)

Each player can have up to 32 unexpired, unsubmitted tickets at a time. Unused tickets are eligible for cleanup seven days after expiration.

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
