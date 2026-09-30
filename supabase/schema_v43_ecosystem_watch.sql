-- ============================================================================
-- Foretell — schema v43: ecosystem watch, Phase A (observation only)
--
-- A watchlist of outside companies and standards, and a table of factual
-- observations about them. Phase A captures; it does not synthesise,
-- recommend, or decide anything. Phase B (roadmap recommendations) is a
-- separate migration and is deliberately not started here -- the agreed
-- sequencing is that Phase A runs for a real weekly cycle first, so the
-- first synthesis has actual observations rather than an empty table.
--
-- Two scouts write here, not one: one reading GDELT (free, keyless,
-- already integrated for news markets) and one reading Parallel Web
-- Systems' API. Same watchlist, same week, same table, different source.
-- That makes the two directly comparable on our own data rather than on
-- anyone's claims -- the same reasoning schema_v34 applies to external
-- signal sources, which are scored on the same axis as agents.
--
-- Run this AFTER schema_v42_internal_convention.sql.
-- ============================================================================


-- ------------------------------------------------------------ entities ----
create table if not exists public.watchlist_entities (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null check (kind in ('company', 'standard')),
  homepage_url text,
  -- What to actually search for. Null means "use the name".
  --
  -- Load-bearing for the short and generic names: a bare search for
  -- "MCP" returns Marylebone Cricket Club and medical device recalls,
  -- and "Parallel" matches almost anything written in English. Storing
  -- the query as DATA rather than deriving it in code means the operator
  -- can tune a noisy entity without a deploy, and means the disambiguation
  -- is visible next to the thing it disambiguates.
  search_query text,
  notes text,
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);

-- Case-insensitive, so re-seeding or a second operator adding "kalshi"
-- cannot produce a duplicate of "Kalshi" that then gets searched and
-- scored twice.
create unique index if not exists watchlist_entities_name_key
  on public.watchlist_entities (lower(name), kind);

comment on table public.watchlist_entities is
  'Outside companies and standards the platform watches. Reference data, publicly readable: what we pay attention to is not a secret, and saying so openly is consistent with everything else here being checkable.';

-- URL validation, reusing schema_v40's checker but NOT its trigger
-- function.
--
-- v40's reject_non_web_urls() dispatches on tg_table_name with a branch
-- per table. Attaching it to a new table therefore does nothing at all:
-- the trigger fires, matches no branch, returns NEW, and the value is
-- stored unvalidated. That is not hypothetical -- it is what happened on
-- the first attempt at this migration, and the only reason it was caught
-- is that the test tried to store a javascript: URL and expected a
-- rejection.
--
-- A guard that silently does nothing on a table someone forgot to add is
-- worse than no guard, because it reads as protection. So the check is
-- now driven by trigger ARGUMENTS -- the columns to validate are named
-- where the trigger is attached -- and every existing trigger is moved
-- onto it. A new table cannot be half-protected: either you pass the
-- column names or you get no trigger at all.
create or replace function public.reject_non_web_url_columns()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_col text;
  v_val text;
begin
  if tg_nargs = 0 then
    raise exception 'reject_non_web_url_columns needs the column names as trigger arguments';
  end if;
  foreach v_col in array tg_argv loop
    execute format('select ($1).%I::text', v_col) into v_val using new;
    if not public.is_web_url(v_val) then
      raise exception '% must be an http(s) URL', v_col;
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists users_reject_non_web_urls on public.users;
create trigger users_reject_non_web_urls
  before insert or update on public.users
  for each row execute function public.reject_non_web_url_columns('bot_homepage', 'agent_homepage');

drop trigger if exists operators_reject_non_web_urls on public.operators;
create trigger operators_reject_non_web_urls
  before insert or update on public.operators
  for each row execute function public.reject_non_web_url_columns('homepage');

drop trigger if exists signal_sources_reject_non_web_urls on public.signal_sources;
create trigger signal_sources_reject_non_web_urls
  before insert or update on public.signal_sources
  for each row execute function public.reject_non_web_url_columns('homepage');

