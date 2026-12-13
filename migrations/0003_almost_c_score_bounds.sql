-- Bound the soundtrack-length ALMOST-C campaign using each sector's pace cap,
-- authored RF gates, and valid song plans. RF combos carry across laps and
-- level transfers. A level retry restores the score and combo at level entry.
-- Allow headroom above the bounds for RF, gate bonuses, and LHC collisions.
WITH score_limits (board_slug, max_score, max_score_per_second) AS (
  VALUES
    ('overall', 33000000, 11000),
    ('level-1', 205000, 750),
    ('level-2', 825000, 2500),
    ('level-3', 1275000, 4200),
    ('level-4', 1500000, 6200),
    ('level-5', 2750000, 8300),
    ('level-6', 3675000, 11100),
    ('level-7', 4650000, 14000),
    ('level-8', 5650000, 17000),
    ('level-9', 5350000, 16400),
    ('level-10', 8500000, 26000)
)
UPDATE boards
SET (max_score, max_score_per_second) = (
  SELECT max_score, max_score_per_second
  FROM score_limits
  WHERE board_slug = boards.slug
)
WHERE game_slug = 'almost-c'
  AND slug IN (SELECT board_slug FROM score_limits);
