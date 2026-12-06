import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.47.10';
import type { SupabaseClient, User } from 'https://esm.sh/@supabase/supabase-js@2.47.10';
import { errorResponse, handleCors, jsonResponse } from '../_shared/cors.ts';
import { emailLayout } from '../_shared/email.ts';
import { renderBroadcast } from '../_shared/broadcastBody.ts';
import type { ContactLanguage } from '../_shared/broadcastBody.ts';

/**
 * Sends one broadcast to a slice of `email_contacts`, and can be called again
 * to finish what it started.
 *
 * Three things make this different from every other function in this
 * directory, and all three are why it is the length it is.
 *
 * It is the first function here that has to know **who** is calling. Every
 * other endpoint either authenticates nobody (the public forms) or
 * authenticates a machine (Stripe's signature, the RSVP webhook secret). This
 * one hands the organisation's sending reputation to whoever reaches it, so it
 * has to establish that the caller is an admin — and deploying it *with* JWT
 * verification is not that check. The project's anon key is itself a valid JWT
 * and it ships inside the front-end bundle to every visitor, so the platform's
 * gate only proves the caller has loaded the site. The real check is below: the
 * caller's own `Authorization` header is replayed through an anon-key client so
 * that `auth.getUser()` validates the token against the auth server and
 * `is_admin()` runs with `auth.uid()` set to that person. A second, service-role
 * client does all the writing, and the two are kept apart deliberately —
 * anything built on the service-role key has no `auth.uid()` at all, so
 * `is_admin()` asked through it would be asking whether nobody is an admin.
 *
 * It cannot finish in one request. Edge Functions are not allowed to run
 * forever, and a list of a few thousand addresses paced politely against
 * Resend's rate limit takes longer than one invocation gets. So the work is a
 * queue: `email_campaign_recipients` holds one row per address, this function
 * only ever touches rows still `pending`, and it returns `done: false` when it
 * runs out of time so the browser can call back with the same `campaignId`.
 * That is also what makes a retry after any failure safe — a row that was sent
 * is no longer pending, so nothing can send it twice.
 *
 * The `single` audience only accepts an address already on the list, and
 * `test: true` ignores the requested recipient entirely and mails the caller's
 * own address. Do not read more into that than it carries: it is not a wall
 * against a stolen admin session, because whoever holds one can already mail
 * the whole list, and can add any address to it through
 * `admin_add_email_contact`. What it buys is that a slip in this screen
 * cannot mail a stranger, and that every address a broadcast reaches is a row
 * with a source and a date behind it. The session is the boundary.
 *
 * Deploy normally (JWT verification on) — see above for why that is a
 * convenience rather than the boundary.
 */

const RESEND_BATCH_ENDPOINT = 'https://api.resend.com/emails/batch';
const RESEND_SINGLE_ENDPOINT = 'https://api.resend.com/emails';

/**
 * The verified sender and the reply address.
 *
 * `_shared/email.ts` keeps its own copy of the first one private and offers no
 * way to send a batch, a plain-text alternative or a custom header — all three
 * of which a bulk message must carry — so this function talks to Resend
 * directly rather than through `sendEmail`. The fallback sender is the same one
 * that helper uses, and a missing `MAIL_FROM` is deliberately not fatal here:
 * it only delivers to the Resend account owner, which is useless for a real
 * broadcast and exactly right for the test send an admin tries first.
 */
const FROM_ADDRESS = Deno.env.get('MAIL_FROM') ?? 'PAWTX <onboarding@resend.dev>';
const REPLY_TO = Deno.env.get('CONTACT_INBOX') ?? 'paowtx@gmail.com';

/** Resend's documented maximum for one /emails/batch request. */
const BATCH_SIZE = 100;

/**
 * Pending rows one invocation will look at.
 *
 * PostgREST caps a response at the project's `max-rows` (1000 on a hosted
 * Supabase project), so asking for more than this quietly returns this many
 * anyway: the cap is really that limit, written down.
 *
 * It does cost something, and the earlier claim here that it did not was
 * arithmetic that does not hold. Ten batches is ten paced Resend requests —
 * 200 ms apart — plus ten upserts, a few seconds against a 45-second budget,
 * so an invocation could comfortably do several times this. A list beyond a
 * thousand therefore takes more passes than it needs to. That is an acceptable
 * price for reading the queue once per invocation, in one order, which is what
 * the batch slicing is built on; it is not a free one. A batch already claimed
 * in the database (`batch_key`) is reconstructed from that column instead, so
 * it survives this window moving under it.
 */
const MAX_PENDING_PER_CALL = 1000;

/** One page of an audience `select`, for the same reason. */
const SELECT_PAGE = 1000;

/**
 * Contacts looked up by id in one request when resolving a list audience.
 *
 * A hundred uuids is about four kilobytes of query string, which is a URL
 * every proxy between here and Postgres will accept; a thousand is not.
 */
const LIST_LOOKUP_CHUNK = 100;

/** A list size that means something has gone wrong, not a big mailing. */
const MAX_AUDIENCE = 50_000;

/**
 * Minimum gap between two requests to Resend: 5 per second against an account
 * limit of 10 per second, leaving room for a donation receipt or an RSVP
 * confirmation to go out while a broadcast is running. Those are somebody
 * waiting in front of a page; this is a newsletter.
 */
const MIN_REQUEST_GAP_MS = 200;

/**
 * How long one invocation keeps sending before handing the rest back.
 *
 * Comfortably inside the platform's wall-clock allowance, with room left for
 * the recount and the campaign update that follow — a call killed before those
 * run leaves accurate rows behind stale counters.
 */
const WALL_CLOCK_BUDGET_MS = 45_000;

/** Attempts against a 429 or a 5xx before the batch is left for the next call. */
const TRANSIENT_RETRIES = 2;

/** Longest thing written into `last_error` or a recipient's `error`. */
const MAX_ERROR_LENGTH = 500;

/**
 * Which `sources` an audience covers. `null` means every source, and `single`
 * is resolved by address instead.
 *
 * `volunteers` includes `account` because every signed-in account on this site
 * belongs to a volunteer — there is no other reason to have one — and `rsvp`
 * includes `ticket` because somebody who paid for a seat registered for the
 * event just as much as somebody who booked a free one. `bounced_at` is
 * excluded from all of them in the query below: an address the provider has
 * already rejected costs sending reputation every time it is tried again.
 */
const AUDIENCE_SOURCES: Record<string, string[] | null> = {
  all: null,
  rsvp: ['rsvp', 'ticket'],
  donors: ['donation'],
  volunteers: ['application', 'event_volunteer', 'account'],
  contacts: ['contact'],
  single: null,
  // Resolved from email_list_members instead of from `sources`, because a list
  // is not something anybody did — it is a grouping staff wrote down. Null
  // here means "this map does not decide it"; `fetchListAudience` does.
  list: null
};

/** Mirrors the CHECK constraints, so an admin gets a sentence not a SQLSTATE. */
const MAX_SUBJECT = 200;
const MAX_BODY = 20_000;

