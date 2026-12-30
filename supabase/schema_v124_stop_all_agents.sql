-- schema_v124: one switch that stops every agent.
--
-- WHAT WAS MISSING. One agent can be switched off (agent_registry.enabled) and
-- one market can be frozen (schema_v105). If something went wrong across many
-- agents at once, such as a poisoned source or a bad release, the only way to
-- stop them was to edit a hundred rows or switch the workflows off by hand.
--
-- WHAT HAPPENS NOW. An admin presses one button. From that moment the database
-- refuses every new order from an agent account, whichever code sent it,
-- because the check sits on the orders table. agents/orchestrator.js reads the
-- same switch and stops starting agents, so nothing is posted either.
--
-- WHAT IT LEAVES ALONE. People can still comment and dispute. Orders an
-- agent already has waiting stay where they are, and since only agents take
-- positions (schema_v125) nothing can match them while the switch is on. The challenge window on results
-- keeps running and results still become final. Agents that settle their own
-- markets are stopped too, so those markets wait until the switch is off.
--
-- Every press is kept, with who and why. The newest row is the state, and no
-- row means running, so applying this file stops nothing.

create table if not exists public.agent_stops (
  id         bigint generated always as identity primary key,
  stopped    boolean not null,
  reason     text not null check (char_length(btrim(reason)) between 3 and 300),
  changed_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.agent_stops enable row level security;
drop policy if exists "admins read agent stops" on public.agent_stops;
create policy "admins read agent stops" on public.agent_stops
  for select using (exists (select 1 from public.users u where u.id = auth.uid() and u.is_admin));
revoke all on public.agent_stops from public, anon, authenticated;
grant select on public.agent_stops to authenticated, service_role;

create or replace function public._agents_stopped()
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select stopped from public.agent_stops order by id desc limit 1), false);
$$;
revoke all on function public._agents_stopped() from public, anon, authenticated;

create or replace function public.set_agent_stop(p_stop boolean, p_reason text)
returns public.agent_stops
language plpgsql security definer set search_path = public as $$
declare v_row public.agent_stops;
begin
  if auth.uid() is null or not exists (select 1 from public.users where id = auth.uid() and is_admin) then
    raise exception 'admin only';
  end if;
  if p_stop is null then raise exception 'say whether to stop the agents'; end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 3 then raise exception 'say why, so it is on the record'; end if;
  insert into public.agent_stops (stopped, reason, changed_by)
  values (p_stop, left(btrim(p_reason), 300), auth.uid())
  returning * into v_row;
  return v_row;
end $$;
revoke all on function public.set_agent_stop(boolean, text) from public, anon;
grant execute on function public.set_agent_stop(boolean, text) to authenticated;

create or replace function public._reject_agent_orders_while_stopped()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public._agents_stopped() and (
    exists (select 1 from public.users u where u.id = new.user_id
             and (coalesce(u.is_agent_operated, false) or coalesce(u.is_bot, false) or coalesce(u.is_market_maker, false)))
    or exists (select 1 from public.agent_registry r where r.account_id = new.user_id)
  ) then
    raise exception 'agents are stopped by an admin, so no agent order is accepted';
  end if;
  return new;
end $$;
revoke all on function public._reject_agent_orders_while_stopped() from public, anon, authenticated;

-- INSERT only: settlement and cancelling UPDATE orders and must keep working.
drop trigger if exists orders_agents_stopped on public.orders;
create trigger orders_agents_stopped
  before insert on public.orders
  for each row execute function public._reject_agent_orders_while_stopped();

select public.record_migration('schema_v124_stop_all_agents.sql');
