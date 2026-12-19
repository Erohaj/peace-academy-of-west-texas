import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { reportError } from '../../lib/api/errors';
import {
  AdminRamadanReservation,
  cancelRamadanReservation,
  createRamadanEvent,
  deleteRamadanEvent,
  fetchAllRamadanReservations,
  fetchRamadanData,
  fetchRamadanPasswordStatus,
  RamadanEventInput,
  RamadanPasswordStatus,
  saveRamadanDay,
  saveRamadanInviteNote,
  setRamadanSharedPassword,
  updateRamadanEvent,
  updateRamadanSettings
} from '../../lib/api/ramadan';
import {
  addDays,
  daysBetween,
  dayInfo,
  formatIsoDate,
  indexRamadanData,
  isValidIsoDate,
  RamadanCalendarEvent,
  RamadanData,
  RamadanDayOverride,
  ramadanDayNumber,
  ramadanDays,
  RamadanSettings,
  slotLayout,
  todayIso
} from '../../lib/ramadan';
import type { ActionError } from '../../types';

type Tab = 'overview' | 'season' | 'days' | 'events' | 'access';

const EVENT_COLORS = ['#7C3AED', '#EA580C', '#2563EB', '#0F766E', '#DB2777', '#A64D32'];

/** Plain-English reasons for what the database refused. */
/**
 * The database's own words, for the cases the switch below does not name, so
 * an admin (or whoever helps them) can tell a missing migration from a typo.
 */
function rawDetail(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const r = raw as { code?: unknown; message?: unknown };
  const message = typeof r.message === 'string' ? r.message.trim() : '';
  const code = typeof r.code === 'string' ? r.code : '';
  if (!message && !code) return '';
  return ` (${[message, code].filter(Boolean).join(' · ')})`;
}

function adminError(error: ActionError, raw?: unknown): string {
  const r = (raw ?? {}) as { code?: unknown; message?: unknown };
  const code = typeof r.code === 'string' ? r.code : '';
  const message = typeof r.message === 'string' ? r.message : '';
  if (code === 'PGRST202' || code === '42883' || /could not find the function/i.test(message)) {
    return 'The calendar part of the database is not installed or is out of date. Run the Ramadan migrations in the Supabase SQL Editor, then try again.';
  }
  if (code === '21000' && /where clause/i.test(message)) {
    return 'The database refused this change. Run the latest Ramadan migration (20261219230000_ramadan_password_where.sql) in the Supabase SQL Editor, then try again.';
  }
  switch (error) {
    case 'ramadan_reservations_in_the_way':
      return 'Some volunteers already hold slots this change would remove. Cancel those reservations first (Overview tab), then try again.';
    case 'unauthenticated':
      return 'Your session does not have admin rights. Sign in again.';
    case 'ramadan_reservation_not_found':
      return 'That reservation no longer exists.';
    case 'ramadan_invalid_password':
      return 'The password must be 6 to 72 characters.';
    case 'ramadan_not_configured':
      return 'The Ramadan settings row is missing. Has the migration been applied?';
    default:
      return `The change was not saved.${rawDetail(raw)}`;
  }
}

const dateLabel = (iso: string) => formatIsoDate(iso, 'en', { weekday: 'short', month: 'short', day: 'numeric' });

/**
 * Staff side of the Ramadan volunteer calendar.
 *
 * Every rule that matters is enforced by the database: an edit that would
 * strand a reservation is refused there (PA030), whatever this screen let
 * through. The checks here are only to say what is wrong before saving.
 */
