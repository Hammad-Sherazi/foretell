-- schema_v104: cricket-signal is judged over cricket, not the platform.
do $$
declare v_cat text; v_n int;
begin
  select category into v_cat from public.signal_handler_categories()
   where handler = 'cricket-signal';
  if v_cat is distinct from 'cricket' then
    raise exception 'cricket-signal maps to % -- it would be judged over every open '
      'market platform-wide, which is schema_v70''s bug exactly', coalesce(v_cat, 'NOTHING');
  end if;
  raise notice '  ok  cricket-signal is judged over the cricket category';

  -- The splice. A re-emit is a retyping, and a retyping loses whatever
  -- the typist did not look at: v55 lost a column this way, v58 lost a
  -- function's grants, v64 got four things wrong in each of two
  -- functions. Every lane that existed before v104 must still exist.
  select count(*) into v_n from public.signal_handler_categories();
  if v_n < 11 then
    raise exception 'the map holds % rows, expected at least 11 -- the re-emit dropped a lane', v_n;
  end if;
  if not exists (select 1 from public.signal_handler_categories()
                  where handler = 'race-forecaster' and category = 'race')
     or not exists (select 1 from public.signal_handler_categories()
                  where handler = 'sports-odds-signal' and category = 'sports')
     or not exists (select 1 from public.signal_handler_categories()
                  where handler = 'weather' and category = 'weather') then
    raise exception 'the re-emit lost a lane that v70/v89/v95 put there';
  end if;
  raise notice '  ok  every lane that existed before v104 survived the re-emit';

  -- v58's fail-open default: a DROP discards grants and the recreation
  -- gets EXECUTE TO PUBLIC.
  --
  -- MEASURED, NOT ASSUMED: removing the revoke from v104 does NOT make
  -- this fail, because create-or-replace carries grants forward -- so the
  -- restated revoke is belt and braces here rather than load-bearing.
  -- Kept and recorded as such, the same treatment lending.js's dead
  -- borrower guard and v96's unreachable settlement assertion got, rather
  -- than deleted or claimed to fire. It becomes load-bearing the day this
  -- function's signature changes and the re-emit needs a DROP, which is
  -- exactly when nobody will remember.
  if has_function_privilege('public', 'public.signal_handler_categories()', 'execute') then
    raise exception 'signal_handler_categories is executable by PUBLIC';
  end if;
  if not has_function_privilege('authenticated', 'public.signal_handler_categories()', 'execute') then
    raise exception 'authenticated lost execute on signal_handler_categories';
  end if;
  raise notice '  ok  the grant is restated: PUBLIC refused, authenticated allowed';
end $$;
