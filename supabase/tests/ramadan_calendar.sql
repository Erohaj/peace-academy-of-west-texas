-- Exercises the Ramadan volunteer calendar against a real Postgres.
--
-- Every check is an ASSERT or an expected SQLSTATE: the script either runs to
-- "ALL RAMADAN CALENDAR TESTS PASSED" or stops on the first thing that is not
-- true. Run against the local stack with
--   psql -v ON_ERROR_STOP=1 -f ramadan_calendar.sql
-- It runs in one transaction and rolls back, so it leaves the season's dates,
-- the shared password and every reservation exactly as it found them.
--
-- What it covers is what `tsc` cannot: that an anonymous browser can be
-- created at all (it has no profile), the shared password (locked until set,
-- wrong and right answers, a new password locking everybody out, the hash
-- never readable, a limit on guesses), the booking rules, the guard on admin
-- edits, the invite note, and the cancellation window. The race itself
-- (thirty browsers pressing the same slot at once) needs separate
-- connections; see supabase/tests/README.md.

\set ON_ERROR_STOP on
\timing off

begin;

-- ---------------------------------------------------------------------------
-- Fixtures: three anonymous browsers and an admin.
-- ---------------------------------------------------------------------------

-- Anonymous users have no email. handle_new_user() must let them through
-- without a profile, or the anonymous sign-in itself fails.
insert into auth.users (id, email, aud, role, is_anonymous) values
  ('dddddddd-0000-4000-8000-00000000000a', null, 'authenticated', 'authenticated', true),
  ('dddddddd-0000-4000-8000-00000000000b', null, 'authenticated', 'authenticated', true),
  ('dddddddd-0000-4000-8000-00000000000c', null, 'authenticated', 'authenticated', true);
insert into auth.users (id, email, aud, role) values
  ('dddddddd-0000-4000-8000-0000000000ad', 'admin@ramadan.test', 'authenticated', 'authenticated');

do $$
begin
  assert not exists (select 1 from public.profiles where id = 'dddddddd-0000-4000-8000-00000000000a'),
    'an anonymous browser gets no profile';
  assert exists (select 1 from public.profiles where id = 'dddddddd-0000-4000-8000-0000000000ad'),
    'an ordinary account still gets its profile';
end $$;

update public.profiles set role = 'admin' where id = 'dddddddd-0000-4000-8000-0000000000ad';

-- A clean season well in the future, with no password yet.
delete from public.ramadan_reservations;
delete from public.ramadan_calendar_events;
delete from public.ramadan_days;
delete from public.ramadan_unlocked;
delete from public.rate_limit_hits where bucket = 'ramadan_unlock';
update public.ramadan_settings
   set first_fasting_day = date '2099-02-08', last_fasting_day = date '2099-03-08',
       eid_date = date '2099-03-09', default_slot_guests = '{10,10}',
       allow_volunteer_cancel = true, cancel_cutoff_hours = 24, shared_password_hash = null;

create function pg_temp.act_as(p_id uuid, p_email text) returns void language sql as $$
  select set_config('request.jwt.claim.sub', p_id::text, true),
         set_config('request.jwt.claims',
                    json_build_object('sub', p_id, 'email', p_email, 'role', 'authenticated')::text, true);
$$;

-- ---------------------------------------------------------------------------
-- The shared password
-- ---------------------------------------------------------------------------

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000a', null);
set local role authenticated;
do $$
begin
  assert not public.has_ramadan_access(), 'a browser is out before the password';
  assert (select count(*) from public.ramadan_settings) = 0, 'and cannot read the season';

  begin perform public.unlock_ramadan_calendar('anything');
        raise exception 'unlocked with no password set';
  exception when sqlstate 'PA033' then null; end;

  begin perform public.admin_set_ramadan_password('iftar2027');
        raise exception 'a volunteer set the password';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