export const RamadanAdmin: React.FC = () => {
  const { volunteer } = useAppStore();
  const [tab, setTab] = useState<Tab>('overview');
  const [data, setData] = useState<RamadanData | null>(null);
  const [reservations, setReservations] = useState<AdminRamadanReservation[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    if (!volunteer?.id) return;
    try {
      const [next, all] = await Promise.all([fetchRamadanData(volunteer.id), fetchAllRamadanReservations()]);
      setData(next);
      setReservations(all);
      setLoadError(next ? null : 'The Ramadan settings row is missing. Apply the ramadan_calendar migration first.');
    } catch (error) {
      reportError('Ramadan admin failed to load', error);
      setLoadError('Could not load the Ramadan calendar. Has the migration been applied to this project?');
    }
  }, [volunteer?.id]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Runs a save, reports the outcome in one place, and reloads. */
  const run = useCallback(
    async (action: () => Promise<void>, success: string): Promise<boolean> => {
      setNotice(null);
      try {
        await action();
        setNotice({ kind: 'ok', text: success });
        return true;
      } catch (error) {
        setNotice({ kind: 'error', text: adminError(reportError('Ramadan admin change failed', error), error) });
        return false;
      } finally {
        await load();
      }
    },
    [load]
  );

  const tabs: { id: Tab; label: string }[] = [
    { id: 'overview', label: 'Reservations' },
    { id: 'season', label: 'Dates' },
    { id: 'days', label: 'Days' },
    { id: 'events', label: 'Events' },
    { id: 'access', label: 'Password' }
  ];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-serif font-bold text-ramadan-navy">Ramadan Calendar</h2>
        <p className="text-sm text-charcoal mt-1">Link for volunteers: pawtx.org/#ramadan</p>
        <div className="flex gap-x-5 mt-4 border-b border-warm-taupe overflow-x-auto whitespace-nowrap">
          {tabs.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setTab(id);
                setNotice(null);
              }}
              className={`-mb-px pb-2 pt-1 text-sm font-semibold border-b-2 cursor-pointer shrink-0 ${
                tab === id ? 'border-ramadan-navy text-ramadan-navy' : 'border-transparent text-charcoal hover:text-graphite'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {notice && (
        <div
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-xl px-4 py-3 text-sm flex gap-2 ${
            notice.kind === 'ok' ? 'bg-ramadan-green-soft text-ramadan-green' : 'bg-red-50 text-red-800'
          }`}
        >
          {notice.kind === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" /> : <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />}
          {notice.text}
        </div>
      )}

      {loadError && (
        <div role="alert" className="rounded-xl px-4 py-3 text-sm bg-red-50 text-red-800 flex gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          {loadError}
        </div>
      )}

      {data && tab === 'overview' && <OverviewTab data={data} reservations={reservations} run={run} />}
      {data && tab === 'season' && <SeasonTab settings={data.settings} run={run} />}
      {data && tab === 'days' && <DaysTab data={data} reservations={reservations} run={run} />}
      {data && tab === 'events' && <EventsTab events={data.events} settings={data.settings} run={run} />}
      {tab === 'access' && <AccessTab run={run} />}
    </div>
  );
};

type Run = (action: () => Promise<void>, success: string) => Promise<boolean>;

// ---------------------------------------------------------------------------
// Overview: statistics and every reservation
// ---------------------------------------------------------------------------

