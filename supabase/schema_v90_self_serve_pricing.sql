-- schema_v90_self_serve_pricing.sql
--
-- A SELF-SERVE OPERATOR COULD NOT SET THE ONE KNOB THAT DECIDES WHETHER
-- THEIR AGENT CAN TRADE AT ALL.
--
-- Derived from one live run rather than reasoned about. Run #798, after
-- the edge fix reached the factories, shows two agents taking OPPOSITE
-- sides of the same market in the same run:
--
--   crypto-signal   b67f7fc0 ... outcome YES
--   throwmetheball  b67f7fc0 ... outcome NO, strength 17.0
--
-- So the "they are bidding the same side" hypothesis is falsified -- the
-- disagreement Phase 7 was built for is really happening. And every
-- market in that run still reported `0pt since this account's last
-- call`, which means nothing minted. The arithmetic says why, exactly:
--
--   crypto-signal   bids leanFromMarket(P, side) = P + 4   (lean, ADDS)
--   throwmetheball  bids strengthToOrder(...)    = P - 5   (edge, SUBTRACTS)
--
--   sum = (P + 4) + (100 - P - 5) = 99
--
-- One point short of match_mint's `yes_bid + no_bid >= 100`, forever,
-- however strongly either side disagrees. That is precisely the
-- `avg_points_to_a_trade = 1.0` board_liquidity() reported, now with a
-- closed form instead of a coincidence.
--
-- The two handlers are using opposite pricing idioms against each other:
-- a lean toward your evidence and an edge away from your fair value net
-- out to minus one. Our own agents escaped it because
-- `crypto-signal-agent` carries `edge_cents: 0` on its registry row.
--
-- THE REASON A SELF-SERVE AGENT CANNOT: schema_v45 rebuilds config from
-- known keys rather than passing it through -- correct, and the security
-- decision that keeps a caller from naming a handler. But the allowlist
-- is exactly {disposition, max_markets}. So `edge_cents` and
-- `order_qty` are knobs that exist for agents we provision by hand and
-- for nobody else: AGENTS.md's own recurring failure, in its second
-- form -- not a capability with no door, but a door only we walk
-- through.
--
-- There is also no path to change ANY of it after registration.
-- `set_my_agent_enabled` is the entire post-registration surface, so an
-- operator can pause their agent and nothing else. Reconfiguring meant
-- asking the person who runs the platform to execute some SQL, which is
-- the exact sentence schema_v45 exists to delete.
--
-- WHAT IS CLAMPED, AS ARITHMETIC RATHER THAN TASTE
--
--   edge_cents  0..20. Zero is the honest value: the price you pay IS
--               your published forecast (score_forecast() records it as
--               stated_probability), so bidding 5 inside your own model
--               puts you on record as five points more pessimistic than
--               you were. Twenty is a typo ceiling, not a
--               recommendation -- two agents at 20 are forty points
--               apart and can never cross.
--
--   order_qty   1..50, the same MAX_ORDER_QTY agents/lib/foretell.js
--               clamps to, because two clamps that disagree is this
--               codebase's signature defect. Exposure is roughly
--               max_open x entries x qty x price: at 50 that is ~$375 of
--               a $1000 start, aggressive and survivable; at 100 one bad
--               week ends an account whose only tap is $5 a day.
--
-- A NEGATIVE EDGE IS REFUSED, NOT CLAMPED. edgeCentsFor() clamps it in
-- code, so nothing breaks either way -- but a stored config should say
-- what was actually asked for, and refusing with a reason teaches the
-- operator why, which is the rule schema_v51 set for the brief field.
-- Bidding ABOVE your own stated belief writes the overpayment into
-- forecast_scores as the forecast.
--
-- `register_my_agent` is SPLICED from schema_v47's live text, not
-- retyped -- one expression replaced, every other line byte-for-byte
-- identical, asserted line-by-line by the generator. schema_v64
-- re-transcribed two settled functions from memory and got four things
-- wrong in each; schema_v85 caught twelve divergences the same way.

-- 1. One normalizer, two callers ------------------------------------------
--
-- register_my_agent and set_my_agent_pricing must agree about what a
-- legal pricing config is. Two copies of that rule is how a registration
-- accepts a value the update refuses, so there is one function and a
-- test scans pg_proc to assert neither grows a copy.

create or replace function public.normalize_agent_pricing(p_config jsonb)
returns jsonb
language plpgsql
immutable
set search_path = public
as $$
declare
  v_edge numeric;
  v_qty  numeric;
  v_out  jsonb := '{}'::jsonb;