select pg_temp.act_as('dddddddd-0000-4000-8000-0000000000ad', 'admin@ramadan.test');
set local role authenticated;
do $$
begin
  begin perform public.admin_set_ramadan_password('abc');
        raise exception 'a three-letter password was accepted';
  exception when sqlstate 'PA036' then null; end;

  perform public.admin_set_ramadan_password('iftar2027');
  assert (select is_set from public.ramadan_password_status()), 'the admin sees that a password is set';

  begin perform (select shared_password_hash from public.ramadan_settings);
        raise exception 'the password hash is readable';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000a', null);
set local role authenticated;
do $$
begin
  assert not public.unlock_ramadan_calendar('wrong'), 'a wrong password is refused';
  assert not public.has_ramadan_access(), 'and lets nobody in';
  assert public.unlock_ramadan_calendar('iftar2027'), 'the right password is accepted';
  assert public.has_ramadan_access(), 'and lets this browser in';
  assert (select count(*) from public.ramadan_settings) = 1, 'which can now read the season';
end $$;
reset role;

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000b', null);
set local role authenticated;
do $$ begin assert public.unlock_ramadan_calendar('iftar2027'); end $$;
reset role;

-- Browser C never enters it.
select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000c', null);
set local role authenticated;
do $$
begin
  assert not public.has_ramadan_access(), 'a browser that never entered the password is out';
  begin perform public.reserve_ramadan_slot(date '2099-02-08', 1, 4, 'Somebody', '432-555-0100');
        raise exception 'reserved without the password';
  exception when sqlstate 'PA020' then null; end;
end $$;
reset role;

set local role anon;
do $$
begin
  begin perform public.unlock_ramadan_calendar('iftar2027');
        raise exception 'anon may call unlock_ramadan_calendar';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Booking rules
-- ---------------------------------------------------------------------------

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000a', null);
set local role authenticated;
do $$
begin
  begin perform public.reserve_ramadan_slot(date '2099-02-08', 1, 4, ' ');
        raise exception 'reserved without a name';
  exception when sqlstate 'PA035' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-08', 1, 4, 'Aisha Karimova', null);
        raise exception 'reserved without a phone';
  exception when sqlstate 'PA035' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-08', 1, 4, 'Aisha Karimova', '555');
        raise exception 'reserved with a phone too short to find again';
  exception when sqlstate 'PA035' then null; end;

  perform public.reserve_ramadan_slot(date '2099-02-08', 1, 4, 'Aisha Karimova', '432-555-0141');

  begin perform public.reserve_ramadan_slot(date '2099-02-08', 2, 4, 'Aisha Karimova', '432-555-0141');
        raise exception 'two slots on one evening from one browser';
  exception when sqlstate 'PA027' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-07', 1, 4, 'Aisha Karimova', '432-555-0141');
        raise exception 'booked the night before Ramadan';
  exception when sqlstate 'PA022' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-03-09', 1, 4, 'Aisha Karimova', '432-555-0141');
        raise exception 'booked Eid as a fasting day';
  exception when sqlstate 'PA022' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-09', 3, 4, 'Aisha Karimova', '432-555-0141');
        raise exception 'booked a slot the layout does not have';
  exception when sqlstate 'PA026' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-11', 1, 11, 'Aisha Karimova', '432-555-0141');
        raise exception 'more guests than the slot holds';
  exception when sqlstate 'PA032' then null; end;

  begin insert into public.ramadan_reservations (day, slot, user_id, guests, volunteer_name)
        values (date '2099-02-10', 1, auth.uid(), 2, 'Direct');
        raise exception 'wrote a reservation directly';
  exception when insufficient_privilege then null; end;

  assert (select volunteer_name from public.ramadan_reservations where day = date '2099-02-08') = 'Aisha Karimova',
    'the reservation carries the name typed';
