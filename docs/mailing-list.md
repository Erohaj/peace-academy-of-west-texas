# The mailing list

**Installed on the hosted project on 2026-12-05. Nothing has been sent.**
**A second migration, `20261206120000_email_lists.sql`, is written and NOT yet
applied** — it adds named lists, the bulk import they are filled from, and the
`batch_key` column that closes the duplicate-delivery window described under
"Known limits". The admin panel's Lists tab and its Import button ship with the
next push to `main` and will read as "not in the database yet" until step 2 is
run again; `send-broadcast` also has to be redeployed, because the version in
production knows nothing about a list audience.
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
| Migrations | `supabase/migrations/20261204120000_email_contacts.sql`, `20261206120000_email_lists.sql` |
| Tables | `email_contacts`, `email_campaigns`, `email_campaign_recipients`, `email_lists`, `email_list_members` |
| New Edge Functions | `send-broadcast`, `email-unsubscribe` |
| Admin UI | `src/components/admin/MailingAdmin.tsx` and `src/components/admin/mailing/*`, section `mailing` in `AdminPanel.tsx` |
| Data access | `src/lib/api/emailContacts.ts`, `src/lib/api/emailLists.ts`, `src/lib/parseEmailImport.ts` |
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
- [ ] **`20261206120000_email_lists.sql` is the one still outstanding.** Try it
      as a dry run first: paste the file into the SQL Editor between `begin;`
      and `rollback;` and run it. DDL is transactional in Postgres, so that
      executes every statement — the `do` block and the constraint swap
      included — and then undoes all of it, which turns "does this SQL run
      against *this* database" into something you find out before it matters
      rather than after. `npm run db:push` wraps the migration in its own
      transaction and so fails just as cleanly, but it does not let you look
      first. It is
      additive — two new tables, three new columns, no data rewritten — and the
      riskiest line in it is the one that replaces the CHECK on
      `email_campaigns.audience` so that `'list'` is allowed. That is done by
      finding the existing constraint by its *definition* rather than by a
      guessed name, because dropping a name that is not there succeeds
      silently and would leave every send to a list failing on a constraint
      nobody could find. After applying it, check 36 of `98_verify.sql` should
      report `batch_key` present, and checks 1 and 2 should both read 21.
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

## 8. Lists, and importing a block of addresses

Added 2026-12-06, in migration `20261206120000`. Two features that are really
one: a grouping staff invent, and a way to fill it without typing a hundred
addresses one at a time.

**What a list is for.** The five built-in audiences are questions the database
can answer from what people did — booked, gave, volunteered, wrote in, all of
them. "The fourteen people from the Thursday reading group" is not a question
about anything recorded anywhere; it is knowledge somebody has. A list is where
that knowledge goes, and the point of storing it is that next month it does not
have to be reconstructed from memory.

**Being in a list is not being subscribed, and the panel never conflates the
two.** Every list shows both numbers — how many people are in it, and how many
of them a send would reach — and an unsubscribed member stays in the list,
visible and greyed, rather than being quietly removed. The send resolves
membership against `email_contacts` every time, reading `subscribed` and
`bounced_at` there; `email_list_members` holds no copy of either, so there is
no second, staler answer to "may we write to this person". Membership narrows
who is asked and can never widen it.

**Filling one.** Two ways, both in the panel:

- **Addresses tab** — tick the rows, choose a list in the bar that appears,
  press *Add to list*. The write is `on conflict do nothing` against the
  membership key, so ticking somebody who is already in it is not an error and
  does not move their `added_at`. The select-all box ticks what the filters
  brought back, which is what is on the screen and never "the whole list".
- **Import** — paste a block of addresses, or load a `.csv`/`.txt`, and
  optionally put all of them in a list (an existing one, or a new one named
  right there).

**The import is two presses on purpose.** *Check* parses the text and reads the
database; nothing is written until the preview has been shown. The three things
this screen can get wrong are all invisible at the moment of pressing a button
and permanent afterwards: a header row imported as an address, somebody who had
asked to be left alone being imported and believed to be back on the list, or
ninety-eight of a hundred landing because two lines were malformed. The preview
answers all three before the decision.

What it reports: how many addresses are usable, how many are new against how
many are already on the list, **how many previously unsubscribed** (they stay
unsubscribed — `email_contact_upsert` never rewrites `subscribed` on conflict,
and this is the sentence that makes that visible rather than mysterious), how
many lines repeated inside the paste itself, and every line it cannot use with
the reason and the text.

**What the parser accepts** (`src/lib/parseEmailImport.ts`, pure and testable).
One rule decides every shape: the field with an `@` in it is the address, and
of whatever else is on the line, a field that reads as a language is the
language and the next one is the name.

```
ana@example.org
ana@example.org, Ana Ramirez
ana@example.org, Ana Ramirez, es
Ana Ramirez, ana@example.org          a spreadsheet with the name column first
Ana Ramirez <ana@example.org>
ana@example.org, bob@example.org      a pasted To: line
```

Several fields with an `@` means the line is a list of addresses and nothing on
it is a name. A leading `#` comments a line out, a first line reading `email` is
dropped as a header, quoted fields keep their commas, and the address is folded
to lower case the way the database stores it. The validation is **deliberately
stricter than the database**: a dot in the domain is required here, because
`ana@gmail` is a real typo that Postgres would happily store and that then
bounces forever with nobody tracing it back to this paste. The single "Add
address" form keeps the looser rule, since there the person typing can see what
they typed.

