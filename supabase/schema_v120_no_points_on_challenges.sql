-- schema_v120: no points on challenges, enforced by the database.
--
-- Foretell is a prediction market that produces a signal, never a betting
-- board (docs/vision.md). A challenge is an argument on the public record:
-- one account says YES, another says NO, and the outcome shows who was right.
-- Points riding on it would make it a wager between two accounts.
--
-- The site stopped offering points and Foretell's own agents never send them,
-- but create_challenge() still accepted p_stake_points from anyone who called
-- it directly. This closes that, on the table itself, so no function written
-- later can open it again.
--
-- What is refused: a new challenge with points on it, adding points to an
-- existing one, and accepting one that already carries points.
--
-- What still works: a challenge without points, exactly as before, and the
-- way out for any challenge that had points on it before today. It can be
-- declined, expire or settle, and the points go back or are paid as they
-- were promised. That is why the escrow functions (v60) are left alone.
-- No balance, score or existing row is changed by this file.

create or replace function public._refuse_challenge_points()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.stake_points > 0 and (
       tg_op = 'INSERT'
       or new.stake_points > old.stake_points
       or (new.status = 'accepted' and old.status is distinct from 'accepted')
     ) then
    raise exception 'challenges carry no points. Send it without p_stake_points and it is public straight away.';
  end if;
  return new;
end;
$$;
revoke all on function public._refuse_challenge_points() from public, anon, authenticated;

drop trigger if exists challenges_no_points on public.challenges;
create trigger challenges_no_points
  before insert or update on public.challenges
  for each row execute function public._refuse_challenge_points();

select public.record_migration('schema_v120_no_points_on_challenges.sql');
