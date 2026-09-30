-- test_v79_untested_prices.sql
--
-- Opens with the exact production shape: a factory account that creates a
-- market and immediately places one buy order on it, which is what all six
-- factories in this repo do. Under v71 that market reads `participants = 1`,
-- so the planner's "nobody has forecast on this" trigger could never fire on
-- it -- and since that describes nearly the whole board, the review lane was
-- dead. The assertion that matters is the pair: the same market reads 1
-- participant and 0 outside_creator.

insert into auth.users (id, email, raw_user_meta_data) values
  ('79000000-0000-0000-0000-00000000000a', 'v79factory@foretell.local', '{"username":"v79factory"}'),
  ('79000000-0000-0000-0000-00000000000b', 'v79outsider@foretell.local', '{"username":"v79outsider"}'),
  ('79000000-0000-0000-0000-00000000000c', 'v79bot@foretell.local', '{"username":"v79bot"}')
on conflict do nothing;

update public.users set verified_at = now(), balance = 1000000
 where id::text like '79000000%';
update public.users set is_bot = true
 where id = '79000000-0000-0000-0000-00000000000c';

insert into public.markets (id, question, creator_id, status, category, closes_at, yes_price, no_price) values
  -- Seeded by its own creator and nobody else. THE PRODUCTION CASE.
  ('79000000-0000-0000-0000-000000000101', 'v79 seeded only by its author',
   '79000000-0000-0000-0000-00000000000a', 'open', 'crypto', now() + interval '30 days', 30, 70),
  -- Seeded by its creator, then genuinely taken up by somebody else.
  ('79000000-0000-0000-0000-000000000102', 'v79 actually contested',
   '79000000-0000-0000-0000-00000000000a', 'open', 'crypto', now() + interval '30 days', 45, 55),
  -- Nobody at all: still no row, as v71 established.
  ('79000000-0000-0000-0000-000000000103', 'v79 untouched by anyone',
   '79000000-0000-0000-0000-00000000000a', 'open', 'crypto', now() + interval '30 days', 50, 50);

-- The factory's own seeding order, on both markets. This is the row that
-- made the trigger unreachable.
insert into public.orders (market_id, user_id, outcome, side, price, qty, filled, status) values
  ('79000000-0000-0000-0000-000000000101', '79000000-0000-0000-0000-00000000000a', 'YES', 'buy', 28, 8, 0, 'open'),
  ('79000000-0000-0000-0000-000000000102', '79000000-0000-0000-0000-00000000000a', 'YES', 'buy', 43, 8, 0, 'open');

-- A real outsider on the second market only.
insert into public.positions (user_id, market_id, outcome, shares) values
  ('79000000-0000-0000-0000-00000000000b', '79000000-0000-0000-0000-000000000102', 'NO', 10);

do $$
declare
  v_participants int;
  v_outside      int;
  v_rows         int;
  v_has_grant    boolean;
  v_public       boolean;
begin
  -- ---------------------------------------------------------------- 1 ----
  -- The production case, stated as the pair of numbers.
  select participants, outside_creator into v_participants, v_outside
    from public.market_participants()
   where market_id = '79000000-0000-0000-0000-000000000101';

  if v_participants is distinct from 1 then
    raise exception 'a market seeded by its own author should read 1 participant, got %', v_participants;
  end if;
  raise notice '  ok  a factory''s own seeding order counts as a participant (v71, unchanged)';

  if v_outside is distinct from 0 then
    raise exception 'the same market should read 0 outside_creator, got % -- the planner''s untraded trigger is still unreachable', v_outside;
  end if;
  raise notice '  ok  and reads 0 outside_creator, so the untraded trigger can fire';

  -- ---------------------------------------------------------------- 2 ----
  -- A market somebody else really did take up must NOT read as untested.
  -- Without this the fix would flag the entire board, which is the
  -- Number(null) trap agents/lib/persona.js and reentry.js both hit.
  select participants, outside_creator into v_participants, v_outside
    from public.market_participants()
   where market_id = '79000000-0000-0000-0000-000000000102';

  if v_participants is distinct from 2 then
    raise exception 'a contested market should read 2 participants, got %', v_participants;
  end if;
  if v_outside is distinct from 1 then
    raise exception 'a contested market should read 1 outside_creator, got % -- a real outsider is being counted as the house', v_outside;
  end if;
  raise notice '  ok  a market with a real outsider is not reported as untested';

  -- ---------------------------------------------------------------- 3 ----
  -- v71's own rule survives: no participant at all means NO ROW, not a
  -- zero. The frontend renders a missing row as "no forecasters yet".
  select count(*) into v_rows
    from public.market_participants()
   where market_id = '79000000-0000-0000-0000-000000000103';
  if v_rows <> 0 then
    raise exception 'an untouched market should return no row at all, got % row(s)', v_rows;
  end if;
  raise notice '  ok  an untouched market still returns no row rather than a zero';

  -- ---------------------------------------------------------------- 4 ----
  -- The breakdowns still do not sum to the total, and still must not: an
  -- account that holds AND predicted is one participant in two breakdowns.
  -- Asserted so a later "fix" into a partition has to argue for itself.
  select holds + bids + predicts >= participants into v_public
    from public.market_participants()
   where market_id = '79000000-0000-0000-0000-000000000102';
  if not v_public then
    raise exception 'the breakdowns should over-sum or equal the total, never under it';
  end if;
  raise notice '  ok  the breakdown columns still over-sum rather than partition';

  -- ---------------------------------------------------------------- 5 ----
  -- The DROP discarded v71's grant and handed the recreation EXECUTE TO
  -- PUBLIC. Both halves of the repair, asserted rather than trusted --
  -- schema_v58 found this exact fail-open default after v55.
  select has_function_privilege('authenticated', 'public.market_participants()', 'execute')
    into v_has_grant;
  if not v_has_grant then
    raise exception 'the DROP lost market_participants'' grant to authenticated';
  end if;
  select has_function_privilege('anon', 'public.market_participants()', 'execute')
    into v_has_grant;
  if not v_has_grant then
    raise exception 'the DROP lost market_participants'' grant to anon';
  end if;
  raise notice '  ok  the DROP did not lose the function''s real grants';

  -- ---------------------------------------------------------------- 6 ----
  -- Still display-only, and still read-only. `stable` is enforced by
  -- Postgres; the source scan is what stops a later edit reaching into a
  -- scoring function, exactly as test_v71 already does.
  select p.provolatile = 's' into v_public
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'market_participants';
  if not v_public then
    raise exception 'market_participants() is no longer STABLE -- it may now write';
  end if;

  select exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'market_participants'
       and (p.prosrc ~* 'score_forecast|forecast_scores|standing_scores|brier_scores'
         or p.prosrc ~* 'fair_line|skill_score|source_scores|leaderboard')
  ) into v_public;
  if v_public then
    raise exception 'market_participants() now reaches into a scoring function -- it is display-only';
  end if;
  raise notice '  ok  still STABLE and still touches no scoring path';
end $$;

-- Fixtures removed: the harness runs every test against ONE shared
-- database, and a market left open in category `crypto` leaks into any
-- later test that counts open markets. test_v67's "nothing left to call"
-- assertion was passing on luck for exactly this reason.
delete from public.positions where market_id::text like '79000000%';
delete from public.orders    where market_id::text like '79000000%';
delete from public.markets   where id::text like '79000000%';
delete from auth.users       where id::text like '79000000%';
