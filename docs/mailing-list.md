# The mailing list

**Installed on the hosted project on 2026-12-05. Nothing has been sent.**
Migration `20261204120000` is applied — `supabase migration list` shows it in
`remote` — and `send-broadcast` and `email-unsubscribe` are both `ACTIVE`, the
second with `verify_jwt: false`, which is the one deployment flag here that
matters. The backfill ran and `email_contacts` holds **103 addresses**, merged
from 53 RSVPs, 31 donations, 30 event volunteers, 6 accounts and 3 contact
messages — 123 rows deduplicated to 103 people. `email_campaigns` is empty, so
no broadcast has gone to anybody: not to a subscriber, not to the owner's own
address, not through Resend.

What that leaves unproven is step 5, and it is the step no amount of SQL can
stand in for. The database objects exist; whether a letter actually lands in
somebody's inbox, carrying a `List-Unsubscribe` header that their mail client
honours, is a thing you find out by sending one. `npm run lint` is this
repository's only automated gate and it cannot tell you whether an email
arrived.

Steps 2 to 4 below are done. They are kept rather than deleted because this is
also the runbook for doing it again — a rebuilt project, a second organisation,
or somebody asking in a year why `email-unsubscribe` is deployed differently
from everything else.

What follows is the list to work down, in the order it has to happen, with what
breaks if a step is skipped. It is written for the one person who operates this
site, and every step is something that person does by hand. **The SQL in step 2
is run by a human in the Supabase dashboard or by a linked CLI, never by an
agent** — this change adds three tables, eight triggers and a backfill to a
database holding real donations, real signatures and real volunteer hours.

The ordering trap is at the top rather than buried in step 5, because it is the
one that bites first — and on this project it has already been stepped around,
which is why the backend went up before the frontend. `VITE_EMAIL_ENABLED` has
been `'true'` in `.github/workflows/deploy.yml` since the RSVP confirmation
work, so **the admin panel's new Mailing List section ships the moment the
frontend is pushed to `main`**, whether or not the database and the functions
are there to answer it. Done in this order the push is now safe; done the other
way round, the next person to open the panel gets a section that cannot list a
contact and a Send button that posts into nothing. On a fresh project, do steps
2 to 4 before that push.

---

## 0. What this is

One table of every email address the organisation holds, filled by the database
itself rather than by anybody remembering to copy an address across. Seven
existing tables feed it through triggers — `rsvps`, `donations`,
`contact_messages`, `volunteer_applications`, `event_volunteers`,
`document_signatures` and `profiles` — and the migration backfills everything
already in them, oldest first, so the newest spelling of a name and the most
recent language choice win. An admin then writes a message in the panel, picks
a slice of the list, and it goes out through Resend. Every message carries a
one-click unsubscribe that actually unsubscribes.

| | |
|---|---|
| Migration | `supabase/migrations/20261204120000_email_contacts.sql` |
| Tables | `email_contacts`, `email_campaigns`, `email_campaign_recipients` |
| New Edge Functions | `send-broadcast`, `email-unsubscribe` |
| Admin UI | `src/components/admin/MailingAdmin.tsx`, section `mailing` in `AdminPanel.tsx` |
| Data access | `src/lib/api/emailContacts.ts` |
| Feature flag | `VITE_EMAIL_ENABLED` — gates the **sending** half only |

Three things about the model are worth knowing before touching any of it.

**The triggers can add an address; they can never put a removed one back.**
`email_contact_upsert` merges the `sources` array, refreshes the name, the
language and `last_seen_at`, and on conflict it does not write `subscribed`,
`unsubscribed_at`, `unsubscribe_token` or `first_seen_at` at all. Somebody who
unsubscribed in March and books an event in June is recorded as having booked
and stays off the list. Re-subscribing is a deliberate act by an admin, and
only on that person's request.

**A trigger failing never costs a donation.** `email_contacts_capture()` wraps
itself in `exception when others then raise warning` and returns `new`. It is
one generic function on all seven tables, told which columns to read through
`TG_ARGV`, and it runs inside the transaction that books an RSVP, records a
payment from the Stripe webhook or files a signed release. A constraint it
tripped over must show up as a warning in the Postgres log, not as a rolled-back
booking.

