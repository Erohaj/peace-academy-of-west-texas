import React, { useEffect, useId, useState } from 'react';
import { BellOff, Check, Search } from 'lucide-react';
import { fetchEmailContacts } from '../../../lib/api/emailContacts';
import type { EmailContact } from '../../../types';

/**
 * A search box for one address out of the whole list.
 *
 * What this replaces was an `<input list>` with a `<datalist>` of whatever the
 * addresses screen happened to have loaded — so it offered the five hundred
 * most recently seen, in that order, and Chrome's own autofill panel covered
 * it with the browser's saved addresses anyway. Both halves of that were
 * wrong: the suggestions were a slice of the list rather than the list, and
 * the control somebody actually saw was not ours.
 *
 * So the query runs in Postgres against every address, and the panel below is
 * built here. `type="text"` and `autoComplete="off"` together are what keep
 * the browser out of it: Chrome reserves its address-book popup for inputs it
 * reads as an email field, and `type="email"` is the strongest such signal
 * there is. The validation lost by not using `type="email"` was never doing
 * anything here — the Edge Function refuses any address that is not already a
 * subscribed contact, which is a stricter test than a pattern match and the
 * only one that matters.
 */

/** Matches the debounce on the addresses screen, for the same reason. */
const SEARCH_DELAY_MS = 250;

/** Enough to choose from, few enough to read without scrolling. */
const SUGGESTION_LIMIT = 8;

interface ContactPickerProps {
  id: string;
  value: string;
  onChange: (email: string) => void;
  disabled?: boolean;
  describedBy?: string;
}

export const ContactPicker: React.FC<ContactPickerProps> = ({
  id,
  value,
  onChange,
  disabled,
  describedBy
}) => {
  const listboxId = useId();
  const [query, setQuery] = useState(value);
  const [results, setResults] = useState<EmailContact[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [failed, setFailed] = useState(false);

  // The field is editable and also settable from outside — picking a list
  // audience and coming back clears it — so the typed value follows the prop
  // whenever the prop is the one that changed.
  useEffect(() => {
    setQuery(value);
  }, [value]);

  /**
   * One request per pause in the typing, and the answer to the last one wins.
   *
   * `cancelled` is doing real work here, not ceremony: without it the reply to
   * "an" can arrive after the reply to "ana@" and leave the panel showing
   * matches for a prefix nobody is still looking at.
   */
  const trimmed = query.trim();
  const shouldSearch = isOpen && trimmed.length >= 2;

  useEffect(() => {
    if (!shouldSearch) {
      setResults([]);
      setIsSearching(false);
      return;
    }

    let cancelled = false;
    setIsSearching(true);

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const found = await fetchEmailContacts({ search: trimmed, limit: SUGGESTION_LIMIT });
          if (cancelled) return;
          setResults(found);
          setFailed(false);
        } catch (error) {
          if (cancelled) return;
          console.error('[PAWTX] Could not search the mailing list', error);
          setResults([]);
          setFailed(true);
        } finally {
          if (!cancelled) setIsSearching(false);
        }
      })();
    }, SEARCH_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [shouldSearch, trimmed]);

  const commit = (email: string) => {
    onChange(email);
    setQuery(email);
    setIsOpen(false);
    setActiveIndex(-1);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      setIsOpen(false);
      setActiveIndex(-1);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (results.length === 0) return;
      event.preventDefault();
      setIsOpen(true);
      setActiveIndex((current) => {
        const next = event.key === 'ArrowDown' ? current + 1 : current - 1;
        if (next < 0) return results.length - 1;
        if (next >= results.length) return 0;
        return next;
      });
      return;
    }
    if (event.key === 'Enter' && activeIndex >= 0 && results[activeIndex]) {
      // Only when something is highlighted. Otherwise Enter belongs to the
      // form, and swallowing it would mean a typed address could not be used
      // without reaching for the mouse.
      event.preventDefault();
      commit(results[activeIndex].email);
    }
  };

  const showPanel = isOpen && trimmed.length >= 2;

  return (
    <div className="relative">
      <Search className="w-4 h-4 text-charcoal absolute left-3.5 top-3" aria-hidden="true" />
      <input
        id={id}
        // Not `type="email"`: see the note at the top of this file.
        type="text"
        // Both of these are aimed at the same thing. Chrome keys its saved
        // addresses off the field's type, name and autocomplete token, and
        // leaving any of the three looking like a sign-up form brings the
        // browser's own panel up over this one.
        autoComplete="off"
        name="mailing-recipient-search"
        role="combobox"
        aria-expanded={showPanel}
        aria-controls={listboxId}
        aria-autocomplete="list"
        aria-describedby={describedBy}
        value={query}
        disabled={disabled}
        placeholder="Search the list by address or name…"
        onChange={(event) => {
          setQuery(event.target.value);
          // Kept in step as it is typed, so an address nobody picked from the
          // panel is still the one that gets sent to.
          onChange(event.target.value);
          setIsOpen(true);
          setActiveIndex(-1);
        }}
        onFocus={() => setIsOpen(true)}
        // A short delay rather than none: a click on a suggestion blurs the
        // input first, and closing the panel on blur would unmount the button
        // before its own click landed. The option rows also cancel the blur
        // with onMouseDown, which covers the mouse; this covers tabbing away.
        onBlur={() => window.setTimeout(() => setIsOpen(false), 120)}
        onKeyDown={handleKeyDown}
        className="pawtx-field-icon"
      />

      {showPanel && (
        <div
          id={listboxId}
          role="listbox"
          className="absolute z-20 left-0 right-0 mt-1 bg-aged-paper border border-warm-taupe rounded-xl shadow-lg overflow-hidden"
        >
          {isSearching && results.length === 0 && (
            <p className="px-4 py-3 text-xs text-charcoal">Searching…</p>
          )}

          {!isSearching && failed && (
            <p className="px-4 py-3 text-xs text-terracotta font-semibold">
              The search could not be run. The address can still be typed in full.
            </p>
          )}

          {!isSearching && !failed && results.length === 0 && (
            <p className="px-4 py-3 text-xs text-charcoal">
              No address on the list matches that.
            </p>
          )}

          {results.map((contact, index) => (
            <button
              key={contact.id}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => commit(contact.email)}
              className={`w-full text-left px-4 py-2.5 cursor-pointer border-t border-warm-taupe first:border-t-0 ${
                index === activeIndex ? 'bg-parchment' : 'hover:bg-parchment'
              }`}
            >
              <span className="flex items-center justify-between gap-3">
                <span className="min-w-0">
                  <span className="block text-sm font-bold text-graphite break-all">
                    {contact.email}
                  </span>
                  {contact.fullName && (
                    <span className="block text-xs text-charcoal">{contact.fullName}</span>
                  )}
                </span>

                {/* An unsubscribed address is shown and not hidden, because
                    the alternative is somebody typing it in by hand, pressing
                    Send and being refused with no idea why. The badge is the
                    answer to that question before it is asked. */}
                <span className="shrink-0">
                  {contact.subscribed ? (
                    <Check className="w-4 h-4 text-olive" aria-label="Subscribed" />
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-3xs font-bold uppercase tracking-wider bg-warm-taupe text-graphite">
                      <BellOff className="w-3 h-3" aria-hidden="true" />
                      Unsubscribed
                    </span>
                  )}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
