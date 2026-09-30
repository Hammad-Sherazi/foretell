-- test_v76_agent_directives.sql
--
-- Opens on the boundary, because that is the thing this migration is most
-- likely to lose: a directive must be able to say "look at this" and must
-- NOT be able to say "buy YES at 62". Everything else here is ordinary
-- queue mechanics.

insert into auth.users (id, email, raw_user_meta_data) values
  ('76000000-0000-0000-0000-00000000000a', 'v76planner@foretell.local', '{"username":"v76planner"}'),
  ('76000000-0000-0000-0000-00000000000b', 'v76agent@foretell.local',   '{"username":"v76agent"}'),
  ('76000000-0000-0000-0000-00000000000c', 'v76other@foretell.local',   '{"username":"v76other"}'),
  ('76000000-0000-0000-0000-00000000000d', 'v76admin@foretell.local',   '{"username":"v76admin"}')
on conflict do nothing;

update public.users
   set verified_at = now(), created_at = now() - interval '60 days'
 where id::text like '76000000%';
update public.users set can_plan = true  where id = '76000000-0000-0000-0000-00000000000a';
update public.users set can_plan = false where id = '76000000-0000-0000-0000-00000000000b';
update public.users set is_admin = true  where id = '76000000-0000-0000-0000-00000000000d';

-- One open market for the review-directive cases, and one already closed
-- for the "nothing to review" case.
insert into public.markets (id, creator_id, question, description, status, yes_price, no_price, closes_at, category)
values
  ('76a00000-0000-0000-0000-000000000001', '76000000-0000-0000-0000-00000000000a',
   'Will BTC be above $77,259 in 24 hours?', 'v76 fixture', 'open', 30, 70, now() + interval '20 hours', 'v76test'),
  ('76a00000-0000-0000-0000-000000000002', '76000000-0000-0000-0000-00000000000a',
   'Will SOL be below $101 in 24 hours?', 'v76 fixture, past its close', 'open', 50, 50, now() - interval '1 hour', 'v76test')
on conflict do nothing;

do $$
declare
  v_planner uuid := '76000000-0000-0000-0000-00000000000a';
  v_agent   uuid := '76000000-0000-0000-0000-00000000000b';
  v_other   uuid := '76000000-0000-0000-0000-00000000000c';
  v_admin   uuid := '76000000-0000-0000-0000-00000000000d';
  v_open    uuid := '76a00000-0000-0000-0000-000000000001';
  v_closed  uuid := '76a00000-0000-0000-0000-000000000002';
  d  public.agent_directives;
  d2 public.agent_directives;
  v_n   int;
  v_n2  int;
  v_bool boolean;

