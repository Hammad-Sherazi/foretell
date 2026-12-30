-- schema_v123: correct 81 markets settled YES against a posted NO.
--
-- Between 10 September and 14 November 2026 these markets were settled by
-- hand with a button that read "Settle YES", next to a posted result of NO.
-- Every one went to YES. See "Settling by hand" in AGENTS.md.
--
--   66 go to NO, the result that was posted.
--   15 news markets go to no result (50c a share, both sides). Their posted
--   NO rested on an empty answer from the news service, or on a count that
--   stops at 250 against a bar above 250, so neither side can be shown.
--
-- What moves, per market: the payout, the 2% fee on it, the called-it mark on
-- each published case, the winner of each challenge, and the accuracy rows.
-- What does not: trades, the fees on trades, orders, the posted result, the
-- stored reading and the date it settled.
--
-- Everything is written to market_corrections, which anyone can read. All or
-- nothing: any market that is not as expected stops the whole file. Running
-- it twice changes nothing the second time.

create table if not exists public.market_corrections (
  market_id uuid primary key references public.markets(id),
  was text not null,
  now_is text not null check (now_is in ('YES', 'NO', 'VOID')),
  reason text not null,
  -- [{user_id, payout_cents, fee_cents}]: what the balance moved by, and the
  -- part of it that is the fee on the payout.
  effects jsonb not null default '[]',
  corrected_at timestamptz not null default now()
);
alter table public.market_corrections enable row level security;
drop policy if exists "public read corrections" on public.market_corrections;
create policy "public read corrections" on public.market_corrections for select using (true);
grant select on public.market_corrections to anon, authenticated;