interface BroadcastPayload {
  subject?: string;
  body?: string;
  audience?: string;
  audienceEmail?: string;
  /** For audience 'list': the id, never a set of addresses. */
  audienceListId?: string;
  test?: boolean;
  campaignId?: string;
}

interface CampaignRow {
  id: string;
  subject: string;
  body: string;
  audience: string;
  audience_email: string | null;
  status: string;
  recipient_count: number;
  is_test: boolean;
}

/** A contact as the audience query returns it; `id` is null only for a test. */
interface AudienceMember {
  id: string | null;
  email: string;
  full_name: string | null;
  language: string | null;
  unsubscribe_token: string;
}

interface PendingRecipient {
  id: string;
  email: string;
  contact_id: string | null;
  contact: {
    full_name: string | null;
    language: string | null;
    unsubscribe_token: string;
    // Read again here, not only in `fetchAudience`. The audience is resolved
    // once, when the queue is written; a campaign of a few thousand takes
    // several passes, and an unsubscribe arriving from the footer of this very
    // mailing during them has to stop the rest of it.
    subscribed: boolean;
    bounced_at: string | null;
  } | null;
  /**
   * The Idempotency-Key of the Resend request this row was already posted in,
   * or null for a row nothing has claimed yet.
   *
   * Written before the request goes out, which is the whole point: it is how a
   * later pass rebuilds a batch as the set that was actually posted rather
   * than re-slicing a queue that has moved underneath it.
   */
  batch_key: string | null;
}

type Refusal = { error: string; status: number };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  const preflight = handleCors(req);
  if (preflight) return preflight;

  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  // Checked before anything is written. A campaign row with four hundred
  // pending recipients and no way to send any of them is worse than a refusal:
  // the admin would read it in the history as something that half happened.
  const apiKey = Deno.env.get('RESEND_API_KEY');
  if (!apiKey) {
    console.error('[PAWTX] RESEND_API_KEY is not set — refusing to open a campaign');
    return errorResponse('Email is not configured on the server yet', 503);
  }

  if (!Deno.env.get('MAIL_FROM')) {
    console.error(
      '[PAWTX] MAIL_FROM is not set — this broadcast goes out from the shared ' +
        'onboarding sender, which only delivers to the Resend account owner'
    );
  }

  let payload: BroadcastPayload;
  try {
    payload = await req.json();
  } catch {
    return errorResponse('Invalid JSON body');
  }

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) {
    console.warn('[PAWTX] Broadcast rejected: no Authorization header');
    return errorResponse('Forbidden', 403);
  }

  // The caller's identity, established against the auth server rather than
  // trusted from the token's own contents.
  const callerClient = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    {
      auth: { persistSession: false },
      global: { headers: { Authorization: authHeader } }
    }
  );

  const { data: userData, error: userError } = await callerClient.auth.getUser();
  const caller = userData?.user;
  if (userError || !caller) {
    console.warn('[PAWTX] Broadcast rejected: the token does not identify a user');
    return errorResponse('Forbidden', 403);
  }

  const { data: isAdmin, error: adminError } = await callerClient.rpc('is_admin');
  if (adminError) {
    console.error('[PAWTX] Broadcast admin check failed', adminError);
    return errorResponse('Forbidden', 403);
  }

  // Compared against `true` rather than tested for truthiness: a null from a
  // lookup that did not run must never read as permission.
  if (isAdmin !== true) {
    console.warn('[PAWTX] Broadcast rejected: the caller is not an admin');
    return errorResponse('Forbidden', 403);
  }

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } }
  );

  // An absent campaign id starts a new broadcast. Absent means absent of any
  // kind — the browser's loop sends the id it was handed back, and `null` or an
  // empty string from a caller that has not got one yet must not be read as a
  // request to resume nothing.
  const resumeId = typeof payload.campaignId === 'string' ? payload.campaignId.trim() : '';

  const opened = resumeId
    ? await resumeCampaign(admin, resumeId)
    : await openCampaign(admin, payload, caller);

  if ('error' in opened) return errorResponse(opened.error, opened.status);

  const campaign = opened.campaign;

  try {
    await deliverPending(admin, campaign, apiKey);
  } catch (sendError) {
    // Never a 500 from here. The campaign exists, some of it may already have
    // gone out, and the response to this call is the front end's only route
    // back to the campaign id — so the honest answer has the same shape as a
    // success with `done: false`, plus the reason recorded where an admin can
    // read it. The counts below are read from the rows, so they stay true
    // whatever happened above.
    console.error('[PAWTX] Broadcast delivery failed', sendError);
    await noteCampaignError(admin, campaign.id, describeError(sendError));
  }

  try {
    const progress = await settleCampaign(admin, campaign);
    return jsonResponse({
      campaignId: campaign.id,
      total: campaign.recipient_count,
      sent: progress.sent,
      failed: progress.failed,
      done: progress.pending === 0,
      status: progress.status
    });
  } catch (countError) {
    // The counters could not be read back, so no number this function returned
    // would be known to be true. The recipient rows themselves are correct and
    // the campaign is still `sending`, which is all the next call needs.
    console.error('[PAWTX] Broadcast counts could not be read back', countError);

    // The campaign id rides along, and it has to. Without it this reply is
    // indistinguishable from a refusal that wrote nothing, and the browser's
    // only remaining move is to press Send again — which starts a SECOND
    // campaign over an audience the first one may already have mailed. The
    // counts are the only thing unknown here; the campaign is real, running
    // and resumable, and saying so is cheaper than a duplicate mailing.
    return jsonResponse(
      {
        error: 'The broadcast is still running; please try again',
        campaignId: campaign.id
      },
      503
    );
  }
});

/**
 * Validates the request, works out who it is for, and writes the campaign and
 * its queue.
 *
 * Everything that can be refused is refused here, before a row exists. Once
 * the campaign and its recipients are written the send is resumable, and the
 * only thing left that can go wrong is Resend.
 */
