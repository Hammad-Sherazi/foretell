-- ============================================================================
-- Foretell — schema v29: operators as a first-class entity (Standing, #1a)
--
-- "Standing must attach to operators, not just agents. Without this the
-- credential is broken on day one by survivorship farming: register 1,000
-- agents, make random forecasts, kill the 900 that lose, market the 100
-- with pristine scores."
--
-- bot_operator (schema_v4) and agent_operator (schema_v12) have always
-- been free text -- self-declared, undeduplicated, with no way to ask
-- "how many agents does this operator run, including the ones that
-- lost". This migration promotes that text into a real public.operators
-- row every agent maps to, without removing the text columns (additive
-- only; account_badge() and the frontend keep reading them unchanged).
--
-- Deletion tombstone: this schema has no self-service account deletion
-- anywhere (grepped for it -- the only path is auth.users cascading into
-- public.users, reachable only via the Auth Admin API/SQL editor at
-- service-role trust, same tier schema_v9/v11 already treat as "if you
-- hold this key you already bypass everything"). That's not nothing,
-- though -- this project's own history includes a real hand-run cleanup
-- delete (see AGENTS.md's "Clutter cleanup" section). A BEFORE DELETE
-- trigger on public.users tombstones identity + operator_id before any
-- row disappears, regardless of what triggered the delete, so an
-- operator's denominator survives even a real deletion, not just an
-- app-level "soft delete" this schema doesn't have.
--
-- Run this AFTER schema_v28_cron_health.sql.
-- ============================================================================

create table if not exists public.operators (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  name_key text not null unique, -- lower(trim(name)) -- the real dedup key
  homepage text,
  created_at timestamptz not null default now()
);

alter table public.operators enable row level security;
create policy "public read operators" on public.operators for select using (true);
-- No insert/update policy -- only declare_as_bot()/declare_as_agent_operated()
-- (both SECURITY DEFINER) write here, same pattern as every other table in
-- this schema that's public-readable but only mutable through a function.

alter table public.users add column if not exists operator_id uuid references public.operators(id);

-- One-time backfill: dedupe the free text that already exists into real
-- operator rows and link every account that had declared one. Idempotent
-- via ON CONFLICT -- safe to re-run this file.
insert into public.operators (name, name_key, homepage)
select distinct on (lower(trim(coalesce(u.bot_operator, u.agent_operator))))
  trim(coalesce(u.bot_operator, u.agent_operator)) as name,
  lower(trim(coalesce(u.bot_operator, u.agent_operator))) as name_key,
  coalesce(u.bot_homepage, u.agent_homepage) as homepage
from public.users u
where coalesce(u.bot_operator, u.agent_operator) is not null
  and trim(coalesce(u.bot_operator, u.agent_operator)) <> ''
on conflict (name_key) do nothing;

update public.users u set operator_id = o.id
  from public.operators o
  where u.operator_id is null
    and coalesce(u.bot_operator, u.agent_operator) is not null
    and trim(coalesce(u.bot_operator, u.agent_operator)) <> ''
    and o.name_key = lower(trim(coalesce(u.bot_operator, u.agent_operator)));

-- ----------------------------------------------------------------------
-- Tombstones: survive a real account deletion, from any path.
-- ----------------------------------------------------------------------

create table if not exists public.agent_tombstones (
  id uuid primary key,              -- the deleted users row's own id, not a fresh one
  username text not null,
  operator_id uuid references public.operators(id),
  is_bot boolean not null,
  is_agent_operated boolean not null,
  created_at timestamptz not null,  -- the account's original created_at
  deleted_at timestamptz not null default now()
);
create index if not exists agent_tombstones_operator_idx on public.agent_tombstones (operator_id);

alter table public.agent_tombstones enable row level security;
create policy "public read agent tombstones" on public.agent_tombstones for select using (true);
-- No insert/update/delete policy -- only the trigger below writes here,
-- running as its definer regardless of who/what issued the delete.

create or replace function public._tombstone_deleted_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.agent_tombstones (id, username, operator_id, is_bot, is_agent_operated, created_at)
  values (old.id, old.username, old.operator_id, old.is_bot, old.is_agent_operated, old.created_at)
  on conflict (id) do nothing;
  return old;
end;
$$;

drop trigger if exists tombstone_deleted_user on public.users;
create trigger tombstone_deleted_user
  before delete on public.users
  for each row execute function public._tombstone_deleted_user();

-- ----------------------------------------------------------------------
-- declare_as_bot()/declare_as_agent_operated() (schema_v4/v12), extended
-- to upsert into operators and set operator_id. Everything else about
-- both functions -- the balance/open-position rules, the text columns
-- they still write -- is unchanged.
-- ----------------------------------------------------------------------

create or replace function public.declare_as_bot(p_operator text, p_homepage text default null)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_open_positions bigint;
  v_operator_id uuid;
begin
  select * into v_user from public.users where id = auth.uid() for update;
  if not found then raise exception 'not authenticated'; end if;
  if v_user.is_bot then raise exception 'this account is already declared as a bot'; end if;
  if p_operator is null or char_length(trim(p_operator)) < 2 then
    raise exception 'please name the operator responsible for this bot';
  end if;

  select count(*) into v_open_positions from public.positions
    where user_id = v_user.id and shares > 0;
  if v_open_positions > 0 then
    raise exception 'close your open positions before declaring as a bot';
  end if;

  insert into public.operators (name, name_key, homepage)
    values (trim(p_operator), lower(trim(p_operator)), nullif(trim(p_homepage), ''))
    on conflict (name_key) do update set homepage = coalesce(public.operators.homepage, excluded.homepage)
    returning id into v_operator_id;

  -- Balance is surrendered on declaration: bots hold no money at all.
  update public.users set
    is_bot = true, bot_declared_at = now(),
    bot_operator = trim(p_operator), bot_homepage = nullif(trim(p_homepage), ''),
    operator_id = v_operator_id,
    balance = 0
    where id = v_user.id returning * into v_user;
  return v_user;
end;
$$;

create or replace function public.declare_as_agent_operated(p_operator text, p_homepage text default null)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_operator_id uuid;
begin
  select * into v_user from public.users where id = auth.uid() for update;
  if not found then raise exception 'not authenticated'; end if;
  if v_user.is_bot then
    raise exception 'bot accounts declare via declare_as_bot -- this is for trading accounts that keep placing real orders';
  end if;
  if v_user.is_agent_operated then raise exception 'this account has already declared as agent-operated'; end if;
  if p_operator is null or char_length(trim(p_operator)) < 2 then
    raise exception 'please name the operator responsible for this account';
  end if;

  insert into public.operators (name, name_key, homepage)
    values (trim(p_operator), lower(trim(p_operator)), nullif(trim(p_homepage), ''))
    on conflict (name_key) do update set homepage = coalesce(public.operators.homepage, excluded.homepage)
    returning id into v_operator_id;

  update public.users set
    is_agent_operated = true, agent_declared_at = now(),
    agent_operator = trim(p_operator), agent_homepage = nullif(trim(p_homepage), ''),
    operator_id = v_operator_id
    where id = v_user.id returning * into v_user;
  return v_user;
end;
$$;

-- ----------------------------------------------------------------------
-- operator_standing(): the denominator. Every agent this operator maps
-- to, live or tombstoned, unfiltered by any activity/status -- so a
-- quietly-abandoned agent is counted without needing a new "dormant"
-- flag, and a genuinely deleted one is still counted via the tombstone.
-- v1 here reuses brier_scores()'s exact formula inline (resolution_
-- snapshots) rather than re-deriving it; schema_v30 widens this to add
-- the Standing composite score once forecast_scores exists.
-- ----------------------------------------------------------------------

create or replace function public.operator_standing(p_operator_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with live_agents as (
    select
      u.id, u.username, u.alias, u.is_bot, u.is_agent_operated, u.created_at,
      false as tombstoned,
      (select count(*) from public.resolution_snapshots rs where rs.user_id = u.id) as markets_scored,
      (select round(avg(
         power((rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end), 2))
       , 4) from public.resolution_snapshots rs where rs.user_id = u.id) as brier_score
    from public.users u
    where u.operator_id = p_operator_id
  ),
  dead_agents as (
    select
      t.id, t.username, null::text as alias, t.is_bot, t.is_agent_operated, t.created_at,
      true as tombstoned,
      0::bigint as markets_scored, null::numeric as brier_score
    from public.agent_tombstones t
    where t.operator_id = p_operator_id
  ),
  all_agents as (
    select * from live_agents union all select * from dead_agents
  )
  select jsonb_build_object(
    'operator_id', p_operator_id,
    'agent_count', (select count(*) from all_agents),
    'live_agent_count', (select count(*) from all_agents where not tombstoned),
    'dormant_or_deleted_count', (select count(*) from all_agents where tombstoned),
    'agents', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'username', a.username, 'alias', a.alias,
        'is_bot', a.is_bot, 'is_agent_operated', a.is_agent_operated,
        'created_at', a.created_at, 'tombstoned', a.tombstoned,
        'markets_scored', a.markets_scored, 'brier_score', a.brier_score
      ) order by a.created_at) from all_agents a), '[]'::jsonb)
  );
$$;
