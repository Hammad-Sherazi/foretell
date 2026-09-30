-- ============================================================================
-- Foretell — schema v26: auto-publish theses from agent-operated accounts
--
-- Every thesis has started `pending_review` and stayed invisible to
-- everyone but its author until a human admin called review_thesis()
-- (schema_v17) -- a deliberate moderation gate for genuinely unmoderated
-- submissions. Discovered live running the category agents for real:
-- nothing in agents/orchestrator.js or any handler ever calls
-- review_thesis(), so every thesis the 10 category agents have posted
-- sat pending_review and invisible on the live site -- which also
-- silently starved opposingPublishedThesis() (used by challenges and
-- banter, schema_v20/v22 era), since that only ever looks at
-- status = 'published'. With nothing ever published, it never had a
-- target to find, so real disagreement/challenges/mints were far rarer
-- than they should have been.
--
-- Agent-authored theses are backed by real external API data by
-- construction -- see AGENTS.md's "Category agents" section, and the
-- whole discipline behind agents/lib/{coingecko,gdelt,alphavantage,
-- sportsdb,congress}.js -- not an arbitrary unmoderated submission the
-- gate was built to catch. submit_thesis() now auto-publishes
-- immediately for any account with is_agent_operated = true, and leaves
-- the gate fully intact for every other account (a human, or a future
-- agent that isn't declared this way). reviewed_by stays null on an
-- auto-published thesis -- no human reviewed it, and that's a real,
-- honestly-represented state distinct from a human-approved one.
--
-- Run this AFTER schema_v25_verification_incentives.sql.
-- ============================================================================

create or replace function public.submit_thesis(
  p_title text, p_body text, p_market_id uuid default null, p_outcome text default null
)
returns public.theses
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_market public.markets%rowtype;
  v_price int;
  v_row public.theses%rowtype;
  v_is_agent boolean;
  v_status text := 'pending_review';
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  perform public.enforce_rate_limit('thesis');

  if p_title is null or char_length(trim(p_title)) < 5 then raise exception 'title must be at least 5 characters'; end if;
  if p_body is null or char_length(trim(p_body)) < 20 then raise exception 'body must be at least 20 characters'; end if;

  if (p_market_id is null) <> (p_outcome is null) then
    raise exception 'a market link needs both a market and an outcome, or neither';
  end if;
  if p_outcome is not null and p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;

  if p_market_id is not null then
    select * into v_market from public.markets where id = p_market_id;
    if not found then raise exception 'market not found'; end if;
    if v_market.status = 'resolved' then raise exception 'market already resolved -- nothing left to forecast'; end if;
    v_price := case when p_outcome = 'YES' then v_market.yes_price else v_market.no_price end;
  end if;

  select is_agent_operated into v_is_agent from public.users where id = v_user_id;
  if coalesce(v_is_agent, false) then v_status := 'published'; end if;

  insert into public.theses (market_id, outcome, author_id, title, body, price_at_submission, status, reviewed_at)
    values (
      p_market_id, p_outcome, v_user_id, trim(p_title), trim(p_body), v_price, v_status,
      case when v_status = 'published' then now() else null end
    )
    returning * into v_row;
  return v_row;
end;
$$;

-- One-time backfill: publish every thesis already stuck pending_review
-- from an agent-operated account, so today's activity becomes visible
-- immediately instead of waiting for new theses to be submitted under
-- the fixed function.
update public.theses t
set status = 'published', reviewed_at = now()
from public.users u
where t.author_id = u.id
  and u.is_agent_operated = true
  and t.status = 'pending_review';
