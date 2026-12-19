-- Exercises the Ramadan volunteer calendar against a real Postgres.
--
-- Every check is an ASSERT or an expected SQLSTATE: the script either runs to
-- "ALL RAMADAN CALENDAR TESTS PASSED" or stops on the first thing that is not
-- true. Run against the local stack with
--   psql -v ON_ERROR_STOP=1 -f ramadan_calendar.sql
-- It runs in one transaction and rolls back, so it leaves the season's dates
-- and every reservation exactly as it found them.
--
-- What it covers is what `tsc` cannot: who gets in, that a slot is held by one
-- volunteer and a volunteer holds one slot an evening, that closed days and
-- event days refuse, that an admin edit cannot strand a reservation, and the
-- cancellation window. The race itself (thirty people pressing the same slot
-- at once) needs separate connections; see the loop at the bottom of
-- supabase/tests/README.md.

\set ON_ERROR_STOP on
\timing off

begin;

-- ---------------------------------------------------------------------------
-- Fixtures: an approved volunteer, a listed address, a stranger, an approved
-- volunteer whose address is blocked, and an admin.
-- ---------------------------------------------------------------------------

insert into auth.users (id, email, aud, role) values
  ('cccccccc-0000-4000-8000-00000000000a', 'approved@ramadan.test', 'authenticated', 'authenticated'),
  ('cccccccc-0000-4000-8000-00000000000b', 'listed@ramadan.test',   'authenticated', 'authenticated'),
  ('cccccccc-0000-4000-8000-00000000000c', 'stranger@ramadan.test', 'authenticated', 'authenticated'),
  ('cccccccc-0000-4000-8000-00000000000d', 'blocked@ramadan.test',  'authenticated', 'authenticated'),
  ('cccccccc-0000-4000-8000-0000000000ad', 'admin@ramadan.test',    'authenticated', 'authenticated');

update public.profiles set role = 'admin' where id = 'cccccccc-0000-4000-8000-0000000000ad';

insert into public.volunteer_applications
  (user_id, full_name, email, date_of_birth, was_minor_at_submission, emergency_name, emergency_phone, status)
values
  ('cccccccc-0000-4000-8000-00000000000a', 'A', 'approved@ramadan.test', '1990-01-01', false, 'E', '1', 'approved'),
  ('cccccccc-0000-4000-8000-00000000000d', 'D', 'blocked@ramadan.test',  '1990-01-01', false, 'E', '1', 'approved');

insert into public.ramadan_access (email, allowed) values
  ('listed@ramadan.test', true),
  ('blocked@ramadan.test', false);

-- A clean season well in the future, whatever the database held before.
delete from public.ramadan_reservations;
delete from public.ramadan_calendar_events;
delete from public.ramadan_days;
update public.ramadan_settings
   set first_fasting_day = date '2099-02-08', last_fasting_day = date '2099-03-08',
       eid_date = date '2099-03-09', default_slot_guests = '{10,10}',
       allow_volunteer_cancel = true, cancel_cutoff_hours = 24;

-- Acting as somebody: the two settings auth.uid() and auth.jwt() read.
create function pg_temp.act_as(p_id uuid, p_email text) returns void language sql as $$
  select set_config('request.jwt.claim.sub', p_id::text, true),
         set_config('request.jwt.claims',
                    json_build_object('sub', p_id, 'email', p_email, 'role', 'authenticated')::text, true);
$$;

-- ---------------------------------------------------------------------------
-- Who gets in
-- ---------------------------------------------------------------------------

select pg_temp.act_as('cccccccc-0000-4000-8000-00000000000a', 'approved@ramadan.test');
set local role authenticated;
do $$ begin assert public.has_ramadan_access(), 'approved volunteer is let in'; end $$;
reset role;

select pg_temp.act_as('cccccccc-0000-4000-8000-00000000000b', 'listed@ramadan.test');
set local role authenticated;
do $$ begin assert public.has_ramadan_access(), 'listed address is let in'; end $$;
reset role;

