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
-- Kept off friends' class lists (the class menu's "Hide from friends").
alter table public.classes add column if not exists hidden boolean not null default false;
-- Shared on a storage server from one of the account's computers, the way classes
-- were shared before they went through the account (further down). Such a class
-- stays off friends' class lists and isn't shared through the account as well:
-- its classmates are on the server, and only that computer has its invite. Only
-- that computer sets or clears it (src/library.js uploadClass).
alter table public.classes add column if not exists shared_on_server boolean not null default false;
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
-- Whether friends see your classes and can ask to join (the Friends dialog's switch).
alter table public.profiles add column if not exists show_classes boolean not null default false;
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

-- Each also leaves the other's shared classes, and their requests to join them go
-- (the class tables are further down).
create or replace function public.remove_friend(friend uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
begin
  if friend = me then
    return;
  end if;
  delete from public.friendships f
  where f.user_a = least(me, friend) and f.user_b = greatest(me, friend);
  delete from public.class_members m
  using public.class_shares s
  where m.share_id = s.share_id
    and ((s.owner_id = me and m.user_id = friend) or (s.owner_id = friend and m.user_id = me));
  delete from public.class_join_requests r
  using public.classes c
  where r.class_id = c.id
    and ((c.user_id = me and r.from_user = friend) or (c.user_id = friend and r.from_user = me));
end;
$$;

-- Your friends, the requests waiting for you, and the ones you sent. A request
-- waiting for you shows who sent it (their email and name), not their account id.
-- (Dropped first: a function's columns can't change in place.)
drop function if exists public.my_friends();
create function public.my_friends()
returns table (
  kind text,
  request_id uuid,
  user_id uuid,
  email text,
  display_name text,
  device_keys text[],
  server_url text,
  server_pin text,
  since timestamptz,
  show_classes boolean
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
    coalesce(p.server_url, ''), coalesce(p.server_pin, ''), f.created_at, coalesce(p.show_classes, false)
  from public.friendships f
  join me on me.id in (f.user_a, f.user_b)
  join auth.users o on o.id = case when f.user_a = me.id then f.user_b else f.user_a end
  left join public.profiles p on p.user_id = o.id
  union all
  select 'incoming', r.id, null::uuid, o.email::text, coalesce(p.display_name, ''), '{}'::text[], '', '', r.created_at, false
  from public.friend_requests r
  join me on me.confirmed and r.to_email = me.email
  join auth.users o on o.id = r.from_user
  left join public.profiles p on p.user_id = o.id
  union all
  select 'outgoing', r.id, null::uuid, r.to_email, '', '{}'::text[], '', '', r.created_at, false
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

-- ---------------------------------------------------------------------------
-- Shared classes (src/library.js), through the account, so nobody's computer or
-- server has to be reachable from anyone else's. A shared class is one of its
-- owner's classes. Everyone in it, the owner too, has a row in class_members
-- naming the class of their own that holds it, and each of them sees the
-- lectures the others keep in theirs. Those lectures stay in their authors' own
-- rows (no copies, nothing taken from anyone else's allowance); only the
-- functions below read them for classmates, so the lectures table's own rule
-- (each account reads its own) stays as it is.
--
-- Friends see each other's classes (names, never what's in them) once they turn
-- on showing them (profiles.show_classes), except hidden ones, and ask to join.
-- The owner lets them in or not. Anyone else joins with the class's invite code,
-- which only its owner gets. A class shared on a storage server before this
-- (src/storage.js, classes.shared_on_server) stays there, joined by its invite.
-- Deleting a class takes its share with it (the owner's) or leaves it (anyone
-- else's), and unfriending takes each out of the other's classes.

-- Helpers for the functions below; the API can't reach them.
create schema if not exists tnt_private;
revoke all on schema tnt_private from public, anon, authenticated;

create table if not exists public.class_shares (
  share_id uuid primary key default gen_random_uuid(),
  class_id uuid not null unique references public.classes (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  invite_code text not null check (char_length(invite_code) between 32 and 100),
  created_at timestamptz not null default now()
);
create index if not exists class_shares_owner on public.class_shares (owner_id);
alter table public.class_shares enable row level security;

create table if not exists public.class_members (
  share_id uuid not null references public.class_shares (share_id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  class_id uuid not null unique references public.classes (id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (share_id, user_id)
);
create index if not exists class_members_user on public.class_members (user_id);
alter table public.class_members enable row level security;

-- A friend's request to join a class, waiting for its owner.
create table if not exists public.class_join_requests (
  id uuid primary key default gen_random_uuid(),
  class_id uuid not null references public.classes (id) on delete cascade,
  from_user uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (class_id, from_user)
);
create index if not exists class_join_requests_from on public.class_join_requests (from_user);
alter table public.class_join_requests enable row level security;

create or replace function tnt_private.friends(a uuid, b uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from public.friendships f where f.user_a = least(a, b) and f.user_b = greatest(a, b));
$$;

-- A class someone keeps a class they joined in (not one they share themselves).
create or replace function tnt_private.joined(target uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.class_members m join public.class_shares s on s.share_id = m.share_id
    where m.class_id = target and s.class_id <> target
  );
$$;

-- `target`'s share, made now (with its owner in it) if it has none.
create or replace function tnt_private.share_of(target uuid, owner uuid)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  found_share uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('tnotetaker class share ' || target::text, 0));
  select s.share_id into found_share from public.class_shares s where s.class_id = target;
  if found_share is null then
    -- Two random UUIDs: 244 random bits.
    insert into public.class_shares (class_id, owner_id, invite_code)
    values (target, owner, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
    returning share_id into found_share;
    insert into public.class_members (share_id, user_id, class_id) values (found_share, owner, target);
  end if;
  return found_share;
end;
$$;

-- Puts `member` in a share, in a class of their own made for it: named like the
-- owner's, with " (2)" and on if they have one by that name (as the app does).
-- Returns that class, or the one they're in it with already.
create or replace function tnt_private.add_member(target_share uuid, member uuid)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  theirs uuid;
  wanted text;
  shade text;
  pick text;
  n integer := 2;
begin
  perform pg_advisory_xact_lock(hashtextextended('tnotetaker class members ' || target_share::text, 0));
  select m.class_id into theirs from public.class_members m where m.share_id = target_share and m.user_id = member;
  if theirs is not null then
    return theirs;
  end if;
  select c.name, c.color into wanted, shade
  from public.class_shares s join public.classes c on c.id = s.class_id
  where s.share_id = target_share;
  pick := wanted;
  while n < 100 and exists (select 1 from public.classes c where c.user_id = member and lower(c.name) = lower(pick)) loop
    pick := trim(left(wanted, 55)) || ' (' || n || ')';
    n := n + 1;
  end loop;
  theirs := gen_random_uuid();
  insert into public.classes (id, user_id, name, color) values (theirs, member, pick, shade);
  insert into public.class_members (share_id, user_id, class_id) values (target_share, member, theirs);
  return theirs;
end;
$$;

revoke all on all functions in schema tnt_private from public, anon, authenticated;

-- Whether your friends see your classes.
create or replace function public.set_show_classes(show boolean)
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
  insert into public.profiles as p (user_id, show_classes) values (me, coalesce(show, false))
  on conflict (user_id) do update set show_classes = excluded.show_classes, updated_at = now();
end;
$$;

-- A friend's classes you can see, and where you stand with each: 'member',
-- 'requested' or ''. Only while they show their classes to friends, and never
-- hidden ones, ones they joined (someone else's) or ones on a storage server.
create or replace function public.friend_classes(friend uuid)
returns table (class_id uuid, name text, color text, status text)
language sql
stable
security definer
set search_path = ''
as $$
  select c.id, c.name, c.color,
    case
      when exists (
        select 1 from public.class_shares s join public.class_members m on m.share_id = s.share_id
        where s.class_id = c.id and m.user_id = (select auth.uid())
      ) then 'member'
      when exists (
        select 1 from public.class_join_requests r where r.class_id = c.id and r.from_user = (select auth.uid())
      ) then 'requested'
      else ''
    end
  from public.classes c
  join public.profiles p on p.user_id = c.user_id
  where c.user_id = friend
    and friend <> (select auth.uid())
    and p.show_classes
    and not c.hidden
    and not c.shared_on_server
    and tnt_private.friends(friend, (select auth.uid()))
    and not tnt_private.joined(c.id)
  order by c.created_at, c.id
  limit 500;
$$;

-- Asks to join a friend's class (one friend_classes lists). Returns 'member' if
-- you're in it already, else 'requested'.
create or replace function public.request_join_class(target uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  owner uuid;
begin
  if me is null then
    raise exception 'TNT_NOT_SIGNED_IN' using errcode = 'P0001';
  end if;
  select c.user_id into owner
  from public.classes c join public.profiles p on p.user_id = c.user_id
  where c.id = target and p.show_classes and not c.hidden and not c.shared_on_server and not tnt_private.joined(c.id);
  if owner is null or owner = me or not tnt_private.friends(owner, me) then
    raise exception 'TNT_CLASS_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.class_shares s join public.class_members m on m.share_id = s.share_id
    where s.class_id = target and m.user_id = me
  ) then
    return 'member';
  end if;
  -- 100 waiting at most per account, so the table can't be filled.
  perform pg_advisory_xact_lock(hashtextextended('tnotetaker join requests ' || me::text, 0));
  if not exists (select 1 from public.class_join_requests r where r.class_id = target and r.from_user = me)
    and (select count(*) from public.class_join_requests r where r.from_user = me) >= 100 then
    raise exception 'TNT_TOO_MANY_JOIN_REQUESTS' using errcode = 'P0001';
  end if;
  insert into public.class_join_requests (class_id, from_user) values (target, me)
  on conflict (class_id, from_user) do nothing;
  return 'requested';
end;
$$;

-- Requests to join your classes, from friends ('incoming'), and yours
-- ('outgoing'). `user_id` is who asked (incoming) or whose class it is (outgoing).
create or replace function public.my_join_requests()
returns table (
  id uuid,
  direction text,
  class_id uuid,
  class_name text,
  user_id uuid,
  email text,
  display_name text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select r.id, 'incoming', c.id, c.name, u.id, u.email::text, coalesce(p.display_name, ''), r.created_at
  from public.class_join_requests r
  join public.classes c on c.id = r.class_id and c.user_id = (select auth.uid())
  join auth.users u on u.id = r.from_user
  left join public.profiles p on p.user_id = r.from_user
  where tnt_private.friends(r.from_user, (select auth.uid()))
  union all
  -- (Only while you could still ask: a class hidden since doesn't show.)
  select r.id, 'outgoing', c.id, c.name, c.user_id, '', coalesce(p.display_name, ''), r.created_at
  from public.class_join_requests r
  join public.classes c on c.id = r.class_id
  join public.profiles p on p.user_id = c.user_id
  where r.from_user = (select auth.uid())
    and p.show_classes and not c.hidden and not c.shared_on_server
    and tnt_private.friends(c.user_id, (select auth.uid()))
  order by 8, 1
  limit 500;
$$;

-- Answers a request to join one of your classes. Yes: they're in (the class is
-- shared now if it wasn't). No: the request goes.
create or replace function public.answer_join_request(request uuid, accept boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  wanted uuid;
  asker uuid;
begin
  select r.class_id, r.from_user into wanted, asker
  from public.class_join_requests r join public.classes c on c.id = r.class_id
  where r.id = request and c.user_id = me
  for update of r;
  if not found then
    return;
  end if;
  if not coalesce(accept, false) then
    delete from public.class_join_requests r where r.id = request;
    return;
  end if;
  if not tnt_private.friends(me, asker) then
    raise exception 'TNT_NOT_FRIENDS' using errcode = 'P0001';
  end if;
  if tnt_private.joined(wanted) then
    raise exception 'TNT_CLASS_JOINED' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.classes c where c.id = wanted and c.shared_on_server) then
    raise exception 'TNT_CLASS_ON_SERVER' using errcode = 'P0001';
  end if;
  perform tnt_private.add_member(tnt_private.share_of(wanted, me), asker);
  delete from public.class_join_requests r where r.id = request;
end;
$$;

-- Takes back your request to join a class.
create or replace function public.cancel_join_request(request uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.class_join_requests r where r.id = request and r.from_user = (select auth.uid());
$$;

-- Shares one of your classes (if it isn't yet), and gives its share and invite
-- code. A class you joined can't be (only its owner hands out its code), nor one
-- shared on a storage server.
create or replace function public.share_class(target uuid)
returns table (share_id uuid, invite_code text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  shared uuid;
begin
  if me is null then
    raise exception 'TNT_NOT_SIGNED_IN' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.classes c where c.id = target and c.user_id = me) then
    raise exception 'TNT_CLASS_NOT_SAVED' using errcode = 'P0001';
  end if;
  if tnt_private.joined(target) then
    raise exception 'TNT_CLASS_JOINED' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.classes c where c.id = target and c.shared_on_server) then
    raise exception 'TNT_CLASS_ON_SERVER' using errcode = 'P0001';
  end if;
  shared := tnt_private.share_of(target, me);
  return query select s.share_id, s.invite_code from public.class_shares s where s.share_id = shared;
end;
$$;

-- Joins a class with its invite code, in a class of yours made for it. Returns
-- that class, and whose the shared class is.
create or replace function public.join_class_with_code(share uuid, code text)
returns table (class_id uuid, name text, color text, created_at timestamptz, updated_at timestamptz, owner_id uuid, owner_name text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  mine uuid;
begin
  if me is null then
    raise exception 'TNT_NOT_SIGNED_IN' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.class_shares s where s.share_id = join_class_with_code.share and s.invite_code = coalesce(code, '')
  ) then
    raise exception 'TNT_BAD_INVITE' using errcode = 'P0001';
  end if;
  mine := tnt_private.add_member(join_class_with_code.share, me);
  return query
    select c.id, c.name, c.color, c.created_at, c.updated_at, s.owner_id, coalesce(p.display_name, '')
    from public.classes c
    join public.class_shares s on s.share_id = join_class_with_code.share
    left join public.profiles p on p.user_id = s.owner_id
    where c.id = mine;
end;
$$;

-- The shared classes you're in, yours too: the class of yours that holds each,
-- whose it is, the owner's name and color for it, and (yours only) its code.
create or replace function public.my_class_shares()
returns table (share_id uuid, class_id uuid, owner_id uuid, owner_name text, name text, color text, invite_code text)
language sql
stable
security definer
set search_path = ''
as $$
  select s.share_id, m.class_id, s.owner_id, coalesce(p.display_name, ''), oc.name, oc.color,
    case when s.owner_id = (select auth.uid()) then s.invite_code else '' end
  from public.class_members m
  join public.class_shares s on s.share_id = m.share_id
  join public.classes oc on oc.id = s.class_id
  left join public.profiles p on p.user_id = s.owner_id
  where m.user_id = (select auth.uid())
  order by m.joined_at, s.share_id;
$$;

-- Stops sharing one of your classes. Everyone else is out of it; their classes
-- and lectures stay theirs.
create or replace function public.unshare_class(share uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.class_shares s where s.share_id = unshare_class.share and s.owner_id = (select auth.uid());
$$;

-- Leaves a class you joined. Your class and lectures stay yours.
create or replace function public.leave_class(share uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.class_members m
  using public.class_shares s
  where m.share_id = leave_class.share and s.share_id = m.share_id
    and m.user_id = (select auth.uid()) and s.owner_id <> m.user_id;
$$;

-- The lectures your classmates keep in the classes you share with them: their
-- cards, not what's in them (class_lecture_body). Yours aren't listed.
create or replace function public.classmates_lectures()
returns table (
  share_id uuid,
  id uuid,
  author_id uuid,
  author_name text,
  title text,
  started_at timestamptz,
  duration real,
  preview text,
  note_count integer,
  size integer,
  updated_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select mine.share_id, l.id, l.user_id, coalesce(p.display_name, ''), l.title, l.started_at, l.duration,
    l.preview, l.note_count, l.size, l.updated_at
  from public.class_members mine
  join public.class_members theirs on theirs.share_id = mine.share_id and theirs.user_id <> mine.user_id
  join public.lectures l on l.user_id = theirs.user_id and l.class_id = theirs.class_id
  left join public.profiles p on p.user_id = theirs.user_id
  where mine.user_id = (select auth.uid());
$$;

-- What's in a classmate's lecture (`body`, as in lectures), and its version.
create or replace function public.class_lecture_body(lecture uuid)
returns table (body text, updated_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select l.body, l.updated_at
  from public.lectures l
  join public.class_members theirs on theirs.user_id = l.user_id and theirs.class_id = l.class_id
  join public.class_members mine on mine.share_id = theirs.share_id and mine.user_id = (select auth.uid())
  where l.id = class_lecture_body.lecture
  limit 1;
$$;

revoke all on public.class_shares, public.class_members, public.class_join_requests from anon, authenticated;
revoke execute on function public.set_show_classes(boolean), public.friend_classes(uuid), public.request_join_class(uuid),
  public.my_join_requests(), public.answer_join_request(uuid, boolean), public.cancel_join_request(uuid),
  public.share_class(uuid), public.join_class_with_code(uuid, text), public.my_class_shares(), public.unshare_class(uuid),
  public.leave_class(uuid), public.classmates_lectures(), public.class_lecture_body(uuid)
  from public, anon;
grant execute on function public.set_show_classes(boolean), public.friend_classes(uuid), public.request_join_class(uuid),
  public.my_join_requests(), public.answer_join_request(uuid, boolean), public.cancel_join_request(uuid),
  public.share_class(uuid), public.join_class_with_code(uuid, text), public.my_class_shares(), public.unshare_class(uuid),
  public.leave_class(uuid), public.classmates_lectures(), public.class_lecture_body(uuid)
  to authenticated;

-- The API picks up the new tables and functions now rather than in a minute.
notify pgrst, 'reload schema';
