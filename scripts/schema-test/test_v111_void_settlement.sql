-- test_v111_void_settlement.sql
--
-- A market with no answer pays 50c a share on both sides, refunds what is
-- still resting, scores nothing and hands every escrowed point back.

insert into auth.users (id, email, raw_user_meta_data) values
  ('11100000-0000-0000-0000-00000000000a', 'v111yes@foretell.local',   '{"username":"v111yes"}'),
  ('11100000-0000-0000-0000-00000000000b', 'v111no@foretell.local',    '{"username":"v111no"}'),
  ('11100000-0000-0000-0000-00000000000c', 'v111maker@foretell.local', '{"username":"v111maker"}'),
  ('11100000-0000-0000-0000-00000000000d', 'v111admin@foretell.local', '{"username":"v111admin"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 100000, challenge_points = 100,
       created_at = now() - interval '60 days'
 where id::text like '11100000%';
update public.users set is_admin = true where id = '11100000-0000-0000-0000-00000000000d';

insert into public.markets (id, question, creator_id, status, closes_at) values
  ('11100000-0000-0000-0000-000000000101', 'v111 washed-out match', '11100000-0000-0000-0000-00000000000c', 'open', now() + interval '7 days'),
  ('11100000-0000-0000-0000-000000000102', 'v111 admin void',       '11100000-0000-0000-0000-00000000000c', 'open', now() + interval '7 days'),
  ('11100000-0000-0000-0000-000000000103', 'v111 normal market',    '11100000-0000-0000-0000-00000000000c', 'open', now() + interval '7 days')
on conflict do nothing;

do $$
declare
  v_yes   uuid := '11100000-0000-0000-0000-00000000000a';
  v_no    uuid := '11100000-0000-0000-0000-00000000000b';
  v_maker uuid := '11100000-0000-0000-0000-00000000000c';
  v_admin uuid := '11100000-0000-0000-0000-00000000000d';
  v_m     uuid := '11100000-0000-0000-0000-000000000101';
  v_m2    uuid := '11100000-0000-0000-0000-000000000102';
  v_m3    uuid := '11100000-0000-0000-0000-000000000103';
  v_ch public.challenges%rowtype;
  v_row public.markets%rowtype;
  v_yes_before bigint; v_no_before bigint;
  v_yes_after bigint; v_no_after bigint;
  v_yes_sh int; v_no_sh int; v_rest int;
  v_n int; v_pts_a int; v_pts_b int;
  v_board jsonb;
  v_err text;
begin
  -- A mint: YES 60 + NO 45 >= 100. YES also leaves a second bid resting.
  perform set_config('request.jwt.claim.sub', v_yes::text, true);
  perform public.place_order(v_m, 'YES', 'buy', 60, 5);
  perform set_config('request.jwt.claim.sub', v_no::text, true);
  perform public.place_order(v_m, 'NO', 'buy', 45, 5);
  perform set_config('request.jwt.claim.sub', v_yes::text, true);
  perform public.place_order(v_m, 'YES', 'buy', 20, 4);

  select coalesce(sum(shares), 0) into v_yes_sh from public.positions where market_id = v_m and user_id = v_yes;
  select coalesce(sum(shares), 0) into v_no_sh  from public.positions where market_id = v_m and user_id = v_no;
  if v_yes_sh = 0 or v_no_sh = 0 then
    raise exception 'FAIL (v111): fixture minted nothing (yes=%, no=%)', v_yes_sh, v_no_sh;
  end if;
  select coalesce(sum((qty - filled) * price), 0) into v_rest
    from public.orders where market_id = v_m and user_id = v_yes and status = 'open' and side = 'buy';

  -- A published thesis, and a staked duel both sides agreed to.
  insert into public.theses (market_id, outcome, author_id, title, body, status)
    values (v_m, 'NO', v_no, 'v111 rain', 'v111 body', 'published');
  perform set_config('request.jwt.claim.sub', v_yes::text, true);
  v_ch := public.create_challenge(v_m, v_no, 'NO', null, null, 25);
  perform set_config('request.jwt.claim.sub', v_no::text, true);
  v_ch := public.accept_challenge(v_ch.id);

  select balance into v_yes_before from public.users where id = v_yes;
  select balance into v_no_before  from public.users where id = v_no;

  -- Only YES, NO or VOID.
  begin
    perform set_config('request.jwt.claim.sub', v_maker::text, true);
    perform public.propose_resolution(v_m, 'MAYBE');
    raise exception 'FAIL (v111): an unknown outcome was accepted';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v111)%' then raise; end if;
  end;
  raise notice '  ok  an outcome other than YES, NO or VOID is refused';

  -- The creator proposes VOID through the ordinary window.
  perform set_config('request.jwt.claim.sub', v_maker::text, true);
  v_row := public.propose_resolution(v_m, 'VOID', '{"reason":"abandoned"}'::jsonb);
  if v_row.status <> 'pending_resolution' or v_row.proposed_outcome <> 'VOID' then
    raise exception 'FAIL (v111): VOID did not enter the challenge window (%, %)', v_row.status, v_row.proposed_outcome;
  end if;
  begin
    perform public.finalize_resolution(v_m);
    raise exception 'FAIL (v111): a void skipped the challenge window';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v111)%' then raise; end if;
  end;
  raise notice '  ok  a void waits out the same 24h window as any other outcome';

  update public.markets set proposed_at = now() - interval '25 hours' where id = v_m;
  v_row := public.finalize_resolution(v_m);
  if v_row.status <> 'void' or v_row.winning_outcome is not null then
    raise exception 'FAIL (v111): finalize left status=% winning=%', v_row.status, v_row.winning_outcome;
  end if;
  raise notice '  ok  a finalized void is status void with no winning outcome';

  -- 50c a share both ways, plus the resting bid back.
  select balance into v_yes_after from public.users where id = v_yes;
  select balance into v_no_after  from public.users where id = v_no;
  if v_yes_after - v_yes_before <> v_yes_sh * 50 + v_rest then
    raise exception 'FAIL (v111): YES holder got % back, expected % (shares) + % (resting bid)',
      v_yes_after - v_yes_before, v_yes_sh * 50, v_rest;
  end if;
  if v_no_after - v_no_before <> v_no_sh * 50 then
    raise exception 'FAIL (v111): NO holder got % back, expected %', v_no_after - v_no_before, v_no_sh * 50;
  end if;
  raise notice '  ok  every share pays 50c, YES and NO alike, and a resting bid is refunded';

  select count(*) into v_n from public.positions where market_id = v_m and shares > 0;
  if v_n <> 0 then raise exception 'FAIL (v111): % positions survived the void', v_n; end if;
  select coalesce(sum(paid_cents), 0) into v_n from public.void_refunds where market_id = v_m;
  if v_n <> (v_yes_sh + v_no_sh) * 50 then
    raise exception 'FAIL (v111): void_refunds records % cents, paid %', v_n, (v_yes_sh + v_no_sh) * 50;
  end if;
  raise notice '  ok  positions are zeroed and void_refunds records exactly what was paid';

  -- Nothing is scored, and no payout fee is taken.
  select count(*) into v_n from public.resolution_snapshots where market_id = v_m;
  if v_n <> 0 then raise exception 'FAIL (v111): % resolution_snapshots on a void market', v_n; end if;
  select count(*) into v_n from public.forecast_scores where market_id = v_m;
  if v_n <> 0 then raise exception 'FAIL (v111): % forecast_scores on a void market -- it was scored', v_n; end if;
  raise notice '  ok  a void writes no snapshot and no forecast score, so no score moves and no payout fee';

  select count(*) into v_n from public.theses where market_id = v_m and result = 'void';
  if v_n <> 1 then raise exception 'FAIL (v111): the thesis was not stamped void'; end if;
  raise notice '  ok  a published thesis on a void market is stamped void, not called or missed';

  select status into v_err from public.challenges where id = v_ch.id;
  select challenge_points into v_pts_a from public.users where id = v_yes;
  select challenge_points into v_pts_b from public.users where id = v_no;
  if v_err <> 'void' or v_pts_a <> 100 or v_pts_b <> 100 then
    raise exception 'FAIL (v111): duel status=% points=%/% -- both stakes must come back', v_err, v_pts_a, v_pts_b;
  end if;
  raise notice '  ok  a staked duel on a void market returns both stakes and names no winner';

  -- No new calls on a market with no answer. Predictions are refused by
  -- schema_v36's own guard, which reads any status but 'open'; theses had
  -- no guard until this migration.
  begin
    perform set_config('request.jwt.claim.sub', v_no::text, true);
    perform public.submit_prediction(v_m, 'YES', 60, null);
    raise exception 'FAIL (v111): a prediction was taken on a void market';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v111)%' then raise; end if;
  end;
  begin
    insert into public.theses (market_id, outcome, author_id, title, body, status)
      values (v_m, 'YES', v_no, 'v111 after', 'v111 body', 'published');
    raise exception 'FAIL (v111): a thesis was written on a void market';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v111)%' then raise; end if;
    if v_err not like '%voided%' then raise exception 'FAIL (v111): wrong refusal: %', v_err; end if;
  end;
  raise notice '  ok  nothing new can be forecast or argued on a void market';

  -- A thesis still in review when the market was voided is stamped on publish.
  insert into public.theses (market_id, outcome, author_id, title, body, status)
    values (v_m3, 'YES', v_no, 'v111 late', 'v111 body', 'pending_review');
  perform set_config('request.jwt.claim.sub', v_admin::text, true);
  perform public.admin_resolve_market(v_m3, 'VOID');
  update public.theses set status = 'published' where market_id = v_m3;
  select count(*) into v_n from public.theses where market_id = v_m3 and result = 'void';
  if v_n <> 1 then raise exception 'FAIL (v111): a thesis published after the void was left unstamped'; end if;
  raise notice '  ok  a thesis published after its market was voided is stamped void';

  -- Admin path, and no second settlement.
  v_row := public.admin_resolve_market(v_m2, 'VOID');
  if v_row.status <> 'void' then raise exception 'FAIL (v111): admin void left %', v_row.status; end if;
  begin
    perform public.admin_resolve_market(v_m2, 'YES');
    raise exception 'FAIL (v111): a void market was settled a second time';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v111)%' then raise; end if;
  end;
  raise notice '  ok  an admin can void, and a void market cannot then be settled YES';

  -- The board counts a void as settled, not as open.
  v_board := public.market_board(500, null);
  if exists (select 1 from jsonb_array_elements(v_board -> 'markets') e
              where e ->> 'id' = v_m::text and e ->> 'status' <> 'void') then
    raise exception 'FAIL (v111): the board shows the void market as something else';
  end if;
  if not exists (select 1 from jsonb_array_elements(v_board -> 'markets') e where e ->> 'id' = v_m::text) then
    raise exception 'FAIL (v111): the board dropped the void market entirely';
  end if;
  select count(*) into v_n from public.markets where status in ('resolved', 'void');
  if (v_board ->> 'settled_total')::int <> v_n then
    raise exception 'FAIL (v111): settled_total % but % markets are resolved or void -- voids are not counted as settled',
      v_board ->> 'settled_total', v_n;
  end if;
  raise notice '  ok  the board lists a void market among the settled ones';
end $$;
