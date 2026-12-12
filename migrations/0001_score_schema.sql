CREATE TABLE players (
  id TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))
) STRICT;

CREATE TABLE games (
  slug TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
) STRICT;

CREATE TABLE boards (
  game_slug TEXT NOT NULL REFERENCES games(slug),
  slug TEXT NOT NULL,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  min_duration_ms INTEGER NOT NULL CHECK (min_duration_ms > 0),
  max_duration_ms INTEGER NOT NULL CHECK (max_duration_ms >= min_duration_ms),
  ticket_ttl_ms INTEGER NOT NULL CHECK (ticket_ttl_ms >= max_duration_ms),
  min_score INTEGER NOT NULL DEFAULT 0 CHECK (min_score >= 0),
  max_score INTEGER NOT NULL CHECK (max_score >= min_score),
  max_score_per_second INTEGER NOT NULL CHECK (max_score_per_second > 0),
  PRIMARY KEY (game_slug, slug)
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY NOT NULL,
  game_slug TEXT NOT NULL,
  board_slug TEXT NOT NULL,
  player_id TEXT NOT NULL REFERENCES players(id),
  client_version TEXT NOT NULL,
  seed INTEGER NOT NULL CHECK (seed BETWEEN 0 AND 4294967295),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  submitted_at INTEGER,
  score INTEGER CHECK (score >= 0),
  duration_ms INTEGER CHECK (duration_ms > 0),
  evidence TEXT,
  submission_hash TEXT,
  personal_best INTEGER CHECK (personal_best IN (0, 1)),
  FOREIGN KEY (game_slug, board_slug) REFERENCES boards(game_slug, slug),
  CHECK (
    (submitted_at IS NULL AND score IS NULL AND duration_ms IS NULL AND
      evidence IS NULL AND submission_hash IS NULL AND personal_best IS NULL)
    OR
    (submitted_at IS NOT NULL AND submitted_at BETWEEN issued_at AND expires_at AND score IS NOT NULL AND duration_ms IS NOT NULL AND
      submission_hash IS NOT NULL AND personal_best IS NOT NULL)
  )
) STRICT;

CREATE INDEX runs_expiration ON runs(expires_at) WHERE submitted_at IS NULL;
CREATE INDEX runs_active_by_player ON runs(player_id, expires_at) WHERE submitted_at IS NULL;

CREATE TABLE best_scores (
  game_slug TEXT NOT NULL,
  board_slug TEXT NOT NULL,
  player_id TEXT NOT NULL REFERENCES players(id),
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
  score INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  submitted_at INTEGER NOT NULL,
  PRIMARY KEY (game_slug, board_slug, player_id),
  FOREIGN KEY (game_slug, board_slug) REFERENCES boards(game_slug, slug)
) STRICT;

CREATE INDEX best_scores_ranking
  ON best_scores(game_slug, board_slug, score DESC, duration_ms, submitted_at, player_id);

CREATE TRIGGER record_personal_best
AFTER UPDATE OF submitted_at ON runs
WHEN OLD.submitted_at IS NULL AND NEW.submitted_at IS NOT NULL AND NEW.personal_best = 1
BEGIN
  INSERT INTO best_scores (game_slug, board_slug, player_id, run_id, score, duration_ms, submitted_at)
  VALUES (NEW.game_slug, NEW.board_slug, NEW.player_id, NEW.id, NEW.score, NEW.duration_ms, NEW.submitted_at)
  ON CONFLICT (game_slug, board_slug, player_id) DO UPDATE SET
    run_id = excluded.run_id,
    score = excluded.score,
    duration_ms = excluded.duration_ms,
    submitted_at = excluded.submitted_at
  WHERE excluded.score > best_scores.score OR
    (excluded.score = best_scores.score AND excluded.duration_ms < best_scores.duration_ms);
END;
