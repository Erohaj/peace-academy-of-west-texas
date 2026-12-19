import React from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Star } from 'lucide-react';
import { DayInfo, formatIsoDate } from '../../lib/ramadan';

/**
 * The phone view: every evening of Ramadan in one scroll, a big row per day.
 * Easier to tap than a seven-column month on a narrow screen; the month grid
 * stays one tap away.
 */
export const RamadanDayList: React.FC<{
  days: DayInfo[];
  language: 'en' | 'es';
  onSelect: (day: DayInfo) => void;
}> = ({ days, language, onSelect }) => {
  const { t } = useTranslation();

  return (
    <ul className="bg-white rounded-2xl border border-warm-taupe divide-y divide-warm-taupe overflow-hidden">
      {days.map((day) => {
        const muted = day.status === 'past' || day.status === 'unavailable' || day.status === 'full';
        const status =
          day.status === 'event' ? (
            <span className="flex items-center gap-1.5 text-ramadan-event font-semibold truncate">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: day.events[0]?.color }} />
              {day.events.map((e) => e.title).join(', ')}
            </span>
          ) : day.status === 'unavailable' ? (
            <span className="text-gray-500 truncate">{day.note || t('ramadan.status.unavailable')}</span>
          ) : day.status === 'mine' ? (
            <span className="text-ramadan-mine font-semibold">{t('ramadan.status.mine')}</span>
          ) : day.status === 'full' ? (
            <span className="text-gray-500">{t('ramadan.status.full')}</span>
          ) : day.status === 'past' ? (
            <span className="text-gray-400">{t('ramadan.status.past')}</span>
          ) : (
            <span className="flex items-center gap-2 text-ramadan-green font-semibold">
              <span className="flex gap-1">
                {day.slots.map((s) => (
                  <span
                    key={s.slot}
                    className={`w-2.5 h-2.5 rounded-full ${
                      s.state === 'taken' ? 'bg-gray-300' : 'border-2 border-ramadan-green bg-white'
                    }`}
                  />
                ))}
              </span>
              {t('ramadan.slotsFree', { count: day.freeSlots })}
            </span>
          );

        const row = (
          <>
            <span className="w-12 shrink-0 text-center">
              <span className="block text-[10px] font-bold uppercase tracking-wide text-ramadan-green">
                {t('ramadan.dayShort')}
              </span>
              <span className={`block text-xl font-bold leading-none ${muted ? 'text-gray-400' : 'text-ramadan-navy'}`}>
                {day.ramadanDay}
              </span>
            </span>
            <span className="flex-1 min-w-0">
              <span className={`block text-sm font-semibold ${day.isToday ? 'text-terracotta' : muted ? 'text-gray-500' : 'text-graphite'}`}>
                {formatIsoDate(day.iso, language, { weekday: 'short', month: 'short', day: 'numeric' })}
              </span>
              <span className="block text-xs mt-0.5 min-w-0">{status}</span>
              {day.note && day.status !== 'unavailable' && day.status !== 'event' && (
                <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-ramadan-gold-soft px-2 py-0.5 text-[11px] font-semibold text-ramadan-navy">
                  <Star className="w-3 h-3 text-ramadan-gold" aria-hidden="true" />
                  {day.note}
                </span>
              )}
            </span>
            {day.selectable && <ChevronRight className="w-5 h-5 text-charcoal shrink-0" aria-hidden="true" />}
          </>
        );

        return (
          <li key={day.iso}>
            {day.selectable ? (
              <button
                type="button"
                onClick={() => onSelect(day)}
                className={`w-full min-h-[64px] flex items-center gap-3 px-3 py-3 text-left cursor-pointer active:bg-porcelain ${
                  day.status === 'mine' ? 'bg-blue-50/60' : ''
                }`}
              >
                {row}
              </button>
            ) : (
              <div className={`w-full min-h-[64px] flex items-center gap-3 px-3 py-3 ${day.status === 'event' ? 'bg-violet-50/60' : 'bg-gray-50/60'}`}>
                {row}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
};
