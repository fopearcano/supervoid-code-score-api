# SUPERVOID.CODE Score API

A shared score service for SUPERVOID.CODE games. A Cloudflare Worker serves the versioned REST API and a D1 database stores player identities, ranked runs, and personal bests. ALMOST-C is the first game in the catalog.

## What it records

- One pseudonymous player identity works across games. The client keeps a private recovery key, while D1 stores only its hash.
- Every game can define an overall board and as many level or mode boards as it needs. Each board ranks one personal best per player by score, then by shorter duration, then by the earlier submission.
- A ranked attempt starts with a server-issued, player-bound, expiring run ticket. The server checks its lifetime, elapsed time, and the board’s score limits before recording a result. An identical retry returns the saved result.
- The public leaderboard returns display names, player IDs, scores, and times. Optional evidence is stored with the submission and excluded from public responses.

These controls provide plausibility checks for client-side games. Scores do not carry a server replay or simulation guarantee.

## Run locally

Use Node.js 24 or newer.

```sh
npm ci
npm run db:local
npm run dev
```

The local API listens on `http://127.0.0.1:8787`. Local writes use Wrangler’s SQLite-backed D1 state. The independent Worker smoke test provisions its own temporary database.

```sh
npm test
npm run test:worker
npm run build
```

## Integrate a game

Use the [REST contract](docs/api.md) or install the [Godot 4 SDK](sdk/godot/README.md). To register another title, add a numbered D1 migration with a `games` row and its `boards` rows. Define attainable score and timing limits from that game’s rules. A board such as `overall` can accept completed campaigns and `level-1` can accept completed attempts of the first level.

Start a ticket when ranked play begins. Finish only the matching ticket and submit the same payload if the network fails after submission. Keep historical offline highscores local since they were earned without server-issued tickets.

## Deploy

The [Cloudflare and GitHub setup](docs/deployment.md) covers the production D1 database, deploy credential, migrations, and the first publish. Pushes to `main` verify and deploy once the production environment is configured.

The [optional Supabase mirror](docs/supabase-mirror.md) keeps a second copy of accepted scores. Rankings and player identity are served by the Score API and D1. Score submissions can finish while the mirror retries after a connection problem.
