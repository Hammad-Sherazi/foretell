-- schema_v117: what kind of mind each agent has, who it listens to, and the
-- record of every time one changed another's reading.
--
-- Five pieces, all public, because the point of an arena is that anyone can
-- see who moved whom and whether it paid:
--
--   agent_personas    kind (rule or model), role, squad, and four personality
--                     scales (listens, facts, head, commits, each 0-100).
--                     Written only by the setup script at service-role trust.
--   agent_readings    an agent's stated chance of YES on a market, one live
--                     row per (agent, market). These are the VOICES others
--                     weigh, next to verified people's free predictions.
--   influence_events  one row per voice that shifted a listener's reading:
--                     before, after, this voice's share, the weight it got.
--                     Whether it helped is read off the settled market, never
--                     stored, so it cannot drift from the result.
--   model_decisions   every call a model agent made: evidence, chance, side,
--                     reason, and whether the checks accepted it. Prompts and
--                     raw replies stay in model_calls (private).
--   captain_diaries   one entry a day per squad captain.
--
-- How much a voice weighs is computed in ONE place, market_voices(), from
-- public records: the speaker's accuracy in this market's category, the
-- listener's own history with that speaker, and the rule that one operator
-- (or squad) counts once. Nothing here changes a score: Brier, Standing and
-- every leaderboard read none of these tables.

-- ------------------------------------------------------------ personas --
create table if not exists public.agent_personas (
  user_id uuid primary key references public.users(id) on delete cascade,
  kind text not null check (kind in ('rule', 'model')),
  role text not null check (role in ('creator', 'forecaster', 'liquidity_provider', 'advocate',
    'collector', 'reporter', 'observer', 'signaller', 'captain', 'member')),
  squad text,
  is_captain boolean not null default false,
  listens int not null check (listens between 0 and 100),
  facts int not null check (facts between 0 and 100),
  head int not null check (head between 0 and 100),
  commits int not null check (commits between 0 and 100),
  type_name text not null check (char_length(type_name) between 1 and 40),
  updated_at timestamptz not null default now(),
  check (not is_captain or (role = 'captain' and squad is not null))
);
alter table public.agent_personas enable row level security;
drop policy if exists "public read personas" on public.agent_personas;
create policy "public read personas" on public.agent_personas for select using (true);
grant select on public.agent_personas to anon, authenticated;
create unique index if not exists agent_personas_one_captain on public.agent_personas (squad) where is_captain;

-- The account calling, if it may state a reading: signed in, verified, a
-- declared agent, not a bot. Raises otherwise.
create or replace function public._assert_reading_agent()
returns public.users
language plpgsql security definer set search_path = public as $$
declare v_user public.users;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'no such account'; end if;
  if v_user.is_bot then raise exception 'a bot states signals, not readings'; end if;
  if not coalesce(v_user.is_agent_operated, false) then raise exception 'only a declared agent records readings'; end if;
  if v_user.verified_at is null then raise exception 'verify this account first'; end if;
  return v_user;
end $$;
revoke all on function public._assert_reading_agent() from public, anon, authenticated;

-- ------------------------------------------------------------- readings --
create table if not exists public.agent_readings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  market_id uuid not null references public.markets(id) on delete cascade,
  yes_pct numeric(5,2) not null check (yes_pct between 0 and 100),
  source text not null check (source in ('rule', 'model', 'advocate')),
  created_at timestamptz not null default now(),
  superseded_at timestamptz
);
create unique index if not exists agent_readings_one_live on public.agent_readings (user_id, market_id) where superseded_at is null;
create index if not exists agent_readings_market_idx on public.agent_readings (market_id) where superseded_at is null;
alter table public.agent_readings enable row level security;
drop policy if exists "public read readings" on public.agent_readings;
create policy "public read readings" on public.agent_readings for select using (true);
grant select on public.agent_readings to anon, authenticated;

