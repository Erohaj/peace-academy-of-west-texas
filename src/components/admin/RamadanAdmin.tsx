import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, BarChart3, CalendarDays, CheckCircle2, ListChecks, Pencil, Plus, Settings, ShieldCheck, Trash2, UserPlus } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { reportError } from '../../lib/api/errors';
import {
  AdminRamadanReservation,
  ApprovedVolunteer,
  cancelRamadanReservation,
  createRamadanEvent,
  deleteRamadanAccess,
  deleteRamadanEvent,
  fetchAllRamadanReservations,
  fetchApprovedVolunteers,
  fetchRamadanAccess,
  fetchRamadanData,
  RamadanAccessEntry,
  RamadanEventInput,
  saveRamadanAccess,
  saveRamadanDay,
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
function adminError(error: ActionError): string {
  switch (error) {
    case 'ramadan_reservations_in_the_way':
      return 'Some volunteers already hold slots this change would remove. Cancel those reservations first (Overview tab), then try again.';
    case 'unauthenticated':
      return 'Your session does not have admin rights. Sign in again.';
    case 'ramadan_reservation_not_found':
      return 'That reservation no longer exists.';
    case 'ramadan_not_configured':
      return 'The Ramadan settings row is missing. Has the migration been applied?';
    default:
      return 'The change was not saved. Check the values and try again.';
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
        setNotice({ kind: 'error', text: adminError(reportError('Ramadan admin change failed', error)) });
        return false;
      } finally {
        await load();
      }
    },
    [load]
  );

  const tabs: { id: Tab; label: string; icon: React.FC<{ className?: string }> }[] = [
    { id: 'overview', label: 'Overview & reservations', icon: BarChart3 },
    { id: 'season', label: 'Dates & slots', icon: Settings },
    { id: 'days', label: 'Days', icon: CalendarDays },
    { id: 'events', label: 'PAWTX events', icon: ListChecks },
    { id: 'access', label: 'Volunteer access', icon: ShieldCheck }
  ];

  return (
    <div className="space-y-6">
      <div className="bg-aged-paper rounded-2xl p-6 border border-warm-taupe">
        <h2 className="text-xl font-serif font-bold">Ramadan Volunteer Calendar</h2>
        <p className="text-xs text-charcoal mt-1">
          Volunteers see this at pawtx.org/#ramadan. All dates are Odessa (America/Chicago) dates.
          Guest names are never collected; volunteers only reserve their evening.
        </p>
        <div className="flex flex-wrap gap-2 mt-4">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setTab(id);
                setNotice(null);
              }}
              className={`px-3 py-2 rounded-full text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 cursor-pointer ${
                tab === id ? 'bg-ramadan-navy text-white' : 'bg-white border border-warm-taupe hover:bg-parchment'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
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

    const guestsReserved = reservations.reduce((sum, r) => {
      const layout = slotLayout(data.settings, index.overrides.get(r.day));
      return sum + (layout[r.slot - 1] ?? 0);
    }, 0);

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
    const who = r.fullName || r.email || 'this volunteer';
    if (!window.confirm(`Cancel ${who}'s reservation on ${dateLabel(r.day)}, slot ${r.slot}? They are not notified automatically.`)) return;
    void run(() => cancelRamadanReservation(r.id), `Cancelled ${who}'s reservation on ${dateLabel(r.day)}.`);
  };

  const cards: [string, string | number][] = [
    ['Slots reserved', `${stats.reserved} of ${stats.slots}`],
    ['Guests covered', `${stats.guestsReserved} of ${stats.capacity}`],
    ['Volunteers with a slot', stats.volunteers],
    ['Open days', stats.openDays],
    ['Full days', stats.fullDays]
  ];

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {cards.map(([label, value]) => (
          <div key={label} className="bg-white rounded-xl border border-warm-taupe p-4">
            <div className="text-[11px] font-bold uppercase tracking-wider text-charcoal">{label}</div>
            <div className="text-xl font-bold mt-1">{value}</div>
          </div>
        ))}
      </div>

      <div className="bg-white rounded-2xl border border-warm-taupe overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-porcelain text-left text-xs uppercase tracking-wider text-charcoal">
            <tr>
              <th className="px-4 py-3">Day</th>
              <th className="px-4 py-3">Slot</th>
              <th className="px-4 py-3">Guests</th>
              <th className="px-4 py-3">Volunteer</th>
              <th className="px-4 py-3">Contact</th>
              <th className="px-4 py-3">Reserved</th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-warm-taupe">
            {reservations.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-6 text-center text-charcoal">No reservations yet.</td>
              </tr>
            )}
            {reservations.map((r) => {
              const n = ramadanDayNumber(data.settings, r.day);
              const guests = slotLayout(data.settings, index.overrides.get(r.day))[r.slot - 1];
              return (
                <tr key={r.id}>
                  <td className="px-4 py-3 whitespace-nowrap">
                    {n ? <span className="font-bold text-ramadan-green">Day {n}</span> : null} {dateLabel(r.day)}
                  </td>
                  <td className="px-4 py-3">{r.slot}</td>
                  <td className="px-4 py-3">{guests ?? '—'}</td>
                  <td className="px-4 py-3">{r.fullName || '—'}</td>
                  <td className="px-4 py-3 text-xs">
                    {r.email && <div>{r.email}</div>}
                    {r.phone && <div className="text-charcoal">{r.phone}</div>}
                  </td>
                  <td className="px-4 py-3 text-xs text-charcoal whitespace-nowrap">
                    {new Date(r.createdAt).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' })}
                  </td>
                  <td className="px-4 py-3 text-right">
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
        <p className="text-xs text-charcoal mb-3">Individual days can be set differently on the Days tab.</p>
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
  const countByDay = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of reservations) m.set(r.day, (m.get(r.day) ?? 0) + 1);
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
                      <span className="text-ramadan-green">Open</span>
                    )}
                  </td>
                  <td className="px-4 py-2">{countByDay.get(iso) ?? 0} / {layout.length}</td>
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
        <p className="text-xs text-charcoal">
          Events show on the calendar for volunteers. A day with an event cannot be reserved.
        </p>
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
// Access: approved volunteers, added addresses, blocks
// ---------------------------------------------------------------------------

const AccessTab: React.FC<{ run: Run }> = ({ run }) => {
  const [entries, setEntries] = useState<RamadanAccessEntry[]>([]);
  const [approved, setApproved] = useState<ApprovedVolunteer[]>([]);
  const [email, setEmail] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, people] = await Promise.all([fetchRamadanAccess(), fetchApprovedVolunteers()]);
      setEntries(list);
      setApproved(people);
      setError(null);
    } catch (err) {
      reportError('Ramadan access list failed to load', err);
      setError('Could not load the access list.');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const blocked = new Set(entries.filter((e) => !e.allowed).map((e) => e.email));
  const act = async (action: () => Promise<void>, success: string) => {
    await run(action, success);
    await load();
  };

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    const address = email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) {
      setError('Enter a valid email address.');
      return;
    }
    setEmail('');
    setNote('');
    void act(() => saveRamadanAccess(address, true, note.trim() || null), `${address} can now open the calendar once they sign in with that address.`);
  };

  return (
    <div className="space-y-6">
      {error && <p className="text-sm text-red-700">{error}</p>}

      <form onSubmit={add} className="bg-white rounded-2xl border border-warm-taupe p-6 space-y-3">
        <h3 className="font-bold text-sm flex items-center gap-2"><UserPlus className="w-4 h-4" /> Give someone access</h3>
        <p className="text-xs text-charcoal">
          Admins and volunteers with an approved application are let in automatically. Add anyone else by the email
          address they sign in with.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <input type="email" required className="pawtx-field" placeholder="name@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
          <input className="pawtx-field sm:col-span-2" maxLength={300} placeholder="Note (optional), e.g. family host from the mosque" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        <button type="submit" className="bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-5 py-2 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer">
          Add
        </button>
      </form>

      <div className="bg-white rounded-2xl border border-warm-taupe p-6">
        <h3 className="font-bold text-sm mb-3">Added by an admin ({entries.length})</h3>
        {entries.length === 0 ? (
          <p className="text-sm text-charcoal">Nobody added yet.</p>
        ) : (
          <ul className="divide-y divide-warm-taupe">
            {entries.map((entry) => (
              <li key={entry.email} className="py-2 flex flex-wrap items-center gap-3 text-sm">
                <span className="flex-1 min-w-0 break-all">{entry.email}</span>
                {entry.note && <span className="text-xs text-charcoal">{entry.note}</span>}
                <span className={`text-xs font-bold ${entry.allowed ? 'text-ramadan-green' : 'text-red-700'}`}>
                  {entry.allowed ? 'Allowed' : 'Blocked'}
                </span>
                <button
                  type="button"
                  onClick={() => void act(() => saveRamadanAccess(entry.email, !entry.allowed, entry.note), entry.allowed ? `${entry.email} blocked.` : `${entry.email} allowed.`)}
                  className="text-xs font-bold text-ramadan-navy hover:underline cursor-pointer"
                >
                  {entry.allowed ? 'Block' : 'Allow'}
                </button>
                <button
                  type="button"
                  onClick={() => void act(() => deleteRamadanAccess(entry.email), `${entry.email} removed from the list.`)}
                  className="text-xs font-bold text-red-700 hover:underline cursor-pointer"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="bg-white rounded-2xl border border-warm-taupe p-6">
        <h3 className="font-bold text-sm mb-1">Approved volunteers ({approved.length})</h3>
        <p className="text-xs text-charcoal mb-3">
          These volunteers have access through their approved application. Blocking one keeps them out of the calendar only.
        </p>
        {approved.length === 0 ? (
          <p className="text-sm text-charcoal">No approved applications yet.</p>
        ) : (
          <ul className="divide-y divide-warm-taupe">
            {approved.map((person) => {
              const isBlocked = blocked.has(person.email);
              return (
                <li key={person.email} className="py-2 flex flex-wrap items-center gap-3 text-sm">
                  <span className="font-bold">{person.fullName}</span>
                  <span className="flex-1 min-w-0 text-charcoal break-all">{person.email}</span>
                  <span className={`text-xs font-bold ${isBlocked ? 'text-red-700' : 'text-ramadan-green'}`}>
                    {isBlocked ? 'Blocked' : 'Has access'}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void act(
                        () => (isBlocked ? deleteRamadanAccess(person.email) : saveRamadanAccess(person.email, false, 'Blocked by admin')),
                        isBlocked ? `${person.fullName} has access again.` : `${person.fullName} is blocked from the calendar.`
                      )
                    }
                    className="text-xs font-bold text-ramadan-navy hover:underline cursor-pointer"
                  >
                    {isBlocked ? 'Unblock' : 'Block'}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
};
