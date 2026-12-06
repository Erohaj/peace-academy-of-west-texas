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
