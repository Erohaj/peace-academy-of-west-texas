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
