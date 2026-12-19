/**
 * Calendar arithmetic for the Ramadan volunteer calendar.
 *
 * Every date here is a calendar date in America/Chicago written as
 * 'YYYY-MM-DD' — the same value Postgres stores in a `date` column — and the
 * arithmetic is done on UTC midnights, where no day is ever 23 or 25 hours
 * long. A `Date` read with getDate() in the visitor's own zone would put the
 * Odessa evening on the wrong square for anybody west of Texas.
 *
 * Nothing in this file decides whether a reservation is allowed; the database
 * does (reserve_ramadan_slot). This only lays the calendar out and says what
 * to show, so the two can disagree for the length of a page load and the
 * database wins.
 */

import { getTodayParts } from './eventDates';
import { wallClockToInstant } from './formatEventDate';

export interface RamadanSettings {
  firstFastingDay: string;
  lastFastingDay: string;
  eidDate: string;
  /** One entry per slot: guests that slot holds. */
  defaultSlotGuests: number[];
  allowVolunteerCancel: boolean;
  cancelCutoffHours: number;
}

export interface RamadanDayOverride {
  day: string;
  slotGuests: number[] | null;
  unavailable: boolean;
  note: string | null;
}

export interface RamadanCalendarEvent {
  id: string;
  date: string;
  title: string;
  description: string | null;
  color: string;
}

export interface RamadanTakenSlot {
  day: string;
  slot: number;
  mine: boolean;
}

export interface RamadanReservation {
  id: string;
  day: string;
  slot: number;
  /** How many guests the volunteer chose to invite. */
  guests: number;
  /** What PAWTX wrote about whom to invite; null until they have. */
  inviteNote: string | null;
  createdAt: string;
}

/** Everything the calendar needs, as loaded for one season. */
export interface RamadanData {
  settings: RamadanSettings;
  days: RamadanDayOverride[];
  events: RamadanCalendarEvent[];
  taken: RamadanTakenSlot[];
  myReservations: RamadanReservation[];
}

export type SlotState = 'available' | 'taken' | 'mine';

/**
 * Who holds a slot. Only ever filled in for an admin: RLS returns other
 * people's reservations to admins alone, so for a volunteer this stays empty
 * and the calendar can only say "reserved".
 */
export interface SlotHolder {
  name: string;
  login: string;
  guests: number;
}

/** day -> slot -> holder */
export type SlotHolders = Map<string, Map<number, SlotHolder>>;

export interface DaySlot {
  slot: number;
  /** The most guests this slot may have. The volunteer picks up to this. */
  guests: number;
  state: SlotState;
}

/**
 * What a day square shows, in the order the calendar checks it:
 * an event, a closed day, a day already over, the volunteer's own slot, a full
 * day, an open day — and 'none' for a date outside the fasting days.
 */
export type DayStatus = 'event' | 'unavailable' | 'past' | 'mine' | 'full' | 'available' | 'none';

export interface DayInfo {
  iso: string;
  dayOfMonth: number;
  /** 1-based Ramadan day, or null outside the fasting days. */
  ramadanDay: number | null;
  /** The evening before the first fast, when Ramadan begins at sunset. */
  isFirstNight: boolean;
  isEid: boolean;
  isToday: boolean;
  events: RamadanCalendarEvent[];
  unavailable: boolean;
  note: string | null;
  slots: DaySlot[];
  freeSlots: number;
  status: DayStatus;
  /** Whether a volunteer may open the day and reserve a slot. */
  selectable: boolean;
  myReservation: RamadanReservation | null;
}

// ---------------------------------------------------------------------------
// Logins
// ---------------------------------------------------------------------------

/**
 * Password accounts made by an admin may have a plain username rather than an
 * email address. Supabase Auth needs an address, so a username is stored as
 * <username>@volunteers.pawtx.org — an address nothing is ever sent to (the
 * account is created confirmed). The ramadan-volunteer-account Edge Function
 * applies the same rule when it creates the account; the two must agree.
 */
export const VOLUNTEER_LOGIN_DOMAIN = 'volunteers.pawtx.org';

export function loginToEmail(login: string): string {
  const value = login.trim().toLowerCase();
  return value.includes('@') ? value : `${value}@${VOLUNTEER_LOGIN_DOMAIN}`;
}

/** The login as a person would type it: the username for a username account. */
export function emailToLogin(email: string): string {
  const suffix = `@${VOLUNTEER_LOGIN_DOMAIN}`;
  return email.endsWith(suffix) ? email.slice(0, -suffix.length) : email;
}

// ---------------------------------------------------------------------------
// Plain date arithmetic on 'YYYY-MM-DD'
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

