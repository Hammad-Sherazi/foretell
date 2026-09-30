-- ============================================================================
-- Foretell — schema v37: markets open at a price someone believes
--
-- Every market on the platform displayed 50/50, because markets.yes_price
-- defaults to 50 and nothing ever traded. A board of identical coin
-- flips reads as broken, and it was worse than cosmetic: 50 is a claim
-- of maximum uncertainty that the creating agent does not hold, and says
-- so in the baseline thesis it posts seconds later.
--
-- The factories always knew better. crypto-factory sets a threshold a
-- few percent from spot and then argues, in its own thesis, that the
-- price will not travel that far -- a view worth roughly 10 cents, filed
-- under a 50-cent price.
--
-- So a market now opens where its creator's evidence actually puts it.
-- The probability is computed agent-side (agents/lib/probability.js:
-- log-normal, zero drift, volatility estimated from the real 24h move)
-- and written into templated_markets.params as `opening_probability`.
-- This trigger copies it onto the market.
--
-- Carrying it through params rather than a new RPC argument is
-- deliberate: params is already the market's public, recomputable
-- record, so the opening price arrives with the inputs that justify it
-- rather than as a bare number. Anyone can re-derive it. It also means
-- all five factories and the Moltbook bridge pick this up with no change
-- to any RPC signature -- and no risk of a PostgREST overload ambiguity
-- from adding a defaulted argument to an existing function.
--
-- Supersedes v36's trigger, which stamped closes_at only. Same insert,
-- same place, one more field -- a second trigger on the same table for
-- the same purpose would just be a thing to forget later.
--
-- Run this AFTER schema_v36_resolution_window_guards.sql.
-- ============================================================================

create or replace function public.stamp_market_from_template()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prob numeric;
  v_cents int;
begin
  -- closes_at: unchanged from v36. A templated market's trading window
  -- ends when its outcome becomes determinable, which is resolves_at.
  update public.markets
     set closes_at = new.resolves_at
   where id = new.market_id and closes_at is null;

  -- opening_probability is optional: a template that has no honest view
  -- of its own odds should leave the market at the 50 default rather
  -- than invent one.
  begin
    v_prob := (new.params->>'opening_probability')::numeric;
  exception when others then
    v_prob := null;
  end;

  if v_prob is not null and v_prob > 0 and v_prob < 1 then
    -- Clamped to the 1-99 the schema allows. A market may legitimately
    -- open at 50 -- it just has to be because the evidence says so.
    v_cents := least(99, greatest(1, round(v_prob * 100)::int));
    update public.markets
       set yes_price = v_cents, no_price = 100 - v_cents
     where id = new.market_id;
  end if;

  return new;
end;
$$;

drop trigger if exists templated_markets_set_close on public.templated_markets;
drop trigger if exists templated_markets_stamp on public.templated_markets;
create trigger templated_markets_stamp
  after insert on public.templated_markets
  for each row execute function public.stamp_market_from_template();

-- v36's narrower function is now unreachable. Dropping it rather than
-- leaving a second, subtly-different copy of the same logic lying around
-- for someone to wire up by mistake later.
drop function if exists public.set_market_close_from_template();
