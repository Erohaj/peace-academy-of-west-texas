import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.47.10';
import { readSvixHeaders, verifySvixSignature } from '../_shared/svixSignature.ts';

/**
 * Resend webhook -- the only writer of `email_contacts.bounced_at`, and the
 * only thing that takes a dead mailbox out of the audience without a human
 * noticing it in Resend's dashboard first.
 *
 * Mailing a dead address over and over is one of the quickest ways to lose a
 * sending reputation, and losing it does not announce itself: mail stops
 * arriving for everybody, including the RSVP confirmations and the donation
 * receipts, which share this Resend account. That is the whole reason this
 * endpoint exists.
 *
 * Deploy WITHOUT JWT verification -- Resend has no Supabase session, the same
 * as Stripe and the unsubscribe link:
 *
 *   supabase functions deploy resend-webhook --no-verify-jwt
 *
 * The Svix signature is what authenticates the caller, so
 * RESEND_WEBHOOK_SECRET must be set or this refuses everything. It is the one
 * endpoint here that an unauthenticated stranger can reach and have it write
 * to the mailing list, and an unsigned "everybody bounced" would empty the
 * audience in one request.
 *
 * Point Resend at it (Dashboard -> Webhooks -> Add Endpoint) and subscribe to
 * `email.bounced` and `email.complained`. Anything else it is sent is
 * acknowledged and ignored.
 */

// Wide on purpose; see the note on VerifyOptions.toleranceSeconds. The
// signature is what proves the sender, not the clock.
const TIMESTAMP_TOLERANCE_SECONDS = 60 * 60 * 24;

interface ResendEvent {
  type?: string;
  created_at?: string;
  data?: {
    email_id?: string;
    to?: string[] | string;
    bounce?: { type?: string; subType?: string; message?: string };
  };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const secret = Deno.env.get('RESEND_WEBHOOK_SECRET');
  if (!secret) {
    console.error('[PAWTX] resend-webhook is missing RESEND_WEBHOOK_SECRET');
    return new Response('Not configured', { status: 500 });
  }

  // Raw, before anything parses it: the signature is over these bytes.
  const rawBody = await req.text();

  const verification = await verifySvixSignature({
    secret,
    headers: readSvixHeaders(req.headers),
    body: rawBody,
    toleranceSeconds: TIMESTAMP_TOLERANCE_SECONDS
  });

  if (!verification.ok) {
    console.error(`[PAWTX] resend-webhook rejected a request: ${verification.reason}`);
    return new Response('Invalid signature', { status: 400 });
  }

  let event: ResendEvent;
  try {
    event = JSON.parse(rawBody);
  } catch {
    // Signed by us and still unparseable: nothing to retry, so do not ask for
    // one. 400 rather than 500 for the same reason.
    console.error('[PAWTX] resend-webhook got a signed body that is not JSON');
    return new Response('Invalid payload', { status: 400 });
  }

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } }
  );

  // Resend's own event time, not ours. A retry that lands ten hours late must
  // record when the mailbox answered, not when we finally heard about it.
  const occurredAt = parseEventTime(event.created_at);
  const addresses = recipientsOf(event);

  try {
    switch (event.type) {
      case 'email.bounced': {
        const bounceType = event.data?.bounce?.type;

        // Only a permanent bounce means the mailbox is gone. The other kinds
        // are facts about one message rather than about the address -- a full
        // mailbox, something too large -- or Resend declining to say.
        // Suppressing an address on either would quietly cut off somebody
        // whose inbox was briefly full, and nothing in the panel would ever
        // put them back.
        //
        // Allowlisting `Permanent` rather than excluding the others is
        // deliberate, and Resend's own documentation is the reason: one page
        // names the non-permanent type `Transient`, another `Temporary`, and
        // the subtype list is explicitly incomplete. An exclusion list would
        // have to be right about names nobody has pinned down; this only has
        // to be right about one, and anything unrecognised is ignored, which
        // is the safe direction.
        if (bounceType !== 'Permanent') {
          console.log(
            `[PAWTX] resend-webhook: ignoring a ${bounceType ?? 'typeless'} bounce` +
              ` (${event.data?.bounce?.subType ?? 'no subtype'})`
          );
          return ok();
        }

        for (const address of addresses) await markBounced(admin, address, occurredAt);
        return ok();
      }

      case 'email.complained': {
        // Worse than a bounce and a different fact: it arrived, and they
        // pressed "spam". Nothing may be sent to them again, so this is an
        // unsubscribe -- recorded exactly as the footer link records one, and
        // deliberately not as a bounce, because the mailbox is alive.
        for (const address of addresses) await markComplained(admin, address, occurredAt);
        return ok();
      }

      default:
        // Acknowledged, so Resend does not retry an event we never asked for.
        console.log(`[PAWTX] resend-webhook: nothing to do for ${event.type ?? 'an event with no type'}`);
        return ok();
    }
  } catch (error) {
    // 500 on purpose: Resend retries with backoff out to ten hours, which is
    // what should happen when the database was the thing that failed. The
    // alternative is losing the bounce silently.
    console.error('[PAWTX] resend-webhook failed to record an event', error);
    return new Response('Failed to record', { status: 500 });
  }
});