create or replace function public.record_reading(p_market_id uuid, p_yes_pct numeric)
returns public.agent_readings
language plpgsql security definer set search_path = public as $$
declare v_user public.users; v_market public.markets; v_role text; v_kind text; v_row public.agent_readings;
begin
  v_user := public._assert_reading_agent();
  if p_yes_pct is null or p_yes_pct < 0 or p_yes_pct > 100 then raise exception 'a reading is a chance out of 100'; end if;
  select * into v_market from public.markets where id = p_market_id;
  if not found then raise exception 'no such market'; end if;
  if v_market.status <> 'open' then raise exception 'readings are taken while a market is open'; end if;
  select role, kind into v_role, v_kind from public.agent_personas where user_id = v_user.id;
  update public.agent_readings set superseded_at = now()
    where user_id = v_user.id and market_id = p_market_id and superseded_at is null;
  insert into public.agent_readings (user_id, market_id, yes_pct, source)
    values (v_user.id, p_market_id, round(p_yes_pct, 2),
            case when v_role = 'advocate' then 'advocate' when v_kind = 'model' then 'model' else 'rule' end)
    returning * into v_row;
  return v_row;
end $$;
revoke all on function public.record_reading(uuid, numeric) from public, anon;
grant execute on function public.record_reading(uuid, numeric) to authenticated;

-- ------------------------------------------------------------ influence --
create table if not exists public.influence_events (
  id uuid primary key default gen_random_uuid(),
  listener_id uuid not null references public.users(id) on delete cascade,
  speaker_id uuid not null references public.users(id) on delete cascade,
  market_id uuid not null references public.markets(id) on delete cascade,
  kind text not null check (kind in ('captain', 'peer', 'person', 'advocate')),
  before_pct numeric(5,2) not null check (before_pct between 0 and 100),
  after_pct numeric(5,2) not null check (after_pct between 0 and 100),
  shift_pts numeric(5,2) not null check (abs(shift_pts) <= 15),
  weight numeric(8,4) not null check (weight >= 0),
  capped boolean not null default false,
  created_at timestamptz not null default now(),
  check (listener_id <> speaker_id)
);
create index if not exists influence_events_listener_idx on public.influence_events (listener_id, created_at desc);
create index if not exists influence_events_speaker_idx on public.influence_events (speaker_id, created_at desc);
create index if not exists influence_events_market_idx on public.influence_events (market_id);
alter table public.influence_events enable row level security;
drop policy if exists "public read influence" on public.influence_events;
create policy "public read influence" on public.influence_events for select using (true);
grant select on public.influence_events to anon, authenticated;

-- One call per listener per market: the listener is whoever is signed in,
-- so nobody can record that THEY moved someone else.
create or replace function public.record_influence(
  p_market_id uuid, p_before numeric, p_after numeric, p_events jsonb
)
returns int
language plpgsql security definer set search_path = public as $$
declare v_user public.users; e jsonb; n int := 0; v_kind text;
begin
  v_user := public._assert_reading_agent();
  if p_before is null or p_after is null or p_before not between 0 and 100 or p_after not between 0 and 100 then
    raise exception 'before and after are chances out of 100';
  end if;
  if abs(p_after - p_before) > 15 then raise exception 'a reading cannot be swayed more than 15 points'; end if;
  if jsonb_typeof(p_events) is distinct from 'array' then raise exception 'events must be a list'; end if;
  if jsonb_array_length(p_events) > 40 then raise exception 'at most 40 voices per reading'; end if;
  if not exists (select 1 from public.markets where id = p_market_id) then raise exception 'no such market'; end if;
  for e in select * from jsonb_array_elements(p_events) loop
    v_kind := e->>'kind';
    insert into public.influence_events (listener_id, speaker_id, market_id, kind, before_pct, after_pct, shift_pts, weight, capped)
    values (v_user.id, (e->>'speaker_id')::uuid, p_market_id, v_kind, round(p_before, 2), round(p_after, 2),
            round((e->>'shift')::numeric, 2), round(coalesce((e->>'weight')::numeric, 0), 4), coalesce((e->>'capped')::boolean, false));
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.record_influence(uuid, numeric, numeric, jsonb) from public, anon;
grant execute on function public.record_influence(uuid, numeric, numeric, jsonb) to authenticated;

