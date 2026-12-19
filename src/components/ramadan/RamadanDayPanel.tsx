import React from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Loader2, X } from 'lucide-react';
import { ModalShell } from '../ModalShell';
import { GuestCountPicker } from './GuestCountPicker';
import { canCancel, cancelDeadline, DayInfo, formatIsoDate, RamadanSettings, SlotHolder } from '../../lib/ramadan';

interface RamadanDayPanelProps {
  day: DayInfo | null;
  settings: RamadanSettings;
  language: 'en' | 'es';
  busy: boolean;
  /** How many guests the volunteer said they will invite (step 1). */
  guestCount: number;
  maxGuests: number;
  onGuestCountChange: (n: number) => void;
  /** The name (and phone) the reservation goes under, typed here. */
  name: string;
  phone: string;
  onDetailsChange: (name: string, phone: string) => void;
  /** Admins only: who holds each slot of this day. */
  holders?: Map<number, SlotHolder>;
  message: { kind: 'success' | 'error'; text: string } | null;
  onReserve: (slot: number) => void;
  onCancel: (reservationId: string) => void;
  onClose: () => void;
}

/**
 * One evening: who you are, how many guests, and a Reserve button on each
 * free slot. The buttons are offers, not checks — whatever the panel shows,
 * reserve_ramadan_slot() decides.
 */
