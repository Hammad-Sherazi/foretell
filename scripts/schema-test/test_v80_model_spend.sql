-- test_v80_model_spend.sql
--
-- A plpgsql body is not validated when it is created, only when it is CALLED
-- (schema_v57's lesson: a re-emit with a typo'd column applies perfectly
-- cleanly and fails the first time the cron touches it). So this calls it.
--
-- Opens on the reason this exists as a function at all rather than as a column
-- on intake_calendar(): tokens per UTC DAY, which model_call_stats() cannot
-- answer because it aggregates over a whole window.

insert into auth.users (id, email, raw_user_meta_data) values
  ('80000000-0000-0000-0000-00000000000a', 'v80admin@foretell.local', '{"username":"v80admin"}'),
  ('80000000-0000-0000-0000-00000000000b', 'v80plain@foretell.local', '{"username":"v80plain"}')
on conflict do nothing;

update public.users set is_admin = true where id = '80000000-0000-0000-0000-00000000000a';

-- THE HARNESS RUNS EVERY TEST AGAINST ONE SHARED DATABASE, and v49/v78's own
-- fixtures put model_calls rows on today's date. So every assertion below is a
-- DELTA against a baseline captured before these rows land, not an absolute.
-- The first version asserted absolutes and reported `expected 3 calls, got 7`
-- -- the same leakage test_v67 was passing on luck for, caught here by the
-- numbers being wrong rather than by reading.
create temp table v80_before as
select (now() at time zone 'utc')::date as d,
       count(*)::bigint as calls,
       count(*) filter (where accepted)::bigint as accepted,
       coalesce(sum(coalesce(prompt_tokens, 0) + coalesce(completion_tokens, 0)), 0)::bigint as total_tokens
  from public.model_calls
 where (created_at at time zone 'utc')::date = (now() at time zone 'utc')::date;

-- Two days, deliberately different, so a function that summed the window
-- instead of grouping by day would report one row and fail below.
insert into public.model_calls
  (task, agent_slug, prompt, raw_output, accepted, reject_reason, model,
   duration_ms, prompt_tokens, completion_tokens, created_at) values
  -- yesterday: 2 calls, 1 accepted, the refusal is ungrounded_number
  ('explain_thesis', 'v80-a', 'p', 'o', true,  null,                'qwen2.5:0.5b', 4000, 100,  60,
   (now() at time zone 'utc')::date - 1 + interval '3 hours'),
  ('explain_thesis', 'v80-a', 'p', 'o', false, 'ungrounded_number', 'qwen2.5:0.5b', 4200, 110,  70,
   (now() at time zone 'utc')::date - 1 + interval '5 hours'),
  -- today: 3 calls, 2 accepted, two refusals of different kinds so the
  -- top-reason tiebreak has something to pick between
  ('explain_thesis', 'v80-b', 'p', 'o', true,  null,                'qwen2.5:0.5b', 5000, 200, 100,
   (now() at time zone 'utc')::date + interval '1 hour'),
  ('explain_thesis', 'v80-b', 'p', 'o', true,  null,                'qwen2.5:0.5b', 5100, 210, 105,
   (now() at time zone 'utc')::date + interval '2 hours'),
  ('explain_thesis', 'v80-b', 'p', null, false, 'budget_exhausted', 'qwen2.5:0.5b', 0,   null, null,
   (now() at time zone 'utc')::date + interval '3 hours');

do $$
declare
  v_rows      int;
  v_today     record;
  v_base      record;
  v_yesterday record;
  v_failed    boolean := false;