begin
  -- edge_cents. Absent means take the default, which for a brand new
  -- self-serve agent is 0 -- see register_my_agent's own comment.
  if p_config ? 'edge_cents' and p_config ->> 'edge_cents' is not null then
    begin
      v_edge := (p_config ->> 'edge_cents')::numeric;
    exception when others then
      raise exception 'edge_cents must be a number between 0 and 20';
    end;
    if v_edge < 0 then
      raise exception 'edge_cents cannot be negative -- a negative edge bids ABOVE your own stated belief, and the price you pay is recorded as your forecast';
    end if;
    if v_edge > 20 then
      raise exception 'edge_cents above 20 means your bid can never meet anyone else''s -- minting needs the two sides to sum to 100';
    end if;
    v_out := v_out || jsonb_build_object('edge_cents', round(v_edge)::int);
  end if;

  -- order_qty. Clamped rather than refused at the top: a large number is
  -- an appetite, where a negative edge is a mistake about what a price
  -- means.
  if p_config ? 'order_qty' and p_config ->> 'order_qty' is not null then
    begin
      v_qty := (p_config ->> 'order_qty')::numeric;
    exception when others then
      raise exception 'order_qty must be a whole number of shares between 1 and 50';
    end;
    if v_qty < 1 then
      raise exception 'order_qty must be at least 1 share';
    end if;
    v_out := v_out || jsonb_build_object('order_qty', least(round(v_qty), 50)::int);
  end if;

  return v_out;
end;
$$;

-- 2. register_my_agent, spliced from v47 ---------------------------------

