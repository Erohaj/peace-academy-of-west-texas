import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Moon } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { hasRamadanAccess } from '../../lib/api/ramadan';
import { ramadanCalendarEnabled } from '../../lib/features';

/**
 * The way into the Ramadan calendar from the volunteer portal. Shown only to
 * accounts the database says may open it, so a volunteer who is not on the
 * list is not offered a door that opens onto "no access".
 *
 * A failed check shows nothing rather than an error: the card is a shortcut,
 * and the calendar itself reports properly if somebody reaches it by link.
 */
export const RamadanPortalCard: React.FC = () => {
  const { t } = useTranslation();
  const { setActiveTab, volunteer } = useAppStore();
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    if (!ramadanCalendarEnabled || !volunteer?.id) return;
    let cancelled = false;
    hasRamadanAccess()
      .then((ok) => {
        if (!cancelled) setAllowed(ok);
      })
      .catch((error) => console.error('[PAWTX] Ramadan access check failed', error));
    return () => {
      cancelled = true;
    };
  }, [volunteer?.id]);

  if (!ramadanCalendarEnabled || !allowed) return null;

  return (
    <div className="rounded-2xl bg-gradient-to-r from-ramadan-navy to-ramadan-green text-white p-5 sm:p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-sm">
      <div className="flex items-center gap-4">
        <div className="w-12 h-12 rounded-xl bg-white/10 flex items-center justify-center shrink-0">
          <Moon className="w-6 h-6 text-ramadan-gold" />
        </div>
        <div>
          <h2 className="text-lg font-serif font-bold">{t('ramadan.portalCard.title')}</h2>
          <p className="text-sm text-white/80">{t('ramadan.portalCard.text')}</p>
        </div>
      </div>
      <button
        type="button"
        onClick={() => setActiveTab('ramadan')}
        className="shrink-0 bg-ramadan-gold hover:bg-ramadan-gold/90 text-ramadan-navy px-5 py-2.5 rounded-full text-xs font-bold uppercase tracking-wider flex items-center gap-2 cursor-pointer"
      >
        {t('ramadan.portalCard.button')}
        <ArrowRight className="w-4 h-4" />
      </button>
    </div>
  );
};
