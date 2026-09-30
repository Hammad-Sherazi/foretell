-- test_v66_decay_dry_run.sql
--
-- The assertion that matters: a dry run must predict the real sweep
-- EXACTLY. A preview that is computed differently from the thing it
-- previews is worse than no preview, because it will be trusted.

insert into auth.users (id, email, raw_user_meta_data) values
  ('66000000-0000-0000-0000-00000000000a', 'v66idle@foretell.local', '{"username":"v66idle"}'),
  ('66000000-0000-0000-0000-00000000000b', 'v66mkr@foretell.local',  '{"username":"v66mkr"}'),
  ('66000000-0000-0000-0000-00000000000c', 'v66broke@foretell.local','{"username":"v66broke"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 200000, lifetime_granted = 200000,
       created_at = now() - interval '60 days'
 where id::text like '66000000%';
update public.users set balance = 2000, lifetime_granted = 100000
 where id = '66000000-0000-0000-0000-00000000000c';

insert into public.markets (id, question, creator_id, status, closes_at) values
  ('66000000-0000-0000-0000-0000000000f1', 'v66 market',
   '66000000-0000-0000-0000-00000000000b', 'open', now() + interval '30 days')
on conflict do nothing;

insert into public.orders (user_id, market_id, outcome, side, price, qty, status, created_at) values
  ('66000000-0000-0000-0000-00000000000a', '66000000-0000-0000-0000-0000000000f1', 'YES', 'buy', 40, 1, 'open', now() - interval '40 days');

do $$
declare
  v_idle  uuid := '66000000-0000-0000-0000-00000000000a';
  v_broke uuid := '66000000-0000-0000-0000-00000000000c';
  v_preview record;
  v_real record;
  v_bal bigint;
  v_rows int;
  v_need record;
begin
  -- ------------------------------------------------------------------
  -- A dry run takes nothing.
  -- ------------------------------------------------------------------
  select * into v_preview from public.decay_idle_balances(true) where user_id = v_idle;
  if v_preview.decay_cents is null then
    raise exception 'FAIL (v66): the dry run reported nothing for a dormant account';
  end if;
  if v_preview.applied then
    raise exception 'FAIL (v66): a dry run reported itself as applied';
  end if;

  select balance into v_bal from public.users where id = v_idle;
  if v_bal <> 200000 then
    raise exception 'FAIL (v66): the dry run moved a real balance (%)', v_bal;
  end if;
  select count(*)::int into v_rows from public.grants where user_id = v_idle and kind = 'decay';
  if v_rows <> 0 then
    raise exception 'FAIL (v66): the dry run wrote a grant row';
  end if;
  raise notice '  ok  a dry run reports and takes nothing at all';

  -- ------------------------------------------------------------------
  -- THE POINT: the preview and the real sweep agree exactly. Same
  -- account, same cents. A preview computed a second way would drift
  -- from what it claims to predict, and nobody would find out until a
  -- balance moved by an amount nobody was shown.
  -- ------------------------------------------------------------------
  select * into v_real from public.decay_idle_balances(false) where user_id = v_idle;
  if v_real.decay_cents <> v_preview.decay_cents then
    raise exception 'FAIL (v66): preview said % cents, the sweep took % -- the preview is a lie',
      v_preview.decay_cents, v_real.decay_cents;
  end if;
  if not v_real.applied then
    raise exception 'FAIL (v66): a real sweep reported itself as a dry run';
  end if;
  if v_real.balance_before <> v_preview.balance_before then
    raise exception 'FAIL (v66): preview and sweep disagree on the starting balance';
  end if;
  raise notice '  ok  the preview predicts the sweep exactly (%c on a % balance)',
    v_real.decay_cents, v_real.balance_before;

  select balance into v_bal from public.users where id = v_idle;
  if v_bal <> 200000 - v_real.decay_cents then
    raise exception 'FAIL (v66): the sweep did not take what it reported (% vs %)',
      200000 - v_bal, v_real.decay_cents;
  end if;
  raise notice '  ok  the sweep took exactly what it reported';

  -- ------------------------------------------------------------------
  -- The safety nets agents could never reach. account_needs_topup()
  -- answers the question the orchestrator has to ask before claiming,
  -- since claim_daily() refuses inside its own cooldown.
  -- ------------------------------------------------------------------
  select * into v_need from public.account_needs_topup(v_broke);
  if not v_need.can_claim_daily then
    raise exception 'FAIL (v66): an account that never claimed cannot claim';
  end if;
  if not v_need.eligible_for_relief then
    raise exception 'FAIL (v66): an account at $20 is not eligible for relief (total %)',
      v_need.total_value;
  end if;
  raise notice '  ok  a broke account is told it can claim both taps';

  -- Claiming really does flip the answer, so the orchestrator cannot
  -- loop claiming the same grant every hour.
  perform set_config('request.jwt.claim.sub', v_broke::text, true);
  perform public.claim_daily();
  perform set_config('request.jwt.claim.sub', '', true);
  select * into v_need from public.account_needs_topup(v_broke);
  if v_need.can_claim_daily then
    raise exception 'FAIL (v66): still claimable immediately after claiming';
  end if;
  if v_need.next_daily_at is null then
    raise exception 'FAIL (v66): no next-claim time reported after a claim';
  end if;
  raise notice '  ok  after claiming it reports the cooldown, not another claim';

  -- A funded, active account needs no relief -- the floor is a floor,
  -- not a subsidy anyone can take.
  select * into v_need from public.account_needs_topup(v_idle);
  if v_need.eligible_for_relief then
    raise exception 'FAIL (v66): a funded account was offered bankruptcy relief';
  end if;
  raise notice '  ok  a funded account is not offered relief';

  raise notice 'ALL v66 TESTS PASSED';
end $$;
