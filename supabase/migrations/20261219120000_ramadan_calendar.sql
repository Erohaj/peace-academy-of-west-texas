-- PAWTX — Ramadan volunteer calendar.
--
-- During Ramadan, volunteers offer to host iftar guests. PAWTX sends one link
-- to everybody, protected by one shared password that admins set. A volunteer
-- enters the password, says how many guests they will invite, picks the
-- evenings ("slot 1 on day 5, six guests") and writes their own name (and,
-- if they like, a phone) on the reservation. PAWTX staff then write on each
-- reservation whom to invite. The volunteer never enters anything about a
-- guest; the only guest details here are the ones staff write in invite_note.
--
-- There are no volunteer accounts. Each browser that opens the link signs in
-- to Supabase anonymously (its own auth user, no email, no password of its
-- own), and the shared password unlocks the calendar for that browser. So
-- "my reservations", the one-slot-per-evening rule and cancelling are all per
-- browser. Admins keep their ordinary sign-in.
--
-- The trade-off, which PAWTX chose knowingly: anybody who has the shared
-- password can reserve under any name. Changing the password locks every
-- browser out until it is entered again; reservations already made stay.
--
-- Six tables:
--   ramadan_settings        one row: the season's dates, defaults, password hash
--   ramadan_days            per-date exceptions: other slot sizes, closed days
--   ramadan_calendar_events PAWTX events shown on the calendar (not bookable)
--   ramadan_reservations    who holds which slot
--   ramadan_unlocked        browsers that entered the current shared password
--
-- The dates are not hardcoded anywhere in the app. The row inserted at the
-- bottom is the preliminary US calendar for 2027 (first fast Monday 8 February,
-- last fast Monday 8 March, Eid Tuesday 9 March) and admins move it when the
-- local mosque announces. Every date in this file is a calendar date in
-- America/Chicago, the timezone the rest of the site pins its labels to.
--
-- Same rules as the rest of the schema: RLS is the only boundary, a booking
-- goes through one SECURITY DEFINER function that locks before it checks, and
-- the unique constraints are what finally make a double booking impossible.
-- None of these tables has an anon policy — the calendar is for signed-in
-- volunteers only — and 98_verify.sql asserts it.
--
-- Every statement is safe to run twice: this file gets pasted into the SQL
-- editor by hand as well as applied by `supabase db push`.

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- A slot layout is an array of guest counts, one entry per slot: '{10,10}' is
-- two slots of up to ten guests, '{5,8}' a slot of up to five and one of up to
-- eight. Each number is the most guests that slot may have; the volunteer
-- chooses how many, up to it. Keeping the
-- count of slots and their sizes in one value means the two can never
-- disagree. One to ten slots, one to two hundred guests each.
create or replace function public.ramadan_valid_slot_guests(p_guests integer[])
returns boolean
language sql
immutable
as $$
  select p_guests is not null
     and coalesce(array_length(p_guests, 1), 0) between 1 and 10
     and array_position(p_guests, null) is null
     and not exists (select 1 from unnest(p_guests) g where g < 1 or g > 200);
$$;

comment on function public.ramadan_valid_slot_guests(integer[]) is
  'Shape check for a Ramadan slot layout: 1-10 slots, each holding 1-200 guests, no nulls.';

-- ---------------------------------------------------------------------------
-- ramadan_settings — exactly one row.
-- ---------------------------------------------------------------------------

create table if not exists public.ramadan_settings (
  -- A boolean key that can only be true is the usual way to say "one row".
  id                     boolean primary key default true check (id),
  first_fasting_day      date not null,
  last_fasting_day       date not null,
  -- Shown on its own, never as a fasting day, and never bookable.
  eid_date               date not null,
  -- The layout every day gets unless ramadan_days says otherwise.
  default_slot_guests    integer[] not null default '{10,10}',
  -- Whether a volunteer may cancel their own reservation, and until how many
  -- hours before the day begins (midnight in Odessa). Admins can always cancel.
  allow_volunteer_cancel boolean not null default true,
  cancel_cutoff_hours    integer not null default 24 check (cancel_cutoff_hours between 0 and 720),
  -- The shared password, as a bcrypt hash (pgcrypto). Null until an admin
  -- sets one, and while it is null nobody but an admin can get in. Never
  -- readable from the browser: SELECT on this table is granted column by
  -- column, without it.
  shared_password_hash   text,
  -- Bumped every time the password changes. A browser is in only while the
  -- version it unlocked with is the current one, so a new password locks
  -- everybody out without deleting anything.
  password_version       integer not null default 1,
  updated_at             timestamptz not null default now(),
  updated_by             uuid default auth.uid() references public.profiles (id) on delete set null,

  -- Ramadan is 29 or 30 days, which is a difference of 28 or 29.
  constraint ramadan_settings_length check (last_fasting_day - first_fasting_day between 28 and 29),
  -- Eid follows the last fast. A few days of slack, because the announcement
  -- is what decides it and a check that refused it would be in the way.
  constraint ramadan_settings_eid check (eid_date > last_fasting_day and eid_date - last_fasting_day <= 3),
  constraint ramadan_settings_slots check (public.ramadan_valid_slot_guests(default_slot_guests))
);