begin
  -- ==================================================================
  -- THE BOUNDARY. A directive carries a subject and a template. There is
  -- deliberately no column it could put a side, a price or a size in --
  -- comments do not hold a line, an absent column does.
  -- ==================================================================
  select count(*) into v_n
    from information_schema.columns
   where table_schema = 'public' and table_name = 'agent_directives'
     and (column_name ~ '(side|outcome|price|qty|quantity|size|stake)');
  if v_n <> 0 then
    raise exception 'FAIL (v76): agent_directives has % column(s) that could carry a trading decision', v_n;
  end if;

  -- And no route from the writers to one either. Same crude scan v44 uses
  -- on its own RPCs: it exists to trip a future edit and force an argument.
  select count(*) into v_n
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('file_directive', 'claim_directive', 'complete_directive')
     and (p.prosrc ~* 'place_order|submit_bot_signal|match_mint|match_secondary|balance *=');
  if v_n <> 0 then
    raise exception 'FAIL (v76): a directive function reaches into money-moving code';
  end if;
  raise notice '  ok  a directive cannot express a trade, by construction';

  -- ==================================================================
  -- THE TEMPLATE IS CHECKED AGAINST A FIXED LIST. orchestrator.js does
  -- require(handler + '.js'), and a directive is written by a process that
  -- just read text off the public internet -- a LESS trusted input than a
  -- registration form, not a more trusted one.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_planner::text, true);
  begin
    perform public.file_directive('create_market', 'crypto', '../../etc/passwd', 'bitcoin');
    raise exception 'FAIL (v76): an arbitrary template string was accepted';
  exception when others then
    if sqlerrm like 'FAIL (v76)%' then raise; end if;
    if sqlerrm not like '%template%' and sqlerrm not like '%violates check%' then raise; end if;
  end;
  raise notice '  ok  a template outside the known set is refused';

  -- ==================================================================
  -- THE CAPABILITY GATE. Filing work for every agent on the platform is
  -- not something any authenticated account may do.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_agent::text, true);
  begin
    perform public.file_directive('create_market', 'news', 'news_mention_count', 'UN General Assembly');
    raise exception 'FAIL (v76): an account without can_plan filed a directive';
  exception when others then
    if sqlerrm like 'FAIL (v76)%' then raise; end if;
    if sqlerrm not like '%not authorized%' then raise; end if;
  end;
  raise notice '  ok  filing a directive needs can_plan';

  -- ==================================================================
  -- A REVIEW DIRECTIVE MUST NAME A TRADEABLE MARKET. Telling an agent to
  -- go and look at a market schema_v36's trigger will refuse an order on
  -- is a dead button, which this codebase's own rule forbids.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_planner::text, true);
  begin
    perform public.file_directive('review_market', 'crypto', null, null, v_closed, 'past its close');
    raise exception 'FAIL (v76): a directive was filed against a market past its close';
  exception when others then
    if sqlerrm like 'FAIL (v76)%' then raise; end if;
    if sqlerrm not like '%not open for trading%' then raise; end if;
  end;
  raise notice '  ok  a review directive on an unbiddable market is refused';

  -- ==================================================================
  -- THE SHAPE CONSTRAINT. A create directive needs a subject and a
  -- template; a review directive needs a market. A row whose halves can
  -- disagree is a row nothing can trust.
  -- ==================================================================
  begin
    perform public.file_directive('create_market', 'news', null, 'UN General Assembly');
    raise exception 'FAIL (v76): a create directive with no template was accepted';
  exception when others then
    if sqlerrm like 'FAIL (v76)%' then raise; end if;
    if sqlerrm not like '%directive_shape_matches_kind%' then raise; end if;
  end;
  raise notice '  ok  a directive must be shaped like its own kind';

  -- ==================================================================
  -- THE HAPPY PATH, AND THE REFRESH. A planner runs hourly and will keep
  -- noticing the same subject. Six stacked directives for one subject
  -- would have six agents open six identical markets -- the duplicate-
  -- fixture bug again. One row, refreshed.
  -- ==================================================================
  d := public.file_directive('create_market', 'news', 'news_mention_count', 'UN General Assembly',
        null, 'named in 40 articles in 12h', '{"articles": 40}'::jsonb);
  if d.id is null then raise exception 'FAIL (v76): a valid directive was not filed'; end if;

  d2 := public.file_directive('create_market', 'news', 'news_mention_count', '  un general assembly  ',
        null, 'named in 61 articles in 12h', '{"articles": 61}'::jsonb);
  if d2.id <> d.id then
    raise exception 'FAIL (v76): the same subject stacked a second open directive instead of refreshing';
  end if;
  if (d2.evidence->>'articles')::int <> 61 then
    raise exception 'FAIL (v76): a refresh did not carry the newer evidence (got %)', d2.evidence->>'articles';
  end if;
  raise notice '  ok  the same subject refreshes one directive rather than stacking';

  -- ==================================================================
  -- CLAIMING. Exactly one account gets a given directive, and an empty
  -- queue is not an error -- a handler with nothing to do is behaving
  -- correctly, the lesson v67 and v70 both had to learn.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_agent::text, true);
  d := public.claim_directive('news', 'create_market');
  if d.id is null then raise exception 'FAIL (v76): a filed directive could not be claimed'; end if;
  if d.claimed_at is null then raise exception 'FAIL (v76): a claim was not timestamped'; end if;

  perform set_config('request.jwt.claim.sub', v_other::text, true);
  d2 := public.claim_directive('news', 'create_market');
  if d2.id is not null then
    raise exception 'FAIL (v76): a second account claimed an already-claimed directive';
  end if;
  raise notice '  ok  a directive is claimed once, and an empty queue returns no row';

  -- Claiming does not need can_plan: doing the work is not deciding what
  -- the work is, and every category handler has to be able to drain this
  -- queue without being allowed to fill it. v76agent's can_plan is false
  -- and it just claimed one.
  select can_plan into v_bool from public.users where id = v_agent;
  if v_bool then raise exception 'FAIL (v76): fixture drift -- the claiming account has can_plan'; end if;
  raise notice '  ok  draining the queue does not require permission to fill it';

  -- ==================================================================
  -- COMPLETION IS THE CLAIMER'S ONLY. An agent marking someone else's
  -- work done would make throughput meaningless.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_other::text, true);
  begin
    perform public.complete_directive(d.id, null);
    raise exception 'FAIL (v76): an account completed a directive it never claimed';
  exception when others then
    if sqlerrm like 'FAIL (v76)%' then raise; end if;
    if sqlerrm not like '%claimed by this account%' then raise; end if;
  end;

  perform set_config('request.jwt.claim.sub', v_agent::text, true);
  d2 := public.complete_directive(d.id, v_open);
  if d2.acted_at is null or d2.result_market_id <> v_open then
    raise exception 'FAIL (v76): completing a directive did not record what came of it';
  end if;
  raise notice '  ok  only the claimer completes, and the market it produced is recorded';

  -- ==================================================================
  -- A CLAIMED SUBJECT CAN COME BACK. The unique index covers unclaimed
  -- rows only, on purpose: a topic recurring once its market resolved is
  -- fine and intended, the same distinction news-factory's own dedup
  -- draws. If this failed, a subject would be askable exactly once ever.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_planner::text, true);
  d := public.file_directive('create_market', 'news', 'news_mention_count', 'UN General Assembly',
        null, 'still running hot', '{"articles": 55}'::jsonb);
  if d.claimed_by is not null then
    raise exception 'FAIL (v76): re-filing returned the already-claimed row instead of a fresh directive';
  end if;
  raise notice '  ok  a subject whose directive was used can be filed again';

  -- ==================================================================
  -- THROUGHPUT. A queue nobody drains is the same failure as an RPC
  -- nobody calls, and this is the number that says so.
  -- ==================================================================
  select acted into v_n from public.directive_throughput(7)
   where category = 'news' and kind = 'create_market';
  if coalesce(v_n, 0) < 1 then
    raise exception 'FAIL (v76): throughput reported % acted directives, expected at least 1', v_n;
  end if;
  raise notice '  ok  throughput reports what was filed, claimed and acted on';

  -- ==================================================================
  -- GOVERNANCE. schema_v43 added a capability column with no way for an
  -- admin to set it and it got flipped by hand in the SQL editor. This
  -- migration adds the column and its governance together.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_admin::text, true);
  perform public.admin_set_capability(v_agent, 'plan', true);
  select can_plan into v_bool from public.users where id = v_agent;
  if not coalesce(v_bool, false) then
    raise exception 'FAIL (v76): admin_set_capability did not grant plan';
  end if;
  -- And the branches that existed before still work -- this function was
  -- re-emitted, and v64 is the standing lesson about what a re-transcribed
  -- function silently loses.
  perform public.admin_set_capability(v_agent, 'write_reports', true);
  perform public.admin_set_capability(v_agent, 'propose_markets', true);
  begin
    perform public.admin_set_capability(v_agent, 'teleport', true);
    raise exception 'FAIL (v76): an unknown capability was accepted';
  exception when others then
    if sqlerrm like 'FAIL (v76)%' then raise; end if;
    if sqlerrm not like '%unknown capability%' then raise; end if;
  end;
  raise notice '  ok  can_plan is admin-governed, and the older branches survived the re-emit';

  -- ==================================================================
  -- THE NEW MODEL TASK NAME. schema_v49's constraint is compared against
  -- what agents/lib/llm.js emits by scripts/test-llm-guardrails.js, in
  -- both directions, so this half has to be here for that half to pass.
  -- ==================================================================
  insert into public.model_calls (task, prompt, raw_output, accepted, model)
  values ('select_from', 'which of these deserve a market', '{"picks":[1,3]}', true, 'qwen2.5:0.5b');
  raise notice '  ok  select_from is an allowed model task';

  -- ==================================================================
  -- PRUNING. Ungated and deterministic, same shape as
  -- expire_stale_challenges(). It must take only genuinely abandoned
  -- rows: deleting a claimed directive would erase the audit trail of
  -- work that actually happened.
  -- ==================================================================
  update public.agent_directives
     set expires_at = now() - interval '72 hours'
   where category = 'news' and claimed_by is null;
  select count(*) into v_n from public.agent_directives where acted_at is not null;
  perform public.prune_expired_directives();
  select count(*) into v_n2 from public.agent_directives where acted_at is not null;
  if v_n2 <> v_n then
    raise exception 'FAIL (v76): pruning deleted an acted-on directive (% -> %)', v_n, v_n2;
  end if;
  if exists (select 1 from public.agent_directives
              where claimed_by is null and expires_at <= now() - interval '48 hours') then
    raise exception 'FAIL (v76): pruning left a long-abandoned directive behind';
  end if;
  raise notice '  ok  pruning takes abandoned directives and spares the record of real work';

  perform set_config('request.jwt.claim.sub', '', true);