function toUtc(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function fromUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function isoDate(year: number, monthIndex: number, day: number): string {
  return fromUtc(Date.UTC(year, monthIndex, day));
}

export function addDays(iso: string, days: number): string {
  return fromUtc(toUtc(iso) + days * DAY_MS);
}

/** Whole days from `from` to `to`; negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((toUtc(to) - toUtc(from)) / DAY_MS);
}

export function isValidIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && fromUtc(toUtc(value)) === value;
}

/** Today in Odessa. */
export function todayIso(): string {
  return getTodayParts().isoDate;
}

/** The month (year, 0-based month) a date falls in. */
export function monthOf(iso: string): { year: number; month: number } {
  const [y, m] = iso.split('-').map(Number);
  return { year: y, month: m - 1 };
}

/**
 * The month as weeks of seven, Monday first. Squares outside the month are
 * null, so the grid always has whole rows.
 */
export function monthGrid(year: number, month: number): (string | null)[][] {
  const first = isoDate(year, month, 1);
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  // getUTCDay: Sunday 0 … Saturday 6. Monday-first moves Sunday to the end.
  const lead = (new Date(toUtc(first)).getUTCDay() + 6) % 7;

  const cells: (string | null)[] = Array.from({ length: lead }, () => null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(isoDate(year, month, d));
  while (cells.length % 7 !== 0) cells.push(null);

  const weeks: (string | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

// ---------------------------------------------------------------------------
// The season
// ---------------------------------------------------------------------------

export function ramadanLength(settings: RamadanSettings): number {
  return daysBetween(settings.firstFastingDay, settings.lastFastingDay) + 1;
}

export function ramadanDayNumber(settings: RamadanSettings, iso: string): number | null {
  const n = daysBetween(settings.firstFastingDay, iso) + 1;
  return n >= 1 && iso <= settings.lastFastingDay ? n : null;
}

/** The slot layout for one date: its own if an admin set one, else the default. */
export function slotLayout(settings: RamadanSettings, override: RamadanDayOverride | undefined): number[] {
  return override?.slotGuests && override.slotGuests.length > 0
    ? override.slotGuests
    : settings.defaultSlotGuests;
}

/**
 * The last moment a volunteer may cancel a reservation themselves: midnight
 * in Odessa at the start of that day, less the admin's cut-off. Null when
 * volunteers may not cancel at all.
 */
export function cancelDeadline(settings: RamadanSettings, day: string): Date | null {
  if (!settings.allowVolunteerCancel) return null;
  const midnight = wallClockToInstant(`${day}T00:00`);
  if (!midnight) return null;
  return new Date(midnight.getTime() - settings.cancelCutoffHours * 3_600_000);
}

export function canCancel(settings: RamadanSettings, day: string, now: Date = new Date()): boolean {
  const deadline = cancelDeadline(settings, day);
  return deadline !== null && now.getTime() <= deadline.getTime();
}

/**
 * Builds the lookups once per load, so each of the ~42 squares on screen is
 * a few map reads rather than a scan of every reservation.
 */
export function indexRamadanData(data: RamadanData) {
  const overrides = new Map(data.days.map((d) => [d.day, d]));
  const eventsByDay = new Map<string, RamadanCalendarEvent[]>();
  for (const event of data.events) {
    const list = eventsByDay.get(event.date) ?? [];
    list.push(event);
    eventsByDay.set(event.date, list);
  }
  const takenByDay = new Map<string, Map<number, boolean>>();
  for (const t of data.taken) {
    const slots = takenByDay.get(t.day) ?? new Map<number, boolean>();
    slots.set(t.slot, t.mine);
    takenByDay.set(t.day, slots);
  }
  const mineByDay = new Map(data.myReservations.map((r) => [r.day, r]));
  return { overrides, eventsByDay, takenByDay, mineByDay };
}

export type RamadanIndex = ReturnType<typeof indexRamadanData>;

export function dayInfo(
  iso: string,
  settings: RamadanSettings,
  index: RamadanIndex,
  today: string = todayIso()
): DayInfo {
  const override = index.overrides.get(iso);
  const events = index.eventsByDay.get(iso) ?? [];
  const ramadanDay = ramadanDayNumber(settings, iso);
  const taken = index.takenByDay.get(iso);
  const myReservation = index.mineByDay.get(iso) ?? null;

  const slots: DaySlot[] =
    ramadanDay === null
      ? []
      : slotLayout(settings, override).map((guests, i) => {
          const slot = i + 1;
          const holder = taken?.get(slot);
          const mine = holder === true || myReservation?.slot === slot;
          return { slot, guests, state: mine ? 'mine' : holder === false ? 'taken' : 'available' };
        });

  const freeSlots = slots.filter((s) => s.state === 'available').length;
  const unavailable = override?.unavailable ?? false;
  const past = iso < today;

  let status: DayStatus;
  if (ramadanDay === null) status = events.length > 0 ? 'event' : 'none';
  else if (events.length > 0) status = 'event';
  else if (unavailable) status = 'unavailable';
  else if (past) status = 'past';
  else if (slots.some((s) => s.state === 'mine')) status = 'mine';
  else if (freeSlots === 0) status = 'full';
  else status = 'available';

  return {
    iso,
    dayOfMonth: Number(iso.slice(8, 10)),
    ramadanDay,
    isFirstNight: iso === addDays(settings.firstFastingDay, -1),
    isEid: iso === settings.eidDate,
    isToday: iso === today,
    events,
    unavailable,
    note: override?.note ?? null,
    slots,
    freeSlots,
    status,
    // A volunteer may open a fasting day that has no event, is open and is
    // not over — including a full one, to see that it is full and, if it is
    // theirs, to cancel.
    selectable: ramadanDay !== null && events.length === 0 && !unavailable && !past,
    myReservation
  };
}

/** Every fasting day, in order. */
export function ramadanDays(settings: RamadanSettings): string[] {
  const n = ramadanLength(settings);
  return Array.from({ length: n }, (_, i) => addDays(settings.firstFastingDay, i));
}

/**
 * Formats a calendar date for display. Read as UTC on purpose: the value is
 * already the Odessa date, and formatting it in the visitor's zone would move
 * it a day for anybody east of UTC-6 at the wrong hour.
 */
export function formatIsoDate(
  iso: string,
  language: 'en' | 'es',
  options: Intl.DateTimeFormatOptions = { month: 'long', day: 'numeric' }
): string {
  return new Intl.DateTimeFormat(language === 'es' ? 'es-US' : 'en-US', {
    ...options,
    timeZone: 'UTC'
  }).format(new Date(toUtc(iso)));
}

export function formatMonthTitle(year: number, month: number, language: 'en' | 'es'): string {
  const label = formatIsoDate(isoDate(year, month, 1), language, { month: 'long', year: 'numeric' });
  return label.charAt(0).toUpperCase() + label.slice(1);
}
