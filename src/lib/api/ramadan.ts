import type { Tables } from '../database.types';
import { requireSupabase } from '../supabaseClient';
import {
  addDays,
  RamadanCalendarEvent,
  RamadanData,
  RamadanDayOverride,
  RamadanReservation,
  RamadanSettings
} from '../ramadan';

/**
 * Data access for the Ramadan volunteer calendar.
 *
 * Every function throws the PostgrestError it gets; the calendar turns the
 * code into a message with toActionError (PA020-PA036, see errors.ts). None of
 * them checks a rule the database already checks — whether a slot is free,
 * whether a day is closed — because what this browser read when the page
 * loaded is exactly what two volunteers looking at the same slot both see.
 */

type SettingsRow = Tables<'ramadan_settings'>;
type DayRow = Tables<'ramadan_days'>;
type EventRow = Tables<'ramadan_calendar_events'>;
type ReservationRow = Tables<'ramadan_reservations'>;

/**
 * Every column of ramadan_settings a browser may read. Not '*': the password
 * hash column is withheld from SELECT, and PostgREST refuses '*' for that.
 */
const RAMADAN_SETTINGS_COLUMNS =
  'id, first_fasting_day, last_fasting_day, eid_date, default_slot_guests, allow_volunteer_cancel, cancel_cutoff_hours, password_version, updated_at, updated_by';

function mapSettings(row: SettingsRow): RamadanSettings {
  return {
    firstFastingDay: row.first_fasting_day,
    lastFastingDay: row.last_fasting_day,
    eidDate: row.eid_date,
    defaultSlotGuests: row.default_slot_guests,
    allowVolunteerCancel: row.allow_volunteer_cancel,
    cancelCutoffHours: row.cancel_cutoff_hours
  };
}

function mapDay(row: DayRow): RamadanDayOverride {
  return { day: row.day, slotGuests: row.slot_guests, unavailable: row.unavailable, note: row.note };
}

function mapEvent(row: EventRow): RamadanCalendarEvent {
  return {
    id: row.id,
    date: row.event_date,
    title: row.title,
    description: row.description,
    color: row.color
  };
}

function mapReservation(row: ReservationRow): RamadanReservation {
  return {
    id: row.id,
    day: row.day,
    slot: row.slot,
    guests: row.guests,
    volunteerName: row.volunteer_name,
    volunteerPhone: row.volunteer_phone,
    inviteNote: row.invite_note,
    createdAt: row.created_at
  };
}

/**
 * Whether this browser may open the calendar: an admin, or a browser that
 * entered the current shared password. Asked of the database because the
 * answer depends on rows a browser cannot read.
 */
export async function hasRamadanAccess(): Promise<boolean> {
  const { data, error } = await requireSupabase().rpc('has_ramadan_access');
  if (error) throw error;
  return data === true;
}

/**
 * The whole season in one go: it is a month, a few dozen rows. Events are read
 * a week either side of the fasting days so an Eid gathering or a programme
 * the weekend before still shows when the calendar is on that month.
 */
export async function fetchRamadanData(userId: string): Promise<RamadanData | null> {
  const client = requireSupabase();

  const settingsResult = await client
    .from('ramadan_settings')
    .select(RAMADAN_SETTINGS_COLUMNS)
    .maybeSingle();
  if (settingsResult.error) throw settingsResult.error;
  if (!settingsResult.data) return null;

  const settings = mapSettings(settingsResult.data as SettingsRow);
  const from = addDays(settings.firstFastingDay, -45);
  const to = addDays(settings.eidDate, 45);

  const [days, events, taken, mine] = await Promise.all([
    client.from('ramadan_days').select('*').gte('day', from).lte('day', to),
    client
      .from('ramadan_calendar_events')
      .select('*')
      .gte('event_date', from)
      .lte('event_date', to)
      .order('event_date', { ascending: true }),
    client.rpc('ramadan_reservation_map', {
      p_from: settings.firstFastingDay,
      p_to: settings.lastFastingDay
    }),
    // RLS gives an admin every reservation, so the filter is what keeps "my
    // reservations" meaning the admin's own when an admin opens the calendar.
    client
      .from('ramadan_reservations')
      .select('*')
      .eq('user_id', userId)
      .order('day', { ascending: true })
  ]);

  for (const result of [days, events, taken, mine]) {
    if (result.error) throw result.error;
  }

  return {
    settings,
    days: (days.data ?? []).map(mapDay),
    events: (events.data ?? []).map(mapEvent),
    taken: taken.data ?? [],
    myReservations: (mine.data ?? []).map(mapReservation)
  };
}

export async function reserveRamadanSlot(
  day: string,
  slot: number,
  guests: number,
  name: string,
  phone: string
): Promise<RamadanReservation> {
  const { data, error } = await requireSupabase().rpc('reserve_ramadan_slot', {
    p_day: day,
    p_slot: slot,
    p_guests: guests,
    p_name: name.trim(),
    p_phone: phone.trim()
  });
  if (error) throw error;
  return mapReservation(data as ReservationRow);
}

export async function cancelRamadanReservation(id: string): Promise<void> {
  const { error } = await requireSupabase().rpc('cancel_ramadan_reservation', { p_id: id });
  if (error) throw error;
}

/**
 * Brings this volunteer's reservations to this browser, found by the name and
 * phone they booked with, so they can manage them from another phone.
 * Returns how many came back (0 when nothing matched).
 */
export async function claimRamadanReservations(name: string, phone: string): Promise<number> {
  const { data, error } = await requireSupabase().rpc('claim_ramadan_reservations', {
    p_name: name.trim(),
    p_phone: phone.trim()
  });
  if (error) throw error;
  return data ?? 0;
}