**Sending is not an open relay.** `send-broadcast` is the first Edge Function
here that authenticates an *admin*: the caller's `Authorization` header is
handed to an anon-key client, `auth.getUser()` establishes who they are, and
`is_admin()` decides whether they may send. Only then does a second,
service-role client do any writing. The `single` audience may only target an
address already in `email_contacts`, and the test send forces the recipient to
the caller's own address.

Do not over-read that last part. It is not a wall against a stolen admin
session: whoever holds one can mail all 103 people on the list, and can add a
new address to it through `admin_add_email_contact`, which exists so staff can
enter the address somebody handed them on paper. What the rule buys is that a
slip on this screen cannot mail a stranger, and that every address a broadcast
reaches is a row with a source and a date behind it. **The admin session is
the boundary** — which is why `profiles.role` is set from the Supabase
dashboard and never from the site.

## 1. Read the SQL first

- [ ] Read `supabase/migrations/20261204120000_email_contacts.sql` end to end
      before running it. It is long, it touches seven existing tables, and the
      backfill at the bottom reads every email address in the database.
- [ ] `npm run setup:check` passes. It compares the migrations against the
      three hand-written files in `supabase/setup/` and names what was
      forgotten. The three new tables have to appear in `99_reset.sql`, or a
      failed install leaves a half-cleaned database that fails the next one on
      "already exists", and in `98_verify.sql`, which is what asserts that
      `anon` has no policy on a table full of PII. If the check names
      something, that is a code fix, not a thing to run around.
- [ ] `npm run lint` is clean.

Skipping this step is how a migration that was never read gets pasted into a
production SQL editor at eleven at night.

## 2. Apply the migration

```bash
npm run db:push     # or paste supabase/setup/00_full_setup.sql on a fresh project
```

- [ ] Applied to the hosted project. On a fresh project the generated bundle
      does the whole schema in one run instead; `00_full_setup.sql` is
      regenerated by `npm run setup:bundle` and must never be hand-edited.
- [ ] Try it locally first — `npm run db:start` then `npm run db:reset` — and
      note the local stack's own trap: a freshly reset local database grants
      the API roles almost nothing, so every table reads as "permission
      denied" until the grants in the README's local-stack box are replayed.
      That is not this migration failing.
- [ ] Check what the backfill produced: `select count(*), sources from
      public.email_contacts group by sources order by 1 desc;`. A row count far
      below the number of RSVPs on file means an address column was empty where
      it was expected, and a count of zero means the backfill ran before the
      triggers were attached to anything.

The live database is not fresh, which is the whole risk here. The backfill runs
every existing address through the same upsert a new one goes through:
`lower(btrim(...))` first, so a legacy address typed in capitals is normalised
rather than refused, and then anything still unusable — no `@`, blank, longer
than 254 characters — is **skipped and returns null instead of raising**,
because a backfill that aborts halfway through a seven-table loop is worse than
one that is a few addresses short. Expect a count slightly below a hand tally,
and grep the migration output for the warnings if the gap looks large.

Without this step the admin panel's Mailing List section loads an error, and
the `send-broadcast` function 500s on its first query.

## 3. The Edge Function secrets

```bash
npx supabase secrets list
```

Three of the four are already set on the hosted project from the donation and
contact-form work. Confirm rather than assume — a secret is read at runtime, so
a wrong one does not fail until a send does.

- [ ] `RESEND_API_KEY` — without it `send-broadcast` refuses the request with
      503 "Email is not configured on the server yet" **before** it opens a
      campaign, so there is no campaign row to look at: the evidence is the
      error in the panel and the function log. (The log-and-return-`false`
      behaviour of `sendEmail` belongs to the RSVP, contact and receipt
      functions; this one talks to Resend directly and checks the key itself.)
