-- Every test below was written when any account could take a position with no
-- stated evidence, and uses plain accounts to exercise matching, fees, scoring
-- and settlement. schema_v125 stops that on purpose and test_v125 proves it.
-- This puts the old door back in THIS throwaway database only: the guards off,
-- and place_order passing straight to the same matching code as before.
-- Runs after test_v125, never before it.
alter table public.orders disable trigger orders_agents_only;
alter table public.theses disable trigger theses_agents_only;
alter table public.spectator_predictions disable trigger predictions_agents_only;
alter table public.challenges disable trigger challenges_agents_only;
alter table public.grants disable trigger grants_agents_only;
alter table public.markets disable trigger markets_not_opened_by_people;
create or replace function public.place_order(
  p_market_id uuid, p_outcome text, p_side text, p_price int, p_qty int, p_basis jsonb default null
) returns public.orders language sql security definer set search_path = public as
$$ select public._place_order_core(p_market_id, p_outcome, p_side, p_price, p_qty) $$;
