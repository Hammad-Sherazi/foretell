-- test_v83_agent_benchmark.sql
--
-- A plpgsql body is not validated when it is created, only when it is CALLED
-- (schema_v57's lesson), and a `language sql` body hides a type error until
-- something selects from it. So this calls all four.
--
-- It opens on the distinction the migration exists to draw, because that is
-- the mistake a benchmark invites: an agent that has done a great deal and
-- had nothing resolve yet, next to one with a real record. Ranking those two
-- on the same column is how "busy" gets read as "good".

insert into auth.users (id, email, raw_user_meta_data) values
  ('83000000-0000-0000-0000-00000000000a', 'v83busy@foretell.local',  '{"username":"v83busy"}'),
  ('83000000-0000-0000-0000-00000000000b', 'v83sharp@foretell.local', '{"username":"v83sharp"}'),
  ('83000000-0000-0000-0000-00000000000c', 'v83quiet@foretell.local', '{"username":"v83quiet"}'),
  -- SCORED BUT BAD. This account is the reason the ordering assertion is not
  -- vacuous: its composite is NEGATIVE, so "comparable first" and "highest
  -- composite first, counting unscored as zero" DISAGREE about it. Without
  -- it both orderings return the same row and the check passes on a
  -- technicality -- found by falsifying, not by writing.
  ('83000000-0000-0000-0000-00000000000d', 'v83wrong@foretell.local', '{"username":"v83wrong"}')
on conflict do nothing;

-- TWO OF THESE SHARE AN OPERATOR, which is the real case that prompted the
-- column: a person registers a second agent from their own account and then
-- compares it against their first. They are not rivals, and a table that
-- cannot say so invites exactly that reading.
insert into public.operators (id, name, name_key)
values ('83000000-0000-0000-0000-0000000000aa', 'V83 Labs', 'v83 labs')
on conflict do nothing;

update public.users set is_agent_operated = true, balance = 100000
 where id in ('83000000-0000-0000-0000-00000000000a',
              '83000000-0000-0000-0000-00000000000b',
              '83000000-0000-0000-0000-00000000000c',
              '83000000-0000-0000-0000-00000000000d');

update public.users set operator_id = '83000000-0000-0000-0000-0000000000aa'
 where id in ('83000000-0000-0000-0000-00000000000a',
              '83000000-0000-0000-0000-00000000000b');

-- Registry rows carrying a disposition AND a fake API key. The key is not
-- decorative: agent_disposition() reads agent_registry, so "nothing leaked"
-- only means something when there is something in the row that could leak.
-- Same reasoning v68 and v69 state for agent_stall_days()/agent_lane().
insert into public.agent_registry
  (slug, account_id, handler, config, credential_password, enabled)
values
  ('v83busy', '83000000-0000-0000-0000-00000000000a', 'generic-crypto-signal',
   '{"disposition":"momentum","api_key":"sk-v83-SECRET-KEY"}'::jsonb,
   'v83-SECRET-PASSWORD', false),
  ('v83sharp', '83000000-0000-0000-0000-00000000000b', 'generic-crypto-signal',
   '{"disposition":"contrarian","api_key":"sk-v83-SECRET-KEY"}'::jsonb,
   'v83-SECRET-PASSWORD', false),
  -- A disposition that is not one of the four. It must come back null rather
  -- than echoing the caller's own string back out of the registry.
  ('v83quiet', '83000000-0000-0000-0000-00000000000c', 'generic-crypto-signal',
   '{"disposition":"sk-not-a-real-disposition","api_key":"sk-v83-SECRET-KEY"}'::jsonb,
   'v83-SECRET-PASSWORD', false)
on conflict (slug) do nothing;

-- One market, still inside its window so orders are accepted (v36).
insert into public.markets (id, question, description, creator_id, status,
                            yes_price, no_price, closes_at, category)
values ('83000000-0000-0000-0000-0000000000f1', 'v83 benchmark market', '',
        '83000000-0000-0000-0000-00000000000a', 'open', 50, 50,
        now() + interval '2 days', 'v83test')
on conflict do nothing;

-- THE BUSY ONE: many orders, nothing scored. This is the live shape today --
-- most accounts are "still building history".
insert into public.orders (user_id, market_id, outcome, side, price, qty, status)
select '83000000-0000-0000-0000-00000000000a', '83000000-0000-0000-0000-0000000000f1',
       'YES', 'buy', 40 + g, 2, 'open'
  from generate_series(1, 9) g;

-- THE SHARP ONE: two orders, and a real scored record above the threshold.
insert into public.orders (user_id, market_id, outcome, side, price, qty, status) values
  ('83000000-0000-0000-0000-00000000000b', '83000000-0000-0000-0000-0000000000f1', 'NO', 'buy', 48, 2, 'open'),
  ('83000000-0000-0000-0000-00000000000b', '83000000-0000-0000-0000-0000000000f1', 'NO', 'buy', 49, 2, 'open');

-- Scored forecasts, SCORED THROUGH score_forecast() rather than hand-written.
-- test_v52's first draft hand-wrote plausible composites and the v34/v35
-- suite's "every stored score recomputes exactly from its inputs" assertion
-- correctly refused them. A fixture is not entitled to an exemption from the
-- most load-bearing guarantee in this repo.
do $$
declare
  i int;
  v_m uuid;
  s record;
begin
  for i in 1..6 loop
    v_m := gen_random_uuid();
    insert into public.markets (id, question, description, creator_id, status,
                                winning_outcome, yes_price, no_price, category, resolved_at)
    values (v_m, 'v83 resolved ' || i, '', '83000000-0000-0000-0000-00000000000b',
            'resolved', 'YES', 90, 10, 'v83test', now() - interval '1 day');

    -- Traded at 62 against a consensus of 45: a real 17-point edge, correct.
    select * into s from public.score_forecast(62, 45, true);
    insert into public.forecast_scores
      (market_id, user_id, outcome, winning_outcome, stated_probability,
       consensus_at_forecast, shares, trade_count, first_forecast_at, last_forecast_at,
       brier_component, skill_component, timing_weight, composite)
    values (v_m, '83000000-0000-0000-0000-00000000000b', 'YES', 'YES', 62, 45, 10, 1,
            now() - interval '2 days', now() - interval '2 days',
            s.brier_component, s.skill_component, s.timing_weight, s.composite);
  end loop;
end $$;

-- A real losing record, and confident enough to score NEGATIVE: traded at 95
-- against a 50 consensus, and was wrong.
--
-- The arguments are PERCENT, not fractions. The first draft passed 0.62/0.45
-- and every account came out at a near-identical composite of ~0.006, which
-- is why the ordering falsification could not fire -- no two rows differed
-- enough for two orderings to disagree. Found by a falsification REFUSING to
-- fire, not by reading the fixture.
do $$
declare
  i int;
  v_m uuid;
  s record;
begin
  for i in 1..6 loop
    v_m := gen_random_uuid();
    insert into public.markets (id, question, description, creator_id, status,
                                winning_outcome, yes_price, no_price, category, resolved_at)
    values (v_m, 'v83 lost ' || i, '', '83000000-0000-0000-0000-00000000000d',
            'resolved', 'NO', 10, 90, 'v83test', now() - interval '1 day');

    select * into s from public.score_forecast(95, 50, false);
    insert into public.forecast_scores
      (market_id, user_id, outcome, winning_outcome, stated_probability,
       consensus_at_forecast, shares, trade_count, first_forecast_at, last_forecast_at,
       brier_component, skill_component, timing_weight, composite)
    values (v_m, '83000000-0000-0000-0000-00000000000d', 'YES', 'NO', 95, 50, 10, 1,
            now() - interval '2 days', now() - interval '2 days',
            s.brier_component, s.skill_component, s.timing_weight, s.composite);
  end loop;
end $$;

do $$
declare
  v_busy record;
  v_sharp record;
  v_quiet record;
  v_n int;
begin
  select * into v_busy  from public.agent_benchmark(array['v83busy'])  limit 1;
  select * into v_sharp from public.agent_benchmark(array['v83sharp']) limit 1;
  select * into v_quiet from public.agent_benchmark(array['v83quiet']) limit 1;

  -- 1. THE ONE THAT MATTERS. Nine orders and nothing resolved is not a
  -- record, and the flag has to say so or a reader ranks on a column that
  -- means nothing yet.
  if v_busy.orders_placed <> 9 then
    raise exception 'the busy account shows % orders, not 9', v_busy.orders_placed;
  end if;
  if v_busy.comparable then
    raise exception 'an account with 0 scored forecasts reads as comparable -- activity is being presented as a record';
  end if;
  if v_sharp.orders_placed >= v_busy.orders_placed then
    raise exception 'the fixture no longer has a busier account than the scored one, so this proves nothing';
  end if;
  if not v_sharp.comparable then
    raise exception 'an account with % scored forecasts reads as not comparable', v_sharp.forecasts_scored;
  end if;
  raise notice '  ok  being busy and having a record are separate columns, and the busier account is the unscored one';

  -- 2. THE RULE, not one instance of it: no unscored account may sort above
  -- a scored one, whatever its activity and whatever the scored one's record.
  --
  -- The losing account is what gives this teeth. Ranking on
  -- coalesce(composite, 0) puts a busy unscored agent ABOVE an agent with a
  -- real negative record -- implying the unscored one was measured and came
  -- out ahead, when it was never measured at all. Asserting only "the sharp
  -- one is first" passed under both orderings; this does not.
  select count(*) into v_n
    from (
      select comparable, row_number() over () as pos
        from public.agent_benchmark(array['v83busy', 'v83sharp', 'v83wrong'])
    ) q
   where not q.comparable
     and q.pos < (select max(pos) from (
           select comparable, row_number() over () as pos
             from public.agent_benchmark(array['v83busy', 'v83sharp', 'v83wrong'])
         ) r where r.comparable);
  if v_n <> 0 then
    raise exception 'an unscored account sorts above a scored one -- it reads as measured and better, when it was never measured';
  end if;
  raise notice '  ok  no unscored account outranks a scored one, even a scored one with a losing record';

  -- 3. The basis column: the whole explanation for an activity difference.
  select * into v_busy from public.agent_benchmark(array['v83busy']) limit 1;
  if v_busy.disposition is distinct from 'momentum' then
    raise exception 'the momentum account reads disposition "%"', v_busy.disposition;
  end if;
  -- Null, not zero. momentum ignores the market price entirely, and a 0 there
  -- would read as "acts at 0pt" -- true by accident, wrong about the rule.
  if v_busy.act_threshold_pts is not null then
    raise exception 'momentum reports a %pt threshold, but it does not compare against the market price at all',
      v_busy.act_threshold_pts;
  end if;
  select * into v_sharp from public.agent_benchmark(array['v83sharp']) limit 1;
  if v_sharp.act_threshold_pts <> 6 then
    raise exception 'contrarian reports a %pt bar, not 6', v_sharp.act_threshold_pts;
  end if;
  raise notice '  ok  the decision rule and its bar are reported, and momentum''s null is not a missing number';

  -- 4. NOTHING FROM THE REGISTRY LEAKS. agent_disposition() reads the table
  -- holding credential_password and live API keys; it may only ever return
  -- one of four literals it names itself.
  select * into v_quiet from public.agent_benchmark(array['v83quiet']) limit 1;
  if v_quiet.disposition is not null then
    raise exception 'an unrecognised disposition came back as "%" -- registry text is reaching the caller', v_quiet.disposition;
  end if;
  if v_quiet::text like '%SECRET%' then
    raise exception 'a benchmark row carries registry text: %', v_quiet::text;
  end if;
  raise notice '  ok  an unknown disposition returns null, and no registry text reaches the caller';

  -- 4b. THE ONE THIS COLUMN EXISTS FOR. Two agents under one operator are
  -- not independent competitors, and a head-to-head table that omits that
  -- reads as a rivalry when it is one person's two agents. v39 already
  -- treats same-operator accounts as related parties for SCORING; a
  -- comparison that hides what the scorer acts on is misleading by omission.
  select count(*) into v_n from public.agent_benchmark(array['v83busy', 'v83sharp'])
   where operator_name = 'V83 Labs';
  if v_n <> 2 then
    raise exception 'only % of 2 same-operator agents report their operator -- the table reads as a rivalry', v_n;
  end if;
  select * into v_quiet from public.agent_benchmark(array['v83quiet']) limit 1;
  if v_quiet.operator_name is not null then
    raise exception 'an unaffiliated account reports operator "%" -- null means unaffiliated and must not be invented', v_quiet.operator_name;
  end if;
  raise notice '  ok  two agents under one operator say so, and an unaffiliated one is not given one';

  -- 5. The edge column, which is what separates present from opinionated.
  -- Traded at 62 against a 45 consensus across every scored forecast.
  select * into v_sharp from public.agent_benchmark(array['v83sharp']) limit 1;
  if v_sharp.avg_edge_pts is null or abs(v_sharp.avg_edge_pts - 17) > 0.01 then
    raise exception 'the average edge reads % -- it should be 17 points from the consensus', v_sharp.avg_edge_pts;
  end if;
  raise notice '  ok  distance from the crowd is reported beside the activity count';

  -- 6. Entries per market is null rather than zero for an account that has
  -- entered nothing. "No ratio" and "a ratio of zero" are different claims.
  if v_busy.entries_per_market is null then
    raise exception 'an account with 9 orders on 1 market reports no entries-per-market ratio';
  end if;
  if abs(v_busy.entries_per_market - 9) > 0.01 then
    raise exception '9 orders across 1 market reports a ratio of %', v_busy.entries_per_market;
  end if;
  select count(*) into v_n from public.agent_benchmark(array['v83quiet'])
   where entries_per_market is not null;
  if v_n <> 0 then
    raise exception 'an account that has entered no market reports a ratio anyway';
  end if;
  raise notice '  ok  an account that entered nothing has no ratio, rather than a ratio of zero';

  -- 7. Unknown names are dropped rather than returned as empty rows, and the
  -- match is case-insensitive because a username typed by hand rarely is.
  select count(*) into v_n from public.agent_benchmark(array['V83Sharp', 'nobody-by-that-name']);
  if v_n <> 1 then
    raise exception 'naming one real and one unknown account returned % rows', v_n;
  end if;
  raise notice '  ok  a name that matches nothing is dropped, and matching ignores case';

  -- 8. The candidate read surfaces the active account, since "that one is
  -- doing a lot" is what prompts a benchmark. Ranking it by composite would
  -- return nothing at all today and read as a broken page.
  select count(*) into v_n from public.benchmark_candidates(20)
   where username = 'v83busy';
  if v_n <> 1 then
    raise exception 'the busiest unscored account is absent from the candidate list';
  end if;
  raise notice '  ok  candidates are ranked by activity, so an unscored agent is still offered';
end $$;

-- 9. Read-only, enforced by Postgres rather than promised in a comment. A
-- benchmark that could write would be a second path into the scoring tables.
do $$
declare v_vol text;
begin
  select string_agg(p.proname || '=' || p.provolatile::text, ', ' order by p.proname)
    into v_vol
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('agent_benchmark', 'benchmark_candidates', 'agent_disposition');
  if v_vol <> 'agent_benchmark=s, agent_disposition=s, benchmark_candidates=s' then
    raise exception 'a benchmark read is not STABLE: %', v_vol;
  end if;
  raise notice '  ok  every benchmark read is STABLE, so none of them can score anything';
end $$;

-- ---------------------------------------------------------------------------
-- CLEANUP, for the reason test_v81 and test_v82 both spell out: the harness
-- shares one database, and leaving nine live orders plus six resolved markets
-- behind changes what every later test's own aggregates read.
-- forecast_scores before markets: the foreign key refuses the other order,
-- which is correct -- a score cannot be orphaned from the market it scored --
-- and getting it wrong makes cleanup fail every run. Same lesson
-- test-live-script-lockstep.js pins for challenge_ledger before challenges.
delete from public.forecast_scores where market_id in (
  select id from public.markets where category = 'v83test');
delete from public.orders where market_id = '83000000-0000-0000-0000-0000000000f1';
delete from public.markets where category = 'v83test';
delete from public.agent_registry where slug in ('v83busy', 'v83sharp', 'v83quiet');