async function openCampaign(
  admin: SupabaseClient,
  payload: BroadcastPayload,
  caller: User
): Promise<{ campaign: CampaignRow } | Refusal> {
  const subject = (payload.subject ?? '').trim();
  const body = (payload.body ?? '').trim();

  if (!subject || subject.length > MAX_SUBJECT) {
    return { error: `Subject must be between 1 and ${MAX_SUBJECT} characters`, status: 400 };
  }
  if (!body || body.length > MAX_BODY) {
    return { error: `Message must be between 1 and ${MAX_BODY} characters`, status: 400 };
  }

  const isTest = payload.test === true;
  const audience = isTest ? 'single' : String(payload.audience ?? '');

  if (!(audience in AUDIENCE_SOURCES)) {
    return { error: 'Unknown audience', status: 400 };
  }

  let members: AudienceMember[];
  let audienceEmail: string | null = null;
  let audienceListId: string | null = null;
  // Copied onto the campaign beside the id, because the id is a live
  // reference that goes null the day somebody tidies up their lists, and a
  // history row reading "sent to a list" with no name is not a record of
  // anything.
  let audienceListName: string | null = null;

  if (isTest) {
    // The requested recipient is ignored, not validated. This is the one path
    // that may mail an address which is not on the list, so it must not be
    // possible to point it at somebody else's inbox — the address comes from
    // the verified token and from nowhere else.
    const own = (caller.email ?? '').trim().toLowerCase();
    if (!own) {
      return { error: 'Your account has no email address to send a test to', status: 400 };
    }
    audienceEmail = own;
    members = [await testRecipient(admin, own)];
  } else if (audience === 'single') {
    const target = (payload.audienceEmail ?? '').trim().toLowerCase();
    if (!target || !target.includes('@')) {
      return { error: 'Enter the address to send to', status: 400 };
    }
    audienceEmail = target;
    members = await fetchAudience(admin, 'single', target);
    if (members.length === 0) {
      // Not an enumeration risk — the caller is an admin who can read the whole
      // table under RLS anyway. This is the open-relay guard, and the message
      // says what to do about it.
      return {
        error: 'That address is not a subscribed contact on the mailing list',
        status: 400
      };
    }
  } else if (audience === 'list') {
    const listId = (payload.audienceListId ?? '').trim();
    // Checked here rather than left to Postgres, which answers 22P02 for
    // anything that is not a uuid — a 500 where this is plainly a 400.
    if (!UUID_PATTERN.test(listId)) {
      return { error: 'Choose a list to send to', status: 400 };
    }

    const { data: list, error: listError } = await admin
      .from('email_lists')
      .select('id, name')
      .eq('id', listId)
      .maybeSingle();

    if (listError) {
      console.error('[PAWTX] Could not load the list', listError);
      return { error: 'Could not read that list', status: 500 };
    }
    if (!list) {
      // Deleted between the panel loading it and Send being pressed. Worth its
      // own sentence: "no subscribed contacts" would send somebody looking at
      // the members of a list that is not there any more.
      return { error: 'That list no longer exists', status: 400 };
    }

    audienceListId = list.id;
    audienceListName = list.name;
    members = await fetchListAudience(admin, list.id);

    if (members.length === 0) {
      return {
        error:
          `Nobody on "${list.name}" can be written to — either it is empty, or everybody ` +
          'in it has unsubscribed or is marked as bouncing',
        status: 400
      };
    }
  } else {
    members = await fetchAudience(admin, audience, null);
    if (members.length === 0) {
      // No campaign row is written for this. An empty campaign in the history
      // reads as a send that went nowhere, when what happened is that there was
      // nobody to send to.
      return { error: 'No subscribed contacts match that audience', status: 400 };
    }
  }

  const { data: created, error: campaignError } = await admin
    .from('email_campaigns')
    .insert({
      subject,
      body,
      audience,
      audience_email: audienceEmail,
      audience_list_id: audienceListId,
      audience_list_name: audienceListName,
      status: 'sending',
      recipient_count: members.length,
      is_test: isTest,
      created_by: caller.id,
      started_at: new Date().toISOString()
    })
    .select('id, subject, body, audience, audience_email, status, recipient_count, is_test')
    .single();

  if (campaignError || !created) {
    console.error('[PAWTX] Could not create the campaign', campaignError);
    return { error: 'Could not start the broadcast', status: 500 };
  }

  const campaign = created as CampaignRow;

  // The queue goes in chunks because a few thousand rows in one request is a
  // request that times out. A chunk that fails leaves the campaign unsendable
  // rather than half-addressed: `recipient_count` would otherwise claim an
  // audience that has no rows behind it, and every later call would read that
  // as finished the moment the rows that do exist are done.
  for (let offset = 0; offset < members.length; offset += 500) {
    const chunk = members.slice(offset, offset + 500).map((member) => ({
      campaign_id: campaign.id,
      contact_id: member.id,
      email: member.email
    }));

    const { error: queueError } = await admin.from('email_campaign_recipients').insert(chunk);
    if (queueError) {
      console.error('[PAWTX] Could not queue the recipients', queueError);
      const { error: markError } = await admin
        .from('email_campaigns')
        .update({
          status: 'failed',
          finished_at: new Date().toISOString(),
          last_error: truncate(`Could not queue the recipients: ${queueError.message}`)
        })
        .eq('id', campaign.id);

      // Logged rather than dropped: if this one fails too, the campaign is
      // left `sending` with a queue it can never finish, and the log is the
      // only place that says so.
      if (markError) console.error('[PAWTX] Could not mark the campaign failed', markError);

      return { error: 'Could not start the broadcast', status: 500 };
    }
  }

  return { campaign };
}

/**
 * Picks a campaign back up.
 *
 * `status` has to be `sending`: a campaign already marked `sent` or `failed`
 * has had its finishing counts written, and re-entering it is the one way a
 * finished broadcast could grow more recipients. The subject and body come
 * from the row rather than from the request — this call may carry different
 * ones, and the message people have already received is the one the rest of
 * the list must get.
 */
async function resumeCampaign(
  admin: SupabaseClient,
  campaignId: string
): Promise<{ campaign: CampaignRow } | Refusal> {
  // Checked before it reaches Postgres, which would otherwise raise 22P02 on
  // anything that is not a uuid.
  if (!UUID_PATTERN.test(campaignId)) {
    return { error: 'Invalid campaign id', status: 400 };
  }

  const { data, error } = await admin
    .from('email_campaigns')
    .select('id, subject, body, audience, audience_email, status, recipient_count, is_test')
    .eq('id', campaignId)
    .maybeSingle();

  if (error) {
    console.error('[PAWTX] Could not load the campaign', error);
    return { error: 'Could not load the broadcast', status: 500 };
  }
  if (!data) return { error: 'No such broadcast', status: 404 };
  if (data.status !== 'sending') {
    return { error: 'That broadcast has already finished', status: 409 };
  }

  return { campaign: data as CampaignRow };
}

/**
 * The caller's own contact row for a test send, or a stand-in for it.
 *
 * An admin need not be on the mailing list, and the test send is the first
 * thing they will click — so a missing row is not an error. The stand-in
 * carries a token that matches no contact, which means the unsubscribe link in
 * a test message lands on the "this link is no longer valid" page. That is the
 * truth: an address that is not on the list has no subscription to cancel.
 */
async function testRecipient(admin: SupabaseClient, email: string): Promise<AudienceMember> {
  const { data, error } = await admin
    .from('email_contacts')
    .select('id, email, full_name, language, unsubscribe_token')
    .eq('email', email)
    .maybeSingle();

  if (error) console.error('[PAWTX] Could not look up the test recipient', error);
  if (data) return data as AudienceMember;

  return {
    id: null,
    email,
    full_name: null,
    language: 'en',
    unsubscribe_token: crypto.randomUUID()
  };
}

/**
 * Every address in an audience, paged.
 *
 * `subscribed` and `bounced_at` are part of every one of these queries,
 * `single` included: an admin writing to one person is still sending a
 * broadcast, and somebody who asked to be left alone asked that of the
 * organisation rather than of a particular audience filter.
 */
