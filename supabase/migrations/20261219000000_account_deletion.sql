begin;

-- Serialize a player's mirror writes against deletion, including batches that
-- were already read from D1 before an erasure request. No raw UUID, name, or
-- score is retained in this guard table after deletion.
create table public.score_player_mirror_guard (
  fingerprint bytea primary key,
  erased boolean not null
);
alter table public.score_player_mirror_guard enable row level security;
revoke all on table public.score_player_mirror_guard from public, anon, authenticated, service_role;

create function public.guard_score_mirror_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  is_erased boolean;
begin
  insert into public.score_player_mirror_guard as guard (fingerprint, erased)
    values (pg_catalog.sha256(pg_catalog.convert_to(new.player_id::text, 'UTF8')), false)
    on conflict (fingerprint) do update set erased = guard.erased
    returning erased into is_erased;
  if is_erased then return null; end if;
  return new;
end;
$$;
revoke all on function public.guard_score_mirror_insert() from public, anon, authenticated, service_role;

create trigger guard_score_mirror_insert
before insert on public.score_run_mirror
for each row execute function public.guard_score_mirror_insert();

create index score_run_mirror_by_player on public.score_run_mirror(player_id);

-- Both operations take the same guard-row lock; even an already in-flight
-- mirror transaction either commits before this deletion, or skips the erased
-- player's rows afterwards. The API cannot directly delete arbitrary mirrors.
create function public.delete_score_player(target_player_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.score_player_mirror_guard (fingerprint, erased)
    values (pg_catalog.sha256(pg_catalog.convert_to(target_player_id::text, 'UTF8')), true)
    on conflict (fingerprint) do update set erased = true;
  delete from public.score_run_mirror where player_id = target_player_id;
  return true;
end;
$$;
revoke all on function public.delete_score_player(uuid) from public, anon, authenticated, service_role;
grant execute on function public.delete_score_player(uuid) to service_role;

notify pgrst, 'reload schema';
commit;
