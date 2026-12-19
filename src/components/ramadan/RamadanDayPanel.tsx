import React from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Loader2, UserCheck, Users, X } from 'lucide-react';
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
  onGuestCountChange: (n: number) => void;
  /** Admins only: who holds each slot of this day. */
  holders?: Map<number, SlotHolder>;
  message: { kind: 'success' | 'error'; text: string } | null;
  onReserve: (slot: number) => void;
  onCancel: (reservationId: string) => void;
  onClose: () => void;
}

/**
 * One evening: its slots, how many guests each is for, and what this
 * volunteer can do about it. The buttons are offers, not checks — whatever
 * the panel shows, reserve_ramadan_slot() decides.
 */
export const RamadanDayPanel: React.FC<RamadanDayPanelProps> = ({
  day,
  settings,
  language,
  busy,
  guestCount,
  onGuestCountChange,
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
        weekday: 'long',
        month: 'long',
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
      panelClassName="max-w-md w-full max-h-[90vh] overflow-y-auto"
    >
      <div className="bg-ramadan-navy text-white rounded-t-[28px] px-6 pt-5 pb-4 relative">
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          aria-label={t('ramadan.panel.close')}
          className="absolute top-4 right-4 w-9 h-9 rounded-full hover:bg-white/10 flex items-center justify-center cursor-pointer disabled:opacity-50"
        >
          <X className="w-5 h-5" />
        </button>
        {day.ramadanDay !== null && (
          <span className="inline-block rounded-full bg-ramadan-gold text-ramadan-navy text-xs font-bold px-3 py-1">
            {t('ramadan.dayLabel', { n: day.ramadanDay })}
          </span>
        )}
        <h2 id={headingId} className="text-xl font-serif font-bold mt-2 pr-8">
          {formatIsoDate(day.iso, language, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
        </h2>
        <p className="text-xs text-white/70 mt-1">{t('ramadan.slotsFree', { count: day.freeSlots })}</p>
      </div>

      <div className="p-6 space-y-4">
        {message && (
          <div
            role={message.kind === 'error' ? 'alert' : 'status'}
            className={`rounded-xl px-4 py-3 text-sm flex gap-2 ${
              message.kind === 'success'
                ? 'bg-ramadan-green-soft text-ramadan-green border border-ramadan-green/30'
                : 'bg-red-50 text-red-800 border border-red-200'
            }`}
          >
            {message.kind === 'success' && <CheckCircle2 className="w-5 h-5 shrink-0" />}
            <span>{message.text}</span>
          </div>
        )}

        {!mine && (
          <div className="rounded-xl bg-porcelain border border-warm-taupe p-3">
            <div className="text-xs font-bold text-charcoal mb-2">{t('ramadan.steps.guests')}</div>
            <GuestCountPicker value={guestCount} onChange={onGuestCountChange} disabled={busy} />
          </div>
        )}

        <h3 className="text-xs font-bold uppercase tracking-wider text-charcoal">{t('ramadan.panel.slotsHeading')}</h3>
        <ul className="space-y-2">
          {day.slots.map((s) => (
            <li
              key={s.slot}
              className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 ${
                s.state === 'mine'
                  ? 'border-ramadan-mine bg-blue-50'
                  : s.state === 'taken'
                    ? 'border-gray-200 bg-gray-50'
                    : 'border-ramadan-green/30 bg-ramadan-green-soft'
              }`}
            >
              <div>
                <div className="font-bold text-sm text-graphite">{t('ramadan.slotLabel', { n: s.slot })}</div>
                {holders?.get(s.slot) && (
                  <div className="text-xs font-bold text-ramadan-navy mt-0.5">
                    {holders.get(s.slot)!.name}
                    <span className="font-normal text-charcoal"> · {holders.get(s.slot)!.login}</span>
                  </div>
                )}
                <div className="text-xs text-charcoal flex items-center gap-1 mt-0.5">
                  <Users className="w-3.5 h-3.5" />
                  {s.state === 'mine' && mine
                    ? t('ramadan.guests', { count: mine.guests })
                    : holders?.get(s.slot)
                      ? `${t('ramadan.guests', { count: holders.get(s.slot)!.guests })} / ${s.guests}`
                      : t('ramadan.upTo', { count: s.guests })}
                </div>
              </div>
              {s.state === 'mine' ? (
                <span className="flex items-center gap-1 text-xs font-bold text-ramadan-mine">
                  <UserCheck className="w-4 h-4" />
                  {t('ramadan.status.mine')}
                </span>
              ) : s.state === 'taken' ? (
                <span className="text-xs font-bold text-gray-500">{t('ramadan.status.taken')}</span>
              ) : mine ? null : guestCount > s.guests ? (
                <span className="text-xs font-semibold text-charcoal text-right">
                  {t('ramadan.tooSmall', { count: guestCount })}
                </span>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onReserve(s.slot)}
                  className="bg-ramadan-green hover:bg-ramadan-green/90 text-white text-xs font-bold uppercase tracking-wider px-4 py-2 rounded-full cursor-pointer disabled:opacity-60 flex items-center gap-1.5"
                >
                  {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {busy ? t('ramadan.panel.reserving') : t('ramadan.panel.reserve')}
                </button>
              )}
            </li>
          ))}
        </ul>

        {mine && (
          <div className="rounded-xl bg-porcelain border border-warm-taupe p-4 space-y-3">
            <p className="text-xs text-charcoal">
              {cancellable ? t('ramadan.panel.cancelUntil', { when: deadlineLabel }) : t('ramadan.panel.cancelClosed')}
            </p>
            {cancellable && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onCancel(mine.id)}
                className="text-xs font-bold uppercase tracking-wider text-red-700 border border-red-300 hover:bg-red-50 px-4 py-2 rounded-full cursor-pointer disabled:opacity-60"
              >
                {busy ? t('ramadan.panel.cancelling') : t('ramadan.panel.cancel')}
              </button>
            )}
          </div>
        )}

        {mine && (
          <div className="rounded-xl border border-ramadan-mine/30 bg-blue-50 p-4 text-sm">
            <div className="font-bold text-ramadan-mine">{t('ramadan.inviteHeading')}</div>
            <p className="mt-1 whitespace-pre-line">{mine.inviteNote || t('ramadan.invitePending')}</p>
          </div>
        )}

        <p className="text-xs text-charcoal">{t('ramadan.rules.noGuestInfo')}</p>
      </div>
    </ModalShell>
  );
};
