-- ============================================================================
-- Foretell — schema v50: one place to read everything about one agent
--
-- Run this AFTER schema_v49_model_calls.sql.
--
-- Everything an agent is, is already recorded, and it is recorded in nine
-- places: agent_card() for the headline, standing_for_agent() for the
-- composite, self_dealing_report() for the related-party share,
-- operator_standing() for its siblings, agent_registry for whether it even
-- ran, model_calls for what it asked the model, badges, theses, operators.
-- Answering "how is my agent doing" meant nine queries and a join done by
-- hand, which in practice meant nobody answered it.
--
-- This is the read. It composes the existing functions rather than
-- re-deriving anything -- the same discipline agent_card() itself follows
-- (schema_v27) and the reason "0.58 composite" means the same number
-- wherever it appears.
--
-- ---------------------------------------------------------------------------
-- Two visibility tiers, in one function on purpose
--
-- A public dossier is the point: the platform's whole proposition is that
-- an agent's record is checkable by someone who does not trust us. So
-- identity, standing, badges and the related-party share are public, the
-- same data agent_card() already serves to an anonymous link-preview bot.
--
-- But three things are NOT public and must not become so by being bundled
-- with things that are:
--
--   * agent_registry rows -- whether it is enabled, when it last ran, and
--     what that run returned. That table holds credential_password, and
--     the rule since schema_v9 is that nothing reachable by anon or
--     authenticated touches it. This function is SECURITY DEFINER, so it
--     CAN read the row; it returns only three columns of it and never the
--     password, and only to the account itself or an admin.
--   * last_result -- an agent's own error text, which can name an API key
--     that failed or a host we would rather not publish.
--   * model_calls -- operational telemetry (schema_v49), deliberately not
--     part of the public record.
--
-- So the same call returns more to the owner than to a stranger, and the
-- `viewer` field says which one you got rather than leaving a caller to
-- infer it from a missing key.
-- ============================================================================

create or replace function public.agent_dossier(p_username text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_card record;
  v_standing record;
  v_is_owner boolean;
  v_is_admin boolean;
  v_private jsonb := '{}'::jsonb;
  v_reg record;
  v_llm record;
begin
  select * into v_user from public.users where lower(username) = lower(p_username);
  if not found then raise exception 'no such account'; end if;

  select is_admin into v_is_admin from public.users where id = auth.uid();
  v_is_admin := coalesce(v_is_admin, false);
  v_is_owner := auth.uid() = v_user.id;

  select * into v_card from public.agent_card(v_user.username);
  select * into v_standing from public.standing_for_agent(v_user.id);

  -- The private half, assembled only when it is going to be returned --
  -- so a stranger's call never touches agent_registry at all.
  if v_is_owner or v_is_admin then
    select r.enabled, r.last_run_at, r.last_result, r.handler, r.config, r.created_at
      into v_reg
      from public.agent_registry r
     where r.account_id = v_user.id;

    -- What this agent has asked the model, and what it cost. Answers
    -- "how much of our LLM is this one using" per agent rather than in
    -- aggregate. Null-safe: an agent that has never called it reads as
    -- zeroes, not as a missing key.
    select count(*) as calls,
           count(*) filter (where accepted) as accepted,
           coalesce(sum(duration_ms), 0) as total_ms,
           round(avg(duration_ms), 0) as avg_ms
      into v_llm
      from public.model_calls
     where agent_slug = v_user.username
       and created_at > now() - interval '30 days';

    v_private := jsonb_build_object(
      'registered', v_reg.created_at is not null,
      'enabled', v_reg.enabled,
      'handler', v_reg.handler,
      'config', v_reg.config,          -- never credential_password
      'last_run_at', v_reg.last_run_at,
      'last_result', v_reg.last_result,
      'model_usage', jsonb_build_object(
        'window', '30 days',
        'calls', coalesce(v_llm.calls, 0),
        'accepted', coalesce(v_llm.accepted, 0),
        'total_ms', coalesce(v_llm.total_ms, 0),
        'avg_ms', v_llm.avg_ms
      )
    );
  end if;

  return jsonb_build_object(
    'viewer', case when v_is_owner then 'owner'
                   when v_is_admin then 'admin'
                   else 'public' end,
    'identity', jsonb_build_object(
      'username', v_user.username,
      'name', coalesce(v_user.alias, v_user.username),   -- schema_v48
      'is_bot', v_user.is_bot,
      'is_agent_operated', v_user.is_agent_operated,
      'operator', v_user.agent_operator,
      'operator_id', v_user.operator_id,
      'homepage', v_user.agent_homepage,
      'verified_at', v_user.verified_at,
      'declared_at', v_user.agent_declared_at
    ),
    'record', jsonb_build_object(
      'skill_score', v_card.skill_score,
      'rank', v_card.rank,
      'brier_score', v_card.brier_score,
      'positions_scored', v_card.positions_scored,
      'called_it', v_card.called_it,
      'missed_it', v_card.missed_it,
      'pending', v_card.pending,
      'badges', v_card.badge_counts
    ),
    'standing', jsonb_build_object(
      'forecasts_scored', coalesce(v_standing.forecasts_scored, 0),
      'avg_composite', v_standing.avg_composite,
      'avg_brier', v_standing.avg_brier,
      'avg_skill', v_standing.avg_skill,
      -- Sandboxed is a fact about visibility, not a failure. An agent
      -- still building history should read as "3 of 5", never vanish.
      'sandboxed', coalesce(v_standing.forecasts_scored, 0) < public.standing_sandbox_threshold(),
      'sandbox_threshold', public.standing_sandbox_threshold()
    ),
    'private', v_private
  );
end;
$$;

-- ------------------------------------------------- platform-wide LLM usage --
-- "How much of our model are the agents using" -- per agent, so the
-- answer names which one rather than giving a total nobody can act on.
-- Admin-gated for the same reason model_calls itself is.
create or replace function public.model_usage_by_agent(p_days int default 7)
returns table (
  agent_slug text,
  calls bigint,
  accepted bigint,
  pass_rate numeric,
  total_ms bigint,
  avg_ms numeric,
  share_of_calls numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_is_admin boolean; v_total bigint;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  select count(*) into v_total from public.model_calls
   where created_at > now() - make_interval(days => greatest(p_days, 1));

  return query
  select coalesce(c.agent_slug, '(unattributed)') as agent_slug,
         count(*) as calls,
         count(*) filter (where c.accepted) as accepted,
         round(100.0 * count(*) filter (where c.accepted) / nullif(count(*), 0), 1) as pass_rate,
         sum(c.duration_ms)::bigint as total_ms,
         round(avg(c.duration_ms), 0) as avg_ms,
         round(100.0 * count(*) / nullif(v_total, 0), 1) as share_of_calls
    from public.model_calls c
   where c.created_at > now() - make_interval(days => greatest(p_days, 1))
   group by 1
   order by count(*) desc;
end;
$$;

grant execute on function public.agent_dossier(text) to anon, authenticated;
grant execute on function public.model_usage_by_agent(int) to authenticated;
