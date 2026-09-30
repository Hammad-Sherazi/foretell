-- schema_v75: the board asks about what is in the news, not about a list
-- somebody typed.
--
-- ---------------------------------------------------------------------
-- WHAT WAS WRONG, AND WHAT WAS ALREADY RIGHT
--
-- news-factory's topics were `config.topics`, defaulting to five strings:
-- artificial intelligence / Federal Reserve / SpaceX launch / climate
-- summit / quantum computing. So the platform could only ever ask about
-- subjects a human had thought of in advance, which is how "the UN
-- General Assembly is happening and no market exists for it" happens.
--
-- The template itself was never the problem and is not changed here.
-- `news_mention_count` is already topic-agnostic: `params.query` is an
-- arbitrary string, `articleCount(query, hours)` answers for any string,
-- and resolution reads that string back. It also already satisfies the
-- rule that gates every category in this schema -- **a market may only
-- exist if it can be settled** -- for ANY topic, because GDELT can be
-- re-asked on demand. Discovery therefore needs no new template, no new
-- resolution path and no new settleability argument. It needs one thing:
-- somewhere to put topic strings that came from the news rather than from
-- a config file.
--
-- ---------------------------------------------------------------------
-- WHERE THE LLM IS, AND WHERE IT IS NOT
--
-- agents/lib/llm.js exports nothing that yields a side, an outcome, a
-- price or a size, and scripts/test-llm-guardrails.js enforces that. This
-- migration does not move that line, and the distinction is the whole
-- design:
--
--   the model names a SUBJECT.   ("UN General Assembly")
--   the code decides everything else -- whether the subject is real, what
--   the question asks, what the threshold is, and what it opens at.
--
-- So discovery is `extractField()`, which is already one of the three
-- non-decisional entry points that file allows: read one value out of
-- someone else's text. A market is still minted only by code, from a real
-- measurement.
--
-- ---------------------------------------------------------------------
-- THE ANTI-FABRICATION RULE, AND ITS HONEST LIMIT
--
-- A model asked to name subjects will cheerfully name one that does not
-- exist, and a market about nothing is worse than no market. So a topic
-- reaches this table only after a real `articleCount()` call came back
-- with articles in it -- a measurement, not a belief, and the same
-- discipline every other category here follows.
--
-- The limit, stated rather than glossed: Postgres cannot call GDELT, so
-- `p_baseline_count` is supplied by the caller. The floor below is
-- therefore not unforgeable the way v34's server-stamped
-- `consensus_at_observation` is. What it is instead is **auditable**: the
-- count, the window and a real headline and URL that GDELT returned are
-- stored next to the topic and are publicly readable, so anyone can re-run
-- the same query and check. That is a weaker guarantee than v34's and is
-- named as weaker here on purpose.

create table if not exists public.discovered_topics (
  id              uuid primary key default gen_random_uuid(),
  topic           text not null,
  -- Which agent found it, and from what. `source` is a literal rather
  -- than free text so a second discovery path has to be added
  -- deliberately rather than by passing a new string.
  source          text not null default 'gdelt' check (source in ('gdelt')),
  discovered_by   uuid not null references public.users(id) on delete cascade,

  -- The measurement that justified recording it at all.
  baseline_count        int not null check (baseline_count >= 0),
  baseline_window_hours numeric not null check (baseline_window_hours > 0),
  -- Concrete evidence a reader can click. A fabricated subject does not
  -- come with a real headline from a real domain.
  sample_headline text,
  sample_url      text,

  times_used      int not null default 0,
  first_seen_at   timestamptz not null default now(),
  last_verified_at timestamptz not null default now()
);

-- One row per topic, case-insensitively: re-discovering a subject on the
-- next run must refresh its baseline rather than pile up duplicates, which
-- is the same mistake news-factory itself made before it learned to check
-- for an open market on a topic.
create unique index if not exists discovered_topics_topic_key
  on public.discovered_topics (lower(topic));

create index if not exists discovered_topics_verified_idx
  on public.discovered_topics (last_verified_at desc);

alter table public.discovered_topics enable row level security;

-- Publicly readable by design, same argument `templated_markets` makes:
-- showing exactly what the platform decided to ask about, and the real
-- article count that justified it, is the point. No INSERT policy -- the
-- writer below is SECURITY DEFINER and bypasses this regardless.
drop policy if exists discovered_topics_read on public.discovered_topics;
create policy discovered_topics_read on public.discovered_topics for select using (true);

-- The floor a claimed measurement has to clear. Low on purpose: this is
-- "GDELT returned something for this string", not "this is newsworthy" --
-- whether the rate is interesting is decided later by
-- poissonThresholdFor(), which is a real computation over the rate rather
-- than a cutoff anybody picked.
create or replace function public.discovered_topic_min_articles()
returns int language sql immutable as $$ select 3 $$;

