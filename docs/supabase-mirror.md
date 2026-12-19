# Optional Supabase score mirror

The Worker validates and saves scores in D1 and serves live leaderboards from D1. When enabled, the Worker also sends accepted runs to an Supabase table (insert-only for normal mirroring, with a restricted authenticated erasure function). The copy contains the run and player IDs, public display name, game and board, score, duration, and submission time. Player credentials and validation evidence stay in the primary system.

The mirror runs every five minutes and copies up to 400 accepted runs per invocation, including runs saved before the mirror was enabled. If Supabase is unavailable, the D1 write still completes, the leaderboard stays available, and pending copies retry later. The Supabase table uses the run ID as its primary key so retries retain one row per run.

## Set up the second copy

1. Create a dedicated Supabase project with the Data API enabled and the `public` schema exposed.
2. Run the [mirror migration](../supabase/migrations/20261213000000_score_run_mirror.sql), then the [account erasure migration](../supabase/migrations/20261219000000_account_deletion.sql) in the Supabase SQL Editor. They enable row-level security, grant the server role read and insert access, and install a restricted erasure RPC and anti-resurrection guard. Apply the erasure migration before deploying a Worker that accepts account deletion. [Supabase Data API permissions](https://supabase.com/docs/guides/api/securing-your-api)
3. Copy the Project URL from the Supabase **Connect** dialog. In [GitHub → Settings → Environments → production](https://github.com/fopearcano/supervoid-code-score-api/settings/environments), add `SUPABASE_URL` as an environment variable. Use the HTTPS project origin, such as `https://your-project.supabase.co`, with no path.
4. In the Supabase project’s **Settings → API Keys**, create a secret key. Save it directly in the same GitHub environment as the secret `SUPABASE_SECRET_KEY`. Use a key that begins with `sb_secret_`. The key stays on the server and grants elevated access to the project. [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys)
5. Run the [Score API workflow](https://github.com/fopearcano/supervoid-code-score-api/actions/workflows/score-api.yml) from `main`. The live Worker keeps serving the same API URL and player keys.

## Verify the mirror

After the scheduled copy runs, use the Supabase SQL Editor to check for accepted scores.

```sql
select run_id, game_slug, board_slug, display_name, score, duration_ms, submitted_at
from public.score_run_mirror
order by submitted_at desc
limit 20;
```

`submitted_at` is a Unix timestamp in milliseconds. Use a game and board to compare the copied scores against the public Score API.

The configured mirror must remain reachable for account erasure, even if copying is paused operationally. Do not remove its configuration or switch to another project while the old project still retains player data. If a mirror is decommissioned, erase or otherwise handle its retained data and pending deletion requests as part of the migration. The erasure RPC deletes that player's mirror rows transactionally and blocks late writes using a hash-only guard. Raw player IDs, display names and scores are removed from the mirror.
