// Owner-local tool. Never run this script in a public CI job: report contents
// include player identifiers and potentially objectionable display names.
import { pathToFileURL } from 'node:url';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ACTIONS = new Set(['dismiss', 'hide-name', 'suspend']);

export function moderationReviewQueries(action, id, now = Date.now()) {
  if (!ACTIONS.has(action) || !UUID.test(id ?? '')) {
    throw new Error('Choose dismiss, hide-name or suspend and the exact pending report UUID.');
  }
  const pendingTarget = "SELECT target_id FROM moderation_reports WHERE id = ? AND status = 'pending'";
  const queries = [];
  if (action !== 'dismiss') {
    const column = action === 'hide-name' ? 'name_hidden' : 'disabled';
    queries.push({
      sql: `UPDATE players SET ${column} = 1 WHERE id IN (${pendingTarget}) AND NOT EXISTS ` +
        '(SELECT 1 FROM account_deletion_requests WHERE player_id = players.id)',
      params: [id],
    }, {
      sql: 'INSERT INTO moderation_session_cleanup (player_id, requested_at) SELECT r.target_id, ? ' +
        "FROM moderation_reports r JOIN players p ON p.id = r.target_id WHERE r.id = ? AND r.status = 'pending' " +
        'AND NOT EXISTS (SELECT 1 FROM account_deletion_requests WHERE player_id = p.id) ' +
        'ON CONFLICT(player_id) DO UPDATE SET requested_at = max(moderation_session_cleanup.requested_at, excluded.requested_at)',
      params: [String(now), id],
    });
  }
  queries.push({
    sql: "UPDATE moderation_reports SET status = ?, reviewed_at = ? WHERE id = ? AND status = 'pending' RETURNING id, status",
    params: [action === 'dismiss' ? 'dismissed' : 'upheld', String(now), id],
  });
  return queries;
}

async function main() {
  const [action = 'list', id, ...extra] = process.argv.slice(2);
  if (extra.length || (action === 'list' && id !== undefined) ||
      (action !== 'list' && (!ACTIONS.has(action) || !UUID.test(id ?? '')))) {
    throw new Error('Usage: node scripts/moderate.mjs list | dismiss REPORT_UUID | hide-name REPORT_UUID | suspend REPORT_UUID');
  }
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID?.trim();
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!/^[a-f0-9]{32}$/i.test(accountId ?? '') || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(databaseId ?? '') || !token) {
    throw new Error('Configure the existing Cloudflare account ID, D1 database ID and API token in the local environment.');
  }
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  const list = { sql: 'SELECT r.id AS report_id, r.target_id AS player_id, p.display_name AS reported_name, ' +
    'r.reason, r.created_at FROM moderation_reports r JOIN players p ON p.id = r.target_id ' +
    "WHERE r.status = 'pending' ORDER BY r.created_at, r.id LIMIT 100", params: [] };
  const body = action === 'list' ? list : { batch: moderationReviewQueries(action, id) };
  let response;
  try {
    response = await fetch(endpoint, { method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  } catch { throw new Error('Cloudflare D1 query could not be completed.'); }
  if (!response.ok) throw new Error(`Cloudflare D1 query failed (HTTP ${response.status}).`);
  const data = await response.json();
  if (!data.success || !Array.isArray(data.result) || data.result.some(result => !result.success)) {
    throw new Error('Cloudflare D1 did not confirm the requested moderation query.');
  }
  const rows = data.result.at(-1)?.results ?? [];
  if (action !== 'list' && rows.length !== 1) throw new Error('That report is unavailable or has already been reviewed.');
  // JSON safely escapes control characters. Keep this output local and private.
  console.log(JSON.stringify(rows, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof SyntaxError ? 'Cloudflare D1 returned an invalid response.' : error.message);
    process.exitCode = 1;
  });
}
