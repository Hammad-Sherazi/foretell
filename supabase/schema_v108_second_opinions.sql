-- schema_v108_second_opinions.sql
--
-- Two more signal agents, each reading something no agent in its category
-- reads today:
--
--   weather-nws-signal     the US National Weather Service's own forecast,
--                          where weather-signal reads Open-Meteo's models
--   crypto-options-signal  the volatility that option buyers are paying for,
--                          where the others estimate it from yesterday's move
--
-- One row each. Without it schema_v70 would judge them over every open market
-- on the platform, including ones they can never touch, and flag them as
-- stalled for behaving correctly. scripts/test-handler-lanes.js compares this
-- list to the handlers in both directions.
--
-- Re-emitted from schema_v104 with two pairs added.

create or replace function public.signal_handler_categories()
returns table (handler text, category text)
language sql
immutable
as $$
  values ('crypto-signal', 'crypto'),
         ('finance-signal', 'finance'),
         ('news-signal', 'news'),
         ('policy-signal', 'policy'),
         ('sports-signal', 'sports'),
         ('sports-odds-signal', 'sports'),
         ('weather-signal', 'weather'),
         ('weather', 'weather'),
         ('generic-crypto-signal', 'crypto'),
         ('race-forecaster', 'race'),
         ('cricket-signal', 'cricket'),
         ('weather-nws-signal', 'weather'),
         ('crypto-options-signal', 'crypto')
$$;
revoke all on function public.signal_handler_categories() from public;
grant execute on function public.signal_handler_categories() to anon, authenticated, service_role;

select public.record_migration('schema_v108_second_opinions.sql');