export const RamadanDayPanel: React.FC<RamadanDayPanelProps> = ({
  day,
  settings,
  language,
  busy,
  guestCount,
  maxGuests,
  onGuestCountChange,
  name,
  phone,
  onDetailsChange,
  holders,
  message,
  onReserve,
  onCancel,
  onClose
}) => {
  const { t } = useTranslation();
  if (!day) return null;

  const headingId = 'ramadan-day-panel-title';
  const mine = day.myReservation;
  const deadline = mine ? cancelDeadline(settings, day.iso) : null;
  const cancellable = mine ? canCancel(settings, day.iso) : false;
  const deadlineLabel = deadline
    ? new Intl.DateTimeFormat(language === 'es' ? 'es-US' : 'en-US', {
        timeZone: 'America/Chicago',
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
      }).format(deadline)
    : '';

  return (
    <ModalShell
      isOpen
      onClose={onClose}
      labelledBy={headingId}
      closeOnBackdrop={!busy}
      // A bottom sheet on a phone, where the thumb is; a centred card on a computer.
      backdropClassName="items-end sm:items-center justify-center max-sm:p-0"
      panelClassName="w-full sm:max-w-md max-h-[88vh] overflow-y-auto max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0"
    >
      <div className="sm:hidden pt-2 flex justify-center" aria-hidden="true">
        <span className="w-10 h-1 rounded-full bg-warm-taupe" />
      </div>
      <div className="px-5 sm:px-6 pt-4 sm:pt-6 pb-2 relative">
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          aria-label={t('ramadan.panel.close')}
          className="absolute top-3 right-3 w-11 h-11 rounded-full hover:bg-porcelain flex items-center justify-center cursor-pointer disabled:opacity-50 text-charcoal"
        >
          <X className="w-5 h-5" />
        </button>
        {day.ramadanDay !== null && (
          <div className="text-xs font-bold uppercase tracking-wider text-ramadan-green">
            {t('ramadan.dayLabel', { n: day.ramadanDay })}
          </div>
        )}
        <h2 id={headingId} className="text-2xl font-serif font-bold text-ramadan-navy mt-1 pr-8">
          {formatIsoDate(day.iso, language, { weekday: 'long', month: 'long', day: 'numeric' })}
        </h2>
        {day.note && (
          <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-ramadan-gold-soft px-3 py-1 text-xs font-semibold text-ramadan-navy">
            <span className="w-1.5 h-1.5 rounded-full bg-ramadan-gold" />
            {day.note}
          </p>
        )}
      </div>

      <div className="px-5 sm:px-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 space-y-4">
        {message && (
          <div
            role={message.kind === 'error' ? 'alert' : 'status'}
            className={`rounded-xl px-4 py-3 text-sm flex gap-2 ${
              message.kind === 'success' ? 'bg-ramadan-green-soft text-ramadan-green' : 'bg-red-50 text-red-800'
            }`}
          >
            {message.kind === 'success' && <CheckCircle2 className="w-5 h-5 shrink-0" />}
            <span>{message.text}</span>
          </div>
        )}

        {mine ? (
          <div className="rounded-2xl bg-blue-50 p-4 space-y-2 text-sm">
            <div className="font-bold text-ramadan-mine">
              {t('ramadan.status.mine')} · {t('ramadan.slotLabel', { n: mine.slot })} · {t('ramadan.guests', { count: mine.guests })}
            </div>
            <div className="text-xs text-charcoal">{mine.volunteerName}</div>
            <div>
              <div className="text-xs font-bold text-graphite">{t('ramadan.inviteHeading')}</div>
              <p className="mt-0.5 whitespace-pre-line">
                {mine.inviteNote || <span className="italic text-charcoal">{t('ramadan.invitePending')}</span>}
              </p>
            </div>
            <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-charcoal">
                {cancellable ? t('ramadan.panel.cancelUntil', { when: deadlineLabel }) : t('ramadan.panel.cancelClosed')}
              </span>
              {cancellable && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onCancel(mine.id)}
                  className="min-h-11 px-2 text-sm font-bold text-red-700 hover:underline cursor-pointer disabled:opacity-60"
                >
                  {busy ? t('ramadan.panel.cancelling') : t('ramadan.panel.cancel')}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-bold">{t('ramadan.panel.guests')}</span>
              <GuestCountPicker value={guestCount} onChange={onGuestCountChange} max={maxGuests} disabled={busy} />
            </div>
            <input
              id="ramadan-name"
              aria-label={t('ramadan.details.name')}
              placeholder={t('ramadan.details.name')}
              className="pawtx-field max-sm:text-base max-sm:py-3"
              autoComplete="name"
              maxLength={120}
              value={name}
              disabled={busy}
              onChange={(e) => onDetailsChange(e.target.value, phone)}
            />
            <input
              id="ramadan-phone"
              type="tel"
              aria-label={t('ramadan.details.phone')}
              placeholder={t('ramadan.details.phone')}
              className="pawtx-field max-sm:text-base max-sm:py-3"
              autoComplete="tel"
              inputMode="tel"
              maxLength={40}
              value={phone}
              disabled={busy}
              onChange={(e) => onDetailsChange(name, e.target.value)}
            />
          </div>
        )}

        <ul className="divide-y divide-warm-taupe border-y border-warm-taupe">
          {day.slots.map((s) => {
            const holder = holders?.get(s.slot);
            return (
              <li key={s.slot} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <div className="text-sm font-bold">
                    {t('ramadan.slotLabel', { n: s.slot })}
                    <span className="font-normal text-charcoal"> · {t('ramadan.upTo', { count: s.guests })}</span>
                  </div>
                  {holder && (
                    <div className="text-xs text-ramadan-navy mt-0.5 truncate">
                      {holder.name} · {t('ramadan.guests', { count: holder.guests })}
                      {holder.phone ? ` · ${holder.phone}` : ''}
                    </div>
                  )}
                </div>
                {s.state === 'mine' ? (
                  <span className="text-xs font-bold text-ramadan-mine shrink-0">{t('ramadan.status.mine')}</span>
                ) : s.state === 'taken' ? (
                  <span className="text-xs font-bold text-gray-400 shrink-0">{t('ramadan.status.taken')}</span>
                ) : mine ? null : guestCount > s.guests ? (
                  <span className="text-xs text-charcoal shrink-0">{t('ramadan.tooSmall', { count: guestCount })}</span>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onReserve(s.slot)}
                    className="shrink-0 min-h-11 bg-ramadan-green hover:bg-ramadan-green/90 text-white text-sm font-bold px-5 py-2 rounded-full cursor-pointer disabled:opacity-60 flex items-center gap-1.5"
                  >
                    {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    {busy ? t('ramadan.panel.reserving') : t('ramadan.panel.reserve')}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </ModalShell>
  );
};