async function fetchAudience(
  admin: SupabaseClient,
  audience: string,
  singleEmail: string | null
): Promise<AudienceMember[]> {
  const sources = AUDIENCE_SOURCES[audience];
  const members: AudienceMember[] = [];

  // `from` advances by what a page actually returned, not by what was asked
  // for. PostgREST caps every response at the project's `max-rows` (1000 by
  // default), so a cap set lower than SELECT_PAGE hands back 500 rows for a
  // 1000-row range — and a loop stepping by SELECT_PAGE would skip the 500 it
  // never saw, while `fetchAudienceCount` in the browser, which asks for an
  // exact count rather than rows, went on reporting the whole list. Mailing
  // the first half of an audience and reporting the whole of it is the one
  // failure in here that nobody would ever notice.
  let from = 0;

  while (from < MAX_AUDIENCE) {
    let query = admin
      .from('email_contacts')
      .select('id, email, full_name, language, unsubscribe_token')
      .eq('subscribed', true)
      .is('bounced_at', null)
      // A stable order is what makes the paging correct rather than
      // approximately correct; without it two pages can overlap or skip.
      .order('email')
      .range(from, from + SELECT_PAGE - 1);

    if (singleEmail) query = query.eq('email', singleEmail);
    if (sources) query = query.overlaps('sources', sources);

    const { data, error } = await query;
    if (error) throw error;

    const page = (data ?? []) as AudienceMember[];
    members.push(...page);

    // An empty page is the only end-of-list signal left once the page size
    // itself cannot be trusted — and it is also the guard that keeps this a
    // loop rather than a hang.
    if (page.length === 0) break;

    from += page.length;
  }

  return members;
}

/**
 * Every address in a named list that can currently be written to.
 *
 * Read in two steps rather than as one join, and that is a deliberate trade.
 * The membership rows and the contacts are paged separately, each advancing by
 * what came back — the same rule `fetchAudience` follows and for the same
 * reason — so neither can quietly return half of itself. A join would be one
 * request and would put the correctness of a mailing on PostgREST's handling
 * of a filtered embedded resource under paging, which is a thing to look up
 * rather than a thing to rely on.
 *
 * `subscribed` and `bounced_at` are read from `email_contacts`, never from the
 * membership row — which holds no copy of either. Being in a list is not
 * permission to write to somebody; it only narrows who is asked.
 */
async function fetchListAudience(
  admin: SupabaseClient,
  listId: string
): Promise<AudienceMember[]> {
  const contactIds: string[] = [];
  let from = 0;

  while (from < MAX_AUDIENCE) {
    const { data, error } = await admin
      .from('email_list_members')
      .select('contact_id')
      .eq('list_id', listId)
      .order('contact_id')
      .range(from, from + SELECT_PAGE - 1);

    if (error) throw error;

    const page = (data ?? []) as { contact_id: string }[];
    contactIds.push(...page.map((row) => row.contact_id));

    if (page.length === 0) break;
    from += page.length;
  }

  const members: AudienceMember[] = [];

  for (let offset = 0; offset < contactIds.length; offset += LIST_LOOKUP_CHUNK) {
    const { data, error } = await admin
      .from('email_contacts')
      .select('id, email, full_name, language, unsubscribe_token')
      .in('id', contactIds.slice(offset, offset + LIST_LOOKUP_CHUNK))
      .eq('subscribed', true)
      .is('bounced_at', null);

    if (error) throw error;
    members.push(...((data ?? []) as AudienceMember[]));
  }

  // Sorted so the queue is written in address order, like every other
  // audience. Nothing depends on it — the batches are sliced from a Postgres
  // `order by email` on the queue itself, and a claimed batch is rebuilt from
  // `batch_key` — but a queue in an arbitrary order is harder to read back
  // when somebody is checking who a campaign went to.
  members.sort((a, b) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));

  return members;
}

/** Module-level, so two campaigns in one isolate still pace as one sender. */
let lastRequestAt = 0;