revoke all on function public.discovered_topic_min_articles() from public;
grant execute on function public.discovered_topic_min_articles() to anon, authenticated, service_role;

-- Gated on can_propose_markets, reused rather than multiplied. It already
-- means "this account may put new subjects on the board", which is exactly
-- what recording a topic is, and every factory already holds it -- so this
-- needs no new capability column and therefore no new
-- admin_set_capability branch (the ungoverned-column mistake v43 made and
-- v53 had to correct).
create or replace function public.record_discovered_topic(
  p_topic text,
  p_baseline_count int,
  p_baseline_window_hours numeric,
  p_sample_headline text default null,
  p_sample_url text default null
)
returns public.discovered_topics
language plpgsql
security definer
set search_path = public
as $$
declare
  v_can boolean;
  v_row public.discovered_topics%rowtype;
  v_topic text := trim(coalesce(p_topic, ''));
begin
  select can_propose_markets into v_can from public.users where id = auth.uid();
  if not coalesce(v_can, false) then
    raise exception 'this account is not authorized to record discovered topics';
  end if;

  -- A topic is a search query that has to survive being put in a question
  -- and handed back to GDELT. One word is usually too broad to mean
  -- anything and a paragraph is not a query.
  if char_length(v_topic) < 4 or char_length(v_topic) > 80 then
    raise exception 'a topic must be between 4 and 80 characters, got %', char_length(v_topic);
  end if;

  if p_baseline_window_hours is null or p_baseline_window_hours <= 0 then
    raise exception 'a baseline needs the window it was measured over';
  end if;

  -- The measurement is what makes this a discovery rather than a guess.
  if coalesce(p_baseline_count, 0) < public.discovered_topic_min_articles() then
    raise exception 'topic "%" measured % articles, under the % the source must return for it to be real',
      v_topic, coalesce(p_baseline_count, 0), public.discovered_topic_min_articles();
  end if;

  insert into public.discovered_topics (
    topic, discovered_by, baseline_count, baseline_window_hours,
    sample_headline, sample_url
  ) values (
    v_topic, auth.uid(), p_baseline_count, p_baseline_window_hours,
    nullif(trim(coalesce(p_sample_headline, '')), ''),
    nullif(trim(coalesce(p_sample_url, '')), '')
  )
  on conflict (lower(topic)) do update
    set baseline_count        = excluded.baseline_count,
        baseline_window_hours = excluded.baseline_window_hours,
        sample_headline       = coalesce(excluded.sample_headline, public.discovered_topics.sample_headline),
        sample_url            = coalesce(excluded.sample_url, public.discovered_topics.sample_url),
        last_verified_at      = now()
  returning * into v_row;
  return v_row;
end;
$$;

revoke all on function public.record_discovered_topic(text, int, numeric, text, text) from public, anon, authenticated;
grant execute on function public.record_discovered_topic(text, int, numeric, text, text) to authenticated, service_role;

-- What the factory reads. Freshest first, and it deliberately does NOT
-- filter on "has an open market" -- news-factory already does that check
-- against templated_markets itself, and a second copy of that rule here is
-- how two definitions of the same thing start disagreeing.
create or replace function public.topics_for_factory(p_limit int default 20)
returns table (
  topic text,
  baseline_count int,
  baseline_window_hours numeric,
  times_used int,
  last_verified_at timestamptz
)
language sql
stable
as $$
  select d.topic, d.baseline_count, d.baseline_window_hours, d.times_used, d.last_verified_at
    from public.discovered_topics d
   order by d.last_verified_at desc
   limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

revoke all on function public.topics_for_factory(int) from public;
grant execute on function public.topics_for_factory(int) to anon, authenticated, service_role;

-- Counting a use is separate from recording the topic, because the two
-- happen at different moments and by different accounts: whoever discovers
-- a subject is often not whoever eventually mints a market on it.
create or replace function public.mark_topic_used(p_topic text)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_can boolean;
  v_used int;
begin
  select can_propose_markets into v_can from public.users where id = auth.uid();
  if not coalesce(v_can, false) then
    raise exception 'this account is not authorized to mark a topic used';
  end if;

  update public.discovered_topics
     set times_used = times_used + 1
   where lower(topic) = lower(trim(coalesce(p_topic, '')))
   returning times_used into v_used;

  return v_used;   -- null when the topic is not one of ours, which is not an error
end;
$$;

revoke all on function public.mark_topic_used(text) from public, anon, authenticated;
grant execute on function public.mark_topic_used(text) to authenticated, service_role;
