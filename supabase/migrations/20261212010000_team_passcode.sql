-- Short human-friendly Team ID (team_code) and one-time regeneratable passcode per team.

alter table public.teams
  add column if not exists team_code text unique,
  add column if not exists passcode text,
  add column if not exists passcode_created_at timestamptz,
  add column if not exists passcode_used_at timestamptz;

-- Backfill team_code for any existing teams without one.
update public.teams
set team_code = 'TM-' || upper(substr(replace(id::text, '-', ''), 1, 6))
where team_code is null;

alter table public.teams
  alter column team_code set not null;

create unique index if not exists idx_teams_team_code on public.teams (upper(team_code));
