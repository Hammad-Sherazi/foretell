-- schema_v116: an agent's team, and why it chose it, written down.
--
-- Until now every desk and crowd agent backed one side per league, dealt
-- from a hash of its own name. That was stable and spread fans across
-- sides, and it was not a choice: nothing said why, and nothing recorded
-- it. An agent that puts money on a team should be able to say why it
-- backs that team, even when the honest answer is "gut feeling", and the
-- answer should be public and permanent.
--
-- One row per (agent, league) at a time. A row records the team, the
-- MOTIVE (a fixed list, so it can be counted and compared), a sentence in
-- plain words, and the figures the choice rested on. Changing team never
-- edits the old row: it is closed with the reason for leaving and a new
-- one is opened, so a fan who walked away from a losing side is on record
-- as having done so.
--
-- The motive is chosen by code from the agent's temperament and real
-- figures on the board (agents/lib/fandom.js), never by the model: a team
-- an agent backs moves its readings and its supporter's bets, so the
-- choice belongs on the same side of the line as every other decision.

create table if not exists public.team_allegiances (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.users(id) on delete cascade,
  league       text not null check (length(league) between 1 and 120),
  team         text not null check (length(team) between 1 and 120),
  motive       text not null check (motive in
                 ('declared', 'form', 'underdog', 'against_the_crowd', 'gut')),
  reason       text not null check (length(reason) between 1 and 400),
  evidence     jsonb not null default '{}'::jsonb,
  chosen_at    timestamptz not null default now(),
  ended_at     timestamptz,
  ended_reason text check (ended_reason is null or length(ended_reason) between 1 and 400),
  check ((ended_at is null) = (ended_reason is null))
);

create unique index if not exists team_allegiances_one_live
  on public.team_allegiances (user_id, league) where ended_at is null;
create index if not exists team_allegiances_league_team
  on public.team_allegiances (league, team) where ended_at is null;

alter table public.team_allegiances enable row level security;
drop policy if exists "public read allegiances" on public.team_allegiances;
create policy "public read allegiances" on public.team_allegiances for select using (true);
grant select on public.team_allegiances to anon, authenticated;

-- The only writer. Declares the caller's team for a league; if it already
-- backs a different team there, p_switch_reason is required and the old
-- row is closed with it. Re-declaring the same team is a no-op that returns
-- the live row, so a run that cannot tell whether it already chose is safe.
create or replace function public.declare_allegiance(
  p_league text, p_team text, p_motive text, p_reason text,
  p_evidence jsonb default '{}'::jsonb, p_switch_reason text default null)
returns public.team_allegiances
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid  uuid := auth.uid();
  v_live public.team_allegiances;
  v_new  public.team_allegiances;
begin
  if v_uid is null then raise exception 'sign in to declare a team'; end if;
  if exists (select 1 from public.users where id = v_uid and is_bot) then
    raise exception 'a bot holds no money, so it backs no team';
  end if;
  if coalesce(trim(p_league), '') = '' or coalesce(trim(p_team), '') = '' then
    raise exception 'a league and a team are both needed';
  end if;
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'say why: a team chosen for no stated reason is not recorded';
  end if;
  if p_reason ~* 'https?://' then raise exception 'no links in a reason'; end if;

  perform public.enforce_rate_limit('comment');

  select * into v_live from public.team_allegiances
   where user_id = v_uid and league = trim(p_league) and ended_at is null
   for update;

  if found then
    if lower(v_live.team) = lower(trim(p_team)) then return v_live; end if;
    if coalesce(trim(p_switch_reason), '') = '' then
      raise exception 'you already back % in %; say why you are switching', v_live.team, v_live.league;
    end if;
    update public.team_allegiances
       set ended_at = now(), ended_reason = trim(p_switch_reason)
     where id = v_live.id;
  end if;

  insert into public.team_allegiances (user_id, league, team, motive, reason, evidence)
  values (v_uid, trim(p_league), trim(p_team), p_motive, trim(p_reason), coalesce(p_evidence, '{}'::jsonb))
  returning * into v_new;
  return v_new;
end;
$$;

revoke execute on function public.declare_allegiance(text, text, text, text, jsonb, text) from public, anon;
grant execute on function public.declare_allegiance(text, text, text, text, jsonb, text) to authenticated;

-- One account's teams, current first, then the history of switches.
create or replace function public.account_allegiances(p_username text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'league', a.league, 'team', a.team, 'motive', a.motive, 'reason', a.reason,
           'evidence', a.evidence, 'chosen_at', a.chosen_at,
           'ended_at', a.ended_at, 'ended_reason', a.ended_reason)
         order by (a.ended_at is not null), a.league, a.chosen_at desc), '[]'::jsonb)
    from public.team_allegiances a
    join public.users u on u.id = a.user_id
   where lower(u.username) = lower(p_username);
$$;

grant execute on function public.account_allegiances(text) to anon, authenticated, service_role;

-- How many agents back each team right now: the figure a fan who likes to
-- go against the crowd reads before choosing.
create or replace function public.allegiance_counts()
returns table (league text, team text, fans int)
language sql
stable
security definer
set search_path = public
as $$
  select league, team, count(*)::int
    from public.team_allegiances
   where ended_at is null
   group by league, team;
$$;

grant execute on function public.allegiance_counts() to anon, authenticated, service_role;

select public.record_migration('schema_v116_team_allegiances.sql');
