import type { PostgrestError } from '@supabase/supabase-js';
import type { EmailContact, EmailList } from '../../types';
import type { ImportCandidate } from '../parseEmailImport';
import { requireSupabase } from '../supabaseClient';
import { CONTACT_COLUMNS, mapEmailContactRow, type ContactListRow } from './emailContacts';

/**
 * Named lists, and the bulk import that fills them.
 *
 * A list is the one audience the database could not have worked out for
 * itself. `email_contacts.sources` records what people did, and the five
 * audiences built on it — attendees, donors, volunteers, enquiries, everyone —
 * are questions about that. "The fourteen people from the Thursday reading
 * group" is not a question about anything recorded; it is knowledge somebody
 * has, and this module is where it becomes something the site can act on
 * twice.
 *
 * Every read here is refused by RLS unless the signed-in profile is an admin,
 * and the two writable tables carry column grants that keep `created_by`,
 * `added_by` and the timestamps out of the browser's reach — so who made a
 * list, and when, is the database's account of it rather than the request's.
 */

/**
 * One page of membership rows.
 *
 * PostgREST caps every response at the project's `max-rows` (1000 by
 * default), so a page is a ceiling and never a promise — which is why the loop
 * below advances by what came back rather than by what it asked for. The same
 * mistake in `fetchAudience` would have mailed half an audience and reported
 * all of it.
 */
const MEMBERSHIP_PAGE = 1000;

/**
 * How many membership rows the counts on the Lists screen will read through.
 *
 * These counts are informational: they tell staff how big a list is. The
 * number a send is decided on is read separately and exactly, by
 * `fetchAudienceCount`, which asks Postgres for a count instead of counting
 * rows in the browser. So a ceiling here costs a slightly stale badge on a
 * card, and never a wrong figure in front of somebody pressing Send.
 */
const MAX_COUNTED_MEMBERSHIPS = 20_000;

/** Addresses one list screen shows before it says there are more. */
const DEFAULT_MEMBER_LIMIT = 500;

/** Memberships written in one request. */
const MEMBERSHIP_INSERT_CHUNK = 200;

/** Existing contacts looked up in one request during the import preview. */
const LOOKUP_CHUNK = 100;

/**
 * How many `admin_add_email_contact` calls are in flight at once.
 *
 * One at a time makes a hundred addresses a hundred round trips in series,
 * which is most of a minute of somebody watching a progress bar. Four is
 * enough to make that a few seconds and nowhere near enough to look like an
 * attack on the project's connection pool — each call is one short
 * transaction, and the function is an upsert, so the order they land in does
 * not matter.
 */
const IMPORT_CONCURRENCY = 4;

type ListRow = {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
};

/** A membership row with just enough of its contact to count it. */
type MembershipCountRow = {
  list_id: string;
  contact: { subscribed: boolean; bounced_at: string | null } | null;
};

/** A membership row carrying the whole contact, for the members table. */
type MembershipContactRow = {
  added_at: string;
  contact: ContactListRow | null;
};

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

/**
 * Every list, with how many people are in it and how many a send would reach.
 *
 * The two numbers differ by whoever has unsubscribed, and showing both is the
 * point: a list of twenty with three opt-outs in it is seventeen addresses,
 * and an admin who sees only "20" will read the send that follows as having
 * lost three messages. Nobody is removed from a list for unsubscribing —
 * quietly editing what staff put together would be worse — they are simply
 * not written to.
 */
export async function fetchEmailLists(): Promise<EmailList[]> {
  const supabase = requireSupabase();

  const { data: lists, error } = await supabase
    .from('email_lists')
    .select('id, name, description, created_at, updated_at')
    .order('name');

  if (error) throw error;

  const rows = (lists ?? []) as ListRow[];
  if (rows.length === 0) return [];

  const members = new Map<string, { total: number; sendable: number }>();
  let from = 0;

  while (from < MAX_COUNTED_MEMBERSHIPS) {
    const { data, error: pageError } = await supabase
      .from('email_list_members')
      .select('list_id, contact:email_contacts ( subscribed, bounced_at )')
      // A stable order is what makes paging correct rather than approximately
      // correct; without one, two pages can overlap or skip.
      .order('list_id')
      .order('contact_id')
      .range(from, from + MEMBERSHIP_PAGE - 1);

    if (pageError) throw pageError;

    // Cast for the same reason send-broadcast casts its pending rows: the
    // embedded contact is a shape the hand-written Database types describe
    // through `Relationships`, and reading it back through one named type is
    // clearer than persuading the inference to agree.
    const page = (data ?? []) as unknown as MembershipCountRow[];

    for (const row of page) {
      const tally = members.get(row.list_id) ?? { total: 0, sendable: 0 };
      tally.total += 1;
      if (row.contact?.subscribed && !row.contact.bounced_at) tally.sendable += 1;
      members.set(row.list_id, tally);
    }

    if (page.length === 0) break;
    from += page.length;
  }

  if (from >= MAX_COUNTED_MEMBERSHIPS) {
    console.warn(
      '[PAWTX] Stopped counting list members at %s rows — the counts on the Lists screen are a floor',
      MAX_COUNTED_MEMBERSHIPS
    );
  }

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    memberCount: members.get(row.id)?.total ?? 0,
    sendableCount: members.get(row.id)?.sendable ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }));
}

