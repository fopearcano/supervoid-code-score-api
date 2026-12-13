begin;

create table public.score_run_mirror (
  run_id uuid primary key,
  game_slug text not null check (game_slug ~ '^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$'),
  board_slug text not null check (board_slug ~ '^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$'),
  player_id uuid not null,
  display_name text not null check (char_length(display_name) between 2 and 24),
  score bigint not null check (score >= 0),
  duration_ms bigint not null check (duration_ms > 0),
  submitted_at bigint not null check (submitted_at > 0)
);

alter table public.score_run_mirror enable row level security;

revoke all on table public.score_run_mirror from public, anon, authenticated, service_role;
grant select, insert on table public.score_run_mirror to service_role;

notify pgrst, 'reload schema';

commit;