end $$;
reset role;

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000b', null);
set local role authenticated;
do $$
begin
  begin perform public.reserve_ramadan_slot(date '2099-02-08', 1, 4, 'Daniel Ortiz', '432-555-0177');
        raise exception 'took a slot somebody holds';
  exception when sqlstate 'PA028' then null; end;

  perform public.reserve_ramadan_slot(date '2099-02-08', 2, 4, 'Daniel Ortiz', '432-555-0177');
  perform public.reserve_ramadan_slot(date '2099-03-08', 1, 4, 'Daniel Ortiz', '432-555-0177');

  assert (select count(*) from public.ramadan_reservations) = 2,
    'a browser reads only its own reservations';
  assert (select count(*) from public.ramadan_reservation_map(date '2099-02-01', date '2099-02-28')) = 2,
    'the map shows both taken slots';
  assert (select count(*) from public.ramadan_reservation_map(date '2099-02-01', date '2099-02-28') where mine) = 1,
    'the map marks only this browser''s slot as mine';
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Admin edits cannot strand a reservation; the invite note
-- ---------------------------------------------------------------------------

select pg_temp.act_as('dddddddd-0000-4000-8000-0000000000ad', 'admin@ramadan.test');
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

  begin insert into public.ramadan_days (day, slot_guests) values (date '2099-02-08', '{3,10}');
        raise exception 'slot shrunk below its booking';
  exception when sqlstate 'PA030' then null; end;

  begin update public.ramadan_settings set last_fasting_day = date '2099-03-07', eid_date = date '2099-03-08';
        raise exception 'season moved off a booked day';
  exception when sqlstate 'PA030' then null; end;

  begin update public.ramadan_settings set default_slot_guests = '{10}';
        raise exception 'default layout shrunk under a booking';
  exception when sqlstate 'PA030' then null; end;

  update public.ramadan_reservations set invite_note = 'Invite the Lopez family (4)'
   where day = date '2099-02-08' and slot = 1;
  begin update public.ramadan_reservations set guests = 10 where day = date '2099-02-08' and slot = 1;
        raise exception 'admin changed the guest count';
  exception when insufficient_privilege then null; end;
  begin update public.ramadan_reservations set volunteer_name = 'x' where day = date '2099-02-08' and slot = 1;
        raise exception 'admin changed the name';
  exception when insufficient_privilege then null; end;

  insert into public.ramadan_calendar_events (event_date, title) values (date '2099-02-26', 'PAWTX Program');
  insert into public.ramadan_days (day, slot_guests) values (date '2099-02-09', '{5,8,3}');
  insert into public.ramadan_days (day, unavailable, note) values (date '2099-02-12', true, 'Mosque program');
end $$;
reset role;

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000a', null);
set local role authenticated;
do $$
begin
  assert (select invite_note from public.ramadan_reservations where day = date '2099-02-08')
         = 'Invite the Lopez family (4)', 'the browser reads the note on its own reservation';
  update public.ramadan_reservations set invite_note = 'changed' where day = date '2099-02-08';
  assert (select invite_note from public.ramadan_reservations where day = date '2099-02-08')
         = 'Invite the Lopez family (4)', 'a volunteer cannot rewrite the note';

  begin perform public.reserve_ramadan_slot(date '2099-02-26', 1, 4, 'Aisha Karimova', '432-555-0141');
        raise exception 'booked an event day';
  exception when sqlstate 'PA025' then null; end;

  begin perform public.reserve_ramadan_slot(date '2099-02-12', 1, 4, 'Aisha Karimova', '432-555-0141');
        raise exception 'booked a closed day';
  exception when sqlstate 'PA024' then null; end;

  perform public.reserve_ramadan_slot(date '2099-02-09', 3, 3, 'Aisha Karimova', '432-555-0141');
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Cancelling
-- ---------------------------------------------------------------------------

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000b', null);
set local role authenticated;
do $$
begin
  begin perform public.cancel_ramadan_reservation(gen_random_uuid());
        raise exception 'cancelled a reservation that does not exist';
  exception when sqlstate 'PA031' then null; end;

  perform public.cancel_ramadan_reservation(
    (select id from public.ramadan_reservations where day = date '2099-02-08'));
  assert (select count(*) from public.ramadan_reservations where day = date '2099-02-08') = 0,
    'a browser cancels its own reservation inside the window';