/** The error a duplicate name raises, so the panel can say so in words. */
export const DUPLICATE_LIST_NAME = '23505';

export function isDuplicateName(error: unknown): boolean {
  return (error as PostgrestError | null)?.code === DUPLICATE_LIST_NAME;
}

/**
 * Makes a list and returns its id.
 *
 * `created_by` is not sent and cannot be: the column has no INSERT privilege
 * and defaults to auth.uid(), so who made this list is something Postgres
 * records rather than something this request claims. The unique index is on
 * `lower(btrim(name))`, so "Thursday group" and "thursday group " collide on
 * purpose — two lists nobody can tell apart in a dropdown is how the wrong
 * one eventually gets written to.
 */
export async function createEmailList(name: string, description?: string): Promise<string> {
  const { data, error } = await requireSupabase()
    .from('email_lists')
    .insert({ name: name.trim(), description: description?.trim() || null })
    .select('id')
    .single();

  if (error) throw error;
  return data.id;
}

export async function updateEmailList(
  id: string,
  patch: { name?: string; description?: string | null }
): Promise<void> {
  const { error } = await requireSupabase()
    .from('email_lists')
    .update({
      ...(patch.name === undefined ? {} : { name: patch.name.trim() }),
      ...(patch.description === undefined ? {} : { description: patch.description?.trim() || null })
    })
    .eq('id', id);

  if (error) throw error;
}

/**
 * Deletes a list. The memberships go with it; the contacts do not.
 *
 * `on delete cascade` on email_list_members takes the groupings away, and
 * nothing touches email_contacts — deleting a list is forgetting a grouping,
 * never losing an address. Campaigns already sent to it keep their copy of its
 * name, which is why the history still reads correctly afterwards.
 */
