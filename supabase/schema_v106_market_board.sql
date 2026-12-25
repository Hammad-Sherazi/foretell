-- schema_v106_market_board.sql
--
-- The board's figures, counted where the rows are.
--
-- public/app.js built every card from three bounded pulls: the newest 2,000
-- trades, the newest 2,000 open bids and every market. Two things are wrong
-- with that and neither ever errors. A trade past the limit is simply not in
-- the total, so volume reads LOW on a busy board and the 24h change is
-- measured from whichever trade happened to be the oldest one fetched. And
-- PostgREST caps a response at its own max-rows, commonly 1,000, whatever
-- limit a client asks for -- including the markets themselves, so an open
-- market older than the newest thousand would vanish from the board.
--
-- One jsonb value rather than a set of rows, because max-rows counts rows
-- and this must not be cut short by the thing it replaces.
--
-- EVERY unsettled market is returned, always. Settled ones accumulate for
-- ever, so they are bounded, and settled_total says how many there are so a
-- page can say it is showing some of them instead of implying it has all.
--
-- SECURITY INVOKER. Everything read here is already public to anon, so this
-- needs no more authority than the caller has.
--
-- Display only. No scoring function reads it.

-- score_market_trades(), market_price_at() and the price chart all look up
-- trades by market, and until now each of them scanned the whole table.
create index if not exists trades_market_time_idx
  on public.trades (market_id, created_at);

create or replace function public.market_board(
  p_settled_limit int default 200,
  p_market_id uuid default null
)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with chosen as (
    (select m.* from public.markets m
      where p_market_id is null and m.status <> 'resolved')
    union all
    (select m.* from public.markets m
      where p_market_id is null and m.status = 'resolved'
      order by coalesce(m.resolved_at, m.created_at) desc
      limit greatest(0, least(coalesce(p_settled_limit, 200), 500)))
    union all
    (select m.* from public.markets m where m.id = p_market_id)
  ),
  -- What each trade set the price of YES to. The same rule as
  -- tradeYesPrice() in public/app.js and score_market_trades() (v30).
  prints as (
    select t.market_id, t.created_at, t.qty,
           case when t.kind = 'mint' then t.yes_price
                when t.outcome = 'YES' then t.price
                else 100 - t.price end as yes,
           row_number() over (partition by t.market_id
                              order by t.created_at desc, t.id desc) as back,
           count(*) over (partition by t.market_id) as n
      from public.trades t
      join chosen c on c.id = t.market_id
  ),
  tape as (
    select market_id,
           sum(qty)::bigint as volume,
           max(created_at) as last_trade_at,
           -- The last price at or before the 24h mark. Null when the market
           -- had not traded by then: there is no change to state, which is
           -- not the same as a change of zero.
           (array_agg(yes order by back)
              filter (where created_at <= now() - interval '24 hours'))[1] as yes_24h_ago,
           -- About forty points across the market's whole life, counted back
           -- from the newest so the latest price is always the last one.
           jsonb_agg(yes order by back desc)
              filter (where (back - 1) % greatest(1, ceil(n / 40.0)::int) = 0) as spark
      from prints
     group by market_id
  ),
  bids as (
    select o.market_id,
           max(o.price) filter (where o.outcome = 'YES') as best_yes_bid,
           max(o.price) filter (where o.outcome = 'NO') as best_no_bid
      from public.orders o
      join chosen c on c.id = o.market_id
     where o.status = 'open' and o.side = 'buy' and o.qty > o.filled
     group by o.market_id
  )
  select jsonb_build_object(
    'settled_total', (select count(*) from public.markets where status = 'resolved'),
    'markets', coalesce((
      select jsonb_agg(
        to_jsonb(c) || jsonb_build_object(
          'volume', coalesce(tape.volume, 0),
          'last_trade_at', tape.last_trade_at,
          'yes_24h_ago', tape.yes_24h_ago,
          'spark', coalesce(tape.spark, '[]'::jsonb),
          'best_yes_bid', bids.best_yes_bid,
          'best_no_bid', bids.best_no_bid,
          'template', tm.template,
          'template_params', tm.params,
          'template_resolves_at', tm.resolves_at,
          'participants', coalesce(p.participants, 0),
          'holds', coalesce(p.holds, 0),
          'bids', coalesce(p.bids, 0),
          'predicts', coalesce(p.predicts, 0)
        ) order by c.created_at desc)
        from chosen c
        left join tape on tape.market_id = c.id
        left join bids on bids.market_id = c.id
        left join public.templated_markets tm on tm.market_id = c.id
        left join public.market_participants() p on p.market_id = c.id
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.market_board(int, uuid) from public;
grant execute on function public.market_board(int, uuid) to anon, authenticated, service_role;

select public.record_migration('schema_v106_market_board.sql');
