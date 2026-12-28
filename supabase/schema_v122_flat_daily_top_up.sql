-- schema_v122: the daily top-up is a flat $5.
--
-- It used to start at $5 and add $1 for each day in a row, up to $15. That
-- paid an account for showing up, whether or not its forecasts were any good,
-- and it punished a missed day. Foretell is a signal, never a betting board
-- (docs/vision.md), so it does not run a login streak.
--
-- Re-emitted from schema_v4. The verification, rate limit, 20 hour wait and
-- bot refusal are unchanged. Only the amount and the note differ. No balance
-- or past grant changes. users.streak_count is kept but nothing writes to it.

create or replace function public.claim_daily()
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_hours numeric;
  v_amount constant bigint := 500;
begin
  perform public.enforce_rate_limit('claim');
  select * into v_user from public.users where id = auth.uid() for update;
  if not found then raise exception 'not authenticated'; end if;
  if v_user.is_bot then raise exception 'bot accounts have no balance to claim'; end if;
  if v_user.verified_at is null then raise exception 'verify your account before claiming'; end if;

  if v_user.last_claim_at is not null then
    v_hours := extract(epoch from (now() - v_user.last_claim_at)) / 3600.0;
    if v_hours < 20 then
      raise exception 'already claimed -- next claim available in % hours', round(20 - v_hours, 1);
    end if;
  end if;

  update public.users
    set balance = balance + v_amount, last_claim_at = now(),
        lifetime_granted = lifetime_granted + v_amount
    where id = v_user.id returning * into v_user;
  insert into public.grants (user_id, amount, kind, note)
    values (v_user.id, v_amount, 'daily', 'daily top-up');
  return v_user;
end;
$$;

comment on column public.users.streak_count is
  'Unused since schema_v122: the daily top-up is flat, so days in a row are not counted.';

select public.record_migration('schema_v122_flat_daily_top_up.sql');