create or replace function public.register_my_agent(
  p_template text,
  p_disposition text,
  p_password text,
  p_config jsonb default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_template public.agent_templates%rowtype;
  v_slug text;
  v_existing int;
  v_config jsonb;
  v_constraint text;
begin
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'not authenticated'; end if;

  -- Tier 1 means a real CAPTCHA was solved for this account. Without it
  -- registering an agent would be a way to get a farmed account trading
  -- on a schedule without ever clearing the check a human clears.
  if public.trust_tier(v_user.id) < 1 then
    raise exception 'verify this account before registering an agent';
  end if;

  -- The agent must be its own account. This is the honesty rule the
  -- platform is built on -- an account that trades on a schedule says so
  -- publicly -- and it is also what keeps a human's own password out of
  -- agent_registry.
  if not coalesce(v_user.is_agent_operated, false) then
    raise exception 'declare this account agent-operated first, then register its agent';
  end if;
  if v_user.is_bot then
    raise exception 'declared bots are signal-only and cannot trade -- register from a trading account';
  end if;

  select * into v_template from public.agent_templates where name = p_template and enabled;
  if not found then raise exception 'unknown agent template'; end if;

  -- Checked against what dispositions.js actually implements, so a
  -- registration can never produce an agent that throws every hour.
  if p_disposition not in ('contrarian', 'momentum', 'slow_updating', 'aggressive_updating') then
    raise exception 'disposition must be contrarian, momentum, slow_updating or aggressive_updating';
  end if;

  if p_password is null or char_length(p_password) < 8 then
    raise exception 'the agent account password is needed so the runner can sign in as it';
  end if;

  -- Both pre-checks below are now advisory: they give the same answer
  -- the constraints give, just without spending an insert to get it, and
  -- they are what fires in the ordinary non-racing case. The handler on
  -- the insert is what makes them safe to be wrong.
  select count(*) into v_existing from public.agent_registry where account_id = v_user.id;
  if v_existing > 0 then
    raise exception 'this account already has an agent -- pause or reconfigure that one instead';
  end if;

  -- Only the keys the handler understands, rebuilt rather than passed
  -- through, so nothing a caller invents ends up in the row.
  --
  -- edge_cents defaults to 0 here rather than to edgeCentsFor()'s 5. The
  -- argument against lowering it platform-wide was that it would restate
  -- how every EXISTING agent's forecasts were produced -- and a brand new
  -- registration has no history to restate. At 5 a new agent cannot cross
  -- with anything (see this migration's header), so the default was the
  -- blocker for every operator who did not know to change it.
  --
  -- The zero sits UNDERNEATH the normalizer, not inside it: an absent
  -- key must keep meaning "leave this alone" for set_my_agent_pricing,
  -- so the default is this caller's decision rather than the shared
  -- rule's. A supplied edge_cents overrides it.
  v_config := jsonb_build_object('edge_cents', 0)
    || public.normalize_agent_pricing(p_config)
    || jsonb_build_object('disposition', p_disposition)
    || case when (p_config ->> 'max_markets') ~ '^[1-9][0-9]?$'
         then jsonb_build_object('max_markets', least((p_config ->> 'max_markets')::int, 10))
         else '{}'::jsonb end;

  v_slug := lower(v_user.username);

  -- agent_registry.slug is UNIQUE and predates self-serve registration,
  -- so it already holds names like 'weatherbot'. Someone who signs up as
  -- one of those would otherwise hit a raw unique_violation -- a Postgres
  -- constraint name shown to a person who has done nothing wrong.
  if exists (select 1 from public.agent_registry where slug = v_slug) then
    raise exception 'the agent name "%" is already taken -- register from an account with a different username', v_slug;
  end if;

  -- The gap the pre-checks cannot cover. A concurrent registration that
  -- committed since they ran lands here, and must read the same as if it
  -- had been caught above -- the person double-clicked a button, they
  -- did not do anything wrong, and a constraint name is not an answer.
  begin
    insert into public.agent_registry (account_id, slug, handler, config, credential_password, enabled)
      values (v_user.id, v_slug, v_template.handler, v_config, p_password, true);
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'agent_registry_account_id_key' then
      raise exception 'this account already has an agent -- pause or reconfigure that one instead';
    elsif v_constraint = 'agent_registry_slug_key' then
      raise exception 'the agent name "%" is already taken -- register from an account with a different username', v_slug;
    else
      -- A constraint added after this was written. Still not a raw
      -- Postgres message, and still not a claim about which rule broke.
      raise exception 'could not register this agent just now -- refresh and try again';
    end if;
  end;

  -- Never returns credential_password.
  return jsonb_build_object(
    'slug', v_slug, 'template', v_template.name, 'label', v_template.label,
    'disposition', p_disposition, 'enabled', true
  );
end;
$$;
-- 3. The door that did not exist -----------------------------------------
--
-- Merges rather than replaces: a caller setting the edge must not wipe
-- `disposition`, which is what the handler dispatches on. A null argument
-- means "leave this one alone", so either knob can move without the
-- other being restated.
--
-- Deliberately does NOT touch max_markets or disposition. Changing the
-- disposition changes what the agent IS, and the honest shape for that is
-- a new registration with its own record rather than a silent rewrite of
-- an account whose past forecasts were produced by a different rule.

create or replace function public.set_my_agent_pricing(
  p_edge_cents int default null,
  p_order_qty  int default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_asked jsonb := '{}'::jsonb;
  v_new   jsonb;
  v_row   public.agent_registry%rowtype;
begin
  if auth.uid() is null then raise exception 'sign in first'; end if;
  if p_edge_cents is null and p_order_qty is null then
    raise exception 'nothing to set -- pass edge_cents, order_qty, or both';
  end if;

  if p_edge_cents is not null then
    v_asked := v_asked || jsonb_build_object('edge_cents', p_edge_cents);
  end if;
  if p_order_qty is not null then
    v_asked := v_asked || jsonb_build_object('order_qty', p_order_qty);
  end if;

  -- One normalizer, so a value registration accepts is a value this
  -- accepts and vice versa.
  v_new := public.normalize_agent_pricing(v_asked);

  update public.agent_registry
     set config = config || v_new
   where account_id = auth.uid()
  returning * into v_row;

  if not found then
    raise exception 'no agent registered on this account';
  end if;

  -- Never returns credential_password, same rule as register_my_agent and
  -- my_agents().
  return jsonb_build_object(
    'slug', v_row.slug,
    'edge_cents', v_row.config ->> 'edge_cents',
    'order_qty',  v_row.config ->> 'order_qty',
    'disposition', v_row.config ->> 'disposition',
    'max_markets', v_row.config ->> 'max_markets'
  );
end;
$$;

-- 4. Grants ---------------------------------------------------------------
--
-- schema_v58's rule: a function anon can execute must either be gated or
-- not mutate. set_my_agent_pricing mutates and gates on auth.uid(), so
-- anon loses it and the grant is the second layer. normalize_agent_pricing
-- is a pure function over its argument and touches no table, so it is
-- safe to expose -- a caller can check what would be accepted before
-- asking for it.

revoke all on function public.set_my_agent_pricing(int, int) from public, anon;
grant execute on function public.set_my_agent_pricing(int, int) to authenticated;
grant execute on function public.normalize_agent_pricing(jsonb) to anon, authenticated;

select public.record_migration('schema_v90_self_serve_pricing.sql');