function ok(): Response {
  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
}

function parseEventTime(value: string | undefined): string {
  if (!value) return new Date().toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

/**
 * `to` is documented as an array of the impacted recipients, but a string has
 * been seen in the wild on other providers and costs one line to accept.
 * Addresses are folded because `email_contacts.email` is stored folded and a
 * CHECK enforces it -- matching without folding would silently find nobody.
 */
function recipientsOf(event: ResendEvent): string[] {
  const raw = event.data?.to;
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];

  return list
    .map((entry) => {
      // Documented as bare addresses, but `from` on the same payload carries
      // a display name, so accept "Name <a@b.com>" rather than quietly match
      // nothing if `to` ever grows one.
      const angled = entry.match(/<([^>]+)>/);
      return (angled ? angled[1] : entry).trim().toLowerCase();
    })
    .filter((entry) => entry.includes('@'));
}

/**
 * Set-once. The filter on `bounced_at is null` is what makes a retry -- or a
 * replay from Resend's dashboard -- a no-op, and it keeps the date of the
 * first bounce rather than the latest, which is the one worth having when the
 * question a year later is how long this address has been dead.
 */
async function markBounced(admin: SupabaseClient, email: string, at: string): Promise<void> {
  const { data, error } = await admin
    .from('email_contacts')
    .update({ bounced_at: at })
    .eq('email', email)
    .is('bounced_at', null)
    .select('id');

  if (error) throw error;

  if (!data || data.length === 0) {
    // Either already recorded, or an address the organisation does not hold:
    // a contact-form reply to the inbox, say. Neither is an error, and both
    // are worth seeing in the log.
    console.log(`[PAWTX] resend-webhook: no new bounce to record for ${email}`);
    return;
  }

  console.log(`[PAWTX] resend-webhook: recorded a permanent bounce for ${email}`);
}

/**
 * Both columns move together or neither does:
 * `email_contacts_unsubscribe_consistent` refuses an unsubscribe with no date.
 * The filter on `subscribed` keeps a retry from overwriting the date of the
 * original complaint, and from re-unsubscribing somebody an admin has since
 * deliberately put back.
 */
async function markComplained(admin: SupabaseClient, email: string, at: string): Promise<void> {
  const { data, error } = await admin
    .from('email_contacts')
    .update({ subscribed: false, unsubscribed_at: at })
    .eq('email', email)
    .eq('subscribed', true)
    .select('id');

  if (error) throw error;

  if (!data || data.length === 0) {
    console.log(`[PAWTX] resend-webhook: nothing to unsubscribe for ${email}`);
    return;
  }

  console.log(`[PAWTX] resend-webhook: unsubscribed ${email} after a spam complaint`);
}
