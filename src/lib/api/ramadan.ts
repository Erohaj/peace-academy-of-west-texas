import type { Tables } from '../database.types';
import { requireSupabase } from '../supabaseClient';
import {
  addDays,
  loginToEmail,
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
 * code into a message with toActionError (PA020-PA031, see errors.ts). None of
 * them checks a rule the database already checks — whether a slot is free,
 * whether a day is closed — because what this browser read when the page
 * loaded is exactly what two volunteers looking at the same slot both see.
 */

type SettingsRow = Tables<'ramadan_settings'>;
type DayRow = Tables<'ramadan_days'>;
type EventRow = Tables<'ramadan_calendar_events'>;
type ReservationRow = Tables<'ramadan_reservations'>;
type AccessRow = Tables<'ramadan_access'>;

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
    inviteNote: row.invite_note,
    createdAt: row.created_at
  };
}

/**
 * Whether the signed-in account may open the calendar. Asked of the database
 * because the answer depends on rows this account cannot read (the access
 * list, other people's applications).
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

  const settingsResult = await client.from('ramadan_settings').select('*').maybeSingle();
  if (settingsResult.error) throw settingsResult.error;
  if (!settingsResult.data) return null;

  const settings = mapSettings(settingsResult.data);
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

export async function reserveRamadanSlot(day: string, slot: number, guests: number): Promise<RamadanReservation> {
  const { data, error } = await requireSupabase().rpc('reserve_ramadan_slot', {
    p_day: day,
    p_slot: slot,
    p_guests: guests
  });
  if (error) throw error;
  return mapReservation(data as ReservationRow);
}

export async function cancelRamadanReservation(id: string): Promise<void> {
  const { error } = await requireSupabase().rpc('cancel_ramadan_reservation', { p_id: id });
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Password sign-in
// ---------------------------------------------------------------------------

export type PasswordSignInResult = 'ok' | 'wrong' | 'rate_limited' | 'network';

/**
 * Signs in with the login and password an admin gave the volunteer. The
 * store's auth listener picks up the session, exactly as it does after a
 * magic link, so nothing else needs to happen here.
 */
export async function signInWithPassword(login: string, password: string): Promise<PasswordSignInResult> {
  const { error } = await requireSupabase().auth.signInWithPassword({
    email: loginToEmail(login),
    password
  });
  if (!error) return 'ok';
  console.error('[PAWTX] Password sign-in failed', error);
  if (error.status === 429) return 'rate_limited';
  // Supabase answers 400 "Invalid login credentials" for both an unknown login
  // and a wrong password, and that is the right thing to tell the person.
  if (error.status === 400) return 'wrong';
  return 'network';
}

/** The signed-in person changes their own password. */
export async function changeMyPassword(password: string): Promise<void> {
  const { error } = await requireSupabase().auth.updateUser({ password });
  if (error) throw error;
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

/**
 * Creates a password account (admin only, through the
 * ramadan-volunteer-account Edge Function, which also puts it on the access
 * list), or sets a new password on one. Throws an Error carrying the
 * function's own plain-English message.
 */
async function callAccountFunction(body: Record<string, string>): Promise<{ email: string }> {
  const { data, error } = await requireSupabase().functions.invoke('ramadan-volunteer-account', { body });
  if (error) {
    let message = 'The account could not be changed.';
    try {
      const detail = await (error as { context?: Response }).context?.json();
      if (detail?.error) message = detail.error;
    } catch {
      // keep the generic message
    }
    throw new Error(message);
  }
  return data as { email: string };
}

export function createVolunteerAccount(fullName: string, login: string, password: string, phone = '') {
  return callAccountFunction({ action: 'create', fullName, login, password, phone });
}

export function setVolunteerPassword(login: string, password: string) {
  return callAccountFunction({ action: 'set_password', login, password });
}

export interface AdminRamadanReservation extends RamadanReservation {
  userId: string;
  fullName: string | null;
  email: string | null;
  phone: string | null;
}

/** Every reservation with the volunteer's profile. Admins only, by RLS. */
export async function fetchAllRamadanReservations(): Promise<AdminRamadanReservation[]> {
  const { data, error } = await requireSupabase()
    .from('ramadan_reservations')
    .select('*, profiles(full_name, email, phone)')
    .order('day', { ascending: true })
    .order('slot', { ascending: true });
  if (error) throw error;

  type Joined = ReservationRow & {
    profiles: { full_name: string | null; email: string; phone: string | null } | null;
  };

  return ((data ?? []) as unknown as Joined[]).map((row) => ({
    ...mapReservation(row),
    userId: row.user_id,
    fullName: row.profiles?.full_name ?? null,
    email: row.profiles?.email ?? null,
    phone: row.profiles?.phone ?? null
  }));
}

export interface RamadanAccessEntry {
  email: string;
  allowed: boolean;
  note: string | null;
  createdAt: string;
}

export async function fetchRamadanAccess(): Promise<RamadanAccessEntry[]> {
  const { data, error } = await requireSupabase()
    .from('ramadan_access')
    .select('*')
    .order('email', { ascending: true });
  if (error) throw error;
  return ((data ?? []) as AccessRow[]).map((row) => ({
    email: row.email,
    allowed: row.allowed,
    note: row.note,
    createdAt: row.created_at
  }));
}

export async function saveRamadanAccess(email: string, allowed: boolean, note: string | null): Promise<void> {
  const { error } = await requireSupabase()
    .from('ramadan_access')
    .upsert({ email: email.trim().toLowerCase(), allowed, note });
  if (error) throw error;
}

export async function deleteRamadanAccess(email: string): Promise<void> {
  const { error } = await requireSupabase().from('ramadan_access').delete().eq('email', email);
  if (error) throw error;
}

export interface ApprovedVolunteer {
  userId: string | null;
  fullName: string;
  email: string;
}

/**
 * Volunteers whose application is approved — the ones who are let in without
 * being on the access list. One entry per address, newest application first.
 */
export async function fetchApprovedVolunteers(): Promise<ApprovedVolunteer[]> {
  const { data, error } = await requireSupabase()
    .from('volunteer_applications')
    // The account's own address, not the one typed on the form: the access
    // check reads the address the account signs in with, so that is the one
    // a block has to name. Hinted by FK, because reviewed_by is a second path
    // from this table to profiles.
    .select('user_id, full_name, email, created_at, account:profiles!volunteer_applications_user_id_fkey(email)')
    .eq('status', 'approved')
    .order('created_at', { ascending: false });
  if (error) throw error;

  type Joined = { user_id: string | null; full_name: string; email: string; account: { email: string } | null };

  const seen = new Set<string>();
  const result: ApprovedVolunteer[] = [];
  for (const row of (data ?? []) as unknown as Joined[]) {
    // An application whose account was deleted lets nobody in.
    if (!row.user_id) continue;
    const email = (row.account?.email ?? row.email).toLowerCase();
    if (seen.has(email)) continue;
    seen.add(email);
    result.push({ userId: row.user_id, fullName: row.full_name, email });
  }
  return result.sort((a, b) => a.fullName.localeCompare(b.fullName));
}