create or replace function public._correct_result(p_market_id uuid, p_to text, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_market public.markets%rowtype;
  v_h record;
  v_new bigint;
  v_fee_back bigint;
  v_fee_new bigint;
  v_bps int;
  v_charged boolean;
  v_effects jsonb := '[]';
begin
  if p_to not in ('YES', 'NO', 'VOID') then raise exception 'a correction goes to YES, NO or VOID'; end if;
  if exists (select 1 from public.market_corrections where market_id = p_market_id) then return; end if;

  select * into v_market from public.markets where id = p_market_id for update;
  if not found then return; end if;   -- not this database
  if v_market.status <> 'resolved' or v_market.winning_outcome is not distinct from p_to then
    raise exception 'market % is % / %, not a result to correct to %', p_market_id, v_market.status, v_market.winning_outcome, p_to;
  end if;
  -- Things this function does not know how to undo. None of the 81 has any.
  if exists (select 1 from public.conviction_grants where market_id = p_market_id) then
    raise exception 'market % paid a forecast bonus', p_market_id;
  end if;
  if exists (select 1 from public.challenges where market_id = p_market_id and stake_points > 0) then
    raise exception 'market % has a challenge with points on it', p_market_id;
  end if;
  if exists (select 1 from public.source_scores where market_id = p_market_id) then
    raise exception 'market % scored an outside source', p_market_id;
  end if;

  -- The fee is only charged to the new winners where the old ones paid it.
  select exists (select 1 from public.platform_fees where market_id = p_market_id and basis = 'payout'),
         max(rate_bps)
    into v_charged, v_bps
    from public.platform_fees where market_id = p_market_id and basis = 'payout';

  for v_h in
    select user_id,
           sum(case when outcome = v_market.winning_outcome then shares * 100 else 0 end)::bigint as paid,
           sum(case when p_to = 'VOID' then shares * 50 when outcome = p_to then shares * 100 else 0 end)::bigint as due
      from public.resolution_snapshots where market_id = p_market_id
     group by user_id order by user_id
  loop
    select coalesce(sum(collected_cents), 0) into v_fee_back
      from public.platform_fees where market_id = p_market_id and user_id = v_h.user_id and basis = 'payout';
    v_fee_new := 0;
    if p_to <> 'VOID' and v_charged and v_h.due > 0 then
      v_fee_new := round(v_h.due * v_bps / 10000.0);
    end if;
    v_new := (v_h.due - v_h.paid) + v_fee_back - v_fee_new;

    delete from public.platform_fees where market_id = p_market_id and user_id = v_h.user_id and basis = 'payout';
    if v_fee_new > 0 then
      insert into public.platform_fees (user_id, market_id, basis, gross_cents, rate_bps, assessed_cents, collected_cents)
        values (v_h.user_id, p_market_id, 'payout', v_h.due, v_bps, v_fee_new, v_fee_new);
    end if;
    update public.users set balance = balance + v_new where id = v_h.user_id and balance + v_new >= 0;
    if not found then raise exception 'account % cannot cover the correction on market %', v_h.user_id, p_market_id; end if;
    v_effects := v_effects || jsonb_build_object('user_id', v_h.user_id, 'payout_cents', v_h.due - v_h.paid, 'fee_cents', v_fee_back - v_fee_new);
  end loop;

  if p_to = 'VOID' then
    insert into public.void_refunds (market_id, user_id, outcome, shares, paid_cents)
      select market_id, user_id, outcome, shares, shares * 50 from public.resolution_snapshots where market_id = p_market_id;
    delete from public.resolution_snapshots where market_id = p_market_id;
    delete from public.forecast_scores where market_id = p_market_id;
    update public.markets set status = 'void', winning_outcome = null, voided_at = now() where id = p_market_id;
    update public.theses set result = 'void' where market_id = p_market_id and result in ('called_it', 'missed_it');
    update public.challenges set status = 'void', winner_id = null where market_id = p_market_id and winner_id is not null;
  else
    update public.markets set winning_outcome = p_to where id = p_market_id;
    update public.resolution_snapshots set winning_outcome = p_to where market_id = p_market_id;
    update public.forecast_scores fs
       set winning_outcome = p_to, brier_component = s.brier_component, skill_component = s.skill_component,
           timing_weight = s.timing_weight, composite = s.composite
      from (select f.id, x.* from public.forecast_scores f
              cross join lateral public.score_forecast(f.stated_probability, f.consensus_at_forecast, f.outcome = p_to) x
             where f.market_id = p_market_id) s
     where fs.id = s.id;
    update public.theses set result = case when outcome = p_to then 'called_it' else 'missed_it' end
     where market_id = p_market_id and result in ('called_it', 'missed_it');
    update public.challenges
       set winner_id = case when challenger_outcome = p_to then challenger_id else challenged_id end
     where market_id = p_market_id and winner_id is not null;
  end if;

  insert into public.market_corrections (market_id, was, now_is, reason, effects)
    values (p_market_id, v_market.winning_outcome, p_to, p_reason, v_effects);
end;
$$;
revoke all on function public._correct_result(uuid, text, text) from public, anon, authenticated;

select public._correct_result(c.id::uuid, c.now_is, case c.now_is
         when 'NO' then 'Settled YES by hand although the posted result was NO.'
         else 'Settled YES by hand. The posted NO rested on a news count that could not be relied on, so neither side is shown.' end)
  from (values
    ('119a2040-d776-45e7-8816-c4da53ca8cea', 'NO'),
    ('e6127909-d22a-41fa-808e-e31a3ebdb88b', 'NO'),
    ('6ee1c12e-eca6-47b9-a958-55c9cd6c6987', 'NO'),
    ('97f80d1e-ea0c-424d-be5f-b3b80ddaf27a', 'NO'),
    ('e33c9ab5-ce7c-467a-8afa-9b67b2678bcd', 'NO'),
    ('552938e7-b287-47a7-a651-8f2ad6f5130e', 'NO'),
    ('b443d714-4839-4c86-bbff-30aad178dad3', 'NO'),
    ('e061df5c-0a80-480c-b5f3-c01d63f0ee8a', 'NO'),
    ('d82a0991-2a85-4e70-93fe-1cab6da3c608', 'NO'),
    ('776bfefd-7bc4-4a2a-903c-fc5d5c786eae', 'NO'),
    ('4101f297-9399-4f92-94dd-1200ff42f537', 'NO'),
    ('90f4ab12-983b-4d43-8fbc-8221e93081dc', 'NO'),
    ('e2a2cb1a-da44-47f8-b009-a6ca996c8c43', 'NO'),
    ('facfa6ff-3c9e-4e4b-9651-89c21a7ab972', 'NO'),
    ('25888763-cfac-4957-9877-7227ff6a9df5', 'NO'),
    ('6c1866f6-927a-4cd9-b85d-e69607bfabcb', 'NO'),
    ('c9477c2c-eadd-4bee-bc6a-da19465db2b9', 'NO'),
    ('7164f5a6-1e3d-4180-bc0c-9ff3180021f4', 'NO'),
    ('1c2e381b-088a-4fa5-bbbb-d6239b852e57', 'NO'),
    ('72ed0065-8b8e-47bc-82f3-23035ed74b81', 'NO'),
    ('b21b5ff8-313a-47e6-a32a-54e4474e17af', 'NO'),
    ('a4d10e5a-1ba3-4ec8-b291-f25ecea52aae', 'NO'),
    ('dab983bc-7353-492b-9239-70ab3c1e8af5', 'NO'),
    ('ad7ce3b7-5cdf-4dff-bc82-0f4ccb6a9fb9', 'NO'),
    ('9fc4d903-9437-46c9-8218-c762eb00f5a0', 'NO'),
    ('a7d920e9-85f7-42a5-9187-fcb645a370d5', 'NO'),
    ('134d95af-bae4-4bcf-8846-e08fa23c03be', 'NO'),
    ('0bc289ec-30eb-4358-b69e-0cf292e936fb', 'NO'),
    ('800a322c-a445-4b7a-bd8f-c17b26f7ec64', 'NO'),
    ('24d1f151-0a2c-48ce-9d9f-b5eff87fd782', 'NO'),
    ('15887a84-6546-48e2-9d9d-71b1dc570e7a', 'NO'),
    ('88a4fa2c-42c0-4b5a-b6c2-3d950e7fa9e2', 'NO'),
    ('799562f8-2376-4742-8c8c-dda04a55fb13', 'NO'),
    ('889976b0-6271-4417-8125-efeb9d3df60f', 'NO'),
    ('2b576384-a065-4d02-8a58-35e4d48172c2', 'NO'),
    ('d74e5228-1df9-420c-b1d2-fec50707e649', 'NO'),
    ('3745ea37-d23f-4fc8-8c15-92f151da8079', 'NO'),
    ('8dc9db4c-b1fd-4656-96a6-0e5aaea64e0d', 'NO'),
    ('a0d1d4f7-aa52-4e1d-8fa7-e6781ba0c166', 'NO'),
    ('75742e99-93a2-4c1f-aa6d-9c71ed5b0b91', 'NO'),
    ('b82bb550-1ab6-4c54-b69f-3f909b9da81d', 'NO'),
    ('48efc6f9-7430-456f-b85e-db02cc761e38', 'NO'),
    ('8ee8ec95-1837-4080-bc07-41256927ccf8', 'NO'),
    ('11780f67-37c5-4bde-9fae-cb707ef77996', 'NO'),
    ('fa96f0ac-b569-4b0a-8797-3f509ac6d19a', 'NO'),
    ('8f7699ac-291a-45d6-b69c-0d18b2e8c0d8', 'NO'),
    ('8f0e9571-daa1-4b3b-b3ac-f3f35c238d55', 'NO'),
    ('443f338c-c5b2-49ea-9e8a-a84028606c3d', 'NO'),
    ('d61e3e59-82b8-48b2-8451-9b987b1b1a8e', 'NO'),
    ('58c75f4d-de0f-48b5-9641-7f6f71b63e8e', 'NO'),
    ('ed6b2c58-e91e-453b-be16-84b080cdb956', 'NO'),
    ('ebea7513-f656-42b1-a990-375b9338bf1c', 'NO'),
    ('896fcbcf-e6a3-413a-ae2b-768060399b15', 'NO'),
    ('603a48d7-db4a-41fc-9515-219982113626', 'NO'),
    ('a13fd21f-273b-448e-b296-00a45945d204', 'NO'),
    ('1dd89cf9-0cf5-4ac2-825e-ffe43ecf4000', 'NO'),
    ('b63a258d-6b50-4ad8-bb93-3253020e5761', 'NO'),
    ('b787b4c1-9033-463c-9d0f-f98ea42ab98b', 'NO'),
    ('9b748eca-6286-4b69-97d9-85d80227682a', 'NO'),
    ('c71b4c58-914f-4455-9074-5e06695b1f33', 'NO'),
    ('3042bfcf-d352-49a4-93b9-4165541702eb', 'NO'),
    ('a4107699-3a3e-4fa3-bba3-c03ceac01b5e', 'NO'),
    ('365cc207-8473-4edf-ad01-21c4577b9121', 'NO'),
    ('04c663d6-6bf8-405d-abd0-a7bb6441e6ad', 'NO'),
    ('bda0e659-6deb-429e-b7e8-110efd71a789', 'NO'),
    ('e099d343-8a64-4a27-bea3-4dc180908ba0', 'NO'),
    ('c45e37e7-e041-4ee2-a4ca-e02583bee07e', 'VOID'),
    ('e528c68e-dffd-4f30-8260-6c9260fa01f7', 'VOID'),
    ('2d367360-64d4-4fe9-b5cd-f688b1a6d0fc', 'VOID'),
    ('57c1a172-9933-465a-9ea2-a97fa4bd446a', 'VOID'),
    ('a3df6b6b-108c-458b-a068-33a80c9cf76e', 'VOID'),
    ('0410a859-98af-4fa8-a88d-3f1e9bf757cf', 'VOID'),
    ('37211426-8add-4a18-8470-e2254c6d8590', 'VOID'),
    ('dc836bf5-bc85-4701-8755-f6ef9f058c50', 'VOID'),
    ('9917dd91-b820-4c65-b80b-191035892613', 'VOID'),
    ('d88627a4-dbff-4e9d-8846-33b2f672dab8', 'VOID'),
    ('4e69532b-9b3d-453a-ade1-a7fcf46815c6', 'VOID'),
    ('b3d6e72f-941e-44a8-8a7f-5fe786a60997', 'VOID'),
    ('120de05b-d968-4836-82c3-1bda2de15c05', 'VOID'),
    ('86b84465-d971-4d9a-9d13-415c51bef99e', 'VOID'),
    ('995b7534-38fe-4855-81af-9f6ff0c59c61', 'VOID')
  ) as c(id, now_is);

select public.record_migration('schema_v123_correct_hand_settled.sql');