end $$;
reset role;

update public.ramadan_settings set allow_volunteer_cancel = false;

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000a', null);
set local role authenticated;
do $$
begin
  begin perform public.cancel_ramadan_reservation(
          (select id from public.ramadan_reservations where day = date '2099-02-09'));
        raise exception 'cancelled with volunteer cancellation switched off';
  exception when sqlstate 'PA029' then null; end;
end $$;
reset role;

select pg_temp.act_as('dddddddd-0000-4000-8000-0000000000ad', 'admin@ramadan.test');
set local role authenticated;
do $$
begin
  perform public.cancel_ramadan_reservation(
    (select id from public.ramadan_reservations where day = date '2099-02-09'));
  assert not exists (select 1 from public.ramadan_reservations where day = date '2099-02-09'),
    'an admin can always cancel';

  -- A new password locks every browser out; reservations stay.
  perform public.admin_set_ramadan_password('suhoor2027');
end $$;
reset role;

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000a', null);
set local role authenticated;
do $$
begin
  assert not public.has_ramadan_access(), 'a new password locks the browser out';
  assert not public.unlock_ramadan_calendar('iftar2027'), 'the old password no longer works';
  assert public.unlock_ramadan_calendar('suhoor2027'), 'the new one does';
  assert exists (select 1 from public.ramadan_reservations where day = date '2099-02-08' and slot = 1),
    'its reservations survived the change';

  -- Ten tries in fifteen minutes, then a pause. This browser has used four.
  for i in 1..6 loop perform public.unlock_ramadan_calendar('guess'); end loop;
  begin perform public.unlock_ramadan_calendar('guess');
        raise exception 'unlimited password guesses';
  exception when sqlstate 'PA034' then null; end;
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Finding your reservations from another phone
-- ---------------------------------------------------------------------------

create temp table expect_moved as
  select count(*)::int as n from public.ramadan_reservations where volunteer_name = 'Daniel Ortiz';
grant select on expect_moved to authenticated;

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000c', null);
set local role authenticated;
do $$
begin
  begin perform public.claim_ramadan_reservations('Daniel Ortiz', '432-555-0177');
        raise exception 'claimed without the password';
  exception when sqlstate 'PA020' then null; end;

  assert public.unlock_ramadan_calendar('suhoor2027'), 'browser C enters the password';
  assert (select n from expect_moved) > 0, 'Daniel still has reservations to find';

  begin perform public.claim_ramadan_reservations('Daniel Ortiz', '0177');
        raise exception 'claimed with four digits of a phone';
  exception when sqlstate 'PA035' then null; end;

  assert public.claim_ramadan_reservations('Daniel Ortiz', '432-555-0100') = 0, 'a wrong phone finds nothing';
  assert public.claim_ramadan_reservations('Someone Else', '432-555-0177') = 0, 'a wrong name finds nothing';
  assert public.claim_ramadan_reservations('  daniel ORTIZ ', '(432) 555 0177') = (select n from expect_moved),
    'name without case or spaces, phone by digits, finds them all';
  assert (select count(*) from public.ramadan_reservations) = (select n from expect_moved),
    'browser C now reads them as its own';
end $$;
reset role;

select pg_temp.act_as('dddddddd-0000-4000-8000-00000000000b', null);
set local role authenticated;
do $$
begin
  assert not exists (select 1 from public.ramadan_reservations), 'the old phone no longer holds them';
end $$;
reset role;

do $$ begin raise notice 'ALL RAMADAN CALENDAR TESTS PASSED'; end $$;

rollback;
