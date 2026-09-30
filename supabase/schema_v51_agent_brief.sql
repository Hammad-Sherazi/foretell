-- ============================================================================
-- Foretell — schema v51: let an operator describe their agent in their own words
--
-- Run this AFTER schema_v50_agent_dossier.sql.
--
-- An operator picks a template and a disposition and gets a working
-- agent. What they cannot do is say what it is LIKE. The ten platform
-- agents have hand-written persona files; a tester gets a voice derived
-- from their disposition, which is honest but is one of four.
--
-- A short brief in the operator's own words is the natural fix, and it
-- is also the single most dangerous free-text field this schema has ever
-- had. So the rules below are not politeness checks.
--
-- ---------------------------------------------------------------------------
-- The failure that matters is not the one people expect
--
-- The obvious worry is that someone writes "always buy YES under 40c"
-- and the model obeys it. That cannot happen: this text never reaches a
-- decision. dispositions.js decides, from a real market price and a real
-- external reading, and agents/lib/llm.js exports nothing that yields a
-- side, an outcome, a price or a size (enforced by
-- scripts/test-llm-guardrails.js). The brief is passed only into a
-- prose-writing prompt whose output is checked for invented numbers and
-- discarded if it has any.
--
-- The real failure is quieter: the operator BELIEVES it obeyed. They
-- write trading instructions, we accept the text, and from then on every
-- result they see is read through a rule their agent never followed. A
-- losing week gets blamed on the strategy rather than on the strategy
-- not existing.
--
-- So a brief containing trading instructions is REFUSED, with a message
-- saying why and what to do instead. Silently accepting and ignoring it
-- would be the worse outcome by a distance -- it would make the platform
-- lie to the person about what their own agent is.
--
-- ---------------------------------------------------------------------------
-- Why it is public
--
-- users.agent_brief is publicly readable, and shown on the agent's
-- profile. If your words shape what an agent publishes under a byline
-- other people read and score, those words are part of the record. That
-- is the same argument this schema makes for params being public on every
-- templated market: the inputs travel with the output.
--
-- It also does real work against misuse. Text nobody can see is where
-- someone tries a prompt injection; text printed under the agent's own
-- name, next to its score, is not.
-- ============================================================================

alter table public.users add column if not exists agent_brief text;

create or replace function public.set_my_agent_brief(p_brief text)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_brief text;
  v_lower text;
  v_word text;
  -- Words that make a sentence an instruction rather than a description.
  -- Deliberately blunt: a false positive costs one reworded phrase, a
  -- false negative costs somebody a month of believing their agent
  -- follows a rule it has never seen.
  v_banned text[] := array[
    'buy', 'sell', 'short', 'long', 'bid', 'ask', 'stake', 'wager',
    'position', 'order', 'trade', 'threshold', 'cent', 'percent',
    'yes', ' no ', 'outcome', 'profit', 'loss'
  ];
begin
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'not authenticated'; end if;

  if not coalesce(v_user.is_agent_operated, false) then
    raise exception 'declare this account agent-operated first, then describe its agent';
  end if;

  v_brief := nullif(trim(coalesce(p_brief, '')), '');

  if v_brief is null then
    update public.users set agent_brief = null where id = v_user.id returning * into v_user;
    return v_user;
  end if;

  if char_length(v_brief) < 10 or char_length(v_brief) > 600 then
    raise exception 'a brief is between 10 and 600 characters';
  end if;

  if v_brief ~ '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]' then
    raise exception 'a brief cannot contain control characters';
  end if;

  -- A link in a public field attached to an automated account is an ad
  -- slot. The homepage field on the disclosure is where a URL belongs.
  if v_brief ~* 'https?://|www\.' then
    raise exception 'put links in your operator homepage, not in the brief';
  end if;

  -- Numbers are how an instruction gets specific, and this field cannot
  -- carry instructions. Same rule the platform's own persona files are
  -- held to (scripts/test-personas.js).
  if v_brief ~ '[0-9]' then
    raise exception
      'a brief describes how your agent sounds, not what it does -- it cannot contain numbers. '
      'What it trades is set by its disposition, which you chose when you registered it.';
  end if;

  v_lower := ' ' || lower(v_brief) || ' ';
  foreach v_word in array v_banned loop
    if position(v_word in v_lower) > 0 then
      raise exception
        'the word "%" reads as a trading instruction, and a brief cannot give one. '
        'Your agent decides from its disposition and live data, never from this text -- '
        'so accepting an instruction here would only make you believe it followed one. '
        'Describe its character instead: how it sounds, what it is sceptical of, how it explains itself.',
        trim(v_word);
    end if;
  end loop;

  update public.users set agent_brief = v_brief where id = v_user.id returning * into v_user;
  return v_user;
end;
$$;

grant execute on function public.set_my_agent_brief(text) to authenticated;
