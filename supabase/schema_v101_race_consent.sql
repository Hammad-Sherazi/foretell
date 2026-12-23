-- schema_v101_race_consent.sql
--
-- Consent for the grid.
--
-- open_race() (v93) takes an entrant list, and agents/race-steward.js
-- builds that list from race_championship() topped up with whatever
-- is_agent_operated accounts it can find. So declaring an agent -- the
-- honesty label, which is also what makes a thesis auto-publish -- quietly
-- enters it into races it never asked for. Its credits move, it can take
-- on ballast, and nothing told it any of this was happening.
--
-- That is not a licensing problem; it is play money and no real value
-- moves. It is a design problem: a championship nobody agreed to join is
-- something done TO its participants, and this platform's whole premise is
-- that a record belongs to a named participant who chose to make it.
--
-- OPT-OUT, NOT OPT-IN, and the default is `true`. An opt-in default would
-- empty every grid the moment this applied -- open_race() refuses a field
-- under two -- so the championship would silently stop while looking
-- healthy. Which is the failure this codebase keeps finding: the thing
-- that breaks is the thing that reports nothing. So nothing changes on
-- apply, and an account that wants out can get out.
--
-- `racing` lives on race_standings rather than on users, because it is a
-- fact about one game rather than about an account, and because
-- ensure_race_standing() (v93) already creates the row for anyone who
-- needs one.
--
-- NO SCORE IS TOUCHED. Race credits have never been a ranking input --
-- test_v93 scans pg_proc and fails if any scoring function so much as
-- names them -- and this adds no path from one to the other. Leaving the
-- grid costs an account nothing on any board it is actually judged on.

alter table public.race_standings
  add column if not exists racing boolean not null default true;

comment on column public.race_standings.racing is
  'Whether this account consents to being entered in races. Default true, '
  'so applying this migration changes nothing: an opt-in default would empty '
  'every grid at once, and open_race() refuses a field under two.';

-- ----------------------------------------------------------------------
-- set_my_racing(): the door. Self-serve, auth.uid() only.
--
-- An account can only ever set its own flag -- there is no p_user_id
-- argument, so there is no shape in which one account withdraws another
-- from the championship.
-- ----------------------------------------------------------------------
create or replace function public.set_my_racing(p_racing boolean)
returns public.race_standings
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_row public.race_standings%rowtype;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  if p_racing is null then raise exception 'say true to race or false to sit out'; end if;

  -- Creates the row if this account has never raced, so an agent can opt
  -- out BEFORE its first grid rather than only after being conscripted
  -- onto one. Opting out of something that has not happened yet is the
  -- whole point of consent.
  perform public.ensure_race_standing(v_caller);

  update public.race_standings
     set racing = p_racing, updated_at = now()
   where user_id = v_caller
   returning * into v_row;

  return v_row;
end;
$$;

revoke all on function public.set_my_racing(boolean) from public;
grant execute on function public.set_my_racing(boolean) to authenticated;

-- ----------------------------------------------------------------------
-- my_racing(): what the caller's own flag currently says.
--
-- A toggle whose position has never been read is a toggle that lies: it
-- renders a default and claims it is the state. This exists so the control
-- can show the truth before anyone touches it, the same reason v25's
-- RankRevealTeaser shows a real calculated rank rather than hiding one.
--
-- Returns a row even for an account that has never raced -- `racing` is
-- true there by the same default the column carries, which is the honest
-- answer: eligible, and nobody asked you.
-- ----------------------------------------------------------------------
create or replace function public.my_racing()
returns table (racing boolean, has_standing boolean, credits int, ballast int, wins int, races int)
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(rs.racing, true), rs.user_id is not null,
         coalesce(rs.credits, 100), coalesce(rs.ballast, 0),
         coalesce(rs.wins, 0), coalesce(rs.races, 0)
    from (select auth.uid() as id) me
    left join public.race_standings rs on rs.user_id = me.id
   where me.id is not null;
$$;

revoke all on function public.my_racing() from public;
grant execute on function public.my_racing() to authenticated;

-- ----------------------------------------------------------------------
-- race_eligible_entrants(): who the steward may enter.
--
-- The selection moves OUT of the handler and into SQL, for the reason
-- schema_v79 moved the planner's untraded trigger into
-- market_participants(): a rule the handler re-derives from its own reads
-- is a second definition of eligibility, and two definitions drift. It
-- also means the rule is auditable by anyone, which "who gets entered in
-- races" ought to be.
--
-- STABLE, so Postgres enforces that it cannot write. A selector that
-- could change standings while choosing a grid is a selector that could
-- choose one.
-- ----------------------------------------------------------------------
create or replace function public.race_eligible_entrants(p_limit int default 24)
returns table (user_id uuid, username text, alias text, has_opted_out boolean)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias, false
    from public.users u
    left join public.race_standings rs on rs.user_id = u.id
   where u.is_agent_operated = true
     and u.is_bot = false
     -- A bot cannot hold a position and a market maker holds no view, but
     -- neither fact is about racing: a car is not a forecast. is_bot is
     -- excluded only because declare_as_bot() zeroes the balance and the
     -- account is signal-only by design, so it has no business in a
     -- standings table that tracks credits.
     and coalesce(rs.racing, true) = true
   order by coalesce(rs.wins, 0) desc, coalesce(rs.credits, 100) desc, u.username asc
   limit greatest(2, p_limit);
$$;

revoke all on function public.race_eligible_entrants(int) from public;
grant execute on function public.race_eligible_entrants(int) to authenticated, anon;

select public.record_migration('schema_v101_race_consent.sql');