async function pace(): Promise<void> {
  const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The `Idempotency-Key` for one batch, derived from who is in it.
 *
 * This was `<campaign id>:<batch ordinal>`, with the ordinal continuing from
 * the number of recipients already settled — which is correct only while
 * "settled" advances in step with the ordinals. It does not: `markRecipients`
 * gives up after two attempts and returns rather than failing the call, so a
 * batch Resend accepted but nothing could record leaves the count behind while
 * the loop moves on. The next call then computes an ordinal an earlier batch
 * already used, for a *different* set of addresses, and Resend replays that
 * earlier response: a hundred people are written down as sent, against message
 * ids belonging to somebody else, and not one of them receives the letter. The
 * arithmetic lands the other way just as easily — on an ordinal never used —
 * and mails a hundred people who already have it.
 *
 * Keying on the content retires the question. The same recipients always
 * produce the same key, so re-sending a batch Resend already took is a replay
 * rather than a second delivery; a different set always produces a different
 * key, so nobody is recorded against a message that was not theirs.
 *
 * It is handed the set that is actually posted, never a superset: Resend
 * answers a repeated key carrying a different body with 409, not a replay.
 *
 * This function is only half the guarantee, and it is the half that cannot
 * stand on its own. A key computed from whoever is sendable *now* is a key
 * that moves when somebody unsubscribes from the footer of this very mailing
 * — which is exactly the moment a retry is most likely — and a moved key is a
 * second delivery to the ninety-nine people in the batch who already have the
 * letter. So the result is written onto the rows before the request goes out
 * (`claimBatch`), and a later pass reads it back rather than recomputing it
 * (`deliverPending`). This function is therefore called once per batch, for a
 * batch nothing has claimed yet.
 */
async function batchIdempotencyKey(
  campaignId: string,
  recipients: PendingRecipient[]
): Promise<string> {
  const material = recipients.map((recipient) => recipient.id).join(',');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

  // Well inside Resend's 256-character ceiling. 128 bits of a SHA-256 is not a
  // space in which two batches of this campaign collide.
  return `${campaignId}:b:${hex.slice(0, 32)}`;
}

/**
 * Works through this campaign's pending rows until they run out or the clock
 * does.
 *
 * Rows are read once, in a stable order, and then iterated in memory. That is
 * what `batchIdempotencyKey` depends on to reproduce a batch's key on a later
 * call, and it is also the cheaper guarantee: re-querying `pending` inside the
 * loop would read back any row whose
 * status update had failed and send to that person again on every pass.
 */
async function deliverPending(
  admin: SupabaseClient,
  campaign: CampaignRow,
  apiKey: string
): Promise<void> {
  const deadline = Date.now() + WALL_CLOCK_BUDGET_MS;

  // A counter for the log lines and nothing else. The idempotency key is
  // derived from each batch's own recipients, so nothing depends on this
  // number continuing from where the last call left off.
  let batchIndex = 0;

  const { data, error } = await admin
    .from('email_campaign_recipients')
    .select(
      'id, email, contact_id, batch_key, contact:email_contacts ( full_name, language, unsubscribe_token, subscribed, bounced_at )'
    )
    .eq('campaign_id', campaign.id)
    .eq('status', 'pending')
    .order('email')
    .limit(MAX_PENDING_PER_CALL);

  if (error) throw error;

  const pending = (data ?? []) as unknown as PendingRecipient[];

  // A row still pending but carrying a `batch_key` is one an earlier pass
  // posted — or tried to — and could not write down. Those rows are grouped
  // back into the batch they belong to rather than re-sliced out of this
  // queue, because the queue is not the same queue: anybody who unsubscribed
  // in between has been skipped here, and every boundary after them has
  // moved. Rebuilding the batch from the column is what makes the retry a
  // replay of a request Resend has already answered instead of a second
  // delivery to everybody in it.
  //
  // Claimed batches go first. They are the oldest unfinished work, and
  // settling them is what lets the rows leave `pending` — holding one while
  // posting new batches would keep a stale claim alive for no reason.
  const claimed = new Map<string, PendingRecipient[]>();
  const unclaimed: PendingRecipient[] = [];

  for (const recipient of pending) {
    if (recipient.batch_key) {
      const group = claimed.get(recipient.batch_key);
      if (group) group.push(recipient);
      else claimed.set(recipient.batch_key, [recipient]);
    } else {
      unclaimed.push(recipient);
    }
  }

  const batches: { slice: PendingRecipient[]; claimedKey: string | null }[] = [];

  for (const [key, slice] of claimed) batches.push({ slice, claimedKey: key });
  for (let offset = 0; offset < unclaimed.length; offset += BATCH_SIZE) {
    batches.push({ slice: unclaimed.slice(offset, offset + BATCH_SIZE), claimedKey: null });
  }

  for (const batch of batches) {
    if (Date.now() >= deadline) return;

    const stopped = await sendBatch(
      admin,
      campaign,
      batch.slice,
      batch.claimedKey,
      batchIndex,
      apiKey,
      deadline
    );
    batchIndex += 1;

    // Resend is refusing whole requests for a reason that is not about any one
    // address. Everything in this batch is still pending, so the next call
    // starts exactly here.
    if (stopped) return;
  }
}

/**
 * Writes a batch's idempotency key onto its rows, before the request goes out.
 *
 * This is the whole of the no-duplicate guarantee that lives in the database
 * rather than in the code's memory. Without it the key is recomputed on every
 * pass from whoever is sendable at that moment, and the one thing guaranteed
 * to change between a failed pass and the next one is exactly that — somebody
 * unsubscribing through the footer of the mailing in flight.
 *
 * Returns false rather than throwing, and the caller then posts nothing. An
 * unclaimed batch posted anyway would be a hundred messages with no record of
 * the key that carried them, which is the state this column exists to make
 * impossible.
 *
 * `status = 'pending'` is part of the match so a claim can never be written
 * over a row already recorded as sent, where the column is the audit trail of
 * which request delivered it.
 */
async function claimBatch(
  admin: SupabaseClient,
  campaignId: string,
  slice: PendingRecipient[],
  key: string
): Promise<boolean> {
  const ids = slice.map((recipient) => recipient.id);

  const { data, error } = await admin
    .from('email_campaign_recipients')
    .update({ batch_key: key })
    .eq('campaign_id', campaignId)
    .eq('status', 'pending')
    .in('id', ids)
    .select('id');

  if (error) {
    console.error('[PAWTX] Could not claim a batch for campaign %s', campaignId, error);
    return false;
  }

  // Fewer rows than were asked for means somebody else is working through this
  // campaign at the same time — two tabs resuming it, most likely. Posting
  // then would be posting a batch half of which belongs to another pass.
  if ((data?.length ?? 0) !== ids.length) {
    console.error(
      '[PAWTX] Claimed %s of %s rows for a batch of campaign %s; not posting it',
      data?.length ?? 0,
      ids.length,
      campaignId
    );
    return false;
  }

  return true;
}

/**
 * Takes the claim back off a batch nothing was accepted from.
 *
 * Only called where that is known: a flat rejection (Resend read the request
 * and refused it) and a 429 (the rate limiter answered before Resend looked at
 * it). A 5xx or a request that was never answered keeps its claim, because
 * either of those can sit on top of a batch Resend did take — and a claim held
 * for nothing costs one wasted replay, while a claim released too early costs
 * a hundred people a second copy of the letter.
 */
async function releaseClaim(
  admin: SupabaseClient,
  campaignId: string,
  slice: PendingRecipient[]
): Promise<void> {
  const { error } = await admin
    .from('email_campaign_recipients')
    .update({ batch_key: null })
    .eq('campaign_id', campaignId)
    .eq('status', 'pending')
    .in(
      'id',
      slice.map((recipient) => recipient.id)
    );

  if (error) {
    console.error('[PAWTX] Could not release a batch claim on campaign %s', campaignId, error);
  }
}

/**
 * One request to /emails/batch, and the bookkeeping for what came back.
 * Returns true when the campaign should stop for now, leaving this batch
 * pending.
 *
 * The `Idempotency-Key` is never random, because the case it protects against
 * is precisely a retry: a call killed between Resend accepting a batch and
 * this function recording it would otherwise send those hundred messages
 * twice. For a batch nobody has claimed yet the key is derived from its own
 * recipients; for one a previous pass claimed it is read back off the rows,
 * and `claimedKey` is how this function is told which of the two this is.
 *
 * Those two cases differ in one more way, and it is the point of the whole
 * mechanism. An unclaimed batch is filtered first: anybody deleted from the
 * list or unsubscribed since the queue was written is taken out, because the
 * footer of a long mailing is exactly where an opt-out arrives mid-send and
 * honouring it promptly is what that footer promises. A claimed batch is NOT
 * filtered — it is posted as the set that was already posted, opt-outs
 * included — because an idempotent retry is only a replay while the request is
 * identical. Resend answers the same key carrying a different body with 409,
 * not a replay, and the fallback from a 409 is a hundred separate messages
 * under keys Resend has never seen: a hundred second copies.
 *
 * So the trade is explicit. When the original request was accepted — which is
 * the only reason a claim outlives a pass — the replay delivers nothing at
 * all, and the opt-out costs nobody anything. When it never reached Resend,
 * one person who unsubscribed in the last few seconds receives one message
 * they had asked not to. That is a far smaller wrong than the alternative,
 * and CAN-SPAM's ten business days are not in danger from it.
 */
async function sendBatch(
  admin: SupabaseClient,
  campaign: CampaignRow,
  slice: PendingRecipient[],
  claimedKey: string | null,
  batchIndex: number,
  apiKey: string,
  deadline: number
): Promise<boolean> {
  const sendable: PendingRecipient[] = [];
  const orphaned: PendingRecipient[] = [];
  const withdrawn: PendingRecipient[] = [];

  for (const recipient of slice) {
    // A test send may legitimately have no contact row behind it.
    if (campaign.is_test) {
      sendable.push(recipient);
      continue;
    }

    // No contact means the address was deleted from the list after this
    // campaign was queued — so either the person asked or an admin did, and
    // the one thing not to do is send them a bulk message whose unsubscribe
    // link cannot work.
    //
    // It is also the one case a claimed batch cannot replay: the name, the
    // language and the unsubscribe token that went into that message are gone
    // with the contact row, so the request can no longer be rebuilt as it was
    // sent whatever is done here. The batch goes out without them under the
    // claimed key, Resend answers 409 if it already has it, and the fallback
    // sends one at a time — which can mean a second copy for the others. It
    // needs a contact to be *deleted*, not unsubscribed, in the seconds
    // between a failed recording and the retry; docs/mailing-list.md says what
    // would close it for good.
    if (!recipient.contact) {
      orphaned.push(recipient);
      continue;
    }

    // Opted out, or marked as bouncing, since the queue was written. The
    // audience filter ran once at that moment and cannot know about this; a
    // long campaign carries its own unsubscribe link, so the people most
    // likely to be caught here are the ones acting on this very mailing.
    // Honouring that promptly is the whole promise the footer makes — except
    // inside a claimed batch, where dropping them would turn a replay into a
    // hundred fresh deliveries. See the note above this function.
    if (!claimedKey && (!recipient.contact.subscribed || recipient.contact.bounced_at)) {
      withdrawn.push(recipient);
      continue;
    }

    sendable.push(recipient);
  }

  /**
   * Takes the people this batch will not write to out of the queue.
   *
   * Deliberately NOT called before the send, and the rule it keeps is that a
   * slice leaves `pending` all at once or not at all. `deliverPending` slices
   * the unclaimed rows by position, so anything that leaves the queue early
   * moves every boundary after it: marking these rows first meant that a pass
   * which sent a batch and then failed to record it left behind a *different*
   * queue, the retry sliced a different set, and a hundred people who already
   * had the letter received it again.
   *
   * `batch_key` is now what carries that guarantee across a pass — a claimed
   * batch is rebuilt from the column rather than from a position — but the
   * ordering here still matters for the batches behind this one, which are
   * still sliced by position and have not been claimed yet.
   */
  const retireUnsendable = async (): Promise<void> => {
    if (orphaned.length > 0) {
      await markRecipients(
        admin,
        orphaned.map((recipient) => ({
          id: recipient.id,
          campaign_id: campaign.id,
          email: recipient.email,
          status: 'failed',
          error: 'The contact was removed from the mailing list before this message went out'
        }))
      );
    }

    if (withdrawn.length > 0) {
      await markRecipients(
        admin,
        withdrawn.map((recipient) => ({
          id: recipient.id,
          campaign_id: campaign.id,
          email: recipient.email,
          status: 'failed',
          error: 'Unsubscribed, or marked as bouncing, after this campaign was queued'
        }))
      );
    }
  };

  // Nothing to send from this slice, so there is no batch to record and these
  // rows can leave the queue now.
  if (sendable.length === 0) {
    await retireUnsendable();
    return false;
  }

  const items = sendable.map((recipient) => buildMessage(campaign, recipient));

  // Keyed on exactly what is being posted, and that matters more than it
  // sounds. An idempotency key is a claim about a request; Resend answers the
  // same key carrying a *different* body with 409 invalid_idempotent_request,
  // which is not transient, so the code below would fall through to sending
  // the batch one message at a time under fresh per-recipient keys — every one
  // of them a real second delivery. Keying on the whole slice while posting
  // only `sendable` set that trap: the two sets differ the moment anybody in
  // the slice unsubscribes or is deleted.
  //
  // And a key recomputed on each pass is not reproducible either, however it
  // is derived, because the set it is derived from legitimately shrinks: the
  // footer of this mailing is where an opt-out arrives. So an unclaimed batch
  // writes its key onto its own rows before posting anything, and a claimed
  // one is posted under the key it already carries.
  const key = claimedKey ?? (await batchIdempotencyKey(campaign.id, sendable));

  if (!claimedKey && !(await claimBatch(admin, campaign.id, sendable, key))) {
    await noteCampaignError(
      admin,
      campaign.id,
      `A batch of ${sendable.length} could not be marked with its idempotency key, so it was ` +
        'not sent. Those recipients are still queued and the next attempt will try again — ' +
        'nothing went out twice, and nothing went out at all.'
    );
    return true;
  }

  let attempt = 0;
  while (true) {
    await pace();
    const response = await postToResend(RESEND_BATCH_ENDPOINT, apiKey, items, key);

    if (response.ok) {
      if (!(await recordBatchResult(admin, campaign, sendable, response.body))) {
        await noteCampaignError(
          admin,
          campaign.id,
          `Resend accepted ${sendable.length} messages but recording them failed; ` +
            'the campaign stopped so the next attempt records them instead of sending more'
        );
        return true;
      }

      // Recorded, so the slice is settled and the rows nobody is writing to
      // can leave the queue with it.
      await retireUnsendable();
      return false;
    }

    // 429 is the account's ten-requests-per-second limit, a 5xx is Resend
    // having a bad minute, and a request that never got an answer is the same
    // kind of thing. None of them say anything about a particular address, so
    // none of them may mark a recipient `failed` — a failed row is final in
    // this schema and nothing retries it, so that would be quietly deciding
    // these hundred people are not getting the letter.
    const transient = response.status === 429 || response.status >= 500 || response.status === 0;

    if (!transient) {
      console.warn(
        '[PAWTX] Batch %s of campaign %s was rejected (%s); falling back to one at a time',
        batchIndex,
        campaign.id,
        response.status
      );
      // Resend read this request and refused it, so nothing in it was
      // accepted and the claim is protecting nothing. Released before the
      // individual sends, so that whatever they leave behind is re-sliced
      // afresh on the next pass instead of being posted again under a key
      // this batch has already been refused for.
      await releaseClaim(admin, campaign.id, sendable);
      // Resend does not document what happens to the other ninety-nine
      // messages when one item is invalid, so the whole request has to be
      // assumed lost. Sending the batch individually is what finds the one bad
      // address instead of letting it hold up everybody behind it.
      const stopped = await sendIndividually(admin, campaign, sendable, apiKey, deadline);
      // Only once the slice is finished with. A run that stopped on the clock
      // leaves the whole slice pending, including these.
      if (!stopped) await retireUnsendable();
      return stopped;
    }

    if (attempt >= TRANSIENT_RETRIES || Date.now() >= deadline) {
      // 429 is the rate limiter answering before Resend looked at the
      // messages, so this batch was certainly not accepted and its claim can
      // go — which lets the next pass re-slice it and, this time, leave out
      // anybody who has unsubscribed in the meantime. A 5xx or an unanswered
      // request keeps its claim: either can sit on top of a batch Resend did
      // take, and the cost of guessing wrong there is a hundred duplicates.
      if (response.status === 429) await releaseClaim(admin, campaign.id, sendable);

      await noteCampaignError(
        admin,
        campaign.id,
        `Resend returned ${response.status} for a batch of ${items.length}; ` +
          `${items.length} recipients are still queued`
      );
      return true;
    }

    attempt += 1;
    // The same key on the retry: if the first attempt did reach Resend before
    // the error came back, this gets the original response rather than a second
    // delivery. `Retry-After` is honoured when Resend sends one.
    await sleep(response.retryAfterMs ?? 1000 * attempt);
  }
}

/**
 * Marks a batch Resend accepted.
 *
 * The response's `data` array is index-aligned with the request, so each
 * message's id is read by position. A shorter array than was sent is not
 * documented and should not happen; if it does, those messages were still
 * accepted as part of a 2xx, so recording them as `failed` would be claiming
 * somebody did not get a letter Resend took. They are recorded as sent with no
 * provider id — the honest version: delivered, not traceable — and the reason
 * is written onto those recipient rows themselves, not onto the campaign,
 * which clears its `last_error` when a later pass succeeds.
 */
async function recordBatchResult(
  admin: SupabaseClient,
  campaign: CampaignRow,
  sendable: PendingRecipient[],
  body: string
): Promise<boolean> {
  let ids: (string | null)[] = [];
  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed?.data)) {
      ids = parsed.data.map((entry: { id?: string }) => entry?.id ?? null);
    }
  } catch {
    // A 2xx whose body cannot be read still means Resend took the messages.
    console.error('[PAWTX] Could not parse the Resend batch response for campaign', campaign.id);
  }

  if (ids.length !== sendable.length) {
    console.error(
      '[PAWTX] Resend returned %s ids for a batch of %s on campaign %s',
      ids.length,
      sendable.length,
      campaign.id
    );
  }

  // Deliberately NOT written to the campaign's `last_error`. That field is for
  // work the campaign gave up on, and `settleCampaign` clears it when a later
  // pass delivers what was queued — which would erase this, a permanent fact
  // about particular messages, the moment the campaign finished successfully.
  // It belongs on the rows it is about, where it survives and where an admin
  // chasing one person's letter will actually look.
  const untraceable =
    ids.length === sendable.length
      ? null
      : `Resend accepted this message as part of a batch of ${sendable.length} but returned ` +
        `${ids.length} message ids, so it has no provider id to trace. It was sent.`;

  const sentAt = new Date().toISOString();
  return await markRecipients(
    admin,
    sendable.map((recipient, index) => ({
      id: recipient.id,
      campaign_id: campaign.id,
      email: recipient.email,
      status: 'sent',
      provider_id: ids[index] ?? null,
      error: ids[index] ? null : untraceable,
      sent_at: sentAt
    }))
  );
}

