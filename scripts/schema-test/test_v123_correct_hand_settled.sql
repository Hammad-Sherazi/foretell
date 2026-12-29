-- test_v123_correct_hand_settled.sql
--
-- A corrected market ends where it would have been had it settled that way
-- the first time: same balances, same fee, same scores. Compared with twins
-- settled correctly from the start.

insert into auth.users (id, email, raw_user_meta_data)
select ('12300000-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'v123u' || n || '@foretell.local',
       jsonb_build_object('username', 'v123u' || n) from generate_series(1, 9) n
on conflict do nothing;
update public.users set verified_at = now(), balance = 100000, created_at = now() - interval '60 days'
 where id::text like '12300000%';

insert into public.markets (id, question, creator_id, status, closes_at, proposed_outcome)
select ('12300000-0000-0000-0000-0000000001' || lpad(n::text, 2, '0'))::uuid, 'v123 market ' || n,
       '12300000-0000-0000-0000-000000000009', 'open', now() + interval '7 days', null from generate_series(1, 5) n
on conflict do nothing;

-- u1/u2 hold market 1 (wrong, corrected to NO), u3/u4 market 2 (settled NO).
-- u5/u6 hold market 3 (wrong, corrected to no result), u7/u8 market 4 (voided).
do $$
declare
  u constant text := '12300000-0000-0000-0000-0000000000';
  m constant text := '12300000-0000-0000-0000-0000000001';
  i int; v_yes uuid; v_no uuid; v_m uuid;
begin
  for i in 1..4 loop
    v_m := (m || lpad(i::text, 2, '0'))::uuid;
    v_yes := (u || lpad((2 * i - 1)::text, 2, '0'))::uuid;
    v_no := (u || lpad((2 * i)::text, 2, '0'))::uuid;
    insert into public.trades (market_id, kind, yes_price, no_price, qty, yes_user_id, no_user_id)
      values (v_m, 'mint', 60, 40, 10, v_yes, v_no);
    insert into public.positions (user_id, market_id, outcome, shares) values (v_yes, v_m, 'YES', 10), (v_no, v_m, 'NO', 10);
    insert into public.theses (market_id, author_id, outcome, title, body, status)
      values (v_m, v_yes, 'YES', 'v123 yes', 'v123 body yes', 'published'), (v_m, v_no, 'NO', 'v123 no', 'v123 body no', 'published');
  end loop;
end $$;

-- Separate transactions, so the deferred payout fee and bonus land as they do live.
select public._settle_market('12300000-0000-0000-0000-000000000101', 'YES');
select public._settle_market('12300000-0000-0000-0000-000000000102', 'NO');
select public._settle_market('12300000-0000-0000-0000-000000000103', 'YES');
select public._void_market('12300000-0000-0000-0000-000000000104');

-- The 81 paid no forecast bonus (they settled before it existed), so neither do these.
update public.users u set balance = balance - g.t, lifetime_granted = lifetime_granted - g.t
  from (select user_id, sum(amount_cents) t from public.conviction_grants where market_id::text like '12300000%' group by 1) g where g.user_id = u.id;
delete from public.conviction_grants where market_id::text like '12300000%';

select public._correct_result('12300000-0000-0000-0000-000000000101', 'NO', 'test');
select public._correct_result('12300000-0000-0000-0000-000000000103', 'VOID', 'test');
select public._correct_result('12300000-0000-0000-0000-000000000101', 'NO', 'test');   -- twice changes nothing

do $$
declare
  u constant text := '12300000-0000-0000-0000-0000000000';
  a bigint; b bigint; i int; n int; r record;
begin
  foreach i in array array[1, 2, 5, 6] loop
    select balance into a from public.users where id = (u || lpad(i::text, 2, '0'))::uuid;
    select balance into b from public.users where id = (u || lpad((i + 2)::text, 2, '0'))::uuid;
    if a <> b then raise exception 'v123: account % has % after the correction, its twin has %', i, a, b; end if;
  end loop;

  select count(*) into n from (
    select outcome, winning_outcome, brier_component, skill_component, timing_weight, composite from public.forecast_scores where market_id = '12300000-0000-0000-0000-000000000101'
    except
    select outcome, winning_outcome, brier_component, skill_component, timing_weight, composite from public.forecast_scores where market_id = '12300000-0000-0000-0000-000000000102') x;
  if n <> 0 then raise exception 'v123: % corrected score(s) differ from the twin', n; end if;
  if (select count(*) from public.forecast_scores where market_id = '12300000-0000-0000-0000-000000000101') <> 2 then raise exception 'v123: scores were lost'; end if;

  select status, winning_outcome into r from public.markets where id = '12300000-0000-0000-0000-000000000103';
  if r.status <> 'void' or r.winning_outcome is not null then raise exception 'v123: no result was not recorded'; end if;
  if exists (select 1 from public.forecast_scores where market_id = '12300000-0000-0000-0000-000000000103') then raise exception 'v123: a market with no result still counts as a score'; end if;
  if exists (select 1 from public.theses where market_id = '12300000-0000-0000-0000-000000000101'
              and result <> case outcome when 'NO' then 'called_it' else 'missed_it' end) then raise exception 'v123: a published case keeps the old mark'; end if;

  select count(*) into n from public.market_corrections where market_id::text like '12300000%';
  if n <> 2 then raise exception 'v123: % corrections on record, expected 2', n; end if;

  begin
    perform public._correct_result('12300000-0000-0000-0000-000000000102', 'NO', 'test');
    raise exception 'v123: a market that already says NO was corrected';
  exception when others then
    if sqlerrm like 'v123:%' then raise; end if;
  end;
  if has_function_privilege('authenticated', 'public._correct_result(uuid, text, text)', 'execute') then raise exception 'v123: anyone signed in can correct a result'; end if;
  raise notice 'ok  v123: a corrected market matches one settled right the first time';
end $$;
