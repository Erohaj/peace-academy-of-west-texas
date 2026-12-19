import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Lock, Moon, RefreshCw } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { reportError } from '../../lib/api/errors';
import {
  cancelRamadanReservation,
  claimRamadanReservations,
  currentRamadanUser,
  fetchAllRamadanReservations,
  fetchRamadanData,
  hasRamadanAccess,
  reserveRamadanSlot,
  unlockRamadanCalendar
} from '../../lib/api/ramadan';
import {
  canCancel,
  DayInfo,
  dayInfo,
  formatIsoDate,
  indexRamadanData,
  monthOf,
  RamadanData,
  ramadanDays,
  SlotHolders,
  todayIso
} from '../../lib/ramadan';
import type { ActionError } from '../../types';
import { RamadanMonth } from './RamadanMonth';
import { RamadanDayPanel } from './RamadanDayPanel';
import { GuestCountPicker } from './GuestCountPicker';
import { Crescent, Lantern, NightSky } from './RamadanNight';
import { RamadanDayList } from './RamadanDayList';

type Gate = 'checking' | 'locked' | 'loading' | 'notReady' | 'error' | 'ready';

/** Where this browser keeps the name and phone the volunteer typed last. */
const DETAILS_KEY = 'pawtx.ramadan.details';

function readSavedDetails(): { name: string; phone: string } {
  try {
    const saved = JSON.parse(window.localStorage.getItem(DETAILS_KEY) ?? '{}');
    return {
      name: typeof saved.name === 'string' ? saved.name : '',
      phone: typeof saved.phone === 'string' ? saved.phone : ''
    };
  } catch {
    return { name: '', phone: '' };
  }
}

function saveDetails(name: string, phone: string) {
  try {
    window.localStorage.setItem(DETAILS_KEY, JSON.stringify({ name, phone }));
  } catch {
    // Private browsing: the volunteer types it again next time.
  }
}

/**
 * The Ramadan volunteer calendar (#ramadan).
 *
 * Everyone gets the same link and the same password. Entering it signs this
 * browser in anonymously (an identity with no email or password of its own)
 * and records it as let in; from then on the browser is "a volunteer", and the
 * name typed at each reservation says who. Admins, signed in as themselves,
 * get in without the password.
 *
 * The gate below is a courtesy: what keeps the calendar private is RLS, which
 * returns nothing to a browser that has not been let in, and
 * reserve_ramadan_slot(), which checks again on every call.
 */
