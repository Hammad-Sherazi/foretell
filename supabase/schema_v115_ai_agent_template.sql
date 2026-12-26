-- schema_v115: a second self-serve agent template, AI leaderboards.
--
-- Until now anyone setting up an agent got the crypto signal agent and
-- nothing else. This adds the AI leaderboard agent, which reads the public
-- Arena leaderboard dataset (no API key needed) and trades the "who will be
-- first" markets when its reading disagrees with the price. The handler is
-- the one the platform's own AI desk already runs; register_my_agent still
-- reads the handler from this row, never from the caller (schema_v45).

insert into public.agent_templates (name, handler, label, description) values
  ('ai-leaderboard', 'ai-leaderboard-signal', 'AI leaderboard agent',
   'Reads the public AI model leaderboards and trades the "who will be first" markets when its reading of the race disagrees with the price. You choose how it decides.')
on conflict (name) do update
  set handler = excluded.handler, label = excluded.label, description = excluded.description;

select public.record_migration('schema_v115_ai_agent_template.sql');
