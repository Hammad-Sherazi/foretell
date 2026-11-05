-- schema_v91_cites_no_facts.sql
--
-- One new allowed value in model_calls.reject_reason.
--
-- WHY THIS MIGRATION IS REQUIRED BEFORE THE CODE THAT NEEDS IT, rather than
-- deferrable like v88/v89. PostgREST refuses a bulk insert whose rows break a
-- CHECK, and it refuses the WHOLE batch -- so one `cites_no_facts` row in a
-- run would lose that run's entire model_calls log, with the only symptom a
-- swallowed console line, because orchestrator.js deliberately never lets a
-- telemetry failure mask a real agent result. schema_v49's own header names
-- this hazard; this is the first time a new reason has actually been added
-- since, so it is the first time it has mattered.
--
-- WHY A NEW NAME RATHER THAN REUSING ONE. schema_v78 reused `too_long` for a
-- truncated generation, on the stated grounds that "both cases have the same
-- fix -- the answer did not fit the space allowed for it". That argument does
-- not transfer here. The whole reason reject_reason is a column and not a
-- boolean (schema_v49) is that the reason names the fix, and these name
-- opposite ones:
--
--   ungrounded_number  the model invented a figure            -> grounding worked
--   cites_no_facts     the model cited none of the real ones  -> the prompt or
--                                                                the model is
--                                                                not engaging
--                                                                with the data
--
-- Folding the second into the first would have hidden exactly the finding that
-- prompted this migration: a 100% accept rate on text that explained nothing.
alter table public.model_calls
  drop constraint if exists model_calls_reject_reason_check;

alter table public.model_calls
  add constraint model_calls_reject_reason_check
  check (reject_reason in (
    'unreachable', 'timed_out', 'budget_exhausted',
    'bad_json', 'not_in_options', 'not_in_source',
    'ungrounded_number', 'too_long', 'empty', 'contained_url', 'control_chars',
    'cites_no_facts'
  ));

select public.record_migration('schema_v91_cites_no_facts.sql');
