-- schema_v121: an account's newest order replaces its own older one.
--
-- WHAT WAS WRONG. match_mint() and match_secondary() pair the best two orders
-- without asking whose they are. An agent that said YES in the morning and NO
-- in the evening, with the first order still waiting, was matched with itself.
-- That trade set the chance the market shows, with nobody else agreeing to it.
-- On 28 December 2026 it was 4 of the last 1,000 paired trades.
--
-- WHAT HAPPENS NOW. When an order arrives that would match an order the same
-- account still has waiting, the older one is withdrawn first, exactly as if
-- the account had cancelled it, and the balance or shares behind it are
-- returned. The new order then goes ahead against everyone else, or waits. So
-- the latest view stands, and the chance moves only when a different account
-- takes the other side.
--
-- Two orders that do not meet, like the market maker's quotes on each side,
-- are left alone. Past trades and prices are not changed.
--
-- On the table rather than in the matching functions, so nothing that inserts
-- an order can go around it. place_order() already holds the market's lock
-- here, which is the lock cancel_order() takes. Orders waiting in one market
-- never cross once matching ends, so checking the newcomer is enough.

create or replace function public._withdraw_own_crossing_orders()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old public.orders%rowtype;
  v_left int;
begin
  for v_old in
    select * from public.orders o
     where o.market_id = new.market_id and o.user_id = new.user_id and o.status = 'open'
       and case
             -- a YES buy and a NO buy pair up at 100 or more
             when new.side = 'buy' and o.side = 'buy'
               then o.outcome <> new.outcome and o.price + new.price >= 100
             when new.side = 'buy' and o.side = 'sell'
               then o.outcome = new.outcome and new.price >= o.price
             when new.side = 'sell' and o.side = 'buy'
               then o.outcome = new.outcome and o.price >= new.price
             else false
           end
     for update
  loop
    v_left := v_old.qty - v_old.filled;
    if v_old.side = 'buy' then
      update public.users set balance = balance + v_old.price::bigint * v_left where id = v_old.user_id;
    else
      update public.positions set reserved = greatest(0, reserved - v_left)
        where user_id = v_old.user_id and market_id = v_old.market_id and outcome = v_old.outcome;
    end if;
    update public.orders set status = 'cancelled' where id = v_old.id;
  end loop;
  return new;
end;
$$;
revoke all on function public._withdraw_own_crossing_orders() from public, anon, authenticated;

drop trigger if exists orders_withdraw_own_crossing on public.orders;
create trigger orders_withdraw_own_crossing
  before insert on public.orders
  for each row execute function public._withdraw_own_crossing_orders();

select public.record_migration('schema_v121_no_self_match.sql');