- [ ] `MAIL_FROM` — the verified sender, e.g. `PAWTX <info@pawtx.org>`. **This
      is the one that matters most for a broadcast and the one least proven
      here.** Resend will not send from a domain it has not verified; with
      `MAIL_FROM` unset entirely, `sendEmail` falls back to Resend's shared
      `onboarding@resend.dev` sender, which only ever delivers to the Resend
      account owner's own address. Either way the organisation's list receives
      nothing, and depending on how Resend refuses the rest you get a campaign
      full of `failed` rows or one that reads as sent to people who never got
      it. Open Resend → Domains and confirm the domain in `MAIL_FROM` is the
      verified one; the DKIM and CNAME records for it live in the **Wix** DNS
      zone (see CLAUDE.md), along with the nameservers, so a DNS move
      elsewhere takes sending with it.

      Worth saying plainly: every email this site has ever been observed to
      deliver went to `paowtx@gmail.com`, which is also the Resend account
      owner. The shared-sender failure mode has therefore never been ruled out
      by an arriving message — a broadcast is the first time this system mails
      somebody else in bulk.
- [ ] `CONTACT_INBOX` — the `reply_to` on every broadcast, defaulting to
      `paowtx@gmail.com`. Nothing breaks when it is missing; it is wrong when
      it is stale, and a reply to a newsletter is exactly the message an
      organisation cannot afford to lose.
- [ ] `SITE_URL` — **already set, and shared with the Stripe functions.** It is
      a comma-separated list of allowed origins, production site first, then
      `http://localhost:3000`. Broadcasts take **the first entry** and build the
      link a *reader* clicks: `<first entry>/?unsubscribe=<token>`, handled by
      the site exactly as `?verify=` and `?donation=` already are. So the thing
      to check is not that the secret exists but that the live site is first in
      the list.

      This is where the first real test send failed. The code read the whole
      string, and the footer of a delivered letter carried
      `https://pawtx.org,http://localhost:3000/?unsubscribe=…` — a dead link
      standing where the law requires a working opt-out. Fixed in
      `buildUnsubscribePageUrl`; worth knowing because any future reader of
      this secret has the same trap waiting.

      It is a separate address from the one below, and the reason is worth
      knowing before somebody "simplifies" it back. Supabase's gateway refuses
      to let an Edge Function serve HTML — whatever `Content-Type` the code
      sets, the response arrives as `text/plain` with `nosniff` and a `sandbox`
      CSP, so that nobody hosts a phishing page on the platform's domain.
      Verified against the live function on 2026-12-05. Point the reader's link
      at the function and they are shown raw markup instead of a button.
      Machines are unaffected, so the header below still points there.
- [ ] `UNSUBSCRIBE_URL_BASE` — **optional.** This is the *machine* address: the
      `List-Unsubscribe` header, which a mail client POSTs for one-click. Left
      unset it is built from the platform's own `SUPABASE_URL` plus
      `/functions/v1/email-unsubscribe`, which works. Set it only if that
      endpoint is ever fronted by a friendlier address, and get it right the
      first time: the URL is baked into every message already delivered, and a
      link that 404s is a broken opt-out in a mail somebody has already
      received.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected by the platform.
Never set them by hand, and never give any of these a `VITE_` prefix — Vite
inlines those into the public bundle, and `RESEND_API_KEY` in the bundle is
permission for anyone to send mail as the organisation.

## 4. Deploy the two functions

```bash
npm run functions:deploy
```

- [ ] Both new functions are in the deploy script, and `email-unsubscribe`
      carries **`--no-verify-jwt`** — the same treatment `stripe-webhook` gets,
      for the same reason in a different costume. The person clicking the
      unsubscribe link in an email has no Supabase session and sends no token,
      so with JWT verification on the platform rejects them before the function
      runs and a recipient trying to opt out sees a JSON authorisation error.
      Under CAN-SPAM that is not a cosmetic bug.
- [ ] `send-broadcast` keeps JWT verification **on**. Its own admin check is
      what actually protects it — the header, `auth.getUser()` and `is_admin()`
      — but there is no reason to hand an unauthenticated caller the chance to
      reach the code at all.
