-- Bounds match the active race clocks in the shorter ALMOST-C campaign.
-- Older builds can still finish using their original longer durations.
WITH race_clocks (board_slug, seconds) AS (
  VALUES ('level-1', 160), ('level-2', 168), ('level-3', 165), ('level-4', 174),
    ('level-5', 170), ('level-6', 178), ('level-7', 173), ('level-8', 180),
    ('level-9', 176), ('level-10', 180)
), minimum_times (board_slug, milliseconds) AS (
  SELECT board_slug, seconds * 1000 FROM race_clocks
  UNION ALL
  SELECT 'overall', SUM(seconds) * 1000 FROM race_clocks
)
UPDATE boards
SET min_duration_ms = (
  SELECT milliseconds FROM minimum_times WHERE board_slug = boards.slug
)
WHERE game_slug = 'almost-c'
  AND slug IN (SELECT board_slug FROM minimum_times);