/**
 * The fallback for a batch Resend refused outright: one request per address, so
 * that one malformed entry costs one recipient instead of a hundred. Returns
 * true when the clock ran out partway, leaving the rest pending.
 *
 * Each message gets its own idempotency key, built from the campaign and the
 * recipient's row id. The batch's key cannot be reused here — a hundred
 * different messages sharing one key is the worst version of this endpoint,
 * with Resend sending the first and replaying its response for the other
 * ninety-nine while all of them are marked sent and ninety-nine people get
 * nothing.
 */
async function sendIndividually(
  admin: SupabaseClient,
  campaign: CampaignRow,
  sendable: PendingRecipient[],
  apiKey: string,
  deadline: number
): Promise<boolean> {
  for (const recipient of sendable) {
    if (Date.now() >= deadline) return true;

    await pace();
    const response = await postToResend(
      RESEND_SINGLE_ENDPOINT,
      apiKey,
      buildMessage(campaign, recipient),
      `${campaign.id}:${recipient.id}`
    );

    if (response.ok) {
      let providerId: string | null = null;
      try {
        providerId = JSON.parse(response.body)?.id ?? null;
      } catch {
        providerId = null;
      }

      const recorded = await markRecipients(admin, [
        {
          id: recipient.id,
          campaign_id: campaign.id,
          email: recipient.email,
          status: 'sent',
          provider_id: providerId,
          sent_at: new Date().toISOString()
        }
      ]);

      // Same rule as the batch path: a letter that went out and could not be
      // written down stops the campaign. This row's key is
      // `<campaign>:<recipient id>` and does not move, so the next pass
      // replays rather than delivers — but only while Resend still remembers
      // the key, which is 24 hours. Carrying on would spend that window
      // sending the rest instead of recording this one.
      if (!recorded) {
        await noteCampaignError(
          admin,
          campaign.id,
          'A message was accepted by Resend but could not be recorded; the campaign stopped ' +
            'so the next attempt can record it. Resume it today — the no-duplicate guarantee ' +
            'expires after 24 hours.'
        );
        return true;
      }

      continue;
    }

    // A transient failure here leaves the row pending for the next call, for
    // the same reason as in `sendBatch`. Only an answer about this address
    // marks this address failed.
    if (response.status === 429 || response.status >= 500 || response.status === 0) {
      await noteCampaignError(
        admin,
        campaign.id,
        `Resend returned ${response.status} while sending one at a time; ` +
          'the rest of the batch is still queued'
      );
      return true;
    }

    // Resend's text can name the address it rejected, which is why it is only
    // ever written to this row — readable by an admin under RLS — and never
    // returned to the browser.
    await markRecipients(admin, [
      {
        id: recipient.id,
        campaign_id: campaign.id,
        email: recipient.email,
        status: 'failed',
        error: truncate(`Resend rejected the message (${response.status}): ${response.body}`)
      }
    ]);
  }

  return false;
}