- [ ] `supabase functions list` afterwards, and read the dates. Secrets take
      effect with no deploy, which makes a stale build look healthy right up
      until it meets something new; three donation functions once spent three
      months on a 27 July build this way. A `send-broadcast` that predates a
      change to the audience filter will cheerfully mail the wrong slice of
      the list, and that is not a mistake you can recall.

## 5. The flag

`VITE_EMAIL_ENABLED` gates the **sending** half of the panel only. With it off
the compose view shows an honest "email is not configured yet" notice instead
of a Send button, the same way `DonationWidget` shows a postal address when
donations are off — while the contacts list goes on working, because looking at
who is on the list needs no mail server.

- [ ] It is already `'true'` in `.github/workflows/deploy.yml` — in the build
      step's `env:` block, in plain sight rather than in repo secrets — and in
      `.env.local`. **This is the step that is already done, and that is the
      hazard, not the relief.** Nothing has to be flipped for the Send button
      to appear in production; it appears on the next push to `main`. Hence the
      ordering at the top of this file.
- [ ] If you want it off while the rest of this list is worked through, change
      the workflow line and commit — production reads the workflow, not
      `.env.local`, so editing the local file alone changes nothing a visitor
      or an admin sees. Turning it off also silences the RSVP confirmation
      screen's "check your inbox", so it is not a free switch.

## 6. Prove it, on yourself

Everything here is done from the admin panel with your own address. None of it
has been done yet.

- [ ] **Send a test.** The compose view's test send ignores the audience and
      forces the recipient to the address on your own admin account, read back
      from `auth.getUser()` rather than typed into the form, and marks the
      campaign `is_test`. If this does not arrive, stop: nothing after it can
      be true.
- [ ] **Check the tab it landed on.** Gmail filed the ticket confirmations
      under *Updates* rather than Primary. A broadcast is more likely to, not
      less. It is not missing, it is on another tab.
