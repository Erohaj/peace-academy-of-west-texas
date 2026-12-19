# Ramadan volunteer calendar — going live

The calendar is at `pawtx.org/#ramadan`. PAWTX sends that link to all
volunteers with **one shared password**. A volunteer opens the link, types the
password once (their phone or computer remembers it), sees the calendar,
chooses how many guests they will invite, and reserves evenings, typing their
own name and phone number on each reservation. Admins see
every reservation with that name and write on it whom to invite; the volunteer
sees it under My reservations. Volunteers never enter anything about a guest,
and no email is sent at any point.

The code can be merged before any of this is done: with
`VITE_RAMADAN_CALENDAR_ENABLED` off (the default in `deploy.yml`) the page, the
portal card and the admin section do not exist.

## Steps, in order

1. **Apply the migration** to the live project:
   `npm run db:push` (or paste
   `supabase/migrations/20261219120000_ramadan_calendar.sql` and then
   `supabase/migrations/20261219230000_ramadan_password_where.sql` into the
   SQL editor — both are safe to run twice; the second fixes setting the
   shared password, which Supabase refused without it). It creates five tables and inserts the
   expected 2027 dates: first fast Monday 8 February, last fast Monday 8 March,
   Eid Tuesday 9 March.
2. **Turn on anonymous sign-ins** in Supabase → Authentication → Sign In /
   Providers → "Allow anonymous sign-ins". Each volunteer's browser becomes its
   own anonymous user when the password is entered; that is what keeps "My
   reservations" and the one-slot-per-evening rule per person without
   accounts. Anonymous users get no `profiles` row and see nothing else on the
   site. Turning on CAPTCHA (Authentication → Attack Protection) is a good idea
   too, since the sign-in needs no email.
3. **Verify**: run `supabase/setup/98_verify.sql`. Every row should be ✅,
   including 37–43 for the calendar. Optionally run
   `supabase/tests/ramadan_calendar.sql` (it rolls itself back).
4. **Turn it on**: set `VITE_RAMADAN_CALENDAR_ENABLED: 'true'` in
   `.github/workflows/deploy.yml` and push. That commit is the record of when
   the calendar opened.
5. **Set the shared password** in Admin → Ramadan Calendar → Shared password
   (6 to 72 characters; "Make one" suggests one). Until it is set, the
   calendar stays closed to everyone but admins.
6. **Check the season** in Dates & slots. Move the dates when the local mosque
   announces; the days renumber themselves, and a 29- or 30-day month are both
   accepted.
7. **Add PAWTX events and closed days** (PAWTX events and Days tabs). A day with
   an event, or marked not available, cannot be reserved.
8. **Send the link and the password** to the volunteers.

## Things worth knowing

- Anyone who has the password can reserve, under any name. If the password
  goes somewhere it should not, change it: every browser is locked out at once
  and has to type the new one. Reservations already made stay.
- "My reservations" belongs to the phone or computer that made them. On
  another phone, or after clearing the browser, a volunteer taps "Booked on
  another phone? Find my bookings" and types the same name and phone: their
  reservations move to that phone (the name ignores capitals and spaces, the
  phone counts digits only). Ten tries per fifteen minutes. Someone who knows
  both a volunteer's name and phone, and the shared password, could do the
  same; admins can always see and fix reservations.
- An admin change that would leave a volunteer holding a slot that no longer
  exists (moving the dates past it, removing its slot, closing its day, putting
  an event on it) is refused. Cancel that reservation first from the Overview
  tab, and tell the volunteer — the site does not email them.
- Volunteers can cancel their own reservation until a cut-off the admins set
  (24 hours before the day by default), or not at all. Admins can always cancel.
- Volunteers never see who holds another slot, only that it is taken.
- What you write in "Whom to invite" is visible only to admins and to the
  browser that made that reservation. It is the only thing on a reservation an
  admin can change.
- Admins open the calendar signed in as themselves (Volunteer Portal), with no
  shared password.