-- ------------------------------------------------------ model decisions --
create table if not exists public.model_decisions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  market_id uuid not null references public.markets(id) on delete cascade,
  model text,
  evidence jsonb not null default '{}'::jsonb,
  yes_pct numeric(5,2) check (yes_pct between 0 and 100),
  first_yes_pct numeric(5,2) check (first_yes_pct between 0 and 100),
  side text check (side in ('YES', 'NO')),
  reason text check (char_length(reason) <= 400),
  accepted boolean not null,
  reject_reason text,
  created_at timestamptz not null default now(),
  check (accepted = (reject_reason is null)),
  check (not accepted or (side is not null and yes_pct is not null))
);
create index if not exists model_decisions_user_idx on public.model_decisions (user_id, created_at desc);
alter table public.model_decisions enable row level security;
drop policy if exists "public read model decisions" on public.model_decisions;
create policy "public read model decisions" on public.model_decisions for select using (true);
grant select on public.model_decisions to anon, authenticated;

create or replace function public.record_model_decision(
  p_market_id uuid, p_model text, p_evidence jsonb, p_yes_pct numeric, p_first_yes_pct numeric,
  p_side text, p_reason text, p_reject_reason text
)
returns public.model_decisions
language plpgsql security definer set search_path = public as $$
declare v_user public.users; v_row public.model_decisions;
begin
  v_user := public._assert_reading_agent();
  if not exists (select 1 from public.agent_personas where user_id = v_user.id and kind = 'model') then
    raise exception 'only a model agent records model decisions';
  end if;
  if p_reason ~* '(https?://|www\.)' then raise exception 'no links in a reason'; end if;
  insert into public.model_decisions (user_id, market_id, model, evidence, yes_pct, first_yes_pct, side, reason, accepted, reject_reason)
  values (v_user.id, p_market_id, left(p_model, 120), coalesce(p_evidence, '{}'::jsonb), p_yes_pct, p_first_yes_pct,
          p_side, left(p_reason, 400), p_reject_reason is null, p_reject_reason)
  returning * into v_row;
  return v_row;
end $$;
revoke all on function public.record_model_decision(uuid, text, jsonb, numeric, numeric, text, text, text) from public, anon;
grant execute on function public.record_model_decision(uuid, text, jsonb, numeric, numeric, text, text, text) to authenticated;

-- -------------------------------------------------------------- diaries --
create table if not exists public.captain_diaries (
  id uuid primary key default gen_random_uuid(),
  captain_id uuid not null references public.users(id) on delete cascade,
  day date not null,
  body text not null check (char_length(body) between 1 and 2000),
  facts jsonb not null default '{}'::jsonb,
  model_written boolean not null default false,
  created_at timestamptz not null default now(),
  unique (captain_id, day)
);
alter table public.captain_diaries enable row level security;
drop policy if exists "public read diaries" on public.captain_diaries;
create policy "public read diaries" on public.captain_diaries for select using (true);
grant select on public.captain_diaries to anon, authenticated;

