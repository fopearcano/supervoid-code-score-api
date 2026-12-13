ALTER TABLE runs ADD COLUMN supabase_mirrored_at INTEGER
  CHECK (supabase_mirrored_at IS NULL OR
    (submitted_at IS NOT NULL AND supabase_mirrored_at >= submitted_at));

CREATE INDEX runs_waiting_for_supabase ON runs(submitted_at, id)
  WHERE submitted_at IS NOT NULL AND supabase_mirrored_at IS NULL;