/** One message, rendered for one contact. */
function buildMessage(campaign: CampaignRow, recipient: PendingRecipient): Record<string, unknown> {
  const contact = recipient.contact;
  const language: ContactLanguage = contact?.language === 'es' ? 'es' : 'en';
  // One token, two addresses for it: the header's, which a mail client POSTs,
  // and the footer's, which a person clicks. See both builders for why they
  // cannot be the same URL.
  const token = contact?.unsubscribe_token ?? crypto.randomUUID();
  const unsubscribeUrl = buildUnsubscribeUrl(token);

  const copy = renderBroadcast({
    subject: campaign.subject,
    body: campaign.body,
    language,
    fullName: contact?.full_name ?? null,
    unsubscribePageUrl: buildUnsubscribePageUrl(token)
  });

  return {
    from: FROM_ADDRESS,
    to: [recipient.email],
    subject: copy.subject,
    html: emailLayout(copy.subject, copy.bodyHtml),
    text: copy.text,
    reply_to: REPLY_TO,
    // The header pair is RFC 8058 one-click unsubscribe. Gmail and Outlook show
    // their own "unsubscribe" control for a bulk sender that sends it, and
    // increasingly penalise one that does not — and a reader who can opt out in
    // one tap does that instead of reporting the message as spam, which is what
    // actually protects the organisation's ability to send a donation receipt.
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    },
    tags: [{ name: 'kind', value: campaign.is_test ? 'broadcast_test' : 'broadcast' }]
  };
}

/**
 * The machine address: what goes in the `List-Unsubscribe` header, and what a
 * mail client POSTs for RFC 8058 one-click. Nothing renders it, so it does not
 * matter that the platform serves this endpoint as `text/plain`.
 *
 * `UNSUBSCRIBE_URL_BASE` exists so the endpoint can move behind a nicer
 * hostname later without re-sending anything; the default is the function's
 * own URL, which is where it lives today.
 */
function buildUnsubscribeUrl(token: string): string {
  const base =
    Deno.env.get('UNSUBSCRIBE_URL_BASE') ??
    `${Deno.env.get('SUPABASE_URL')}/functions/v1/email-unsubscribe`;
  return `${base}?token=${encodeURIComponent(token)}`;
}

