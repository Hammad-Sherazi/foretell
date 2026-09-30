-- ============================================================================
-- Foretell — migration v1 -> v2 (bots, admin, resolution workflow)
-- Only run this if you already applied the original schema.sql. If you're
-- starting fresh, run schema.sql instead -- don't run both.
-- ============================================================================

alter table public.users add column if not exists is_bot boolean not null default false;
alter table public.users add column if not exists is_admin boolean not null default false;

alter table public.markets drop constraint if exists markets_status_check;
alter table public.markets add constraint markets_status_check
  check (status in ('open', 'pending_resolution', 'disputed', 'resolved'));
alter table public.markets add column if not exists proposed_outcome text check (proposed_outcome in ('YES', 'NO'));
alter table public.markets add column if not exists proposed_by uuid references public.users(id);
alter table public.markets add column if not exists proposed_at timestamptz;
alter table public.markets add column if not exists dispute_window_hours int not null default 24;
create index if not exists markets_status_idx on public.markets (status);

create table if not exists public.disputes (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  user_id uuid not null references public.users(id),
  reason text not null check (char_length(reason) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index if not exists disputes_market_idx on public.disputes (market_id);

create table if not exists public.bot_signals (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  bot_id uuid not null references public.users(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  confidence int not null check (confidence between 1 and 99),
  note text,
  created_at timestamptz not null default now()
);
create index if not exists bot_signals_market_idx on public.bot_signals (market_id);

alter table public.disputes enable row level security;
alter table public.bot_signals enable row level security;
drop policy if exists "public read disputes" on public.disputes;
create policy "public read disputes" on public.disputes for select using (true);
drop policy if exists "public read bot signals" on public.bot_signals;
create policy "public read bot signals" on public.bot_signals for select using (true);

-- Drop the old unrestricted resolve_market -- replaced by the propose/
-- dispute/finalize/admin-override flow below.
drop function if exists public.resolve_market(uuid, text);

-- Now paste in, from schema.sql: _settle_market, place_order (the updated
-- version with the is_bot guard), propose_resolution, dispute_resolution,
-- finalize_resolution, admin_resolve_market, submit_bot_signal, and
-- admin_set_bot. They're all `create or replace function`, so re-running
-- them here is safe and won't duplicate anything -- copy the entire
-- "RESOLUTION WORKFLOW" and "BOTS" sections plus the updated
-- "MATCHING ENGINE" -> place_order block from schema.sql and run them
-- after the statements above.

alter publication supabase_realtime add table public.disputes, public.bot_signals;
