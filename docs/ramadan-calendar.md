# Ramadan volunteer calendar — going live

The calendar is at `pawtx.org/#ramadan`. Volunteers sign in with a login and
password that an admin made for them, choose how many guests they will invite,
and reserve evenings. Admins then write on each reservation whom to invite, and
the volunteer sees it under My reservations. Volunteers never enter anything
about a guest, and no email is sent at any point.

The code can be merged before any of this is done: with
`VITE_RAMADAN_CALENDAR_ENABLED` off (the default in `deploy.yml`) the page, the
portal card and the admin section do not exist.

## Steps, in order

1. **Apply the migration** to the live project:
   `npm run db:push` (or paste
   `supabase/migrations/20261219120000_ramadan_calendar.sql` into the SQL
   editor — it is safe to run twice). It creates five tables and inserts the
   expected 2027 dates: first fast Monday 8 February, last fast Monday 8 March,
   Eid Tuesday 9 March.
2. **Deploy the account function**: `supabase functions deploy
   ramadan-volunteer-account` (JWT verification stays on). Without it, admins
   cannot make logins. Password sign-in uses Supabase's Email provider, which
   is already on for the magic links; check Authentication → Providers → Email
   and set a minimum password length of 8 there too.
3. **Verify**: run `supabase/setup/98_verify.sql`. Every row should be ✅,
   including 37–42 for the calendar. Optionally run
   `supabase/tests/ramadan_calendar.sql` (it rolls itself back).
4. **Turn it on**: set `VITE_RAMADAN_CALENDAR_ENABLED: 'true'` in
   `.github/workflows/deploy.yml` and push. That commit is the record of when
   the calendar opened.
5. **Check the season** in Admin → Ramadan Calendar → Dates & slots. Move the
   dates when the local mosque announces; the days renumber themselves, and a
   29- or 30-day month are both accepted.
6. **Make the volunteers' logins** (Volunteer access tab → Make a volunteer
   login) and give each person their login and password. Admins sign in the
   same way once they have set a password (an admin can set their own there,
   or use Change my password on the calendar after signing in through the
   portal).
7. **Add PAWTX events and closed days** (PAWTX events and Days tabs). A day with
   an event, or marked not available, cannot be reserved.

## Things worth knowing

- An admin change that would leave a volunteer holding a slot that no longer
  exists (moving the dates past it, removing its slot, closing its day, putting
  an event on it) is refused. Cancel that reservation first from the Overview
  tab, and tell the volunteer — the site does not email them.
- Volunteers can cancel their own reservation until a cut-off the admins set
  (24 hours before the day by default), or not at all. Admins can always cancel.
- Volunteers never see who holds another slot, only that it is taken.
- What you write in "Whom to invite" is visible only to admins and to that
  volunteer. It is the only thing on a reservation an admin can change.
- A volunteer who forgets their password: Volunteer access → New password.
  Nothing is emailed; give them the new one yourself.