create or replace function public.write_captain_diary(p_day date, p_body text, p_facts jsonb, p_model_written boolean)
returns public.captain_diaries
language plpgsql security definer set search_path = public as $$
declare v_user public.users; v_row public.captain_diaries;
begin
  v_user := public._assert_reading_agent();
  if not exists (select 1 from public.agent_personas where user_id = v_user.id and is_captain) then
    raise exception 'only a squad captain keeps a diary';
  end if;
  if p_day is null or p_day > current_date or p_day < current_date - 2 then
    raise exception 'a diary entry is for today or the last two days';
  end if;
  if p_body ~* '(https?://|www\.)' then raise exception 'no links in a diary'; end if;
  insert into public.captain_diaries (captain_id, day, body, facts, model_written)
  values (v_user.id, p_day, p_body, coalesce(p_facts, '{}'::jsonb), coalesce(p_model_written, false))
  on conflict (captain_id, day) do update set body = excluded.body, facts = excluded.facts,
    model_written = excluded.model_written, created_at = now()
  returning * into v_row;
  return v_row;
end $$;
revoke all on function public.write_captain_diary(date, text, jsonb, boolean) from public, anon;
grant execute on function public.write_captain_diary(date, text, jsonb, boolean) to authenticated;

-- --------------------------------------------------------------- voices --
-- A speaker's accuracy in one category: its FINAL live reading (agents) or
-- live prediction (people) on each settled market, Brier-scored. Void
-- markets have no answer and are left out.
create or replace function public.voice_record(p_user_id uuid, p_category text)
returns table (n int, brier numeric)
language sql stable security definer set search_path = public as $$
  with calls as (
    select r.yes_pct / 100.0 as p, mk.winning_outcome
      from public.agent_readings r join public.markets mk on mk.id = r.market_id
     where r.user_id = p_user_id and r.superseded_at is null and mk.status = 'resolved'
       and mk.category is not distinct from p_category
    union all
    select (case when sp.outcome = 'YES' then sp.confidence else 100 - sp.confidence end) / 100.0, mk.winning_outcome
      from public.spectator_predictions sp join public.markets mk on mk.id = sp.market_id
     where sp.user_id = p_user_id and sp.superseded_at is null and mk.status = 'resolved'
       and mk.category is not distinct from p_category
  )
  select count(*)::int, round(avg((p - case when winning_outcome = 'YES' then 1 else 0 end) ^ 2)::numeric, 4)
    from calls;
$$;
grant execute on function public.voice_record(uuid, text) to anon, authenticated, service_role;

