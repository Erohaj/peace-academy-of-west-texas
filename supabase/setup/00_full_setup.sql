-- PAWTX — полная установка базы одним файлом.
--
-- Собран скриптом scripts/generate-setup-bundle.mjs из supabase/migrations/*.sql
-- и supabase/seed.sql. РУКАМИ НЕ ПРАВИТЬ: добавили миграцию — выполните
-- `npm run setup:bundle`, иначе этот файл и migrations/ разъедутся, а тот, кто
-- ставит базу из дашборда, получит схему, под которую сайт уже не написан.
--
-- Скопируйте ВЕСЬ файл и выполните в Supabase → SQL Editor → New query → Run.
--
-- Рассчитан на ПУСТОЙ проект и один запуск: create table и create policy здесь
-- без `if not exists`, поэтому повторный прогон упадёт на «already exists». Если
-- установка прервалась на середине — выполните 99_reset.sql и начните заново.
-- После установки проверьте себя файлом 98_verify.sql.

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260726120000_init_schema.sql
-- ============================================================

-- PAWTX backend — core schema.
--
-- Design notes that apply throughout:
--
--  * Text + CHECK constraints are used instead of Postgres enums so the values
--    stay in lockstep with the TypeScript union types in src/types/index.ts
--    without needing an ALTER TYPE migration every time a category is added.
--
--  * Images have TWO sources. Photos bundled into the app (src/assets/*.webp)
--    get content-hashed filenames at build time, so the database cannot store
--    their URLs — it stores `image_key`, which the client resolves against the
--    IMAGES registry in src/data/mockData.ts. Admin-uploaded photos live in
--    Supabase Storage and store an absolute `image_url`. The client prefers
--    image_url and falls back to image_key.
--
--  * Timestamps are real timestamptz values, not the human strings the seed
--    data used to carry ("Saturday, August 15, 2026"). Display labels are
--    formatted per-language on the client via src/lib/formatEventDate.ts.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- profiles — one row per auth.users row, created automatically on signup.
-- ---------------------------------------------------------------------------

create table public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  email       text not null,
  full_name   text,
  phone       text,
  avatar_url  text,
  role        text not null default 'volunteer' check (role in ('volunteer', 'admin')),
  badges      text[] not null default '{}',
  joined_at   timestamptz not null default now()
);

comment on column public.profiles.role is
  'Authorization boundary for the admin panel. Only ever set manually via the Supabase dashboard or by another admin — never self-assigned from the client.';

-- Mirror new auth users into profiles. SECURITY DEFINER because the inserting
-- role during signup has no rights on public.profiles.
create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name)
  values (
    new.id,
    new.email,
    nullif(new.raw_user_meta_data ->> 'full_name', '')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Role check used by RLS policies across every table. SECURITY DEFINER is
-- essential here: a policy on `profiles` that queried `profiles` directly
-- would recurse infinitely. Running as the definer bypasses RLS on the lookup.
create function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin'
  );
$$;

-- ---------------------------------------------------------------------------
-- events
-- ---------------------------------------------------------------------------

create table public.events (
  id             uuid primary key default gen_random_uuid(),
  title          text not null,
  title_es       text not null,
  description    text not null,
  description_es text not null,
  starts_at      timestamptz not null,
  ends_at        timestamptz,
  location       text not null,
  category       text not null check (category in ('cooking', 'cultural', 'seminars', 'relief')),
  total_spots    integer not null check (total_spots >= 0),
  reserved_spots integer not null default 0 check (reserved_spots >= 0),
  image_key      text,
  image_url      text,
  status         text not null default 'upcoming' check (status in ('upcoming', 'ongoing', 'past')),
  featured       boolean not null default false,
  published      boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),

  constraint events_not_overbooked check (reserved_spots <= total_spots),
  constraint events_ends_after_start check (ends_at is null or ends_at > starts_at)
);

comment on column public.events.reserved_spots is
  'Seats already claimed, including any taken offline (by phone or in person). Seeded with a non-zero baseline and thereafter only ever changed inside create_rsvp(), which holds a row lock — never incremented from the client.';

create index events_published_starts_at_idx
  on public.events (starts_at)
  where published;

-- ---------------------------------------------------------------------------
-- rsvps
-- ---------------------------------------------------------------------------

create table public.rsvps (
  id                uuid primary key default gen_random_uuid(),
  event_id          uuid not null references public.events (id) on delete cascade,
  full_name         text not null check (length(btrim(full_name)) between 1 and 120),
  email             text not null check (position('@' in email) > 1 and length(email) <= 254),
  phone             text check (length(phone) <= 40),
  guest_count       integer not null default 0 check (guest_count between 0 and 10),
  optional_donation numeric(10, 2) not null default 0 check (optional_donation >= 0),
  created_at        timestamptz not null default now()
);

-- Guards against a double-submitted form and against one person quietly
-- consuming an event's whole allocation.
create unique index rsvps_unique_email_per_event_idx
  on public.rsvps (event_id, lower(email));

create index rsvps_event_id_idx on public.rsvps (event_id);

-- ---------------------------------------------------------------------------
-- gallery_items
-- ---------------------------------------------------------------------------

create table public.gallery_items (
  id          uuid primary key default gen_random_uuid(),
  title       text not null,
  title_es    text not null,
  caption     text not null,
  caption_es  text not null,
  category    text not null check (category in ('cooking', 'cultural', 'seminars', 'relief')),
  image_key   text,
  image_url   text,
  -- Month precision is all the UI shows ("October 2025"); the day is stored as
  -- the 1st so admins can pick a plain date in the form.
  taken_on    date not null,
  location    text not null,
  published   boolean not null default true,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now()
);

create index gallery_items_published_idx
  on public.gallery_items (sort_order, taken_on desc)
  where published;

-- ---------------------------------------------------------------------------
-- shifts + shift_signups
-- ---------------------------------------------------------------------------

create table public.shifts (
  id             uuid primary key default gen_random_uuid(),
  event_id       uuid references public.events (id) on delete set null,
  title          text not null,
  title_es       text not null,
  description    text not null,
  description_es text not null,
  role           text not null check (role in ('Food Prep', 'Event Setup', 'Greeter', 'Translator', 'Distribution', 'General Support')),
  role_es        text not null,
  starts_at      timestamptz not null,
  ends_at        timestamptz not null,
  -- Derived so the displayed duration can never drift from the actual window.
  duration_hours numeric(4, 2) generated always as (
    round((extract(epoch from (ends_at - starts_at)) / 3600.0)::numeric, 2)
  ) stored,
  spots_total    integer not null check (spots_total > 0),
  spots_filled   integer not null default 0 check (spots_filled >= 0),
  published      boolean not null default true,
  created_at     timestamptz not null default now(),

  constraint shifts_ends_after_start check (ends_at > starts_at),
  constraint shifts_not_overbooked check (spots_filled <= spots_total)
);

comment on column public.shifts.spots_filled is
  'Like events.reserved_spots: seeded with an offline baseline, then maintained exclusively by the shift_signups trigger below.';

create table public.shift_signups (
  id         uuid primary key default gen_random_uuid(),
  shift_id   uuid not null references public.shifts (id) on delete cascade,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),

  unique (shift_id, user_id)
);

create index shift_signups_user_id_idx on public.shift_signups (user_id);

-- Keeps shifts.spots_filled in step with signups. The shifts_not_overbooked
-- CHECK then rejects the insert when a shift is full, so the capacity rule is
-- enforced by the database rather than by hopeful client-side arithmetic.
create function public.sync_shift_spots_filled()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    update public.shifts
       set spots_filled = spots_filled + 1
     where id = new.shift_id;
    return new;
  else
    update public.shifts
       set spots_filled = greatest(0, spots_filled - 1)
     where id = old.shift_id;
    return old;
  end if;
end;
$$;

create trigger shift_signups_sync_count
  after insert or delete on public.shift_signups
  for each row execute function public.sync_shift_spots_filled();

-- ---------------------------------------------------------------------------
-- donations — written only by the Stripe webhook (service role).
-- ---------------------------------------------------------------------------

create table public.donations (
  id                    uuid primary key default gen_random_uuid(),
  stripe_session_id     text unique,
  stripe_payment_intent text,
  stripe_subscription   text,
  -- Integer cents, never a float: 0.1 + 0.2 has no place in accounting.
  amount_cents          integer not null check (amount_cents > 0),
  currency              text not null default 'usd',
  frequency             text not null check (frequency in ('one_time', 'monthly')),
  donor_name            text,
  donor_email           text,
  status                text not null default 'pending'
                          check (status in ('pending', 'paid', 'failed', 'refunded')),
  receipt_sent_at       timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create index donations_status_created_at_idx on public.donations (status, created_at desc);

-- ---------------------------------------------------------------------------
-- contact_messages — written only by the send-contact-message function.
-- ---------------------------------------------------------------------------

create table public.contact_messages (
  id           uuid primary key default gen_random_uuid(),
  full_name    text not null check (length(btrim(full_name)) between 1 and 120),
  email        text not null check (position('@' in email) > 1 and length(email) <= 254),
  message      text not null check (length(btrim(message)) between 1 and 5000),
  source_ip    inet,
  handled      boolean not null default false,
  created_at   timestamptz not null default now()
);

create index contact_messages_created_at_idx on public.contact_messages (created_at desc);

-- Rate-limit lookup for the contact endpoint: "how many messages from this IP
-- in the last hour". Partial on recent rows only so it stays small.
create index contact_messages_ip_recent_idx on public.contact_messages (source_ip, created_at desc);

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------

create function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger events_touch_updated_at
  before update on public.events
  for each row execute function public.touch_updated_at();

create trigger donations_touch_updated_at
  before update on public.donations
  for each row execute function public.touch_updated_at();

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260726120100_rls_and_rpc.sql
-- ============================================================

-- PAWTX backend — row level security and the RSVP booking function.
--
-- The site is a static bundle served from GitHub Pages, so the anon key ships
-- to every visitor and the browser talks to PostgREST directly. That makes RLS
-- the ONLY security boundary: anything not explicitly denied here is public.
-- Hiding a control in the UI protects nothing.

alter table public.profiles         enable row level security;
alter table public.events           enable row level security;
alter table public.rsvps            enable row level security;
alter table public.gallery_items    enable row level security;
alter table public.shifts           enable row level security;
alter table public.shift_signups    enable row level security;
alter table public.donations        enable row level security;
alter table public.contact_messages enable row level security;

-- ---------------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------------

create policy "profiles: read own"
  on public.profiles for select
  to authenticated
  using (id = auth.uid());

create policy "profiles: admins read all"
  on public.profiles for select
  to authenticated
  using (public.is_admin());

create policy "profiles: update own"
  on public.profiles for update
  to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

create policy "profiles: admins manage all"
  on public.profiles for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- A row-level policy cannot restrict which COLUMNS a user may edit, so the
-- "update own" policy above would otherwise let anyone set role='admin' on
-- themselves. Column privileges are what actually close that hole.
--
-- The table-level UPDATE must be revoked first: in PostgreSQL a column-level
-- REVOKE does not subtract from a table-wide grant, so `REVOKE UPDATE (role)`
-- on its own would silently do nothing and leave the escalation open. Supabase
-- grants ALL on new public tables to `authenticated` by default, so that
-- table-wide grant is definitely present.
--
-- This applies to admins too, since they are also `authenticated`: promoting a
-- staff member is done once from the SQL editor
-- (`update public.profiles set role = 'admin' where email = '...'`), never from
-- the app. For an organisation this size that is the right trade — no UI can be
-- tricked into escalating anyone.
revoke update on public.profiles from authenticated;
grant update (full_name, phone, avatar_url) on public.profiles to authenticated;

-- ---------------------------------------------------------------------------
-- Public content: events, gallery, shifts.
-- Readable by everyone when published; writable only by admins.
-- ---------------------------------------------------------------------------

create policy "events: read published"
  on public.events for select
  to anon, authenticated
  using (published or public.is_admin());

create policy "events: admins write"
  on public.events for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

create policy "gallery: read published"
  on public.gallery_items for select
  to anon, authenticated
  using (published or public.is_admin());

create policy "gallery: admins write"
  on public.gallery_items for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

create policy "shifts: read published"
  on public.shifts for select
  to anon, authenticated
  using (published or public.is_admin());

create policy "shifts: admins write"
  on public.shifts for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- events.reserved_spots and shifts.spots_filled are maintained by create_rsvp()
-- and the shift_signups trigger respectively, both SECURITY DEFINER. An admin
-- saving an edit through the panel must not clobber a live count.
--
-- Same mechanism as profiles above: revoke the table-wide UPDATE, then grant
-- back every column except the protected counter. `shifts.duration_hours` is a
-- generated column and is deliberately absent — generated columns cannot be
-- assigned to at all.
revoke update on public.events from authenticated;
grant update (
  title, title_es, description, description_es,
  starts_at, ends_at, location, category,
  total_spots, image_key, image_url, status, featured, published
) on public.events to authenticated;

revoke update on public.shifts from authenticated;
grant update (
  event_id, title, title_es, description, description_es,
  role, role_es, starts_at, ends_at, spots_total, published
) on public.shifts to authenticated;

-- ---------------------------------------------------------------------------
-- rsvps — contains attendee names, emails and phone numbers.
-- No public read of any kind. Inserts go exclusively through create_rsvp().
-- ---------------------------------------------------------------------------

create policy "rsvps: admins read"
  on public.rsvps for select
  to authenticated
  using (public.is_admin());

-- Deliberately read-only, for admins too. events.reserved_spots is maintained
-- by create_rsvp() alone; deleting an RSVP through PostgREST would leave the
-- seat count permanently overstated. Cancellations should go through a future
-- SECURITY DEFINER function that releases the seats in the same transaction.
revoke insert, update, delete on public.rsvps from anon, authenticated;

-- ---------------------------------------------------------------------------
-- shift_signups — a volunteer manages their own; admins see the roster.
-- ---------------------------------------------------------------------------

create policy "shift_signups: read own"
  on public.shift_signups for select
  to authenticated
  using (user_id = auth.uid());

create policy "shift_signups: claim own"
  on public.shift_signups for insert
  to authenticated
  with check (user_id = auth.uid());

create policy "shift_signups: release own"
  on public.shift_signups for delete
  to authenticated
  using (user_id = auth.uid());

create policy "shift_signups: admins manage all"
  on public.shift_signups for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- ---------------------------------------------------------------------------
-- donations & contact_messages — donor PII and inbound mail.
-- Written only by Edge Functions holding the service role key, which bypasses
-- RLS entirely; these policies exist to let admins read through the panel.
-- ---------------------------------------------------------------------------

create policy "donations: admins read"
  on public.donations for select
  to authenticated
  using (public.is_admin());

create policy "contact_messages: admins read"
  on public.contact_messages for select
  to authenticated
  using (public.is_admin());

create policy "contact_messages: admins update"
  on public.contact_messages for update
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

revoke insert, update, delete on public.donations        from anon, authenticated;
revoke insert, delete         on public.contact_messages from anon, authenticated;

-- ---------------------------------------------------------------------------
-- create_rsvp — the only path that writes an RSVP.
--
-- Capacity has to be checked and consumed atomically. The previous in-memory
-- implementation did `Math.min(totalSpots, reservedSpots + n)` on the client,
-- which silently overbooks whenever two people submit at once and cannot see
-- each other's pending writes. Taking a FOR UPDATE lock on the event row
-- serialises concurrent bookings.
-- ---------------------------------------------------------------------------

create function public.create_rsvp(
  p_event_id          uuid,
  p_full_name         text,
  p_email             text,
  p_phone             text default null,
  p_guest_count       integer default 0,
  p_optional_donation numeric default 0
)
returns public.rsvps
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event public.events;
  v_seats integer;
  v_rsvp  public.rsvps;
begin
  if p_guest_count is null or p_guest_count < 0 or p_guest_count > 10 then
    raise exception 'invalid_guest_count' using errcode = 'PA004';
  end if;

  -- Locks the row for the rest of the transaction; a concurrent create_rsvp
  -- for the same event blocks here and re-reads the updated count.
  select * into v_event
    from public.events
   where id = p_event_id and published
   for update;

  if not found then
    raise exception 'event_not_found' using errcode = 'PA003';
  end if;

  -- The attendee occupies a seat too, hence +1.
  v_seats := p_guest_count + 1;

  if v_event.reserved_spots + v_seats > v_event.total_spots then
    raise exception 'event_full' using errcode = 'PA001';
  end if;

  begin
    insert into public.rsvps (event_id, full_name, email, phone, guest_count, optional_donation)
    values (
      p_event_id,
      btrim(p_full_name),
      lower(btrim(p_email)),
      nullif(btrim(coalesce(p_phone, '')), ''),
      p_guest_count,
      coalesce(p_optional_donation, 0)
    )
    returning * into v_rsvp;
  exception when unique_violation then
    raise exception 'already_registered' using errcode = 'PA002';
  end;

  update public.events
     set reserved_spots = reserved_spots + v_seats
   where id = p_event_id;

  return v_rsvp;
end;
$$;

-- Anonymous visitors must be able to RSVP; that is the whole point.
grant execute on function public.create_rsvp(uuid, text, text, text, integer, numeric)
  to anon, authenticated;

-- Nothing else should be able to call the internal helpers.
revoke execute on function public.handle_new_user()        from anon, authenticated;
revoke execute on function public.sync_shift_spots_filled() from anon, authenticated;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260726120200_storage.sql
-- ============================================================

-- Storage bucket for admin-uploaded event and gallery photos.
--
-- Photos that ship with the app stay in src/assets and are referenced by
-- `image_key`; anything an admin uploads through the panel lands here and is
-- referenced by an absolute `image_url`. See resolveImage() in
-- src/lib/api/images.ts.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'media',
  'media',
  -- Public read: these are photos on a public marketing site, and signed URLs
  -- would expire in the middle of a visitor's session for no benefit.
  true,
  5242880, -- 5 MB; the panel resizes in-browser before upload
  array['image/webp', 'image/jpeg', 'image/png']
)
on conflict (id) do nothing;

create policy "media: public read"
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'media');

create policy "media: admins upload"
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'media' and public.is_admin());

create policy "media: admins update"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'media' and public.is_admin())
  with check (bucket_id = 'media' and public.is_admin());

create policy "media: admins delete"
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'media' and public.is_admin());

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260727120000_oauth_profile_metadata.sql
-- ============================================================

-- Capture the name and avatar an OAuth provider supplies at signup.
--
-- With magic links the only thing known about a new user is their email, so
-- the original trigger read `full_name` and nothing else. Google returns a
-- display name and a profile picture, and the volunteer dashboard has slots
-- for both — without this they stay empty and the portal falls back to a
-- placeholder.
--
-- Key names differ by provider and by Supabase version: Google populates
-- `name`/`picture`, and Supabase normalises them to `full_name`/`avatar_url`.
-- Checking both is cheaper than depending on which one wins.

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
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

-- Backfill anyone who signed up before this ran, and fill the gaps for users
-- who first arrived by magic link (no name) and later linked Google (name and
-- picture now present on the auth record). COALESCE keeps whatever the
-- volunteer has already set for themselves.
update public.profiles p
   set full_name  = coalesce(p.full_name, nullif(btrim(coalesce(
         u.raw_user_meta_data ->> 'full_name',
         u.raw_user_meta_data ->> 'name', '')), '')),
       avatar_url = coalesce(p.avatar_url, nullif(btrim(coalesce(
         u.raw_user_meta_data ->> 'avatar_url',
         u.raw_user_meta_data ->> 'picture', '')), ''))
  from auth.users u
 where u.id = p.id
   and (p.full_name is null or p.avatar_url is null);

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260727120100_admin_delete_messages.sql
-- ============================================================

-- Let admins delete contact messages.
--
-- DELETE was revoked from everyone so an inbound enquiry could not be lost by
-- a stray click. In practice a public contact form collects spam, and making
-- staff open the SQL editor to clear each one is worse: they stop reading the
-- inbox at all.
--
-- Deliberately narrower than it looks:
--   * Only contact_messages. `rsvps` stays undeletable — removing one there
--     would strand events.reserved_spots, since the counter is maintained
--     separately by create_rsvp(). `donations` stays undeletable because it is
--     a financial record.
--   * Only admins, enforced by the policy below, not by hiding a button.
--
-- The UI asks for confirmation and shows what is about to be removed, but
-- that is courtesy; this policy is the actual control.

grant delete on public.contact_messages to authenticated;

create policy "contact_messages: admins delete"
  on public.contact_messages for delete
  to authenticated
  using (public.is_admin());

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260727130000_service_log.sql
-- ============================================================

-- PAWTX — verified service hours.
--
-- Until now a volunteer's "hours served" were computed in the browser as the
-- sum of every shift they had claimed whose end time had passed. Nobody
-- checked whether they turned up. That is tolerable for a dashboard counter
-- and unacceptable for the service letters this ledger is meant to back:
-- those are handed to schools and courts, and the organisation signs them.
--
-- So the two facts are now separate. `shift_signups.attendance` records what
-- staff observed on the day. `service_log` records credited hours, and a row
-- exists only because an admin put it there — which is why the table has no
-- "pending" state to filter on and a certificate can read all of it.
--
-- Every statement below is safe to run twice. `supabase db push` tracks what
-- it has applied and would not need that, but this file also gets pasted into
-- the SQL editor by hand — and there, a run that fails part way through leaves
-- a database the original all-or-nothing version could never be applied to
-- again.

-- ---------------------------------------------------------------------------
-- Attendance, on the roster row that already exists per volunteer per shift.
-- ---------------------------------------------------------------------------

alter table public.shift_signups
  add column if not exists attendance text;

-- Added separately from the column: `add column if not exists` skips the whole
-- clause when the column is already there, so folding the CHECK into it would
-- leave the values unconstrained on any database where an earlier attempt got
-- this far.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.shift_signups'::regclass
       and conname = 'shift_signups_attendance_check'
  ) then
    alter table public.shift_signups
      add constraint shift_signups_attendance_check
      check (attendance in ('attended', 'no_show'));
  end if;
end $$;

comment on column public.shift_signups.attendance is
  'Null means the roster has not been closed yet — which is how staff find the shifts still waiting to be processed. Only admins can set it: volunteers have select, insert and delete policies on this table but no update policy, so an UPDATE from one is refused by RLS.';

-- ---------------------------------------------------------------------------
-- service_log — the single source of credited hours.
-- ---------------------------------------------------------------------------

create table if not exists public.service_log (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles (id) on delete cascade,
  -- Null for hours worked outside the shift system, and on purpose when a
  -- shift is later deleted: the volunteer served those hours either way, so
  -- the credit must not disappear with the schedule entry.
  shift_id    uuid references public.shifts (id) on delete set null,
  source      text not null check (source in ('shift', 'manual')),
  hours       numeric(5, 2) not null check (hours > 0 and hours <= 24),
  served_on   date not null,
  note        text check (length(note) <= 500),
  -- Who signed off. Not nullable: an unattributed row is exactly the kind of
  -- entry a service letter must not be built on.
  verified_by uuid not null references public.profiles (id),
  verified_at timestamptz not null default now(),
  created_at  timestamptz not null default now()
);

-- One credit per volunteer per shift, so re-closing a roster corrects the
-- existing row instead of paying the hours twice.
create unique index if not exists service_log_one_per_shift_idx
  on public.service_log (user_id, shift_id)
  where shift_id is not null;

create index if not exists service_log_user_served_idx
  on public.service_log (user_id, served_on desc);

-- A CHECK constraint cannot call current_date — it has to be immutable — so
-- the "not in the future" rule lives in a trigger. Without it a mistyped year
-- silently credits hours nobody has served yet.
create or replace function public.service_log_reject_future()
returns trigger
language plpgsql
as $$
begin
  if new.served_on > current_date then
    raise exception 'service_log.served_on is in the future (%)', new.served_on
      using errcode = 'PA005';
  end if;
  return new;
end;
$$;

drop trigger if exists service_log_no_future_dates on public.service_log;
create trigger service_log_no_future_dates
  before insert or update on public.service_log
  for each row execute function public.service_log_reject_future();

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------

alter table public.service_log enable row level security;

-- Postgres has no `create policy if not exists`, so each is dropped first.
drop policy if exists "service_log: read own"        on public.service_log;
drop policy if exists "service_log: admins read all" on public.service_log;
drop policy if exists "service_log: admins write"    on public.service_log;

create policy "service_log: read own"
  on public.service_log for select
  to authenticated
  using (user_id = auth.uid());

create policy "service_log: admins read all"
  on public.service_log for select
  to authenticated
  using (public.is_admin());

-- Note the second half of the WITH CHECK: an admin may credit anyone, but only
-- under their own name. Without it the audit trail could be pointed at a
-- colleague, which is worse than having no audit trail at all.
create policy "service_log: admins write"
  on public.service_log for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin() and verified_by = auth.uid());

-- A volunteer has no insert or update policy here, so they cannot log their
-- own hours. That is the whole point of the table.

revoke execute on function public.service_log_reject_future() from anon, authenticated;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260727140000_service_log_upsert_index.sql
-- ============================================================

-- Make closing a roster actually work.
--
-- The unique index on (user_id, shift_id) was partial — `where shift_id is not
-- null`. That reads as exactly the right rule, and it broke the only write it
-- existed to support: Postgres will only infer a partial index for ON CONFLICT
-- when the statement repeats the index predicate, and PostgREST's upsert sends
-- column names and nothing else. So every attempt to credit hours failed with
-- 42P10, "no unique or exclusion constraint matching the ON CONFLICT
-- specification".
--
-- A plain unique index enforces the same rule. NULLs are distinct in a unique
-- index, so a volunteer can still hold any number of manual entries with no
-- shift attached, while a given shift can still credit them only once.

drop index if exists public.service_log_one_per_shift_idx;

create unique index if not exists service_log_one_per_shift_idx
  on public.service_log (user_id, shift_id);

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260727150000_volunteer_documents.sql
-- ============================================================

-- PAWTX — volunteer onboarding paperwork, signatures, and service certificates.
--
-- Three things this schema is built around, each of which a simpler design
-- gets wrong in a way that only shows up in a dispute:
--
--  1. A signature is worthless unless you can prove WHAT was signed. Documents
--     are therefore versioned and immutable, each version carries a hash of its
--     own text, and every signature records the hash it agreed to. "accepted =
--     true" on a profile proves nothing a year later when the text has changed.
--
--  2. A certificate is a snapshot, not a live query. Hours get corrected — a
--     roster reopened, a no-show reversed — and a document already handed to a
--     school must not silently change underneath it. The totals are frozen at
--     issue and the underlying entries stored alongside them.
--
--  3. Verification must reveal the minimum. The public lookup is a function,
--     not a readable table: it takes an unguessable number and returns the
--     name, hours and period. Never the email, phone, address, or date of
--     birth that the rest of these tables hold.

-- ---------------------------------------------------------------------------
-- Versioned documents
-- ---------------------------------------------------------------------------

create table if not exists public.legal_documents (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique,
  title       text not null,
  title_es    text not null,
  -- Drives the onboarding flow: which papers a given volunteer must sign, and
  -- which additionally require a guardian when the volunteer is a minor.
  kind        text not null check (kind in (
                'application', 'agreement', 'release', 'media_consent',
                'guardian_consent', 'code_of_conduct'
              )),
  required    boolean not null default true,
  minors_only boolean not null default false,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now()
);

create table if not exists public.legal_document_versions (
  id             uuid primary key default gen_random_uuid(),
  document_id    uuid not null references public.legal_documents (id) on delete cascade,
  version        text not null,
  effective_from date not null,
  body_md        text not null,
  body_md_es     text not null,
  -- sha-256 of body_md, computed on insert. A signature stores this value, so
  -- an altered document can never be passed off as the one somebody signed.
  body_hash      text not null,
  is_current     boolean not null default false,
  created_at     timestamptz not null default now(),

  unique (document_id, version)
);

-- Exactly one current version per document.
create unique index if not exists legal_document_versions_one_current_idx
  on public.legal_document_versions (document_id)
  where is_current;

create or replace function public.legal_document_versions_set_hash()
returns trigger
language plpgsql
as $$
begin
  new.body_hash := encode(extensions.digest(new.body_md, 'sha256'), 'hex');
  return new;
end;
$$;

drop trigger if exists legal_document_versions_hash on public.legal_document_versions;
create trigger legal_document_versions_hash
  before insert or update of body_md on public.legal_document_versions
  for each row execute function public.legal_document_versions_set_hash();

-- Published text is public on purpose: somebody has to be able to read what
-- they are about to sign before they have an account.
alter table public.legal_documents         enable row level security;
alter table public.legal_document_versions enable row level security;

drop policy if exists "legal_documents: public read" on public.legal_documents;
create policy "legal_documents: public read"
  on public.legal_documents for select to anon, authenticated using (true);

drop policy if exists "legal_documents: admins write" on public.legal_documents;
create policy "legal_documents: admins write"
  on public.legal_documents for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "document_versions: public read current" on public.legal_document_versions;
create policy "document_versions: public read current"
  on public.legal_document_versions for select to anon, authenticated
  using (is_current or public.is_admin());

drop policy if exists "document_versions: admins write" on public.legal_document_versions;
create policy "document_versions: admins write"
  on public.legal_document_versions for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ---------------------------------------------------------------------------
-- Applications
-- ---------------------------------------------------------------------------

create table if not exists public.volunteer_applications (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid references public.profiles (id) on delete set null,
  full_name         text not null check (length(btrim(full_name)) between 1 and 120),
  email             text not null check (position('@' in email) > 1),
  phone             text,
  date_of_birth     date not null,
  -- Frozen at submission. Age is not a stored fact that stays true, and every
  -- consent question ("did this need a guardian?") is about the day it was
  -- signed, not about today.
  was_minor_at_submission boolean not null,
  address_line      text,
  city              text,
  state             text,
  postal_code       text,
  emergency_name    text not null,
  emergency_phone   text not null,
  emergency_relation text,
  skills            text,
  availability      text,
  languages         text,
  -- Youth programmes: see the code of conduct and the screening note in
  -- legal/README.md. Nothing here decides anything on its own.
  interested_in_youth_programs boolean not null default false,
  motivation        text,
  status            text not null default 'submitted'
                      check (status in ('submitted', 'in_review', 'approved', 'declined', 'withdrawn')),
  reviewed_by       uuid references public.profiles (id),
  reviewed_at       timestamptz,
  review_note       text,
  created_at        timestamptz not null default now()
);

create index if not exists volunteer_applications_status_idx
  on public.volunteer_applications (status, created_at desc);

alter table public.volunteer_applications enable row level security;

drop policy if exists "applications: read own" on public.volunteer_applications;
create policy "applications: read own"
  on public.volunteer_applications for select to authenticated
  using (user_id = auth.uid());

drop policy if exists "applications: submit own" on public.volunteer_applications;
create policy "applications: submit own"
  on public.volunteer_applications for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists "applications: admins manage" on public.volunteer_applications;
create policy "applications: admins manage"
  on public.volunteer_applications for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- An applicant must not be able to approve themselves. Same mechanism as
-- profiles.role: revoke the table-wide UPDATE, grant back only what they own.
revoke update on public.volunteer_applications from authenticated;
grant update (
  phone, address_line, city, state, postal_code,
  emergency_name, emergency_phone, emergency_relation,
  skills, availability, languages, motivation
) on public.volunteer_applications to authenticated;

-- ---------------------------------------------------------------------------
-- Signatures
-- ---------------------------------------------------------------------------

create table if not exists public.document_signatures (
  id             uuid primary key default gen_random_uuid(),
  version_id     uuid not null references public.legal_document_versions (id),
  user_id        uuid references public.profiles (id) on delete set null,
  application_id uuid references public.volunteer_applications (id) on delete cascade,

  -- Typed name plus intent, which is what ESIGN and the Texas UETA actually
  -- require. A checkbox with no name attached is far weaker evidence.
  signer_name    text not null check (length(btrim(signer_name)) between 1 and 120),
  signer_email   text not null,
  signer_role    text not null check (signer_role in ('volunteer', 'guardian')),
  -- Present when signer_role = 'guardian': who they are signing for.
  minor_name     text,
  relationship   text,

  -- The exact text agreed to. Copied from the version at signing time rather
  -- than joined at read time, so it survives the version row being corrected.
  body_hash      text not null,
  signed_at      timestamptz not null default now(),
  ip_address     inet,
  user_agent     text,

  constraint guardian_names_the_minor
    check (signer_role <> 'guardian' or minor_name is not null)
);

create index if not exists document_signatures_user_idx
  on public.document_signatures (user_id, signed_at desc);

create index if not exists document_signatures_application_idx
  on public.document_signatures (application_id);

alter table public.document_signatures enable row level security;

drop policy if exists "signatures: read own" on public.document_signatures;
create policy "signatures: read own"
  on public.document_signatures for select to authenticated
  using (user_id = auth.uid());

drop policy if exists "signatures: sign own" on public.document_signatures;
create policy "signatures: sign own"
  on public.document_signatures for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists "signatures: admins read" on public.document_signatures;
create policy "signatures: admins read"
  on public.document_signatures for select to authenticated
  using (public.is_admin());

-- Nobody edits or deletes a signature, admins included. An execution record
-- that can be altered after the fact is not evidence of anything.
revoke update, delete on public.document_signatures from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Certificates
-- ---------------------------------------------------------------------------

create table if not exists public.volunteer_certificates (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.profiles (id) on delete cascade,

  -- Printed on the document and encoded in the QR. Unguessable by design:
  -- sequential numbering would let anyone enumerate every certificate the
  -- organisation has ever issued.
  certificate_no text not null unique,

  -- Snapshots. Deliberately not recomputed on read — see the header.
  recipient_name text not null,
  period_start   date not null,
  period_end     date not null,
  total_hours    numeric(6, 2) not null check (total_hours >= 0),
  entry_count    integer not null default 0,
  entries        jsonb not null default '[]'::jsonb,

  issued_by      uuid not null references public.profiles (id),
  issued_by_name text not null,
  issued_by_title text,
  issued_at      timestamptz not null default now(),

  revoked_at     timestamptz,
  revoked_reason text,

  constraint certificate_period_ordered check (period_end >= period_start)
);

create index if not exists volunteer_certificates_user_idx
  on public.volunteer_certificates (user_id, issued_at desc);

alter table public.volunteer_certificates enable row level security;

drop policy if exists "certificates: read own" on public.volunteer_certificates;
create policy "certificates: read own"
  on public.volunteer_certificates for select to authenticated
  using (user_id = auth.uid());

drop policy if exists "certificates: admins manage" on public.volunteer_certificates;
create policy "certificates: admins manage"
  on public.volunteer_certificates for all to authenticated
  using (public.is_admin()) with check (public.is_admin() and issued_by = auth.uid());

-- Issued figures are frozen. Only revocation is possible afterwards, which is
-- how a certificate sent in error is withdrawn without rewriting history.
revoke update on public.volunteer_certificates from authenticated;
grant update (revoked_at, revoked_reason) on public.volunteer_certificates to authenticated;

-- ---------------------------------------------------------------------------
-- Public verification
--
-- A function rather than a table policy. Anonymous callers get exactly these
-- columns for exactly one certificate number they already hold — no listing,
-- no PII, and no way to widen the query.
-- ---------------------------------------------------------------------------

create or replace function public.verify_certificate(p_certificate_no text)
returns table (
  certificate_no  text,
  recipient_name  text,
  total_hours     numeric,
  period_start    date,
  period_end      date,
  issued_at       timestamptz,
  issued_by_name  text,
  issued_by_title text,
  is_valid        boolean,
  revoked_at      timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    c.certificate_no,
    c.recipient_name,
    c.total_hours,
    c.period_start,
    c.period_end,
    c.issued_at,
    c.issued_by_name,
    c.issued_by_title,
    c.revoked_at is null as is_valid,
    c.revoked_at
  from public.volunteer_certificates c
  where upper(btrim(c.certificate_no)) = upper(btrim(p_certificate_no));
$$;

grant execute on function public.verify_certificate(text) to anon, authenticated;

revoke execute on function public.legal_document_versions_set_hash() from anon, authenticated;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260727160000_seed_legal_documents.sql
-- ============================================================

-- Generated by scripts/generate-legal-seed.mjs from legal/*.md. Do not hand-edit —
-- regenerate instead, or this file and the drafts it came from will drift apart.
--
-- Idempotent: upserts by slug/version, safe to paste into the SQL editor twice.
--
-- The English body still carries "Draft — not for use until reviewed by a
-- Texas-licensed attorney" on purpose. It is the guardrail that stops this
-- from being put in front of a real volunteer or a real parent before that
-- review has happened — see legal/README.md. Remove that sentence from the
-- markdown (and regenerate) only once counsel has signed off.

-- ---------------------------------------------------------------------------
-- volunteer-application
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$volunteer-application$doc$, $doc$Volunteer Application$doc$, $doc$Solicitud de Voluntariado$doc$, $doc$application$doc$, true, false, 10)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$volunteer-application$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, '1.0', current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**
>
> This is the field specification for the application form, and the notices
> that must appear on it. The fields map to `public.volunteer_applications`.

---

## Notice shown at the top of the form

> We ask for this information to place you in a role that suits you, to reach
> you about shifts, and to contact someone on your behalf if you are hurt while
> volunteering. **We do not sell it, and we do not share it outside Peace
> Academy of West Texas** except where the law requires.
>
> Applying does not commit you to anything. Nothing is scheduled until you
> choose a shift.

## Fields

### About you

| Field | Required | Notes |
|---|---|---|
| Full legal name | yes | As it should appear on a certificate of service |
| Email | yes | Also the sign-in address |
| Phone | no | |
| Date of birth | yes | Determines whether guardian consent is required. **Not** used for eligibility beyond that |
| Street address, city, state, ZIP | no | Asked because some grant reporting is by county |
| Preferred language | no | English / Spanish / other |

**Minimum age for self-registration is 13.** Someone younger is enrolled by a
parent, who completes the form on their behalf. This keeps the portal clear of
the verifiable-parental-consent obligations that COPPA attaches to collecting
personal information online from a child under 13.

### Emergency contact

| Field | Required |
|---|---|
| Name | yes |
| Phone | yes |
| Relationship to you | no |

Stated on the form: *"We will only use this if you are hurt or taken ill while
volunteering and we cannot reach you."*

### What you would like to do

| Field | Required | Notes |
|---|---|---|
| Areas of interest | no | Multi-select from the six volunteer roles |
| Skills and experience | no | Free text — languages spoken, food handling, first aid, driving, trades |
| Availability | no | Free text or day/time grid |
| Interested in youth programmes | no | Checkbox. **Screening applies before any unsupervised contact with minors — see the note below** |
| Why you would like to volunteer | no | Free text |

### What is deliberately not asked

- **Criminal history.** Not on the general application. Screening, where it is
  required, is a separate step with its own authorisation and its own FCRA
  obligations if a consumer reporting agency is used. Asking everyone on the
  first form is both unnecessary and a legal exposure of its own.
- **Immigration or citizenship status.** Irrelevant to volunteering and not the
  Organization's business.
- **Health conditions.** Only what someone chooses to disclose so their role can
  be made safe. Do not ask for a medical history.
- **Social security number.** Never, for a volunteer.

## Notice shown above the submit button

> Submitting this application does not make you a volunteer. We will review it
> and get in touch. Before your first shift you will be asked to read and sign
> the Volunteer Agreement, the Release and Waiver, and the Code of Conduct.
> Photo consent is separate, and optional.

## After submission

Status moves through `submitted → in_review → approved | declined`. A volunteer
may withdraw at any time (`withdrawn`).

Retention: **to be set by the attorney.** Applications, dates of birth and
emergency contacts should not be kept indefinitely, and nothing in the schema
purges them today.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- volunteer-agreement
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$volunteer-agreement$doc$, $doc$Volunteer Agreement$doc$, $doc$Acuerdo de Voluntariado$doc$, $doc$agreement$doc$, true, false, 20)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$volunteer-agreement$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, '1.0', current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**

This agreement sets out what the Organization asks of its volunteers and what
volunteers can expect in return. It is not an employment contract.

---

## 1. Volunteer status

I am serving as a volunteer. I understand and agree that:

- **I am not an employee** of the Organization, and this agreement creates no
  employment relationship, no contract of employment, and no expectation of
  continued service.
- **I serve without compensation.** I am not entitled to wages, salary, stipend,
  or any other payment for my time, and I am not volunteering in the expectation
  of future paid work.
- I am not covered by the Organization's workers' compensation insurance (if
  any), nor by health, disability or accident insurance provided by it.
- Volunteer work will not displace a paid employee or duplicate work the
  Organization pays someone else to do.

The Organization may reimburse pre-approved out-of-pocket expenses. Any
reimbursement requires a receipt and prior approval, and is a reimbursement of
cost rather than payment for time.

## 2. What the Organization commits to

- To tell me what a role involves before I take it on, and to provide the
  orientation and training that role needs.
- To provide a named supervisor for each activity and a way to reach them.
- To treat me with respect, and to apply its non-discrimination and
  anti-harassment commitments to volunteers as it does to staff.
- To keep the personal information I provide confidential, and to use it only to
  run its volunteer programme.
- To keep an accurate record of the hours I serve, and to provide a certificate
  of service on request.

## 3. What I commit to

- To arrive when I have said I will, and to give as much notice as I can when I
  cannot — a shift left unfilled is usually a service that does not happen.
- To follow the Code of Conduct (`06-code-of-conduct.md`), which I have read.
- To follow the reasonable instructions of my supervisor, and safety rules in
  particular.
- To work within the role I have been given, and to ask before doing anything
  outside it. I will not represent myself as speaking for the Organization, or
  make commitments on its behalf, without written authorisation.
- To report accidents, injuries, near-misses and property damage to my
  supervisor **the same day**.
- Not to volunteer while under the influence of alcohol or of any drug that
  impairs my ability to serve safely.

## 4. Confidentiality

In the course of volunteering I may learn personal information about
programme participants, donors, other volunteers, or families receiving
assistance. **I will not disclose it to anyone outside the Organization, and I
will not use it for any purpose of my own.** This obligation continues after I
stop volunteering. If I am unsure whether something is confidential, I will
treat it as if it is and ask my supervisor.

## 5. Hours and records

Hours are credited by staff after an activity, on the basis of attendance
actually observed. Signing up for a shift is not the same as serving it. I may
view my recorded hours at any time in the volunteer portal, and I will raise any
discrepancy promptly, while it can still be checked.

## 6. Media

Photography and video consent is given separately, in `04-media-consent.md`. It
is optional, and declining it does not affect my ability to volunteer.

## 7. Ending the arrangement

Either of us may end this arrangement at any time, with or without reason and
without notice. The Organization may also suspend or remove me from an activity
immediately where it believes there is a risk to a participant, another
volunteer, or the Organization. Sections 4 (Confidentiality) and any obligation
under `03-release-and-waiver.md` survive.

## 8. Equal opportunity

The Organization welcomes volunteers without regard to race, colour, national
origin, ancestry, religion, sex, sexual orientation, gender identity, age,
disability, veteran status, or any other characteristic protected by law. I may
ask for a reasonable accommodation at any time by writing to paowtx@gmail.com,
and doing so will not count against me.

## 9. General

This agreement is governed by Texas law. It replaces any prior understanding
about my volunteer service. If any part is unenforceable, the rest stands.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- release-and-waiver
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$release-and-waiver$doc$, $doc$Release, Waiver of Liability, and Assumption of Risk$doc$, $doc$Exención de Responsabilidad y Aceptación de Riesgos$doc$, $doc$release$doc$, true, false, 30)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$release-and-waiver$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, '1.0', current_date,
  $doc$**Peace Academy of West Texas** — a Texas non-profit corporation, 3411 Brentwood
Drive, Odessa, Texas 79762 (the "Organization").

> **Draft — not for use until reviewed by a Texas-licensed attorney.** See
> `legal/README.md`. If the signer is under 18, this document is signed by the
> volunteer *and* by a parent or guardian under `05-guardian-consent.md`, and
> the limits described there apply.

**Read this before signing. It affects your legal rights.**

---

## 1. Activities covered

I am volunteering with the Organization. My activities may include, without
limitation: preparing and serving food; setting up, running and dismantling
events indoors and outdoors; lifting and carrying supplies; assembling and
distributing relief packages; greeting and assisting the public; interpreting
and translating; supporting youth and sports programming; and travelling
between sites (together, the "Activities").

## 2. Assumption of risk

I understand that the Activities carry risks that cannot be eliminated, however
carefully the Organization conducts them. These include, without limitation:
slips, trips and falls; cuts, burns and injuries from kitchen equipment and hand
tools; strains and crush injuries from lifting or moving heavy objects; heat
exhaustion, heat stroke, sunburn and dehydration during outdoor events in West
Texas; allergic reactions, including to foods and cleaning products;
communicable illness; injury caused by other volunteers, participants, members
of the public, or animals; property damage or loss; and the risks of travelling
to and from sites, including motor vehicle collisions.

I understand this list is not complete, and that there may be risks not now
foreseeable. **I knowingly and voluntarily accept these risks** and choose to
participate anyway.

## 3. Fitness and medical care

I represent that I am physically able to perform the Activities I take on, and
that I will tell my supervisor about any condition, allergy, or limitation that
could affect my safety or anyone else's. I authorise the Organization to obtain
emergency medical care for me if I am unable to consent, and I accept financial
responsibility for that care. I understand **the Organization does not provide
health, medical, disability or workers' compensation insurance for volunteers**
and that I am responsible for my own coverage.

## 4. Release of claims

> ### ⚠ READ THIS PARAGRAPH CAREFULLY. IT RELEASES CLAIMS FOR THE ORGANIZATION'S OWN NEGLIGENCE.
>
> **IN EXCHANGE FOR BEING PERMITTED TO VOLUNTEER, I RELEASE, WAIVE AND DISCHARGE
> PEACE ACADEMY OF WEST TEXAS, ITS DIRECTORS, OFFICERS, EMPLOYEES, AGENTS,
> VOLUNTEERS AND PROPERTY OWNERS WHOSE PREMISES ARE USED (THE "RELEASED
> PARTIES") FROM ALL LIABILITY, CLAIMS, DEMANDS AND CAUSES OF ACTION FOR ANY
> INJURY, DEATH, ILLNESS, OR LOSS OF OR DAMAGE TO PROPERTY THAT I SUFFER
> ARISING OUT OF THE ACTIVITIES — INCLUDING ANY SUCH INJURY, DEATH, ILLNESS,
> LOSS OR DAMAGE CAUSED IN WHOLE OR IN PART BY THE ORDINARY NEGLIGENCE OF ANY
> OF THE RELEASED PARTIES.**
>
> **I UNDERSTAND THAT I AM GIVING UP SUBSTANTIAL RIGHTS, INCLUDING MY RIGHT TO
> SUE THE RELEASED PARTIES FOR THEIR OWN NEGLIGENCE.**

This release does **not** apply to gross negligence, wilful or wanton
misconduct, intentional wrongdoing, or any liability that Texas law does not
permit to be released.

## 5. Indemnity

I agree to indemnify and hold the Released Parties harmless from any claim
brought by a third party arising out of my own negligent or wrongful act or
omission during the Activities. This does not require me to indemnify a
Released Party against that party's own negligence.

## 6. Statutory protections preserved

Nothing in this document waives or limits any protection available to the
Organization or to volunteers under the Texas Charitable Immunity and Liability
Act (Tex. Civ. Prac. & Rem. Code ch. 84) or the federal Volunteer Protection
Act of 1997 (42 U.S.C. §14501 et seq.).

## 7. General

This document is governed by the laws of the State of Texas, without regard to
conflict-of-laws rules. Venue for any dispute lies in Ector County, Texas. If
any part is held unenforceable, the rest remains in force, and the
unenforceable part is to be given the narrowest reading that is enforceable.
This release binds my heirs, personal representatives and assigns.

I have read this document in full. **I understand it is a release of liability
and a contract, and I sign it freely.** No one has told me it is merely a
formality.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- media-consent
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$media-consent$doc$, $doc$Photo and Media Consent$doc$, $doc$Consentimiento de Fotografía y Medios$doc$, $doc$media_consent$doc$, true, false, 40)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$media-consent$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, '1.0', current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**
>
> **This consent is optional.** Declining it must not affect anyone's ability to
> volunteer or to take part in a programme, and the onboarding flow is built so
> that "no" is a normal outcome rather than a blocked path.

---

## 1. What is being asked

The Organization photographs and films its events — cooking classes, cultural
festivals, relief drives, seminars — and uses the results to show what it does
and to raise support. This form asks whether your image may be included.

## 2. What you are consenting to, if you say yes

Permission for the Organization to record my image, likeness, voice and first
name at its activities, and to reproduce, publish and distribute those
recordings:

- on the PAWTX website and its social media accounts;
- in printed material such as brochures, flyers, newsletters and annual reports;
- in grant applications and reports to funders;
- in local press coverage of PAWTX activities.

This permission is granted worldwide, without a time limit except as described
in section 5, and without payment. I understand the Organization may crop, edit
or caption the material, and I waive any right to inspect or approve a
particular use in advance.

## 3. What is not being asked for

The Organization will **not**:

- publish my surname, address, telephone number or email alongside my image;
- publish my image in a way that suggests I endorse a commercial product, a
  political candidate, or a religious position;
- sell or license my image to a third party for their own advertising;
- publish an image of a minor without the consent recorded under
  `05-guardian-consent.md`.

## 4. Choose one

- ☐ **Yes** — I consent as described above.
- ☐ **Photographs only** — I consent to still photography but not to video or
  audio recording.
- ☐ **No** — I do not consent. Please do not include me in photographs or
  recordings intended for publication.

If you choose "No", tell the person with the camera at an event as well.
Consent recorded here is honoured by staff, but a volunteer photographer at a
crowded festival cannot check a list in the moment.

## 5. Withdrawing consent

I may withdraw this consent at any time by writing to **paowtx@gmail.com**.

**Withdrawal applies going forward.** On withdrawal the Organization will,
within 30 days, stop using my image in new material and remove it from the
website and from social media accounts it controls where it can reasonably be
identified. It **cannot** recall material already printed and distributed, or
copies already shared or reposted by others, and it does not undertake to do
so. Archived material held for the Organization's own records may be retained.

## 6. Minors

Where the person recorded is under 18, this consent has no effect unless a
parent or guardian has signed `05-guardian-consent.md`. **For minors the
default is no.**$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- guardian-consent
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$guardian-consent$doc$, $doc$Parent / Guardian Consent for a Volunteer Under 18$doc$, $doc$Consentimiento de Padre/Tutor para un Voluntario Menor de 18$doc$, $doc$guardian_consent$doc$, true, true, 50)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$guardian-consent$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, '1.0', current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**
>
> **Read this note before adapting the document.** It is deliberately *not*
> drafted as a waiver of the minor's claims. Under *Munoz v. II Jaz Inc.*,
> 863 S.W.2d 207 (Tex. App.—Houston [14th Dist.] 1993), a parent's authority
> over a child does not extend to releasing the child's own cause of action,
> and a clause purporting to do so is very likely unenforceable in Texas.
>
> Adding one would not make the Organization safer. It would add a clause a
> court strikes, and invite the argument that the document as a whole was
> written to overreach. What protects minors here is insurance, supervision
> and screening — not paperwork. See `legal/README.md`.

---

I am the parent or legal guardian of the minor named below (the "Minor"), and I
have the legal authority to make this decision for them.

## 1. Consent to participate

I consent to the Minor volunteering with the Organization and taking part in its
activities, which may include preparing and serving food, setting up and running
indoor and outdoor events, assembling and distributing relief packages,
assisting the public, and supporting youth and sports programming.

I understand the Minor will be supervised by Organization staff or approved
adult volunteers, and I have discussed the Code of Conduct
(`06-code-of-conduct.md`) with them.

## 2. Acknowledgement of risk

I have read the description of risks in the Release and Waiver
(`03-release-and-waiver.md`) and I understand them. They include, among others,
injuries from kitchen equipment and hand tools, lifting injuries, heat illness
during outdoor events in West Texas, allergic reactions, communicable illness,
and injury caused by other people present.

**I accept that these risks exist and I consent to the Minor's participation
with that understanding.**

## 3. Transportation

Please indicate one:

- ☐ The Minor will be brought to and collected from activities by me or by an
  adult I authorise.
- ☐ I authorise the Organization to transport the Minor in a vehicle driven by
  a screened adult volunteer or staff member.
- ☐ I authorise the Minor to travel to and from activities independently.

## 4. Emergency medical authorisation

If the Minor is injured or becomes ill and I cannot be reached in time, I
authorise the Organization to seek emergency medical treatment for them,
including transport by ambulance. I accept financial responsibility for that
treatment. I understand **the Organization does not provide medical or accident
insurance for volunteers.**

- Known allergies, conditions, or medications: `_______________`
- Health insurance carrier and policy number (optional): `_______________`

## 5. Release of my own claims, and indemnity

**This section releases my own claims. It does not release, and does not
purport to release, any claim belonging to the Minor.**

To the extent permitted by Texas law, I release the Organization, its
directors, officers, employees, agents and volunteers from claims **that I
personally** may have arising out of the Minor's participation, including
claims for my own loss of the Minor's services or companionship and for
expenses I incur — **including where such a claim arises in whole or in part
from the ordinary negligence of the Organization.** This does not extend to
gross negligence, wilful or wanton misconduct, or intentional wrongdoing.

I agree to indemnify the Organization against claims brought by a third party
arising from the Minor's own wrongful act.

## 6. Media

Consent to photography and video of the Minor is given separately, in
`04-media-consent.md`, and may be declined without affecting the Minor's ability
to volunteer. **Consent for a minor is off by default and requires this
signature.**

## 7. Communication

The Organization will send scheduling messages to me as well as to the Minor. I
may withdraw this consent at any time by writing to paowtx@gmail.com, which
also withdraws the Minor from future activities.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- code-of-conduct
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$code-of-conduct$doc$, $doc$Volunteer Code of Conduct$doc$, $doc$Código de Conducta del Voluntario$doc$, $doc$code_of_conduct$doc$, true, false, 60)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$code-of-conduct$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, '1.0', current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**
> Section 4 states a legal duty that applies to every volunteer personally.

The Organization brings together people of many cultures, faiths and
backgrounds. That is the work, not a side effect of it. This code exists so that
everyone who walks into a PAWTX event knows what to expect from the people
running it.

---

## 1. Respect

- Treat participants, families, other volunteers and staff with courtesy,
  whatever their race, national origin, religion, language, immigration status,
  sex, sexual orientation, gender identity, age, disability or politics.
- Do not proselytise. Volunteers do not use PAWTX activities to promote a
  religious or political position, or to recruit for any group.
- Ask before you assume. People's names, pronouns, dietary needs and customs are
  theirs to tell you.
- Harassment of any kind — verbal, physical, sexual, or online — ends a
  volunteer's involvement.

## 2. Safety

- Follow your supervisor's safety instructions, and stop and ask if something
  looks unsafe.
- Report every accident, injury, near-miss and instance of property damage to
  your supervisor **the same day**, even where nobody was hurt.
- Do not lift beyond what you can manage safely. Ask for help.
- Outdoor events in West Texas get dangerously hot. Drink water, use shade, and
  tell someone if you or anyone else shows signs of heat illness.
- Do not volunteer while impaired by alcohol or drugs.

## 3. Working with children and vulnerable adults

These are not suggestions. They are the conditions of working with minors.

- **Stay in sight.** Do not be alone with a child who is not your own where you
  cannot be observed. Two adults, or a place others can see, always.
- **No private contact.** Do not contact a minor participant privately by phone,
  text, social media or messaging app. Communication goes through the
  Organization or the parent.
- **No transport alone**, and none at all without written parental
  authorisation.
- **No photographs on personal devices**, and none published anywhere without
  the consent recorded under `04-media-consent.md`.
- **No physical discipline**, and no physical contact beyond what is ordinary,
  brief and in view of others.
- **No gifts** to an individual child outside a programme.

## 4. Reporting suspected abuse — this is the law, and it is personal to you

**Texas Family Code §261.101 requires any person who suspects that a child has
been abused or neglected to report it within 48 hours. This duty is yours
personally. It cannot be satisfied by telling a supervisor and leaving it
there, and it is not limited to professionals.**

- Texas Abuse Hotline: **1-800-252-5400**, or <https://www.txabusehotline.org>.
- Where a child is in immediate danger, call **911** first.
- Also tell the Organization's designated contact so it can act — but **the
  report to the state is yours to make**, and telling the Organization does not
  discharge it.
- Do not investigate. Do not interview the child. Do not confront the person
  suspected. Write down what you saw and heard, in the words used, as soon as
  you can.
- Failing to report is a criminal offence in Texas.

## 5. Confidentiality

What you learn about a participant, a family receiving assistance, a donor or
another volunteer stays inside the Organization. Do not repeat it, and do not
post about it. This continues after you stop volunteering. Where you are unsure,
treat it as confidential and ask.

## 6. Representing the Organization

- Do not speak to the press on the Organization's behalf. Refer enquiries to
  staff.
- Do not post on social media as though you speak for PAWTX. Sharing what you
  did as a volunteer is welcome; speaking for the Organization is not.
- Do not sign anything, order anything or make a commitment in the
  Organization's name without written authorisation.

## 7. Money and property

- Do not accept cash donations personally. Direct donors to the Organization.
- Use PAWTX property and supplies for PAWTX purposes only.
- Declare any conflict of interest — a family business bidding for work, for
  example — to your supervisor before it becomes a problem.

## 8. If something goes wrong

Raise it with your supervisor. If the concern is about your supervisor, or you
would rather not go to them, write to **paowtx@gmail.com**.

Nobody will be penalised for raising a concern honestly and in good faith. The
Organization will not retaliate against a volunteer for making a report,
including a report under section 4.

## 9. Consequences

Breach of this code may lead to a conversation, to removal from an activity, or
to the end of the volunteer relationship — the response fits what happened.
Conduct that puts a child or vulnerable adult at risk, and harassment, end the
relationship immediately and may be reported to the authorities.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260727170000_fix_application_review_grant.sql
-- ============================================================

-- Fix: admins could not actually review an application.
--
-- The previous migration revoked table-wide UPDATE on volunteer_applications
-- and granted back only the columns an applicant edits about themselves
-- (phone, address, emergency contact, and so on) — modelled on the same
-- pattern used for profiles.role and shifts.spots_filled. But those two
-- precedents are cases where NO ONE should touch the column through the app,
-- admins included. This is not that case: the "applications: admins manage"
-- row policy exists specifically so an admin CAN set status, reviewed_by,
-- reviewed_at and review_note.
--
-- Column GRANTs and row-level policies are separate gates, and both must
-- pass. There is no separate Postgres role for "admin" — an admin connects
-- as `authenticated` exactly like an applicant, distinguished only by the
-- `is_admin()` check inside the row policy. Leaving the review columns out
-- of the GRANT blocked the operation for the whole `authenticated` role
-- before the row policy was ever consulted, which silently disabled review
-- for every admin, not just for applicants.
--
-- This is safe to add back: a non-admin attempting the same UPDATE still
-- matches zero rows under the "admins manage" USING clause (their only
-- other policies are "read own", for SELECT, and "submit own", for INSERT),
-- so widening the column grant does not widen who can act — only whether an
-- admin who already clears the row policy is also allowed to touch the
-- column.

grant update (status, reviewed_by, reviewed_at, review_note)
  on public.volunteer_applications to authenticated;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260727180000_document_signature_choice.sql
-- ============================================================

-- Add somewhere to record a signer's actual choice, not just that they signed.
--
-- Every document but one is a plain "read it, agree, sign" — a signature row
-- proves the whole story. 04-media-consent.md is not: it offers three
-- outcomes (full consent, photographs only, or decline), and declining is
-- meant to be a completely normal, unpenalised choice — not something the
-- signing flow can only represent as "no row exists". Without a place to
-- store which of the three was picked, a signature on this document would
-- prove someone read it and nothing about what they decided.
--
-- Nullable and unused by the other five documents, where the choice really
-- is binary and the existence of the row already says "agreed".

alter table public.document_signatures
  add column if not exists choice text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.document_signatures'::regclass
       and conname = 'document_signatures_choice_check'
  ) then
    alter table public.document_signatures
      add constraint document_signatures_choice_check
      check (choice in ('yes', 'photos_only', 'no'));
  end if;
end $$;

comment on column public.document_signatures.choice is
  'Only meaningful for a signature on the media-consent document. Null for every other document — the row existing is the whole answer there.';

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260728005049_seed_legal_documents.sql
-- ============================================================

-- Generated by scripts/generate-legal-seed.mjs from legal/*.md. Do not hand-edit —
-- regenerate instead, or this file and the drafts it came from will drift apart.
--
-- Idempotent: safe to paste into the SQL editor twice. NOT idempotent across a
-- version bump being re-run with yet another text change under the same version
-- string — bump the version in this script again first. Real volunteers/guardians
-- may already have signed the version being superseded here, and their
-- document_signatures.body_hash is a snapshot of exactly what they saw: this
-- migration retires the old version (is_current = false, left untouched otherwise)
-- and inserts the new text as a new version row, rather than overwriting the old
-- version's body_md in place. Overwriting in place would silently rewrite, under
-- an already-signed version_id, the text a past signer's hash was computed
-- against — exactly what the hash exists to prevent. Past signers keep reading
-- their own version via the "document_versions: read own signed" policy.
--
-- The English body still carries "Draft — not for use until reviewed by a
-- Texas-licensed attorney" on purpose. It is the guardrail that stops this
-- from being put in front of a real volunteer or a real parent before that
-- review has happened — see legal/README.md. Remove that sentence from the
-- markdown (and regenerate) only once counsel has signed off.

-- ---------------------------------------------------------------------------
-- volunteer-application  (version 1.0)
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$volunteer-application$doc$, $doc$Volunteer Application$doc$, $doc$Solicitud de Voluntariado$doc$, $doc$application$doc$, true, false, 10)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$volunteer-application$doc$
)
update public.legal_document_versions set is_current = false
where document_id = (select id from doc)
  and version <> $doc$1.0$doc$
  and is_current;

with doc as (
  select id from public.legal_documents where slug = $doc$volunteer-application$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, $doc$1.0$doc$, current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**
>
> This is the field specification for the application form, and the notices
> that must appear on it. The fields map to `public.volunteer_applications`.

---

## Notice shown at the top of the form

> We ask for this information to place you in a role that suits you, to reach
> you about shifts, and to contact someone on your behalf if you are hurt while
> volunteering. **We do not sell it, and we do not share it outside Peace
> Academy of West Texas** except where the law requires.
>
> Applying does not commit you to anything. Nothing is scheduled until you
> choose a shift.

## Fields

### About you

| Field | Required | Notes |
|---|---|---|
| Full legal name | yes | As it should appear on a certificate of service |
| Email | yes | Also the sign-in address |
| Phone | no | |
| Date of birth | yes | Determines whether guardian consent is required. **Not** used for eligibility beyond that |
| Street address, city, state, ZIP | no | Asked because some grant reporting is by county |
| Preferred language | no | English / Spanish / other |

**Minimum age for self-registration is 13.** Someone younger is enrolled by a
parent, who completes the form on their behalf. This keeps the portal clear of
the verifiable-parental-consent obligations that COPPA attaches to collecting
personal information online from a child under 13.

### Emergency contact

| Field | Required |
|---|---|
| Name | yes |
| Phone | yes |
| Relationship to you | no |

Stated on the form: *"We will only use this if you are hurt or taken ill while
volunteering and we cannot reach you."*

### What you would like to do

| Field | Required | Notes |
|---|---|---|
| Areas of interest | no | Multi-select from the six volunteer roles |
| Skills and experience | no | Free text — languages spoken, food handling, first aid, driving, trades |
| Availability | no | Free text or day/time grid |
| Interested in youth programmes | no | Checkbox. **Screening applies before any unsupervised contact with minors — see the note below** |
| Why you would like to volunteer | no | Free text |

### What is deliberately not asked

- **Criminal history.** Not on the general application. Screening, where it is
  required, is a separate step with its own authorisation and its own FCRA
  obligations if a consumer reporting agency is used. Asking everyone on the
  first form is both unnecessary and a legal exposure of its own.
- **Immigration or citizenship status.** Irrelevant to volunteering and not the
  Organization's business.
- **Health conditions.** Only what someone chooses to disclose so their role can
  be made safe. Do not ask for a medical history.
- **Social security number.** Never, for a volunteer.

## Notice shown above the submit button

> Submitting this application does not make you a volunteer. We will review it
> and get in touch. Before your first shift you will be asked to read and sign
> the Volunteer Agreement, the Release and Waiver, and the Code of Conduct.
> Photo consent is separate, and optional.

## After submission

Status moves through `submitted → in_review → approved | declined`. A volunteer
may withdraw at any time (`withdrawn`).

Retention: **to be set by the attorney.** Applications, dates of birth and
emergency contacts should not be kept indefinitely, and nothing in the schema
purges them today.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- volunteer-agreement  (version 1.1)
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$volunteer-agreement$doc$, $doc$Volunteer Agreement$doc$, $doc$Acuerdo de Voluntariado$doc$, $doc$agreement$doc$, true, false, 20)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$volunteer-agreement$doc$
)
update public.legal_document_versions set is_current = false
where document_id = (select id from doc)
  and version <> $doc$1.1$doc$
  and is_current;

with doc as (
  select id from public.legal_documents where slug = $doc$volunteer-agreement$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, $doc$1.1$doc$, current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**

This agreement sets out what the Organization asks of its volunteers and what
volunteers can expect in return. It is not an employment contract.

---

## 1. Volunteer status

I am serving as a volunteer. I understand and agree that:

- **I am not an employee** of the Organization, and this agreement creates no
  employment relationship, no contract of employment, and no expectation of
  continued service.
- **I serve without compensation.** I am not entitled to wages, salary, stipend,
  or any other payment for my time, and I am not volunteering in the expectation
  of future paid work.
- I am not covered by the Organization's workers' compensation insurance (if
  any), nor by health, disability or accident insurance provided by it.
- Volunteer work will not displace a paid employee or duplicate work the
  Organization pays someone else to do.

The Organization may reimburse pre-approved out-of-pocket expenses. Any
reimbursement requires a receipt and prior approval, and is a reimbursement of
cost rather than payment for time.

## 2. What the Organization commits to

- To tell me what a role involves before I take it on, and to provide the
  orientation and training that role needs.
- To provide a named supervisor for each activity and a way to reach them.
- To treat me with respect, and to apply its non-discrimination and
  anti-harassment commitments to volunteers as it does to staff.
- To keep the personal information I provide confidential, and to use it only to
  run its volunteer programme.
- To keep an accurate record of the hours I serve, and to provide a certificate
  of service on request.

## 3. What I commit to

- To arrive when I have said I will, and to give as much notice as I can when I
  cannot — a shift left unfilled is usually a service that does not happen.
- To follow the Code of Conduct, which I have read.
- To follow the reasonable instructions of my supervisor, and safety rules in
  particular.
- To work within the role I have been given, and to ask before doing anything
  outside it. I will not represent myself as speaking for the Organization, or
  make commitments on its behalf, without written authorisation.
- To report accidents, injuries, near-misses and property damage to my
  supervisor **the same day**.
- Not to volunteer while under the influence of alcohol or of any drug that
  impairs my ability to serve safely.

## 4. Confidentiality

In the course of volunteering I may learn personal information about
programme participants, donors, other volunteers, or families receiving
assistance. **I will not disclose it to anyone outside the Organization, and I
will not use it for any purpose of my own.** This obligation continues after I
stop volunteering. If I am unsure whether something is confidential, I will
treat it as if it is and ask my supervisor.

## 5. Hours and records

Hours are credited by staff after an activity, on the basis of attendance
actually observed. Signing up for a shift is not the same as serving it. I may
view my recorded hours at any time in the volunteer portal, and I will raise any
discrepancy promptly, while it can still be checked.

## 6. Media

Photography and video consent is given separately, in the Photo and Media
Consent document. It is optional, and declining it does not affect my ability
to volunteer.

## 7. Ending the arrangement

Either of us may end this arrangement at any time, with or without reason and
without notice. The Organization may also suspend or remove me from an activity
immediately where it believes there is a risk to a participant, another
volunteer, or the Organization. Sections 4 (Confidentiality) and any obligation
under the Release, Waiver of Liability, and Assumption of Risk survive.

## 8. Equal opportunity

The Organization welcomes volunteers without regard to race, colour, national
origin, ancestry, religion, sex, sexual orientation, gender identity, age,
disability, veteran status, or any other characteristic protected by law. I may
ask for a reasonable accommodation at any time by writing to paowtx@gmail.com,
and doing so will not count against me.

## 9. General

This agreement is governed by Texas law. It replaces any prior understanding
about my volunteer service. If any part is unenforceable, the rest stands.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- release-and-waiver  (version 1.1)
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$release-and-waiver$doc$, $doc$Release, Waiver of Liability, and Assumption of Risk$doc$, $doc$Exención de Responsabilidad y Aceptación de Riesgos$doc$, $doc$release$doc$, true, false, 30)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$release-and-waiver$doc$
)
update public.legal_document_versions set is_current = false
where document_id = (select id from doc)
  and version <> $doc$1.1$doc$
  and is_current;

with doc as (
  select id from public.legal_documents where slug = $doc$release-and-waiver$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, $doc$1.1$doc$, current_date,
  $doc$**Peace Academy of West Texas** — a Texas non-profit corporation, 3411 Brentwood
Drive, Odessa, Texas 79762 (the "Organization").

> **Draft — not for use until reviewed by a Texas-licensed attorney.** If the
> signer is under 18, this document is signed by the volunteer *and* by a
> parent or guardian under the Parent/Guardian Consent document, and the
> limits described there apply.

**Read this before signing. It affects your legal rights.**

---

## 1. Activities covered

I am volunteering with the Organization. My activities may include, without
limitation: preparing and serving food; setting up, running and dismantling
events indoors and outdoors; lifting and carrying supplies; assembling and
distributing relief packages; greeting and assisting the public; interpreting
and translating; supporting youth and sports programming; and travelling
between sites (together, the "Activities").

## 2. Assumption of risk

I understand that the Activities carry risks that cannot be eliminated, however
carefully the Organization conducts them. These include, without limitation:
slips, trips and falls; cuts, burns and injuries from kitchen equipment and hand
tools; strains and crush injuries from lifting or moving heavy objects; heat
exhaustion, heat stroke, sunburn and dehydration during outdoor events in West
Texas; allergic reactions, including to foods and cleaning products;
communicable illness; injury caused by other volunteers, participants, members
of the public, or animals; property damage or loss; and the risks of travelling
to and from sites, including motor vehicle collisions.

I understand this list is not complete, and that there may be risks not now
foreseeable. **I knowingly and voluntarily accept these risks** and choose to
participate anyway.

## 3. Fitness and medical care

I represent that I am physically able to perform the Activities I take on, and
that I will tell my supervisor about any condition, allergy, or limitation that
could affect my safety or anyone else's. I authorise the Organization to obtain
emergency medical care for me if I am unable to consent, and I accept financial
responsibility for that care. I understand **the Organization does not provide
health, medical, disability or workers' compensation insurance for volunteers**
and that I am responsible for my own coverage.

## 4. Release of claims

> ### ⚠ READ THIS PARAGRAPH CAREFULLY. IT RELEASES CLAIMS FOR THE ORGANIZATION'S OWN NEGLIGENCE.
>
> **IN EXCHANGE FOR BEING PERMITTED TO VOLUNTEER, I RELEASE, WAIVE AND DISCHARGE
> PEACE ACADEMY OF WEST TEXAS, ITS DIRECTORS, OFFICERS, EMPLOYEES, AGENTS,
> VOLUNTEERS AND PROPERTY OWNERS WHOSE PREMISES ARE USED (THE "RELEASED
> PARTIES") FROM ALL LIABILITY, CLAIMS, DEMANDS AND CAUSES OF ACTION FOR ANY
> INJURY, DEATH, ILLNESS, OR LOSS OF OR DAMAGE TO PROPERTY THAT I SUFFER
> ARISING OUT OF THE ACTIVITIES — INCLUDING ANY SUCH INJURY, DEATH, ILLNESS,
> LOSS OR DAMAGE CAUSED IN WHOLE OR IN PART BY THE ORDINARY NEGLIGENCE OF ANY
> OF THE RELEASED PARTIES.**
>
> **I UNDERSTAND THAT I AM GIVING UP SUBSTANTIAL RIGHTS, INCLUDING MY RIGHT TO
> SUE THE RELEASED PARTIES FOR THEIR OWN NEGLIGENCE.**

This release does **not** apply to gross negligence, wilful or wanton
misconduct, intentional wrongdoing, or any liability that Texas law does not
permit to be released.

## 5. Indemnity

I agree to indemnify and hold the Released Parties harmless from any claim
brought by a third party arising out of my own negligent or wrongful act or
omission during the Activities. This does not require me to indemnify a
Released Party against that party's own negligence.

## 6. Statutory protections preserved

Nothing in this document waives or limits any protection available to the
Organization or to volunteers under the Texas Charitable Immunity and Liability
Act (Tex. Civ. Prac. & Rem. Code ch. 84) or the federal Volunteer Protection
Act of 1997 (42 U.S.C. §14501 et seq.).

## 7. General

This document is governed by the laws of the State of Texas, without regard to
conflict-of-laws rules. Venue for any dispute lies in Ector County, Texas. If
any part is held unenforceable, the rest remains in force, and the
unenforceable part is to be given the narrowest reading that is enforceable.
This release binds my heirs, personal representatives and assigns.

I have read this document in full. **I understand it is a release of liability
and a contract, and I sign it freely.** No one has told me it is merely a
formality.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- media-consent  (version 1.1)
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$media-consent$doc$, $doc$Photo and Media Consent$doc$, $doc$Consentimiento de Fotografía y Medios$doc$, $doc$media_consent$doc$, true, false, 40)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$media-consent$doc$
)
update public.legal_document_versions set is_current = false
where document_id = (select id from doc)
  and version <> $doc$1.1$doc$
  and is_current;

with doc as (
  select id from public.legal_documents where slug = $doc$media-consent$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, $doc$1.1$doc$, current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**
>
> **This consent is optional.** Declining it must not affect anyone's ability to
> volunteer or to take part in a programme, and the onboarding flow is built so
> that "no" is a normal outcome rather than a blocked path.

---

## 1. What is being asked

The Organization photographs and films its events — cooking classes, cultural
festivals, relief drives, seminars — and uses the results to show what it does
and to raise support. This form asks whether your image may be included.

## 2. What you are consenting to, if you say yes

Permission for the Organization to record my image, likeness, voice and first
name at its activities, and to reproduce, publish and distribute those
recordings:

- on the PAWTX website and its social media accounts;
- in printed material such as brochures, flyers, newsletters and annual reports;
- in grant applications and reports to funders;
- in local press coverage of PAWTX activities.

This permission is granted worldwide, without a time limit except as described
in section 5, and without payment. I understand the Organization may crop, edit
or caption the material, and I waive any right to inspect or approve a
particular use in advance.

## 3. What is not being asked for

The Organization will **not**:

- publish my surname, address, telephone number or email alongside my image;
- publish my image in a way that suggests I endorse a commercial product, a
  political candidate, or a religious position;
- sell or license my image to a third party for their own advertising;
- publish an image of a minor without the consent recorded under the
  Parent/Guardian Consent document.

## 4. Choose one

- ☐ **Yes** — I consent as described above.
- ☐ **Photographs only** — I consent to still photography but not to video or
  audio recording.
- ☐ **No** — I do not consent. Please do not include me in photographs or
  recordings intended for publication.

If you choose "No", tell the person with the camera at an event as well.
Consent recorded here is honoured by staff, but a volunteer photographer at a
crowded festival cannot check a list in the moment.

## 5. Withdrawing consent

I may withdraw this consent at any time by writing to **paowtx@gmail.com**.

**Withdrawal applies going forward.** On withdrawal the Organization will,
within 30 days, stop using my image in new material and remove it from the
website and from social media accounts it controls where it can reasonably be
identified. It **cannot** recall material already printed and distributed, or
copies already shared or reposted by others, and it does not undertake to do
so. Archived material held for the Organization's own records may be retained.

## 6. Minors

Where the person recorded is under 18, this consent has no effect unless a
parent or guardian has signed the Parent/Guardian Consent document. **For
minors the default is no.**$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- guardian-consent  (version 1.1)
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$guardian-consent$doc$, $doc$Parent / Guardian Consent for a Volunteer Under 18$doc$, $doc$Consentimiento de Padre/Tutor para un Voluntario Menor de 18$doc$, $doc$guardian_consent$doc$, true, true, 50)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$guardian-consent$doc$
)
update public.legal_document_versions set is_current = false
where document_id = (select id from doc)
  and version <> $doc$1.1$doc$
  and is_current;

with doc as (
  select id from public.legal_documents where slug = $doc$guardian-consent$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, $doc$1.1$doc$, current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**
>
> **Read this note before adapting the document.** It is deliberately *not*
> drafted as a waiver of the minor's claims. Under *Munoz v. II Jaz Inc.*,
> 863 S.W.2d 207 (Tex. App.—Houston [14th Dist.] 1993), a parent's authority
> over a child does not extend to releasing the child's own cause of action,
> and a clause purporting to do so is very likely unenforceable in Texas.
>
> Adding one would not make the Organization safer. It would add a clause a
> court strikes, and invite the argument that the document as a whole was
> written to overreach. What protects minors here is insurance, supervision
> and screening — not paperwork.

---

I am the parent or legal guardian of the minor named below (the "Minor"), and I
have the legal authority to make this decision for them.

## 1. Consent to participate

I consent to the Minor volunteering with the Organization and taking part in its
activities, which may include preparing and serving food, setting up and running
indoor and outdoor events, assembling and distributing relief packages,
assisting the public, and supporting youth and sports programming.

I understand the Minor will be supervised by Organization staff or approved
adult volunteers, and I have discussed the Code of Conduct with them.

## 2. Acknowledgement of risk

I have read the description of risks in the Release and Waiver and I
understand them. They include, among others,
injuries from kitchen equipment and hand tools, lifting injuries, heat illness
during outdoor events in West Texas, allergic reactions, communicable illness,
and injury caused by other people present.

**I accept that these risks exist and I consent to the Minor's participation
with that understanding.**

## 3. Transportation

Please indicate one:

- ☐ The Minor will be brought to and collected from activities by me or by an
  adult I authorise.
- ☐ I authorise the Organization to transport the Minor in a vehicle driven by
  a screened adult volunteer or staff member.
- ☐ I authorise the Minor to travel to and from activities independently.

## 4. Emergency medical authorisation

If the Minor is injured or becomes ill and I cannot be reached in time, I
authorise the Organization to seek emergency medical treatment for them,
including transport by ambulance. I accept financial responsibility for that
treatment. I understand **the Organization does not provide medical or accident
insurance for volunteers.**

- Known allergies, conditions, or medications: `_______________`
- Health insurance carrier and policy number (optional): `_______________`

## 5. Release of my own claims, and indemnity

**This section releases my own claims. It does not release, and does not
purport to release, any claim belonging to the Minor.**

To the extent permitted by Texas law, I release the Organization, its
directors, officers, employees, agents and volunteers from claims **that I
personally** may have arising out of the Minor's participation, including
claims for my own loss of the Minor's services or companionship and for
expenses I incur — **including where such a claim arises in whole or in part
from the ordinary negligence of the Organization.** This does not extend to
gross negligence, wilful or wanton misconduct, or intentional wrongdoing.

I agree to indemnify the Organization against claims brought by a third party
arising from the Minor's own wrongful act.

## 6. Media

Consent to photography and video of the Minor is given separately, in the
Photo and Media Consent document, and may be declined without affecting the
Minor's ability to volunteer. **Consent for a minor is off by default and
requires this signature.**

## 7. Communication

The Organization will send scheduling messages to me as well as to the Minor. I
may withdraw this consent at any time by writing to paowtx@gmail.com, which
also withdraws the Minor from future activities.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ---------------------------------------------------------------------------
-- code-of-conduct  (version 1.1)
-- ---------------------------------------------------------------------------

insert into public.legal_documents (slug, title, title_es, kind, required, minors_only, sort_order)
values ($doc$code-of-conduct$doc$, $doc$Volunteer Code of Conduct$doc$, $doc$Código de Conducta del Voluntario$doc$, $doc$code_of_conduct$doc$, true, false, 60)
on conflict (slug) do update set
  title = excluded.title, title_es = excluded.title_es, kind = excluded.kind,
  minors_only = excluded.minors_only, sort_order = excluded.sort_order;

with doc as (
  select id from public.legal_documents where slug = $doc$code-of-conduct$doc$
)
update public.legal_document_versions set is_current = false
where document_id = (select id from doc)
  and version <> $doc$1.1$doc$
  and is_current;

with doc as (
  select id from public.legal_documents where slug = $doc$code-of-conduct$doc$
)
insert into public.legal_document_versions (document_id, version, effective_from, body_md, body_md_es, is_current)
select doc.id, $doc$1.1$doc$, current_date,
  $doc$**Peace Academy of West Texas** — 3411 Brentwood Drive, Odessa, Texas 79762.

> **Draft — not for use until reviewed by a Texas-licensed attorney.**
> Section 4 states a legal duty that applies to every volunteer personally.

The Organization brings together people of many cultures, faiths and
backgrounds. That is the work, not a side effect of it. This code exists so that
everyone who walks into a PAWTX event knows what to expect from the people
running it.

---

## 1. Respect

- Treat participants, families, other volunteers and staff with courtesy,
  whatever their race, national origin, religion, language, immigration status,
  sex, sexual orientation, gender identity, age, disability or politics.
- Do not proselytise. Volunteers do not use PAWTX activities to promote a
  religious or political position, or to recruit for any group.
- Ask before you assume. People's names, pronouns, dietary needs and customs are
  theirs to tell you.
- Harassment of any kind — verbal, physical, sexual, or online — ends a
  volunteer's involvement.

## 2. Safety

- Follow your supervisor's safety instructions, and stop and ask if something
  looks unsafe.
- Report every accident, injury, near-miss and instance of property damage to
  your supervisor **the same day**, even where nobody was hurt.
- Do not lift beyond what you can manage safely. Ask for help.
- Outdoor events in West Texas get dangerously hot. Drink water, use shade, and
  tell someone if you or anyone else shows signs of heat illness.
- Do not volunteer while impaired by alcohol or drugs.

## 3. Working with children and vulnerable adults

These are not suggestions. They are the conditions of working with minors.

- **Stay in sight.** Do not be alone with a child who is not your own where you
  cannot be observed. Two adults, or a place others can see, always.
- **No private contact.** Do not contact a minor participant privately by phone,
  text, social media or messaging app. Communication goes through the
  Organization or the parent.
- **No transport alone**, and none at all without written parental
  authorisation.
- **No photographs on personal devices**, and none published anywhere without
  the consent recorded under the Photo and Media Consent document.
- **No physical discipline**, and no physical contact beyond what is ordinary,
  brief and in view of others.
- **No gifts** to an individual child outside a programme.

## 4. Reporting suspected abuse — this is the law, and it is personal to you

**Texas Family Code §261.101 requires any person who suspects that a child has
been abused or neglected to report it within 48 hours. This duty is yours
personally. It cannot be satisfied by telling a supervisor and leaving it
there, and it is not limited to professionals.**

- Texas Abuse Hotline: **1-800-252-5400**, or <https://www.txabusehotline.org>.
- Where a child is in immediate danger, call **911** first.
- Also tell the Organization's designated contact so it can act — but **the
  report to the state is yours to make**, and telling the Organization does not
  discharge it.
- Do not investigate. Do not interview the child. Do not confront the person
  suspected. Write down what you saw and heard, in the words used, as soon as
  you can.
- Failing to report is a criminal offence in Texas.

## 5. Confidentiality

What you learn about a participant, a family receiving assistance, a donor or
another volunteer stays inside the Organization. Do not repeat it, and do not
post about it. This continues after you stop volunteering. Where you are unsure,
treat it as confidential and ask.

## 6. Representing the Organization

- Do not speak to the press on the Organization's behalf. Refer enquiries to
  staff.
- Do not post on social media as though you speak for PAWTX. Sharing what you
  did as a volunteer is welcome; speaking for the Organization is not.
- Do not sign anything, order anything or make a commitment in the
  Organization's name without written authorisation.

## 7. Money and property

- Do not accept cash donations personally. Direct donors to the Organization.
- Use PAWTX property and supplies for PAWTX purposes only.
- Declare any conflict of interest — a family business bidding for work, for
  example — to your supervisor before it becomes a problem.

## 8. If something goes wrong

Raise it with your supervisor. If the concern is about your supervisor, or you
would rather not go to them, write to **paowtx@gmail.com**.

Nobody will be penalised for raising a concern honestly and in good faith. The
Organization will not retaliate against a volunteer for making a report,
including a report under section 4.

## 9. Consequences

Breach of this code may lead to a conversation, to removal from an activity, or
to the end of the volunteer relationship — the response fits what happened.
Conduct that puts a child or vulnerable adult at risk, and harassment, end the
relationship immediately and may be reported to the authorities.$doc$,
  $doc$[Spanish translation pending attorney-reviewed English text. Contact paowtx@gmail.com for this document in Spanish.]$doc$,
  true
from doc
on conflict (document_id, version) do update set
  body_md = excluded.body_md, body_md_es = excluded.body_md_es, is_current = true;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260728100000_read_own_signed_version.sql
-- ============================================================

-- Let a signer read the exact version they signed, even after it stops
-- being current.
--
-- "document_versions: public read current" only allows a non-admin to read a
-- version where is_current is true. That is fine for someone about to sign
-- the document today, but it quietly breaks the other half of why versions
-- are hashed and kept at all: if the document is ever revised, every
-- volunteer who signed the OLD wording would lose the ability to read the
-- text they actually agreed to, the moment a new version is published. The
-- signature row and its body_hash would still prove what they signed, but
-- nobody could show it to them on screen.
--
-- This policy is additive (RLS OR-combines matching policies), so it changes
-- nothing about who can currently read the live text of a document — it only
-- ever widens access to a version this specific user has a document_signatures
-- row pointing at.

drop policy if exists "document_versions: read own signed" on public.legal_document_versions;

create policy "document_versions: read own signed"
  on public.legal_document_versions for select
  to authenticated
  using (
    exists (
      select 1 from public.document_signatures
       where document_signatures.version_id = legal_document_versions.id
         and document_signatures.user_id = auth.uid()
    )
  );

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260728120000_rsvp_media_consent.sql
-- ============================================================

-- Ask event attendees for photo/video consent at RSVP time, per event.
--
-- Volunteers already answer this when they sign 04-media-consent.md during
-- onboarding (document_signatures.choice). Attendees never signed anything,
-- so photographing a community dinner and posting it left the org with no
-- record of who had objected. This puts the same three-way question on the
-- RSVP form — but only for the events an admin turns it on for, since a
-- relief-drive signup does not need it.
--
-- The vocabulary deliberately matches document_signatures.choice
-- ('yes' | 'photos_only' | 'no') so the two sources can be read together
-- without translating between them.

alter table public.events
  add column if not exists collect_media_consent boolean not null default false;

comment on column public.events.collect_media_consent is
  'When true, create_rsvp() requires a media_consent answer. Off by default: turning it on is an explicit editorial decision per event.';

-- UPDATE on events is granted column by column (the table-wide grant is revoked
-- so that reserved_spots stays out of an admin's reach). A new column is not
-- covered by that earlier list, so without this the admin panel could create an
-- event with the toggle on but never change it afterwards.
grant update (collect_media_consent) on public.events to authenticated;

alter table public.rsvps
  add column if not exists media_consent text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.rsvps'::regclass
       and conname = 'rsvps_media_consent_check'
  ) then
    alter table public.rsvps
      add constraint rsvps_media_consent_check
      check (media_consent is null or media_consent in ('yes', 'photos_only', 'no'));
  end if;
end $$;

comment on column public.rsvps.media_consent is
  'Photo/video permission given at RSVP. Null means the question was never asked (the event had collect_media_consent off, or the row predates this column) — which is not the same as a "no" and must not be read as consent either.';

-- ---------------------------------------------------------------------------
-- create_rsvp gains the answer.
--
-- Dropped and recreated rather than overloaded: leaving the 6-argument version
-- in place would make an unqualified call ambiguous, and PostgREST resolves by
-- argument name, so both would be reachable.
-- ---------------------------------------------------------------------------

drop function if exists public.create_rsvp(uuid, text, text, text, integer, numeric);

create function public.create_rsvp(
  p_event_id          uuid,
  p_full_name         text,
  p_email             text,
  p_phone             text default null,
  p_guest_count       integer default 0,
  p_optional_donation numeric default 0,
  p_media_consent     text default null
)
returns public.rsvps
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event public.events;
  v_seats integer;
  v_rsvp  public.rsvps;
  v_consent text;
begin
  if p_guest_count is null or p_guest_count < 0 or p_guest_count > 10 then
    raise exception 'invalid_guest_count' using errcode = 'PA004';
  end if;

  v_consent := nullif(btrim(coalesce(p_media_consent, '')), '');

  if v_consent is not null and v_consent not in ('yes', 'photos_only', 'no') then
    raise exception 'invalid_media_consent' using errcode = 'PA005';
  end if;

  -- Locks the row for the rest of the transaction; a concurrent create_rsvp
  -- for the same event blocks here and re-reads the updated count.
  select * into v_event
    from public.events
   where id = p_event_id and published
   for update;

  if not found then
    raise exception 'event_not_found' using errcode = 'PA003';
  end if;

  -- Enforced here rather than in the browser: the form is the polite ask, but
  -- anyone can call this RPC directly, and a booking with no recorded answer
  -- is exactly what this feature exists to prevent.
  if v_event.collect_media_consent and v_consent is null then
    raise exception 'media_consent_required' using errcode = 'PA005';
  end if;

  -- Ignore an answer the event never asked for, so a stale client cannot
  -- write a consent value that no one was actually shown the terms for.
  if not v_event.collect_media_consent then
    v_consent := null;
  end if;

  -- The attendee occupies a seat too, hence +1.
  v_seats := p_guest_count + 1;

  if v_event.reserved_spots + v_seats > v_event.total_spots then
    raise exception 'event_full' using errcode = 'PA001';
  end if;

  begin
    insert into public.rsvps (event_id, full_name, email, phone, guest_count, optional_donation, media_consent)
    values (
      p_event_id,
      btrim(p_full_name),
      lower(btrim(p_email)),
      nullif(btrim(coalesce(p_phone, '')), ''),
      p_guest_count,
      coalesce(p_optional_donation, 0),
      v_consent
    )
    returning * into v_rsvp;
  exception when unique_violation then
    raise exception 'already_registered' using errcode = 'PA002';
  end;

  update public.events
     set reserved_spots = reserved_spots + v_seats
   where id = p_event_id;

  return v_rsvp;
end;
$$;

-- Anonymous visitors must be able to RSVP; that is the whole point.
grant execute on function public.create_rsvp(uuid, text, text, text, integer, numeric, text)
  to anon, authenticated;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260822000000_reject_rsvp_for_ended_events.sql
-- ============================================================

-- Stop create_rsvp() accepting bookings for events that have already happened.
--
-- The function checked the guest count, the event's existence, media consent
-- and the seat count, but never the clock. Nothing on the public side made up
-- for that either: fetchEvents() filtered on `published` alone, so an event
-- that finished last week stayed in "Upcoming Community Events" with a live
-- RSVP button and a "spots left" badge, and the booking it produced was
-- accepted -- consuming a seat on a dinner nobody was going to attend.
--
-- "Over" is `coalesce(ends_at, starts_at) <= now()`. ends_at is nullable, and
-- an event that is currently running should stay bookable: someone reading the
-- page at 6pm can still decide to come to the 5:30 class. That is the same
-- rule the volunteer side already applies to shifts.
--
-- Checked after event_not_found and before everything else: "this already
-- happened" is the answer the visitor needs, and telling them the event is
-- full instead would send them off to ask about a waitlist for it.
--
-- Replaced with CREATE OR REPLACE rather than dropped and recreated: the
-- argument list is unchanged, so the existing grant to anon/authenticated
-- carries over. A DROP would take the grant with it.

create or replace function public.create_rsvp(
  p_event_id          uuid,
  p_full_name         text,
  p_email             text,
  p_phone             text default null,
  p_guest_count       integer default 0,
  p_optional_donation numeric default 0,
  p_media_consent     text default null
)
returns public.rsvps
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event public.events;
  v_seats integer;
  v_rsvp  public.rsvps;
  v_consent text;
begin
  if p_guest_count is null or p_guest_count < 0 or p_guest_count > 10 then
    raise exception 'invalid_guest_count' using errcode = 'PA004';
  end if;

  v_consent := nullif(btrim(coalesce(p_media_consent, '')), '');

  if v_consent is not null and v_consent not in ('yes', 'photos_only', 'no') then
    raise exception 'invalid_media_consent' using errcode = 'PA005';
  end if;

  -- Locks the row for the rest of the transaction; a concurrent create_rsvp
  -- for the same event blocks here and re-reads the updated count.
  select * into v_event
    from public.events
   where id = p_event_id and published
   for update;

  if not found then
    raise exception 'event_not_found' using errcode = 'PA003';
  end if;

  if coalesce(v_event.ends_at, v_event.starts_at) <= now() then
    raise exception 'event_over' using errcode = 'PA006';
  end if;

  -- Enforced here rather than in the browser: the form is the polite ask, but
  -- anyone can call this RPC directly, and a booking with no recorded answer
  -- is exactly what this feature exists to prevent.
  if v_event.collect_media_consent and v_consent is null then
    raise exception 'media_consent_required' using errcode = 'PA005';
  end if;

  -- Ignore an answer the event never asked for, so a stale client cannot
  -- write a consent value that no one was actually shown the terms for.
  if not v_event.collect_media_consent then
    v_consent := null;
  end if;

  -- The attendee occupies a seat too, hence +1.
  v_seats := p_guest_count + 1;

  if v_event.reserved_spots + v_seats > v_event.total_spots then
    raise exception 'event_full' using errcode = 'PA001';
  end if;

  begin
    insert into public.rsvps (event_id, full_name, email, phone, guest_count, optional_donation, media_consent)
    values (
      p_event_id,
      btrim(p_full_name),
      lower(btrim(p_email)),
      nullif(btrim(coalesce(p_phone, '')), ''),
      p_guest_count,
      coalesce(p_optional_donation, 0),
      v_consent
    )
    returning * into v_rsvp;
  exception when unique_violation then
    raise exception 'already_registered' using errcode = 'PA002';
  end;

  update public.events
     set reserved_spots = reserved_spots + v_seats
   where id = p_event_id;

  return v_rsvp;
end;
$$;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260822010000_rsvp_language.sql
-- ============================================================

-- Remember which language someone booked in, so the confirmation is in it.
--
-- The site is bilingual, but an RSVP recorded nothing about which side of it
-- the visitor was reading. send-rsvp-confirmation therefore had no way to
-- choose, and wrote every confirmation in English -- it even selects title_es
-- from the event and then has nothing to do with it. A Spanish speaker filled
-- in a Spanish form and got an English email back.
--
-- The webhook fires on INSERT and sees only the new row, so the answer has to
-- live on the row. Direct inserts are revoked, which leaves create_rsvp as the
-- only way to set it.
--
-- Defaults to 'en' rather than being nullable: rows written before this column
-- existed did get an English email, so 'en' is the truth about them, not a
-- guess standing in for one.

alter table public.rsvps
  add column if not exists language text not null default 'en';

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.rsvps'::regclass
       and conname = 'rsvps_language_check'
  ) then
    alter table public.rsvps
      add constraint rsvps_language_check
      check (language in ('en', 'es'));
  end if;
end $$;

comment on column public.rsvps.language is
  'Which language the site was in when this RSVP was made. Drives the language of the confirmation email; matches the i18n codes the front end uses.';

-- ---------------------------------------------------------------------------
-- create_rsvp gains the language.
--
-- Dropped and recreated rather than replaced: the argument list changes, and
-- leaving the 7-argument version in place would make the call ambiguous —
-- PostgREST resolves overloads by argument name, so both would be reachable
-- and a client that omitted p_language could silently land on the old one.
--
-- Everything else is carried over verbatim, including the PA006 guard against
-- booking an event that has already finished.
-- ---------------------------------------------------------------------------

drop function if exists public.create_rsvp(uuid, text, text, text, integer, numeric, text);

create function public.create_rsvp(
  p_event_id          uuid,
  p_full_name         text,
  p_email             text,
  p_phone             text default null,
  p_guest_count       integer default 0,
  p_optional_donation numeric default 0,
  p_media_consent     text default null,
  p_language          text default 'en'
)
returns public.rsvps
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event public.events;
  v_seats integer;
  v_rsvp  public.rsvps;
  v_consent text;
  v_language text;
begin
  if p_guest_count is null or p_guest_count < 0 or p_guest_count > 10 then
    raise exception 'invalid_guest_count' using errcode = 'PA004';
  end if;

  v_consent := nullif(btrim(coalesce(p_media_consent, '')), '');

  if v_consent is not null and v_consent not in ('yes', 'photos_only', 'no') then
    raise exception 'invalid_media_consent' using errcode = 'PA005';
  end if;

  -- An unrecognised language falls back to English rather than being rejected.
  -- Getting the confirmation in the wrong language is a poor outcome; losing
  -- the booking over it is a worse one, and the CHECK constraint would turn
  -- this into exactly that.
  v_language := lower(btrim(coalesce(p_language, '')));
  if v_language not in ('en', 'es') then
    v_language := 'en';
  end if;

  -- Locks the row for the rest of the transaction; a concurrent create_rsvp
  -- for the same event blocks here and re-reads the updated count.
  select * into v_event
    from public.events
   where id = p_event_id and published
   for update;

  if not found then
    raise exception 'event_not_found' using errcode = 'PA003';
  end if;

  if coalesce(v_event.ends_at, v_event.starts_at) <= now() then
    raise exception 'event_over' using errcode = 'PA006';
  end if;

  -- Enforced here rather than in the browser: the form is the polite ask, but
  -- anyone can call this RPC directly, and a booking with no recorded answer
  -- is exactly what this feature exists to prevent.
  if v_event.collect_media_consent and v_consent is null then
    raise exception 'media_consent_required' using errcode = 'PA005';
  end if;

  -- Ignore an answer the event never asked for, so a stale client cannot
  -- write a consent value that no one was actually shown the terms for.
  if not v_event.collect_media_consent then
    v_consent := null;
  end if;

  -- The attendee occupies a seat too, hence +1.
  v_seats := p_guest_count + 1;

  if v_event.reserved_spots + v_seats > v_event.total_spots then
    raise exception 'event_full' using errcode = 'PA001';
  end if;

  begin
    insert into public.rsvps (
      event_id, full_name, email, phone, guest_count, optional_donation, media_consent, language
    )
    values (
      p_event_id,
      btrim(p_full_name),
      lower(btrim(p_email)),
      nullif(btrim(coalesce(p_phone, '')), ''),
      p_guest_count,
      coalesce(p_optional_donation, 0),
      v_consent,
      v_language
    )
    returning * into v_rsvp;
  exception when unique_violation then
    raise exception 'already_registered' using errcode = 'PA002';
  end;

  update public.events
     set reserved_spots = reserved_spots + v_seats
   where id = p_event_id;

  return v_rsvp;
end;
$$;

-- Anonymous visitors must be able to RSVP; that is the whole point.
grant execute on function public.create_rsvp(uuid, text, text, text, integer, numeric, text, text)
  to anon, authenticated;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260822020000_rsvp_confirmation_webhook.sql
-- ============================================================

-- Fire send-rsvp-confirmation when an RSVP is booked.
--
-- This is what the dashboard calls a "Database Webhook", written out by hand.
-- The dashboard builds one on top of `supabase_functions.http_request`, but
-- that schema only comes into existence once the feature has been switched on
-- in the UI, and here it never was -- so the generated trigger could not be
-- created and the form failed with "schema does not exist". pg_net is the
-- layer underneath it and is available regardless, so this calls it directly.
--
-- Keeping it as a migration rather than dashboard state is the better outcome
-- anyway: the trigger is now visible in the repository, travels with a fresh
-- install, and cannot be silently different between environments.
--
-- The key in the Authorization header is the project's **anon** key. That is
-- deliberate and not a leak: it already ships inside the front-end bundle to
-- every visitor, and the Edge Function's JWT check only needs some valid
-- project token, not a privileged one. The service role key would grant far
-- more than this needs and must never be committed.

create extension if not exists pg_net;

-- Fail here rather than at booking time. A missing function inside a plpgsql
-- body is not resolved until the trigger runs, which would mean discovering it
-- on a real visitor's RSVP instead of on this migration.
do $$
begin
  if not exists (
    select 1 from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'net' and p.proname = 'http_post'
  ) then
    raise exception 'net.http_post not found — pg_net did not install as expected';
  end if;
end $$;

create or replace function public.notify_rsvp_confirmation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- The dispatch is wrapped because this runs *inside* the booking's
  -- transaction: an unhandled error here would roll back the INSERT, and
  -- create_rsvp would report a failure to someone whose seat was fine. Mail is
  -- the courtesy; the booking is the thing that matters. Same reasoning as
  -- sendEmail() swallowing a missing RESEND_API_KEY.
  begin
    perform net.http_post(
      url := 'https://zusgxrezbffxxhztggev.supabase.co/functions/v1/send-rsvp-confirmation',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inp1c2d4cmV6YmZmeHhoenRnZ2V2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUwOTk2NDgsImV4cCI6MjEwMDY3NTY0OH0.lTfRJ2T-IhHGLH1RvGjFAbYrYeJ5xY05EB_UIA4kIyE'
      ),
      -- Shaped like the dashboard's own payload, because the function already
      -- reads `record` out of it and should not have to care which built it.
      body := jsonb_build_object(
        'type', 'INSERT',
        'table', 'rsvps',
        'schema', 'public',
        'record', to_jsonb(new),
        'old_record', null
      ),
      timeout_milliseconds := 10000
    );
  exception when others then
    raise warning '[PAWTX] could not queue the RSVP confirmation: %', sqlerrm;
  end;

  return new;
end;
$$;

comment on function public.notify_rsvp_confirmation() is
  'Posts a new RSVP to send-rsvp-confirmation. pg_net queues the request and returns immediately, so the booking is never held up waiting on mail.';

drop trigger if exists send_rsvp_confirmation on public.rsvps;

create trigger send_rsvp_confirmation
  after insert on public.rsvps
  for each row
  execute function public.notify_rsvp_confirmation();

-- ============================================================
-- ФАЙЛ: supabase/migrations/20260918120000_event_fee.sql
-- ============================================================

-- A stated price for attending an event.
--
-- The fee always existed; it was just written into the description ("💰
-- Workshop Fee: $60"), where nothing could read it. The grid clamps that text
-- to three lines and the calendar to two, so the one number a visitor needs
-- before deciding whether to book was usually the part that got cut off. This
-- makes it a field.
--
-- Nullable on purpose, and null is not zero. Null means no price has been
-- stated — which is where every existing row starts, because guessing "free"
-- on the organisation's behalf would advertise a price it never set. Zero is
-- an explicit, publishable "Free". The UI keeps the two apart: null renders
-- nothing at all, zero renders "Free".
--
-- No currency column: PAWTX runs in Odessa, Texas and charges in dollars.
-- Nothing here charges anyone either — the site takes no payment for events
-- (see the donation widget's deliberate lack of a card field), so this is a
-- published figure, not an amount this system will ever collect.

alter table public.events
  add column if not exists fee numeric(10, 2);

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.events'::regclass
       and conname = 'events_fee_nonnegative'
  ) then
    alter table public.events
      add constraint events_fee_nonnegative check (fee is null or fee >= 0);
  end if;
end $$;

comment on column public.events.fee is
  'Cost per attendee in US dollars. Null means no price has been stated; 0 means explicitly free — the two are displayed differently and must not be conflated. This site never charges it.';

-- UPDATE on events is granted column by column (the table-wide grant is
-- revoked so that reserved_spots stays out of an admin's reach), and a new
-- column is not covered by that earlier list. Without this the admin panel
-- could set a fee when creating an event and never correct it afterwards --
-- the same trap collect_media_consent had to be dug out of.
grant update (fee) on public.events to authenticated;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20261013120000_event_tickets.sql
-- ============================================================

-- Prepaid tickets: an event may now require payment before the seat is real.
--
-- `events.fee` has existed since 20260918120000 as a *published figure* — a
-- number to print on the card, collected at the door if at all. Its own
-- comment said so: "This site never charges it." This migration is the change
-- that makes it collectable, and it is deliberately not the same switch.
--
-- `payment_required` is a second, explicit flag rather than `fee > 0` for one
-- reason: every event currently in the table has a fee written in and takes
-- free RSVPs today. Deriving "must prepay" from the price would silently turn
-- all of them into paid tickets the moment this migration ran, and the people
-- who already hold a free booking for a $60 workshop would be in a state
-- nothing in the system could explain. A fee that is collected at the door
-- stays a legitimate, unchanged arrangement; `payment_required` is how an
-- organiser says "not this one — this one is prepaid".
--
-- The seat accounting is the whole point and the only hard part. A prepaid
-- booking is inserted *before* the money arrives, holding its seats for about
-- half an hour while the visitor is on Stripe's page, and the hold has to be
-- given back if they never pay. So `rsvps` grows a payment lifecycle, and
-- `events.reserved_spots` — which only `create_rsvp` was ever allowed to
-- touch — is now also decremented by the three functions below. Nothing else
-- may write it; that restriction is what has kept the count honest.
--
--   not_required -> (free event, or one whose fee is taken at the door)
--   pending      -> seats held, Stripe session open, hold_expires_at set
--   paid         -> money in, seats confirmed, confirmation email sent
--   failed       -> hold expired or abandoned, seats released
--   refunded     -> money returned, seats released
--
-- Money is NOT recorded in `donations`. A ticket is a purchase: the attendee
-- receives admission in exchange, which is exactly the "goods or services"
-- that makes a payment non-deductible under IRS Pub. 1771. Putting ticket
-- revenue in the same table as gifts would feed it into receipts that state
-- no goods or services were provided, and into whatever the organisation
-- reports as contributions. It lives on the `rsvps` row instead.

-- ---------------------------------------------------------------------------
-- events.payment_required
-- ---------------------------------------------------------------------------

alter table public.events
  add column if not exists payment_required boolean not null default false;

-- A prepaid event with no price is unbookable by construction: the Checkout
-- session would be for $0 and `create_rsvp` refuses it (PA007). The constraint
-- is what makes that state unreachable rather than merely handled, and it also
-- stops someone clearing the fee on an event that is already selling.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.events'::regclass
       and conname = 'events_payment_requires_fee'
  ) then
    alter table public.events
      add constraint events_payment_requires_fee
      check (not payment_required or (fee is not null and fee > 0));
  end if;
end $$;

comment on column public.events.payment_required is
  'When true, a seat is only confirmed once the fee has been paid — create_rsvp books it as pending and the Stripe webhook completes it. False (the default) is the historical behaviour: fee is a published figure, RSVP is free, anything owed is settled at the door.';

-- UPDATE on events is granted column by column — the table-wide grant is
-- revoked so an admin cannot reach reserved_spots — and a new column is not
-- covered by the earlier list. Without this an admin could set
-- payment_required when creating an event and never turn it off again, which
-- is the trap both collect_media_consent and fee had to be dug out of.
grant update (payment_required) on public.events to authenticated;

-- ---------------------------------------------------------------------------
-- The payment lifecycle on rsvps
-- ---------------------------------------------------------------------------

alter table public.rsvps
  add column if not exists payment_status text not null default 'not_required',
  -- Integer cents, never a float, for the same reason donations.amount_cents
  -- is: 0.1 + 0.2 has no place in money. Null on a free booking — zero would
  -- read as "a $0.00 ticket was issued", which is a different claim.
  add column if not exists amount_cents integer,
  add column if not exists stripe_session_id text,
  add column if not exists stripe_payment_intent text,
  add column if not exists payment_method text,
  add column if not exists paid_at timestamptz,
  -- When the seats go back if nobody pays. Null unless the row is pending.
  add column if not exists hold_expires_at timestamptz,
  -- Who pressed "mark as paid" in the admin panel, for the cash and cheque
  -- bookings that never pass through Stripe. Null on anything Stripe settled.
  add column if not exists marked_paid_by uuid references auth.users (id) on delete set null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.rsvps'::regclass
       and conname = 'rsvps_payment_status_check'
  ) then
    alter table public.rsvps
      add constraint rsvps_payment_status_check
      check (payment_status in ('not_required', 'pending', 'paid', 'failed', 'refunded'));
  end if;

  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.rsvps'::regclass
       and conname = 'rsvps_payment_method_check'
  ) then
    alter table public.rsvps
      add constraint rsvps_payment_method_check
      check (payment_method is null or payment_method in ('card', 'cash', 'check', 'waived'));
  end if;

  -- A pending row without a deadline is a seat held forever: the sweeper below
  -- finds nothing to release and the event fills up with carts nobody paid
  -- for. This is the constraint that makes "pending" mean "pending until".
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.rsvps'::regclass
       and conname = 'rsvps_pending_has_deadline'
  ) then
    alter table public.rsvps
      add constraint rsvps_pending_has_deadline
      check (payment_status <> 'pending' or hold_expires_at is not null);
  end if;
end $$;

comment on column public.rsvps.payment_status is
  'not_required (free, or a fee settled at the door) | pending (seats held, awaiting Stripe) | paid | failed (hold expired or abandoned, seats released) | refunded (money returned, seats released).';
comment on column public.rsvps.amount_cents is
  'What this booking owed, in cents: the event fee times the party size. Null on a booking that was never priced — not zero, which would read as an issued $0 ticket.';
comment on column public.rsvps.payment_method is
  'card = settled through Stripe. cash/check = taken in person and recorded by an admin. waived = admitted without paying. Only a card row may ever be marked refunded, and only by the Stripe webhook.';
comment on column public.rsvps.hold_expires_at is
  'When a pending booking gives its seats back. Set about five minutes beyond the Stripe session deadline so the session always dies first — see create_rsvp.';

-- Stripe's session id is the handle the webhook and the thank-you screen both
-- look a booking up by, so it has to be unique. A partial index rather than a
-- column constraint only because every pre-existing row is null.
create unique index if not exists rsvps_stripe_session_idx
  on public.rsvps (stripe_session_id)
  where stripe_session_id is not null;

create index if not exists rsvps_payment_intent_idx
  on public.rsvps (stripe_payment_intent)
  where stripe_payment_intent is not null;

-- Finding the holds to release, without scanning every RSVP ever taken.
create index if not exists rsvps_expiring_holds_idx
  on public.rsvps (hold_expires_at)
  where payment_status = 'pending';

-- ---------------------------------------------------------------------------
-- One email, one seat — but a failed payment must not lock someone out
-- ---------------------------------------------------------------------------
--
-- The original index was unconditional: one row per (event, email), full stop.
-- That is still what stops a double-submitted form and one person quietly
-- taking a whole event's allocation. But it now also describes a trap — pay
-- with a card that declines, and the abandoned row would bar you from ever
-- trying again, on the event you had just tried to pay for. The same is true
-- of a refund: it ends the booking, so it must also free the address to book
-- anew.
--
-- Making it partial keeps the guard exactly where it bites (a live booking,
-- paid or pending) and lifts it off the two statuses that mean "this booking
-- is over". The dead rows stay in the table: a hold that expired is part of
-- the organisation's record of who tried to come.

drop index if exists public.rsvps_unique_email_per_event_idx;

create unique index rsvps_unique_email_per_event_idx
  on public.rsvps (event_id, lower(email))
  where payment_status not in ('failed', 'refunded');

-- ---------------------------------------------------------------------------
-- release_expired_rsvp_holds — the seats come back
-- ---------------------------------------------------------------------------
--
-- Called with an event id by `create_rsvp`, before it decides whether the
-- event is full: the one moment where a stale hold does real damage is when it
-- turns somebody away from a seat that is not actually taken. Called with null
-- by whoever wants to sweep everything — `supabase/functions` does not, and
-- there is no cron job; the lazy call is what makes this correct without one.
-- The consequence of having no sweeper is cosmetic and bounded: a public
-- listing can show an event fuller than it is for up to the length of a hold.
--
-- Returns the number of seats released, so the caller can adjust a row it has
-- already read rather than re-selecting it.

create or replace function public.release_expired_rsvp_holds(p_event_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row      record;
  v_released integer := 0;
begin
  -- A full sweep is the per-event case run in a loop, not one set-based
  -- UPDATE. That costs a statement per event and buys the lock order every
  -- other writer here uses — the event row, then its bookings. A single
  -- UPDATE across all events would take booking locks first and in whatever
  -- order it happened to visit them, which is a deadlock against anybody
  -- booking one of those events at the same moment. `order by event_id` keeps
  -- two concurrent sweeps in step with each other for the same reason.
  if p_event_id is null then
    for v_row in
      select distinct event_id
        from public.rsvps
       where payment_status = 'pending'
         and hold_expires_at <= now()
       order by event_id
    loop
      v_released := v_released + public.release_expired_rsvp_holds(v_row.event_id);
    end loop;

    return v_released;
  end if;

  -- The event first. `create_rsvp` already holds this lock when it calls in —
  -- re-taking a row lock inside the same transaction is a no-op — and anyone
  -- else calling this needs it taken here.
  perform 1 from public.events where id = p_event_id for update;

  with released as (
    update public.rsvps
       set payment_status = 'failed',
           hold_expires_at = null
     where payment_status = 'pending'
       and hold_expires_at <= now()
       and event_id = p_event_id
    returning guest_count
  )
  select coalesce(sum(guest_count + 1), 0)::integer into v_released from released;

  if v_released > 0 then
    -- greatest(0, …) rather than a bare subtraction: the count is the thing
    -- every capacity decision is made from, and a negative one would advertise
    -- more seats than the room holds. If this ever clamps, the arithmetic has
    -- drifted somewhere and overbooking is the failure we are avoiding.
    update public.events
       set reserved_spots = greatest(0, reserved_spots - v_released)
     where id = p_event_id;
  end if;

  return v_released;
end;
$$;

comment on function public.release_expired_rsvp_holds(uuid) is
  'Marks every pending booking past its deadline as failed and returns its seats to the event. Called by create_rsvp for one event before the capacity check; safe to call with null to sweep all of them.';

-- Nobody outside the database calls this, so nobody outside it may. In
-- PostgreSQL a new function is granted EXECUTE to PUBLIC by default, and
-- revoking from `anon, authenticated` alone would leave that grant standing —
-- privileges are a union, and PUBLIC covers both roles.
revoke execute on function public.release_expired_rsvp_holds(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- create_rsvp — now decides whether the seat is paid for
-- ---------------------------------------------------------------------------
--
-- Replaced rather than dropped and recreated: the argument list is unchanged,
-- so there is no overload to go ambiguous. That is deliberate. Nothing a
-- client sends decides whether this booking must be paid for, or how much —
-- both come from the event row. A price in the request body would be a price
-- the browser could edit.
--
-- Everything that was here before is carried over verbatim: the guest-count
-- and consent validation, the language fallback, the FOR UPDATE lock that is
-- what stops two simultaneous bookings overselling the last seat, PA006 for
-- an event that is already over.

create or replace function public.create_rsvp(
  p_event_id          uuid,
  p_full_name         text,
  p_email             text,
  p_phone             text default null,
  p_guest_count       integer default 0,
  p_optional_donation numeric default 0,
  p_media_consent     text default null,
  p_language          text default 'en'
)
returns public.rsvps
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event    public.events;
  v_seats    integer;
  v_reserved integer;
  v_rsvp     public.rsvps;
  v_consent  text;
  v_language text;
  v_status   text;
  v_amount   integer;
  v_hold     timestamptz;
begin
  if p_guest_count is null or p_guest_count < 0 or p_guest_count > 10 then
    raise exception 'invalid_guest_count' using errcode = 'PA004';
  end if;

  v_consent := nullif(btrim(coalesce(p_media_consent, '')), '');

  if v_consent is not null and v_consent not in ('yes', 'photos_only', 'no') then
    raise exception 'invalid_media_consent' using errcode = 'PA005';
  end if;

  -- An unrecognised language falls back to English rather than being rejected.
  -- Getting the confirmation in the wrong language is a poor outcome; losing
  -- the booking over it is a worse one, and the CHECK constraint would turn
  -- this into exactly that.
  v_language := lower(btrim(coalesce(p_language, '')));
  if v_language not in ('en', 'es') then
    v_language := 'en';
  end if;

  -- Locks the row for the rest of the transaction; a concurrent create_rsvp
  -- for the same event blocks here and re-reads the updated count.
  select * into v_event
    from public.events
   where id = p_event_id and published
   for update;

  if not found then
    raise exception 'event_not_found' using errcode = 'PA003';
  end if;

  if coalesce(v_event.ends_at, v_event.starts_at) <= now() then
    raise exception 'event_over' using errcode = 'PA006';
  end if;

  -- Enforced here rather than in the browser: the form is the polite ask, but
  -- anyone can call this RPC directly, and a booking with no recorded answer
  -- is exactly what this feature exists to prevent.
  if v_event.collect_media_consent and v_consent is null then
    raise exception 'media_consent_required' using errcode = 'PA005';
  end if;

  -- Ignore an answer the event never asked for, so a stale client cannot
  -- write a consent value that no one was actually shown the terms for.
  if not v_event.collect_media_consent then
    v_consent := null;
  end if;

  -- The attendee occupies a seat too, hence +1.
  v_seats := p_guest_count + 1;

  if v_event.payment_required then
    -- Unreachable while events_payment_requires_fee stands, and checked anyway:
    -- the alternative to raising here is booking a seat against a Checkout
    -- session for nothing, which looks to the visitor exactly like a free
    -- ticket and to the organiser exactly like a sold one.
    if v_event.fee is null or v_event.fee <= 0 then
      raise exception 'event_payment_misconfigured' using errcode = 'PA007';
    end if;

    v_status := 'pending';
    v_amount := round(v_event.fee * 100)::integer * v_seats;

    -- Two deadlines exist and the order between them is what keeps this
    -- honest: Stripe's session must die *before* the seat is released, or a
    -- payment could land on a seat already given to somebody else.
    --
    -- The hold is 35 minutes and create-ticket-session sets Stripe's
    -- `expires_at` two minutes short of it. 35 rather than 30 because
    -- Stripe refuses an `expires_at` less than 30 minutes out and this row is
    -- written first — a flat 30 here would leave the Edge Function asking for
    -- 29-something and being turned down. What the visitor is told is "about
    -- half an hour", which both numbers honour.
    v_hold := now() + interval '35 minutes';
  else
    v_status := 'not_required';
  end if;

  -- Abandoned carts are not occupied seats. Releasing them here — with the
  -- event row already locked, so no concurrent booking can be reading the
  -- count mid-flight — is what stops a visitor being told an event is full
  -- because of three people who closed Stripe's page half an hour ago.
  v_reserved := v_event.reserved_spots - public.release_expired_rsvp_holds(p_event_id);

  if v_reserved + v_seats > v_event.total_spots then
    raise exception 'event_full' using errcode = 'PA001';
  end if;

  begin
    insert into public.rsvps (
      event_id, full_name, email, phone, guest_count, optional_donation,
      media_consent, language, payment_status, amount_cents, hold_expires_at
    )
    values (
      p_event_id,
      btrim(p_full_name),
      lower(btrim(p_email)),
      nullif(btrim(coalesce(p_phone, '')), ''),
      p_guest_count,
      coalesce(p_optional_donation, 0),
      v_consent,
      v_language,
      v_status,
      v_amount,
      v_hold
    )
    returning * into v_rsvp;
  exception when unique_violation then
    raise exception 'already_registered' using errcode = 'PA002';
  end;

  update public.events
     set reserved_spots = v_reserved + v_seats
   where id = p_event_id;

  return v_rsvp;
end;
$$;

-- Anonymous visitors must be able to RSVP; that is the whole point.
grant execute on function public.create_rsvp(uuid, text, text, text, integer, numeric, text, text)
  to anon, authenticated;

-- And `create-ticket-session` calls it with the service role, which is new:
-- until tickets existed, this function was only ever reached from the browser.
-- Granted explicitly rather than left to Supabase's default privileges. Those
-- do grant functions to service_role, but so does PostgreSQL's own default
-- grant to PUBLIC, and the revokes below strip PUBLIC from the functions
-- beside this one. A privilege that works only because nobody has tightened
-- the defaults is a privilege that disappears the day somebody does.
grant execute on function public.create_rsvp(uuid, text, text, text, integer, numeric, text, text)
  to service_role;

-- ---------------------------------------------------------------------------
-- mark_rsvp_paid — the only way a booking becomes paid
-- ---------------------------------------------------------------------------
--
-- Called by the Stripe webhook, which is the only party that knows a payment
-- succeeded. Idempotent, because Stripe retries a webhook it did not get a
-- 200 from and will happily deliver the same event twice.
--
-- The interesting case is a row that is no longer pending. A visitor who pays
-- in the last seconds of their session can have the money arrive after the
-- hold was released, and the answer cannot be "keep the money, lose the seat".
-- So the seats are taken back, and if that pushes the event over its own
-- capacity it goes over by that much and says so in the log. One extra chair
-- in the room is a smaller problem than a paid attendee turned away at it.

create or replace function public.mark_rsvp_paid(
  p_rsvp_id         uuid,
  p_payment_intent  text default null,
  p_method          text default 'card'
)
returns public.rsvps
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rsvp     public.rsvps;
  v_event    public.events;
  v_event_id uuid;
  v_seats    integer;
begin
  -- Read unlocked, only to learn which event to lock. The order is the rule
  -- this schema holds to everywhere — the event row, then its bookings —
  -- because `create_rsvp` takes the event first and a function that took them
  -- the other way round would deadlock against a concurrent booking of the
  -- same event. That is precisely the moment this function runs in.
  select event_id into v_event_id from public.rsvps where id = p_rsvp_id;
  if not found then
    raise exception 'rsvp_not_found' using errcode = 'PA008';
  end if;

  select * into v_event from public.events where id = v_event_id for update;

  select * into v_rsvp from public.rsvps where id = p_rsvp_id for update;

  if v_rsvp.payment_status = 'paid' then
    return v_rsvp;
  end if;

  v_seats := v_rsvp.guest_count + 1;

  -- Re-take the seats this booking had already given back.
  if v_rsvp.payment_status in ('failed', 'refunded') then
    update public.events
       set reserved_spots = reserved_spots + v_seats
     where id = v_event_id;

    if v_event.reserved_spots + v_seats > v_event.total_spots then
      raise warning '[PAWTX] event % is overbooked by % seat(s): payment for rsvp % landed after its hold was released',
        v_event_id, (v_event.reserved_spots + v_seats) - v_event.total_spots, p_rsvp_id;
    end if;
  end if;

  update public.rsvps
     set payment_status        = 'paid',
         paid_at               = coalesce(paid_at, now()),
         stripe_payment_intent = coalesce(p_payment_intent, stripe_payment_intent),
         payment_method        = coalesce(p_method, 'card'),
         -- A paid seat has no deadline, and the CHECK only demands one of a
         -- pending row. Leaving it set would keep the row in the sweeper's
         -- sights for no reason.
         hold_expires_at       = null
   where id = p_rsvp_id
  returning * into v_rsvp;

  return v_rsvp;
end;
$$;

comment on function public.mark_rsvp_paid(uuid, text, text) is
  'Confirms a booking once its fee has been paid, re-taking the seats if the hold had already lapsed. Idempotent. Called by the stripe-webhook Edge Function with the service role.';

revoke execute on function public.mark_rsvp_paid(uuid, text, text) from public, anon, authenticated;
-- The Stripe webhook is the caller, under the service role.
grant execute on function public.mark_rsvp_paid(uuid, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- release_rsvp_hold — give one booking's seats back now
-- ---------------------------------------------------------------------------
--
-- Two callers, both in the Edge Functions. `stripe-webhook` calls it on
-- checkout.session.expired, which is Stripe saying the visitor will not be
-- paying. `create-ticket-session` calls it when somebody comes back to pay for
-- a booking they already started, so the retry is not refused by the one-row-
-- per-email index — and it expires the old Stripe session first, which is the
-- half of that cleanup this function cannot do.

create or replace function public.release_rsvp_hold(p_rsvp_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rsvp     public.rsvps;
  v_event_id uuid;
begin
  -- Event row first, then the booking — see mark_rsvp_paid for why.
  select event_id into v_event_id from public.rsvps where id = p_rsvp_id;
  if not found then
    return false;
  end if;

  perform 1 from public.events where id = v_event_id for update;

  select * into v_rsvp from public.rsvps where id = p_rsvp_id for update;

  if v_rsvp.payment_status <> 'pending' then
    -- Not an error: a hold the sweeper already released, or a booking that was
    -- paid for in the meantime, both land here and both are fine as they are.
    -- This is also what makes a duplicate Stripe delivery harmless.
    return false;
  end if;

  update public.rsvps
     set payment_status  = 'failed',
         hold_expires_at = null
   where id = p_rsvp_id;

  update public.events
     set reserved_spots = greatest(0, reserved_spots - (v_rsvp.guest_count + 1))
   where id = v_event_id;

  return true;
end;
$$;

comment on function public.release_rsvp_hold(uuid) is
  'Releases one pending booking and returns its seats. No-op on a row that is not pending, so a duplicate Stripe delivery cannot release the same seats twice.';

revoke execute on function public.release_rsvp_hold(uuid) from public, anon, authenticated;
-- Called by stripe-webhook on an expired session, and by create-ticket-session
-- when it clears a previous attempt before booking a fresh one.
grant execute on function public.release_rsvp_hold(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- mark_rsvp_refunded — the money went back, so does the seat
-- ---------------------------------------------------------------------------
--
-- Keyed on the payment intent rather than the row id because that is all
-- charge.refunded carries, and it is the same handle the donations table is
-- refunded by. Returns the number of bookings affected: zero is the normal
-- answer for a refunded *donation*, since the webhook tries both tables.

create or replace function public.mark_rsvp_refunded(p_payment_intent text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row   record;
  v_rsvp  public.rsvps;
  v_count integer := 0;
begin
  if p_payment_intent is null or btrim(p_payment_intent) = '' then
    return 0;
  end if;

  -- The candidates are collected unlocked, then each is taken event-first, for
  -- the lock order described in mark_rsvp_paid. In practice one payment intent
  -- means one booking; the loop is here because nothing in the schema promises
  -- that, and a refund that silently handled only the first row would leave a
  -- seat sold and paid for by money that has gone back.
  for v_row in
    select id, event_id
      from public.rsvps
     where stripe_payment_intent = p_payment_intent
       and payment_status in ('paid', 'pending')
     order by id
  loop
    perform 1 from public.events where id = v_row.event_id for update;

    select * into v_rsvp from public.rsvps where id = v_row.id for update;

    -- Re-checked under the lock: the status may have moved since the unlocked
    -- read above, and a second refund event for the same charge must not
    -- release the same seats twice.
    if v_rsvp.payment_status in ('paid', 'pending') then
      update public.rsvps
         set payment_status  = 'refunded',
             hold_expires_at = null
       where id = v_rsvp.id;

      update public.events
         set reserved_spots = greatest(0, reserved_spots - (v_rsvp.guest_count + 1))
       where id = v_rsvp.event_id;

      v_count := v_count + 1;
    end if;
  end loop;

  return v_count;
end;
$$;

comment on function public.mark_rsvp_refunded(text) is
  'Marks the booking behind a refunded Stripe charge as refunded and frees its seats, so the place goes to the next person. Returns 0 when the charge was a donation rather than a ticket.';

revoke execute on function public.mark_rsvp_refunded(text) from public, anon, authenticated;
grant execute on function public.mark_rsvp_refunded(text) to service_role;

-- ---------------------------------------------------------------------------
-- admin_set_rsvp_payment — cash at the door, and the undo for a misclick
-- ---------------------------------------------------------------------------
--
-- A nonprofit in Odessa cannot make a card the only way into a room. Somebody
-- will hand over cash, post a cheque, or be waved in, and the roster has to be
-- able to say so — otherwise the admin panel shows an unpaid booking for a
-- person who has paid, and the seat count is wrong in the direction that sells
-- the chair twice.
--
-- It refuses to touch a booking Stripe settled. Those rows are mirrored in
-- Stripe's own records and in a card statement; flipping one by hand would
-- make this table disagree with both, and the one thing a payment record must
-- never do is disagree quietly. A card payment is corrected in Stripe, and the
-- webhook brings the correction back.

create or replace function public.admin_set_rsvp_payment(
  p_rsvp_id uuid,
  p_paid    boolean,
  p_method  text default 'cash'
)
returns public.rsvps
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rsvp     public.rsvps;
  v_event_id uuid;
  v_method   text;
begin
  if not public.is_admin() then
    raise exception 'not_authorised' using errcode = '42501';
  end if;

  -- Event row first, then the booking — see mark_rsvp_paid for why. This
  -- function adjusts reserved_spots on the un-marking path and hands over to
  -- mark_rsvp_paid on the other, so it needs the same order as both.
  select event_id into v_event_id from public.rsvps where id = p_rsvp_id;
  if not found then
    raise exception 'rsvp_not_found' using errcode = 'PA008';
  end if;

  perform 1 from public.events where id = v_event_id for update;

  select * into v_rsvp from public.rsvps where id = p_rsvp_id for update;

  if v_rsvp.payment_method = 'card' then
    raise exception 'stripe_payment_not_editable' using errcode = 'PA009';
  end if;

  if p_paid then
    v_method := coalesce(nullif(btrim(p_method), ''), 'cash');
    if v_method not in ('cash', 'check', 'waived') then
      raise exception 'invalid_payment_method' using errcode = 'PA010';
    end if;

    -- Shares every bit of the seat arithmetic with the Stripe path, including
    -- re-taking a lapsed hold, because a seat confirmed in cash is confirmed
    -- in exactly the same sense as one confirmed by card.
    return public.mark_rsvp_paid(p_rsvp_id, null, v_method);
  end if;

  -- Un-marking: back to whatever this booking was before someone said it was
  -- paid. A priced event returns to failed (its hold is long gone, and the
  -- partial unique index lets the attendee book again); an event whose fee is
  -- settled at the door returns to not_required, which is where it started.
  --
  -- Whether the seats come back is decided by the status this row is leaving,
  -- not the one it arrives at. Pressed twice on an already-failed booking, a
  -- check on the new status would subtract the same seats again and hand the
  -- room places it does not have.
  declare
    v_was_holding boolean := v_rsvp.payment_status in ('paid', 'pending');
  begin
    update public.rsvps
       set payment_status = case
                              when amount_cents is null then 'not_required'
                              else 'failed'
                            end,
           paid_at         = null,
           payment_method  = null,
           marked_paid_by  = null,
           hold_expires_at = null
     where id = p_rsvp_id
    returning * into v_rsvp;

    -- not_required holds its seats the way it always did — that booking is
    -- still a booking, it simply owes nothing through this site.
    if v_was_holding and v_rsvp.payment_status = 'failed' then
      update public.events
         set reserved_spots = greatest(0, reserved_spots - (v_rsvp.guest_count + 1))
       where id = v_rsvp.event_id;
    end if;
  end;

  return v_rsvp;
end;
$$;

comment on function public.admin_set_rsvp_payment(uuid, boolean, text) is
  'Records a fee taken in cash or by cheque, waives one, or undoes either. Refuses any booking Stripe settled — correct those in Stripe and let the webhook catch up.';

revoke execute on function public.admin_set_rsvp_payment(uuid, boolean, text) from public, anon;
grant execute on function public.admin_set_rsvp_payment(uuid, boolean, text) to authenticated;

-- `marked_paid_by` is set from inside the function rather than taken as an
-- argument, so it records who actually called it. SECURITY DEFINER does not
-- change auth.uid() — that reads the request's JWT, not the function owner.
create or replace function public.rsvps_stamp_marked_paid_by()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.payment_status = 'paid'
     and new.payment_method in ('cash', 'check', 'waived')
     and new.marked_paid_by is null then
    new.marked_paid_by := auth.uid();
  end if;

  return new;
end;
$$;

revoke execute on function public.rsvps_stamp_marked_paid_by() from public, anon, authenticated;

drop trigger if exists stamp_marked_paid_by on public.rsvps;

create trigger stamp_marked_paid_by
  before update of payment_status on public.rsvps
  for each row
  execute function public.rsvps_stamp_marked_paid_by();

-- ---------------------------------------------------------------------------
-- The confirmation email now waits for the money
-- ---------------------------------------------------------------------------
--
-- `send_rsvp_confirmation` fired on every INSERT, which was right while every
-- booking was confirmed the moment it existed. A pending ticket is not: the
-- visitor is still on Stripe's page, and "You're registered!" would be a
-- promise about a seat that is about to be given away. So the insert trigger
-- now skips pending rows, and a second trigger sends the same email when the
-- payment lands.
--
-- Both point at the same function. It reported `type: 'INSERT'` hard-coded;
-- it now reports the real operation, since one of the two callers is not an
-- insert and a payload that misdescribes itself is a trap for whoever reads
-- the function next.

create or replace function public.notify_rsvp_confirmation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- The dispatch is wrapped because this runs *inside* the booking's
  -- transaction: an unhandled error here would roll back the INSERT, and
  -- create_rsvp would report a failure to someone whose seat was fine. Mail is
  -- the courtesy; the booking is the thing that matters. Same reasoning as
  -- sendEmail() swallowing a missing RESEND_API_KEY.
  begin
    perform net.http_post(
      url := 'https://zusgxrezbffxxhztggev.supabase.co/functions/v1/send-rsvp-confirmation',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inp1c2d4cmV6YmZmeHhoenRnZ2V2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUwOTk2NDgsImV4cCI6MjEwMDY3NTY0OH0.lTfRJ2T-IhHGLH1RvGjFAbYrYeJ5xY05EB_UIA4kIyE'
      ),
      -- Shaped like the dashboard's own payload, because the function already
      -- reads `record` out of it and should not have to care which built it.
      body := jsonb_build_object(
        'type', tg_op,
        'table', 'rsvps',
        'schema', 'public',
        'record', to_jsonb(new),
        'old_record', case when tg_op = 'UPDATE' then to_jsonb(old) else null end
      ),
      timeout_milliseconds := 10000
    );
  exception when others then
    raise warning '[PAWTX] could not queue the RSVP confirmation: %', sqlerrm;
  end;

  return new;
end;
$$;

comment on function public.notify_rsvp_confirmation() is
  'Posts a confirmed RSVP to send-rsvp-confirmation. pg_net queues the request and returns immediately, so the booking is never held up waiting on mail. Fires on insert for a booking that needs no payment, and on the update that marks a prepaid one paid.';

drop trigger if exists send_rsvp_confirmation on public.rsvps;

create trigger send_rsvp_confirmation
  after insert on public.rsvps
  for each row
  when (new.payment_status in ('not_required', 'paid'))
  execute function public.notify_rsvp_confirmation();

-- Narrower than "became paid" on purpose. `pending -> paid` is the moment a
-- prepaid seat first becomes real, and `failed -> paid` is an admin taking
-- cash for a booking whose hold had already lapsed — in both cases the
-- attendee has had no confirmation yet. A `not_required -> paid` booking has
-- had one since the day it was made (its fee is collected at the door, and
-- recording that cash is bookkeeping, not news), so it is left out: a second
-- "You're registered!" about a seat somebody has held for a fortnight reads
-- as a duplicate booking.
drop trigger if exists send_rsvp_confirmation_on_payment on public.rsvps;

create trigger send_rsvp_confirmation_on_payment
  after update of payment_status on public.rsvps
  for each row
  when (old.payment_status in ('pending', 'failed') and new.payment_status = 'paid')
  execute function public.notify_rsvp_confirmation();

-- ============================================================
-- ФАЙЛ: supabase/migrations/20261015120000_card_only_payments.sql
-- ============================================================

-- One way to pay for a seat: a card, up front, through Stripe.
--
-- The prepaid-ticket migration shipped with a second path beside it. An admin
-- could record a fee taken in person -- cash, a cheque, a waiver -- so that a
-- roster for an event advertised as "payment at the door" could still be
-- settled in the system. It was built, tested and never used, and running the
-- shape past the organisation found the reason: they do not want two kinds of
-- money in one table. An event either takes its fee through this site, or this
-- site stays out of the transaction entirely and the money is handled the way
-- it always was, off the record.
--
-- So the in-person half comes out. What is left is the smaller, truer claim:
-- `payment_status = 'paid'` means Stripe took the money. Nothing in this
-- database asserts anything about cash that passed over a table in Odessa,
-- because nothing here is in a position to know.
--
-- Nothing is lost in the removal. `admin_set_rsvp_payment` was never called in
-- production -- the feature flag that would have surfaced its control has been
-- off since the day it shipped -- so there are no rows recording a manual
-- payment and no history to preserve. The check below proves that rather than
-- assuming it.

-- ---------------------------------------------------------------------------
-- Refuse to run if the assumption is wrong
-- ---------------------------------------------------------------------------
--
-- If a manual payment was ever recorded, this migration would quietly rewrite
-- the organisation's own record of money it received. Better to stop and have
-- somebody look than to be tidy about it.

do $$
declare
  v_manual integer;
begin
  select count(*) into v_manual
    from public.rsvps
   where payment_method is not null and payment_method <> 'card';

  if v_manual > 0 then
    raise exception
      'Refusing to drop manual payments: % booking(s) record one. Export them before re-running.',
      v_manual;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- The admin-facing function goes
-- ---------------------------------------------------------------------------

drop function if exists public.admin_set_rsvp_payment(uuid, boolean, text);

-- The trigger existed only to stamp who recorded an in-person payment.
drop trigger if exists stamp_marked_paid_by on public.rsvps;
drop function if exists public.rsvps_stamp_marked_paid_by();

alter table public.rsvps drop column if exists marked_paid_by;

-- ---------------------------------------------------------------------------
-- payment_method narrows to the only thing that can write it
-- ---------------------------------------------------------------------------
--
-- Kept rather than dropped: `paid` and a method of `card` say two different
-- things, and the day somebody asks "how did this get paid?" the answer should
-- be in the row rather than inferred from the absence of alternatives. The
-- constraint is what makes the single value a statement instead of an accident.

alter table public.rsvps drop constraint if exists rsvps_payment_method_check;

alter table public.rsvps
  add constraint rsvps_payment_method_check
  check (payment_method is null or payment_method = 'card');

comment on column public.rsvps.payment_method is
  'How the fee was settled. Only ever ''card'' -- Stripe is the single way this site takes money for a seat, and the webhook is the only writer. Null until then.';

-- `mark_rsvp_paid` keeps its three arguments. The webhook deployed today calls
-- it with p_method => 'card', and changing the signature would break that call
-- the moment this migration lands and before a redeploy could follow. The
-- constraint above is what holds the value to one thing; the parameter is just
-- how it arrives.
comment on function public.mark_rsvp_paid(uuid, text, text) is
  'Confirms a booking once Stripe reports its fee paid, re-taking the seats if the hold had already lapsed. Idempotent. Called by the stripe-webhook Edge Function with the service role, always with p_method => ''card''.';

-- ============================================================
-- ФАЙЛ: supabase/migrations/20261029120000_rsvp_webhook_secret.sql
-- ============================================================

-- Stop send-rsvp-confirmation being an open mail relay.
--
-- The trigger authenticated itself to the Edge Function with the project's
-- anon key, and the comment where it did so argued that this was safe because
-- "the Edge Function's JWT check only needs some valid project token, not a
-- privileged one". That is true, and it is exactly the problem: the anon key
-- ships inside the front-end bundle to every visitor, so the JWT gate admits
-- the whole internet. The function takes its recipient straight from
-- `record.email`, which made it a way for anyone to send "You're registered"
-- from the organisation's own verified sender to any address they chose --
-- cheap phishing with a real nonprofit's name on it, and a fast way to get
-- mail.pawtx.org onto a blocklist and take every donation receipt down with
-- it. The second POST in that function goes to CONTACT_INBOX, so the org's own
-- inbox was reachable the same way.
--
-- The anon key stays in the Authorization header because the platform's JWT
-- gate still wants a valid project token. It is simply no longer mistaken for
-- proof of who is calling. That proof is now a shared secret the front-end
-- bundle does not contain.
--
-- Set it in both places, to the same value, before applying this:
--
--   supabase secrets set RSVP_WEBHOOK_SECRET=<value>
--   select vault.create_secret('<value>', 'rsvp_webhook_secret');
--
-- Deliberately read from the vault rather than written into this file: a
-- secret committed to the repository is not a secret, which is the whole
-- reason the anon key was used here in the first place.
--
-- Both triggers (send_rsvp_confirmation, send_rsvp_confirmation_on_payment)
-- already point at this function and stay attached across create or replace,
-- so they are not touched.

create or replace function public.notify_rsvp_confirmation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_secret text;
begin
  -- The dispatch is wrapped because this runs *inside* the booking's
  -- transaction: an unhandled error here would roll back the INSERT, and
  -- create_rsvp would report a failure to someone whose seat was fine. Mail is
  -- the courtesy; the booking is the thing that matters. Same reasoning as
  -- sendEmail() swallowing a missing RESEND_API_KEY.
  begin
    select decrypted_secret
      into v_secret
      from vault.decrypted_secrets
     where name = 'rsvp_webhook_secret';

    -- No secret means no mail, not mail sent without one. The function refuses
    -- an unsigned request anyway, so posting regardless would turn every
    -- booking into a guaranteed 403 in the logs and hide the real cause. A
    -- warning names it instead.
    if v_secret is null or btrim(v_secret) = '' then
      raise warning '[PAWTX] rsvp_webhook_secret is missing from the vault — no confirmation sent for rsvp %', new.id;
      return new;
    end if;

    perform net.http_post(
      url := 'https://zusgxrezbffxxhztggev.supabase.co/functions/v1/send-rsvp-confirmation',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        -- Satisfies the platform's JWT gate. Public by design, and no longer
        -- load-bearing for authentication.
        'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inp1c2d4cmV6YmZmeHhoenRnZ2V2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUwOTk2NDgsImV4cCI6MjEwMDY3NTY0OH0.lTfRJ2T-IhHGLH1RvGjFAbYrYeJ5xY05EB_UIA4kIyE',
        -- This is the part that actually says the call came from the database.
        'x-pawtx-webhook-secret', v_secret
      ),
      -- Shaped like the dashboard's own payload, because the function already
      -- reads `record` out of it and should not have to care which built it.
      body := jsonb_build_object(
        'type', tg_op,
        'table', 'rsvps',
        'schema', 'public',
        'record', to_jsonb(new),
        'old_record', case when tg_op = 'UPDATE' then to_jsonb(old) else null end
      ),
      timeout_milliseconds := 10000
    );
  exception when others then
    raise warning '[PAWTX] could not queue the RSVP confirmation: %', sqlerrm;
  end;

  return new;
end;
$$;

comment on function public.notify_rsvp_confirmation() is
  'Posts a confirmed RSVP to send-rsvp-confirmation, signed with rsvp_webhook_secret from the vault — the anon key in the Authorization header satisfies the platform JWT gate but proves nothing, since it ships in the browser bundle. pg_net queues the request and returns immediately, so the booking is never held up waiting on mail.';

-- ============================================================
-- ФАЙЛ: supabase/migrations/20261029130000_rate_limit_hits.sql
-- ============================================================

-- A counter for the unauthenticated endpoints that cost something to call.
--
-- `create-ticket-session` reserves seats before any money exists: it calls
-- create_rsvp, which takes a hold against events.reserved_spots. Looping it
-- with fresh email addresses parks an event's whole capacity behind unpaid
-- holds, and while they last a real attendee is told the event is full. The
-- per-event unique index on (event_id, lower(email)) stops one person booking
-- twice; it does nothing about one person using twenty addresses.
--
-- `create-checkout-session` is cheaper to abuse but not free: each call writes
-- a pending donation row and creates a Stripe Checkout Session, so a loop
-- fills the donations table with noise the org has to read past, and spends
-- someone else's API quota doing it.
--
-- Kept out of `rsvps` on purpose. Counting there would mean giving bookings an
-- IP column, and an address sitting next to a name, an email and a phone
-- number is a different kind of record to keep about people who come to a
-- community event. This table holds the counter and nothing else, for a day.

create table if not exists public.rate_limit_hits (
  id         bigint generated always as identity primary key,
  -- Which endpoint, so one limit cannot consume another's budget.
  bucket     text        not null check (length(btrim(bucket)) between 1 and 64),
  -- Text rather than inet: this comes from a header the client controls, and a
  -- malformed value should spend a row, not raise an error inside a payment
  -- request.
  source_ip  text        not null check (length(source_ip) between 1 and 64),
  created_at timestamptz not null default now()
);

create index if not exists rate_limit_hits_lookup_idx
  on public.rate_limit_hits (bucket, source_ip, created_at desc);

create index if not exists rate_limit_hits_pruning_idx
  on public.rate_limit_hits (created_at);

-- RLS on with no policies at all is the correct configuration here, not an
-- oversight: every reader and writer is an Edge Function holding the service
-- role key, which bypasses RLS entirely. With no policy, anon and
-- authenticated are denied outright. The revoke is belt and braces, because
-- Supabase grants ALL on new public tables to both roles by default.
alter table public.rate_limit_hits enable row level security;
revoke all on public.rate_limit_hits from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Count and record in one call
-- ---------------------------------------------------------------------------
--
-- One function rather than a select followed by an insert from the Edge
-- Function, so two simultaneous requests cannot both read the old count and
-- both be allowed through.

create or replace function public.record_rate_limit_hit(
  p_bucket         text,
  p_source_ip      text,
  p_window_seconds integer,
  p_limit          integer
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_window interval;
  v_count  integer;
begin
  if p_source_ip is null or btrim(p_source_ip) = '' then
    return true;
  end if;

  if p_window_seconds is null or p_window_seconds <= 0 or p_limit is null or p_limit < 0 then
    raise exception 'invalid_rate_limit_arguments' using errcode = '22023';
  end if;

  v_window := make_interval(secs => p_window_seconds);

  -- Pruned here rather than on a schedule, because this project has no cron
  -- and a table that only grows would eventually make the lookup the slow part
  -- of taking a payment. Done on roughly one call in a hundred: deleting on
  -- every request would add a write to every payment, and would contend for
  -- locks hardest during exactly the flood this exists to limit.
  if random() < 0.01 then
    delete from public.rate_limit_hits where created_at < now() - interval '1 day';
  end if;

  select count(*)
    into v_count
    from public.rate_limit_hits
   where bucket = p_bucket
     and source_ip = p_source_ip
     and created_at >= now() - v_window;

  if v_count >= p_limit then
    return false;
  end if;

  insert into public.rate_limit_hits (bucket, source_ip)
  values (p_bucket, p_source_ip);

  return true;
end;
$$;

comment on function public.record_rate_limit_hit(text, text, integer, integer) is
  'Records one hit for (bucket, source_ip) and returns whether the caller is still under p_limit within the trailing p_window_seconds. Counting and recording are one statement so concurrent callers cannot both pass on a stale count.';

-- A new function is granted EXECUTE to PUBLIC by default, so revoking from
-- anon and authenticated alone would leave that grant standing and the limiter
-- callable by the browser -- which could then spend somebody else's budget, or
-- read nothing but still burn rows.
revoke execute on function public.record_rate_limit_hit(text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.record_rate_limit_hit(text, text, integer, integer)
  to service_role;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20261107120000_event_volunteers.sql
-- ============================================================

-- PAWTX — volunteer sign-ups that do not need an account.
--
-- The volunteer portal already registers people for shifts, and everything it
-- produces depends on there being an account behind the signup: service_log
-- credits hours to a profile id, document_signatures proves which text that
-- person agreed to, and a certificate is built from both. That chain is the
-- reason the portal asks for an account and six signed documents before a
-- volunteer can claim anything.
--
-- A one-off event is the case that chain is too heavy for. Somebody who hears
-- about a parade on Friday and wants to help carry tables on Saturday is not
-- going to create an account and read a release first, and the organisation
-- would rather know their name and phone number than have them turn up
-- unrecorded. So this table is the low-barrier path: a name, an email, a
-- phone, against a shift that already exists.
--
-- What it deliberately does NOT do is produce hours. There is no user_id here
-- and no path from this table into service_log, because service_log.user_id is
-- `not null references profiles` and a certificate the organisation signs must
-- not rest on a row anybody could have typed. A volunteer who wants credited
-- hours still goes through the portal. 98_verify.sql and EventVolunteersAdmin
-- both say so where staff will read it.
--
-- Every statement is safe to run twice: this file gets pasted into the SQL
-- editor by hand as well as applied by `supabase db push`, and there a run
-- that fails part way through must not leave a database this file can never be
-- applied to again.

-- ---------------------------------------------------------------------------
-- event_volunteers — one row per person per shift, no account required.
-- ---------------------------------------------------------------------------

create table if not exists public.event_volunteers (
  id         uuid primary key default gen_random_uuid(),
  -- The shift carries the event, the role, the time window and the capacity,
  -- so none of it is duplicated here. `on delete cascade` matches
  -- shift_signups: these rows are a roster, not a ledger, and a deleted shift
  -- has no roster. service_log goes the other way, `on delete set null`,
  -- because credited hours outlive the schedule entry that produced them.
  shift_id   uuid not null references public.shifts (id) on delete cascade,
  full_name  text not null check (length(btrim(full_name)) between 2 and 120),
  -- Checked here as well as in the function below, because the constraint is
  -- what holds if anything ever reaches the table another way.
  email      text not null check (position('@' in email) > 1 and length(email) <= 200),
  phone      text check (length(btrim(phone)) between 7 and 40),
  -- Free text from the signup form: "can only stay until 2", "bringing my
  -- son". Short on purpose — a note to the shift lead, not a record.
  note       text check (length(note) <= 500),
  -- Mirrors shift_signups.attendance, including null meaning "the roster has
  -- not been looked at yet". No hours follow from it; it is what staff
  -- observed, and nothing more.
  attendance text check (attendance in ('attended', 'no_show')),
  -- Which side of the bilingual site they signed up from, so a later reminder
  -- can be written in it. Same reasoning as rsvps.language.
  language   text not null default 'en' check (language in ('en', 'es')),
  created_at timestamptz not null default now()
);

comment on table public.event_volunteers is
  'Volunteer sign-ups for a shift that do not require an account. Carries no user_id and feeds no hours: service_log and certificates are reachable only through the portal. Inserts go exclusively through signup_event_volunteer().';

comment on column public.event_volunteers.attendance is
  'What staff observed on the day. Unlike shift_signups.attendance this credits nothing — there is no profile to credit.';

-- One signup per address per shift. A functional index rather than a unique
-- constraint, because the address is stored as entered and compared folded:
-- the same person writing Ana@ on Friday and ana@ on Saturday is one signup,
-- and the function below turns the collision into a clean "already signed up"
-- rather than a 500.
create unique index if not exists event_volunteers_shift_email_idx
  on public.event_volunteers (shift_id, lower(email));

-- The admin screen reads a whole event at a time: every signup for every shift
-- of one event, newest first.
create index if not exists event_volunteers_shift_id_idx
  on public.event_volunteers (shift_id, created_at desc);

-- ---------------------------------------------------------------------------
-- The capacity counter, shared with shift_signups.
-- ---------------------------------------------------------------------------
--
-- A signup here occupies a real place on the shift, so it has to count against
-- the same shifts.spots_filled the portal maintains — otherwise an account
-- holder and a walk-in volunteer are each told the last place is free.
--
-- sync_shift_spots_filled() is reused rather than copied: it reads nothing but
-- NEW.shift_id / OLD.shift_id, which this table spells the same way, and the
-- semantics are identical. One function means the counter cannot come to be
-- maintained two subtly different ways.
drop trigger if exists event_volunteers_sync_count on public.event_volunteers;
create trigger event_volunteers_sync_count
  after insert or delete on public.event_volunteers
  for each row execute function public.sync_shift_spots_filled();

-- ---------------------------------------------------------------------------
-- RLS — personal data, so no anon policy of any kind.
-- ---------------------------------------------------------------------------
--
-- The site is a static bundle and the anon key ships to every visitor, so a
-- select policy for anon here would publish the name, email and phone number
-- of everyone who volunteered. There is none, and 98_verify.sql asserts it.
-- Anonymous visitors still need to write, which is what the SECURITY DEFINER
-- function below is for: it runs as its owner, so it needs no policy at all.

alter table public.event_volunteers enable row level security;

drop policy if exists "event_volunteers: admins read" on public.event_volunteers;
create policy "event_volunteers: admins read"
  on public.event_volunteers for select
  to authenticated
  using (public.is_admin());

drop policy if exists "event_volunteers: admins write" on public.event_volunteers;
create policy "event_volunteers: admins write"
  on public.event_volunteers for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- Inserts go through signup_event_volunteer() alone, so the capacity check and
-- the row are one transaction. Unlike rsvps, DELETE is left available to the
-- admin policy above: the trigger gives the place back in the same statement,
-- so a cancellation cannot leave the count overstated.
revoke insert on public.event_volunteers from anon, authenticated;

-- Marking attendance is the only edit staff make. Revoking the table-wide
-- UPDATE and granting one column back is the same mechanism that stops a user
-- setting their own profiles.role: a roster entry records what somebody wrote
-- when they signed up, and an admin should not be able to rewrite the name or
-- the phone number afterwards.
revoke update on public.event_volunteers from anon, authenticated;
grant update (attendance) on public.event_volunteers to authenticated;

-- ---------------------------------------------------------------------------
-- signup_event_volunteer — the only way in.
-- ---------------------------------------------------------------------------
--
-- Mirrors create_rsvp: lock the row that holds the capacity, check it, write,
-- and let the trigger move the counter. The lock is what makes the check mean
-- anything — two people submitting the last place at the same moment cannot
-- both read spots_filled before the other insert lands.

create or replace function public.signup_event_volunteer(
  p_shift_id  uuid,
  p_full_name text,
  p_email     text,
  p_phone     text default null,
  p_note      text default null,
  p_language  text default 'en'
)
returns public.event_volunteers
language plpgsql
security definer
set search_path = public
as $$
declare
  v_shift public.shifts;
  v_row   public.event_volunteers;
begin
  -- Validated before the lock is taken: a blank name should not make anybody
  -- else wait, and these two are the fields the form can get wrong.
  if p_full_name is null or length(btrim(p_full_name)) < 2 then
    raise exception 'invalid_volunteer_name' using errcode = 'PA010';
  end if;

  if p_email is null or position('@' in btrim(p_email)) < 2
     or length(btrim(p_email)) > 200 then
    raise exception 'invalid_volunteer_email' using errcode = 'PA011';
  end if;

  -- Locks the shift for the rest of the transaction; a concurrent signup for
  -- the same shift blocks here and re-reads the updated count. Taken before
  -- the insert, so the trigger's own UPDATE of this row is already ours.
  select * into v_shift
    from public.shifts
   where id = p_shift_id and published
   for update;

  if not found then
    raise exception 'shift_not_found' using errcode = 'PA012';
  end if;

  -- A shift still running stays open: somebody arriving an hour into a
  -- four-hour setup is exactly who this path is for. Only one that has
  -- finished is closed.
  if v_shift.ends_at <= now() then
    raise exception 'shift_over' using errcode = 'PA013';
  end if;

  -- Asked before capacity, and that order is the point: somebody who already
  -- signed up has filled a place themselves, so a full shift would otherwise
  -- tell the last volunteer to take it that there is no room — on the shift
  -- they are already on. event_volunteers_shift_email_idx is still what makes
  -- this safe against two identical submissions at once; this check is what
  -- makes the answer true.
  if exists (
    select 1 from public.event_volunteers
     where shift_id = p_shift_id
       and lower(email) = lower(btrim(p_email))
  ) then
    raise exception 'already_signed_up' using errcode = 'PA015';
  end if;

  if v_shift.spots_filled >= v_shift.spots_total then
    raise exception 'shift_full' using errcode = 'PA014';
  end if;

  begin
    insert into public.event_volunteers (shift_id, full_name, email, phone, note, language)
    values (
      p_shift_id,
      btrim(p_full_name),
      lower(btrim(p_email)),
      nullif(btrim(coalesce(p_phone, '')), ''),
      nullif(btrim(coalesce(p_note, '')), ''),
      case when p_language = 'es' then 'es' else 'en' end
    )
    returning * into v_row;
  exception when unique_violation then
    raise exception 'already_signed_up' using errcode = 'PA015';
  end;

  return v_row;
end;
$$;

comment on function public.signup_event_volunteer(uuid, text, text, text, text, text) is
  'Signs a volunteer up for one shift without an account. Holds a FOR UPDATE lock on the shift while checking capacity; the event_volunteers_sync_count trigger moves shifts.spots_filled. Raises PA010-PA015 (see src/lib/api/errors.ts).';

-- Anonymous visitors must be able to sign up; that is the whole point of this
-- path. The function validates its own input and touches nothing else, which
-- is what makes it safe to expose where a table grant would not be.
grant execute on function public.signup_event_volunteer(uuid, text, text, text, text, text)
  to anon, authenticated;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20261204120000_email_contacts.sql
-- ============================================================

-- PAWTX — one list of every address the organisation has, and a way to write to it.
--
-- Seven tables here already hold email addresses, and every one of them holds
-- the address as a field on something else: an RSVP, a donation, a contact
-- message, a volunteer application, a signature, an account. That is the right
-- shape for each of those records and the wrong shape for the question staff
-- actually ask — "who can we tell about Saturday?" — which not one of them can
-- answer. Answering it meant exporting seven lists and de-duplicating them in
-- a spreadsheet, and a spreadsheet is exactly where somebody who asked to be
-- left alone gets written to again.
--
-- So the list becomes a table, maintained by the database rather than by
-- whoever remembers to export: a trigger on each of those seven tables feeds
-- email_contacts, the row records which of them an address arrived from, and
-- `subscribed` lives on the contact rather than on any of the sources —
-- because opting out is a statement about the person, not about the form they
-- happened to fill in once.
--
-- That is the rule the whole file is built around, and the reason
-- email_contact_upsert is written the way it is: it sets `subscribed`,
-- `unsubscribed_at`, `unsubscribe_token` and `first_seen_at` on insert and
-- never on conflict, so somebody who unsubscribed in March and books an event
-- in June is recorded as having booked and stays off the list. A list that
-- quietly re-subscribes people is not one the organisation can honestly send
-- to.
--
-- email_campaigns and email_campaign_recipients are the record of what was
-- actually sent to whom. They are not an audit luxury: an Edge Function has a
-- wall-clock limit and Resend has a rate limit, so a send to a few thousand
-- addresses stops part way through by design, and the per-recipient row is
-- what lets the next call resume instead of mailing the first half twice.
--
-- Every statement is safe to run twice: this file gets pasted into the SQL
-- editor by hand as well as applied by `supabase db push`, and there a run
-- that fails part way through must not leave a database this file can never be
-- applied to again.

-- ---------------------------------------------------------------------------
-- email_contacts — one row per address, whoever it belongs to.
-- ---------------------------------------------------------------------------

create table if not exists public.email_contacts (
  id uuid primary key default gen_random_uuid(),
  -- Unique and stored folded. Every source table already compares addresses
  -- with lower() (rsvps_unique_email_per_event_idx, the event_volunteers
  -- index), and a list holding Ana@ and ana@ as two rows would mail the same
  -- person twice and honour an unsubscribe on only one of them. The
  -- `email = lower(email)` half of the CHECK is what makes the uniqueness mean
  -- anything: a unique index over a case-sensitive column does not.
  email text not null unique
    check (position('@' in email) > 1 and length(email) <= 254 and email = lower(email)),
  -- Best known name, not a canonical one. Replaced only by a non-blank value
  -- (see the upsert), because a donation row with an empty donor_name must not
  -- erase the name somebody typed on their RSVP.
  full_name text check (length(btrim(full_name)) <= 120),
  -- Which side of the bilingual site this person last came in from, so a
  -- broadcast and its unsubscribe footer can be written in it. Same reasoning
  -- as rsvps.language and event_volunteers.language.
  language text not null default 'en' check (language in ('en', 'es')),
  -- Every path this address has been seen on, not just the first. It is what
  -- the audience filters select on ("everyone who has ever volunteered"), and
  -- keeping the whole set rather than one origin is what lets somebody who
  -- donated and then applied be reached by either filter. Constrained to the
  -- known labels because a typo in a trigger argument would otherwise invent a
  -- source nobody can ever select, silently.
  sources text[] not null default '{}'
    check (sources <@ array['rsvp', 'ticket', 'donation', 'contact', 'application',
                            'event_volunteer', 'signature', 'account', 'manual']::text[]),
  -- The only field that decides whether anything is sent. Written by
  -- unsubscribe_email_contact and by an admin, never by the capture triggers.
  subscribed boolean not null default true,
  unsubscribed_at timestamptz,
  -- The credential in the unsubscribe link, and the only one that footer can
  -- carry: the person reading the email is not logged in and must not have to
  -- be. A uuid rather than the address itself, so a link that leaks (forwarded
  -- mail, a proxy's logs) cannot be turned into "is this address on the list?"
  -- for an address of the finder's choosing.
  unsubscribe_token uuid not null unique default gen_random_uuid(),
  -- Set when the provider tells us the mailbox is dead. Kept apart from
  -- `subscribed` because the two mean different things — one is the person's
  -- decision, the other a fact about their mailbox — and re-subscribing
  -- somebody must not quietly clear a bounce.
  bounced_at timestamptz,
  note text check (length(note) <= 500),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- An unsubscribe with no date, or a date against somebody still subscribed,
  -- is a row nobody can read a year later when the question is "when did they
  -- ask us to stop?". The constraint is also what stops an admin holding
  -- UPDATE on both columns setting one and forgetting the other.
  constraint email_contacts_unsubscribe_consistent
    check ((subscribed and unsubscribed_at is null) or (not subscribed and unsubscribed_at is not null))
);

comment on table public.email_contacts is
  'Every email address the organisation holds, one row each, fed by triggers on the seven source tables. Written only by email_contact_upsert and admin_add_email_contact; unsubscribes go through unsubscribe_email_contact. Personal data: no anon policy, and 98_verify.sql asserts it.';

comment on column public.email_contacts.sources is
  'Every path this address arrived on, merged, unique and sorted. Drives the audience filters in the send-broadcast function. Never narrowed: a source is only ever added.';

comment on column public.email_contacts.subscribed is
  'False means this person asked not to be emailed. email_contact_upsert never writes this column on conflict, so a later RSVP or donation cannot put them back on the list.';

comment on column public.email_contacts.unsubscribe_token is
  'The only credential the one-click unsubscribe footer carries. Not writable from the browser (see the column grant below) — rewriting it would break the unsubscribe link in mail already sitting in somebody''s inbox.';

-- For the admin list screen's "Subscribed" filter: addresses most recently
-- seen first, among the ones that can still be written to.
--
-- Be precise about what being partial costs. That screen opens on "Everyone",
-- and an unfiltered `order by last_seen_at desc` cannot use an index with a
-- WHERE clause on it — so the default view sorts the table and this index does
-- nothing for it. That is the right trade at this size, where the sort is a
-- few thousand rows, and the alternative is an index over the half of the
-- table nobody ever orders by date: the unsubscribed rows, which only grow and
-- are read by one filter that does not care what order they come in.
--
-- It is NOT what a broadcast reads. `fetchAudience` orders by `email`, because
-- `last_seen_at` moves under a running campaign every time somebody books
-- something, and a queue written in an order that shifts is a queue nobody can
-- read back.
create index if not exists email_contacts_last_seen_idx
  on public.email_contacts (last_seen_at desc)
  where subscribed;

-- Every audience except 'all' is an array overlap (`sources && array[...]`),
-- which needs GIN to be anything other than a full scan of the whole list.
create index if not exists email_contacts_sources_idx
  on public.email_contacts using gin (sources);

-- Reuses the trigger the content tables already carry. Without it `updated_at`
-- would be true only for rows the functions below touched and stale for every
-- edit an admin makes to a name or a note — which is the half of the column
-- somebody would actually be reading when they ask when this row last changed.
drop trigger if exists email_contacts_touch_updated_at on public.email_contacts;
create trigger email_contacts_touch_updated_at
  before update on public.email_contacts
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- email_campaigns + email_campaign_recipients — what was actually sent.
-- ---------------------------------------------------------------------------

create table if not exists public.email_campaigns (
  id uuid primary key default gen_random_uuid(),
  subject text not null check (length(btrim(subject)) between 1 and 200),
  -- Plain text as the admin typed it — not HTML and not markdown. The Edge
  -- Function escapes it and builds the paragraphs, so what is stored is the
  -- thing a human wrote and can be read back without a renderer.
  body text not null check (length(btrim(body)) between 1 and 20000),
  audience text not null check (audience in ('all', 'rsvp', 'donors', 'volunteers', 'contacts', 'single')),
  -- Only meaningful for audience 'single'; the constraint at the bottom makes
  -- the pair impossible to get wrong in either direction.
  audience_email text,
  -- 'sending' is the default rather than a 'draft', because a row here is only
  -- ever created by the function that is about to send. A campaign left in
  -- 'sending' is an interrupted send, and that is precisely what the browser
  -- is told to call back about.
  status text not null default 'sending' check (status in ('sending', 'sent', 'failed')),
  recipient_count integer not null default 0,
  sent_count integer not null default 0,
  failed_count integer not null default 0,
  -- A test send goes to the admin's own address only. Flagged so the campaign
  -- history does not read as though the organisation mailed everybody three
  -- times while somebody was getting the wording right.
  is_test boolean not null default false,
  -- `on delete set null`: the record of a send outlives the account of whoever
  -- sent it, the same way service_log outlives the schedule entry behind it.
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  last_error text,
  constraint email_campaigns_single_needs_email
    check (audience <> 'single' or audience_email is not null)
);

comment on table public.email_campaigns is
  'One row per broadcast. Written exclusively by the send-broadcast Edge Function with the service role; admins may read it and nothing more, because this is the record of what went out.';

create table if not exists public.email_campaign_recipients (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.email_campaigns (id) on delete cascade,
  -- `on delete set null` rather than cascade: deleting a contact must not
  -- delete the evidence that they were mailed. The address below stays on this
  -- row for the same reason — it is what was sent to, at the time it was sent.
  contact_id uuid references public.email_contacts (id) on delete set null,
  email text not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  -- Resend's id for the message, so a "did it arrive?" question can be
  -- answered from their dashboard instead of from guesswork.
  provider_id text,
  error text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  -- What makes a resumed campaign safe. One row per address per campaign means
  -- a second call cannot add a recipient the first call already sent to, and
  -- the function only ever picks up rows still 'pending'.
  unique (campaign_id, email)
);

comment on table public.email_campaign_recipients is
  'One row per address per campaign, created ''pending'' before anything is sent. The function processes only pending rows, which is what makes a retry a resume rather than a second send.';

-- The only question this table is asked: what is still pending on this
-- campaign?
create index if not exists email_campaign_recipients_campaign_status_idx
  on public.email_campaign_recipients (campaign_id, status);

-- ---------------------------------------------------------------------------
-- RLS — all three hold personal data, so none of them gets an anon policy.
-- ---------------------------------------------------------------------------
--
-- The site is a static bundle and the anon key ships to every visitor, so a
-- select policy for anon on email_contacts would publish the organisation's
-- entire mailing list — names, addresses, and the fact that a given person
-- donated — to anybody who opened the dev tools. There is none on any of the
-- three, and 98_verify.sql asserts it.
--
-- Anonymous visitors still have exactly one thing to do here: unsubscribe.
-- That goes through the email-unsubscribe Edge Function holding the service
-- role key, which bypasses RLS entirely, so it needs no policy either.

alter table public.email_contacts enable row level security;
alter table public.email_campaigns enable row level security;
alter table public.email_campaign_recipients enable row level security;

drop policy if exists "email_contacts: admins read" on public.email_contacts;
create policy "email_contacts: admins read"
  on public.email_contacts for select
  to authenticated
  using (public.is_admin());

drop policy if exists "email_contacts: admins write" on public.email_contacts;
create policy "email_contacts: admins write"
  on public.email_contacts for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "email_campaigns: admins read" on public.email_campaigns;
create policy "email_campaigns: admins read"
  on public.email_campaigns for select
  to authenticated
  using (public.is_admin());

drop policy if exists "email_campaign_recipients: admins read" on public.email_campaign_recipients;
create policy "email_campaign_recipients: admins read"
  on public.email_campaign_recipients for select
  to authenticated
  using (public.is_admin());

-- A campaign row is a claim that something was sent. Letting the browser write
-- one would let it claim a send that never happened, or delete the record of
-- one that did; both tables are written by the Edge Function with the service
-- role, which these revokes do not touch. There is deliberately no update
-- policy for `authenticated` either, so RLS already refuses an UPDATE — these
-- two verbs get the explicit revoke because Supabase grants ALL on a new
-- public table to both roles by default, and a grant standing behind a missing
-- policy is one copied "admins write" policy away from being live.
revoke insert, delete on public.email_campaigns from anon, authenticated;
revoke insert, delete on public.email_campaign_recipients from anon, authenticated;

-- Column privileges, not the policy, are what keep the two load-bearing fields
-- out of the browser's reach — the same mechanism that stops a user setting
-- their own profiles.role.
--
-- `email` is the one that matters most. send-broadcast refuses audience
-- 'single' for an address that is not already in email_contacts, and a
-- rewritable `email` column would satisfy that check for any address in the
-- world, silently, on a row that already looks legitimate.
--
-- Be clear about what that check is and is not. It is not a boundary against
-- a stolen admin session: whoever holds one can already mail all of this
-- list, and can put a new address on it through admin_add_email_contact,
-- which is SECURITY DEFINER and exists precisely so staff can add the address
-- somebody handed them on paper. What the check does is keep a mistake narrow
-- and keep the audit trail honest — every address a broadcast reaches is a
-- row somebody can point at, with a source and a date. The boundary is the
-- admin session itself, which is why `profiles.role` is settable only from
-- the dashboard and never from the client.
-- `unsubscribe_token` is the other: it is the credential in every footer
-- already delivered, and rewriting it would quietly break the unsubscribe link
-- in mail somebody received last week.
--
-- `sources`, `first_seen_at` and `last_seen_at` are left out for a quieter
-- reason: they are what the capture triggers maintain, and a column with two
-- writers is a column that stops meaning one thing.
revoke update on public.email_contacts from anon, authenticated;
grant update (full_name, language, subscribed, unsubscribed_at, note, bounced_at)
  on public.email_contacts to authenticated;

-- INSERT goes too, so that every address on this list arrives one of two
-- ways: a capture trigger, or admin_add_email_contact. That is not a security
-- boundary — the RPC will add whatever an admin asks it to, and the comment
-- above says why that is the intended design — it is a bottleneck, and the
-- value of a bottleneck is that `sources` always means something. A row
-- inserted straight through PostgREST could carry any `sources` array its
-- author liked, including one claiming the person RSVP'd to an event they
-- have never heard of, which is the record this organisation would be relying
-- on if somebody ever asked why they were emailed.
--
-- Nothing legitimate loses a path: every address arrives through a capture
-- trigger or through admin_add_email_contact, both SECURITY DEFINER and so
-- unaffected by a privilege the calling role does not hold. DELETE is
-- deliberately left granted — an admin removing somebody who asked to be
-- forgotten is a thing this table has to allow.
revoke insert on public.email_contacts from anon, authenticated;

-- ---------------------------------------------------------------------------
-- email_contact_upsert — the only writer of the list.
-- ---------------------------------------------------------------------------
--
-- Called by the capture triggers below, by admin_add_email_contact, and by the
-- backfill at the bottom of this file. Nothing else: one writer is what makes
-- "an unsubscribe is never undone" a property of the schema rather than
-- something every caller has to remember.
--
-- Returns null rather than raising for an address it cannot use. Its callers
-- are triggers on tables that take money and record signatures, so the worst
-- outcome available here is a failed insert somewhere upstream — and a donor
-- who typed their address wrong simply does not land on the list.

create or replace function public.email_contact_upsert(
  p_email     text,
  p_full_name text,
  p_language  text,
  p_source    text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email    text;
  v_name     text;
  v_language text;
  v_source   text;
  v_id       uuid;
begin
  v_email := lower(btrim(coalesce(p_email, '')));

  -- Deliberately not a full address grammar: this is the gate in front of the
  -- table's CHECK, and everything it rejects is something the CHECK would
  -- otherwise turn into an error instead of a skipped row. Whitespace is in
  -- there because a pasted "Ana Ramirez <ana@example.org>" arrives as one
  -- string and is not an address.
  if position('@' in v_email) < 2
     or v_email like '%@'
     or length(v_email) > 254
     or v_email ~ '\s' then
    return null;
  end if;

  v_source := btrim(coalesce(p_source, ''));
  if v_source not in ('rsvp', 'ticket', 'donation', 'contact', 'application',
                      'event_volunteer', 'signature', 'account', 'manual') then
    -- A wiring mistake, not bad input: every caller passes a literal. Raised
    -- rather than coerced to 'manual', because a mislabelled source is an
    -- audience filter quietly missing people with nothing to say so. The
    -- capture trigger turns this into a warning in the Postgres log.
    raise exception 'unknown_email_contact_source: %', p_source using errcode = '22023';
  end if;

  -- Truncated rather than rejected: a 200-character pasted name should cost
  -- its own tail, not the address it came in with.
  v_name := nullif(btrim(left(btrim(coalesce(p_full_name, '')), 120)), '');

  -- An unrecognised language becomes "not stated" rather than English, which
  -- is what matters on conflict below: donations, contact messages and
  -- signatures carry no language at all, and the alternative would reset a
  -- Spanish speaker to English every time they used one of those forms.
  v_language := lower(btrim(coalesce(p_language, '')));
  if v_language not in ('en', 'es') then
    v_language := null;
  end if;

  insert into public.email_contacts as c (email, full_name, language, sources)
  values (v_email, v_name, coalesce(v_language, 'en'), array[v_source])
  on conflict (email) do update
     set full_name = coalesce(nullif(btrim(excluded.full_name), ''), c.full_name),
         -- v_language, not excluded.language: the column is `not null`, so
         -- excluded.language is never null and a coalesce on it could only
         -- ever overwrite. The variable is the only thing able to say "this
         -- source did not state a language".
         language = coalesce(v_language, c.language),
         -- Merged, de-duplicated and sorted, so the stored order is one thing
         -- and a contact reached by two forms carries both labels. The
         -- variable again rather than excluded.sources, which holds the same
         -- single element: a sub-select in this clause can certainly see the
         -- existing row by its alias, and there is no reason to find out the
         -- hard way whether it can also see the excluded one.
         sources = (
           select array_agg(distinct s order by s)
             from unnest(c.sources || array[v_source]) as s
         ),
         last_seen_at = now(),
         updated_at = now()
  returning c.id into v_id;

  -- Note what is missing from that SET list, and that it is missing on
  -- purpose: subscribed, unsubscribed_at, unsubscribe_token and
  -- first_seen_at. Adding any one of them would mean an address that
  -- unsubscribed in March is back on the list the moment its owner books an
  -- event in June — which is both the thing people complain about and the
  -- thing CAN-SPAM does not forgive.
  return v_id;
end;
$$;

comment on function public.email_contact_upsert(text, text, text, text) is
  'Records one address against one source, merging the name, language and source list into any existing row. Returns null for an unusable address rather than raising. Never writes subscribed, unsubscribed_at, unsubscribe_token or first_seen_at on conflict — an unsubscribe is permanent.';

-- A new function is granted EXECUTE to PUBLIC by default, so revoking from
-- anon and authenticated alone would leave that grant standing and the list
-- writable from the browser: anybody holding the anon key could add addresses,
-- overwrite the stored name of an existing contact, or flip somebody's
-- language. The triggers and the backfill reach it as the definer; the Edge
-- Functions reach it with the service role.
revoke execute on function public.email_contact_upsert(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.email_contact_upsert(text, text, text, text)
  to service_role;

-- ---------------------------------------------------------------------------
-- email_contacts_capture — one trigger function for all seven sources.
-- ---------------------------------------------------------------------------
--
-- Generic on purpose. Seven near-identical trigger functions would be seven
-- places to forget the exception handler at the bottom, and that handler is
-- the whole point: recording a mailing-list address is the least important
-- thing happening in any of these transactions, and a failure here must never
-- roll back an RSVP, a donation, a signature or somebody's shift signup.
--
-- The arguments come from TG_ARGV rather than being inferred from the table,
-- because the column names genuinely differ: donations spells it donor_email,
-- document_signatures signer_email, rsvps carries two.
--
-- Getting one wrong is silent, and the comment that used to stand here claimed
-- the opposite. The lookup below is a json one, so a column that is not there
-- yields null, the upsert declines a row with no address, and nothing is
-- raised — no error, not even the warning at the bottom of this function. A
-- source whose column is renamed therefore stops feeding the list and says so
-- nowhere. These four lines are the record of which column each trigger reads,
-- and the first place to look when one source stops arriving.
--   TG_ARGV[0]  source label
--   TG_ARGV[1]  email column
--   TG_ARGV[2]  name column, or '' when the table has none
--   TG_ARGV[3]  language column, or '' when the table has none

create or replace function public.email_contacts_capture()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row      jsonb;
  v_email    text;
  v_name     text;
  v_language text;
begin
  -- to_jsonb(new) rather than dynamic SQL: the row is already in hand, and a
  -- json lookup of a column that does not exist yields null instead of an
  -- error nobody sees until a donation fails.
  v_row := to_jsonb(new);

  v_email := v_row ->> tg_argv[1];
  if coalesce(tg_argv[2], '') <> '' then
    v_name := v_row ->> tg_argv[2];
  end if;
  if coalesce(tg_argv[3], '') <> '' then
    v_language := v_row ->> tg_argv[3];
  end if;

  perform public.email_contact_upsert(v_email, v_name, v_language, tg_argv[0]);
  return new;
exception when others then
  -- Swallowed, but loudly. The warning reaches the Postgres log, where whoever
  -- is asking "why is this address not on the list" will find it; the
  -- transaction that was actually doing something carries on.
  raise warning 'email_contacts_capture(%) on %: %', tg_argv[0], tg_table_name, sqlerrm;
  return new;
end;
$$;

comment on function public.email_contacts_capture() is
  'Generic AFTER trigger feeding email_contacts from any source table. TG_ARGV is (source, email column, name column or '''', language column or ''''). Swallows its own errors by design: no mailing-list write may roll back the row that produced it.';

revoke execute on function public.email_contacts_capture()
  from public, anon, authenticated;
grant execute on function public.email_contacts_capture()
  to service_role;

-- The seven sources. Each is AFTER (the row exists before it is read) and FOR
-- EACH ROW (the address is per row).

-- An account's address — the one source that is not a one-off form.
-- handle_new_user() inserts the profile during signup, so this fires inside
-- that function's transaction, and a failure here without the handler above
-- would break signing up.
drop trigger if exists profiles_capture_email_contact on public.profiles;
create trigger profiles_capture_email_contact
  after insert on public.profiles
  for each row
  execute function public.email_contacts_capture('account', 'email', 'full_name');

-- Bookings. rsvps has INSERT revoked from both roles and is written only by
-- create_rsvp (SECURITY DEFINER) and by the webhook with the service role — a
-- trigger covers both paths, which is the reason none of this lives in the
-- application code.
drop trigger if exists rsvps_capture_email_contact on public.rsvps;
create trigger rsvps_capture_email_contact
  after insert on public.rsvps
  for each row
  execute function public.email_contacts_capture('rsvp', 'email', 'full_name', 'language');

-- A paid seat, recorded as its own source so "everyone who has ever bought a
-- ticket" is answerable. Same row, second label: 'rsvp' is already on the
-- contact from the insert above, and sources is a set.
--
-- `update of payment_status` narrows this to statements that mention the
-- column, and the WHEN clause narrows it to the transition — mark_rsvp_paid
-- runs again on a re-send and the refund path writes the column too, and there
-- is no reason to touch the contact when the status was already 'paid'.
drop trigger if exists rsvps_capture_ticket_email_contact on public.rsvps;
create trigger rsvps_capture_ticket_email_contact
  after update of payment_status on public.rsvps
  for each row
  when (new.payment_status = 'paid' and old.payment_status is distinct from 'paid')
  execute function public.email_contacts_capture('ticket', 'email', 'full_name', 'language');

-- Donations, written by the Stripe webhook with the service role and in two
-- steps: a pending row when Checkout opens, then an update to 'paid'. Both are
-- captured, because somebody who began a donation gave the organisation their
-- address whether or not the card went through — and the update is what
-- refreshes last_seen_at for the one that did. donor_email is nullable (a
-- Checkout session can complete without one), hence the WHEN clause: the
-- upsert would return null anyway, but there is no point waking it.
drop trigger if exists donations_capture_email_contact on public.donations;
create trigger donations_capture_email_contact
  after insert or update of status, donor_email on public.donations
  for each row
  when (new.donor_email is not null)
  execute function public.email_contacts_capture('donation', 'donor_email', 'donor_name');

drop trigger if exists contact_messages_capture_email_contact on public.contact_messages;
create trigger contact_messages_capture_email_contact
  after insert on public.contact_messages
  for each row
  execute function public.email_contacts_capture('contact', 'email', 'full_name');

drop trigger if exists volunteer_applications_capture_email_contact on public.volunteer_applications;
create trigger volunteer_applications_capture_email_contact
  after insert on public.volunteer_applications
  for each row
  execute function public.email_contacts_capture('application', 'email', 'full_name');

drop trigger if exists event_volunteers_capture_email_contact on public.event_volunteers;
create trigger event_volunteers_capture_email_contact
  after insert on public.event_volunteers
  for each row
  execute function public.email_contacts_capture('event_volunteer', 'email', 'full_name', 'language');

-- Signatures, a guardian's included: signer_email is whoever actually signed,
-- and a parent who put their address on a consent form for their child is
-- somebody the organisation holds an address for and has a reason to write to.
-- The signature itself stays untouched — this reads it and nothing more.
drop trigger if exists document_signatures_capture_email_contact on public.document_signatures;
create trigger document_signatures_capture_email_contact
  after insert on public.document_signatures
  for each row
  execute function public.email_contacts_capture('signature', 'signer_email', 'signer_name');

-- ---------------------------------------------------------------------------
-- admin_add_email_contact — the one address that does not come from a form.
-- ---------------------------------------------------------------------------
--
-- Somebody met at a community meeting who said "put me on your list". The only
-- hand-written entry point, and the only one of these four functions the
-- browser may call — so it checks is_admin() itself rather than leaning on the
-- policy: it is SECURITY DEFINER, which means RLS on email_contacts does not
-- apply to anything it does.

create or replace function public.admin_add_email_contact(
  p_email     text,
  p_full_name text default null,
  p_language  text default 'en'
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  if not public.is_admin() then
    raise exception 'admin_only' using errcode = '42501';
  end if;

  v_id := public.email_contact_upsert(p_email, p_full_name, p_language, 'manual');

  -- The silence that is right for a trigger is wrong here. A person typed this
  -- address into a form and is watching the result; returning null would
  -- render as a successful save of a contact that does not exist.
  if v_id is null then
    raise exception 'invalid_email_address' using errcode = '22023';
  end if;

  return v_id;
end;
$$;

comment on function public.admin_add_email_contact(text, text, text) is
  'Adds one address to the mailing list by hand, source ''manual''. Checks is_admin() internally because SECURITY DEFINER bypasses the RLS policy on email_contacts. Raises 42501 for a non-admin and 22023 for an unusable address.';

revoke execute on function public.admin_add_email_contact(text, text, text)
  from public, anon;
grant execute on function public.admin_add_email_contact(text, text, text)
  to authenticated;

-- ---------------------------------------------------------------------------
-- unsubscribe_email_contact — by token, for somebody who is not logged in.
-- ---------------------------------------------------------------------------
--
-- Called only by the email-unsubscribe Edge Function, which is deployed with
-- --no-verify-jwt because the person clicking the footer of an email has no
-- session and must not need one. That is why the token is a uuid and why this
-- function takes nothing else: the link in the mail is the whole proof.
--
-- Returns the row whether or not anything changed, so the page can honestly
-- say "already done" instead of pretending to act. Returns no rows at all for
-- a token that does not exist — the page then shows the same neutral text,
-- which is what stops the endpoint answering "is this token real?".

create or replace function public.unsubscribe_email_contact(p_token uuid)
returns table (email text, language text, already boolean)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  -- `before` reads the row under the statement's own snapshot, so it still
  -- sees the pre-update value and `already` answers "had they done this before
  -- today?". `done` is a data-modifying CTE: Postgres runs it to completion
  -- whether or not the primary query reads its output, which is what lets the
  -- update and the report be one statement.
  with before as (
    select c.email, c.language, not c.subscribed as already
      from public.email_contacts c
     where c.unsubscribe_token = p_token
  ),
  done as (
    update public.email_contacts c
       set subscribed = false,
           unsubscribed_at = now()
     where c.unsubscribe_token = p_token
       and c.subscribed
    returning c.id
  )
  select b.email, b.language, b.already from before b;
end;
$$;

comment on function public.unsubscribe_email_contact(uuid) is
  'Unsubscribes the contact holding this token and returns its address, language, and whether it was already unsubscribed. No rows for an unknown token, so the public page cannot be used to test tokens. Called only by the email-unsubscribe Edge Function with the service role.';

-- Not callable from the browser, and this one is worth being plain about: with
-- EXECUTE left to PUBLIC, anybody holding the anon key could sit and guess
-- tokens, and every hit would unsubscribe a real person from a list they did
-- want to be on. That is reversible only by hand, by an admin who has no way
-- of knowing it was not the person's own choice.
revoke execute on function public.unsubscribe_email_contact(uuid)
  from public, anon, authenticated;
grant execute on function public.unsubscribe_email_contact(uuid)
  to service_role;

-- ---------------------------------------------------------------------------
-- Backfill — everything already in the database, oldest first.
-- ---------------------------------------------------------------------------
--
-- The triggers above only see rows written from now on, and the whole reason
-- this feature exists is the months of addresses already here. Fed through
-- email_contact_upsert rather than inserted directly, so the merge rules and
-- the validation are the same ones every future row goes through — there is no
-- second definition of what a contact is.
--
-- Oldest first, so the newest row wins each field it states: somebody who
-- booked in July as "A. Ramirez" in English and volunteered in November as
-- "Ana Ramirez" in Spanish ends up as the November version. Re-running the
-- whole file is safe and lands on the same answer.

do $$
declare
  v_row record;
begin
  -- Collected once into a temp table rather than queried twice, because the
  -- correction at the end needs the same seven branches and two copies of a
  -- union like this is two places to forget a source. `on commit drop`
  -- because the SQL editor runs this file as a single transaction.
  create temp table pawtx_email_backfill on commit drop as
    -- profiles states no language — the account carries none — and passing
    -- 'en' here would reset a Spanish speaker who happens to have an account.
    select p.email::text as email, p.full_name::text as full_name,
           null::text as language, 'account'::text as source,
           p.joined_at as seen_at
      from public.profiles p
    union all
    select r.email, r.full_name, r.language, 'rsvp', r.created_at
      from public.rsvps r
    union all
    -- Only the bookings Stripe actually took money for, dated by the payment
    -- rather than by the booking.
    select r.email, r.full_name, r.language, 'ticket', coalesce(r.paid_at, r.created_at)
      from public.rsvps r
     where r.payment_status = 'paid'
    union all
    select d.donor_email, d.donor_name, null, 'donation', d.created_at
      from public.donations d
     where d.donor_email is not null
    union all
    select m.email, m.full_name, null, 'contact', m.created_at
      from public.contact_messages m
    union all
    select a.email, a.full_name, null, 'application', a.created_at
      from public.volunteer_applications a
    union all
    select v.email, v.full_name, v.language, 'event_volunteer', v.created_at
      from public.event_volunteers v
    union all
    select s.signer_email, s.signer_name, null, 'signature', s.signed_at
      from public.document_signatures s;

  for v_row in
    select email, full_name, language, source, seen_at
      from pawtx_email_backfill
     where email is not null and seen_at is not null
     order by seen_at
  loop
    perform public.email_contact_upsert(v_row.email, v_row.full_name, v_row.language, v_row.source);
  end loop;

  -- The loop stamped first_seen_at and last_seen_at with now(), because that
  -- is what email_contact_upsert does and it is deliberately the only writer
  -- of those two columns. For rows invented out of months of history that is a
  -- false statement, and not a harmless one: the admin list and the subscribed
  -- index are both ordered by last_seen_at, so July's RSVPs would read as
  -- today's news and nobody could tell the oldest corner of the list from the
  -- newest. So the backfill — and only the backfill — corrects the two from
  -- the timestamps it has just read.
  update public.email_contacts c
     set first_seen_at = s.first_seen_at,
         last_seen_at = s.last_seen_at
    from (
      select lower(btrim(email)) as email,
             min(seen_at) as first_seen_at,
             max(seen_at) as last_seen_at
        from pawtx_email_backfill
       where email is not null and seen_at is not null
       group by 1
    ) s
   where s.email = c.email
     and (c.first_seen_at <> s.first_seen_at or c.last_seen_at <> s.last_seen_at);
end $$;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20261206120000_email_lists.sql
-- ============================================================

-- PAWTX — lists somebody makes by hand, and the batch a send has already claimed.
--
-- Two unrelated-looking things in one migration, for one reason: both are
-- about a broadcast knowing exactly who it is for.
--
-- The lists come first. email_contacts.sources answers "how did this address
-- reach us", and the audience filters built on it are the five questions the
-- database can answer by itself — attendees, donors, volunteers, enquiries,
-- everyone. What it cannot answer is the question staff actually arrive with:
-- "the fourteen people from the Thursday reading group". That grouping exists
-- nowhere in the data, because nothing on this site records it; it exists in
-- somebody's head, and until now the only way to act on it was to pick the
-- single-address audience fourteen times. email_lists is where that knowledge
-- goes, so it can be reused next month instead of being reconstructed.
--
-- A list is deliberately NOT a source. `sources` is the record of what a
-- person did — it is what the organisation would point at if somebody ever
-- asked why they were emailed — and a staff member putting an address in a
-- group is not something that person did. Membership therefore lives in its
-- own table, and the two never mix.
--
-- Nor does membership override a subscription. email_list_members holds
-- contact ids and nothing else about the contact: `subscribed` stays on
-- email_contacts, and every send still reads it there. A list is a way of
-- narrowing who gets written to, never a way of widening it.
--
-- The second half is `email_campaign_recipients.batch_key`, which closes the
-- one duplicate-delivery window the previous migration left open and
-- documented. The send-broadcast function posts a hundred messages under an
-- Idempotency-Key derived from exactly those hundred recipients, so a retry of
-- the same set is a replay rather than a second delivery. The gap was that the
-- set could legitimately change between the attempt and the retry: somebody
-- unsubscribing from the footer of this very mailing drops out of it, the key
-- is then computed over ninety-nine, Resend has never seen that key, and
-- ninety-nine people who already have the letter receive it again.
--
-- A key the code recomputes cannot be stable. One written down before the
-- request goes out can be, and that is all this column is: the batch's own
-- claim on its rows, so a later pass reconstructs the request instead of
-- recomputing it.

-- ---------------------------------------------------------------------------
-- email_lists — a grouping staff invented, with a name they chose.
-- ---------------------------------------------------------------------------

create table if not exists public.email_lists (
  id uuid primary key default gen_random_uuid(),
  -- Short enough to read in a dropdown, which is the only place it appears.
  name text not null check (length(btrim(name)) between 1 and 80),
  -- What this list is for, for whoever opens the panel in a year's time and
  -- finds a list called "Thursday group" with nineteen people in it.
  description text check (length(description) <= 300),
  -- `default auth.uid()` with no INSERT privilege on the column (see the
  -- grants below): the browser cannot state who created a list, and does not
  -- have to, because Postgres already knows. `on delete set null` for the same
  -- reason email_campaigns.created_by uses it — the list outlives the account
  -- of whoever made it.
  created_by uuid default auth.uid() references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.email_lists is
  'A grouping of contacts that staff made by hand, reusable as a broadcast audience. Not a source: membership is not something the person did, which is why it is not written into email_contacts.sources.';

-- Case- and space-insensitive, because the whole value of a named list is
-- picking it out of a dropdown a month later. "Thursday group" and "thursday
-- group " as two rows is a trap: the audience selector shows both, they are
-- never both current, and somebody eventually sends to the wrong one.
create unique index if not exists email_lists_name_key
  on public.email_lists (lower(btrim(name)));

drop trigger if exists email_lists_touch_updated_at on public.email_lists;
create trigger email_lists_touch_updated_at
  before update on public.email_lists
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- email_list_members — who is in one.
-- ---------------------------------------------------------------------------

create table if not exists public.email_list_members (
  list_id uuid not null references public.email_lists (id) on delete cascade,
  -- `on delete cascade`, unlike email_campaign_recipients.contact_id which is
  -- `set null`. The difference is what the row is: a recipient row is evidence
  -- that a letter was sent and has to outlive the contact, while a membership
  -- row is a statement about somebody currently on the list and means nothing
  -- once they are gone.
  contact_id uuid not null references public.email_contacts (id) on delete cascade,
  added_by uuid default auth.uid() references public.profiles (id) on delete set null,
  added_at timestamptz not null default now(),
  -- The pair is the identity of the row, so adding the same person twice is a
  -- no-op the database enforces rather than a duplicate the import has to
  -- remember to look for.
  primary key (list_id, contact_id)
);

comment on table public.email_list_members is
  'One row per contact per list. The primary key makes a second add a no-op. Holds no copy of the address or of `subscribed` — both are read from email_contacts at send time, so membership can never put somebody who opted out back into a mailing.';

-- The primary key already serves "who is in this list". This index serves the
-- other direction — "which lists is this address in" — which is what the
-- panel shows on a contact row and what a deleted contact cascades through.
create index if not exists email_list_members_contact_idx
  on public.email_list_members (contact_id);

-- ---------------------------------------------------------------------------
-- email_campaigns — a list is now something a broadcast can be addressed to.
-- ---------------------------------------------------------------------------

alter table public.email_campaigns
  add column if not exists audience_list_id uuid references public.email_lists (id) on delete set null;

-- The name as it was when the send went out, kept beside the id on purpose.
-- The id is a live reference and goes null the day somebody tidies up their
-- lists; the campaign history is a record of what happened, and "sent to a
-- list" with no name is not one. Written by the Edge Function from the list it
-- actually resolved, never by the browser.
alter table public.email_campaigns
  add column if not exists audience_list_name text
    check (audience_list_name is null or length(btrim(audience_list_name)) between 1 and 80);

comment on column public.email_campaigns.audience_list_id is
  'Which list this broadcast was addressed to, for audience ''list''. Goes null if the list is later deleted — audience_list_name is what keeps the history readable.';

-- The audience CHECK has to grow by one value, and the constraint behind it
-- was written inline, which means its name is Postgres's own invention.
-- Dropping a name that is not there succeeds silently and would leave the old
-- constraint standing, so every send to a list would fail on a check nobody
-- could find — hence finding it rather than assuming it.
--
-- Found by the column it covers, not by its text. `email_campaigns` has two
-- check constraints mentioning both `audience` and 'single' — the IN list, and
-- the one requiring an address when the audience *is* 'single' — and a match
-- on the definition would have dropped the second one too, quietly removing
-- the rule that keeps `audience_email` from being null on a one-address send.
-- `conkey` tells them apart for certain: the IN list covers exactly one
-- column, the pairing rule covers two. The 'contacts' test is a second,
-- independent reading of the same conclusion.
do $$
declare
  v_name text;
  v_attnum smallint;
begin
  select a.attnum into v_attnum
    from pg_attribute a
    join pg_class rel on rel.oid = a.attrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
   where nsp.nspname = 'public'
     and rel.relname = 'email_campaigns'
     and a.attname = 'audience'
     and not a.attisdropped;

  if v_attnum is null then
    raise exception 'email_campaigns.audience is missing — run the mailing-list migration first';
  end if;

  for v_name in
    select con.conname
      from pg_constraint con
      join pg_class rel on rel.oid = con.conrelid
      join pg_namespace nsp on nsp.oid = rel.relnamespace
     where nsp.nspname = 'public'
       and rel.relname = 'email_campaigns'
       and con.contype = 'c'
       and con.conkey = array[v_attnum]::smallint[]
       and pg_get_constraintdef(con.oid) like '%''contacts''%'
  loop
    execute format('alter table public.email_campaigns drop constraint %I', v_name);
  end loop;
end $$;

alter table public.email_campaigns
  add constraint email_campaigns_audience_check
  check (audience in ('all', 'rsvp', 'donors', 'volunteers', 'contacts', 'single', 'list'));

-- Paired with the *name*, not with the id. Pairing it with the id would make
-- the `on delete set null` above impossible to execute — Postgres checks this
-- constraint on the update the foreign key performs — and deleting a list that
-- has ever been sent to would fail with a message about a check constraint,
-- which is nobody's idea of why.
alter table public.email_campaigns
  drop constraint if exists email_campaigns_list_needs_name;
alter table public.email_campaigns
  add constraint email_campaigns_list_needs_name
  check (audience <> 'list' or audience_list_name is not null);

-- ---------------------------------------------------------------------------
-- email_campaign_recipients.batch_key — the batch's claim on its own rows.
-- ---------------------------------------------------------------------------
--
-- Written by send-broadcast onto exactly the rows it is about to post, before
-- it posts them, and never cleared afterwards: on a row that was sent it is
-- the record of which request carried it, which is the first thing worth
-- knowing when one person out of a hundred says the letter never arrived.
--
-- What makes it load-bearing is the read. The function groups the pending rows
-- it finds by this column, so a batch a previous pass claimed is reconstructed
-- as that exact set rather than re-sliced out of a queue that has moved — and
-- the Idempotency-Key it carries is therefore the same one Resend already
-- answered, which is what makes the retry a replay.
--
-- No index. The only query that reads it already has one: `pending` rows of
-- one campaign come back through email_campaign_recipients_campaign_status_idx
-- and the grouping happens in memory, over at most a thousand rows.
alter table public.email_campaign_recipients
  add column if not exists batch_key text
    check (batch_key is null or length(batch_key) between 1 and 255);

comment on column public.email_campaign_recipients.batch_key is
  'The Idempotency-Key of the Resend request this row was posted in, written before the request goes out. Lets a later pass rebuild the same batch instead of recomputing it, so a retry replays rather than delivering twice.';

-- ---------------------------------------------------------------------------
-- RLS — a list names people, so it is as private as the list of addresses.
-- ---------------------------------------------------------------------------
--
-- Neither table gets an anon policy. email_list_members is the obvious half:
-- a contact id is a handle on a row that holds somebody's name and address.
-- email_lists is the less obvious one, and it is private for a reason worth
-- writing down — "Lapsed donors", "Difficult parents", "Board candidates" are
-- the kind of names staff give groupings, and the names alone would say more
-- about the people in them than the addresses do.
--
-- Unlike email_contacts, these two are written from the browser: making a list
-- IS the feature. So `authenticated` keeps INSERT and DELETE, both gated on
-- is_admin() by the policies, and the column grants below decide which fields
-- it may state.

alter table public.email_lists enable row level security;
alter table public.email_list_members enable row level security;

drop policy if exists "email_lists: admins read" on public.email_lists;
create policy "email_lists: admins read"
  on public.email_lists for select
  to authenticated
  using (public.is_admin());

drop policy if exists "email_lists: admins write" on public.email_lists;
create policy "email_lists: admins write"
  on public.email_lists for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "email_list_members: admins read" on public.email_list_members;
create policy "email_list_members: admins read"
  on public.email_list_members for select
  to authenticated
  using (public.is_admin());

drop policy if exists "email_list_members: admins write" on public.email_list_members;
create policy "email_list_members: admins write"
  on public.email_list_members for all
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- Column privileges again, and for the same reason as on email_contacts: a
-- policy decides who may write, column grants decide what they may say.
--
-- `created_by` and `added_by` are the fields in question. Both default to
-- auth.uid(), and neither is insertable — so "who made this list" and "who put
-- this person in it" are statements by the database about the session that did
-- it, not claims the request got to make. That is the whole value of having
-- them: a provenance field the client can set is a provenance field that
-- records whatever the client preferred.
--
-- The timestamps go the same way, for the quieter version of the same reason:
-- they default to now(), and a client-supplied `added_at` would be the one
-- piece of this table that cannot be trusted to mean when it happened.
revoke insert, update on public.email_lists from anon, authenticated;
grant insert (name, description) on public.email_lists to authenticated;
grant update (name, description) on public.email_lists to authenticated;

-- Nothing on a membership row is editable: it is a pair of ids and two stamps,
-- and changing either id would be removing one membership and adding another
-- while keeping the original `added_at`. Remove and add instead — that is what
-- DELETE and INSERT are for, and the record then says when it actually
-- happened.
revoke insert, update on public.email_list_members from anon, authenticated;
grant insert (list_id, contact_id) on public.email_list_members to authenticated;

-- anon has no policy on either table, so RLS already refuses everything. These
-- revokes are for the same reason the ones on email_campaigns are: Supabase
-- grants ALL on a new public table to every role by default, and a grant
-- sitting behind a missing policy is one copied policy away from being live.
revoke delete on public.email_lists from anon;
revoke delete on public.email_list_members from anon;

-- ============================================================
-- ФАЙЛ: supabase/migrations/20261219120000_ramadan_calendar.sql
-- ============================================================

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

-- ============================================================
-- ФАЙЛ: supabase/migrations/20261219230000_ramadan_password_where.sql
-- ============================================================

-- =============================================================================
-- Ramadan calendar: setting the shared password failed on Supabase.
--
-- admin_set_ramadan_password() updated the one ramadan_settings row with no
-- WHERE clause. Supabase loads pg-safeupdate for API sessions, which refuses
-- any UPDATE or DELETE without one ("UPDATE requires a WHERE clause"), so the
-- admin screen only said the change was not saved. Same function, now naming
-- the row. Safe to run more than once; privileges carry over.
-- =============================================================================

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
         password_version = password_version + 1
   where id;

  if not found then
    raise exception 'not_configured' using errcode = 'PA021';
  end if;
end;
$$;

comment on function public.admin_set_ramadan_password(text) is
  'Admin only: sets the shared Ramadan password (6-72 characters, stored as a bcrypt hash) and locks out every browser that entered the previous one. PA036 for a bad length, PA021 when the settings row is missing.';

-- ============================================================
-- ФАЙЛ: supabase/seed.sql
-- ============================================================

-- PAWTX seed data — the former contents of src/data/mockData.ts.
--
-- Run automatically by `supabase db reset` locally. NOT run by `db push`, so
-- production is seeded once, deliberately, with `supabase db reset --linked`
-- or by pasting this into the SQL editor.
--
-- IDs are fixed rather than generated so reseeding is idempotent and so the
-- same rows can be referenced from shifts below.
--
-- `image_key` values index the IMAGES registry in src/data/mockData.ts, which
-- maps them to content-hashed bundled WebP files. Admin-uploaded photos will
-- instead populate `image_url`. See the header of the init migration.
--
-- Times are wall-clock Central (America/Chicago) — the timezone PAWTX
-- operates in — converted to timestamptz on insert.

-- ---------------------------------------------------------------------------
-- events
-- ---------------------------------------------------------------------------

insert into public.events (
  id, title, title_es, description, description_es,
  starts_at, ends_at, location, category,
  total_spots, reserved_spots, image_key, status, featured
) values
(
  '11111111-0000-4000-8000-000000000001',
  'International Cooking Class: Authentic Rendang & Asian Flavors',
  'Clase Internacional de Cocina: Rendang Auténtico y Sabores Asiáticos',
  'Hands-on culinary workshop guided by local community chefs. Learn spice blending, authentic cooking techniques, and share a communal dinner.',
  'Taller culinario práctico guiado por chefs locales. Aprende combinación de especias, técnicas auténticas y comparte una cena comunitaria.',
  timestamp '2026-08-15 17:30' at time zone 'America/Chicago',
  timestamp '2026-08-15 20:30' at time zone 'America/Chicago',
  'Odessa Community Kitchen, 1200 N Texas Ave, Odessa, TX',
  'cooking', 20, 8, 'cookingClass', 'upcoming', true
),
(
  '11111111-0000-4000-8000-000000000002',
  'Ladies Coffee & Cultural Exchange Night',
  'Noche de Café y Intercambio Cultural para Mujeres',
  'A cozy evening for women of all backgrounds to meet, enjoy coffee & traditional pastries, and build lasting friendships in West Texas.',
  'Una acogedora velada para que mujeres de todos los orígenes se conozcan, disfruten de café y repostería tradicional, y creen amistades duraderas.',
  timestamp '2026-08-20 18:30' at time zone 'America/Chicago',
  timestamp '2026-08-20 20:30' at time zone 'America/Chicago',
  'Midland Community Center, 2000 W Wadley Ave, Midland, TX',
  'cultural', 25, 17, 'coffeeNight', 'upcoming', true
),
(
  -- Deliberately at capacity (150/150) so the "event full" path stays testable.
  '11111111-0000-4000-8000-000000000003',
  'West Texas International Heritage Parade & Festival',
  'Desfile y Festival Internacional de la Herencia del Oeste de Tejas',
  'Annual flagship celebration featuring cultural booths (Tajikistan, Kenya, Mexico, USA), traditional dance performances, parade, and global cuisine.',
  'Celebración anual principal con stands culturales (Tayikistán, Kenia, México, EE. UU.), bailes tradicionales, desfile y gastronomía global.',
  timestamp '2026-09-12 10:00' at time zone 'America/Chicago',
  timestamp '2026-09-12 16:00' at time zone 'America/Chicago',
  'Noel Heritage Plaza, Downtown Odessa, TX',
  'cultural', 150, 150, 'parade', 'upcoming', true
),
(
  '11111111-0000-4000-8000-000000000004',
  'Peace & Diversity Seminar: Building Bridges in West Texas',
  'Seminario de Paz y Diversidad: Construyendo Puentes en el Oeste de Tejas',
  'An interactive discussion on community integration, interfaith dialogue, and civil engagement hosted by West Texas educators and leaders.',
  'Una discusión interactiva sobre integración comunitaria, diálogo interfe y participación civil con educadores y líderes de Tejas.',
  timestamp '2026-09-22 18:00' at time zone 'America/Chicago',
  timestamp '2026-09-22 20:00' at time zone 'America/Chicago',
  'UT Permian Basin Lecture Hall, Odessa, TX',
  'seminars', 60, 35, 'seminar', 'upcoming', false
),
(
  '11111111-0000-4000-8000-000000000005',
  'Fall Family Food & Warm Clothing Emergency Relief Drive',
  'Campaña de Ayuda de Alimentos y Ropa de Invierno para Familias',
  'Community outreach drive collecting non-perishable goods, jackets, and emergency support boxes for West Texas families in need.',
  'Campaña de apoyo comunitario recolectando alimentos no perecederos, abrigos y cajas de ayuda para familias necesitadas.',
  timestamp '2026-10-03 09:00' at time zone 'America/Chicago',
  timestamp '2026-10-03 14:00' at time zone 'America/Chicago',
  'Peace Academy Volunteer Center, Midland, TX',
  'relief', 40, 12, 'reliefDrive', 'upcoming', false
)
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- gallery_items
-- ---------------------------------------------------------------------------

insert into public.gallery_items (
  id, title, title_es, caption, caption_es, category, image_key, taken_on, location, sort_order
) values
(
  '22222222-0000-4000-8000-000000000001',
  'Heritage Parade on the Green', 'Desfile de la Herencia en la Plaza',
  'Children and volunteers leading the West Texas International Heritage Parade with American and Texas state flags.',
  'Niños y voluntarios liderando el Desfile Internacional de la Herencia con banderas de EE. UU. y Tejas.',
  'cultural', 'parade', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 1
),
(
  '22222222-0000-4000-8000-000000000002',
  'Different Cultures, One Community', 'Diferentes Culturas, Una Sola Comunidad',
  'Diverse community volunteers coming together with handmade signs celebrating unity in diversity across Midland & Odessa.',
  'Voluntarios comunitarios reunidos con carteles hechos a mano celebrando la unidad en la diversidad.',
  'cultural', 'communitySign', date '2025-09-01', 'Midland Community Park, TX', 2
),
(
  '22222222-0000-4000-8000-000000000003',
  'Tajikistan Cultural Pavilion & Hospitality', 'Pabellón Cultural de Tayikistán y Hospitalidad',
  'Local Tajik-American family showcasing traditional embroidered tapestries, fresh tea, non-bread, and cultural heritage.',
  'Familia tayiko-americana exhibiendo bordados tradicionales, té fresco, pan artesanal y herencia cultural.',
  'cultural', 'tajikistanBooth', date '2025-10-01', 'Odessa Heritage Grounds, TX', 3
),
(
  '22222222-0000-4000-8000-000000000004',
  'Traditional Folk Costume Celebration', 'Celebración de Trajes Folclóricos Tradicionales',
  'Young participant wearing hand-embroidered Mexican folk dress and floral straw hat during the cultural dance showcase.',
  'Joven participante vistiendo un traje folclórico mexicano bordado a mano y sombrero de paja con flores.',
  'cultural', 'mexicanCostume', date '2025-10-01', 'Odessa, TX', 4
),
(
  '22222222-0000-4000-8000-000000000005',
  'India Cultural Pavilion', 'Pabellón Cultural de India',
  'Volunteers at the India booth share crafts and hospitality with festival visitors beneath a Taj Mahal backdrop.',
  'Voluntarios en el stand de India comparten artesanías y hospitalidad con los visitantes bajo un fondo del Taj Mahal.',
  'cultural', 'indiaBooth', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 5
),
(
  '22222222-0000-4000-8000-000000000006',
  'International Dumpling & Cooking Workshop', 'Taller de Cocina y Empanadas Internacionales',
  'Community members learning spice techniques and rolling dough in our monthly cooking workshop.',
  'Miembros comunitarios aprendiendo técnicas de especias y amasado en nuestro taller de cocina mensual.',
  'cooking', 'cookingClass', date '2025-11-01', 'Odessa Community Kitchen, TX', 6
),
(
  '22222222-0000-4000-8000-000000000007',
  'Nigeria Cultural Pavilion', 'Pabellón Cultural de Nigeria',
  'A Nigerian-American family shares traditional dress and heritage with festival visitors at the International Cultural Festival.',
  'Una familia nigeriano-americana comparte vestimenta tradicional y herencia cultural con los visitantes del Festival Cultural Internacional.',
  'cultural', 'nigeriaBooth', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 7
),
(
  '22222222-0000-4000-8000-000000000008',
  'Turkish Cultural Pavilion', 'Pabellón Cultural de Turquía',
  'Volunteers welcome guests to the Turkey booth, sharing flags, crafts, and traditions with the West Texas community.',
  'Voluntarios reciben a los visitantes en el stand de Turquía, compartiendo banderas, artesanías y tradiciones con la comunidad.',
  'cultural', 'turkeyBooth', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 8
),
(
  '22222222-0000-4000-8000-000000000009',
  'Jordan Cultural Pavilion', 'Pabellón Cultural de Jordania',
  'Guests sample traditional treats and tea at the Jordan booth during the International Cultural Festival.',
  'Los invitados prueban dulces y té tradicionales en el stand de Jordania durante el Festival Cultural Internacional.',
  'cultural', 'jordanBooth', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 9
),
(
  '22222222-0000-4000-8000-000000000010',
  'Germany Cultural Pavilion', 'Pabellón Cultural de Alemania',
  'Volunteers representing Germany welcome festival-goers beneath a Brandenburg Gate backdrop.',
  'Voluntarios representando a Alemania reciben a los asistentes del festival bajo un fondo de la Puerta de Brandeburgo.',
  'cultural', 'germanyBooth', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 10
),
(
  '22222222-0000-4000-8000-000000000011',
  'Cameroon & Peru Cultural Booths', 'Stands Culturales de Camerún y Perú',
  'A volunteer in traditional Cameroonian dress welcomes visitors alongside the neighboring Peru pavilion.',
  'Una voluntaria con vestimenta tradicional camerunesa recibe a los visitantes junto al pabellón vecino de Perú.',
  'cultural', 'cameroonPeruBooth', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 11
),
(
  '22222222-0000-4000-8000-000000000012',
  'Vietnam Food Pavilion', 'Pabellón Gastronómico de Vietnam',
  'Volunteers serve traditional dishes at the Vietnam booth, part of the festival''s global food showcase.',
  'Voluntarios sirven platillos tradicionales en el stand de Vietnam, parte de la muestra gastronómica global del festival.',
  'cooking', 'vietnamBooth', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 12
),
(
  '22222222-0000-4000-8000-000000000013',
  'Community Fire & Rescue Partnership', 'Asociación Comunitaria con Bomberos y Rescate',
  'Local firefighters join the festival grounds, strengthening ties between first responders and the community they serve.',
  'Bomberos locales se unen al festival, fortaleciendo los lazos entre los primeros respondientes y la comunidad a la que sirven.',
  'relief', 'firefightersGroup', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 13
),
(
  '22222222-0000-4000-8000-000000000014',
  'Native Heritage Dance Performance', 'Presentación de Danza de Herencia Nativa',
  'A dancer in traditional regalia performs for festival guests, honoring Native heritage as part of the cultural showcase.',
  'Un bailarín con atuendo tradicional se presenta ante los invitados del festival, honrando la herencia nativa como parte de la muestra cultural.',
  'cultural', 'nativeHeritageDance', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 14
),
(
  '22222222-0000-4000-8000-000000000015',
  'Different Cultures, One Community (Encore)', 'Diferentes Culturas, Una Sola Comunidad (Bis)',
  'Another group of volunteers and neighbors rally behind the festival''s signature message of unity in diversity.',
  'Otro grupo de voluntarios y vecinos se une en torno al mensaje distintivo del festival: la unidad en la diversidad.',
  'cultural', 'oneCommunityEncore', date '2025-10-01', 'Noel Heritage Plaza, Odessa, TX', 15
),
(
  '22222222-0000-4000-8000-000000000016',
  'Trying On Traditions Together', 'Probando Tradiciones Juntas',
  'Women from different backgrounds share and try on each other''s traditional dress during a community cultural exchange evening.',
  'Mujeres de diferentes orígenes comparten y se prueban trajes tradicionales entre sí durante una velada comunitaria de intercambio cultural.',
  'cultural', 'culturalCostumeExchange', date '2023-11-01', 'Odessa, TX', 16
)
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- shifts
--
-- duration_hours is a generated column derived from starts_at/ends_at, so it
-- is intentionally absent from this insert.
-- ---------------------------------------------------------------------------

insert into public.shifts (
  id, event_id, title, title_es, description, description_es,
  role, role_es, starts_at, ends_at, spots_total, spots_filled
) values
(
  '33333333-0000-4000-8000-000000000001',
  '11111111-0000-4000-8000-000000000001',
  'Kitchen Assistant & Food Prep', 'Asistente de Cocina y Preparación de Alimentos',
  'Help chop vegetables, prep cooking stations, and assist chefs during the International Cooking Class.',
  'Ayuda a picar verduras, preparar estaciones de cocina y asistir a los chefs durante la Clase Internacional de Cocina.',
  'Food Prep', 'Preparación de Alimentos',
  timestamp '2026-08-15 16:00' at time zone 'America/Chicago',
  timestamp '2026-08-15 19:00' at time zone 'America/Chicago',
  5, 2
),
(
  '33333333-0000-4000-8000-000000000002',
  '11111111-0000-4000-8000-000000000002',
  'Welcome Desk & Greeter', 'Mesa de Bienvenida y Recepción',
  'Greet guests, manage check-in lists, and distribute event materials for Ladies Coffee Night.',
  'Saluda a las invitadas, gestiona las listas de registro y distribuye materiales en la Noche de Café.',
  'Greeter', 'Recepción',
  timestamp '2026-08-20 18:00' at time zone 'America/Chicago',
  timestamp '2026-08-20 20:30' at time zone 'America/Chicago',
  3, 1
),
(
  '33333333-0000-4000-8000-000000000003',
  '11111111-0000-4000-8000-000000000003',
  'Festival Pavilion Setup & Logistics', 'Montaje de Pabellones y Logística del Festival',
  'Help set up tents, tables, signage, and sound equipment for the Heritage Parade & Festival.',
  'Ayuda a montar carpas, mesas, señalización y equipo de sonido para el Desfile y Festival.',
  'Event Setup', 'Montaje de Evento',
  timestamp '2026-09-12 07:30' at time zone 'America/Chicago',
  timestamp '2026-09-12 11:00' at time zone 'America/Chicago',
  10, 6
),
(
  '33333333-0000-4000-8000-000000000004',
  '11111111-0000-4000-8000-000000000004',
  'Spanish-English Bilingual Translator', 'Traductor Bilingüe Español-Inglés',
  'Provide real-time translation assistance and facilitate small group conversations during the Diversity Seminar.',
  'Brinda asistencia de traducción en tiempo real y facilita conversaciones en grupos durante el Seminario de Diversidad.',
  'Translator', 'Traductor',
  timestamp '2026-09-22 17:30' at time zone 'America/Chicago',
  timestamp '2026-09-22 20:30' at time zone 'America/Chicago',
  4, 2
),
(
  '33333333-0000-4000-8000-000000000005',
  '11111111-0000-4000-8000-000000000005',
  'Relief Box Assembly & Distribution', 'Ensamblaje y Distribución de Cajas de Ayuda',
  'Pack non-perishable food boxes, sort donated winter coats, and assist families loading supplies.',
  'Empaca cajas de alimentos no perecederos, clasifica abrigos e incentiva la carga de suministros a las familias.',
  'Distribution', 'Distribución',
  timestamp '2026-10-03 08:30' at time zone 'America/Chicago',
  timestamp '2026-10-03 13:00' at time zone 'America/Chicago',
  8, 3
)
on conflict (id) do nothing;
