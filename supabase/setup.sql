-- TNoteTaker's Supabase project: who may use the Realtime channels, and the
-- table of saved lectures (further down).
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

revoke all on public.lectures, public.lecture_quotas from anon;
grant select, insert, update, delete on public.lectures to authenticated;
grant select on public.lecture_quotas to authenticated;
revoke execute on function public.lecture_quota() from public, anon;
grant execute on function public.lecture_quota() to authenticated;

-- The API picks up the new table and function now rather than in a minute.
notify pgrst, 'reload schema';
