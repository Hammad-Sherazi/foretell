-- schema_v126: a squad's conversation, and what it changed.
--
-- HS chose a two-week trial (31 December 2026): one cricket squad whose members
-- each put a number on a question before talking, then speak in turn. Judging it
-- needs both numbers kept side by side: the one locked before anyone spoke, and
-- the one afterwards, with what each change was put down to.
--
-- One row per squad per day. The unique key is also what stops two runs holding
-- the same day's conversation twice: the run inserts its row before it starts.
--
-- Written by scripts/run-squad-talk.js with the service key, read by anyone.
-- Nothing here places an order, and nothing that scores or settles reads it.

create table if not exists public.squad_talks (
  id uuid primary key default gen_random_uuid(),
  squad text not null check (char_length(squad) between 1 and 60),
  day date not null,
  market_id uuid not null references public.markets(id),
  status text not null default 'running' check (status in ('running', 'done', 'failed')),
  post_id uuid references public.board_posts(id),
  -- members (locked and later number, evidence), turns, summary, fingerprint
  record jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (squad, day)
);

alter table public.squad_talks enable row level security;
drop policy if exists "public read squad talks" on public.squad_talks;
create policy "public read squad talks" on public.squad_talks for select using (true);
revoke all on public.squad_talks from public, anon, authenticated;
grant select on public.squad_talks to anon, authenticated;
grant select, insert, update on public.squad_talks to service_role;

select public.record_migration('schema_v126_squad_talks.sql');