export const RamadanCalendarPage: React.FC = () => {
  const { t } = useTranslation();
  const { volunteer, authStatus, language } = useAppStore();

  const [gate, setGate] = useState<Gate>('checking');
  const [userId, setUserId] = useState<string | null>(null);
  const [unlockCount, setUnlockCount] = useState(0);
  const [data, setData] = useState<RamadanData | null>(null);
  const [view, setView] = useState<{ year: number; month: number } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Step 1: how many guests the volunteer will invite. Carried into every
  // reservation they make until they change it.
  const [guestCount, setGuestCount] = useState(5);
  // Typed at the first reservation, remembered by this browser for the next.
  const [details, setDetails] = useState(readSavedDetails);
  // Admins see who holds each slot. RLS gives other people's reservations to
  // admins alone, so a volunteer's browser never has the names to show.
  const [holders, setHolders] = useState<SlotHolders | undefined>(undefined);
  const isAdmin = volunteer?.role === 'admin';
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  // "Booked on another phone?": the same name and phone bring the bookings here.
  // A phone opens on the month, like a computer; the list of evenings is one
  // tap away for anyone who finds the small squares hard to hit.
  const [phoneView, setPhoneView] = useState<'list' | 'month'>('month');
  const [findOpen, setFindOpen] = useState(false);
  const [findBusy, setFindBusy] = useState(false);
  const [findNote, setFindNote] = useState<{ ok: boolean; text: string } | null>(null);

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
            day.set(r.slot, { name: r.volunteerName, phone: r.volunteerPhone, guests: r.guests });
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

  // Who is this browser, and is it let in? Asked again after the password is
  // entered (unlockCount) and whenever the site's own sign-in changes.
  useEffect(() => {
    if (authStatus !== 'ready') return;
    let cancelled = false;
    setGate('checking');
    (async () => {
      const user = await currentRamadanUser();
      if (cancelled) return;
      if (!user) {
        setUserId(null);
        setGate('locked');
        return;
      }
      const allowed = await hasRamadanAccess();
      if (cancelled) return;
      setUserId(user.id);
      setGate(allowed ? 'loading' : 'locked');
    })().catch((error) => {
      if (cancelled) return;
      reportError('Ramadan access check failed', error);
      setGate('error');
    });
    return () => {
      cancelled = true;
    };
  }, [authStatus, volunteer?.id, unlockCount]);

  useEffect(() => {
    if (gate === 'loading' && userId) void load(true);
    // load is left out on purpose: it changes with isAdmin, and the effect
    // only has to fire on the way into 'loading'.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gate, userId]);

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
    const name = details.name.trim();
    if (name.length < 2) {
      setMessage({ kind: 'error', text: t('ramadan.details.needName') });
      return;
    }
    if (details.phone.replace(/\D/g, '').length < 7) {
      setMessage({ kind: 'error', text: t('ramadan.details.needPhone') });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const reservation = await reserveRamadanSlot(selected, slot, guestCount, name, details.phone);
      saveDetails(name, details.phone.trim());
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

  const findMine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (findBusy) return;
    const name = details.name.trim();
    if (name.length < 2 || details.phone.replace(/\D/g, '').length < 7) {
      setFindNote({ ok: false, text: t('ramadan.find.needBoth') });
      return;
    }
    setFindBusy(true);
    setFindNote(null);
    try {
      const found = await claimRamadanReservations(name, details.phone);
      saveDetails(name, details.phone.trim());
      setFindNote(
        found > 0 ? { ok: true, text: t('ramadan.find.found', { count: found }) } : { ok: false, text: t('ramadan.find.none') }
      );
      if (found > 0) setFindOpen(false);
      await load(false);
    } catch (error) {
      setFindNote({ ok: false, text: errorText(reportError('Ramadan find-my-bookings failed', error)) });
    } finally {
      setFindBusy(false);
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
    if (gate === 'locked') return <SharedPasswordForm onUnlocked={() => setUnlockCount((n) => n + 1)} />;
    return <RamadanGate gate={gate} onRetry={() => void load(true)} />;
  }

  const { settings } = data;
  const monthPrefix = `${view.year}-${String(view.month + 1).padStart(2, '0')}`;
  const monthEvents = data.events.filter((e) => e.date.startsWith(monthPrefix));
  // The picker goes no higher than the biggest slot anywhere this season.
  const maxGuests = Math.max(
    1,
    ...settings.defaultSlotGuests,
    ...data.days.flatMap((d) => d.slotGuests ?? [])
  );
  const shortDate = (iso: string) => formatIsoDate(iso, language, { month: 'short', day: 'numeric' });

  return (
    <section className="bg-parchment min-h-screen text-graphite pb-16">
      <NightSky className="pb-14">
        <Lantern className="absolute left-[8%] top-0 w-4 hidden sm:block" drop={22} />
        <Lantern className="absolute left-[16%] top-0 w-4 opacity-80" drop={44} />
        <Lantern className="absolute right-[12%] top-0 w-5" drop={30} />
        <header className="max-w-3xl mx-auto px-4 pt-8 sm:pt-12 pb-4 text-center">
          <Crescent className="w-10 h-10 mx-auto" />
          <p className="mt-3 text-xs font-semibold uppercase tracking-[0.3em] text-ramadan-gold">{t('ramadan.greeting')}</p>
          <h1 className="text-2xl sm:text-4xl font-serif font-bold mt-2">{t('ramadan.title')}</h1>
          <p className="text-sm text-white/70 mt-2">
            {shortDate(settings.firstFastingDay)} – {shortDate(settings.lastFastingDay)}
            <span className="mx-2 text-ramadan-gold">·</span>
            {t('ramadan.eid')} {shortDate(settings.eidDate)}
          </p>
        </header>
      </NightSky>

      <div className="max-w-3xl mx-auto px-3 sm:px-4 space-y-5 -mt-10 relative">
        {/* Step 1, then step 2 is the calendar itself. */}
        <div className="bg-white rounded-2xl border border-warm-taupe shadow-sm px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-bold">{t('ramadan.steps.guests')}</div>
            <div className="text-xs text-charcoal">
              <span className="sm:hidden">{t('ramadan.steps.datesPhone')}</span>
              <span className="hidden sm:inline">{t('ramadan.steps.dates')}</span>
            </div>
          </div>
          <GuestCountPicker value={guestCount} onChange={setGuestCount} max={maxGuests} />
        </div>

        <div className="sm:hidden flex justify-center">
          <div role="tablist" aria-label={t('ramadan.viewLabel')} className="inline-flex rounded-full bg-white border border-warm-taupe p-1">
            {(['month', 'list'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={phoneView === mode}
                onClick={() => setPhoneView(mode)}
                className={`px-5 py-2 rounded-full text-sm font-semibold cursor-pointer ${
                  phoneView === mode ? 'bg-ramadan-navy text-white' : 'text-charcoal'
                }`}
              >
                {t(`ramadan.view.${mode}`)}
              </button>
            ))}
          </div>
        </div>

        <div className={phoneView === 'list' ? 'sm:hidden' : 'hidden'}>
          <RamadanDayList days={ramadanDays(settings).map(getDay)} language={language} onSelect={openDay} />
        </div>

        <div className={phoneView === 'month' ? '' : 'hidden sm:block'}>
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
        </div>

        <div className={phoneView === 'month' ? '' : 'hidden sm:block'}>
          <Legend />
        </div>

        {data.myReservations.length > 0 && (
          <div>
            <h2 className="text-sm font-bold uppercase tracking-wider text-charcoal mb-2 px-1">{t('ramadan.myHeading')}</h2>
            <ul className="space-y-2">
              {data.myReservations.map((r) => {
                const day = getDay(r.day);
                return (
                  <li key={r.id}>
                    <button
                      type="button"
                      onClick={() => day.selectable && openDay(day)}
                      disabled={!day.selectable}
                      className="w-full text-left rounded-2xl bg-white border border-warm-taupe px-4 py-3 text-sm enabled:cursor-pointer enabled:hover:border-ramadan-mine"
                    >
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="font-bold text-ramadan-mine">
                          {formatIsoDate(r.day, language, { weekday: 'short', month: 'short', day: 'numeric' })}
                        </span>
                        <span className="text-xs text-charcoal shrink-0">
                          {t('ramadan.slotLabel', { n: r.slot })} · {t('ramadan.guests', { count: r.guests })}
                        </span>
                      </div>
                      <div className="text-xs text-charcoal mt-0.5">{r.volunteerName}</div>
                      <div className="mt-2 text-sm whitespace-pre-line">
                        {r.inviteNote ? (
                          r.inviteNote
                        ) : (
                          <span className="text-charcoal italic">{t('ramadan.invitePending')}</span>
                        )}
                      </div>
                      {!canCancel(settings, r.day) && (
                        <div className="text-xs text-charcoal mt-1">{t('ramadan.panel.cancelClosed')}</div>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <div className="text-center">
          {!findOpen ? (
            <button
              type="button"
              onClick={() => {
                setFindOpen(true);
                setFindNote(null);
              }}
              className="text-sm text-ramadan-navy underline underline-offset-4 decoration-ramadan-gold/60 hover:decoration-ramadan-gold cursor-pointer"
            >
              {t('ramadan.find.open')}
            </button>
          ) : (
            <form onSubmit={findMine} className="bg-white rounded-2xl border border-warm-taupe px-4 py-4 space-y-3 text-left">
              <div>
                <div className="text-sm font-bold">{t('ramadan.find.title')}</div>
                <div className="text-xs text-charcoal">{t('ramadan.find.hint')}</div>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  aria-label={t('ramadan.details.name')}
                  placeholder={t('ramadan.details.name')}
                  className="pawtx-field max-sm:text-base"
                  autoComplete="name"
                  maxLength={120}
                  value={details.name}
                  onChange={(e) => setDetails({ ...details, name: e.target.value })}
                />
                <input
                  type="tel"
                  inputMode="tel"
                  aria-label={t('ramadan.details.phone')}
                  placeholder={t('ramadan.details.phone')}
                  className="pawtx-field max-sm:text-base"
                  autoComplete="tel"
                  maxLength={40}
                  value={details.phone}
                  onChange={(e) => setDetails({ ...details, phone: e.target.value })}
                />
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="submit"
                  disabled={findBusy}
                  className="bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-5 py-2 rounded-full text-sm font-semibold cursor-pointer disabled:opacity-60"
                >
                  {findBusy ? t('ramadan.find.finding') : t('ramadan.find.submit')}
                </button>
                <button type="button" onClick={() => setFindOpen(false)} className="text-sm text-charcoal hover:underline cursor-pointer">
                  {t('ramadan.panel.close')}
                </button>
              </div>
            </form>
          )}
          {findNote && (
            <p role={findNote.ok ? 'status' : 'alert'} className={`mt-2 text-sm ${findNote.ok ? 'text-ramadan-green' : 'text-red-700'}`}>
              {findNote.text}
            </p>
          )}
        </div>

        {monthEvents.length > 0 && (
          <div>
            <h2 className="text-sm font-bold uppercase tracking-wider text-charcoal mb-2 px-1">{t('ramadan.eventsHeading')}</h2>
            <ul className="space-y-2">
              {monthEvents.map((event) => (
                <li key={event.id} className="rounded-2xl bg-white border border-warm-taupe px-4 py-3 text-sm flex gap-3">
                  <span className="w-2 h-2 rounded-full mt-1.5 shrink-0" style={{ backgroundColor: event.color }} />
                  <div className="min-w-0">
                    <div className="font-bold">
                      {shortDate(event.date)} · {event.title}
                    </div>
                    {event.description && <p className="text-xs text-charcoal mt-0.5 whitespace-pre-line">{event.description}</p>}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <RamadanDayPanel
        day={selectedDay}
        settings={settings}
        language={language}
        busy={busy}
        guestCount={guestCount}
        maxGuests={maxGuests}
        name={details.name}
        phone={details.phone}
        onDetailsChange={(name, phone) => setDetails({ name, phone })}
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

const Legend: React.FC = () => {
  const { t } = useTranslation();
  const items: [string, string][] = [
    ['border border-ramadan-green bg-ramadan-green-soft', t('ramadan.legend.available')],
    ['bg-ramadan-mine', t('ramadan.legend.mine')],
    ['bg-gray-300', t('ramadan.legend.full')],
    ['bg-ramadan-event', t('ramadan.legend.event')],
    ['bg-ramadan-gold', t('ramadan.legend.holiday')]
  ];
  return (
    <div className="flex flex-wrap justify-center gap-x-5 gap-y-1.5 text-xs text-charcoal">
      {items.map(([swatch, label]) => (
        <span key={label} className="flex items-center gap-1.5">
          <span className={`inline-block w-2.5 h-2.5 rounded-full ${swatch}`} />
          {label}
        </span>
      ))}
    </div>
  );
};

/**
 * The one password everyone got with the link. Entering it lets this browser
 * in for the season, or until an admin changes the password.
 */
const SharedPasswordForm: React.FC<{ onUnlocked: () => void }> = ({ onUnlocked }) => {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    const result = await unlockRamadanCalendar(password);
    setBusy(false);
    if (result === 'ok') return onUnlocked();
    setPassword('');
    setError(
      result === 'wrong'
        ? t('ramadan.unlock.wrong')
        : result === 'rate_limited'
          ? t('ramadan.unlock.rateLimited')
          : result === 'not_open'
            ? t('ramadan.unlock.notOpen')
            : t('ramadan.unlock.error')
    );
  };

  return (
    <NightSky className="min-h-[80vh] flex items-center justify-center py-16">
      <Lantern className="absolute left-[10%] top-0 w-5" drop={40} />
      <Lantern className="absolute right-[14%] top-0 w-4 opacity-80" drop={70} />
      <form onSubmit={submit} className="max-w-sm w-full mx-auto px-4 space-y-4">
        <div className="text-center space-y-3">
          <Crescent className="w-10 h-10 mx-auto" />
          <p className="text-xs font-semibold uppercase tracking-[0.3em] text-ramadan-gold">{t('ramadan.greeting')}</p>
          <h1 className="text-2xl font-serif font-bold">{t('ramadan.unlock.title')}</h1>
          <p className="text-sm text-white/70">{t('ramadan.unlock.text')}</p>
        </div>
        <div className="bg-white text-graphite rounded-2xl p-4 space-y-3 shadow-lg">
        <div>
          <label htmlFor="ramadan-password" className="pawtx-label">{t('ramadan.unlock.password')}</label>
          <input
            id="ramadan-password"
            type="password"
            className="pawtx-field max-sm:text-base"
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
          className="w-full bg-ramadan-navy hover:bg-ramadan-navy-deep text-white px-6 py-3 rounded-full text-sm font-semibold cursor-pointer disabled:opacity-60 flex items-center justify-center gap-2"
        >
          <Lock className="w-3.5 h-3.5" />
          {busy ? t('ramadan.unlock.opening') : t('ramadan.unlock.submit')}
        </button>
        </div>
        <p className="text-xs text-white/60 text-center">{t('ramadan.unlock.remembered')}</p>
      </form>
    </NightSky>
  );
};

const RamadanGate: React.FC<{ gate: Gate; onRetry: () => void }> = ({ gate, onRetry }) => {
  const { t } = useTranslation();

  if (gate === 'checking' || gate === 'loading' || gate === 'ready' || gate === 'locked') {
    return (
      <section className="py-20 bg-parchment min-h-[70vh] flex items-center justify-center">
        <p className="text-sm text-charcoal">{t('common.loading')}</p>
      </section>
    );
  }

  const content = {
    notReady: { title: t('ramadan.gate.notReadyTitle'), text: t('ramadan.gate.notReadyText') },
    error: { title: t('ramadan.title'), text: t('ramadan.gate.loadError') }
  }[gate];

  return (
    <section className="py-20 bg-parchment min-h-[70vh] flex items-center justify-center text-graphite">
      <div className="max-w-md w-full mx-auto px-4 text-center space-y-4">
        <Moon className="w-7 h-7 text-ramadan-gold mx-auto" aria-hidden="true" />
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
