-- schema_v97: the audit instruction has to name a call that works.
--
-- Opens on the production case: the string every race card published,
-- which told a verifier to call simulateRace positionally against a
-- function that takes one options object. The failure is loud -- the
-- function's own guard throws "a race needs a seed" -- but a verifier
-- who hits an error on the documented call cannot tell a wrong
-- instruction from wrong data, and the second reading is the one that
-- makes a sealed commitment look like a cover story.
--
-- The call SHAPE is checked in JavaScript, where the function lives
-- (scripts/test-race-verify-lockstep.js). What is checked here is that
-- the deployed function really carries the corrected sentence and that
-- the rest of the card is untouched.

\set ON_ERROR_STOP on

do $$
declare
  v_runner uuid; v_a uuid; v_b uuid;
  v_race public.races%rowtype;
  v_card jsonb;
  v_n int;
begin
  v_runner := '97000000-0000-0000-0000-000000000099'::uuid;
  v_a      := '97000000-0000-0000-0000-00000000000a'::uuid;
  v_b      := '97000000-0000-0000-0000-00000000000b'::uuid;
  insert into auth.users (id, email, raw_user_meta_data) values
    (v_runner, 'v97runner@foretell.local', '{"username":"v97runner"}'),
    (v_a,      'v97a@foretell.local',      '{"username":"v97a"}'),
    (v_b,      'v97b@foretell.local',      '{"username":"v97b"}');
  update public.users set can_run_races = true where id = v_runner;
  perform set_config('request.jwt.claim.sub', v_runner::text, true);

  v_race := public.open_race(8, 45, array[v_a, v_b]);
  v_card := public.race_card(v_race.id);

  -- A sealed race says the seed is withheld and names no replay call at
  -- all, because there is nothing yet to replay. Asserted first so the
  -- check below cannot pass by reading the wrong branch -- the
  -- instruction only exists once the seed is out, which is the whole
  -- shape of the mechanic.
  if (v_card ->> 'verify') not like '%sealed%' then
    raise exception 'an unrun race no longer says its seed is sealed: %', v_card ->> 'verify';
  end if;
  if v_card ->> 'revealed_seed' is not null then
    raise exception 'the seed leaked before the race ran';
  end if;
  raise notice '  ok  an unrun race says the seed is sealed, and it really is';

  -- ===================== the production case =========================
  -- Run it, because the audit instruction is the FINISHED branch.
  update public.races set runs_at = now() - interval '1 minute' where id = v_race.id;
  v_race := public.record_race_result(v_race.id, array[v_a, v_b]);
  v_card := public.race_card(v_race.id);

  if (v_card ->> 'verify') like '%simulateRace(seed,%' then
    raise exception 'the card still publishes the POSITIONAL call -- a verifier following it '
      'gets "a race needs a seed" and cannot tell a wrong instruction from wrong data';
  end if;
  raise notice '  ok  the audit line no longer tells a verifier to call simulateRace positionally';

  if (v_card ->> 'verify') not like '%simulateRace({ seed, laps, entrants })%' then
    raise exception 'the card does not name the real call at all: %', v_card ->> 'verify';
  end if;
  raise notice '  ok  and it names the one that actually runs, as an options object';

  if v_card ->> 'revealed_seed' is null then
    raise exception 'the seed was not revealed, so the instruction cannot be followed anyway';
  end if;
  raise notice '  ok  and the seed it tells you to use is actually there';

  -- ===================== nothing else moved ==========================
  -- The body is v96's text with one string changed. These are the keys
  -- a reader and the frontend both depend on; a splice that dropped one
  -- would be invisible until the page rendered blanks.
  foreach v_n in array array[1] loop null; end loop;
  if not (v_card ? 'grid' and v_card ? 'replay' and v_card ? 'seed_commitment'
          and v_card ? 'laps' and v_card ? 'status' and v_card ? 'market_id') then
    raise exception 'the splice dropped a key from the card: %', (select string_agg(k, ', ') from jsonb_object_keys(v_card) k);
  end if;
  raise notice '  ok  every key the page reads survived the re-emit';

  if jsonb_array_length(v_card -> 'grid') <> 2 then
    raise exception 'the grid came back with % entries rather than 2', jsonb_array_length(v_card -> 'grid');
  end if;
  raise notice '  ok  and the grid is still assembled correctly';

  raise notice '  -- schema_v97: 6 assertions';
end $$;