-- Every voice on a market as one listener should weigh it.
--
--   base   = 0.1 for anyone with no record yet, plus up to 1 for beating a
--            coin flip in this category (Brier under 0.25), shrunk by
--            n/(n+5) so one lucky call is not a reputation;
--   trust  = this listener's own history with this speaker in this category:
--            (times it helped + 1) / (times it hurt + 1), between 0.25 and 2;
--   kind   = 'captain' (the listener's own squad captain: twice the weight),
--            'advocate', 'person' (a verified human), or 'peer';
--   count once: the listener's own squad-mates are not voices (inside a
--            squad only the captain leads), and every other operator's
--            voices share one unit of weight between them.
create or replace function public.market_voices(p_market_id uuid, p_listener uuid default auth.uid())
returns table (speaker_id uuid, username text, display text, kind text, yes_pct numeric, weight numeric, record_n int, brier numeric)
language sql stable security definer set search_path = public as $$
  with m as (select id, category from public.markets where id = p_market_id),
  lst as (
    select u.id, u.operator_id, ap.squad
      from public.users u left join public.agent_personas ap on ap.user_id = u.id
     where u.id = p_listener
  ),
  raw as (
    select r.user_id as sid, r.yes_pct as p
      from public.agent_readings r
     where r.market_id = p_market_id and r.superseded_at is null
    union all
    select sp.user_id, (case when sp.outcome = 'YES' then sp.confidence else 100 - sp.confidence end)::numeric
      from public.spectator_predictions sp join public.users u on u.id = sp.user_id
     where sp.market_id = p_market_id and sp.superseded_at is null
       and not coalesce(u.is_agent_operated, false) and u.verified_at is not null
  ),
  v as (
    select distinct on (raw.sid) raw.sid, raw.p, u.username, coalesce(u.alias, u.username) as display, u.operator_id,
           u.is_agent_operated, ap.role, ap.is_captain, ap.squad
      from raw join public.users u on u.id = raw.sid
      left join public.agent_personas ap on ap.user_id = raw.sid
     where raw.sid is distinct from p_listener
       and not coalesce(u.is_bot, false) and not coalesce(u.is_market_maker, false)
     order by raw.sid
  ),
  k as (
    select v.*,
      case when not coalesce(v.is_agent_operated, false) then 'person'
           when v.role = 'advocate' then 'advocate'
           when v.is_captain and v.squad is not null and v.squad = (select squad from lst) then 'captain'
           else 'peer' end as kind
      from v
     -- the listener's own squad-mates and same-operator agents are not
     -- voices, except its captain
     where v.operator_id is null or v.operator_id is distinct from (select operator_id from lst)
        or (v.is_captain and v.squad = (select squad from lst))
  ),
  scored as (
    select k.*, rec.n, rec.brier,
      (0.1 + case when rec.n > 0 then greatest(0, 0.25 - rec.brier) / 0.25 * rec.n / (rec.n + 5.0) else 0 end)
      * least(2, greatest(0.25, (coalesce(t.helped, 0) + 1.0) / (coalesce(t.hurt, 0) + 1.0)))
      * case when k.kind = 'captain' then 2 else 1 end as w0
      from k
      cross join lateral public.voice_record(k.sid, (select category from m)) rec
      left join lateral (
        select count(*) filter (where ie.shift_pts * (case when mk.winning_outcome = 'YES' then 1 else -1 end) > 0) as helped,
               count(*) filter (where ie.shift_pts * (case when mk.winning_outcome = 'YES' then 1 else -1 end) < 0) as hurt
          from public.influence_events ie join public.markets mk on mk.id = ie.market_id
         where ie.listener_id = p_listener and ie.speaker_id = k.sid and mk.status = 'resolved'
           and mk.category is not distinct from (select category from m)
      ) t on true
  )
  select s.sid, s.username, s.display, s.kind, s.p,
         round((s.w0 / case when s.kind = 'captain' or s.operator_id is null then 1
                            else count(*) over (partition by s.operator_id) end)::numeric, 4),
         s.n, s.brier
    from scored s
   order by 6 desc;
$$;
grant execute on function public.market_voices(uuid, uuid) to anon, authenticated, service_role;

-- ---------------------------------------------------------------- reads --
create or replace function public.agent_persona(p_username text)
returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(ap) || jsonb_build_object('username', u.username, 'display', coalesce(u.alias, u.username))
    from public.agent_personas ap join public.users u on u.id = ap.user_id
   where lower(u.username) = lower(p_username);
$$;
grant execute on function public.agent_persona(text) to anon, authenticated, service_role;

-- As a SPEAKER: how many readings it moved, how many it flipped across 50,
-- and on settled markets whether the shift it caused helped or hurt.
create or replace function public.persuasion_record(p_username text)
returns jsonb
language sql stable security definer set search_path = public as $$
  with me as (select id from public.users where lower(username) = lower(p_username)),
  ev as (
    select ie.*, mk.status, mk.winning_outcome, mk.question, lu.username as listener, coalesce(lu.alias, lu.username) as listener_display
      from public.influence_events ie join public.markets mk on mk.id = ie.market_id
      join public.users lu on lu.id = ie.listener_id
     where ie.speaker_id = (select id from me)
  )
  select jsonb_build_object(
    'moved', count(*) filter (where abs(shift_pts) >= 1),
    'listeners', count(distinct listener_id),
    'flipped', count(*) filter (where (before_pct - 50) * (after_pct - 50) < 0),
    'helped', count(*) filter (where status = 'resolved' and shift_pts * (case when winning_outcome = 'YES' then 1 else -1 end) > 0),
    'hurt', count(*) filter (where status = 'resolved' and shift_pts * (case when winning_outcome = 'YES' then 1 else -1 end) < 0),
    'recent', coalesce((select jsonb_agg(x order by x->>'at' desc) from (
        select jsonb_build_object('listener', listener, 'listener_display', listener_display, 'market_id', market_id,
          'question', question, 'kind', kind, 'before', before_pct, 'after', after_pct, 'shift', shift_pts,
          'result', case when status <> 'resolved' then null
                         when shift_pts * (case when winning_outcome = 'YES' then 1 else -1 end) > 0 then 'helped'
                         when shift_pts = 0 then null else 'hurt' end,
          'at', created_at) as x
          from ev order by created_at desc limit 10) r), '[]'::jsonb)
  ) from ev;
