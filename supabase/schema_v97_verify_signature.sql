-- schema_v97: the audit instruction told a stranger to call the
-- verifier wrongly.
--
-- race_card()'s `verify` string is the load-bearing sentence of the
-- whole race mechanic. Everything else about a race rests on it: the
-- seed is sealed until the market closes precisely SO THAT a stranger
-- can replay the race afterwards and check it was not rigged. That
-- check is the only thing standing between "a sealed commitment" and
-- "trust us".
--
-- It said:
--
--     replay simulateRace(seed, laps, entrants) from agents/lib/race.js
--
-- agents/lib/race.js declares:
--
--     function simulateRace({ seed, laps = 8, entrants = [] })
--
-- One options object, not three positional arguments. Anyone following
-- the published instruction gets
--
--     Error: a race needs a seed -- without one the result cannot be
--     replayed
--
-- thrown by the guard on the function's own second line -- so the
-- failure is at least loud rather than silently producing a different
-- race. But a verifier who hits an error on the documented call has no
-- way to tell "the instruction is wrong" from "the data is wrong", and
-- the second reading is the one that makes the platform look like it is
-- hiding something.
--
-- This codebase's signature defect, in the one sentence that cannot
-- afford it: two files each individually correct, wrong only in
-- relation to each other. The SQL is right about what to do and wrong
-- about how to call it; the function is right and has never been
-- called that way by anything in this repo, which is why nothing
-- noticed -- agents/race-steward.js uses the object form everywhere it
-- actually runs a race, and published the positional form in its
-- resolution evidence.
--
-- Found by writing a throwaway render of the replay chart and calling
-- the function the way the published line says to.
--
-- race_card() returns jsonb, so this is a plain create or replace: no
-- DROP, and therefore no repeat of the grant loss schema_v58 had to
-- clean up after schema_v55. The body is schema_v96's own text with one
-- string changed, spliced programmatically and diffed -- schema_v64
-- re-transcribed two settled functions from memory and got four things
-- wrong in each.
--
-- scripts/test-race-verify-lockstep.js now compares every published
-- instruction against the function's real parameter list, in both this
-- file and agents/race-steward.js, so the sentence cannot drift from
-- the code again.

create or replace function public.race_card(p_race_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'id', r.id, 'laps', r.laps, 'status', r.status,
    'seed_commitment', r.seed_commitment,
    'revealed_seed', r.revealed_seed,
    'replay', r.replay,
    'market_id', r.market_id,
    'opens_at', r.opens_at, 'runs_at', r.runs_at, 'finished_at', r.finished_at,
    'winner_id', r.winner_id,
    'verify', case when r.revealed_seed is null
      then 'the seed is sealed; sha256(seed) is published above and the seed is revealed when the race runs'
      else 'check sha256(revealed_seed) = seed_commitment, then replay simulateRace({ seed, laps, entrants }) from agents/lib/race.js -- one options object, not three positional arguments' end,
    'grid', coalesce((
      select jsonb_agg(jsonb_build_object(
        'user_id', e.user_id, 'username', u.username, 'alias', u.alias,
        'pace', e.pace, 'ballast', e.ballast, 'stake_credits', e.stake_credits,
        'risk', e.risk, 'pit_laps', e.pit_laps,
        'finish_position', e.finish_position,
        'wins', s.wins, 'races', s.races, 'credits', s.credits
      ) order by coalesce(e.finish_position, 99), e.pace desc)
        from public.race_entries e
        join public.users u on u.id = e.user_id
        left join public.race_standings s on s.user_id = e.user_id
       where e.race_id = r.id), '[]'::jsonb)
  )
    from public.races r where r.id = p_race_id;
$$;

select public.record_migration('schema_v97_verify_signature.sql');