export async function deleteEmailList(id: string): Promise<void> {
  const { error } = await requireSupabase().from('email_lists').delete().eq('id', id);

  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------

/**
 * Who is in one list, most recently added first.
 *
 * Read from the membership side rather than from the contacts side, because
 * that is the question — "show me this list" — and it keeps `added_at` as the
 * order. A member whose contact row has since been deleted cannot appear: the
 * cascade removed the membership with it.
 */
export async function fetchListMembers(
  listId: string,
  limit = DEFAULT_MEMBER_LIMIT
): Promise<EmailContact[]> {
  const { data, error } = await requireSupabase()
    .from('email_list_members')
    .select(`added_at, contact:email_contacts ( ${CONTACT_COLUMNS} )`)
    .eq('list_id', listId)
    .order('added_at', { ascending: false })
    .limit(limit);

  if (error) throw error;

  const rows = (data ?? []) as unknown as MembershipContactRow[];
  return rows
    .map((row) => row.contact)
    .filter((contact): contact is ContactListRow => contact !== null)
    .map(mapEmailContactRow);
}

/**
 * Puts contacts in a list, ignoring the ones already in it.
 *
 * `ignoreDuplicates` makes this `insert ... on conflict do nothing` against
 * the primary key, which is the pair of ids — so selecting forty addresses and
 * pressing the button twice adds forty memberships and then nothing, with no
 * error for the panel to explain and no second `added_at` to wonder about.
 * That also needs no UPDATE privilege, which the browser does not have on this
 * table and should not.
 */
export async function addContactsToList(listId: string, contactIds: string[]): Promise<number> {
  const supabase = requireSupabase();
  const unique = Array.from(new Set(contactIds));

  for (let offset = 0; offset < unique.length; offset += MEMBERSHIP_INSERT_CHUNK) {
    const chunk = unique
      .slice(offset, offset + MEMBERSHIP_INSERT_CHUNK)
      .map((contactId) => ({ list_id: listId, contact_id: contactId }));

    const { error } = await supabase
      .from('email_list_members')
      .upsert(chunk, { onConflict: 'list_id,contact_id', ignoreDuplicates: true });

    if (error) throw error;
  }

  return unique.length;
}

export async function removeContactsFromList(
  listId: string,
  contactIds: string[]
): Promise<void> {
  const { error } = await requireSupabase()
    .from('email_list_members')
    .delete()
    .eq('list_id', listId)
    .in('contact_id', contactIds);

  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/** What the list already knows about one pasted address. */
export interface KnownContact {
  id: string;
  subscribed: boolean;
}

/**
 * Which of these addresses are already on the list, and whether they opted
 * out.
 *
 * The preview exists for this one sentence: "6 of these 103 addresses asked us
 * to stop writing to them, and importing will not undo that." Without it, the
 * honest behaviour of `email_contact_upsert` — which never rewrites
 * `subscribed` on conflict — looks like the import having silently failed for
 * six people.
 *
 * Chunked because a hundred addresses in one `in(...)` is a URL long enough to
 * be refused, and the answer is a map so the caller does not care about the
 * order it came back in.
 */
export async function inspectImport(emails: string[]): Promise<Map<string, KnownContact>> {
  const supabase = requireSupabase();
  const known = new Map<string, KnownContact>();
  const unique = Array.from(new Set(emails.map((email) => email.trim().toLowerCase())));

  for (let offset = 0; offset < unique.length; offset += LOOKUP_CHUNK) {
    const chunk = unique.slice(offset, offset + LOOKUP_CHUNK);

    const { data, error } = await supabase
      .from('email_contacts')
      .select('id, email, subscribed')
      .in('email', chunk);

    if (error) throw error;

    for (const row of data ?? []) {
      known.set(row.email, { id: row.id, subscribed: row.subscribed });
    }
  }

  return known;
}

export interface ImportFailure {
  email: string;
  reason: string;
}

export interface ImportResult {
  /** Addresses the database accepted, whether they were new or already there. */
  accepted: number;
  /** Of those, the ones that were not on the list before this import. */
  created: number;
  failed: ImportFailure[];
  /** Memberships written, when the import was aimed at a list. */
  addedToList: number;
}

/**
 * Writes a parsed import to the database, one address at a time.
 *
 * Deliberately not a bulk RPC. `admin_add_email_contact` is already the single
 * hand-written way an address reaches this list — it checks `is_admin()`
 * itself, records source `manual`, merges into whatever row is there, and
 * refuses to undo an unsubscribe — and a second function that did all of that
 * for an array would be a second definition of what importing means. A hundred
 * calls at four in flight is a few seconds; a second definition is forever.
 *
 * A failure is per address, except for one case that is not: a caller who is
 * not an admin fails identically a hundred times, and the right answer to that
 * is to stop and say so rather than to report a hundred refusals.
 */
export async function runImport(
  candidates: ImportCandidate[],
  options: {
    listId?: string | null;
    knownBefore?: Map<string, KnownContact>;
    onProgress?: (done: number, total: number) => void;
  } = {}
): Promise<ImportResult> {
  const supabase = requireSupabase();
  const total = candidates.length;
  const failed: ImportFailure[] = [];
  const contactIds: string[] = [];
  let created = 0;
  let done = 0;

  let cursor = 0;

  const worker = async () => {
    while (cursor < total) {
      const candidate = candidates[cursor];
      cursor += 1;

      const { data, error } = await supabase.rpc('admin_add_email_contact', {
        p_email: candidate.email,
        p_full_name: candidate.fullName,
        // Null when the paste did not say, and deliberately not 'en'. The
        // function writes `language = coalesce(<this>, existing)` on conflict,
        // so null keeps whatever language the contact already had — while
        // 'en' would reset every Spanish speaker in the file to English on the
        // strength of a column that said nothing about language at all. A new
        // contact still lands as 'en', because the insert coalesces it there.
        p_language: candidate.language
      });

      if (error) {
        // Not an address this import can place: the whole run is wrong, not
        // this row. Thrown so the panel says "sign in again" once.
        if (error.code === '42501') throw error;
        failed.push({ email: candidate.email, reason: error.message });
      } else if (data) {
        contactIds.push(data);
        if (!options.knownBefore?.has(candidate.email)) created += 1;
      } else {
        failed.push({
          email: candidate.email,
          reason: 'The database did not accept that address'
        });
      }

      done += 1;
      options.onProgress?.(done, total);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(IMPORT_CONCURRENCY, Math.max(total, 1)) }, worker)
  );

  // The list comes last on purpose. A membership pointing at a contact that
  // failed to be created is impossible this way round, and an import that
  // stops halfway leaves the addresses in the list of addresses — where they
  // are useful — rather than in a half-filled grouping.
  let addedToList = 0;
  if (options.listId && contactIds.length > 0) {
    addedToList = await addContactsToList(options.listId, contactIds);
  }

  return { accepted: contactIds.length, created, failed, addedToList };
}
