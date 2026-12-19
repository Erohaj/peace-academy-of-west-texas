import React from 'react';
import { useTranslation } from 'react-i18next';
import { Minus, Plus, Users } from 'lucide-react';

/** Step 1 of the calendar: how many guests the volunteer will invite. */
export const GuestCountPicker: React.FC<{
  value: number;
  onChange: (n: number) => void;
  max?: number;
  disabled?: boolean;
}> = ({ value, onChange, max = 50, disabled = false }) => {
  const { t } = useTranslation();
  const set = (n: number) => onChange(Math.max(1, Math.min(max, n)));
  return (
    <div className="flex items-center gap-3">
      <button
        type="button"
        onClick={() => set(value - 1)}
        disabled={disabled || value <= 1}
        aria-label={t('ramadan.fewer')}
        className="w-11 h-11 rounded-full border border-ramadan-green/40 bg-white text-ramadan-green flex items-center justify-center cursor-pointer disabled:opacity-40"
      >
        <Minus className="w-4 h-4" />
      </button>
      <label className="flex items-center gap-2">
        <Users className="w-4 h-4 text-ramadan-green" aria-hidden="true" />
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={max}
          value={value}
          disabled={disabled}
          aria-label={t('ramadan.steps.guests')}
          onChange={(e) => set(Number(e.target.value) || 1)}
          className="w-16 text-center text-lg font-bold rounded-lg border border-warm-taupe py-1.5 bg-white"
        />
      </label>
      <button
        type="button"
        onClick={() => set(value + 1)}
        disabled={disabled || value >= max}
        aria-label={t('ramadan.more')}
        className="w-11 h-11 rounded-full border border-ramadan-green/40 bg-white text-ramadan-green flex items-center justify-center cursor-pointer disabled:opacity-40"
      >
        <Plus className="w-4 h-4" />
      </button>
    </div>
  );
};
