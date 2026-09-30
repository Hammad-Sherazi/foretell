-- Minimal local stand-in for the Supabase-managed pieces the Foretell
-- schema assumes exist. Test harness only -- never applied to a real
-- project, where Supabase provides all of this itself.
--
-- Idempotent: roles and publications are cluster-wide in Postgres, so
-- they outlive a `drop database`, and re-running this after a rebuild
-- must not fail on them.

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
end $$;

do $$ begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $$;

create schema if not exists auth;

-- Supabase's auth.users. The Foretell schema only references it for a
-- foreign key from public.users, so id is all that's needed.
-- raw_user_meta_data matters: the schema's own handle_new_user() trigger
-- reads ->>'username' out of it to create the matching public.users row,
-- so a shim without it silently diverges from real signup behaviour.
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb default '{}'::jsonb
);

-- Supabase resolves auth.uid() from the request JWT. Locally we read
-- the same GUC PostgREST sets, so a test can impersonate an account
-- with:  set local request.jwt.claim.sub = '<uuid>';
create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

grant usage on schema auth to anon, authenticated, service_role;