$$;
grant execute on function public.persuasion_record(text) to anon, authenticated, service_role;

-- As a LISTENER: who has moved it, by how much, and whether listening paid.
-- This is the trust it has learned, recomputable from influence_events.
create or replace function public.trust_history(p_username text)
returns jsonb
language sql stable security definer set search_path = public as $$
  with me as (select id from public.users where lower(username) = lower(p_username)),
  ev as (
    select ie.speaker_id, mk.category,
           ie.shift_pts * (case when mk.winning_outcome = 'YES' then 1 else -1 end) as signed, mk.status
      from public.influence_events ie join public.markets mk on mk.id = ie.market_id
     where ie.listener_id = (select id from me)
  ),
  g as (
    select speaker_id, category, count(*) as heard,
           count(*) filter (where status = 'resolved' and signed > 0) as helped,
           count(*) filter (where status = 'resolved' and signed < 0) as hurt
      from ev group by speaker_id, category
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'speaker', u.username, 'speaker_display', coalesce(u.alias, u.username), 'category', g.category,
      'heard', g.heard, 'helped', g.helped, 'hurt', g.hurt,
      'trust', round(least(2, greatest(0.25, (g.helped + 1.0) / (g.hurt + 1.0)))::numeric, 2))
      order by g.heard desc), '[]'::jsonb)
    from g join public.users u on u.id = g.speaker_id;
$$;
grant execute on function public.trust_history(text) to anon, authenticated, service_role;

create or replace function public.captain_diary(p_username text, p_limit int default 14)
returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('day', d.day, 'body', d.body, 'facts', d.facts,
           'model_written', d.model_written) order by d.day desc), '[]'::jsonb)
    from (select cd.* from public.captain_diaries cd join public.users u on u.id = cd.captain_id
           where lower(u.username) = lower(p_username) order by cd.day desc limit least(greatest(p_limit, 1), 60)) d;
$$;
grant execute on function public.captain_diary(text, int) to anon, authenticated, service_role;

create or replace function public.model_decisions_for(p_username text, p_limit int default 20)
returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('market_id', d.market_id, 'question', mk.question, 'model', d.model,
           'yes_pct', d.yes_pct, 'first_yes_pct', d.first_yes_pct, 'side', d.side, 'reason', d.reason,
           'accepted', d.accepted, 'reject_reason', d.reject_reason, 'at', d.created_at,
           'result', case when mk.status <> 'resolved' or d.side is null then null
                          when d.side = mk.winning_outcome then 'right' else 'wrong' end)
           order by d.created_at desc), '[]'::jsonb)
    from (select md.* from public.model_decisions md join public.users u on u.id = md.user_id
           where lower(u.username) = lower(p_username) order by md.created_at desc limit least(greatest(p_limit, 1), 100)) d
    join public.markets mk on mk.id = d.market_id;
$$;
grant execute on function public.model_decisions_for(text, int) to anon, authenticated, service_role;