// ---------------------------------------------------------------------------
// The shared password
// ---------------------------------------------------------------------------

/**
 * Who this browser is signed in as, if at all. The calendar reads the session
 * itself rather than the store, because the store treats an anonymous session
 * as signed out (it has no profile).
 */
export async function currentRamadanUser(): Promise<{ id: string; isAnonymous: boolean } | null> {
  const { data } = await requireSupabase().auth.getSession();
  const user = data.session?.user;
  return user ? { id: user.id, isAnonymous: user.is_anonymous === true } : null;
}

export type UnlockResult = 'ok' | 'wrong' | 'not_open' | 'rate_limited' | 'network';

/**
 * Trades the shared password for access. A browser with no session first
 * signs in anonymously (Supabase Auth → Anonymous sign-ins must be on): that
 * gives it an identity of its own, with no email and no password, which is
 * what keeps "my reservations" and the one-slot-per-evening rule per browser.
 */
export async function unlockRamadanCalendar(password: string): Promise<UnlockResult> {
  const client = requireSupabase();
  try {
    const { data } = await client.auth.getSession();
    if (!data.session) {
      const { error } = await client.auth.signInAnonymously();
      if (error) {
        console.error('[PAWTX] Anonymous sign-in failed', error);
        return error.status === 429 ? 'rate_limited' : 'network';
      }
    }

    const { data: ok, error } = await client.rpc('unlock_ramadan_calendar', { p_password: password });
    if (error) {
      console.error('[PAWTX] Ramadan unlock failed', error);
      if (error.code === 'PA033') return 'not_open';
      if (error.code === 'PA034') return 'rate_limited';
      return 'network';
    }
    return ok === true ? 'ok' : 'wrong';
  } catch (error) {
    console.error('[PAWTX] Ramadan unlock failed', error);
    return 'network';
  }
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export async function updateRamadanSettings(settings: RamadanSettings): Promise<void> {
  const { error } = await requireSupabase()
    .from('ramadan_settings')
    .update({
      first_fasting_day: settings.firstFastingDay,
      last_fasting_day: settings.lastFastingDay,
      eid_date: settings.eidDate,
      default_slot_guests: settings.defaultSlotGuests,
      allow_volunteer_cancel: settings.allowVolunteerCancel,
      cancel_cutoff_hours: settings.cancelCutoffHours
    })
    .eq('id', true);
  if (error) throw error;
}

/** Saves a day's exception, or removes it when it no longer differs from the default. */
export async function saveRamadanDay(day: RamadanDayOverride): Promise<void> {
  const client = requireSupabase();
  const isDefault = !day.unavailable && !day.slotGuests && !day.note;

  const { error } = isDefault
    ? await client.from('ramadan_days').delete().eq('day', day.day)
    : await client.from('ramadan_days').upsert({
        day: day.day,
        slot_guests: day.slotGuests,
        unavailable: day.unavailable,
        note: day.note
      });
  if (error) throw error;
}

export interface RamadanEventInput {
  date: string;
  title: string;
  description: string | null;
  color: string;
}

export async function createRamadanEvent(input: RamadanEventInput): Promise<void> {
  const { error } = await requireSupabase().from('ramadan_calendar_events').insert({
    event_date: input.date,
    title: input.title,
    description: input.description,
    color: input.color
  });
  if (error) throw error;
}

export async function updateRamadanEvent(id: string, input: RamadanEventInput): Promise<void> {
  const { error } = await requireSupabase()
    .from('ramadan_calendar_events')
    .update({
      event_date: input.date,
      title: input.title,
      description: input.description,
      color: input.color
    })
    .eq('id', id);
  if (error) throw error;
}

export async function deleteRamadanEvent(id: string): Promise<void> {
  const { error } = await requireSupabase().from('ramadan_calendar_events').delete().eq('id', id);
  if (error) throw error;
}

/** Staff write whom this volunteer should invite. Only that column may change. */
export async function saveRamadanInviteNote(id: string, note: string | null): Promise<void> {
  const { error } = await requireSupabase()
    .from('ramadan_reservations')
    .update({ invite_note: note })
    .eq('id', id);
  if (error) throw error;
}

export interface AdminRamadanReservation extends RamadanReservation {
  userId: string;
}

/** Every reservation, with the name and phone each volunteer typed. Admins only, by RLS. */
export async function fetchAllRamadanReservations(): Promise<AdminRamadanReservation[]> {
  const { data, error } = await requireSupabase()
    .from('ramadan_reservations')
    .select('*')
    .order('day', { ascending: true })
    .order('slot', { ascending: true });
  if (error) throw error;
  return ((data ?? []) as ReservationRow[]).map((row) => ({ ...mapReservation(row), userId: row.user_id }));
}

export interface RamadanPasswordStatus {
  isSet: boolean;
  version: number;
  /** Browsers that have entered the current password. */
  browsersIn: number;
}

export async function fetchRamadanPasswordStatus(): Promise<RamadanPasswordStatus | null> {
  const { data, error } = await requireSupabase().rpc('ramadan_password_status');
  if (error) throw error;
  const row = (data ?? [])[0];
  return row ? { isSet: row.is_set, version: row.password_version, browsersIn: row.browsers_in } : null;
}

/** Admin only. Locks out every browser that entered the previous password. */
export async function setRamadanSharedPassword(password: string): Promise<void> {
  const { error } = await requireSupabase().rpc('admin_set_ramadan_password', { p_password: password });
  if (error) throw error;
}