- [ ] **Read the raw message.** In Gmail, "Show original". The headers must
      carry `List-Unsubscribe: <…?token=…>` and
      `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. Both, not one: the
      second is what makes a mail client offer its own unsubscribe button
      instead of leaving the recipient to find the footer link, and it is what
      the large providers increasingly look for before they will deliver bulk
      mail at all.
- [ ] **Confirm a GET does not unsubscribe you.** Open the footer link in a
      browser. You should get a bilingual confirmation page with a button, and
      your row in `email_contacts` should still read `subscribed = true`. This
      is the single most important check on the page: a mail client's link
      scanner fetches every URL in a message, so a GET that unsubscribed would
      quietly remove people who never clicked anything.
- [ ] **Then press the button.** The POST flips `subscribed` to `false` and
      stamps `unsubscribed_at`; the CHECK constraint on the table means those
      two can never disagree. Load the link again and the page should say it
      was already done rather than erroring or pretending to act.
- [ ] **Try a nonsense token.** `?token=00000000-0000-0000-0000-000000000000`
      must give a neutral page with HTTP 200 — no "no such subscriber", no
      stack trace. Anything else tells a stranger which tokens are real.
- [ ] **Re-subscribe yourself** from the contacts list, so the test does not
      leave your own address opted out of the next test.
- [ ] **Read the campaign row.** `select subject, status, recipient_count,
      sent_count, failed_count, last_error from public.email_campaigns order by
      created_at desc limit 5;`. `recipient_count` is what was queued,
      `sent_count` what Resend accepted, `failed_count` what it refused with
      the reason on each recipient row. A campaign that says `sent` with
      `sent_count` of zero is the shared-sender problem from step 3.
- [ ] **Then one narrow real send.** Not "all". Pick the smallest audience
      that makes sense for whatever the message actually is, and read the
      counts afterwards before anybody sends to the whole list.

## 7. The law, and the manners

Not legal advice, and nothing here has been reviewed by an attorney — unlike
the volunteer paperwork in `legal/`, which has its own README saying so.

**CAN-SPAM, the parts that touch this code.** A working opt-out that is
honoured promptly: here it is immediate, which is well inside the ten business
days the rule allows. A real postal address in every message: `emailLayout`
already prints *Peace Academy of West Texas • 3411 Brentwood Dr, Odessa, TX
79762*, and the unsubscribe page prints the same line, so do not remove either
to tidy up a footer. Non-deceptive headers and a subject line that describes
what is inside — the subject is free text in the compose box and nothing
validates it, so that one is entirely on whoever is typing. The rule bites on
commercial content, and a 501(c)(3) newsletter is not obviously that; meeting
the requirements anyway is cheaper than arguing about whether they bind.

**The manners matter more than the statute here.** Every address in this table
was given to the organisation for something specific: to book a seat, to ask a
question, to sign up for a shift, to sign a release. None of it was given for a
newsletter. The triggers made a mailing list out of that, which is convenient
and is also exactly why the first broadcast deserves a moment's thought about
whether the people in the chosen audience would recognise why they are hearing
from you. A mail nobody asked for costs the organisation its domain reputation,
and the reputation is shared with the donation receipts and the RSVP
confirmations — mail that people are genuinely waiting for.

**Opting out is permanent unless the person asks otherwise.** The triggers
cannot undo it. An admin can, from the contacts list, and should only ever do
it because somebody asked to be put back.

## Known limits, as built

**Bounces are not fed back.** `bounced_at` exists on `email_contacts` and the
audience filters all exclude a row that has it set, but nothing writes it:
there is no Resend webhook in this change. A hard bounce is something a human
notices in Resend's dashboard and records by hand. Mailing a dead address
repeatedly is one of the fastest ways to lose a sending reputation, so this is
the first thing worth automating later.

**Resend's limits set the shape of the function.** One hundred messages per
batch request, ten requests per second per team. `send-broadcast` paces itself
at five per second, deliberately below the ceiling, because the receipts, the
contact-form mail and the RSVP confirmations share that account and a broadcast
must not push a receipt into a 429. These figures were read from Resend's
documentation on 2026-12-04, not measured here.

**The function stops after about 45 seconds and the browser resumes it.** Edge
Functions do not run forever, so a long campaign comes back `done: false` with
its `campaignId` and the panel calls it again, each pass picking up only the
recipients still `pending`. That is what makes a retry safe. It also means
**closing the admin tab mid-campaign leaves it `sending` with pending rows**,
and finishing it needs the function called again with the same `campaignId` —
starting a new campaign would mail the people who already received it.

**And a campaign resumed more than a day later can duplicate one batch.** The
`Idempotency-Key` sent with each batch is what protects against a batch Resend
accepted but the function died before recording; Resend forgets those keys
after 24 hours. Finish a campaign the same day.

**One bad address does not block a campaign — but only a rejection falls back.**
A batch Resend *rejects* (a 4xx that is not 429) is retried one message at a
time through the single-send endpoint, so the failure is recorded against the
recipient it belongs to. Resend does not document what it does with a batch
containing one invalid item, which is why that fallback exists rather than
being trusted away. A 429, any 5xx, or a request that never got an answer is
treated as transient instead: it says nothing about any particular address, so
nobody is marked `failed` and the whole batch stays queued for the next pass.
A `failed` row is final and nothing retries it, which is why that distinction
is worth keeping.

**There is no scheduling, no templates, no open or click tracking, and no
segmentation beyond the five audiences.** The message body is plain text —
blank lines become paragraphs, single newlines become breaks, bare URLs are
linked, `{{name}}` becomes the contact's first name or an honest `friend` /
`amigo` when there is none. It is not Markdown and it is not HTML; pasting HTML
into the box gets you escaped angle brackets in somebody's inbox.

**The emails and the unsubscribe page are bilingual; the admin panel is not.**
Each contact's `language` decides which wording they get, exactly as the RSVP
confirmations work. The panel's own strings are plain English like every other
admin component.

**The contacts table is PII and has no `anon` policy, on purpose.** The anon
key ships in the public bundle, so a policy there would publish the
organisation's entire contact list. `email` and `unsubscribe_token` are not
writable from the browser either — column privileges, not policies, are what
stop that, the same pattern as `profiles.role` and `events.reserved_spots`.
