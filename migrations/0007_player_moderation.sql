-- Existing identities and scores remain intact. Public names are withheld
-- until the current terms have been accepted and the name passes validation.
ALTER TABLE players ADD COLUMN terms_version TEXT;
ALTER TABLE players ADD COLUMN terms_accepted_at INTEGER;
ALTER TABLE players ADD COLUMN name_hidden INTEGER NOT NULL DEFAULT 0 CHECK (name_hidden IN (0, 1));

CREATE TABLE player_blocks (
  blocker_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  CHECK (blocker_id <> blocked_id),
  PRIMARY KEY (blocker_id, blocked_id)
) STRICT;
CREATE INDEX player_blocks_target ON player_blocks(blocked_id, blocker_id);

CREATE TABLE moderation_reports (
  id TEXT PRIMARY KEY NOT NULL,
  reporter_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('offensive_name', 'harassment', 'cheating', 'other')),
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dismissed', 'upheld')),
  reviewed_at INTEGER,
  CHECK (reporter_id <> target_id),
  UNIQUE (reporter_id, target_id, reason)
) STRICT;
CREATE INDEX moderation_reports_queue ON moderation_reports(status, created_at);
CREATE INDEX moderation_reports_target ON moderation_reports(target_id, status, reason);
CREATE INDEX moderation_reports_reporter_time ON moderation_reports(reporter_id, created_at);

-- A report, block or moderation decision can end an affected relay session.
-- Persist that work first so a transient relay failure cannot lose it.
CREATE TABLE moderation_session_cleanup (
  player_id TEXT PRIMARY KEY NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  requested_at INTEGER NOT NULL
) STRICT;
