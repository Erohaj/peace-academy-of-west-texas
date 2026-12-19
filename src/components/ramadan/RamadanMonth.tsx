import React from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, Moon, Star } from 'lucide-react';
import {
  DayInfo,
  formatIsoDate,
  formatMonthTitle,
  monthGrid,
  SlotHolders
} from '../../lib/ramadan';

interface RamadanMonthProps {
  year: number;
  month: number;
  language: 'en' | 'es';
  getDay: (iso: string) => DayInfo;
  onPrev: () => void;
  onNext: () => void;
  onSelect: (day: DayInfo) => void;
  /** Admins only: who holds which slot, shown on the squares. */
  holders?: SlotHolders;
}

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export const RamadanMonth: React.FC<RamadanMonthProps> = ({
  year,
  month,
  language,
  getDay,
  onPrev,
  onNext,
  onSelect,
  holders
}) => {
  const { t } = useTranslation();
  const weeks = monthGrid(year, month);

  return (
    <div className="bg-white rounded-2xl border border-warm-taupe overflow-hidden">
      <div className="px-3 sm:px-5 pt-4 pb-2 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onPrev}
          aria-label={t('ramadan.prevMonth')}
          className="w-10 h-10 rounded-full hover:bg-porcelain text-ramadan-navy flex items-center justify-center cursor-pointer"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>
        <h2 className="text-lg sm:text-xl font-serif font-bold text-ramadan-navy" aria-live="polite">
          {formatMonthTitle(year, month, language)}
        </h2>
        <button
          type="button"
          onClick={onNext}
          aria-label={t('ramadan.nextMonth')}
          className="w-10 h-10 rounded-full hover:bg-porcelain text-ramadan-navy flex items-center justify-center cursor-pointer"
        >
          <ChevronRight className="w-5 h-5" />
        </button>
      </div>

      <div role="grid" className="p-1.5 sm:p-3">
        <div role="row" className="grid grid-cols-7 gap-1 sm:gap-1.5 mb-1">
          {WEEKDAYS.map((key) => (
            <div
              role="columnheader"
              key={key}
              className="text-center text-[11px] sm:text-xs font-bold uppercase tracking-wider text-charcoal py-1"
            >
              {t(`ramadan.weekdays.${key}`)}
            </div>
          ))}
        </div>

        {weeks.map((week, wi) => (
          <div role="row" key={wi} className="grid grid-cols-7 gap-1 sm:gap-1.5 mb-1 sm:mb-1.5">
            {week.map((iso, di) => {
              if (!iso) return <div role="gridcell" key={di} className="min-h-[60px] sm:min-h-[84px]" />;
              const day = getDay(iso);
              return (
                <div role="gridcell" key={iso}>
                  <DayCell day={day} language={language} onSelect={onSelect} holders={holders?.get(iso)} />
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
};

const DayCell: React.FC<{
  day: DayInfo;
  language: 'en' | 'es';
  onSelect: (d: DayInfo) => void;
  holders?: Map<number, { name: string; guests: number }>;
}> = ({ day, language, onSelect, holders }) => {
  const { t } = useTranslation();
  const longLabel = formatIsoDate(day.iso, language, { weekday: 'long', month: 'long', day: 'numeric' });

  // What a screen reader hears for the square, since the visible text is
  // only a number and a few dots.
  const statusText =
    day.status === 'event'
      ? `${t('ramadan.status.event')}: ${day.events.map((e) => e.title).join(', ')}`
      : day.status === 'unavailable'
        ? `${t('ramadan.status.unavailable')}${day.note ? `: ${day.note}` : ''}`
        : day.status === 'full'
          ? t('ramadan.status.full')
          : day.status === 'mine'
            ? t('ramadan.status.mine')
            : day.status === 'past'
              ? t('ramadan.status.past')
              : day.status === 'available'
                ? t('ramadan.slotsFree', { count: day.freeSlots })
                : '';
  const ariaLabel = [
    day.ramadanDay ? t('ramadan.dayLabel', { n: day.ramadanDay }) : null,
    longLabel,
    day.isEid ? t('ramadan.eid') : null,
    day.isFirstNight ? t('ramadan.firstNight') : null,
    day.status !== 'unavailable' ? day.note : null,
    statusText
  ]
    .filter(Boolean)
    .join(', ');

  const muted = day.status === 'past' || day.status === 'unavailable';
  const slotDot = (state: string) =>
    state === 'mine' ? 'bg-ramadan-mine' : state === 'taken' ? 'bg-gray-300' : 'border border-ramadan-green bg-white';

  const content = (
    <>
      {/* The Ramadan day sits above the calendar date. */}
      <span className="h-3.5 sm:h-4 text-[9px] sm:text-[10px] font-bold uppercase tracking-wide leading-none text-ramadan-green">
        {day.ramadanDay !== null && (
          <>
            <span className="hidden sm:inline">{t('ramadan.dayLabel', { n: day.ramadanDay })}</span>
            <span className="sm:hidden">{day.ramadanDay}</span>
          </>
        )}
        {day.isEid && <Star className="w-3 h-3 text-ramadan-gold inline" aria-hidden="true" />}
        {day.isFirstNight && <Moon className="w-3 h-3 text-ramadan-gold inline" aria-hidden="true" />}
      </span>
      <span
        className={`text-base sm:text-lg font-semibold leading-tight ${
          day.isToday ? 'text-terracotta' : muted ? 'text-gray-400' : 'text-graphite'
        }`}
      >
        {day.dayOfMonth}
      </span>

      {day.status === 'event' &&
        day.events.slice(0, 1).map((event) => (
          <span key={event.id} className="mt-auto flex items-center gap-1 min-w-0">
            <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: event.color }} />
            <span className="hidden sm:block text-[10px] font-semibold text-ramadan-event truncate">{event.title}</span>
          </span>
        ))}

      {day.status === 'unavailable' && day.note && (
        <span className="mt-auto hidden sm:block text-[10px] text-gray-400 truncate">{day.note}</span>
      )}

      {/* A note on an open day, such as a school holiday: shown, not blocking. */}
      {day.status !== 'unavailable' && day.status !== 'event' && day.note && (
        <span className="mt-0.5 flex items-center gap-1 min-w-0" title={day.note}>
          <span className="w-1.5 h-1.5 rounded-full bg-ramadan-gold shrink-0" />
          <span className="hidden sm:block text-[10px] font-semibold text-ramadan-navy/80 truncate">{day.note}</span>
        </span>
      )}

      {day.ramadanDay !== null && day.status !== 'event' && day.status !== 'unavailable' && (
        <span className="mt-auto flex flex-col gap-0.5">
          {holders && (
            // Admins see who holds each slot, first name only to fit.
            <span className="hidden md:flex flex-col">
              {day.slots.map((s) =>
                holders.get(s.slot) ? (
                  <span key={s.slot} className="text-[10px] leading-tight text-ramadan-navy truncate">
                    {holders.get(s.slot)!.name.split(' ')[0]} ({holders.get(s.slot)!.guests})
                  </span>
                ) : null
              )}
            </span>
          )}
          <span className="flex gap-1 flex-wrap">
            {day.slots.map((s) => (
              <span key={s.slot} className={`w-2 h-2 rounded-full ${slotDot(s.state)}`} />
            ))}
          </span>
        </span>
      )}
    </>
  );

  const tone = day.isEid
    ? 'bg-ramadan-gold-soft'
    : day.status === 'available'
      ? 'bg-ramadan-green-soft/60 hover:bg-ramadan-green-soft'
      : day.status === 'mine'
        ? 'bg-blue-50'
        : day.status === 'event'
          ? 'bg-violet-50'
          : '';
  const base = `w-full min-h-[60px] sm:min-h-[84px] h-full rounded-lg sm:rounded-xl p-1.5 sm:p-2 flex flex-col text-left transition-colors ${tone} ${
    day.isToday ? 'ring-1 ring-terracotta/60' : ''
  }`;

  if (!day.selectable) {
    return (
      <div className={base} aria-label={ariaLabel} title={day.note ?? undefined}>
        {content}
      </div>
    );
  }

  return (
    <button type="button" onClick={() => onSelect(day)} className={`${base} cursor-pointer`} aria-label={ariaLabel}>
      {content}
    </button>
  );
};