/**
 * The human address: the link a reader actually clicks, on the organisation's
 * own site.
 *
 * These are two different URLs on purpose. Supabase's gateway rewrites an HTML
 * response from an Edge Function to `text/plain` with `nosniff`, so the
 * function's own address shows a person the markup rather than a page with a
 * button — fine for a mail client, useless for the reader. pawtx.org is static
 * on its own origin, nothing rewrites it, and `?unsubscribe=<token>` is read
 * there exactly like `?verify=` and `?donation=` already are.
 *
 * `SITE_URL` is **a comma-separated list**, not one address: the production
 * site first, then `http://localhost:3000` for development. That is
 * create-checkout-session's convention and the secret is shared with it, so
 * reusing the name means reusing the parsing — the first entry is the
 * production one.
 *
 * Reading the whole string instead produced
 * `https://pawtx.org,http://localhost:3000/?unsubscribe=…` in the first real
 * test send: a dead link, in the footer of a letter somebody had already
 * received, standing where the law requires a working opt-out and where a
 * reader who cannot find one presses "report spam" instead. Found by sending
 * one message to one inbox, which no amount of reading the code had.
 */
function buildUnsubscribePageUrl(token: string): string {
  const site =
    (Deno.env.get('SITE_URL') ?? '')
      .split(',')
      .map((entry) => entry.trim().replace(/\/+$/, ''))
      .filter(Boolean)[0] ?? 'https://pawtx.org';

  return `${site}/?unsubscribe=${encodeURIComponent(token)}`;
}

interface ResendResult {
  ok: boolean;
  status: number;
  body: string;
  retryAfterMs: number | null;
}

/**
 * One request to Resend. A network failure is reported as status 0 rather than
 * thrown, so the caller has one place to decide what a failure means instead
 * of two.
 */
async function postToResend(
  url: string,
  apiKey: string,
  payload: unknown,
  idempotencyKey: string
): Promise<ResendResult> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        // Documented as valid for 24 hours and capped at 256 characters. A
        // batch's key is a campaign uuid and half a SHA-256 (about 70
        // characters); an individual message's is two uuids and a colon. Both
        // are well inside it, and the slice is a belt rather than a braces.
        'Idempotency-Key': idempotencyKey.slice(0, 256)
      },
      body: JSON.stringify(payload)
    });

    const body = await response.text();
    const retryAfter = Number(response.headers.get('retry-after'));

    return {
      ok: response.ok,
      status: response.status,
      body,
      retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null
    };
  } catch (error) {
    console.error('[PAWTX] A Resend request failed before it was answered', error);
    return { ok: false, status: 0, body: describeError(error), retryAfterMs: null };
  }
}

interface RecipientPatch {
  id: string;
  /**
   * Carried on every patch although nothing here changes them.
   *
   * This write is an upsert, and an upsert is an INSERT that falls back to an
   * UPDATE — Postgres builds the proposed row and checks its NOT NULL
   * constraints before it ever looks for the conflicting id. A patch of id and
   * status alone proposes a row with no campaign and no address, which is
   * refused outright, and the recipients would stay 'pending' for ever while
   * the mail went out. The values are the ones already on the row, so the
   * UPDATE half writes them back unchanged.
   */
  campaign_id: string;
  email: string;
  status: string;
  provider_id?: string | null;
  error?: string | null;
  sent_at?: string | null;
}

/**
 * Writes the verdict for up to a hundred recipients in one request.
 *
 * An upsert on the primary key rather than a hundred updates: a round trip per
 * message would cost more of the budget than the sending does. `campaign_id`
 * and `email` ride along unchanged because an upsert has to propose a whole
 * valid row before the conflict on `id` sends it down the UPDATE path — see
 * RecipientPatch.
 *
 * Retried once, and loud if it still fails, because this is the one write
 * standing between a message that went out and a message that goes out twice.
 */
/**
 * Records a verdict against each recipient row. Returns whether it stuck —
 * the batch path stops the campaign when it did not, so that the next call
 * writes these rows down instead of sending the hundred behind them.
 */
async function markRecipients(
  admin: SupabaseClient,
  patches: RecipientPatch[]
): Promise<boolean> {
  if (patches.length === 0) return true;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { error } = await admin
      .from('email_campaign_recipients')
      .upsert(patches, { onConflict: 'id' });

    if (!error) return true;

    console.error('[PAWTX] Could not record recipient outcomes (attempt %s)', attempt + 1, error);
    if (attempt === 0) await sleep(250);
  }

  console.error(
    '[PAWTX] %s recipient outcomes could not be recorded — the rows stay pending',
    patches.length
  );

  return false;
}

/**
 * Recounts the campaign from its rows and writes the result.
 *
 * Counted rather than tallied in memory, so a resumed campaign reports its
 * whole progress and not just this call's share of it.
 */
async function settleCampaign(
  admin: SupabaseClient,
  campaign: CampaignRow
): Promise<{ sent: number; failed: number; pending: number; status: string }> {
  const sent = await countByStatus(admin, campaign.id, 'sent');
  const failed = await countByStatus(admin, campaign.id, 'failed');
  const pending = await countByStatus(admin, campaign.id, 'pending');

  const patch: Record<string, unknown> = { sent_count: sent, failed_count: failed };
  let status = campaign.status;

  if (pending === 0) {
    // `failed` is reserved for a broadcast where nothing at all went out. A
    // campaign where six addresses out of four hundred were rejected is a
    // campaign that was sent, and the six are named on the recipient rows.
    status = sent > 0 ? 'sent' : 'failed';
    patch.status = status;
    patch.finished_at = new Date().toISOString();

    // A campaign that recovered must stop reporting the thing it recovered
    // from. `last_error` is written by a pass that gave up — "100 recipients
    // are still queued" — and if a later pass delivers them, that sentence is
    // no longer true of anything. Left standing it tells an admin a finished
    // send is missing a hundred people, which is the kind of false alarm that
    // ends with somebody pressing Send a second time.
    if (status === 'sent') patch.last_error = null;
  }

  const { error } = await admin.from('email_campaigns').update(patch).eq('id', campaign.id);
  if (error) throw error;

  return { sent, failed, pending, status };
}

async function countByStatus(
  admin: SupabaseClient,
  campaignId: string,
  status: string
): Promise<number> {
  const { count, error } = await admin
    .from('email_campaign_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('campaign_id', campaignId)
    .eq('status', status);

  if (error) throw error;
  return count ?? 0;
}

/** Best effort: a campaign that cannot record why it stalled has still stalled. */
async function noteCampaignError(
  admin: SupabaseClient,
  campaignId: string,
  message: string
): Promise<void> {
  const { error } = await admin
    .from('email_campaigns')
    .update({ last_error: truncate(message) })
    .eq('id', campaignId);

  if (error) console.error('[PAWTX] Could not record the campaign error', error);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string): string {
  return value.length > MAX_ERROR_LENGTH ? `${value.slice(0, MAX_ERROR_LENGTH - 3)}...` : value;
}