comment on table public.ramadan_settings is
  'The Ramadan season the volunteer calendar shows: dates (America/Chicago calendar dates), default slot layout and the cancellation rule. One row; admins edit it, volunteers with calendar access read it.';

-- ---------------------------------------------------------------------------
-- ramadan_days — exceptions for one date.
-- ---------------------------------------------------------------------------

create table if not exists public.ramadan_days (
  day         date primary key,
  -- null means "use ramadan_settings.default_slot_guests".
  slot_guests integer[] check (slot_guests is null or public.ramadan_valid_slot_guests(slot_guests)),
  -- A closed day: volunteers see it, with the note, and cannot reserve.
  unavailable boolean not null default false,
  note        text check (note is null or length(note) <= 300),
  updated_at  timestamptz not null default now(),
  updated_by  uuid default auth.uid() references public.profiles (id) on delete set null
);

comment on table public.ramadan_days is
  'Per-date exceptions to the Ramadan defaults: a different slot layout, or the day marked unavailable with an explanatory note.';

-- ---------------------------------------------------------------------------
-- ramadan_calendar_events — PAWTX events on the calendar.
-- ---------------------------------------------------------------------------
--
-- Separate from public.events on purpose. Those are public, carry RSVPs and
-- capacity, and appear on the home page; these are notes on a private
-- calendar ("Community Iftar", "Youth Night") that tell volunteers the evening
-- is taken. A date that has one cannot be reserved.

create table if not exists public.ramadan_calendar_events (
  id          uuid primary key default gen_random_uuid(),
  event_date  date not null,
  title       text not null check (length(btrim(title)) between 1 and 120),
  description text check (description is null or length(description) <= 1000),
  color       text not null default '#7C3AED' check (color ~ '^#[0-9A-Fa-f]{6}$'),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  created_by  uuid default auth.uid() references public.profiles (id) on delete set null
);

create index if not exists ramadan_calendar_events_date_idx
  on public.ramadan_calendar_events (event_date);

comment on table public.ramadan_calendar_events is
  'Informational PAWTX events shown on the Ramadan volunteer calendar. A date with one is not reservable.';

-- ---------------------------------------------------------------------------
-- ramadan_reservations — one volunteer, one slot, one evening.
-- ---------------------------------------------------------------------------