select pg_temp.act_as('cccccccc-0000-4000-8000-00000000000c', 'stranger@ramadan.test');
set local role authenticated;
do $$
begin
  assert not public.has_ramadan_access(), 'a signed-in stranger is kept out';
  assert (select count(*) from public.ramadan_settings) = 0, 'a stranger cannot read the season';
  begin
    perform public.reserve_ramadan_slot(date '2099-02-08', 1, 4);
    raise exception 'stranger booked a slot';
  exception when sqlstate 'PA020' then null;
  end;
end $$;
reset role;

select pg_temp.act_as('cccccccc-0000-4000-8000-00000000000d', 'blocked@ramadan.test');
set local role authenticated;
do $$ begin assert not public.has_ramadan_access(), 'a blocked address is kept out even when approved'; end $$;
reset role;

set local role anon;
do $$
begin
  begin
    perform public.has_ramadan_access();
    raise exception 'anon may call has_ramadan_access';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Booking rules
-- ---------------------------------------------------------------------------

select pg_temp.act_as('cccccccc-0000-4000-8000-00000000000a', 'approved@ramadan.test');
set local role authenticated;
do $$
begin
  perform public.reserve_ramadan_slot(date '2099-02-08', 1, 4);

  begin perform public.reserve_ramadan_slot(date '2099-02-08', 2, 4);
        raise exception 'two slots on one evening';
  exception when sqlstate 'PA027' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-07', 1, 4);
        raise exception 'booked the night before Ramadan';
  exception when sqlstate 'PA022' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-03-09', 1, 4);
        raise exception 'booked Eid as a fasting day';
  exception when sqlstate 'PA022' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-09', 3, 4);
        raise exception 'booked a slot the layout does not have';
  exception when sqlstate 'PA026' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-11', 1, 11);
        raise exception 'more guests than the slot holds';
  exception when sqlstate 'PA032' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-11', 1, 0);
        raise exception 'zero guests';
  exception when sqlstate 'PA032' then null; end;

  begin insert into public.ramadan_reservations (day, slot, user_id)
        values (date '2099-02-10', 1, auth.uid());
        raise exception 'wrote a reservation directly';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

select pg_temp.act_as('cccccccc-0000-4000-8000-00000000000b', 'listed@ramadan.test');
set local role authenticated;
do $$
begin
  begin perform public.reserve_ramadan_slot(date '2099-02-08', 1, 4);
        raise exception 'took a slot somebody holds';
  exception when sqlstate 'PA028' then null; end;

  perform public.reserve_ramadan_slot(date '2099-02-08', 2, 4);
  perform public.reserve_ramadan_slot(date '2099-03-08', 1, 4);

  assert (select count(*) from public.ramadan_reservations) = 2,
    'a volunteer reads only their own reservations';
  assert (select count(*) from public.ramadan_reservation_map(date '2099-02-01', date '2099-02-28')) = 2,
    'the map shows both taken slots';
  assert (select count(*) from public.ramadan_reservation_map(date '2099-02-01', date '2099-02-28') where mine) = 1,
    'the map marks only the caller''s slot as mine';
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Admin edits cannot strand a reservation
-- ---------------------------------------------------------------------------

