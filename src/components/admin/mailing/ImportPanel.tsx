import React, { useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, FileUp, Upload, X } from 'lucide-react';
import {
  createEmailList,
  inspectImport,
  isDuplicateName,
  runImport,
  type ImportResult,
  type KnownContact
} from '../../../lib/api/emailLists';
import { parseEmailImport, REJECTION_TEXT, type ParsedImport } from '../../../lib/parseEmailImport';
import type { EmailList } from '../../../types';

/**
 * Importing a block of addresses, in two deliberate steps.
 *
 * Nothing is written until somebody has been shown what will be written. That
 * is not politeness: the three things this screen can get wrong are all
 * invisible at the moment of pressing a button and permanent afterwards —
 * silently importing a hundred addresses with a header row among them,
 * importing somebody who had asked to be left alone and believing the list now
 * includes them, or importing ninety-eight of a hundred because two lines were
 * malformed. So "Check" reads the paste and the database and reports, and
 * "Import" is a second, informed press.
 *
 * The preview is also the only place the one rule of this feature can be said
 * plainly: an address that unsubscribed stays unsubscribed. The import merges
 * into `email_contacts` through `admin_add_email_contact`, which never rewrites
 * `subscribed` — so the right sentence to put in front of somebody is "three
 * of these will not be written to", before they decide, rather than silence
 * and a smaller send than they expected.
 */

/** Lines of a file this will read. Past it, the paste box is the wrong tool. */
const MAX_IMPORT_ROWS = 5000;

/** Rejected lines shown in full before the rest are summarised. */
const SHOWN_REJECTIONS = 8;

interface ImportPanelProps {
  lists: EmailList[];
  onClose: () => void;
  /** Called once addresses have landed, so the screens behind this reload. */
  onImported: (result: ImportResult, listName: string | null) => void;
  /** Called when a list is created from in here, so the chooser refreshes. */
  onListCreated: () => void;
}

type Stage = 'editing' | 'previewed' | 'running' | 'done';

interface Preview {
  parsed: ParsedImport;
  known: Map<string, KnownContact>;
  newCount: number;
  existingCount: number;
  unsubscribedCount: number;
}

