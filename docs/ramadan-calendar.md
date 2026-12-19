# Ramadan volunteer calendar — going live

The calendar is at `pawtx.org/#ramadan`. Volunteers reserve an evening's guest
invitation slot; PAWTX contacts them later about whom to invite. Nothing about
guests is collected.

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
2. **Verify**: run `supabase/setup/98_verify.sql`. Every row should be ✅,
   including 37–41 for the calendar. Optionally run
   `supabase/tests/ramadan_calendar.sql` (it rolls itself back).
3. **Turn it on**: set `VITE_RAMADAN_CALENDAR_ENABLED: 'true'` in
   `.github/workflows/deploy.yml` and push. That commit is the record of when
   the calendar opened.
4. **Check the season** in Admin → Ramadan Calendar → Dates & slots. Move the
   dates when the local mosque announces; the days renumber themselves, and a
   29- or 30-day month are both accepted.
5. **Decide who gets in.** Admins and volunteers with an approved application
   are in automatically. Add anyone else by the email address they sign in with
   (Volunteer access tab), and block anybody who should not see it.
6. **Add PAWTX events and closed days** (PAWTX events and Days tabs). A day with
   an event, or marked not available, cannot be reserved.

## Things worth knowing

- An admin change that would leave a volunteer holding a slot that no longer
  exists (moving the dates past it, removing its slot, closing its day, putting
  an event on it) is refused. Cancel that reservation first from the Overview
  tab, and tell the volunteer — the site does not email them.
- Volunteers can cancel their own reservation until a cut-off the admins set
  (24 hours before the day by default), or not at all. Admins can always cancel.
- Volunteers never see who holds another slot, only that it is taken.