select pg_temp.act_as('cccccccc-0000-4000-8000-0000000000ad', 'admin@ramadan.test');
set local role authenticated;
do $$
begin
  assert (select count(*) from public.ramadan_reservations) = 3, 'an admin reads every reservation';

  begin insert into public.ramadan_calendar_events (event_date, title) values (date '2099-02-08', 'Iftar');
        raise exception 'event put on a booked evening';
  exception when sqlstate 'PA030' then null; end;

  begin insert into public.ramadan_days (day, unavailable) values (date '2099-02-08', true);
        raise exception 'booked evening closed';
  exception when sqlstate 'PA030' then null; end;

  begin insert into public.ramadan_days (day, slot_guests) values (date '2099-02-08', '{5}');
        raise exception 'booked slot removed from a day';
  exception when sqlstate 'PA030' then null; end;

  begin update public.ramadan_settings set last_fasting_day = date '2099-03-07', eid_date = date '2099-03-08';
        raise exception 'season moved off a booked day';
  exception when sqlstate 'PA030' then null; end;

  begin update public.ramadan_settings set default_slot_guests = '{10}';
        raise exception 'default layout shrunk under a booking';
  exception when sqlstate 'PA030' then null; end;

  -- Shrinking a slot below the guests a volunteer already chose is refused too.
  begin insert into public.ramadan_days (day, slot_guests) values (date '2099-02-08', '{3,10}');
        raise exception 'slot shrunk below its booking';
  exception when sqlstate 'PA030' then null; end;

  -- Staff write whom to invite, and that is all they may change.
  update public.ramadan_reservations set invite_note = 'Invite the Karimov family (4)'
   where day = date '2099-02-08' and slot = 1;
  assert (select invite_note from public.ramadan_reservations where day = date '2099-02-08' and slot = 1)
         = 'Invite the Karimov family (4)', 'an admin writes the invite note';
  begin update public.ramadan_reservations set guests = 10 where day = date '2099-02-08' and slot = 1;
        raise exception 'admin changed the guest count';
  exception when insufficient_privilege then null; end;

  insert into public.ramadan_calendar_events (event_date, title) values (date '2099-02-26', 'PAWTX Program');
  insert into public.ramadan_days (day, slot_guests) values (date '2099-02-09', '{5,8,3}');
  insert into public.ramadan_days (day, unavailable, note) values (date '2099-02-12', true, 'Mosque program');
end $$;
reset role;

select pg_temp.act_as('cccccccc-0000-4000-8000-00000000000a', 'approved@ramadan.test');
set local role authenticated;
do $$
begin
  assert (select invite_note from public.ramadan_reservations where day = date '2099-02-08')
         = 'Invite the Karimov family (4)', 'the volunteer reads the note on their own reservation';
  update public.ramadan_reservations set invite_note = 'changed' where day = date '2099-02-08';
  assert (select invite_note from public.ramadan_reservations where day = date '2099-02-08')
         = 'Invite the Karimov family (4)', 'a volunteer cannot rewrite the note';
  assert (select guests from public.ramadan_reservations where day = date '2099-02-08') = 4,
    'the reservation keeps the guest count the volunteer chose';

  begin perform public.reserve_ramadan_slot(date '2099-02-26', 1, 4);
        raise exception 'booked an event day';
  exception when sqlstate 'PA025' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-12', 1, 4);
        raise exception 'booked a closed day';
  exception when sqlstate 'PA024' then null; end;

  perform public.reserve_ramadan_slot(date '2099-02-09', 3, 3);
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Cancelling
-- ---------------------------------------------------------------------------

select pg_temp.act_as('cccccccc-0000-4000-8000-00000000000b', 'listed@ramadan.test');
set local role authenticated;
do $$
begin
  begin perform public.cancel_ramadan_reservation(gen_random_uuid());
        raise exception 'cancelled a reservation that does not exist';
  exception when sqlstate 'PA031' then null; end;

  perform public.cancel_ramadan_reservation(
    (select id from public.ramadan_reservations where day = date '2099-02-08'));
  assert (select count(*) from public.ramadan_reservations where day = date '2099-02-08') = 0,
    'a volunteer cancels their own reservation inside the window';
end $$;
reset role;

update public.ramadan_settings set allow_volunteer_cancel = false;

select pg_temp.act_as('cccccccc-0000-4000-8000-00000000000a', 'approved@ramadan.test');
set local role authenticated;
do $$
begin
  begin perform public.cancel_ramadan_reservation(
          (select id from public.ramadan_reservations where day = date '2099-02-09'));
        raise exception 'cancelled with volunteer cancellation switched off';
  exception when sqlstate 'PA029' then null; end;
end $$;
reset role;

select pg_temp.act_as('cccccccc-0000-4000-8000-0000000000ad', 'admin@ramadan.test');
set local role authenticated;
do $$
begin
  perform public.cancel_ramadan_reservation(
    (select id from public.ramadan_reservations where day = date '2099-02-09'));
  assert not exists (select 1 from public.ramadan_reservations where day = date '2099-02-09'),
    'an admin can always cancel';
end $$;
reset role;

do $$ begin raise notice 'ALL RAMADAN CALENDAR TESTS PASSED'; end $$;

rollback;
