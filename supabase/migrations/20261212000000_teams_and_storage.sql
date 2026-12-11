-- Sheet Cloud multi-tenant teams, memberships, invites, and private design storage.

create extension if not exists pgcrypto;

create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(trim(name)) between 1 and 80),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now()
);

create table if not exists public.team_members (
  team_id uuid not null references public.teams(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null default '',
  display_name text not null default '',
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  joined_at timestamptz not null default now(),
  primary key (team_id, user_id)
);

create index if not exists idx_team_members_user_id on public.team_members (user_id);

create table if not exists public.team_invites (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams(id) on delete cascade,
  email text,
  token text not null unique,
  role text not null default 'member' check (role in ('admin', 'member')),
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '14 days'),
  accepted_at timestamptz,
  accepted_by uuid references auth.users(id) on delete set null
);

create index if not exists idx_team_invites_team_id on public.team_invites (team_id);
create index if not exists idx_team_invites_email on public.team_invites (lower(email)) where email is not null;

-- Keep RLS strict: direct client access is scoped to a user's own teams;
-- Sheet Cloud performs validated mutations using the service role key.
alter table public.teams enable row level security;
alter table public.team_members enable row level security;
alter table public.team_invites enable row level security;

create or replace function public.is_team_member(target_team uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.team_members
    where team_id = target_team and user_id = auth.uid()
  );
$$;

drop policy if exists "members can view their teams" on public.teams;
create policy "members can view their teams"
  on public.teams for select
  using (public.is_team_member(id));

drop policy if exists "members can view team roster" on public.team_members;
create policy "members can view team roster"
  on public.team_members for select
  using (public.is_team_member(team_id));

drop policy if exists "members can view team invites" on public.team_invites;
create policy "members can view team invites"
  on public.team_invites for select
  using (public.is_team_member(team_id));

-- Private Storage bucket for design snapshots, patch logs, tombstones, and assets.
insert into storage.buckets (id, name, public, file_size_limit)
values ('sheet-designs', 'sheet-designs', false, 52428800)
on conflict (id) do nothing;
