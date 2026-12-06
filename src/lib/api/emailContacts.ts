import { FunctionsHttpError } from '@supabase/supabase-js';
import type { Tables } from '../database.types';
import type {
  BroadcastAudience,
  EmailCampaign,
  EmailContact,
  EmailContactSource
} from '../../types';
import { requireSupabase } from '../supabaseClient';

/**
 * The mailing list, and the broadcasts sent to it.
 *
 * Reads here go straight to PostgREST and are refused by RLS unless the
 * signed-in profile has `role = 'admin'`; the panel's own guard only keeps
 * controls off the screen that would fail anyway. Sends go through the
 * send-broadcast Edge Function instead, for the same reason the contact form
 * does: the Resend API key must never reach the browser.
 */

export type EmailContactRow = Tables<'email_contacts'>;
export type EmailCampaignRow = Tables<'email_campaigns'>;

/**
 * The columns the list screen needs, named rather than `*`.
 *
 * `unsubscribe_token` is the omission that matters. An admin is allowed to
 * read it — select is granted on the whole table — but a token that reaches
 * the browser reaches devtools, the network tab and anything caching a
 * response, and holding one is enough to unsubscribe that address. No screen
 * wants it, so it is never fetched.
 */
export const CONTACT_COLUMNS =
  'id, email, full_name, language, sources, subscribed, unsubscribed_at, bounced_at, note, first_seen_at, last_seen_at';

/** How many addresses one list request brings back unless the caller says otherwise. */
const DEFAULT_CONTACT_LIMIT = 500;

/**
 * Which `sources` values each audience selects.
 *
 * Kept in step by hand with the identical map in
 * supabase/functions/send-broadcast: this one decides the number the compose
 * screen shows, that one decides who is actually written to, and a drift
 * between them means an admin is told "412 people" while 300 get the mail.
 * 'volunteers' deliberately includes 'account' — somebody who registered is a
 * volunteer who has not filled the form in yet, and leaving them out of a
 * message about a shift is the mistake this list exists to prevent.
 */
const AUDIENCE_SOURCES: Record<
  Exclude<BroadcastAudience, 'all' | 'single' | 'list'>,
  EmailContactSource[]
> = {
  rsvp: ['rsvp', 'ticket'],
  donors: ['donation'],
  volunteers: ['application', 'event_volunteer', 'account'],
  contacts: ['contact']
};

/** The part of a contact row `CONTACT_COLUMNS` brings back. */
export type ContactListRow = Omit<EmailContactRow, 'unsubscribe_token' | 'created_at' | 'updated_at'>;

export function mapEmailContactRow(row: ContactListRow): EmailContact {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    language: row.language,
    sources: row.sources,
    subscribed: row.subscribed,
    unsubscribedAt: row.unsubscribed_at,
    bouncedAt: row.bounced_at,
    note: row.note,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at
  };
}

export function mapEmailCampaignRow(row: EmailCampaignRow): EmailCampaign {
  return {
    id: row.id,
    subject: row.subject,
    body: row.body,
    audience: row.audience,
    audienceEmail: row.audience_email,
    status: row.status,
    recipientCount: row.recipient_count,
    sentCount: row.sent_count,
    failedCount: row.failed_count,
    isTest: row.is_test,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    lastError: row.last_error,
    audienceListId: row.audience_list_id,
    audienceListName: row.audience_list_name
  };
}

/**
 * Wraps one value for use inside a PostgREST `or` filter.
 *
 * `or` takes its conditions as a comma-separated string, so an admin searching
 * for "smith, john" would otherwise be sending two half-conditions and getting
 * a 400 back. Double quotes make the value opaque to that split; a quote or a
 * backslash inside it then has to be escaped in turn. Same treatment the
 * timestamp in fetchEvents() gets, for the same reason.
 */
