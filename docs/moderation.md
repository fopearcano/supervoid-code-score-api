# ALMOST-C moderation

The shared Score API now records acceptance of Terms of Use version `2026-12-19`. The current Android app asks players to accept these terms before choosing a custom public name, racing online or reporting or blocking another player. Existing identities and scores remain linked to the same player key. Older apps can still race using a generated Proton alias. An existing nickname returns after the owner accepts the current terms when the name passes the moderation filter and has no moderation restrictions.

The name filter normalizes Latin letters and common character substitutions, restricts formatting and links and rejects obvious offensive terms and impersonation. It is a first-line filter. It is not a substitute for human review, particularly for contextual names and other languages.

An offensive-name report immediately replaces the reported name with a generated alias pending review. It does not suspend the player or remove their scores. Reports are tied to the reporter, target and category, deduplicated and limited to five new reports per account per 24 hours. Every accepted report enters the review queue. Reporting and blocking are separate actions.

Blocking persists on the account. The two players no longer see each other on signed-in rankings or enter the same multiplayer room, in either direction. A block ends the blocker's current multiplayer session if one exists. Reports of offensive names also end the affected multiplayer session to prevent stale names from remaining in a live lobby. Session cleanup is tracked in D1, retried if the relay is unavailable and completed by the scheduled Worker. Account deletion removes associated reports, blocks and pending moderation cleanup.

## Review reports privately

SUPERVOID.CODE must regularly review the pending report queue and take appropriate action. Review abusive names and suspicious behavior promptly. The report itself is an allegation, not proof; do not suspend a player solely because another player reports them. A report contains a category and account identifiers, not a private message or player key.

Use the authenticated Cloudflare D1 console for the existing Score database or the local owner CLI below. The repository is public. Do not copy player names, report IDs, row data or credentials into public GitHub Actions logs, issues or commits.

### Local owner CLI

Configure `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID` and an authorized `CLOUDFLARE_API_TOKEN` in the local environment using your secure credential storage. The existing token works only if it can query the production D1 database. Use D1 Read for listing and D1 Write for review actions. Never paste the token or queries containing private player information into public workflow inputs. Run these commands from the Score API repository on your own computer:

```powershell
node scripts/moderate.mjs list
node scripts/moderate.mjs dismiss REPORT_UUID
node scripts/moderate.mjs hide-name REPORT_UUID
node scripts/moderate.mjs suspend REPORT_UUID
```

Replace `REPORT_UUID` with the exact report ID from the private queue. `list` lists up to 100 pending reports, oldest first. Results stay in the local terminal. The review commands use parameterized SQL, accept only valid report UUIDs, affect only the targeted pending report/account and cannot delete scores or accounts.

- `dismiss` resolves a report that did not warrant action. If no other offensive-name reports remain pending and the name has not been independently hidden, an approved nickname returns.
- `hide-name` upholds a report and hides the nickname while retaining the account and scores. The account receives a generated public alias.
- `suspend` upholds a serious report and disables the player's online account. This is a discretionary moderator action, not an automatic punishment. Offline saves stay on their device. The owner can still request account deletion using their key.

For upheld reports, the CLI queues active relay cleanup. The existing score-mirror cron runs every five minutes in production when the Supabase mirror is configured. The scheduled Worker completes queued session cleanup. Pending cleanup prevents matchmaking and reconnect until complete.

Should a reviewed nickname need to be restored after manual hiding, the operator can clear `name_hidden` for the exact player using the private D1 console; the name filter and any open offensive-name reports still apply. Never re-enable an account that has an account-deletion request.

### Owner dashboard alternative

Open the existing score database in the Cloudflare dashboard, then D1 Console. To see the pending queue without showing private keys or reporter IDs:

```sql
SELECT r.id AS report_id, r.target_id AS player_id,
       p.display_name AS reported_name, r.reason, r.created_at
FROM moderation_reports r JOIN players p ON p.id = r.target_id
WHERE r.status = 'pending'
ORDER BY r.created_at, r.id LIMIT 100;
```

Replace the placeholder below with the exact pending report UUID after review:

```sql
UPDATE moderation_reports
SET status = 'dismissed', reviewed_at = unixepoch('now') * 1000
WHERE id = 'REPORT_UUID' AND status = 'pending';
```

For a confirmed name violation, prefer the local CLI because it records the decision and session cleanup in a single D1 batch. The equivalent D1 console statements are below. Replace every occurrence of `REPORT_UUID` with the same exact pending report UUID. For a serious, reviewed account violation that warrants suspension, use `SET disabled = 1` instead of `SET name_hidden = 1` in the first statement.

```sql
UPDATE players
SET name_hidden = 1
WHERE id IN (SELECT target_id FROM moderation_reports
             WHERE id = 'REPORT_UUID' AND status = 'pending')
  AND NOT EXISTS (SELECT 1 FROM account_deletion_requests WHERE player_id = players.id);

INSERT INTO moderation_session_cleanup (player_id, requested_at)
SELECT target_id, unixepoch('now') * 1000 FROM moderation_reports
WHERE id = 'REPORT_UUID' AND status = 'pending'
  AND NOT EXISTS (SELECT 1 FROM account_deletion_requests WHERE player_id = target_id)
ON CONFLICT(player_id) DO UPDATE SET requested_at = max(moderation_session_cleanup.requested_at, excluded.requested_at);

UPDATE moderation_reports
SET status = 'upheld', reviewed_at = unixepoch('now') * 1000
WHERE id = 'REPORT_UUID' AND status = 'pending';
```

The public Worker has no moderation administration endpoint.

Cloudflare documentation on [querying D1](https://developers.cloudflare.com/d1/best-practices/query-d1/) and [the query API](https://developers.cloudflare.com/api/d1/methods/query/) describes the owner-authenticated interfaces used by this tool.