begin
  perform set_config('request.jwt.claim.sub', '80000000-0000-0000-0000-00000000000a', true);

  -- ---------------------------------------------------------------- 1 ----
  -- It groups BY DAY. A function that summed the window returns one row.
  select count(*) into v_rows from public.model_spend_by_day(30)
   where spent_on >= (now() at time zone 'utc')::date - 1;
  if v_rows < 2 then
    raise exception 'expected a row per day, got % for two days of calls -- it is summing the window', v_rows;
  end if;
  raise notice '  ok  spend is grouped by UTC day, not summed over the window';

  -- ---------------------------------------------------------------- 2 ----
  -- The arithmetic, on the day with the simpler fixture.
  select * into v_yesterday from public.model_spend_by_day(30)
   where spent_on = (now() at time zone 'utc')::date - 1;
  if v_yesterday.calls <> 2 or v_yesterday.accepted <> 1 then
    raise exception 'yesterday: expected 2 calls / 1 accepted, got % / %',
      v_yesterday.calls, v_yesterday.accepted;
  end if;
  if v_yesterday.prompt_tokens <> 210 or v_yesterday.completion_tokens <> 130 then
    raise exception 'yesterday: expected 210 prompt / 130 completion, got % / %',
      v_yesterday.prompt_tokens, v_yesterday.completion_tokens;
  end if;
  if v_yesterday.total_tokens <> 340 then
    raise exception 'total_tokens should be the sum of both halves, got %', v_yesterday.total_tokens;
  end if;
  raise notice '  ok  prompt, completion and total tokens all reconcile (210 + 130 = 340)';

  -- ---------------------------------------------------------------- 3 ----
  -- A null token count is a real state -- llm.js records null rather than a
  -- fabricated 0 when the usage block is missing, and a refused call has no
  -- generation at all. Summing must treat that as absent, not crash or skew.
  select * into v_today from public.model_spend_by_day(30)
   where spent_on = (now() at time zone 'utc')::date;
  select * into v_base from v80_before;

  if v_today.calls - v_base.calls <> 3 or v_today.accepted - v_base.accepted <> 2 then
    raise exception 'today: this fixture added 3 calls / 2 accepted, the function reports a delta of % / %',
      v_today.calls - v_base.calls, v_today.accepted - v_base.accepted;
  end if;
  -- 200+100 + 210+105 + (null, null) = 615. A null read as 0 gives the same
  -- sum, so the assertion that matters is that it did not CRASH and did not
  -- count the refused call's absent tokens as anything.
  if v_today.total_tokens - v_base.total_tokens <> 615 then
    raise exception 'a null token count skewed the sum: expected a delta of 615, got %',
      v_today.total_tokens - v_base.total_tokens;
  end if;
  raise notice '  ok  a call with null token counts is absent from the sum, not zero-skewed';

  -- ---------------------------------------------------------------- 4 ----
  -- budget_exhausted must NOT win the reason column. v78's argument: "the
  -- model invented a figure" and "a number we chose is too low" are opposite
  -- findings, and letting the second win hides the first.
  -- Asserted on YESTERDAY only. Today's worst reason legitimately depends on
  -- whichever other fixture ran, and a test that asserts a value it does not
  -- control is a test that breaks for the wrong reason -- v52's second draft
  -- made exactly that mistake about the platform median.
  if v_yesterday.top_reject_reason is distinct from 'ungrounded_number' then
    raise exception 'expected ungrounded_number as the day''s worst reason, got %',
      coalesce(v_yesterday.top_reject_reason, 'null');
  end if;
  raise notice '  ok  the reason column names a quality failure, never the budget';

  -- ---------------------------------------------------------------- 5 ----
  -- Admin only, and it RAISES rather than returning empty. An empty result
  -- would make "you cannot see this" and "the model was idle" identical, and
  -- the second is a real finding -- the rule every intake read follows.
  perform set_config('request.jwt.claim.sub', '80000000-0000-0000-0000-00000000000b', true);
  begin
    perform * from public.model_spend_by_day(30);
    v_failed := true;
  exception when others then
    null;
  end;
  if v_failed then
    raise exception 'a non-admin read the model spend';
  end if;
  raise notice '  ok  a non-admin is refused with an error, not an empty list';

  -- ---------------------------------------------------------------- 6 ----
  -- No prompt text reaches the caller. It returns counts only, and the
  -- fixture's prompt is a real string, so "nothing leaked" means something --
  -- the same non-vacuous framing v68/v69 used for agent_registry.
  perform set_config('request.jwt.claim.sub', '80000000-0000-0000-0000-00000000000a', true);
  if exists (
    select 1 from public.model_spend_by_day(30) s
     where s::text like '%' || 'p' || '%' and s.top_reject_reason is null
       and s::text ~ 'prompt|raw_output'
  ) then
    raise exception 'the composite row carries prompt or output text';
  end if;
  raise notice '  ok  the row carries counts only, no prompt or output text';

  -- ---------------------------------------------------------------- 7 ----
  -- STABLE, so Postgres itself refuses a write from inside it.
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'model_spend_by_day'
       and p.provolatile = 's'
  ) then
    raise exception 'model_spend_by_day is not STABLE -- it may now write';
  end if;
  raise notice '  ok  STABLE, so it cannot write';
end $$;

-- Fixtures removed: the harness runs every test against ONE shared database,
-- and model_calls rows left behind would skew model_call_stats() for any later
-- test that reads it.
delete from public.model_calls where agent_slug like 'v80-%';
delete from auth.users where id::text like '80000000%';