**Every imported address is recorded with source `manual`**, and the panel says
so where somebody is about to press the button: nothing in the database records
these people asking to hear from the organisation. That is a statement about
what the data can support, not legal advice — but it is the reason the import
is for addresses that were given to the organisation, and the reason the badge
on those rows reads "Added by hand" rather than naming a form they never filled
in.

**Writing to a list.** It appears in the composer's audience dropdown under
"Lists you made", with its own count beside it; the Lists tab also has a Send
button per list that opens the composer with it already chosen. The confirm
dialog names the list rather than saying "a list you made", and the count in it
is read from the database at that moment — not from the card, which counts the
membership rows the browser happened to fetch. The campaign history keeps the
list's **name** as it was at send time alongside the id, so deleting a list
later leaves the record of what was sent to it still readable.

**Deleting a list forgets a grouping and nothing else.** The addresses stay on
the mailing list, the memberships cascade away, and campaigns already sent to
it keep their copy of the name. Taking one person out of a list is likewise not
an unsubscribe, and the panel says that on the screen where the two are easiest
to confuse.

## Bounces and complaints

**Bounces are fed back, since 2026-12-07.** `resend-webhook` is the endpoint
Resend posts to, and the only writer of `email_contacts.bounced_at`. Subscribe
it to `email.bounced` and `email.complained`; it acknowledges anything else and
does nothing with it.

Only a **Permanent** bounce sets `bounced_at`. The other kinds say something
about one message rather than about the address — a full mailbox, something too
large — or say that Resend could not tell. Suppressing an address on either of
those would cut somebody off for a bad afternoon, and nothing in the panel
would ever put them back, so neither does.

That test is an allowlist on purpose. Resend's own pages disagree about what
the non-permanent type is called: the bounce-types page says `Transient`, the
`email.bounced` reference says `Temporary`, and the subtype list carries values
that appear in the sample payload and not in the list. An exclusion list would
have to be right about names nobody has pinned down. This one only has to be
right about `Permanent`, and anything unrecognised is ignored and logged, which
is the direction that errs toward still writing to a living address. A spam complaint is handled as an unsubscribe rather than a bounce: the
mailbox is alive and its owner has said no, which is a decision, not a fact
about the mailbox — the same distinction the two columns have always carried.

Both writes are set-once, filtered on `bounced_at is null` and on `subscribed`.
Resend retries a failed delivery with backoff out to ten hours and lets anybody
replay a message from its dashboard, so a second copy of the same event must
land on nothing rather than overwrite the date of the first. A database error
answers 500 deliberately, to be retried; an unparseable body answers 400,
because there is nothing a retry would fix.

### Checking it works, without waiting for a real bounce

Resend publishes simulator addresses: `bounced@resend.dev` answers with an
SMTP `550 5.1.1 Unknown User`, and `complained@resend.dev` behaves as though
the reader pressed "spam". They cost a message against the sending quota and
cost nothing in reputation.

Add one of them with **Add address** in the panel, put it in a list, and send
to that list. Within a few seconds the row should come back carrying a bounce
date, or — for the complaint address — reading Unsubscribed. If nothing
changes, the webhook's message log in Resend (Webhooks → the endpoint) shows
what was delivered and what the endpoint answered, and every message there has
a **Replay** button, so the event can be sent again once the cause is fixed.
Resend's documentation does not actually promise which `bounce.type` the
simulator reports, so a first run proves the plumbing rather than the
classification.

The endpoint is deployed `--no-verify-jwt` — Resend has no Supabase session —
and authenticates by Svix signature, which makes `RESEND_WEBHOOK_SECRET` the
whole of its security. Unset, it refuses everything, which is the right
default: this is the only endpoint in the project an unauthenticated stranger
can POST to and have it write to the mailing list, and one accepted forgery
saying everybody bounced would empty every future audience at once. The
verifier is `_shared/svixSignature.ts`, forty lines rather than a dependency so
that it can be read, and `supabase/tests/resend_webhook_signature.mjs` checks
it against the vectors Svix publishes.

## Known limits, as built

**A bounced address is never un-bounced.** Nothing clears `bounced_at` if the
mailbox comes back, and the panel offers no button for it: putting somebody
back is an admin acting on a request, the same as un-unsubscribing, and for
now it is a column update in the dashboard.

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

That key is now written down before the request goes out, in
`email_campaign_recipients.batch_key`, and a later pass rebuilds the batch from
that column instead of recomputing it. The difference matters because the set
it would be recomputed from legitimately changes: the footer of the mailing in
flight is exactly where an opt-out arrives, and a batch of a hundred that loses
one member hashes to a key Resend has never seen — a hundred second copies, for
anybody still queued behind the failure. The cost of freezing it is the
opposite corner: when the original request never reached Resend at all, the
replay posts the frozen set, so one person who unsubscribed in the last few
seconds gets one message they had asked not to. A 429 releases the claim (the
rate limiter answers before Resend looks at the messages, so nothing was
accepted); a 5xx or an unanswered request keeps it, because either can sit on
top of a batch Resend did take.

**One corner is left, and it needs a contact to be deleted mid-send.** If a
batch was posted, the recording failed, *and* an admin then deletes one of its
contacts from the list, the request can no longer be rebuilt as it was sent —
the name, the language and the unsubscribe token went with the row. The batch
goes out without that person under the same key, Resend answers 409 if it
already has it, and the one-at-a-time fallback can mean a second copy for the
others. Closing it properly means snapshotting those three fields onto the
recipient row at queue time, which would also take the join off the hot path;
it is not done here because the corner needs a *deletion* rather than an
unsubscribe, in the seconds between a failed write and its retry.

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

**There is no scheduling, no templates, and no open or click tracking.** The message body is plain text —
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
