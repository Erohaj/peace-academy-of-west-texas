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

/**
 * Square colours, one per status. The Ramadan green is the base of every
 * fasting day; the others say why a fasting day is not simply open.
 */
function cellClass(day: DayInfo): string {
  if (day.isEid) return 'bg-ramadan-gold-soft border-ramadan-gold/60';
  switch (day.status) {
    case 'event':
      return 'bg-violet-50 border-violet-200';
    case 'unavailable':
    case 'past':
      return 'bg-gray-100 border-gray-200 text-gray-500';
    case 'full':
      return 'bg-gray-100 border-gray-300';
    case 'mine':
      return 'bg-blue-50 border-ramadan-mine/50';
    case 'available':
      return 'bg-ramadan-green-soft border-ramadan-green/25 hover:border-ramadan-green hover:shadow-md';
    default:
      return day.isFirstNight ? 'bg-ramadan-navy/5 border-warm-taupe' : 'bg-white border-warm-taupe';
  }
}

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
    <div className="bg-white rounded-2xl border border-warm-taupe shadow-sm overflow-hidden">
      <div className="bg-ramadan-navy text-white px-3 sm:px-5 py-3 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onPrev}
          aria-label={t('ramadan.prevMonth')}
          className="w-10 h-10 rounded-full border border-white/30 hover:bg-white/10 flex items-center justify-center cursor-pointer"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>
        <h2 className="text-lg sm:text-2xl font-serif font-bold" aria-live="polite">
          {formatMonthTitle(year, month, language)}
        </h2>
        <button
          type="button"
          onClick={onNext}
          aria-label={t('ramadan.nextMonth')}
          className="w-10 h-10 rounded-full border border-white/30 hover:bg-white/10 flex items-center justify-center cursor-pointer"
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
              if (!iso) return <div role="gridcell" key={di} className="min-h-[72px] sm:min-h-[118px]" />;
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
  const dateLabel = formatIsoDate(day.iso, language, { month: 'short', day: 'numeric' });
  const longLabel = formatIsoDate(day.iso, language, { weekday: 'long', month: 'long', day: 'numeric' });

  // What a screen reader hears for the square, since the visible text is
  // split into small pieces.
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
    statusText
  ]
    .filter(Boolean)
    .join(', ');

  const content = (
    <>
      {/* Ramadan day above the calendar date, as asked: "Day 1", then "Feb 8". */}
      {day.ramadanDay !== null ? (
        <span className="inline-flex self-start items-center rounded-full bg-ramadan-green text-white text-[9px] sm:text-[11px] font-bold px-1.5 sm:px-2 py-0.5 leading-tight">
          <span className="hidden sm:inline">{t('ramadan.dayLabel', { n: day.ramadanDay })}</span>
          <span className="sm:hidden">{day.ramadanDay}</span>
        </span>
      ) : (
        <span className="h-[15px] sm:h-[19px]" aria-hidden="true" />
      )}
      <span
        className={`mt-0.5 font-bold leading-tight ${day.isToday ? 'text-terracotta' : 'text-graphite'} ${
          day.status === 'past' || day.status === 'unavailable' ? 'text-gray-500' : ''
        }`}
      >
        <span className="hidden sm:inline text-sm">{dateLabel}</span>
        <span className="sm:hidden text-sm">{day.dayOfMonth}</span>
      </span>

      {day.isFirstNight && (
        <span className="mt-1 flex items-center gap-1 text-[10px] sm:text-xs font-semibold text-ramadan-navy">
          <Moon className="w-3 h-3 text-ramadan-gold shrink-0" />
          <span className="hidden sm:inline">{t('ramadan.firstNight')}</span>
        </span>
      )}

      {day.isEid && (
        <span className="mt-1 flex items-center gap-1 text-[10px] sm:text-xs font-bold text-ramadan-navy">
          <Star className="w-3 h-3 text-ramadan-gold shrink-0" />
          <span className="hidden sm:inline">{t('ramadan.eid')}</span>
        </span>
      )}

      {day.status === 'event' &&
        day.events.map((event) => (
          <span
            key={event.id}
            className="mt-1 rounded-md px-1 sm:px-1.5 py-0.5 text-[9px] sm:text-[11px] font-bold text-white leading-tight line-clamp-2"
            style={{ backgroundColor: event.color }}
          >
            {event.title}
          </span>
        ))}

      {day.status === 'unavailable' && (
        <span className="mt-1 text-[9px] sm:text-[11px] font-semibold text-gray-600 leading-tight line-clamp-2">
          {day.note || t('ramadan.status.unavailable')}
        </span>
      )}

      {day.ramadanDay !== null && day.status !== 'event' && day.status !== 'unavailable' && (
        <>
          {/* Slot lines on wide screens, dots on a phone. */}
          <span className="hidden md:flex flex-col gap-0.5 mt-1">
            {day.slots.slice(0, 3).map((s) => (
              <span
                key={s.slot}
                className={`flex items-center gap-1 text-[10px] leading-tight ${
                  s.state === 'mine'
                    ? 'text-ramadan-mine font-bold'
                    : s.state === 'taken'
                      ? holders?.get(s.slot)
                        ? 'text-gray-700'
                        : 'text-gray-400 line-through'
                      : 'text-ramadan-green'
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    s.state === 'mine'
                      ? 'bg-ramadan-mine'
                      : s.state === 'taken'
                        ? 'bg-gray-400'
                        : 'border border-ramadan-green'
                  }`}
                />
                {holders?.get(s.slot) ? (
                  // An admin sees who holds it, first name only to fit.
                  <span className="truncate">
                    {s.slot}: {holders.get(s.slot)!.name.split(' ')[0]} ({holders.get(s.slot)!.guests})
                  </span>
                ) : (
                  <>
                    {t('ramadan.slotLabel', { n: s.slot })} · {s.guests}
                  </>
                )}
              </span>
            ))}
            {day.slots.length > 3 && <span className="text-[10px] text-charcoal">+{day.slots.length - 3}</span>}
          </span>
          <span className="md:hidden flex gap-0.5 mt-1 flex-wrap">
            {day.slots.map((s) => (
              <span
                key={s.slot}
                className={`w-2 h-2 rounded-full ${
                  s.state === 'mine' ? 'bg-ramadan-mine' : s.state === 'taken' ? 'bg-gray-400' : 'border border-ramadan-green'
                }`}
              />
            ))}
          </span>
          {day.status === 'full' && (
            <span className="mt-auto pt-1 text-[9px] sm:text-[11px] font-black tracking-wider text-gray-600">
              {t('ramadan.status.full')}
            </span>
          )}
        </>
      )}
    </>
  );

  const base = `w-full min-h-[72px] sm:min-h-[118px] h-full rounded-lg sm:rounded-xl border p-1 sm:p-2 flex flex-col text-left transition-all ${cellClass(day)} ${
    day.isToday ? 'ring-2 ring-terracotta/60' : ''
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
