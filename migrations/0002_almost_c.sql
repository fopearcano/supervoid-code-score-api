INSERT INTO games (slug, display_name) VALUES ('almost-c', 'ALMOST-C');

INSERT INTO boards
  (game_slug, slug, display_name, min_duration_ms, max_duration_ms, ticket_ttl_ms, min_score, max_score, max_score_per_second)
VALUES
  ('almost-c', 'overall', 'Full campaign', 2100000, 14400000, 28800000, 1750, 800000, 400),
  ('almost-c', 'level-1', 'Level 1', 210000, 2100000, 5400000, 125, 100000, 400),
  ('almost-c', 'level-2', 'Level 2', 210000, 2100000, 5400000, 125, 100000, 400),
  ('almost-c', 'level-3', 'Level 3', 210000, 2100000, 5400000, 125, 100000, 400),
  ('almost-c', 'level-4', 'Level 4', 210000, 2100000, 5400000, 125, 100000, 400),
  ('almost-c', 'level-5', 'Level 5', 210000, 2100000, 5400000, 125, 100000, 400),
  ('almost-c', 'level-6', 'Level 6', 210000, 2100000, 5400000, 125, 100000, 400),
  ('almost-c', 'level-7', 'Level 7', 210000, 2100000, 5400000, 125, 100000, 400),
  ('almost-c', 'level-8', 'Level 8', 210000, 2100000, 5400000, 125, 100000, 400),
  ('almost-c', 'level-9', 'Level 9', 210000, 2100000, 5400000, 125, 100000, 400),
  ('almost-c', 'level-10', 'Level 10', 210000, 2100000, 5400000, 125, 100000, 400);
