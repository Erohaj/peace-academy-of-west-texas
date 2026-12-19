import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarDays, CheckCircle2, Info, KeyRound, Lock, LogOut, Moon, RefreshCw, Star, UserRound, Users } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { reportError } from '../../lib/api/errors';
import {
  cancelRamadanReservation,
  changeMyPassword,
  fetchAllRamadanReservations,
  fetchRamadanData,
  hasRamadanAccess,
  reserveRamadanSlot,
  signInWithPassword
} from '../../lib/api/ramadan';
import {
  canCancel,
  DayInfo,
  dayInfo,
  formatIsoDate,
  indexRamadanData,
  monthOf,
  emailToLogin,
  RamadanData,
  ramadanDays,
  SlotHolders,
  ramadanLength,
  todayIso
} from '../../lib/ramadan';
import type { ActionError } from '../../types';
import { RamadanMonth } from './RamadanMonth';
import { RamadanDayPanel } from './RamadanDayPanel';
import { GuestCountPicker } from './GuestCountPicker';

type Gate = 'checking' | 'signedOut' | 'noAccess' | 'loading' | 'notReady' | 'error' | 'ready';

/**
 * The Ramadan volunteer calendar (#ramadan).
 *
 * The gate below is a courtesy, like the admin panel's: what actually keeps
 * the calendar private is RLS, which returns nothing to an account without
 * access, and reserve_ramadan_slot(), which re-checks access on every call.
 */
