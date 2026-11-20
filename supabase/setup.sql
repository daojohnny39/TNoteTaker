-- TNoteTaker's Supabase project: who may use the Realtime channels.
--
-- Each account has one private channel, devices:<user id>, where the copies of
-- TNoteTaker signed in to it see each other (Presence) and pass the messages
-- that connect two of them directly (Broadcast). See src/devices.js.
-- Only that account may join, listen or send there.
--
-- Run it once in the SQL editor. Also turn off "Allow public access" in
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
