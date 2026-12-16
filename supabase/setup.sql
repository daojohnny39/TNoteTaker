-- TNoteTaker's Supabase project: who may use the Realtime channels, and the
-- tables of saved lectures and their classes (further down).
--
-- Each account has one private channel, devices:<user id>, where the copies of
-- TNoteTaker signed in to it see each other (Presence) and pass the messages
-- that connect two of them directly (Broadcast). See src/devices.js.
-- Only that account may join, listen or send there.
--
-- Run it in the SQL editor (again after it changes; it's safe to rerun). Also turn off "Allow public access" in
-- Realtime Settings, so every channel needs these policies.
-- RLS is already on for realtime.messages; don't ALTER the table.

drop policy if exists "tnotetaker: own devices channel, read" on realtime.messages;
create policy "tnotetaker: own devices channel, read"
on realtime.messages
for select
to authenticated
using (
  (select realtime.topic()) = 'devices:' || (select auth.uid())::text
  and realtime.messages.extension in ('broadcast', 'presence')
);

drop policy if exists "tnotetaker: own devices channel, write" on realtime.messages;
create policy "tnotetaker: own devices channel, write"
on realtime.messages
for insert
to authenticated
with check (
  (select realtime.topic()) = 'devices:' || (select auth.uid())::text
  and realtime.messages.extension in ('broadcast', 'presence')
);

-- ---------------------------------------------------------------------------
-- Saved lectures (src/library.js): a row per lecture, which only its own
-- account can read or change. `body` is the transcript, voices and notes as
-- JSON, Brotli-compressed and base64-encoded by the app.
--
-- `size` is what a row takes (title, preview and body, in bytes, plus 256 for
-- the row itself, so empty rows aren't free). The trigger
-- sets it, and refuses a save that would take the account past its allowance:
-- 50 MB, or what lecture_quotas says for that account. To give someone more,
-- add a row there in the Table Editor (user_id from Authentication → Users,
-- bytes like 104857600 for 100 MB). The app shows the bar from these numbers.
--
-- A new column goes in an `alter table public.lectures add column if not exists`
-- further down, not in the list below: `create table if not exists` leaves a
-- table that's already there as it is, so rerunning the file wouldn't add it.

create table if not exists public.lectures (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title text not null default '' check (char_length(title) <= 200),
  started_at timestamptz not null default now(),
  duration real not null default 0 check (duration >= 0),
  preview text not null default '' check (char_length(preview) <= 300),
  note_count integer not null default 0 check (note_count >= 0),
  body text not null default '' check (octet_length(body) <= 8388608),
  size integer not null default 0,
  updated_at timestamptz not null default now()
);
create index if not exists lectures_user_started on public.lectures (user_id, started_at desc);
-- The class a lecture is in (the classes table, further down), or null.
alter table public.lectures add column if not exists class_id uuid;
alter table public.lectures enable row level security;

drop policy if exists "tnotetaker: own lectures" on public.lectures;
create policy "tnotetaker: own lectures"
on public.lectures
for all
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

create table if not exists public.lecture_quotas (
  user_id uuid primary key references auth.users (id) on delete cascade,
  bytes bigint not null check (bytes >= 0)
);
alter table public.lecture_quotas enable row level security;

drop policy if exists "tnotetaker: own quota, read" on public.lecture_quotas;
create policy "tnotetaker: own quota, read"
on public.lecture_quotas
for select
to authenticated
using ((select auth.uid()) = user_id);

-- The signed-in account's allowance, in bytes. 52428800 is 50 MB; keep it in
-- step with the trigger below and DEFAULT_QUOTA in src/library.js.
create or replace function public.lecture_quota()
returns bigint
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce((select q.bytes from public.lecture_quotas q where q.user_id = (select auth.uid())), 52428800);
$$;

create or replace function public.lectures_before_write()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  before_size bigint;
  others bigint;
  allowed bigint;
begin
  -- 256: the row itself, as ROW_BYTES in src/library.js.
  new.size := 256 + octet_length(new.title) + octet_length(new.preview) + octet_length(new.body);
  new.updated_at := now();
  if tg_op = 'UPDATE' then
    -- A row stays with its lecture and its account.
    new.id := old.id;
    new.user_id := old.user_id;
    before_size := old.size;
    -- Only its class changed (a move): that isn't a new version, so other
    -- computers keep their copy of the lecture, and an edit from one that
    -- saw the version before isn't taken for a clash. They read the class
    -- from the list.
    if (new.title, new.started_at, new.duration, new.preview, new.note_count, new.body)
       is not distinct from (old.title, old.started_at, old.duration, old.preview, old.note_count, old.body) then
      new.updated_at := old.updated_at;
    end if;
  else
    -- An upsert of a lecture that's already saved is checked like an update.
    select l.size into before_size from public.lectures l where l.id = new.id;
  end if;
  -- Edits that don't grow a lecture always go through, even over the allowance.
  if new.size > coalesce(before_size, 0) then
    -- One growing save at a time per account, so two can't both take the last room.
    perform pg_advisory_xact_lock(hashtextextended('tnotetaker lectures ' || new.user_id::text, 0));
    select coalesce(sum(l.size), 0) into others from public.lectures l where l.user_id = new.user_id and l.id <> new.id;
    select coalesce((select q.bytes from public.lecture_quotas q where q.user_id = new.user_id), 52428800) into allowed;
    if others + new.size > allowed then
      raise exception 'TNT_STORAGE_FULL' using errcode = 'P0001', hint = format('%s of %s bytes in use', others, allowed);
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists lectures_before_write on public.lectures;
create trigger lectures_before_write
before insert or update on public.lectures
for each row execute function public.lectures_before_write();

-- ---------------------------------------------------------------------------
-- Classes (src/library.js): the account's classes, which its lectures can be
-- put in, a row per class that only its own account can read or change.
-- `color` is one of the app's names for its swatches (indigo, teal...).
--
-- A lecture's class_id isn't a foreign key on purpose. Deleting a class leaves
-- its lectures as they are, and the app shows a lecture whose class is gone
-- under "Not in a class". With a key, the delete would rewrite every lecture in
-- the class, and the other computers would download each one again as changed.
-- A lecture moved into a class that another computer deleted meanwhile also
-- saves, rather than failing.

create table if not exists public.classes (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null default '' check (char_length(name) <= 60),
  color text not null default '' check (char_length(color) <= 20),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists classes_user on public.classes (user_id);
alter table public.classes enable row level security;

drop policy if exists "tnotetaker: own classes" on public.classes;
create policy "tnotetaker: own classes"
on public.classes
for all
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

create or replace function public.classes_before_write()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' then
    -- A row stays with its class and its account.
    new.id := old.id;
    new.user_id := old.user_id;
  elsif not exists (select 1 from public.classes c where c.id = new.id) then
    -- A new class (an upsert of one that's already saved is an update): 500 at
    -- most per account, so the table can't be filled. The app stops at 100.
    perform pg_advisory_xact_lock(hashtextextended('tnotetaker classes ' || new.user_id::text, 0));
    if (select count(*) from public.classes c where c.user_id = new.user_id) >= 500 then
      raise exception 'TNT_TOO_MANY_CLASSES' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists classes_before_write on public.classes;
create trigger classes_before_write
before insert or update on public.classes
for each row execute function public.classes_before_write();

revoke all on public.lectures, public.lecture_quotas, public.classes from anon;
grant select, insert, update, delete on public.lectures to authenticated;
grant select, insert, update, delete on public.classes to authenticated;
grant select on public.lecture_quotas to authenticated;
revoke execute on function public.lecture_quota() from public, anon;
grant execute on function public.lecture_quota() to authenticated;

-- ---------------------------------------------------------------------------
-- Friends (src/account.js): people add each other by the email they signed up
-- with. A request is kept by email, so sending one never tells whether that email
-- has an account; only someone signed in with that email (confirmed) sees it and
-- can accept. Once friends, each sees the other's name and email, their storage
-- server (address and certificate fingerprint) and the public keys of their
-- computers. A storage server lets in its owner's friends by those keys, so no
-- server ever sees anyone's sign-in token (src/storage.js).
--
-- The tables are read and written only through the functions below, which check
-- what goes in; nobody can read another account's profile or requests directly.

create table if not exists public.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default '' check (char_length(display_name) <= 60),
  device_keys text[] not null default '{}' check (cardinality(device_keys) <= 10),
  server_url text not null default '' check (char_length(server_url) <= 300),
  server_pin text not null default '' check (server_pin = '' or server_pin ~ '^[0-9A-F]{64}$'),
  updated_at timestamptz not null default now()
);
alter table public.profiles enable row level security;

drop policy if exists "tnotetaker: own profile, read" on public.profiles;
create policy "tnotetaker: own profile, read"
on public.profiles
for select
to authenticated
using ((select auth.uid()) = user_id);

create table if not exists public.friend_requests (
  id uuid primary key default gen_random_uuid(),
  from_user uuid not null references auth.users (id) on delete cascade,
  to_email text not null check (char_length(to_email) between 3 and 254),
  created_at timestamptz not null default now(),
  unique (from_user, to_email)
);
create index if not exists friend_requests_to on public.friend_requests (to_email);
alter table public.friend_requests enable row level security;

create table if not exists public.friendships (
  user_a uuid not null references auth.users (id) on delete cascade,
  user_b uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_a, user_b),
  check (user_a < user_b)
);
create index if not exists friendships_b on public.friendships (user_b);
alter table public.friendships enable row level security;

-- Asks `friend_email` to be friends. If they already asked you, you're friends now.
create or replace function public.request_friend(friend_email text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  wanted text := lower(trim(coalesce(friend_email, '')));
  mine text;
  other uuid;
begin
  if me is null then
    raise exception 'TNT_NOT_SIGNED_IN' using errcode = 'P0001';
  end if;
  if char_length(wanted) > 254 or wanted !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'TNT_BAD_EMAIL' using errcode = 'P0001';
  end if;
  select lower(u.email) into mine from auth.users u where u.id = me and u.email_confirmed_at is not null;
  if wanted = mine then
    raise exception 'TNT_OWN_EMAIL' using errcode = 'P0001';
  end if;
  select u.id into other from auth.users u where lower(u.email) = wanted and u.email_confirmed_at is not null;
  if other is not null and mine is not null
    and exists (select 1 from public.friend_requests r where r.from_user = other and r.to_email = mine) then
    insert into public.friendships (user_a, user_b) values (least(me, other), greatest(me, other)) on conflict do nothing;
    delete from public.friend_requests r
    where (r.from_user = other and r.to_email = mine) or (r.from_user = me and r.to_email = wanted);
    return;
  end if;
  if other is not null
    and exists (select 1 from public.friendships f where f.user_a = least(me, other) and f.user_b = greatest(me, other)) then
    return;
  end if;
  -- 100 waiting at most per account, so the table can't be filled.
  perform pg_advisory_xact_lock(hashtextextended('tnotetaker friend requests ' || me::text, 0));
  if (select count(*) from public.friend_requests r where r.from_user = me) >= 100 then
    raise exception 'TNT_TOO_MANY_REQUESTS' using errcode = 'P0001';
  end if;
  insert into public.friend_requests (from_user, to_email) values (me, wanted) on conflict do nothing;
end;
$$;

-- Accepts or declines a request sent to your (confirmed) email.
create or replace function public.answer_friend(request uuid, accept boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  mine text;
  asker uuid;
begin
  select lower(u.email) into mine from auth.users u where u.id = me and u.email_confirmed_at is not null;
  if mine is null then
    raise exception 'TNT_EMAIL_NOT_CONFIRMED' using errcode = 'P0001';
  end if;
  delete from public.friend_requests r where r.id = request and r.to_email = mine returning r.from_user into asker;
  if accept and asker is not null and asker <> me then
    insert into public.friendships (user_a, user_b) values (least(me, asker), greatest(me, asker)) on conflict do nothing;
  end if;
end;
$$;

-- Takes back a request you sent.
create or replace function public.cancel_friend_request(request uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.friend_requests r where r.id = request and r.from_user = (select auth.uid());
$$;

create or replace function public.remove_friend(friend uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.friendships f
  where f.user_a = least((select auth.uid()), friend) and f.user_b = greatest((select auth.uid()), friend);
$$;

-- Your friends, the requests waiting for you, and the ones you sent. A request
-- waiting for you shows who sent it (their email and name), not their account id.
create or replace function public.my_friends()
returns table (
  kind text,
  request_id uuid,
  user_id uuid,
  email text,
  display_name text,
  device_keys text[],
  server_url text,
  server_pin text,
  since timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  with me as (
    select u.id, lower(u.email) as email, u.email_confirmed_at is not null as confirmed
    from auth.users u
    where u.id = (select auth.uid())
  )
  select 'friend', null::uuid, o.id, o.email::text, coalesce(p.display_name, ''), coalesce(p.device_keys, '{}'),
    coalesce(p.server_url, ''), coalesce(p.server_pin, ''), f.created_at
  from public.friendships f
  join me on me.id in (f.user_a, f.user_b)
  join auth.users o on o.id = case when f.user_a = me.id then f.user_b else f.user_a end
  left join public.profiles p on p.user_id = o.id
  union all
  select 'incoming', r.id, null::uuid, o.email::text, coalesce(p.display_name, ''), '{}'::text[], '', '', r.created_at
  from public.friend_requests r
  join me on me.confirmed and r.to_email = me.email
  join auth.users o on o.id = r.from_user
  left join public.profiles p on p.user_id = o.id
  union all
  select 'outgoing', r.id, null::uuid, r.to_email, '', '{}'::text[], '', '', r.created_at
  from public.friend_requests r
  join me on r.from_user = me.id;
$$;

-- Your name, and the storage server your friends' computers reach you on.
create or replace function public.set_profile(new_name text, new_url text, new_pin text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  url text := left(trim(coalesce(new_url, '')), 300);
  pin text := upper(trim(coalesce(new_pin, '')));
begin
  if me is null then
    raise exception 'TNT_NOT_SIGNED_IN' using errcode = 'P0001';
  end if;
  if url <> '' and url !~* '^https?://' then
    raise exception 'TNT_BAD_URL' using errcode = 'P0001';
  end if;
  if pin <> '' and pin !~ '^[0-9A-F]{64}$' then
    raise exception 'TNT_BAD_PIN' using errcode = 'P0001';
  end if;
  insert into public.profiles (user_id, display_name, server_url, server_pin)
  values (me, left(trim(coalesce(new_name, '')), 60), url, pin)
  on conflict (user_id) do update
  set display_name = excluded.display_name,
      server_url = excluded.server_url,
      server_pin = excluded.server_pin,
      updated_at = now();
end;
$$;

-- Just your name, leaving the server as it is (a computer without a server of its own).
create or replace function public.set_profile_name(new_name text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then
    raise exception 'TNT_NOT_SIGNED_IN' using errcode = 'P0001';
  end if;
  insert into public.profiles as p (user_id, display_name) values (me, left(trim(coalesce(new_name, '')), 60))
  on conflict (user_id) do update set display_name = excluded.display_name, updated_at = now();
end;
$$;

-- Takes your server out of your profile, only if it's still `old_url`: another
-- computer may have put its own there since.
create or replace function public.clear_profile_server(old_url text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.profiles
  set server_url = '', server_pin = '', updated_at = now()
  where user_id = (select auth.uid()) and server_url = old_url and old_url <> '';
$$;

-- Lists one of your computers' public keys (the newest 10 are kept).
create or replace function public.add_device_key(new_key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then
    raise exception 'TNT_NOT_SIGNED_IN' using errcode = 'P0001';
  end if;
  if new_key is null or char_length(new_key) not between 40 and 100 or new_key !~ '^[A-Za-z0-9_-]+$' then
    raise exception 'TNT_BAD_KEY' using errcode = 'P0001';
  end if;
  insert into public.profiles as p (user_id, device_keys) values (me, array[new_key])
  on conflict (user_id) do update
  set device_keys = case
      when new_key = any (p.device_keys) then p.device_keys
      else (array_append(p.device_keys, new_key))[greatest(1, cardinality(p.device_keys) - 8):]
    end,
    updated_at = now();
end;
$$;

revoke all on public.profiles, public.friend_requests, public.friendships from anon, authenticated;
grant select on public.profiles to authenticated;
revoke execute on function public.request_friend(text), public.answer_friend(uuid, boolean), public.cancel_friend_request(uuid),
  public.remove_friend(uuid), public.my_friends(), public.set_profile(text, text, text), public.set_profile_name(text),
  public.clear_profile_server(text), public.add_device_key(text)
  from public, anon;
grant execute on function public.request_friend(text), public.answer_friend(uuid, boolean), public.cancel_friend_request(uuid),
  public.remove_friend(uuid), public.my_friends(), public.set_profile(text, text, text), public.set_profile_name(text),
  public.clear_profile_server(text), public.add_device_key(text)
  to authenticated;

-- The API picks up the new table and function now rather than in a minute.
notify pgrst, 'reload schema';