export const ImportPanel: React.FC<ImportPanelProps> = ({
  lists,
  onClose,
  onImported,
  onListCreated
}) => {
  const fileInput = useRef<HTMLInputElement>(null);

  const [text, setText] = useState('');
  const [stage, setStage] = useState<Stage>('editing');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [result, setResult] = useState<ImportResult | null>(null);

  // '' is "do not put them in a list", 'new' opens the name box. Kept as one
  // value rather than a flag plus an id, so the two cannot disagree.
  const [listChoice, setListChoice] = useState<string>('');
  const [newListName, setNewListName] = useState('');

  const chosenList = useMemo(
    () => lists.find((list) => list.id === listChoice) ?? null,
    [lists, listChoice]
  );

  /** Any edit invalidates a preview — it was computed against other text. */
  const editText = (next: string) => {
    setText(next);
    setStage('editing');
    setPreview(null);
    setResult(null);
    setError(null);
  };

  const readFile = async (file: File) => {
    try {
      editText(await file.text());
    } catch (readError) {
      console.error('[PAWTX] Could not read the import file', readError);
      setError('That file could not be read. Opening it and pasting the column works too.');
    }
  };

  const check = async () => {
    const parsed = parseEmailImport(text);

    if (parsed.rows.length === 0) {
      setPreview(null);
      setStage('editing');
      setError(
        parsed.rejected.length > 0
          ? 'No usable address in that — every line was rejected. The first reason is below.'
          : 'Paste the addresses first, one per line or separated by commas.'
      );
      if (parsed.rejected.length > 0) {
        setPreview({
          parsed,
          known: new Map(),
          newCount: 0,
          existingCount: 0,
          unsubscribedCount: 0
        });
      }
      return;
    }

    if (parsed.rows.length > MAX_IMPORT_ROWS) {
      setError(
        `That is ${parsed.rows.length} addresses, and this box handles ${MAX_IMPORT_ROWS} at a ` +
          'time. Split it and import in two goes.'
      );
      return;
    }

    setError(null);

    try {
      const known = await inspectImport(parsed.rows.map((row) => row.email));
      let unsubscribedCount = 0;
      for (const row of parsed.rows) {
        const existing = known.get(row.email);
        if (existing && !existing.subscribed) unsubscribedCount += 1;
      }

      setPreview({
        parsed,
        known,
        newCount: parsed.rows.filter((row) => !known.has(row.email)).length,
        existingCount: parsed.rows.filter((row) => known.has(row.email)).length,
        unsubscribedCount
      });
      setStage('previewed');
    } catch (checkError) {
      console.error('[PAWTX] Could not check the import against the list', checkError);
      setError('The list could not be read to compare against. Your session may have expired.');
    }
  };

  const run = async () => {
    if (!preview) return;

    setStage('running');
    setError(null);
    setProgress({ done: 0, total: preview.parsed.rows.length });

    try {
      let listId: string | null = listChoice === 'new' ? null : listChoice || null;
      let listName: string | null = chosenList?.name ?? null;

      // Created first, and a failure here stops the import rather than
      // importing a hundred addresses into nothing. A name that collides is
      // the one error worth its own sentence, because the fix is one word.
      if (listChoice === 'new') {
        const name = newListName.trim();
        if (!name) {
          setError('Give the new list a name, or choose "Do not add to a list".');
          setStage('previewed');
          return;
        }
        try {
          listId = await createEmailList(name);
          listName = name;
          onListCreated();
        } catch (createError) {
          console.error('[PAWTX] Could not create the list for an import', createError);
          setError(
            isDuplicateName(createError)
              ? `There is already a list called "${name}". Pick it from the box instead, or use another name.`
              : 'That list could not be created, so nothing was imported.'
          );
          setStage('previewed');
          return;
        }
      }

      const outcome = await runImport(preview.parsed.rows, {
        listId,
        knownBefore: preview.known,
        onProgress: (done, total) => setProgress({ done, total })
      });

      setResult(outcome);
      setStage('done');
      onImported(outcome, listName);
    } catch (runError) {
      console.error('[PAWTX] The import failed', runError);
      setError(
        (runError as { code?: string } | null)?.code === '42501'
          ? 'The database refused the import: this account is not an admin any more. Sign in again.'
          : 'The import stopped partway. Whatever was added is already on the list — press Check and Import again for the rest.'
      );
      setStage('previewed');
    }
  };

  const rows = preview?.parsed.rows ?? [];
  const rejected = preview?.parsed.rejected ?? [];

  return (
    <div className="pawtx-card">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-serif font-bold text-graphite">Import addresses</h3>
          <p className="text-xs text-charcoal mt-1 leading-relaxed">
            One per line, or a CSV column. <code>ana@example.org, Ana Ramirez, es</code> sets the
            name and the language too; <code>Ana Ramirez &lt;ana@example.org&gt;</code> and a
            pasted To: line both work. Nothing is written until you have seen what will be.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close the import panel"
          className="pawtx-icon-btn"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <div>
        <label className="pawtx-label" htmlFor="mailing-import-text">
          Addresses
        </label>
        <textarea
          id="mailing-import-text"
          rows={8}
          value={text}
          disabled={stage === 'running'}
          onChange={(event) => editText(event.target.value)}
          placeholder={'ana@example.org\nbob@example.org, Bob Smith\ncarol@example.org, Carol, es'}
          className="pawtx-field font-mono text-xs"
        />
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          disabled={stage === 'running'}
          className="pawtx-cta-outline flex items-center gap-2 disabled:opacity-50"
        >
          <FileUp className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Load a CSV or text file</span>
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".csv,.txt,text/csv,text/plain"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Cleared so choosing the same file twice still fires a change.
            event.target.value = '';
            if (file) void readFile(file);
          }}
        />

        <button
          type="button"
          onClick={() => void check()}
          disabled={stage === 'running' || text.trim().length === 0}
          className="pawtx-cta-outline disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Check
        </button>
      </div>

      {error && (
        <div role="alert" className="pawtx-callout">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="font-semibold">{error}</span>
        </div>
      )}

      {preview && stage !== 'done' && (
        <div className="space-y-3 border-t border-warm-taupe pt-4">
          <p className="text-xs font-bold uppercase tracking-wider text-charcoal">
            What this will do
          </p>

          <ul className="text-sm text-charcoal space-y-1.5">
            <li>
              <strong className="text-graphite">{rows.length}</strong> usable{' '}
              {rows.length === 1 ? 'address' : 'addresses'}
              {preview.parsed.repeated > 0 && (
                <span className="text-xs">
                  {' '}
                  — {preview.parsed.repeated} repeated inside the paste and counted once
                </span>
              )}
            </li>
            <li>
              <strong className="text-graphite">{preview.newCount}</strong> new to the list,{' '}
              <strong className="text-graphite">{preview.existingCount}</strong> already on it
              {preview.existingCount > 0 && (
                <span className="text-xs"> — those keep their history and gain any name given</span>
              )}
            </li>
            {preview.unsubscribedCount > 0 && (
              <li className="text-terracotta font-semibold">
                {preview.unsubscribedCount} of them unsubscribed earlier and will stay
                unsubscribed. Importing does not undo that, and nothing will be sent to them.
              </li>
            )}
            {rejected.length > 0 && (
              <li className="text-terracotta font-semibold">
                {rejected.length} {rejected.length === 1 ? 'line' : 'lines'} cannot be used and
                will be skipped.
              </li>
            )}
          </ul>

          {rejected.length > 0 && (
            <div className="bg-parchment border border-warm-taupe rounded-xl p-3 space-y-1">
              {rejected.slice(0, SHOWN_REJECTIONS).map((rejection) => (
                <p key={`${rejection.line}-${rejection.raw}`} className="text-2xs text-charcoal">
                  <span className="font-mono">line {rejection.line}</span>:{' '}
                  {REJECTION_TEXT[rejection.reason]} —{' '}
                  <span className="font-mono break-all">{rejection.raw}</span>
                </p>
              ))}
              {rejected.length > SHOWN_REJECTIONS && (
                <p className="text-2xs text-charcoal">
                  …and {rejected.length - SHOWN_REJECTIONS} more.
                </p>
              )}
            </div>
          )}

          {rows.length > 0 && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="pawtx-label" htmlFor="mailing-import-list">
                    Put them all in a list
                  </label>
                  <select
                    id="mailing-import-list"
                    value={listChoice}
                    disabled={stage === 'running'}
                    onChange={(event) => setListChoice(event.target.value)}
                    className="pawtx-field"
                  >
                    <option value="">Do not add to a list</option>
                    <option value="new">New list…</option>
                    {lists.map((list) => (
                      <option key={list.id} value={list.id}>
                        {list.name} — {list.memberCount}{' '}
                        {list.memberCount === 1 ? 'person' : 'people'}
                      </option>
                    ))}
                  </select>
                </div>

                {listChoice === 'new' && (
                  <div>
                    <label className="pawtx-label" htmlFor="mailing-import-new-list">
                      Name for the new list
                    </label>
                    <input
                      id="mailing-import-new-list"
                      type="text"
                      maxLength={80}
                      value={newListName}
                      disabled={stage === 'running'}
                      onChange={(event) => setNewListName(event.target.value)}
                      placeholder="Thursday reading group"
                      className="pawtx-field"
                    />
                  </div>
                )}
              </div>

              {/* Said here rather than only in the preview above, because this
                  is the line somebody reads while deciding to press the
                  button: everything imported by hand is marked as such, and
                  the panel will show it on every one of these rows. */}
              <p className="text-xs text-charcoal leading-relaxed">
                All of these are recorded with source <strong>Added by hand</strong> — nothing in
                the database says these people asked to hear from us, so use this only for
                addresses that were given to the organisation.
              </p>

              <button
                type="button"
                onClick={() => void run()}
                disabled={stage === 'running'}
                className="pawtx-cta flex items-center gap-2 disabled:cursor-not-allowed"
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                <span>
                  {stage === 'running'
                    ? `Importing ${progress.done} of ${progress.total}…`
                    : `Import ${rows.length} ${rows.length === 1 ? 'address' : 'addresses'}`}
                </span>
              </button>
            </>
          )}
        </div>
      )}

      {stage === 'running' && (
        <div role="status" aria-live="polite" className="space-y-2">
          <div className="h-2 rounded-full bg-warm-taupe overflow-hidden">
            <div
              className="h-full bg-terracotta transition-[width] duration-300"
              style={{
                width: `${
                  progress.total > 0
                    ? Math.min(100, Math.round((progress.done / progress.total) * 100))
                    : 0
                }%`
              }}
            />
          </div>
          <p className="text-xs text-charcoal">
            Each address is written separately, so stopping this leaves whatever has already been
            added. Nothing is sent — this only builds the list.
          </p>
        </div>
      )}

      {stage === 'done' && result && (
        <div className={result.failed.length > 0 ? 'pawtx-callout' : 'pawtx-callout-olive'}>
          {result.failed.length > 0 ? (
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <Check className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <span className="font-semibold">
            {result.accepted} {result.accepted === 1 ? 'address' : 'addresses'} on the list,{' '}
            {result.created} of them new
            {result.addedToList > 0 ? `, ${result.addedToList} added to the list` : ''}.
            {result.failed.length > 0
              ? ` ${result.failed.length} could not be added: ${result.failed
                  .slice(0, 3)
                  .map((failure) => failure.email)
                  .join(', ')}${result.failed.length > 3 ? '…' : ''}`
              : ''}
          </span>
        </div>
      )}
    </div>
  );
};