end $$;

-- The table is publicly readable -- why a market exists is the point --
-- and writable by nobody through a policy.
do $$
declare v_n int;
begin
  select count(*) into v_n from pg_policies
   where schemaname = 'public' and tablename = 'agent_directives'
     and cmd <> 'SELECT';
  if v_n <> 0 then
    raise exception 'FAIL (v76): agent_directives has % non-SELECT policy/policies', v_n;
  end if;

  select count(*) into v_n from information_schema.role_table_grants
   where table_schema = 'public' and table_name = 'agent_directives'
     and grantee in ('anon', 'authenticated')
     and privilege_type <> 'SELECT';
  if v_n <> 0 then
    raise exception 'FAIL (v76): anon/authenticated hold % write grant(s) on agent_directives', v_n;
  end if;
  raise notice '  ok  directives are public to read and writable only through the gated functions';
end $$;

-- ---------------------------------------------------------------------
-- Clean up the fixture markets.
--
-- The harness runs every test against ONE shared database, so a fixture
-- left behind is a fixture some later test trips over -- and this one
-- deliberately creates the most awkward possible row: a market with
-- status 'open' whose closes_at has already passed, which is exactly what
-- schema_v36's trigger refuses orders on. Left in place it failed a later
-- suite that legitimately picks an open market and trades it. The markets
-- are also tagged `v76test` rather than `crypto` so no handler-shaped
-- query claims them while they exist.
--
-- Deleting the markets cascades the review directives that reference
-- them; the create directives are removed by category.
delete from public.agent_directives where category in ('news', 'v76test');
delete from public.markets where id::text like '76a00000%';
