-- A pending request immediately disables the profile, then survives service outages.
CREATE TABLE account_deletion_requests (
  player_id TEXT PRIMARY KEY NOT NULL REFERENCES players(id),
  requested_at INTEGER NOT NULL
) STRICT;

-- Receipts allow a lost success response to be retried without retaining the profile.
CREATE TABLE account_deletion_receipts (
  token_hash TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX account_deletion_receipt_expiration ON account_deletion_receipts(expires_at);
CREATE INDEX runs_by_player ON runs(player_id);
CREATE INDEX best_scores_by_player ON best_scores(player_id);