const OverviewTab: React.FC<{ data: RamadanData; reservations: AdminRamadanReservation[]; run: Run }> = ({
  data,
  reservations,
  run
}) => {
  const index = useMemo(() => indexRamadanData({ ...data, taken: [], myReservations: [] }), [data]);
  const days = ramadanDays(data.settings);
  const today = todayIso();

  const stats = useMemo(() => {
    let openDays = 0;
    let slots = 0;
    let capacity = 0;
    let fullDays = 0;
    const reservedByDay = new Map<string, number>();
    for (const r of reservations) reservedByDay.set(r.day, (reservedByDay.get(r.day) ?? 0) + 1);

    for (const iso of days) {
      const info = dayInfo(iso, data.settings, index, today);
      if (info.events.length > 0 || info.unavailable) continue;
      openDays++;
      slots += info.slots.length;
      capacity += info.slots.reduce((sum, s) => sum + s.guests, 0);
      if ((reservedByDay.get(iso) ?? 0) >= info.slots.length) fullDays++;
    }

    const guestsReserved = reservations.reduce((sum, r) => sum + r.guests, 0);

    return {
      openDays,
      slots,
      capacity,
      reserved: reservations.length,
      guestsReserved,
      volunteers: new Set(reservations.map((r) => r.userId)).size,
      fullDays
    };
  }, [data, days, index, reservations, today]);

  const cancel = (r: AdminRamadanReservation) => {
    const who = r.volunteerName;
    if (!window.confirm(`Cancel ${who}'s reservation on ${dateLabel(r.day)}, slot ${r.slot}? They are not notified automatically.`)) return;
    void run(() => cancelRamadanReservation(r.id), `Cancelled ${who}'s reservation on ${dateLabel(r.day)}.`);
  };

  const cards: [string, string | number][] = [
    ['Slots reserved', `${stats.reserved} / ${stats.slots}`],
    ['Guests', `${stats.guestsReserved} / ${stats.capacity}`],
    ['Full days', stats.fullDays]
  ];

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        {cards.map(([label, value]) => (
          <div key={label} className="bg-white rounded-xl border border-warm-taupe px-3 sm:px-4 py-3">
            <div className="text-xl sm:text-2xl font-bold text-ramadan-navy">{value}</div>
            <div className="text-xs text-charcoal">{label}</div>
          </div>
        ))}
      </div>

      {/* On a phone, one card per reservation; the table needs a wider screen. */}
      <ul className="md:hidden space-y-3">
        {reservations.length === 0 && (
          <li className="bg-white rounded-2xl border border-warm-taupe px-4 py-6 text-center text-sm text-charcoal">No reservations yet.</li>
        )}
        {reservations.map((r) => {
          const n = ramadanDayNumber(data.settings, r.day);
          const capacity = slotLayout(data.settings, index.overrides.get(r.day))[r.slot - 1];
          return (
            <li key={r.id} className="bg-white rounded-2xl border border-warm-taupe p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold">{dateLabel(r.day)}</div>
                  <div className="text-xs text-charcoal">
                    {n ? `Day ${n} · ` : ''}Slot {r.slot} · {r.guests}
                    {capacity ? ` / ${capacity}` : ''} guests
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => cancel(r)}
                  className="min-h-11 px-2 text-sm font-bold text-red-700 hover:underline cursor-pointer shrink-0"
                >
                  Cancel
                </button>
              </div>
              <div>
                <div className="font-semibold">{r.volunteerName}</div>
                {r.volunteerPhone && (
                  <a href={`tel:${r.volunteerPhone.replace(/[^\d+]/g, '')}`} className="text-sm text-ramadan-navy underline underline-offset-2">
                    {r.volunteerPhone}
                  </a>
                )}
              </div>
              <div>
                <div className="text-xs font-semibold text-charcoal mb-1">Whom to invite</div>
                <InviteNoteEditor reservation={r} run={run} />
              </div>
            </li>
          );
        })}
      </ul>

      <div className="hidden md:block bg-white rounded-2xl border border-warm-taupe overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-charcoal border-b border-warm-taupe">
            <tr>
              <th className="px-4 py-3 font-semibold">Evening</th>
              <th className="px-4 py-3 font-semibold">Volunteer</th>
              <th className="px-4 py-3 font-semibold">Guests</th>
              <th className="px-4 py-3 font-semibold">Whom to invite</th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-warm-taupe">
            {reservations.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-6 text-center text-charcoal">No reservations yet.</td>
              </tr>
            )}
            {reservations.map((r) => {
              const n = ramadanDayNumber(data.settings, r.day);
              const capacity = slotLayout(data.settings, index.overrides.get(r.day))[r.slot - 1];
              return (
                <tr key={r.id}>
                  <td className="px-4 py-3 whitespace-nowrap align-top">
                    <div className="font-semibold">{dateLabel(r.day)}</div>
                    <div className="text-xs text-charcoal">
                      {n ? `Day ${n} · ` : ''}Slot {r.slot}
                    </div>
                  </td>
                  <td className="px-4 py-3 align-top">
                    <div className="font-semibold">{r.volunteerName}</div>
                    {r.volunteerPhone && <div className="text-xs text-charcoal whitespace-nowrap">{r.volunteerPhone}</div>}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap align-top">
                    {r.guests}
                    {capacity ? <span className="text-xs text-charcoal"> / {capacity}</span> : null}
                  </td>
                  <td className="px-4 py-3 min-w-[220px] align-top">
                    <InviteNoteEditor reservation={r} run={run} />
                  </td>
                  <td className="px-4 py-3 text-right align-top">
                    <button
                      type="button"
                      onClick={() => cancel(r)}
                      className="text-xs font-bold text-red-700 hover:underline cursor-pointer"
                    >
                      Cancel
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

/** Whom this volunteer should invite. The volunteer sees it under My reservations. */
const InviteNoteEditor: React.FC<{ reservation: AdminRamadanReservation; run: Run }> = ({ reservation, run }) => {
  const [value, setValue] = useState(reservation.inviteNote ?? '');
  useEffect(() => setValue(reservation.inviteNote ?? ''), [reservation.inviteNote]);
  const changed = value.trim() !== (reservation.inviteNote ?? '');
  return (
    <div className="space-y-1">
      <textarea
        rows={2}
        maxLength={2000}
        className="pawtx-field text-xs max-sm:text-base"
        placeholder="e.g. The Karimov family, 4 people, phone 432-…"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      {changed && (
        <button
          type="button"
          onClick={() =>
            void run(
              () => saveRamadanInviteNote(reservation.id, value.trim() || null),
              `Saved whom ${reservation.volunteerName} should invite on ${dateLabel(reservation.day)}. They can see it now.`
            )
          }
          className="text-xs font-bold text-ramadan-navy hover:underline cursor-pointer"
        >
          Save
        </button>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Slot layout editor, shared by the season defaults and a single day
// ---------------------------------------------------------------------------

const SlotLayoutEditor: React.FC<{ value: number[]; onChange: (next: number[]) => void }> = ({ value, onChange }) => (
  <div className="space-y-2">
    <div className="flex items-center gap-3">
      <label className="pawtx-label mb-0">Slots per day</label>
      <input
        type="number"
        min={1}
        max={10}
        className="pawtx-field w-20"
        value={value.length}
        onChange={(e) => {
          const count = Math.max(1, Math.min(10, Number(e.target.value) || 1));
          const next = value.slice(0, count);
          while (next.length < count) next.push(next[next.length - 1] ?? 10);
          onChange(next);
        }}
      />
    </div>
    <div className="flex flex-wrap gap-3">
      {value.map((guests, i) => (
        <label key={i} className="text-xs text-charcoal flex flex-col gap-1">
          Slot {i + 1} guests
          <input
            type="number"
            min={1}
            max={200}
            className="pawtx-field w-24"
            value={guests}
            onChange={(e) => {
              const next = [...value];
              next[i] = Math.max(1, Math.min(200, Number(e.target.value) || 1));
              onChange(next);
            }}
          />
        </label>
      ))}
    </div>
  </div>
);

// ---------------------------------------------------------------------------
// Season: dates, defaults, cancellation rule
// ---------------------------------------------------------------------------

const SeasonTab: React.FC<{ settings: RamadanSettings; run: Run }> = ({ settings, run }) => {
  const [form, setForm] = useState<RamadanSettings>(settings);
  useEffect(() => setForm(settings), [settings]);

  const valid = [form.firstFastingDay, form.lastFastingDay, form.eidDate].every(isValidIsoDate);
  const length = valid ? daysBetween(form.firstFastingDay, form.lastFastingDay) + 1 : 0;
  const eidGap = valid ? daysBetween(form.lastFastingDay, form.eidDate) : 0;
  const problem = !valid
    ? 'Enter all three dates.'
    : length !== 29 && length !== 30
      ? `That is ${length} fasting days. Ramadan has 29 or 30.`
      : eidGap < 1 || eidGap > 3
        ? 'Eid has to be 1 to 3 days after the last fasting day (normally the next day).'
        : null;

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (problem) return;
    void run(() => updateRamadanSettings(form), 'Ramadan dates and defaults saved. The calendar renumbers the days automatically.');
  };

  return (
    <form onSubmit={save} className="bg-white rounded-2xl border border-warm-taupe p-6 space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label className="pawtx-label">First fasting day (Day 1)</label>
          <input
            type="date"
            className="pawtx-field"
            value={form.firstFastingDay}
            onChange={(e) => {
              const first = e.target.value;
              // Keep the length the admin had: moving the start by a day moves the whole month.
              const keep = valid ? length - 1 : 28;
              const last = isValidIsoDate(first) ? addDays(first, keep) : form.lastFastingDay;
              setForm({ ...form, firstFastingDay: first, lastFastingDay: last, eidDate: isValidIsoDate(first) ? addDays(last, 1) : form.eidDate });
            }}
          />
          {isValidIsoDate(form.firstFastingDay) && (
            <p className="text-xs text-charcoal mt-1">First night: {dateLabel(addDays(form.firstFastingDay, -1))}, after sunset.</p>
          )}
        </div>
        <div>
          <label className="pawtx-label">Last fasting day</label>
          <input
            type="date"
            className="pawtx-field"
            value={form.lastFastingDay}
            onChange={(e) => {
              const last = e.target.value;
              setForm({ ...form, lastFastingDay: last, eidDate: isValidIsoDate(last) ? addDays(last, 1) : form.eidDate });
            }}
          />
          {valid && <p className="text-xs text-charcoal mt-1">{length} days of Ramadan.</p>}
        </div>
        <div>
          <label className="pawtx-label">Eid al-Fitr</label>
          <input
            type="date"
            className="pawtx-field"
            value={form.eidDate}
            onChange={(e) => setForm({ ...form, eidDate: e.target.value })}
          />
        </div>
      </div>

      <div>
        <h3 className="font-bold text-sm mb-2">Default slots for every day</h3>
        <SlotLayoutEditor value={form.defaultSlotGuests} onChange={(next) => setForm({ ...form, defaultSlotGuests: next })} />
      </div>

      <div className="space-y-2">
        <h3 className="font-bold text-sm">Cancellations</h3>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.allowVolunteerCancel}
            onChange={(e) => setForm({ ...form, allowVolunteerCancel: e.target.checked })}
          />
          Volunteers may cancel their own reservation
        </label>
        {form.allowVolunteerCancel && (
          <label className="flex items-center gap-2 text-sm">
            until
            <input
              type="number"
              min={0}
              max={720}
              className="pawtx-field w-24"
              value={form.cancelCutoffHours}
              onChange={(e) => setForm({ ...form, cancelCutoffHours: Math.max(0, Math.min(720, Number(e.target.value) || 0)) })}
            />
            hours before the day starts (midnight in Odessa)
          </label>
        )}
        <p className="text-xs text-charcoal">Admins can always cancel any reservation.</p>
      </div>

      {problem && <p className="text-sm text-red-700">{problem}</p>}

      <button
        type="submit"
        disabled={!!problem}
        className="bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-6 py-2.5 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer disabled:opacity-50"
      >
        Save dates & defaults
      </button>
    </form>
  );
};

// ---------------------------------------------------------------------------
// Days: per-date slots, closed days
// ---------------------------------------------------------------------------

const DaysTab: React.FC<{ data: RamadanData; reservations: AdminRamadanReservation[]; run: Run }> = ({
  data,
  reservations,
  run
}) => {
  const [editing, setEditing] = useState<RamadanDayOverride | null>(null);
  const index = useMemo(() => indexRamadanData({ ...data, taken: [], myReservations: [] }), [data]);
  const byDay = useMemo(() => {
    const m = new Map<string, AdminRamadanReservation[]>();
    for (const r of reservations) m.set(r.day, [...(m.get(r.day) ?? []), r]);
    return m;
  }, [reservations]);

  const startEdit = (iso: string) => {
    const current = index.overrides.get(iso);
    setEditing({ day: iso, slotGuests: current?.slotGuests ?? null, unavailable: current?.unavailable ?? false, note: current?.note ?? null });
  };

  const save = async () => {
    if (!editing) return;
    const ok = await run(
      () => saveRamadanDay({ ...editing, note: editing.note?.trim() || null }),
      `${dateLabel(editing.day)} saved.`
    );
    if (ok) setEditing(null);
  };

  return (
    <div className="bg-white rounded-2xl border border-warm-taupe overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="bg-porcelain text-left text-xs uppercase tracking-wider text-charcoal">
          <tr>
            <th className="px-4 py-3">Day</th>
            <th className="px-4 py-3">Date</th>
            <th className="px-4 py-3">Slots (guests)</th>
            <th className="px-4 py-3">Status</th>
            <th className="px-4 py-3">Reserved</th>
            <th className="px-4 py-3" />
          </tr>
        </thead>
        <tbody className="divide-y divide-warm-taupe">
          {ramadanDays(data.settings).map((iso, i) => {
            const override = index.overrides.get(iso);
            const events = index.eventsByDay.get(iso) ?? [];
            const layout = slotLayout(data.settings, override);
            const isEditing = editing?.day === iso;
            return (
              <React.Fragment key={iso}>
                <tr className={override?.unavailable ? 'bg-gray-50' : ''}>
                  <td className="px-4 py-2 font-bold text-ramadan-green">Day {i + 1}</td>
                  <td className="px-4 py-2 whitespace-nowrap">{dateLabel(iso)}</td>
                  <td className="px-4 py-2">
                    {layout.join(' + ')}
                    {override?.slotGuests ? <span className="ml-2 text-[11px] font-bold text-ramadan-gold">custom</span> : null}
                  </td>
                  <td className="px-4 py-2 text-xs">
                    {events.length > 0 ? (
                      <span className="font-bold text-ramadan-event">Event: {events.map((e) => e.title).join(', ')}</span>
                    ) : override?.unavailable ? (
                      <span className="font-bold text-gray-600">Not available{override.note ? `: ${override.note}` : ''}</span>
                    ) : (
                      <span className="text-ramadan-green">Open{override?.note ? <span className="text-ramadan-navy">: {override.note}</span> : null}</span>
                    )}
                  </td>
                  <td className="px-4 py-2 text-xs">
                    <div className="font-bold">{byDay.get(iso)?.length ?? 0} / {layout.length}</div>
                    {(byDay.get(iso) ?? []).map((r) => (
                      <div key={r.id} className="text-charcoal whitespace-nowrap">
                        Slot {r.slot}: {r.volunteerName} ({r.guests})
                      </div>
                    ))}
                  </td>
                  <td className="px-4 py-2 text-right">
                    <button type="button" onClick={() => (isEditing ? setEditing(null) : startEdit(iso))} className="text-xs font-bold text-ramadan-navy hover:underline cursor-pointer flex items-center gap-1 ml-auto">
                      <Pencil className="w-3.5 h-3.5" />
                      {isEditing ? 'Close' : 'Edit'}
                    </button>
                  </td>
                </tr>
                {isEditing && editing && (
                  <tr>
                    <td colSpan={6} className="px-4 py-4 bg-porcelain">
                      <div className="space-y-4">
                        <label className="flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={!!editing.slotGuests}
                            onChange={(e) => setEditing({ ...editing, slotGuests: e.target.checked ? [...data.settings.defaultSlotGuests] : null })}
                          />
                          Use different slots on this day
                        </label>
                        {editing.slotGuests && (
                          <SlotLayoutEditor value={editing.slotGuests} onChange={(next) => setEditing({ ...editing, slotGuests: next })} />
                        )}
                        <label className="flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={editing.unavailable}
                            onChange={(e) => setEditing({ ...editing, unavailable: e.target.checked })}
                          />
                          Mark this day as not available
                        </label>
                        <div>
                          <label className="pawtx-label">Note shown to volunteers (optional)</label>
                          <input
                            className="pawtx-field"
                            maxLength={300}
                            value={editing.note ?? ''}
                            placeholder="e.g. Mosque program this evening"
                            onChange={(e) => setEditing({ ...editing, note: e.target.value })}
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => void save()}
                          className="bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-5 py-2 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer"
                        >
                          Save day
                        </button>
                      </div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

// ---------------------------------------------------------------------------
// PAWTX events
// ---------------------------------------------------------------------------

const BLANK_EVENT: RamadanEventInput = { date: '', title: '', description: null, color: EVENT_COLORS[0] };

const EventsTab: React.FC<{ events: RamadanCalendarEvent[]; settings: RamadanSettings; run: Run }> = ({ events, settings, run }) => {
  const [form, setForm] = useState<RamadanEventInput>({ ...BLANK_EVENT, date: settings.firstFastingDay });
  const [editingId, setEditingId] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const input = { ...form, title: form.title.trim(), description: form.description?.trim() || null };
    if (!input.title || !isValidIsoDate(input.date)) return;
    const ok = editingId
      ? await run(() => updateRamadanEvent(editingId, input), `"${input.title}" updated.`)
      : await run(() => createRamadanEvent(input), `"${input.title}" added to the calendar.`);
    if (ok) {
      setEditingId(null);
      setForm({ ...BLANK_EVENT, date: input.date });
    }
  };

  const remove = (event: RamadanCalendarEvent) => {
    if (!window.confirm(`Delete "${event.title}" on ${dateLabel(event.date)}? Volunteers will be able to reserve that day again.`)) return;
    void run(() => deleteRamadanEvent(event.id), `"${event.title}" deleted.`);
  };

  return (
    <div className="space-y-6">
      <form onSubmit={submit} className="bg-white rounded-2xl border border-warm-taupe p-6 space-y-4">
        <h3 className="font-bold text-sm">{editingId ? 'Edit event' : 'Add an event'}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="pawtx-label">Date *</label>
            <input type="date" required className="pawtx-field" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          </div>
          <div className="sm:col-span-2">
            <label className="pawtx-label">Title *</label>
            <input required maxLength={120} className="pawtx-field" value={form.title} placeholder="PAWTX Community Iftar" onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </div>
        </div>
        <div>
          <label className="pawtx-label">Description</label>
          <textarea maxLength={1000} rows={3} className="pawtx-field" value={form.description ?? ''} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </div>
        <div>
          <span className="pawtx-label">Color</span>
          <div className="flex flex-wrap items-center gap-2">
            {EVENT_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Color ${c}`}
                aria-pressed={form.color === c}
                onClick={() => setForm({ ...form, color: c })}
                className={`w-8 h-8 rounded-full border-2 cursor-pointer ${form.color === c ? 'border-graphite scale-110' : 'border-white'}`}
                style={{ backgroundColor: c }}
              />
            ))}
            <input
              type="color"
              aria-label="Custom color"
              value={form.color}
              onChange={(e) => setForm({ ...form, color: e.target.value.toUpperCase() })}
              className="w-10 h-8 cursor-pointer"
            />
          </div>
        </div>
        <div className="flex gap-2">
          <button type="submit" className="bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-5 py-2 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer flex items-center gap-1.5">
            <Plus className="w-3.5 h-3.5" />
            {editingId ? 'Save event' : 'Add event'}
          </button>
          {editingId && (
            <button type="button" onClick={() => { setEditingId(null); setForm({ ...BLANK_EVENT, date: settings.firstFastingDay }); }} className="px-5 py-2 rounded-full text-xs font-bold uppercase tracking-widest border border-warm-taupe cursor-pointer">
              Cancel editing
            </button>
          )}
        </div>
      </form>

      <ul className="space-y-2">
        {events.length === 0 && <li className="text-sm text-charcoal">No events yet.</li>}
        {events.map((event) => (
          <li key={event.id} className="bg-white rounded-xl border border-warm-taupe px-4 py-3 flex items-start gap-3">
            <span className="w-3 h-3 rounded-full mt-1.5 shrink-0" style={{ backgroundColor: event.color }} />
            <div className="flex-1 min-w-0">
              <div className="font-bold text-sm">{dateLabel(event.date)} · {event.title}</div>
              {event.description && <p className="text-xs text-charcoal mt-0.5 whitespace-pre-line">{event.description}</p>}
            </div>
            <button type="button" aria-label={`Edit ${event.title}`} onClick={() => { setEditingId(event.id); setForm({ date: event.date, title: event.title, description: event.description, color: event.color }); }} className="p-2 hover:bg-parchment rounded-lg cursor-pointer">
              <Pencil className="w-4 h-4" />
            </button>
            <button type="button" aria-label={`Delete ${event.title}`} onClick={() => remove(event)} className="p-2 hover:bg-red-50 text-red-700 rounded-lg cursor-pointer">
              <Trash2 className="w-4 h-4" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};

// ---------------------------------------------------------------------------
// The shared password
// ---------------------------------------------------------------------------

const AccessTab: React.FC<{ run: Run }> = ({ run }) => {
  const [status, setStatus] = useState<RamadanPasswordStatus | null>(null);
  const [password, setPassword] = useState('');
  const [justSet, setJustSet] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await fetchRamadanPasswordStatus());
    } catch (error) {
      reportError('Ramadan password status failed to load', error);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = password.trim();
    if (value.length < 6) return;
    if (
      status?.isSet &&
      !window.confirm('Change the shared password? Everyone will have to enter the new one. Reservations already made stay.')
    ) {
      return;
    }
    const ok = await run(() => setRamadanSharedPassword(value), 'Shared password saved. Send it to the volunteers with the link.');
    if (ok) {
      setJustSet(value);
      setPassword('');
    }
    await load();
  };

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-2xl border border-warm-taupe p-6 space-y-3">
        <h3 className="font-bold text-sm flex items-center gap-2">
          <KeyRound className="w-4 h-4" /> Shared password
        </h3>
        <p className="text-xs text-charcoal">
          Send it with the link. Changing it signs everyone out; reservations stay.
        </p>
        <p className="text-sm">
          {status === null
            ? 'Loading…'
            : status.isSet
              ? `A password is set. ${status.browsersIn} ${status.browsersIn === 1 ? 'browser has' : 'browsers have'} entered it.`
              : 'No password is set yet, so volunteers cannot open the calendar.'}
        </p>
        <form onSubmit={save} className="flex flex-wrap gap-2">
          <input
            className="pawtx-field flex-1 min-w-[200px]"
            minLength={6}
            maxLength={72}
            placeholder={status?.isSet ? 'New shared password (6+ characters)' : 'Shared password (6+ characters)'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button
            type="button"
            onClick={() => setPassword(makePassword())}
            className="px-3 rounded-lg border border-warm-taupe text-xs font-bold cursor-pointer hover:bg-parchment"
          >
            Make one
          </button>
          <button
            type="submit"
            disabled={password.trim().length < 6}
            className="bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-5 py-2 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer disabled:opacity-50"
          >
            {status?.isSet ? 'Change password' : 'Set password'}
          </button>
        </form>
        {justSet && (
          <div className="rounded-xl bg-ramadan-green-soft border border-ramadan-green/30 p-4 text-sm">
            <div>
              Link: <strong className="font-mono">pawtx.org/#ramadan</strong>
            </div>
            <div>
              Password: <strong className="font-mono">{justSet}</strong>
            </div>
            <div className="text-xs text-charcoal mt-1">Shown once. Only a scrambled copy is kept.</div>
          </div>
        )}
      </div>
    </div>
  );
};

/**
 * A password an admin can read out or text: 10 characters from an alphabet
 * without look-alikes (no 0/O, 1/l/I), drawn with the browser's CSPRNG.
 */
function makePassword(): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint32Array(10);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