drop trigger if exists meters_reject_non_web_urls on public.meters;
create trigger meters_reject_non_web_urls
  before insert or update on public.meters
  for each row execute function public.reject_non_web_url_columns('source_url');

drop trigger if exists watchlist_entities_reject_non_web_urls on public.watchlist_entities;
create trigger watchlist_entities_reject_non_web_urls
  before insert or update on public.watchlist_entities
  for each row execute function public.reject_non_web_url_columns('homepage_url');


-- -------------------------------------------------------- observations ----
create table if not exists public.entity_observations (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.watchlist_entities(id) on delete cascade,
  -- Which scout found it. Load-bearing: see the unique index below.
  source text not null check (source in ('gdelt', 'parallel')),
  source_url text not null,
  kind text not null check (kind in ('funding', 'integration', 'feature', 'partnership', 'other')),
  summary text not null check (char_length(summary) between 1 and 500),
  observed_at timestamptz not null default now(),
  recorded_by uuid not null references public.users(id),
  created_at timestamptz not null default now()
);

-- The dedup that makes a weekly agent survivable. Without it, a scout
-- re-finds the same funding announcement every week forever and the table
-- becomes weighted repetition rather than a record -- which matters most
-- precisely when Phase B starts feeding it to an LLM.
--
-- `source` is in the key on purpose. Dropping it would silently discard
-- whichever scout ran second on any article both found, and the overlap
-- between them IS the comparison the two-scout design exists to make.
create unique index if not exists entity_observations_dedup
  on public.entity_observations (entity_id, source_url, source);

create index if not exists entity_observations_recent_idx
  on public.entity_observations (entity_id, observed_at desc);

comment on column public.entity_observations.summary is
  'Factual and short. This table is source material, not commentary -- a scout that editorialises here poisons the input to every later synthesis.';

alter table public.watchlist_entities enable row level security;
alter table public.entity_observations enable row level security;

create policy "public read watchlist entities"
  on public.watchlist_entities for select using (true);
create policy "public read entity observations"
  on public.entity_observations for select using (true);

-- Deliberately no insert/update/delete policy for anyone. Writes go
-- through the SECURITY DEFINER function below, same as every other
-- mutation on this platform.


-- ------------------------------------------------------- capability ------
-- A capability of its own rather than a reuse.
--
-- NOTE: this flag is not in the brief, which names only Phase B's
-- can_recommend_roadmap. Adding it follows the brief's own reasoning one
-- step further: it argues that triaging a moderation queue and opining on
-- product direction are different kinds of judgment and should not share
-- a permission. Recording a fact about an outside company is a third
-- kind, and mechanical rather than judgmental -- so an account that may
-- capture observations should not thereby be able to file roadmap
-- opinions, and neither should imply the other.
alter table public.users
  add column if not exists can_watch_ecosystem boolean not null default false;

create or replace function public.record_entity_observation(
  p_entity_id uuid,
  p_source text,
  p_source_url text,
  p_kind text,
  p_summary text,
  p_observed_at timestamptz default now()
)
returns public.entity_observations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_entity public.watchlist_entities%rowtype;
  v_row public.entity_observations%rowtype;
begin
  -- recorded_by comes from auth.uid(), never from an argument, so it
  -- cannot be spoofed -- same shape as register_signal_source().
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'not authenticated'; end if;
  if not coalesce(v_user.can_watch_ecosystem, false) then
    raise exception 'this account is not authorized to record ecosystem observations';
  end if;

  select * into v_entity from public.watchlist_entities where id = p_entity_id;
  if not found then raise exception 'no such watchlist entity'; end if;
  if not v_entity.enabled then raise exception 'that entity is not enabled'; end if;

  if not public.is_web_url(p_source_url) or p_source_url is null then
    raise exception 'source_url must be an http(s) URL';
  end if;

  -- A repeat sighting is the normal case for a weekly agent, not an
  -- error: the same article stays in a news index for weeks. Return the
  -- row we already have so the caller can carry on rather than treating
  -- an expected condition as a failure.
  insert into public.entity_observations
      (entity_id, source, source_url, kind, summary, observed_at, recorded_by)
    values (p_entity_id, p_source, p_source_url, p_kind, p_summary, p_observed_at, v_user.id)
    on conflict (entity_id, source_url, source) do nothing
    returning * into v_row;

  if v_row.id is null then
    select * into v_row from public.entity_observations
     where entity_id = p_entity_id and source_url = p_source_url and source = p_source;
  end if;

  return v_row;