export const RamadanCalendarPage: React.FC = () => {
  const { t } = useTranslation();
  const { volunteer, isLoggedIn, authStatus, language, logout } = useAppStore();

  const [gate, setGate] = useState<Gate>('checking');
  const [data, setData] = useState<RamadanData | null>(null);
  const [view, setView] = useState<{ year: number; month: number } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Step 1: how many guests the volunteer will invite. Carried into every
  // reservation they make until they change it.
  const [guestCount, setGuestCount] = useState(5);
  // Admins see who holds each slot. RLS gives other people's reservations to
  // admins alone, so a volunteer's browser never has the names to show.
  const [holders, setHolders] = useState<SlotHolders | undefined>(undefined);
  const isAdmin = volunteer?.role === 'admin';
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const userId = volunteer?.id ?? null;

  const errorText = useCallback(
    (error: ActionError) => {
      const key = `ramadan.errors.${error}`;
      const text = t(key);
      return text === key ? t('ramadan.errors.generic') : text;
    },
    [t]
  );

  const load = useCallback(
    async (initial: boolean) => {
      if (!userId) return;
      if (initial) setGate('loading');
      try {
        const next = await fetchRamadanData(userId);
        if (!next) {
          setGate('notReady');
          return;
        }
        setData(next);
        if (isAdmin) {
          const all = await fetchAllRamadanReservations();
          const map: SlotHolders = new Map();
          for (const r of all) {
            const day = map.get(r.day) ?? new Map();
            day.set(r.slot, {
              name: r.fullName || (r.email ? emailToLogin(r.email) : '—'),
              login: r.email ? emailToLogin(r.email) : '',
              guests: r.guests
            });
            map.set(r.day, day);
          }
          setHolders(map);
        }
        setGate('ready');
        if (initial) {
          // Open on the month the volunteer most likely wants: this month if
          // Ramadan is under way, otherwise the month it starts in.
          const today = todayIso();
          const anchor =
            today >= next.settings.firstFastingDay && today <= next.settings.eidDate
              ? today
              : next.settings.firstFastingDay;
          setView(monthOf(anchor));
        }
      } catch (error) {
        reportError('Ramadan calendar failed to load', error);
        if (initial) setGate('error');
      }
    },
    [userId, isAdmin]
  );

  useEffect(() => {
    if (authStatus !== 'ready') return;
    if (!isLoggedIn || !userId) {
      setGate('signedOut');
      return;
    }
    let cancelled = false;
    setGate('checking');
    hasRamadanAccess()
      .then((allowed) => {
        if (cancelled) return;
        if (!allowed) setGate('noAccess');
        else void load(true);
      })
      .catch((error) => {
        if (cancelled) return;
        reportError('Ramadan access check failed', error);
        setGate('error');
      });
    return () => {
      cancelled = true;
    };
  }, [authStatus, isLoggedIn, userId, load]);

  const index = useMemo(() => (data ? indexRamadanData(data) : null), [data]);
  const today = todayIso();
  const getDay = useCallback(
    (iso: string) => dayInfo(iso, data!.settings, index!, today),
    [data, index, today]
  );

  const selectedDay = selected && data ? getDay(selected) : null;

  const shiftMonth = (delta: number) =>
    setView((current) => {
      if (!current) return current;
      const m = current.month + delta;
      return { year: current.year + Math.floor(m / 12), month: ((m % 12) + 12) % 12 };
    });

  const openDay = (day: DayInfo) => {
    setMessage(null);
    setSelected(day.iso);
  };

  const reserve = async (slot: number) => {
    if (!selected || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const reservation = await reserveRamadanSlot(selected, slot, guestCount);
      const guests = reservation.guests;
      setMessage({
        kind: 'success',
        text: `${t('ramadan.confirmed.title')}. ${t('ramadan.confirmed.text', {
          date: formatIsoDate(reservation.day, language, { weekday: 'long', month: 'long', day: 'numeric' }),
          slot,
          guests: t('ramadan.guests', { count: guests })
        })}`
      });
    } catch (error) {
      setMessage({ kind: 'error', text: errorText(reportError('Ramadan reservation failed', error)) });
    } finally {
      // Refreshed either way: after a success to show the slot as yours, after
      // a refusal because the refusal usually means the page was out of date.
      await load(false);
      setBusy(false);
    }
  };

  const cancel = async (reservationId: string) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await cancelRamadanReservation(reservationId);
      setMessage({ kind: 'success', text: t('ramadan.cancelled') });
    } catch (error) {
      setMessage({ kind: 'error', text: errorText(reportError('Ramadan cancellation failed', error)) });
    } finally {
      await load(false);
      setBusy(false);
    }
  };

  if (gate !== 'ready' || !data || !view || !index) {
    if (gate === 'signedOut') return <PasswordSignIn />;
    return <RamadanGate gate={gate} onRetry={() => void load(true)} />;
  }

  const { settings } = data;
  const seasonYear = Number(settings.firstFastingDay.slice(0, 4));
  const monthPrefix = `${view.year}-${String(view.month + 1).padStart(2, '0')}`;
  const monthDays = ramadanDays(settings).filter((iso) => iso.startsWith(monthPrefix)).map(getDay);
  const monthEvents = data.events.filter((e) => e.date.startsWith(monthPrefix));
  // The picker goes no higher than the biggest slot anywhere this season.
  const maxGuests = Math.max(
    1,
    ...settings.defaultSlotGuests,
    ...data.days.flatMap((d) => d.slotGuests ?? [])
  );
  const longDate = (iso: string) =>
    formatIsoDate(iso, language, { weekday: 'short', month: 'short', day: 'numeric' });

  return (
    <section className="bg-parchment min-h-screen text-graphite pb-16">
      {/* Header band */}
      <div className="bg-gradient-to-b from-ramadan-navy to-ramadan-navy-deep text-white">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10 text-center">
          <div className="flex items-center justify-center gap-2 text-ramadan-gold">
            <Moon className="w-6 h-6" />
            <Star className="w-4 h-4" />
          </div>
          <h1 className="text-3xl sm:text-4xl font-serif font-bold mt-2">{t('ramadan.title')}</h1>
          <p className="text-sm sm:text-base text-white/80 mt-1">{t('ramadan.subtitle')}</p>
        </div>
      </div>

      {/* Season facts */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 -mt-4">
        <div className="bg-ramadan-gold-soft border border-ramadan-gold/50 rounded-2xl px-4 sm:px-6 py-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm shadow-sm">
          <span className="font-bold flex items-center gap-2">
            <CalendarDays className="w-4 h-4 text-ramadan-green" />
            {t('ramadan.season', { year: seasonYear })}
          </span>
          <span>
            <span className="text-charcoal">{t('ramadan.firstDay')}:</span>{' '}
            <strong className="text-ramadan-green">
              {longDate(settings.firstFastingDay)} ({t('ramadan.dayLabel', { n: 1 })})
            </strong>
          </span>
          <span>
            <span className="text-charcoal">{t('ramadan.lastDay')}:</span>{' '}
            <strong className="text-ramadan-green">
              {longDate(settings.lastFastingDay)} ({t('ramadan.dayLabel', { n: ramadanLength(settings) })})
            </strong>
          </span>
          <span>
            <span className="text-charcoal">{t('ramadan.eid')}:</span>{' '}
            <strong className="text-ramadan-navy">{longDate(settings.eidDate)}</strong>
          </span>
          <span className="text-xs text-charcoal italic flex items-center gap-1 basis-full lg:basis-auto lg:ml-auto">
            <Info className="w-3.5 h-3.5 shrink-0" />
            {t('ramadan.datesNote')}
          </span>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-2 sm:px-6 lg:px-8 mt-6 grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-8 space-y-6">
          {/* The three steps, in the order they happen. */}
          <div className="bg-white rounded-2xl border border-warm-taupe shadow-sm p-4 sm:p-5 grid gap-4 sm:grid-cols-3">
            <div className="sm:col-span-1">
              <div className="text-sm font-bold text-ramadan-green">{t('ramadan.steps.guests')}</div>
              <div className="mt-2">
                <GuestCountPicker value={guestCount} onChange={setGuestCount} max={maxGuests} />
              </div>
              <p className="text-xs text-charcoal mt-2">{t('ramadan.steps.guestsHint')}</p>
            </div>
            <div className="text-sm font-bold text-ramadan-navy sm:border-l sm:border-warm-taupe sm:pl-4 flex items-start gap-2">
              <CalendarDays className="w-4 h-4 mt-0.5 shrink-0" />
              {t('ramadan.steps.dates')}
            </div>
            <div className="text-sm text-charcoal sm:border-l sm:border-warm-taupe sm:pl-4 flex items-start gap-2">
              <Users className="w-4 h-4 mt-0.5 shrink-0 text-ramadan-mine" />
              {t('ramadan.steps.invite')}
            </div>
          </div>

          <RamadanMonth
            year={view.year}
            month={view.month}
            language={language}
            getDay={getDay}
            onPrev={() => shiftMonth(-1)}
            onNext={() => shiftMonth(1)}
            onSelect={openDay}
            holders={holders}
          />

          <Legend />

          {/* Ramadan Days, for the month on screen */}
          <div className="bg-white rounded-2xl border border-warm-taupe shadow-sm p-4 sm:p-6">
            <h2 className="text-lg font-serif font-bold flex items-center gap-2">
              <Moon className="w-5 h-5 text-ramadan-green" />
              {t('ramadan.daysHeading')}
            </h2>
            {monthDays.length === 0 ? (
              <p className="text-sm text-charcoal mt-3">{t('ramadan.daysEmpty')}</p>
            ) : (
              <ul className="mt-3 divide-y divide-warm-taupe">
                {monthDays.map((day) => {
                  const capacity = day.slots.reduce((sum, s) => sum + s.guests, 0);
                  const row = (
                    <>
                      <span className="w-16 shrink-0 font-bold text-ramadan-green">
                        {t('ramadan.dayLabel', { n: day.ramadanDay })}
                      </span>
                      <span className="w-32 shrink-0">
                        {formatIsoDate(day.iso, language, { weekday: 'short', month: 'long', day: 'numeric' })}
                      </span>
                      <span className="flex-1 min-w-0">
                        <StatusChip day={day} />
                      </span>
                      {day.status !== 'event' && day.status !== 'unavailable' && (
                        <span className="text-xs text-charcoal flex items-center gap-1 shrink-0">
                          <Users className="w-3.5 h-3.5" />
                          {day.slots.map((s) => s.guests).join(' + ')} = {capacity}
                        </span>
                      )}
                    </>
                  );
                  return (
                    <li key={day.iso}>
                      {day.selectable ? (
                        <button
                          type="button"
                          onClick={() => openDay(day)}
                          className="w-full flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1 py-2.5 text-sm text-left hover:bg-porcelain rounded-lg px-2 cursor-pointer"
                        >
                          {row}
                        </button>
                      ) : (
                        <div className="w-full flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1 py-2.5 text-sm px-2 text-charcoal">
                          {row}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        <aside className="lg:col-span-4 space-y-6">
          {/* Where a volunteer writes (or corrects) their own name and phone.
              The admin who made the login typed them first; this is what PAWTX
              sees next to every reservation. Opened by itself when empty. */}
          <MyDetails />

          {/* My reservations */}
          <div className="bg-white rounded-2xl border border-warm-taupe shadow-sm p-5">
            <h2 className="text-base font-serif font-bold flex items-center gap-2">
              <CheckCircle2 className="w-5 h-5 text-ramadan-mine" />
              {t('ramadan.myHeading')}
            </h2>
            {data.myReservations.length === 0 ? (
              <p className="text-sm text-charcoal mt-2">{t('ramadan.myEmpty')}</p>
            ) : (
              <ul className="mt-3 space-y-2">
                {data.myReservations.map((r) => {
                  const day = getDay(r.day);
                  return (
                    <li key={r.id}>
                      <button
                        type="button"
                        onClick={() => day.selectable && openDay(day)}
                        disabled={!day.selectable}
                        className="w-full text-left rounded-xl border border-ramadan-mine/40 bg-blue-50 px-3 py-2 text-sm enabled:cursor-pointer enabled:hover:border-ramadan-mine"
                      >
                        <div className="font-bold text-ramadan-mine">
                          {day.ramadanDay ? `${t('ramadan.dayLabel', { n: day.ramadanDay })} · ` : ''}
                          {formatIsoDate(r.day, language, { weekday: 'long', month: 'long', day: 'numeric' })}
                        </div>
                        <div className="text-xs text-charcoal">
                          {t('ramadan.slotLabel', { n: r.slot })} · {t('ramadan.guests', { count: r.guests })}
                          {canCancel(settings, r.day) ? '' : ` · ${t('ramadan.panel.cancelClosed')}`}
                        </div>
                        <div className="mt-1.5 text-xs">
                          <span className="font-bold text-graphite">{t('ramadan.inviteHeading')}: </span>
                          <span className="whitespace-pre-line">{r.inviteNote || t('ramadan.invitePending')}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* PAWTX events */}
          <div className="bg-white rounded-2xl border border-warm-taupe shadow-sm p-5">
            <h2 className="text-base font-serif font-bold">{t('ramadan.eventsHeading')}</h2>
            {monthEvents.length === 0 ? (
              <p className="text-sm text-charcoal mt-2">{t('ramadan.eventsEmpty')}</p>
            ) : (
              <ul className="mt-3 space-y-2">
                {monthEvents.map((event) => (
                  <li key={event.id} className="rounded-xl bg-porcelain px-3 py-2 text-sm flex gap-3">
                    <span className="w-2.5 h-2.5 rounded-full mt-1.5 shrink-0" style={{ backgroundColor: event.color }} />
                    <div className="min-w-0">
                      <div className="font-bold">
                        {formatIsoDate(event.date, language, { month: 'short', day: 'numeric' })} · {event.title}
                      </div>
                      {event.description && <p className="text-xs text-charcoal mt-0.5 whitespace-pre-line">{event.description}</p>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <ChangePassword />

          <button
            type="button"
            onClick={() => void logout()}
            className="w-full px-4 py-2.5 rounded-full border border-warm-taupe text-xs font-bold uppercase tracking-wider text-charcoal hover:bg-white flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            {t('ramadan.signOut')}
          </button>

          {/* Rules */}
          <div className="bg-ramadan-green-soft rounded-2xl border border-ramadan-green/25 p-5">
            <h2 className="text-base font-serif font-bold text-ramadan-green">{t('ramadan.rulesHeading')}</h2>
            <ul className="mt-2 space-y-1.5 text-sm list-disc pl-5">
              <li>{t('ramadan.rules.onePerDay')}</li>
              <li>{t('ramadan.rules.slotSize')}</li>
              <li>{t('ramadan.rules.eventDays')}</li>
              <li>{t('ramadan.rules.noGuestInfo')}</li>
            </ul>
          </div>
        </aside>
      </div>

      <RamadanDayPanel
        day={selectedDay}
        settings={settings}
        language={language}
        busy={busy}
        guestCount={guestCount}
        holders={selected ? holders?.get(selected) : undefined}
        onGuestCountChange={(n) => setGuestCount(Math.min(n, maxGuests))}
        message={message}
        onReserve={(slot) => void reserve(slot)}
        onCancel={(id) => void cancel(id)}
        onClose={() => {
          if (busy) return;
          setSelected(null);
          setMessage(null);
        }}
      />
    </section>
  );
};

const StatusChip: React.FC<{ day: DayInfo }> = ({ day }) => {
  const { t } = useTranslation();
  const styles: Record<string, string> = {
    available: 'bg-ramadan-green-soft text-ramadan-green',
    mine: 'bg-blue-100 text-ramadan-mine',
    full: 'bg-gray-200 text-gray-700',
    event: 'bg-violet-100 text-ramadan-event',
    unavailable: 'bg-gray-200 text-gray-600',
    past: 'bg-gray-100 text-gray-500',
    none: ''
  };
  const label =
    day.status === 'available'
      ? t('ramadan.slotsFree', { count: day.freeSlots })
      : day.status === 'event'
        ? day.events.map((e) => e.title).join(', ')
        : day.status === 'unavailable'
          ? day.note || t('ramadan.status.unavailable')
          : t(`ramadan.status.${day.status}`);
  return (
    <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-bold truncate max-w-full ${styles[day.status]}`}>
      {label}
    </span>
  );
};

const Legend: React.FC = () => {
  const { t } = useTranslation();
  const items: [string, string][] = [
    ['bg-ramadan-green-soft border border-ramadan-green/40', t('ramadan.legend.ramadan')],
    ['border-2 border-ramadan-green bg-white rounded-full', t('ramadan.legend.available')],
    ['bg-ramadan-mine rounded-full', t('ramadan.legend.mine')],
    ['bg-gray-200 border border-gray-300', t('ramadan.legend.full')],
    ['bg-ramadan-event', t('ramadan.legend.event')],
    ['bg-gray-100 border border-gray-200', t('ramadan.legend.unavailable')],
    ['bg-ramadan-gold-soft border border-ramadan-gold', t('ramadan.legend.eid')]
  ];
  return (
    <div className="bg-white rounded-2xl border border-warm-taupe px-4 py-3 flex flex-wrap gap-x-5 gap-y-2 text-xs">
      <span className="font-bold">{t('ramadan.legend.heading')}:</span>
      {items.map(([swatch, label]) => (
        <span key={label} className="flex items-center gap-1.5">
          <span className={`inline-block w-3.5 h-3.5 rounded ${swatch}`} />
          {label}
        </span>
      ))}
    </div>
  );
};

/**
 * Password sign-in, with the login and password an admin made for the
 * volunteer (Admin → Ramadan Calendar → Volunteer access). No email is sent;
 * the store's auth listener takes the session from here, and this page then
 * checks access like it would after any other sign-in.
 */
const PasswordSignIn: React.FC = () => {
  const { t } = useTranslation();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!login.trim() || !password || busy) return;
    setBusy(true);
    setError(null);
    const result = await signInWithPassword(login, password).catch(() => 'network' as const);
    setBusy(false);
    if (result === 'ok') return;
    setPassword('');
    setError(
      result === 'wrong'
        ? t('ramadan.signIn.wrong')
        : result === 'rate_limited'
          ? t('ramadan.signIn.rateLimited')
          : t('ramadan.signIn.error')
    );
  };

  return (
    <section className="py-16 bg-parchment min-h-[70vh] flex items-center justify-center text-graphite">
      <form onSubmit={submit} className="max-w-sm w-full mx-auto px-4 space-y-4">
        <div className="text-center space-y-3">
          <div className="w-14 h-14 bg-ramadan-navy text-ramadan-gold rounded-2xl flex items-center justify-center mx-auto">
            <Moon className="w-7 h-7" />
          </div>
          <h1 className="text-2xl font-serif font-bold">{t('ramadan.signIn.title')}</h1>
          <p className="text-sm text-charcoal">{t('ramadan.signIn.text')}</p>
        </div>
        <div>
          <label htmlFor="ramadan-login" className="pawtx-label">{t('ramadan.signIn.login')}</label>
          <input
            id="ramadan-login"
            className="pawtx-field"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            required
          />
        </div>
        <div>
          <label htmlFor="ramadan-password" className="pawtx-label">{t('ramadan.signIn.password')}</label>
          <input
            id="ramadan-password"
            type="password"
            className="pawtx-field"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </div>
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy}
          className="w-full bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-6 py-3 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer disabled:opacity-60 flex items-center justify-center gap-2"
        >
          <Lock className="w-3.5 h-3.5" />
          {busy ? t('ramadan.signIn.signingIn') : t('ramadan.signIn.submit')}
        </button>
        <p className="text-xs text-charcoal text-center">{t('ramadan.signIn.noAccount')}</p>
      </form>
    </section>
  );
};

const MyDetails: React.FC = () => {
  const { t } = useTranslation();
  const { volunteer, saveProfile, raw } = useAppStore();
  // Read from the row, not the view model: the view model falls back to the
  // login address when there is no name, which would hide that it is missing.
  const storedName = raw.profile?.full_name ?? '';
  const missing = !storedName.trim();
  const [open, setOpen] = useState(missing);
  const [name, setName] = useState(storedName);
  const [phone, setPhone] = useState(volunteer?.phone ?? '');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setName(storedName);
    setPhone(volunteer?.phone ?? '');
    if (!storedName.trim()) setOpen(true);
  }, [storedName, volunteer?.phone]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setNote({ ok: false, text: t('ramadan.details.needName') });
    setBusy(true);
    const result = await saveProfile({ fullName: name, phone });
    setBusy(false);
    setNote(result.ok ? { ok: true, text: t('ramadan.details.saved') } : { ok: false, text: t('ramadan.details.error') });
  };

  return (
    <div
      className={`rounded-2xl border shadow-sm p-5 ${
        missing ? 'bg-ramadan-gold-soft border-ramadan-gold' : 'bg-white border-warm-taupe'
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full text-left text-base font-serif font-bold flex items-center gap-2 cursor-pointer"
      >
        <UserRound className="w-5 h-5 text-ramadan-navy" />
        {t('ramadan.details.heading')}
      </button>
      {!open && !missing && (
        <p className="text-sm mt-1">
          {storedName}
          {volunteer?.phone ? ` · ${volunteer.phone}` : ''}
        </p>
      )}
      {open && (
        <form onSubmit={save} className="mt-3 space-y-3">
          <p className="text-xs text-charcoal">{missing ? t('ramadan.details.needName') : t('ramadan.details.hint')}</p>
          <div>
            <label htmlFor="ramadan-my-name" className="pawtx-label">{t('ramadan.details.name')}</label>
            <input id="ramadan-my-name" className="pawtx-field" autoComplete="name" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <label htmlFor="ramadan-my-phone" className="pawtx-label">{t('ramadan.details.phone')}</label>
            <input id="ramadan-my-phone" type="tel" className="pawtx-field" autoComplete="tel" maxLength={40} value={phone} onChange={(e) => setPhone(e.target.value)} />
          </div>
          {note && (
            <p role={note.ok ? 'status' : 'alert'} className={`text-sm ${note.ok ? 'text-ramadan-green' : 'text-red-700'}`}>
              {note.text}
            </p>
          )}
          <button
            type="submit"
            disabled={busy}
            className="bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-5 py-2 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer disabled:opacity-60"
          >
            {t('ramadan.details.save')}
          </button>
        </form>
      )}
    </div>
  );
};

const ChangePassword: React.FC = () => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (first.length < 8) return setNote({ ok: false, text: t('ramadan.password.tooShort') });
    if (first !== second) return setNote({ ok: false, text: t('ramadan.password.mismatch') });
    setBusy(true);
    try {
      await changeMyPassword(first);
      setFirst('');
      setSecond('');
      setNote({ ok: true, text: t('ramadan.password.saved') });
    } catch (error) {
      reportError('Password change failed', error);
      setNote({ ok: false, text: t('ramadan.password.error') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-warm-taupe shadow-sm p-5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full text-left text-base font-serif font-bold flex items-center gap-2 cursor-pointer"
      >
        <KeyRound className="w-5 h-5 text-ramadan-navy" />
        {t('ramadan.password.heading')}
      </button>
      {open && (
        <form onSubmit={save} className="mt-3 space-y-3">
          <div>
            <label htmlFor="ramadan-new-password" className="pawtx-label">{t('ramadan.password.new')}</label>
            <input id="ramadan-new-password" type="password" autoComplete="new-password" className="pawtx-field" value={first} onChange={(e) => setFirst(e.target.value)} />
          </div>
          <div>
            <label htmlFor="ramadan-repeat-password" className="pawtx-label">{t('ramadan.password.repeat')}</label>
            <input id="ramadan-repeat-password" type="password" autoComplete="new-password" className="pawtx-field" value={second} onChange={(e) => setSecond(e.target.value)} />
          </div>
          {note && (
            <p role={note.ok ? 'status' : 'alert'} className={`text-sm ${note.ok ? 'text-ramadan-green' : 'text-red-700'}`}>
              {note.text}
            </p>
          )}
          <button
            type="submit"
            disabled={busy}
            className="bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-5 py-2 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer disabled:opacity-60"
          >
            {t('ramadan.password.save')}
          </button>
        </form>
      )}
    </div>
  );
};

const RamadanGate: React.FC<{ gate: Gate; onRetry: () => void }> = ({ gate, onRetry }) => {
  const { t } = useTranslation();

  if (gate === 'checking' || gate === 'loading' || gate === 'ready') {
    return (
      <section className="py-20 bg-parchment min-h-[70vh] flex items-center justify-center">
        <p className="text-sm text-charcoal">{t('common.loading')}</p>
      </section>
    );
  }

  const content = {
    signedOut: { title: t('ramadan.gate.signInTitle'), text: t('ramadan.gate.signInText') },
    noAccess: { title: t('ramadan.gate.noAccessTitle'), text: t('ramadan.gate.noAccessText') },
    notReady: { title: t('ramadan.gate.notReadyTitle'), text: t('ramadan.gate.notReadyText') },
    error: { title: t('ramadan.title'), text: t('ramadan.gate.loadError') }
  }[gate];

  return (
    <section className="py-20 bg-parchment min-h-[70vh] flex items-center justify-center text-graphite">
      <div className="max-w-md w-full mx-auto px-4 text-center space-y-4">
        <div className="w-14 h-14 bg-ramadan-navy text-ramadan-gold rounded-2xl flex items-center justify-center mx-auto">
          {gate === 'signedOut' || gate === 'noAccess' ? <Lock className="w-7 h-7" /> : <Moon className="w-7 h-7" />}
        </div>
        <h1 className="text-2xl font-serif font-bold">{content.title}</h1>
        <p className="text-sm text-charcoal">{content.text}</p>
        {gate === 'error' && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-2 bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-6 py-2.5 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {t('ramadan.gate.retry')}
          </button>
        )}
      </div>
    </section>
  );
};

export default RamadanCalendarPage;