create table if not exists public.ramadan_reservations (
  id         uuid primary key default gen_random_uuid(),
  day        date not null,
  slot       integer not null check (slot between 1 and 10),
  -- The browser that made it: an anonymous auth user, or an admin's account.
  -- auth.users rather than profiles, because anonymous users have no profile.
  user_id    uuid not null references auth.users (id) on delete cascade,
  -- Typed by the volunteer when reserving. This is how staff know who it is.
  volunteer_name  text not null check (length(btrim(volunteer_name)) between 2 and 120),
  volunteer_phone text check (volunteer_phone is null or length(btrim(volunteer_phone)) between 3 and 40),
  -- How many guests the volunteer will invite, chosen by them, at most the
  -- slot's size. Checked against the layout by reserve_ramadan_slot().
  guests     integer not null check (guests between 1 and 200),
  -- Written by staff after the reservation: whom this volunteer should
  -- invite. Readable by staff and by this volunteer, nobody else.
  invite_note text check (invite_note is null or length(invite_note) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  -- These two are what make a double booking impossible, whatever happens in
  -- the function above them: one volunteer per slot, one slot per volunteer
  -- per day.
  constraint ramadan_reservations_slot_once unique (day, slot),
  constraint ramadan_reservations_one_per_day unique (day, user_id)
);

create index if not exists ramadan_reservations_user_idx
  on public.ramadan_reservations (user_id, day);

comment on table public.ramadan_reservations is
  'A volunteer holding one Ramadan guest-invitation slot, with the number of guests they chose and the staff note on whom to invite. Created only by reserve_ramadan_slot(), removed only by cancel_ramadan_reservation(); staff may edit invite_note and nothing else.';

drop trigger if exists ramadan_reservations_touch_updated_at on public.ramadan_reservations;
create trigger ramadan_reservations_touch_updated_at
  before update on public.ramadan_reservations
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- ramadan_unlocked — browsers that have entered the shared password.
-- ---------------------------------------------------------------------------

create table if not exists public.ramadan_unlocked (
  user_id          uuid primary key references auth.users (id) on delete cascade,
  password_version integer not null,
  unlocked_at      timestamptz not null default now()
);

comment on table public.ramadan_unlocked is
  'One row per signed-in browser (usually an anonymous auth user) that entered the shared Ramadan password, with the password version it entered. Written only by unlock_ramadan_calendar(); no policies, so the browser cannot read or write it.';

-- ---------------------------------------------------------------------------
-- Anonymous browsers have no profile.
-- ---------------------------------------------------------------------------
--
-- handle_new_user() copies every new auth user into profiles, whose email is
-- NOT NULL. An anonymous user has no email, so without this the insert would
-- fail and take the anonymous sign-in down with it. Same function as in
-- 20260727120000_oauth_profile_metadata.sql, with the one early return added:
-- every user with an address is handled exactly as before.

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.email is null or btrim(new.email) = '' then
    return new;
  end if;

  insert into public.profiles (id, email, full_name, avatar_url)
  values (
    new.id,
    new.email,
    nullif(btrim(coalesce(
      new.raw_user_meta_data ->> 'full_name',
      new.raw_user_meta_data ->> 'name',
      ''
    )), ''),
    nullif(btrim(coalesce(
      new.raw_user_meta_data ->> 'avatar_url',
      new.raw_user_meta_data ->> 'picture',
      ''
    )), '')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- has_ramadan_access — used by every policy below and by the page itself.
-- ---------------------------------------------------------------------------
--
-- SECURITY DEFINER for the same reason as is_admin(): it reads a table the
-- caller cannot read. In: every admin, and every signed-in browser that has
-- entered the current shared password.

create or replace function public.has_ramadan_access()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null and (
    public.is_admin()
    or exists (
      select 1
        from public.ramadan_unlocked u
        join public.ramadan_settings s on s.password_version = u.password_version
       where u.user_id = auth.uid()
         and s.shared_password_hash is not null
    )
  );
$$;

comment on function public.has_ramadan_access() is
  'True for admins, and for a signed-in browser that has entered the current shared Ramadan password.';

-- ---------------------------------------------------------------------------
-- Guard: admin edits may not strand a reservation.
-- ---------------------------------------------------------------------------
--
-- Moving the season, shrinking a day's slots, closing a day or putting an
-- event on it would each leave somebody holding a slot that no longer exists.
-- Rather than silently deleting their reservation — they would turn up to an
-- evening nobody expects — the edit is refused (PA030) and the admin cancels
-- those reservations first, deliberately, from the reservations list.
--
-- The advisory locks pair with reserve_ramadan_slot(): a settings change takes
-- the season lock exclusively, a day or event edit takes that date's lock, and
-- a booking takes the season lock shared plus its date's lock. So a booking
-- and an edit to the same evening cannot pass each other's checks at once.

create or replace function public.ramadan_guard_reservations()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_default integer[];
  v_day     date;
begin
  if tg_table_name = 'ramadan_settings' then
    if tg_op = 'DELETE' then
      raise exception 'ramadan_settings_required' using errcode = 'PA021';
    end if;

    perform pg_advisory_xact_lock(hashtext('pawtx.ramadan'));

    if exists (
      select 1 from public.ramadan_reservations r
       where r.day < new.first_fasting_day or r.day > new.last_fasting_day
    ) then
      raise exception 'reservations_in_the_way'
        using errcode = 'PA030',
              detail = 'Some reservations fall outside the new dates.';
    end if;

    if exists (
      select 1 from public.ramadan_reservations r
        left join public.ramadan_days d on d.day = r.day
       where d.slot_guests is null
         and (r.slot > array_length(new.default_slot_guests, 1)
              or r.guests > new.default_slot_guests[r.slot])
    ) then
      raise exception 'reservations_in_the_way'
        using errcode = 'PA030',
              detail = 'Some reservations use a slot, or more guests, than the new default allows.';
    end if;

    new.updated_at := now();
    -- Only a caller with a profile can be recorded (anonymous browsers have
    -- none, though they never reach here outside a test or the SQL editor).
    new.updated_by := coalesce((select p.id from public.profiles p where p.id = auth.uid()), new.updated_by);
    return new;
  end if;

  perform pg_advisory_xact_lock_shared(hashtext('pawtx.ramadan'));

  if tg_table_name = 'ramadan_days' then
    select default_slot_guests into v_default from public.ramadan_settings;

    -- The date being left behind: a delete, or an update that moves the key.
    -- It falls back to the default layout, which may have fewer slots.
    if tg_op = 'DELETE' or (tg_op = 'UPDATE' and old.day <> new.day) then
      perform pg_advisory_xact_lock(hashtext('pawtx.ramadan.day'), old.day - date '2000-01-01');
      if exists (
        select 1 from public.ramadan_reservations r
         where r.day = old.day
           and (r.slot > coalesce(array_length(v_default, 1), 0) or r.guests > v_default[r.slot])
      ) then
        raise exception 'reservations_in_the_way'
          using errcode = 'PA030',
                detail = 'Reservations on this date use a slot the default layout does not have.';
      end if;
    end if;

    if tg_op = 'DELETE' then
      return old;
    end if;

    perform pg_advisory_xact_lock(hashtext('pawtx.ramadan.day'), new.day - date '2000-01-01');

    if new.unavailable and exists (
      select 1 from public.ramadan_reservations r where r.day = new.day
    ) then
      raise exception 'reservations_in_the_way'
        using errcode = 'PA030',
              detail = 'Cancel the reservations on this date before closing it.';
    end if;

    if exists (
      select 1 from public.ramadan_reservations r
       where r.day = new.day
         and (r.slot > coalesce(array_length(coalesce(new.slot_guests, v_default), 1), 0)
              or r.guests > (coalesce(new.slot_guests, v_default))[r.slot])
    ) then
      raise exception 'reservations_in_the_way'
        using errcode = 'PA030',
              detail = 'Reservations on this date use a slot, or more guests, than the new layout allows.';
    end if;

    new.updated_at := now();
    -- Only a caller with a profile can be recorded (anonymous browsers have
    -- none, though they never reach here outside a test or the SQL editor).
    new.updated_by := coalesce((select p.id from public.profiles p where p.id = auth.uid()), new.updated_by);
    return new;
  end if;

  -- ramadan_calendar_events
  if tg_op = 'DELETE' then
    return old;
  end if;

  v_day := new.event_date;
  perform pg_advisory_xact_lock(hashtext('pawtx.ramadan.day'), v_day - date '2000-01-01');

  if exists (select 1 from public.ramadan_reservations r where r.day = v_day) then
    raise exception 'reservations_in_the_way'
      using errcode = 'PA030',
            detail = 'Cancel the reservations on this date before adding an event to it.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists ramadan_settings_guard on public.ramadan_settings;
create trigger ramadan_settings_guard
  before update or delete on public.ramadan_settings
  for each row execute function public.ramadan_guard_reservations();

drop trigger if exists ramadan_days_guard on public.ramadan_days;
create trigger ramadan_days_guard
  before insert or update or delete on public.ramadan_days
  for each row execute function public.ramadan_guard_reservations();

drop trigger if exists ramadan_calendar_events_guard on public.ramadan_calendar_events;
create trigger ramadan_calendar_events_guard
  before insert or update on public.ramadan_calendar_events
  for each row execute function public.ramadan_guard_reservations();

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------

alter table public.ramadan_settings        enable row level security;
alter table public.ramadan_days            enable row level security;
alter table public.ramadan_calendar_events enable row level security;
alter table public.ramadan_reservations    enable row level security;
alter table public.ramadan_unlocked        enable row level security;

-- No policies on ramadan_unlocked: only the functions below touch it.
revoke all on public.ramadan_unlocked from anon, authenticated;

-- The calendar's shape is readable by anyone allowed in; writing it is admin work.
drop policy if exists "ramadan_settings: read with access" on public.ramadan_settings;
create policy "ramadan_settings: read with access"
  on public.ramadan_settings for select
  to authenticated
  using (public.has_ramadan_access());

drop policy if exists "ramadan_settings: admins update" on public.ramadan_settings;
create policy "ramadan_settings: admins update"
  on public.ramadan_settings for update
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- The single row is created here and never removed. Reading is column by
-- column so the password hash never leaves the database, and the password
-- itself is changed only through admin_set_ramadan_password().
revoke insert, delete on public.ramadan_settings from anon, authenticated;
revoke select, update on public.ramadan_settings from anon, authenticated;
grant select (id, first_fasting_day, last_fasting_day, eid_date, default_slot_guests,
              allow_volunteer_cancel, cancel_cutoff_hours, password_version, updated_at, updated_by)
  on public.ramadan_settings to authenticated;
grant update (first_fasting_day, last_fasting_day, eid_date, default_slot_guests,
              allow_volunteer_cancel, cancel_cutoff_hours)
  on public.ramadan_settings to authenticated;

drop policy if exists "ramadan_days: read with access" on public.ramadan_days;
create policy "ramadan_days: read with access"
  on public.ramadan_days for select
  to authenticated
  using (public.has_ramadan_access());

drop policy if exists "ramadan_days: admins write" on public.ramadan_days;
create policy "ramadan_days: admins write"
  on public.ramadan_days for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "ramadan_events: read with access" on public.ramadan_calendar_events;
create policy "ramadan_events: read with access"
  on public.ramadan_calendar_events for select
  to authenticated
  using (public.has_ramadan_access());

drop policy if exists "ramadan_events: admins write" on public.ramadan_calendar_events;
create policy "ramadan_events: admins write"
  on public.ramadan_calendar_events for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- A volunteer reads their own reservations; admins read all of them, with the
-- volunteer's profile. Who holds somebody else's slot is not a volunteer's
-- business — the calendar learns only that it is taken, from
-- ramadan_reservation_map() below.
drop policy if exists "ramadan_reservations: read own" on public.ramadan_reservations;
create policy "ramadan_reservations: read own"
  on public.ramadan_reservations for select
  to authenticated
  using (user_id = auth.uid() or public.is_admin());

-- Creating and removing go through the two functions alone: they lock, check
-- and write together. Staff edit one column, the note on whom to invite —
-- table-wide UPDATE is taken away and that column given back, so not even an
-- admin can move a reservation to another evening or change the guest count
-- behind the checks.
revoke insert, update, delete on public.ramadan_reservations from anon, authenticated;
grant update (invite_note) on public.ramadan_reservations to authenticated;

drop policy if exists "ramadan_reservations: admins write the invite note" on public.ramadan_reservations;
create policy "ramadan_reservations: admins write the invite note"
  on public.ramadan_reservations for update
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- Who added an event is the session's word, not the request's, so created_by
-- is left to its default: table-wide INSERT/UPDATE is taken away and given
-- back column by column, without it.
revoke insert, update on public.ramadan_calendar_events from anon, authenticated;
grant insert (event_date, title, description, color),
      update (event_date, title, description, color)
  on public.ramadan_calendar_events to authenticated;

-- ---------------------------------------------------------------------------
-- ramadan_reservation_map — which slots are taken, without who took them.
-- ---------------------------------------------------------------------------

create or replace function public.ramadan_reservation_map(p_from date, p_to date)
returns table (day date, slot integer, mine boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.has_ramadan_access() then
    raise exception 'no_calendar_access' using errcode = 'PA020';
  end if;

  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 120 then
    raise exception 'invalid_range' using errcode = '22023';
  end if;

  return query
    select r.day, r.slot, r.user_id = auth.uid()
      from public.ramadan_reservations r
     where r.day between p_from and p_to
     order by r.day, r.slot;
end;
$$;

comment on function public.ramadan_reservation_map(date, date) is
  'Taken Ramadan slots between two dates (at most 121 days), each flagged mine or not. Never returns who holds a slot.';

-- ---------------------------------------------------------------------------
-- reserve_ramadan_slot — the only way in.
-- ---------------------------------------------------------------------------

create or replace function public.reserve_ramadan_slot(
  p_day    date,
  p_slot   integer,
  p_guests integer,
  p_name   text,
  p_phone  text default null
)
returns public.ramadan_reservations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_settings public.ramadan_settings;
  v_day      public.ramadan_days;
  v_layout   integer[];
  v_row      public.ramadan_reservations;
  v_today    date := (now() at time zone 'America/Chicago')::date;
  v_constraint text;
begin
  if auth.uid() is null then
    raise exception 'not_signed_in' using errcode = '42501';
  end if;

  if not public.has_ramadan_access() then
    raise exception 'no_calendar_access' using errcode = 'PA020';
  end if;

  if p_day is null or p_slot is null then
    raise exception 'invalid_slot' using errcode = 'PA026';
  end if;

  if p_guests is null or p_guests < 1 then
    raise exception 'invalid_guest_count' using errcode = 'PA032';
  end if;

  -- The name is how staff know whose evening this is, and name plus phone is
  -- how the volunteer finds their reservations again from another phone
  -- (claim_ramadan_reservations), so both are required.
  if p_name is null or length(btrim(p_name)) not between 2 and 120
     or p_phone is null or length(btrim(p_phone)) > 40
     or length(regexp_replace(p_phone, '\D', '', 'g')) < 7 then
    raise exception 'invalid_volunteer_details' using errcode = 'PA035';
  end if;

  -- Shared on the season (a settings change waits for us, other bookings do
  -- not), exclusive on the evening. Everything below reads after the locks,
  -- so it sees whatever the last edit or booking committed.
  perform pg_advisory_xact_lock_shared(hashtext('pawtx.ramadan'));
  perform pg_advisory_xact_lock(hashtext('pawtx.ramadan.day'), p_day - date '2000-01-01');

  select * into v_settings from public.ramadan_settings;
  if not found then
    raise exception 'ramadan_not_configured' using errcode = 'PA021';
  end if;

  if p_day < v_settings.first_fasting_day or p_day > v_settings.last_fasting_day then
    raise exception 'not_a_ramadan_day' using errcode = 'PA022';
  end if;

  -- An evening that is over cannot be offered any more. Today still can.
  if p_day < v_today then
    raise exception 'day_passed' using errcode = 'PA023';
  end if;

  select * into v_day from public.ramadan_days where day = p_day;
  if found and v_day.unavailable then
    raise exception 'day_unavailable' using errcode = 'PA024';
  end if;

  if exists (select 1 from public.ramadan_calendar_events e where e.event_date = p_day) then
    raise exception 'event_day' using errcode = 'PA025';
  end if;

  v_layout := coalesce(v_day.slot_guests, v_settings.default_slot_guests);
  if p_slot < 1 or p_slot > coalesce(array_length(v_layout, 1), 0) then
    raise exception 'invalid_slot' using errcode = 'PA026';
  end if;

  -- The volunteer chooses how many to invite, up to what the slot holds.
  if p_guests > v_layout[p_slot] then
    raise exception 'invalid_guest_count' using errcode = 'PA032';
  end if;

  -- Asked before "is the slot taken", so somebody who already holds slot 1
  -- and clicks slot 2 is told the rule rather than that slot 2 is free.
  if exists (
    select 1 from public.ramadan_reservations
     where day = p_day and user_id = auth.uid()
  ) then
    raise exception 'already_reserved_day' using errcode = 'PA027';
  end if;

  if exists (
    select 1 from public.ramadan_reservations where day = p_day and slot = p_slot
  ) then
    raise exception 'slot_taken' using errcode = 'PA028';
  end if;

  begin
    insert into public.ramadan_reservations (day, slot, user_id, guests, volunteer_name, volunteer_phone)
    values (p_day, p_slot, auth.uid(), p_guests, btrim(p_name), nullif(btrim(coalesce(p_phone, '')), ''))
    returning * into v_row;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'ramadan_reservations_one_per_day' then
      raise exception 'already_reserved_day' using errcode = 'PA027';
    end if;
    raise exception 'slot_taken' using errcode = 'PA028';
  end;

  return v_row;
end;
$$;

comment on function public.reserve_ramadan_slot(date, integer, integer, text, text) is
  'Reserves one Ramadan guest-invitation slot for the calling browser, for the number of guests and under the name it gives. Locks the evening, then checks access, dates, closed days, events, the slot layout, the guest count and both one-per rules. Raises PA020-PA028, PA032 and PA035 (see src/lib/api/errors.ts).';

-- ---------------------------------------------------------------------------
-- The shared password
-- ---------------------------------------------------------------------------

-- A browser that is signed in (anonymously or not) trades the shared password
-- for access. Ten tries per browser per fifteen minutes, counted with the
-- site's existing rate limiter; Supabase itself limits how many anonymous
-- sign-ins one address can make, which is what stops a new browser per guess.
create or replace function public.unlock_ramadan_calendar(p_password text)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_settings public.ramadan_settings;
begin
  if auth.uid() is null then
    raise exception 'not_signed_in' using errcode = '42501';
  end if;

  if not public.record_rate_limit_hit('ramadan_unlock', auth.uid()::text, 900, 10) then
    raise exception 'too_many_tries' using errcode = 'PA034';
  end if;

  select * into v_settings from public.ramadan_settings;
  if not found or v_settings.shared_password_hash is null then
    raise exception 'calendar_not_open' using errcode = 'PA033';
  end if;

  if p_password is null
     or extensions.crypt(p_password, v_settings.shared_password_hash) <> v_settings.shared_password_hash then
    return false;
  end if;

  insert into public.ramadan_unlocked (user_id, password_version)
  values (auth.uid(), v_settings.password_version)
  on conflict (user_id) do update
    set password_version = excluded.password_version, unlocked_at = now();

  return true;
end;
$$;

comment on function public.unlock_ramadan_calendar(text) is
  'Checks the shared Ramadan password for the calling browser and, if right, lets it in until the password changes. Returns false for a wrong password; PA033 when no password is set yet, PA034 after ten tries in fifteen minutes.';

-- Admins set the password. It is stored only as a bcrypt hash, and setting it
-- bumps the version, which locks out every browser that used the old one.
create or replace function public.admin_set_ramadan_password(p_password text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not public.is_admin() then
    raise exception 'admins_only' using errcode = '42501';
  end if;

  if p_password is null or length(p_password) < 6 or length(p_password) > 72 then
    raise exception 'invalid_password' using errcode = 'PA036';
  end if;

  update public.ramadan_settings
     set shared_password_hash = extensions.crypt(p_password, extensions.gen_salt('bf')),
         password_version = password_version + 1;
end;
$$;

comment on function public.admin_set_ramadan_password(text) is
  'Admin only: sets the shared Ramadan password (6-72 characters, stored as a bcrypt hash) and locks out every browser that entered the previous one. PA036 for a bad length.';

-- What the admin screen shows about the password, without the password.
create or replace function public.ramadan_password_status()
returns table (is_set boolean, password_version integer, browsers_in integer)
language sql
stable
security definer
set search_path = public
as $$
  select s.shared_password_hash is not null,
         s.password_version,
         (select count(*)::integer from public.ramadan_unlocked u where u.password_version = s.password_version)
    from public.ramadan_settings s
   where public.is_admin();
$$;

-- ---------------------------------------------------------------------------
-- cancel_ramadan_reservation
-- ---------------------------------------------------------------------------

create or replace function public.cancel_ramadan_reservation(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row      public.ramadan_reservations;
  v_settings public.ramadan_settings;
  v_admin    boolean := public.is_admin();
begin
  if auth.uid() is null then
    raise exception 'not_signed_in' using errcode = '42501';
  end if;

  select * into v_row from public.ramadan_reservations where id = p_id for update;

  -- Somebody else's reservation reads as missing, not as forbidden: a
  -- volunteer has no business learning that an id exists.
  if not found or (v_row.user_id <> auth.uid() and not v_admin) then
    raise exception 'reservation_not_found' using errcode = 'PA031';
  end if;

  if not v_admin then
    select * into v_settings from public.ramadan_settings;
    if not found
       or not v_settings.allow_volunteer_cancel
       or now() > (v_row.day::timestamp at time zone 'America/Chicago')
                  - make_interval(hours => v_settings.cancel_cutoff_hours) then
      raise exception 'cancel_closed' using errcode = 'PA029';
    end if;
  end if;

  delete from public.ramadan_reservations where id = p_id;
end;
$$;

comment on function public.cancel_ramadan_reservation(uuid) is
  'Cancels a Ramadan reservation: the volunteer''s own within the admin''s cancellation window (PA029 outside it), or any reservation for an admin. PA031 when there is none the caller may see.';

-- A volunteer on another phone (or after clearing their browser) gets their
-- reservations back by typing the same name and phone they booked with. The
-- matching reservations move to this browser, so My reservations, cancelling
-- and rebooking all work as if it had made them. Name is compared without
-- case or outer spaces, the phone by its digits only. Ten tries in fifteen
-- minutes per browser, like the password, so it cannot be used to sweep
-- through phone numbers; and it never says whose reservations exist, only how
-- many came back.
create or replace function public.claim_ramadan_reservations(p_name text, p_phone text)
returns integer
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_name   text := lower(btrim(coalesce(p_name, '')));
  v_digits text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  v_row    record;
  v_moved  integer := 0;
begin
  if auth.uid() is null or not public.has_ramadan_access() then
    raise exception 'no_calendar_access' using errcode = 'PA020';
  end if;

  if not public.record_rate_limit_hit('ramadan_claim', auth.uid()::text, 900, 10) then
    raise exception 'too_many_tries' using errcode = 'PA034';
  end if;

  if length(v_name) < 2 or length(v_digits) < 7 then
    raise exception 'invalid_volunteer_details' using errcode = 'PA035';
  end if;

  for v_row in
    select r.id
      from public.ramadan_reservations r
     where r.user_id <> auth.uid()
       and lower(btrim(r.volunteer_name)) = v_name
       and regexp_replace(coalesce(r.volunteer_phone, ''), '\D', '', 'g') = v_digits
     order by r.day
  loop
    begin
      update public.ramadan_reservations set user_id = auth.uid() where id = v_row.id;
      v_moved := v_moved + 1;
    exception when unique_violation then
      -- This browser already holds a slot that evening; leave that one where it is.
      null;
    end;
  end loop;

  return v_moved;
end;
$$;

comment on function public.claim_ramadan_reservations(text, text) is
  'Moves the reservations booked under this name and phone (case and spaces ignored for the name, digits only for the phone) to the calling browser, so a volunteer can manage them from another device. Returns how many moved. PA020 without access, PA034 after ten tries in fifteen minutes, PA035 for a name under 2 characters or a phone under 7 digits.';

-- ---------------------------------------------------------------------------
-- Function privileges
-- ---------------------------------------------------------------------------
--
-- A new function is executable by PUBLIC, and the hosted project's default
-- privileges add anon on top, so both are taken away and only signed-in users
-- are given the ones the page calls. The guard is a trigger function and is
-- nobody's to call.

revoke all on function public.has_ramadan_access() from public, anon;
revoke all on function public.ramadan_reservation_map(date, date) from public, anon;
revoke all on function public.reserve_ramadan_slot(date, integer, integer, text, text) from public, anon;
revoke all on function public.unlock_ramadan_calendar(text) from public, anon;
revoke all on function public.admin_set_ramadan_password(text) from public, anon;
revoke all on function public.ramadan_password_status() from public, anon;
revoke all on function public.cancel_ramadan_reservation(uuid) from public, anon;
revoke all on function public.claim_ramadan_reservations(text, text) from public, anon;
revoke all on function public.ramadan_guard_reservations() from public, anon, authenticated;

grant execute on function public.has_ramadan_access() to authenticated;
grant execute on function public.ramadan_reservation_map(date, date) to authenticated;
grant execute on function public.reserve_ramadan_slot(date, integer, integer, text, text) to authenticated;
-- Anonymous Supabase sessions use the authenticated role too, so these four
-- are reachable from a browser that only has the link. Each checks for itself.
grant execute on function public.unlock_ramadan_calendar(text) to authenticated;
grant execute on function public.admin_set_ramadan_password(text) to authenticated;
grant execute on function public.ramadan_password_status() to authenticated;
grant execute on function public.cancel_ramadan_reservation(uuid) to authenticated;
grant execute on function public.claim_ramadan_reservations(text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- The 2027 season, as currently expected in the US. Admins change it.
-- ---------------------------------------------------------------------------

insert into public.ramadan_settings (id, first_fasting_day, last_fasting_day, eid_date)
values (true, date '2027-02-08', date '2027-03-08', date '2027-03-09')
on conflict (id) do nothing;

-- Harmony Public Schools (West Texas) days off for students and staff that
-- fall in Ramadan 2027: a note on an open day, so the evening stays
-- reservable. Admins edit or clear them on the Days tab.
insert into public.ramadan_days (day, note)
values
  (date '2027-02-15', 'Teacher holiday: Presidents'' Day'),
  (date '2027-03-08', 'Teacher holiday: Spring Break (Mar 8-12)')
on conflict (day) do nothing;
