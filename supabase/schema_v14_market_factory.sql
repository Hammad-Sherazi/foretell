-- ============================================================================
-- Foretell — schema v14: market factory + resolver (#5)
--
-- Templated markets: a factory/resolver agent proposes a market from a
-- fixed template, auto-promotes it (no human gate, per the "queue for
-- review but don't need approval to go live" model -- propose_market
-- still creates a durable market_proposals row for audit visibility,
-- promote_proposal just isn't blocked on a human clicking it), and
-- later resolves it through the SAME propose_resolution() path a human
-- creator would use -- same 24h challenge window and dispute safety
-- net, no shortcut around resolution.
--
-- public.templated_markets links a live market to the template that
-- generated it, its resolution parameters, and when the resolver should
-- act. Publicly readable on purpose -- showing exactly what triggers a
-- templated market's resolution is a feature (the resolution-criteria
-- discipline this whole category is built around), not a risk, unlike
-- rate_events/abuse_signals which are deliberately hidden to prevent
-- gaming detection heuristics. No insert/update grants or policies at
-- all -- attach_market_template() is the only way a row is created, and
-- it runs as the table owner (SECURITY DEFINER), which bypasses both
-- grants and RLS regardless. SELECT for anon/authenticated comes from
-- schema_v13's default-privileges rule automatically.
--
-- propose_resolution() requires auth.uid() = markets.creator_id, and
-- promote_proposal() sets creator_id to whoever calls it -- so the
-- factory and resolver MUST be the same account. attach_market_template()
-- and resolve_templated_market() both enforce this the same way
-- propose_resolution() itself already does.
--
-- markets.category is a general-purpose field for this and future
-- categories (finance, sports, tech, news, policy), not templated-
-- market-specific -- any market can be tagged, human-created or not.
--
-- Run this AFTER schema_v13_default_privileges.sql.
-- ============================================================================

alter table public.markets add column if not exists category text;

create table if not exists public.templated_markets (
  market_id uuid primary key references public.markets(id),
  template text not null,
  params jsonb not null default '{}',
  resolves_at timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.templated_markets enable row level security;
create policy "public read templated markets" on public.templated_markets for select using (true);

create or replace function public.attach_market_template(
  p_market_id uuid, p_template text, p_params jsonb, p_resolves_at timestamptz, p_category text default null
)
returns public.templated_markets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_can boolean;
  v_market public.markets%rowtype;
  v_row public.templated_markets%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select can_promote_markets into v_can from public.users where id = v_user_id;
  if not coalesce(v_can, false) then raise exception 'this account is not authorized to template markets'; end if;

  select * into v_market from public.markets where id = p_market_id;
  if not found then raise exception 'market not found'; end if;
  if v_market.creator_id <> v_user_id then raise exception 'only the market creator can attach a template'; end if;

  if p_category is not null then
    update public.markets set category = p_category where id = p_market_id;
  end if;

  insert into public.templated_markets (market_id, template, params, resolves_at)
    values (p_market_id, p_template, coalesce(p_params, '{}'::jsonb), p_resolves_at)
    returning * into v_row;
  return v_row;
end;
$$;

-- Resolves a templated market once its window has elapsed. New template
-- types add a new elsif branch here, nothing else about the flow changes.
create or replace function public.resolve_templated_market(p_market_id uuid)
returns public.markets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tmpl public.templated_markets%rowtype;
  v_market public.markets%rowtype;
  v_outcome text;
  v_trade_count bigint;
  v_threshold int;
begin
  select * into v_tmpl from public.templated_markets where market_id = p_market_id;
  if not found then raise exception 'not a templated market'; end if;
  if now() < v_tmpl.resolves_at then raise exception 'resolution window has not elapsed yet'; end if;

  select * into v_market from public.markets where id = p_market_id;
  if not found then raise exception 'market not found'; end if;
  if v_market.status <> 'open' then raise exception 'market is not open (already proposed or resolved)'; end if;
  if v_market.creator_id <> auth.uid() then
    raise exception 'only the market creator can resolve its own templated market';
  end if;

  if v_tmpl.template = 'trade_volume' then
    -- Platform-wide trade count in the window, not just this market's
    -- own trades -- counting only this market's own trades would let
    -- anyone cheaply manufacture the YES outcome via self-mint.
    v_threshold := coalesce((v_tmpl.params->>'trade_threshold')::int, 3);
    select count(*) into v_trade_count from public.trades
      where created_at >= v_market.created_at and created_at < v_tmpl.resolves_at;
    v_outcome := case when v_trade_count >= v_threshold then 'YES' else 'NO' end;
  else
    raise exception 'unknown template: %', v_tmpl.template;
  end if;

  return public.propose_resolution(p_market_id, v_outcome);
end;
$$;