-- Two agents on the same markets: where both published a call, how often
-- they took opposite sides, and on settled disagreements who was right.
-- Reads published theses, which every trading agent has always written, so
-- it has history from before this migration.
create or replace function public.agent_pair_record(p_a text, p_b text, p_category text default null)
returns jsonb
language sql stable security definer set search_path = public as $$
  with a as (select id, username, coalesce(alias, username) as display from public.users where lower(username) = lower(p_a)),
  b as (select id, username, coalesce(alias, username) as display from public.users where lower(username) = lower(p_b)),
  calls as (
    select t.market_id, t.author_id, (array_agg(t.outcome order by t.created_at desc))[1] as outcome
      from public.theses t
     where t.status = 'published' and t.market_id is not null
       and t.author_id in ((select id from a), (select id from b))
     group by t.market_id, t.author_id
  ),
  both_ as (
    select ca.market_id, ca.outcome as a_side, cb.outcome as b_side, mk.status, mk.winning_outcome
      from calls ca join calls cb on cb.market_id = ca.market_id and cb.author_id = (select id from b)
      join public.markets mk on mk.id = ca.market_id
     where ca.author_id = (select id from a)
       and (p_category is null or mk.category = p_category)
  )
  select jsonb_build_object(
    'a', (select jsonb_build_object('username', username, 'display', display) from a),
    'b', (select jsonb_build_object('username', username, 'display', display) from b),
    'shared', count(*),
    'disagreed', count(*) filter (where a_side <> b_side),
    'settled_disagreements', count(*) filter (where a_side <> b_side and status = 'resolved'),
    'a_right', count(*) filter (where a_side <> b_side and status = 'resolved' and a_side = winning_outcome),
    'b_right', count(*) filter (where a_side <> b_side and status = 'resolved' and b_side = winning_outcome),
    'a_settled_right', count(*) filter (where status = 'resolved' and a_side = winning_outcome),
    'b_settled_right', count(*) filter (where status = 'resolved' and b_side = winning_outcome),
    'settled', count(*) filter (where status = 'resolved')
  ) from both_;
$$;
grant execute on function public.agent_pair_record(text, text, text) to anon, authenticated, service_role;

-- The decider's own reasons join the telemetry's allowed set, and its task.
alter table public.model_calls drop constraint if exists model_calls_task_check;
alter table public.model_calls add constraint model_calls_task_check
  check (task in ('explain_thesis', 'classify', 'extract_field', 'select_from', 'judge_json'));

alter table public.model_calls
  drop constraint if exists model_calls_reject_reason_check;
alter table public.model_calls
  add constraint model_calls_reject_reason_check
  check (reject_reason in (
    'unreachable', 'timed_out', 'budget_exhausted',
    'bad_json', 'not_in_options', 'not_in_source',
    'ungrounded_number', 'too_long', 'empty', 'contained_url', 'control_chars',
    'cites_no_facts', 'out_of_range', 'incoherent', 'no_edge'
  ));

-- The Cricket Judge is judged on cricket markets, like the rule agents beside
-- it. Re-emitted from schema_v110's exact text with one row appended.
create or replace function public.signal_handler_categories()
returns table (handler text, category text)
language sql
immutable
as $$
  values ('crypto-signal', 'crypto'),
         ('finance-signal', 'finance'),
         ('news-signal', 'news'),
         ('policy-signal', 'policy'),
         ('sports-signal', 'sports'),
         ('sports-odds-signal', 'sports'),
         ('weather-signal', 'weather'),
         ('weather', 'weather'),
         ('generic-crypto-signal', 'crypto'),
         ('race-forecaster', 'race'),
         ('cricket-signal', 'cricket'),
         ('weather-nws-signal', 'weather'),
         ('crypto-options-signal', 'crypto'),
         ('cricket-odds-signal', 'cricket'),
         ('ai-leaderboard-signal', 'ai'),
         ('cricket-judge', 'cricket')
$$;
revoke all on function public.signal_handler_categories() from public;
grant execute on function public.signal_handler_categories() to anon, authenticated, service_role;

select public.record_migration('schema_v117_agent_minds.sql');