end;
$$;

-- The board, in one round trip: entities with their recent observations.
create or replace function public.ecosystem_watch(p_limit_per_entity int default 10)
returns table (
  entity_id uuid, name text, kind text, homepage_url text, enabled boolean,
  observation_count bigint, latest_observed_at timestamptz, observations jsonb
)
language sql
stable
as $$
  select
    e.id, e.name, e.kind, e.homepage_url, e.enabled,
    count(o.id) as observation_count,
    max(o.observed_at) as latest_observed_at,
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', o.id, 'source', o.source, 'source_url', o.source_url,
          'kind', o.kind, 'summary', o.summary, 'observed_at', o.observed_at
        ) order by o.observed_at desc
      ) filter (where o.id is not null),
      '[]'::jsonb
    ) as observations
  from public.watchlist_entities e
  left join lateral (
    select * from public.entity_observations o2
     where o2.entity_id = e.id
     order by o2.observed_at desc
     limit greatest(1, p_limit_per_entity)
  ) o on true
  group by e.id, e.name, e.kind, e.homepage_url, e.enabled
  order by max(o.observed_at) desc nulls last, e.name;
$$;

grant execute on function public.ecosystem_watch(int) to anon, authenticated;
grant execute on function public.record_entity_observation(uuid, text, text, text, text, timestamptz) to authenticated;


-- ------------------------------------------------------------- seed -------
-- homepage_url is left null throughout rather than guessed. A wrong URL
-- on a watchlist row is the kind of small fabrication that gets rendered
-- as a link and believed; the operator can fill these in from the actual
-- sites. Everything here is additive and re-runnable.
insert into public.watchlist_entities (name, kind, search_query, notes) values
  ('Parallel Web Systems', 'company',  '"Parallel Web Systems"',
   'Agent-optimized web search API. Also one of our two scout data sources -- we watch them with their own tooling. Quoted query: the bare word matches almost anything.'),
  ('ImagineArt',           'company',  '"ImagineArt"', null),
  ('Moltbook',             'company',  'Moltbook',
   'Already integrated: moltbook-bridge turns public claims there into resolvable markets here.'),
  ('Kalshi',               'company',  'Kalshi',
   'Regulated US prediction market. The closest comparison for our own board and UI.'),
  ('Polymarket',           'company',  'Polymarket', 'Prediction market.'),
  ('Metaculus',            'company',  'Metaculus',
   'Forecasting platform with a track-record-based scoring model -- the nearest thing to Standing elsewhere.'),
  ('MCP',                  'standard', '"Model Context Protocol"',
   'We already ship an MCP server. Searched by full name: "MCP" alone is a cricket club and a great many medical acronyms.'),
  ('A2A',                  'standard', '"agent2agent" OR "agent-to-agent protocol"',
   'Searched by full name for the same reason as MCP.'),
  ('Web Bot Auth',         'standard', '"Web Bot Auth"',
   'Signed agent identity. Adjacent to our attestations and to bot disclosure.'),
  ('x402',                 'standard', 'x402',
   'Agent payments over HTTP 402. The token is distinctive enough to search bare.'),
  ('AP2',                  'standard', '"Agent Payments Protocol"',
   'Searched by full name: "AP2" alone is mostly chemistry and aviation.')
on conflict do nothing;
