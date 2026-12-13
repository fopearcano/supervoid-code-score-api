export const SUPABASE_MIRROR_CRON = '*/5 * * * *';

const BATCH_SIZE = 50;
const MAX_BATCHES = 8;
const REQUEST_TIMEOUT_MS = 5000;

export function supabaseProjectOrigin(value) {
  const project = typeof value === 'string' ? value.trim() : '';
  return /^https:\/\/[a-z0-9]+\.supabase\.co\/?$/i.test(project) ? new URL(project).origin : null;
}

export function isSupabaseSecretKey(value) {
  return typeof value === 'string' && /^sb_secret_[A-Za-z0-9_-]+$/.test(value.trim());
}

function mirrorDestination(env) {
  const project = env.SUPABASE_URL?.trim();
  const key = env.SUPABASE_SECRET_KEY?.trim();
  if (!project && !key) return null;
  if (!project || !isSupabaseSecretKey(key)) {
    throw new Error('Supabase mirror requires a project URL and server secret key.');
  }

  const origin = supabaseProjectOrigin(project);
  if (!origin) {
    throw new Error('Supabase mirror URL must be a hosted Supabase project origin.');
  }
  return { endpoint: new URL('/rest/v1/score_run_mirror?on_conflict=run_id', origin).href, key };
}

async function sendBatch(destination, rows, request) {
  let response;
  try {
    response = await request(destination.endpoint, {
      method: 'POST',
      headers: {
        apikey: destination.key,
        'Content-Type': 'application/json',
        Prefer: 'resolution=ignore-duplicates,return=minimal',
      },
      body: JSON.stringify(rows),
      // Check the 3xx response ourselves to keep the key on the configured host.
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // Transport errors can include request metadata. Keep it out of Worker logs.
    throw new Error('Supabase mirror request failed.');
  }
  if (response.body) await response.body.cancel().catch(() => {});
  if (!response.ok) throw new Error(`Supabase mirror returned HTTP ${response.status}.`);
}

export async function syncSupabaseMirror(env, request = fetch) {
  const destination = mirrorDestination(env);
  if (!destination) return;

  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const { results: rows } = await env.DB.prepare(
      'SELECT r.id AS run_id, r.game_slug, r.board_slug, r.player_id, p.display_name, ' +
      'r.score, r.duration_ms, r.submitted_at FROM runs r JOIN players p ON p.id = r.player_id ' +
      'WHERE r.submitted_at IS NOT NULL AND r.supabase_mirrored_at IS NULL ' +
      'ORDER BY r.submitted_at ASC, r.id ASC LIMIT ?'
    ).bind(BATCH_SIZE).all();
    if (rows.length === 0) return;
    await sendBatch(destination, rows, request);

    // The remote primary key makes concurrent delivery and a retry after a failed D1 update safe.
    const ids = rows.map(row => row.run_id);
    const placeholders = ids.map(() => '?').join(', ');
    await env.DB.prepare(
      'UPDATE runs SET supabase_mirrored_at = max(?, submitted_at) ' +
      `WHERE id IN (${placeholders}) AND submitted_at IS NOT NULL AND supabase_mirrored_at IS NULL`
    ).bind(Date.now(), ...ids).run();
    if (rows.length < BATCH_SIZE) return;
  }
}
