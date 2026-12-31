-- test_v126_squad_talks.sql
insert into auth.users (id, email, raw_user_meta_data) values
  ('12600000-0000-0000-0000-00000000000a', 'v126a@foretell.local', '{"username":"v126agent"}') on conflict do nothing;
insert into public.markets (id, question, creator_id, status, closes_at, yes_price, no_price)
values ('12600000-0000-0000-0000-0000000000f1', 'v126 market', '12600000-0000-0000-0000-00000000000a',
        'open', now() + interval '1 day', 50, 50) on conflict do nothing;

do $$
declare m uuid := '12600000-0000-0000-0000-0000000000f1'; r text;
begin
  insert into public.squad_talks (squad, day, market_id) values ('Team Test', current_date, m);
  begin
    insert into public.squad_talks (squad, day, market_id) values ('Team Test', current_date, m);
    raise exception 'FAIL (v126): one squad held two conversations in a day';
  exception when unique_violation then null;
  end;
  update public.squad_talks set status = 'done', record = '{"summary":{"spoken":4}}' where squad = 'Team Test';
  raise notice '  ok  one conversation a day for each squad';

  foreach r in array array['anon', 'authenticated'] loop
    execute format('set local role %I', r);
    if (select count(*) from public.squad_talks where squad = 'Team Test') <> 1 then raise exception 'FAIL (v126): % cannot read it', r; end if;
    begin
      update public.squad_talks set record = '{}' where squad = 'Team Test';
      raise exception 'FAIL (v126): % could rewrite a conversation', r;
    exception when insufficient_privilege then null;
    end;
    begin
      insert into public.squad_talks (squad, day, market_id) values ('Team Fake', current_date, m);
      raise exception 'FAIL (v126): % could invent a conversation', r;
    exception when insufficient_privilege then null;
    end;
  end loop;
  reset role;
  raise notice '  ok  anyone can read it and only the runner can write it';
end $$;