function quoteFilterValue(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

export interface EmailContactFilters {
  /** Matched against the address and the name; blank or absent means no filter. */
  search?: string;
  source?: EmailContactSource | 'all';
  status?: 'subscribed' | 'unsubscribed' | 'all';
  limit?: number;
}

/**
 * The mailing list, most recently seen first.
 *
 * Ordered by `last_seen_at` rather than `first_seen_at` because the question
 * an admin opens this screen with is "did the person who just wrote to us end
 * up on the list", and that can easily be an address which has been there for
 * a year. The limit is a ceiling on one request, not a page: this list is a
 * few thousand addresses at most, and a search is the way to find one.
 */
export async function fetchEmailContacts(
  filters: EmailContactFilters = {}
): Promise<EmailContact[]> {
  let query = requireSupabase().from('email_contacts').select(CONTACT_COLUMNS);

  const search = filters.search?.trim();
  if (search) {
    const pattern = quoteFilterValue(`%${search}%`);
    query = query.or(`email.ilike.${pattern},full_name.ilike.${pattern}`);
  }

  // `contains` is the array operator `@>`: the row's sources must include this
  // one, not consist only of it. An address is usually several things at once.
  if (filters.source && filters.source !== 'all') {
    query = query.contains('sources', [filters.source]);
  }

  // 'all' and an absent status are the same answer, so neither adds a filter.
  if (filters.status === 'subscribed') query = query.eq('subscribed', true);
  if (filters.status === 'unsubscribed') query = query.eq('subscribed', false);

  const { data, error } = await query
    .order('last_seen_at', { ascending: false })
    .limit(filters.limit ?? DEFAULT_CONTACT_LIMIT);

  if (error) throw error;
  return (data ?? []).map(mapEmailContactRow);
}

/**
 * How many addresses an audience currently reaches.
 *
 * `head: true` asks PostgREST for the count and no rows, which is the whole
 * point: pulling two thousand addresses into the browser to call `.length` on
 * them would be both a waste and a needless second copy of the list.
 *
 * Called once per built-in audience when the composer opens — not on every
 * change of the dropdown, which would re-count five audiences to answer a
 * question about one — and again for a chosen list each time a different list
 * is picked, because which list that is cannot be known in advance.
 *
 * Audience 'single' is one address an admin typed in, so there is nothing to
 * count — it answers 1 without going to the server.
 */
export async function fetchAudienceCount(
  audience: BroadcastAudience,
  listId?: string | null
): Promise<number> {
  if (audience === 'single') return 1;

  // A list is the one audience not expressed as a `sources` filter, so it is
  // counted from the other end: the membership rows, inner-joined to the
  // contact so the same two conditions every other audience applies — still
  // subscribed, not bouncing — are applied here too. Membership is never a way
  // round an unsubscribe, and this count is where an admin sees that: a list
  // of twenty with three opt-outs in it reads as seventeen.
  if (audience === 'list') {
    if (!listId) return 0;

    const { count, error } = await requireSupabase()
      .from('email_list_members')
      .select('contact:email_contacts!inner ( id )', { count: 'exact', head: true })
      .eq('list_id', listId)
      .eq('contact.subscribed', true)
      .is('contact.bounced_at', null);

    if (error) throw error;
    return count ?? 0;
  }

  let query = requireSupabase()
    .from('email_contacts')
    .select('id', { count: 'exact', head: true })
    // Both of these apply to every audience, 'all' included: 'all' means
    // everybody who can be written to, not every row in the table.
    .eq('subscribed', true)
    .is('bounced_at', null);

  // `overlaps` is the array operator `&&`: any one of these sources is enough.
  if (audience !== 'all') query = query.overlaps('sources', AUDIENCE_SOURCES[audience]);

  const { count, error } = await query;

  if (error) throw error;
  return count ?? 0;
}

/**
 * Puts one address on the list by hand, with source 'manual'.
 *
 * Goes through the `admin_add_email_contact` RPC because neither role has
 * INSERT on `email_contacts` — every other address was written by a trigger
 * holding the service role, and this is the one path a person can take. The
 * function raises 42501 if the caller is not an admin, and merges rather than
 * failing when the address is already there. Note what it will not do: an
 * address that previously unsubscribed stays unsubscribed, so this is not a
 * way to put somebody back on the list.
 */
export async function addEmailContact(
  email: string,
  fullName?: string,
  language: 'en' | 'es' | null = null
): Promise<void> {
  const { error } = await requireSupabase().rpc('admin_add_email_contact', {
    p_email: email.trim(),
    // An empty box is "no name given", not a name that happens to be empty —
    // null is what tells the function to keep whatever name the list has.
    p_full_name: fullName?.trim() || null,
    // Same for the language, and it defaults to null rather than to English
    // for the same reason: `language = coalesce(<this>, existing)` on conflict,
    // so a dropdown nobody touched must not be able to turn a Spanish
    // speaker's next letter into an English one. A new contact still lands as
    // 'en' — the insert coalesces it there.
    p_language: language
  });

  if (error) throw error;
}

/**
 * Subscribes or unsubscribes one address from the panel.
 *
 * Both columns move in the same statement, and they have to: a CHECK
 * constraint requires `unsubscribed_at` to be set exactly when `subscribed`
 * is false, so an update that touched only one of them is rejected by Postgres
 * rather than quietly leaving the row inconsistent.
 *
 * The timestamp comes from the browser's clock, which is the trade for this
 * not needing a function of its own. It records when a staff member clicked,
 * which is a note to themselves — the unsubscribe that matters legally is the
 * one the recipient makes, and that one is stamped by the database.
 */
export async function setEmailContactSubscribed(id: string, subscribed: boolean): Promise<void> {
  const { error } = await requireSupabase()
    .from('email_contacts')
    .update({
      subscribed,
      unsubscribed_at: subscribed ? null : new Date().toISOString()
    })
    .eq('id', id);

  if (error) throw error;
}

/**
 * Removes an address from the list entirely.
 *
 * Unsubscribing is almost always the right action instead. A deleted address
 * comes straight back the next time that person books an event or writes in,
 * because the triggers on the source tables have no way of knowing it was ever
 * removed — while an unsubscribed one stays unsubscribed, which is the whole
 * reason `email_contact_upsert` never rewrites `subscribed` on conflict.
 * Deletion is for a typo and for somebody asking to be erased.
 */
export async function deleteEmailContact(id: string): Promise<void> {
  const { error } = await requireSupabase().from('email_contacts').delete().eq('id', id);

  if (error) throw error;
}

/**
 * Recent broadcasts, newest first.
 *
 * The default is small where the other admin lists use 200, because each row
 * carries the entire body it was sent with — up to 20 000 characters — and a
 * screen that shows subjects and counts has no reason to download megabytes of
 * message text to do it.
 */
export async function fetchEmailCampaigns(limit = 20): Promise<EmailCampaign[]> {
  const { data, error } = await requireSupabase()
    .from('email_campaigns')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) throw error;
  return (data ?? []).map(mapEmailCampaignRow);
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface BroadcastProgress {
  total: number;
  sent: number;
  failed: number;
}

/** What send-broadcast answers with; see supabase/functions/send-broadcast. */
interface BroadcastResponse {
  campaignId: string;
  total: number;
  sent: number;
  failed: number;
  /** False when the function stopped at its wall-clock limit with work left. */
  done: boolean;
  status: 'sending' | 'sent' | 'failed';
}

/**
 * Ceiling on how many times one sendBroadcast() call will go back for more.
 *
 * Each pass is about 45 seconds of sending, so this allows well over half an
 * hour of list — far more than this organisation has. It is here because a
 * plain `while (!done)` against a function that answered `done: false` by
 * mistake would hammer the endpoint until somebody closed the tab.
 */
const MAX_BROADCAST_PASSES = 50;

/**
 * Turns an Edge Function failure into something an admin can act on.
 *
 * supabase-js reports every non-2xx as the same "Edge Function returned a
 * non-2xx status code", which cannot be told apart from "you are not an
 * admin", "that address is not on the list" or "Resend rejected the key". The
 * response body is still unread when the error is thrown, so the real message
 * is there to be had — and the moment somebody is trying to mail two thousand
 * people is exactly the wrong moment to be guessing which of those it was.
 */
async function describeFunctionError(error: unknown): Promise<unknown> {
  if (!(error instanceof FunctionsHttpError)) return error;

  try {
    const body = (await (error.context as Response).json()) as {
      error?: string;
      campaignId?: string;
    };
    if (body?.error) {
      // The campaign id travels with the message when the function sends one.
      // A refusal that wrote nothing has no id; a failure part-way through a
      // real campaign does, and the difference decides whether the panel may
      // tell somebody it is safe to press Send again.
      return Object.assign(new Error(body.error), { campaignId: body.campaignId ?? null });
    }
  } catch {
    // No body, not JSON, or already consumed. The original error still carries
    // the status code, which beats replacing it with a parse failure.
  }

  return error;
}

/**
 * Sends a broadcast, calling the Edge Function as many times as it takes.
 *
 * The loop is not a retry — it is how the campaign finishes at all. An Edge
 * Function is not allowed to run indefinitely, so send-broadcast works for
 * about 45 seconds, writes down what it managed, and answers `done: false`.
 * Only the first call carries the subject and the audience; every pass after
 * it sends the campaign id back, and the function picks up the recipients
 * still marked pending. That is also what makes calling again after a dropped
 * connection safe, since a row already sent is no longer pending.
 *
 * `onProgress` fires after each pass so the compose screen can say "1240 of
 * 2310" instead of showing a spinner for four minutes.
 */
export async function sendBroadcast(
  input: {
    subject: string;
    body: string;
    audience: BroadcastAudience;
    audienceEmail?: string;
    audienceListId?: string | null;
  },
  onProgress?: (progress: BroadcastProgress) => void
): Promise<BroadcastProgress> {
  const supabase = requireSupabase();

  let campaignId: string | null = null;
  let progress: BroadcastProgress = { total: 0, sent: 0, failed: 0 };
  let errorsInARow = 0;
  let lastError: unknown = null;

  for (let pass = 0; pass < MAX_BROADCAST_PASSES; pass += 1) {
    const payload = campaignId
      ? { campaignId }
      : {
          subject: input.subject,
          body: input.body,
          audience: input.audience,
          // Only meaningful for audience 'single'. Left out rather than sent
          // as an empty string, so the function's own validation is the one
          // that decides a blank address is a blank address.
          audienceEmail: input.audienceEmail?.trim() || undefined,
          // Same for audience 'list'. The function resolves the list itself —
          // it reads the membership rows and the contacts behind them — so
          // what travels here is an id and never a set of addresses.
          audienceListId: input.audienceListId || undefined
        };

    const { data, error } = await supabase.functions.invoke<BroadcastResponse>('send-broadcast', {
      body: payload
    });

    if (error) {
      const described = await describeFunctionError(error);
      const carried = (described as { campaignId?: string | null })?.campaignId;
      if (carried && !campaignId) campaignId = carried;

      // A campaign that exists is resumed, never restarted. Two consecutive
      // failed passes is where that stops being worth trying — but even then
      // the id goes out with the error, because the panel's warning about
      // pressing Send again turns on whether one exists.
      if (campaignId && errorsInARow < 2) {
        errorsInARow += 1;
        lastError = described;
        continue;
      }

      throw campaignId
        ? Object.assign(
            described instanceof Error ? described : new Error(String(described)),
            { campaignId }
          )
        : described;
    }

    errorsInARow = 0;

    if (!data?.campaignId) {
      throw new Error('The broadcast function returned no campaign to follow.');
    }

    campaignId = data.campaignId;
    progress = { total: data.total, sent: data.sent, failed: data.failed };
    onProgress?.(progress);

    if (!data.done) continue;

    // 'failed' is the function's word for "nothing at all went out" — a
    // missing API key, a sender domain Resend will not accept. A campaign that
    // sent some and failed some finishes as 'sent' and reports the failures
    // through `progress`, which is a different thing to tell the admin.
    if (data.status === 'failed') {
      throw new Error(
        `The broadcast could not be sent: none of the ${progress.total} messages went out. ` +
          `Campaign ${campaignId} is in the history with the reason.`
      );
    }

    return progress;
  }

  throw Object.assign(
    new Error(
      `The broadcast stopped after ${progress.sent} of ${progress.total} messages. ` +
        `Campaign ${campaignId} is still marked as sending and can be resumed.` +
        (lastError instanceof Error ? ` Last error: ${lastError.message}` : '')
    ),
    { campaignId }
  );
}

/**
 * Sends the draft to the admin's own address and nowhere else.
 *
 * `test: true` is the single case where the recipient is not taken from the
 * list: the function reads it from the caller's own session, which is what
 * stops a test send being a way to mail an arbitrary address. One message
 * always finishes inside one pass, so there is no loop here.
 */
export async function sendBroadcastTest(input: {
  subject: string;
  body: string;
}): Promise<BroadcastResponse> {
  const { data, error } = await requireSupabase().functions.invoke<BroadcastResponse>('send-broadcast', {
    body: {
      subject: input.subject,
      body: input.body,
      // The recipient is overridden by `test`, but the campaign row still
      // records an audience and 'single' is honestly what this one is.
      audience: 'single',
      test: true
    }
  });

  if (error) throw await describeFunctionError(error);

  // A message Resend refused still comes back HTTP 200. `invoke` sets `error`
  // only when the call itself failed, and the call succeeded — the function
  // answered with the campaign's own verdict, `status: 'failed'` and `sent: 0`.
  // Reading `error` alone was how "Test sent" appeared on screen for a letter
  // that had been rejected, which is the single worst claim this screen can
  // make: the entire purpose of a test send is to find out whether mail works,
  // and a test that always says yes answers the question wrongly in exactly
  // the case somebody ran it for.
  if (!data || data.sent < 1) {
    throw new Error(
      data?.status === 'failed'
        ? 'Resend refused the test message. The usual cause is MAIL_FROM naming a sender whose ' +
          'domain is not verified. The campaign in the history below carries the reason.'
        : 'The test message did not go out.'
    );
  }

  return data;
}

/** What the unsubscribe endpoint says happened. */
export type UnsubscribeOutcome = 'done' | 'already' | 'unknown' | 'broken';

/**
 * Takes one address off the list, from the public page a letter links to.
 *
 * Called by a visitor with no session, which is why it goes through the
 * `email-unsubscribe` function (deployed `--no-verify-jwt`) rather than
 * through PostgREST: `email_contacts` has no anon policy and
 * `unsubscribe_email_contact` is granted to the service role alone. Asking for
 * JSON is what makes the function answer with a verdict instead of a page —
 * Supabase will not let a function serve HTML, which is the whole reason this
 * page exists on pawtx.org at all.
 *
 * Never called on page load. A mail client's link scanner fetches every URL in
 * a message, so leaving the list is something the reader does, not something
 * their inbox does on their behalf.
 */
export async function unsubscribeByToken(token: string): Promise<UnsubscribeOutcome> {
  const { data, error } = await requireSupabase().functions.invoke<{ outcome: UnsubscribeOutcome }>(
    'email-unsubscribe',
    { body: { token }, headers: { Accept: 'application/json' } }
  );

  if (error) throw error;
  return data?.outcome ?? 'broken';
}
