import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  BellOff,
  Check,
  Download,
  FolderPlus,
  ListChecks,
  Mail,
  Plus,
  RotateCcw,
  Search,
  Send,
  Trash2,
  Upload,
  Users,
  X
} from 'lucide-react';
import {
  addEmailContact,
  deleteEmailContact,
  fetchAudienceCount,
  fetchEmailCampaigns,
  fetchEmailContacts,
  sendBroadcast,
  sendBroadcastTest,
  setEmailContactSubscribed,
  type BroadcastProgress
} from '../../lib/api/emailContacts';
import { addContactsToList, fetchEmailLists } from '../../lib/api/emailLists';
import { ContactPicker } from './mailing/ContactPicker';
import { ImportPanel } from './mailing/ImportPanel';
import { ListsPanel } from './mailing/ListsPanel';
import { downloadCsv, toCsv } from '../../lib/api/admin';
import { emailEnabled } from '../../lib/features';
import { EVENT_TIME_ZONE } from '../../lib/formatEventDate';
import { useAppStore } from '../../store/useAppStore';
import type {
  BroadcastAudience,
  EmailCampaign,
  EmailContact,
  EmailContactSource,
  EmailList
} from '../../types';

const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: EVENT_TIME_ZONE
  });

/**
 * Where an address came from, in words.
 *
 * Every one of these except `manual` is written by a trigger on the table that
 * produced it, so a badge here is a statement about something the person
 * actually did on this site — booked a seat, gave, wrote in, signed a form.
 * `manual` is the one a member of staff typed, and its hint is worded
 * differently on purpose: it is the only kind of address on this list that
 * nobody can be shown to have handed over themselves.
 */
const SOURCE_LABELS: Record<EmailContactSource, { label: string; hint: string }> = {
  rsvp: { label: 'RSVP', hint: 'Booked a place at an event through the site.' },
  ticket: { label: 'Ticket', hint: 'Paid for a seat at an event through Stripe.' },
  donation: { label: 'Donation', hint: 'Gave through the donation form.' },
  contact: { label: 'Enquiry', hint: 'Wrote in through the contact form.' },
  application: { label: 'Application', hint: 'Applied to volunteer.' },
  event_volunteer: {
    label: 'Event helper',
    hint: 'Signed up to help at an event through the public form, without an account.'
  },
  signature: { label: 'Signed form', hint: 'Signed one of the volunteer documents.' },
  account: { label: 'Account', hint: 'Holds a volunteer or staff account on the site.' },
  manual: {
    label: 'Added by hand',
    hint: 'Typed in by staff. Nothing here records this person asking to hear from us.'
  }
};

const SOURCE_FILTERS: { value: EmailContactSource | 'all'; label: string }[] = [
  { value: 'all', label: 'All sources' },
  { value: 'rsvp', label: 'RSVPs' },
  { value: 'ticket', label: 'Tickets' },
  { value: 'donation', label: 'Donations' },
  { value: 'contact', label: 'Enquiries' },
  { value: 'application', label: 'Applications' },
  { value: 'event_volunteer', label: 'Event helpers' },
  { value: 'signature', label: 'Signed forms' },
  { value: 'account', label: 'Accounts' },
  { value: 'manual', label: 'Added by hand' }
];

const STATUS_FILTERS: { value: 'all' | 'subscribed' | 'unsubscribed'; label: string }[] = [
  { value: 'all', label: 'Everyone' },
  { value: 'subscribed', label: 'Subscribed' },
  { value: 'unsubscribed', label: 'Unsubscribed' }
];

/**
 * The audiences a broadcast can go to, with what each one actually means.
 *
 * The labels are this panel's wording; the slices themselves are decided in
 * the send-broadcast function against `email_contacts.sources`, which is why
 * the hints describe what somebody did rather than quoting an array filter —
 * a hint written as a database expression goes stale the first time that
 * mapping changes, and nobody reading it would know.
 */
const AUDIENCES: { value: BroadcastAudience; label: string; hint: string }[] = [
  {
    value: 'all',
    label: 'Everyone on the list',
    hint: 'Every subscribed address, whatever brought them here.'
  },
  {
    value: 'rsvp',
    label: 'Event attendees',
    hint: 'Anyone who has booked a place at an event, free or paid.'
  },
  {
    value: 'donors',
    label: 'Donors',
    // Not "anyone who has given". The address is captured when the donation
    // row appears, and a row appears when somebody reaches Stripe — including
    // the ones who closed the tab without paying. Their address is still
    // theirs to have given, so they stay on the list; calling them donors in
    // a label the admin picks an audience from is the part that was wrong.
    hint: 'Anyone who started a donation here, including payments never completed.'
  },
  {
    value: 'volunteers',
    label: 'Volunteers',
    hint: 'Applicants, people who signed up to help at an event, and account holders.'
  },
  {
    value: 'contacts',
    label: 'Contact-form enquiries',
    hint: 'People who wrote in asking something.'
  },
  {
    value: 'single',
    label: 'One address',
    hint: 'A single person, who has to be on the list already.'
  }
];

/** Every audience the database can count. `single` is one address by definition. */
const COUNTABLE_AUDIENCES: BroadcastAudience[] = [
  'all',
  'rsvp',
  'donors',
  'volunteers',
  'contacts'
];

type AudienceCounts = Partial<Record<BroadcastAudience, number>>;

/**
 * How many addresses one request brings back.
 *
 * Passed explicitly rather than left to the API's default so this screen knows
 * its own ceiling, and can say when it has hit it instead of quietly showing
 * the newest few hundred as though they were the whole list. Finding an older
 * address is what the search box is for — it runs in the database, past this
 * limit.
 */
const CONTACT_PAGE_SIZE = 500;

const audienceLabel = (value: BroadcastAudience) =>
  // 'list' is not in AUDIENCES, and cannot be: which lists exist is a question
  // for the database, so they are added to the dropdown at render time. This
  // is the fallback wording for the one place that has only the stored
  // audience to go on — the campaign history, which prints the list's own
  // remembered name beside it.
  value === 'list'
    ? 'A list you made'
    : (AUDIENCES.find((option) => option.value === value)?.label ?? value);

const CAMPAIGN_STATUS: Record<EmailCampaign['status'], { label: string; className: string }> = {
  sending: { label: 'Sending', className: 'bg-amber-100 text-amber-900 border border-amber-300' },
  sent: { label: 'Sent', className: 'bg-olive/15 text-[#3F462F] border border-olive/30' },
  failed: { label: 'Failed', className: 'bg-red-100 text-red-800 border border-red-300' }
};

/**
 * The organisation's one mailing list, and the only place a broadcast goes out
 * from.
 *
 * Nobody builds this list. Triggers on the seven tables that collect an
 * address — account profiles, RSVPs (twice: the booking, and again when a
 * ticket is paid for), donations, contact messages, volunteer applications,
 * event helper sign-ups and signed volunteer documents — write into
 * `email_contacts` as those rows land, so an address is here seconds after
 * somebody uses the site, and it is here exactly once however many of those
 * things the same person did. "Add address" exists for the one somebody was
 * handed on paper, and "Import" for a hundred of them at once; neither is how
 * the list fills up.
 *
 * Three views because they are three jobs, and the split is about the one
 * irreversible thing here. Reading the list and keeping lists are what staff
 * do often and safely; sending is rare, cannot be undone, and turns on a
 * single number — how many people this reaches. Keeping that behind its own
 * tab is what stops a Send button sitting on the screen people open to look
 * an address up.
 */
/**
 * Postgres's "relation does not exist", which here means one specific thing.
 *
 * This tab ships in the same bundle as the rest of the site and
 * `VITE_EMAIL_ENABLED` is already on, so it goes live on the next push to
 * `main` — which can be well before anybody has run the migration against the
 * database. "Could not load the mailing list" sends whoever sees that looking
 * for a bug in the panel; naming the real cause sends them to the runbook.
 * Same reasoning as `fetchMyServiceLog` surviving an absent `service_log`, and
 * like that one it is narrow on purpose: every other error still reads as an
 * error.
 */
const isMissingTable = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: string }).code === '42P01';

const NOT_INSTALLED_MESSAGE =
  'The mailing-list tables are not in the database yet — see docs/mailing-list.md, then reload.';

export const MailingAdmin: React.FC = () => {
  const adminEmail = useAppStore((state) => state.volunteer?.email);

  const [view, setView] = useState<'contacts' | 'lists' | 'compose'>('contacts');

  const [contacts, setContacts] = useState<EmailContact[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState<EmailContactSource | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'subscribed' | 'unsubscribed'>('all');
  const [busyId, setBusyId] = useState<string | null>(null);

  const [lists, setLists] = useState<EmailList[]>([]);
  const [isLoadingLists, setIsLoadingLists] = useState(true);

  // Ticked rows on the addresses screen, and where they are going. Cleared
  // whenever the list behind them is reloaded, so the count beside "selected"
  // can never describe rows that are no longer on the screen.
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkListId, setBulkListId] = useState('');
  const [isBulkSaving, setIsBulkSaving] = useState(false);
  /** Something that went right, which an error banner has no way of saying. */
  const [notice, setNotice] = useState<string | null>(null);

  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');
  // '' is "not stated", and it is the default on purpose: an address somebody
  // was handed on paper says nothing about which language they read, and the
  // merge treats a stated language as a correction to the one on file.
  const [newLanguage, setNewLanguage] = useState<'' | 'en' | 'es'>('');
  const [isSavingNew, setIsSavingNew] = useState(false);

  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [audience, setAudience] = useState<BroadcastAudience>('all');
  const [audienceEmail, setAudienceEmail] = useState('');
  const [audienceListId, setAudienceListId] = useState('');
  const [counts, setCounts] = useState<AudienceCounts>({});
  /**
   * The exact number a send to the chosen list would reach.
   *
   * Read separately from `counts`, and from the database rather than from the
   * list card's own figure: the cards count membership rows the browser
   * fetched, while this asks Postgres for a count under the same two
   * conditions the send applies. The number in the confirm dialog has to be
   * the second kind.
   */
  const [listCount, setListCount] = useState<number | undefined>(undefined);
  const [isSending, setIsSending] = useState(false);
  const [progress, setProgress] = useState<BroadcastProgress | null>(null);
  const [outcome, setOutcome] = useState<BroadcastProgress | null>(null);
  const [isTesting, setIsTesting] = useState(false);
  const [testSent, setTestSent] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [campaigns, setCampaigns] = useState<EmailCampaign[]>([]);

  /**
   * The search runs in Postgres, not over an array in the browser, because
   * this list is every address the organisation has ever collected and the
   * page only ever holds a slice of it. Debounced so a typed-out word is one
   * query rather than eight, which also stops two answers racing back and the
   * slower one winning.
   */
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadContacts = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    // The rows are about to be replaced, and a selection of ids whose rows are
    // no longer shown is a bulk action aimed at people nobody can see.
    setSelectedIds([]);
    try {
      setContacts(
        await fetchEmailContacts({
          search: debouncedSearch || undefined,
          source: sourceFilter,
          status: statusFilter,
          limit: CONTACT_PAGE_SIZE
        })
      );
    } catch (loadError) {
      console.error('[PAWTX] Failed to load the mailing list', loadError);
      setError(isMissingTable(loadError) ? NOT_INSTALLED_MESSAGE : 'Could not load the mailing list.');
    } finally {
      setIsLoading(false);
    }
  }, [debouncedSearch, sourceFilter, statusFilter]);

  useEffect(() => {
    void loadContacts();
  }, [loadContacts]);

  /**
   * The lists, loaded once for all three views rather than per view.
   *
   * All three need them: the addresses screen puts ticked rows into one, the
   * lists screen is them, and the composer offers them as audiences. Reloaded
   * by hand after anything changes them, which is cheap — a handful of rows
   * and one paged pass over the memberships.
   */
  const loadLists = useCallback(async () => {
    setIsLoadingLists(true);
    try {
      setLists(await fetchEmailLists());
    } catch (loadError) {
      console.error('[PAWTX] Failed to load the mailing lists', loadError);
      // Same narrow 42P01 handling as the addresses: this tab ships before the
      // migration necessarily has, and "could not load" sends whoever reads it
      // hunting for a bug in the panel instead of to the runbook.
      if (isMissingTable(loadError)) setError(NOT_INSTALLED_MESSAGE);
    } finally {
      setIsLoadingLists(false);
    }
  }, []);

  useEffect(() => {
    void loadLists();
  }, [loadLists]);

  const loadCampaigns = useCallback(async () => {
    try {
      setCampaigns(await fetchEmailCampaigns(10));
    } catch (loadError) {
      // The history is a record of what already went out, not something the
      // next send depends on. Losing it must not take the composer with it.
      console.error('[PAWTX] Failed to load the campaign history', loadError);
    }
  }, []);

  /**
   * Recipient counts come from the database, and are re-read every time the
   * composer is opened.
   *
   * Counting the rows under the other view would answer a different question:
   * that list is filtered, searched and capped at a page. This has to be the
   * number of people a send would actually reach, which also means an
   * unsubscribe recorded a minute ago has to move it.
   */
  useEffect(() => {
    if (view !== 'compose' || !emailEnabled) return;

    let cancelled = false;

    const load = async () => {
      try {
        const pairs = await Promise.all(
          COUNTABLE_AUDIENCES.map(
            async (value) => [value, await fetchAudienceCount(value)] as const
          )
        );
        if (cancelled) return;

        const next: AudienceCounts = {};
        for (const [value, count] of pairs) next[value] = count;
        setCounts(next);
      } catch (countError) {
        // Left unset, and reported below as unknown rather than as zero.
        // "This would reach 0 people" and "we could not count them" are not
        // the same sentence to put in front of somebody about to press Send.
        console.error('[PAWTX] Could not count the audiences', countError);
      }
    };

    void load();
    void loadCampaigns();

    return () => {
      cancelled = true;
    };
  }, [view, loadCampaigns]);

  /**
   * Counted on its own, because the audience it belongs to is chosen rather
   * than fixed: `counts` is filled once per visit to the composer for the five
   * built-in audiences, while this changes every time a different list is
   * picked. Left undefined on failure, so the screen says "could not be read"
   * rather than showing a reassuring zero.
   */
  useEffect(() => {
    if (view !== 'compose' || audience !== 'list' || !audienceListId) {
      setListCount(undefined);
      return;
    }

    let cancelled = false;

    void (async () => {
      try {
        const count = await fetchAudienceCount('list', audienceListId);
        if (!cancelled) setListCount(count);
      } catch (countError) {
        console.error('[PAWTX] Could not count the list', countError);
        if (!cancelled) setListCount(undefined);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [view, audience, audienceListId]);

  const subscribedCount = useMemo(
    () => contacts.filter((contact) => contact.subscribed).length,
    [contacts]
  );

  const chosenList = useMemo(
    () => lists.find((list) => list.id === audienceListId) ?? null,
    [lists, audienceListId]
  );

  const toggleSelected = (id: string) => {
    setNotice(null);
    setSelectedIds((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id]
    );
  };

  /**
   * Puts the ticked addresses in a list.
   *
   * The write is `on conflict do nothing` against the membership primary key,
   * so selecting people who are already in that list is not an error and not a
   * duplicate — which matters, because the natural way to use this screen is
   * to search, tick, add, search again, and tick somebody twice on the way.
   */
  const addSelectedToList = async () => {
    const list = lists.find((candidate) => candidate.id === bulkListId);
    if (!list || selectedIds.length === 0) return;

    const count = selectedIds.length;
    setIsBulkSaving(true);
    setError(null);
    setNotice(null);
    try {
      await addContactsToList(list.id, selectedIds);
      setSelectedIds([]);
      setNotice(
        `${count} ${count === 1 ? 'address' : 'addresses'} added to "${list.name}". Anybody ` +
          'already in it stayed as they were.'
      );
      await loadLists();
    } catch (saveError) {
      console.error('[PAWTX] Could not add contacts to a list', saveError);
      setError('Those addresses could not be added to the list.');
    } finally {
      setIsBulkSaving(false);
    }
  };

  const handleAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    const email = newEmail.trim();
    if (!email) return;

    setIsSavingNew(true);
    setError(null);
    try {
      await addEmailContact(email, newName.trim() || undefined, newLanguage || null);
      setNewEmail('');
      setNewName('');
      setIsAddOpen(false);
      await loadContacts();
    } catch (addError) {
      console.error('[PAWTX] Failed to add an address', addError);
      setError('Could not add that address. Check that it is a real address and try again.');
    } finally {
      setIsSavingNew(false);
    }
  };

  const changeSubscription = async (contact: EmailContact, subscribed: boolean) => {
    /*
     * Putting somebody back on the list is the one action here that needs more
     * than a click. An address that opted out is a record of a decision that
     * person made — not a gap in the data waiting to be filled in — and the
     * only correct reason to undo it is that they asked. So the prompt says
     * that, rather than asking "are you sure": "are you sure" is a question
     * about confidence, and this is a question about consent.
     */
    if (subscribed) {
      const asked = window.confirm(
        `Put ${contact.email} back on the mailing list?\n\n` +
          'Do this only if this person asked you to. They unsubscribed themselves' +
          `${contact.unsubscribedAt ? ` on ${formatDateTime(contact.unsubscribedAt)}` : ''}, ` +
          'and that is a decision they made.'
      );
      if (!asked) return;
    }

    setBusyId(contact.id);
    setError(null);
    try {
      await setEmailContactSubscribed(contact.id, subscribed);
      // Patched in place rather than reloaded, so the row stays where it is and
      // under your eyes even when the status filter would now exclude it. The
      // timestamp is this browser's reading of the moment the database wrote
      // its own; the next load replaces it with the stored one.
      setContacts((current) =>
        current.map((row) =>
          row.id === contact.id
            ? {
                ...row,
                subscribed,
                unsubscribedAt: subscribed ? null : new Date().toISOString()
              }
            : row
        )
      );
    } catch (saveError) {
      console.error('[PAWTX] Failed to change a subscription', saveError);
      setError('Could not save that. Your session may have expired — sign in again.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (contact: EmailContact) => {
    /*
     * Deleting is not unsubscribing, and the prompt has to say which one this
     * is. The unsubscribed row is what keeps this address off every send;
     * delete it and the next RSVP, donation or enquiry from the same person
     * adds them again, because the triggers have nothing left telling them
     * not to. Unsubscribe is almost always what somebody reaching for this
     * button actually wants.
     */
    const confirmed = window.confirm(
      `Delete ${contact.email} from the mailing list?\n\n` +
        'This removes the record itself, including the fact that they unsubscribed — so the ' +
        'next time they book, give or write in, they will be added again. To stop emailing ' +
        'somebody, unsubscribe them instead.'
    );
    if (!confirmed) return;

    setBusyId(contact.id);
    setError(null);
    try {
      await deleteEmailContact(contact.id);
      setContacts((current) => current.filter((row) => row.id !== contact.id));
    } catch (deleteError) {
      console.error('[PAWTX] Failed to delete an address', deleteError);
      setError('Could not delete that address.');
    } finally {
      setBusyId(null);
    }
  };

  const exportCsv = () => {
    const rows = contacts.map((contact) => ({
      email: contact.email,
      name: contact.fullName ?? '',
      language: contact.language,
      // The raw source names, space separated. This column is the record of
      // where an address came from; the friendly labels above are this
      // screen's wording, not what the database holds.
      sources: contact.sources.join(' '),
      subscribed: contact.subscribed ? 'yes' : 'no',
      unsubscribed_at: contact.unsubscribedAt ? formatDateTime(contact.unsubscribedAt) : '',
      bounced_at: contact.bouncedAt ? formatDateTime(contact.bouncedAt) : '',
      note: contact.note ?? '',
      first_seen_at: formatDateTime(contact.firstSeenAt),
      last_seen_at: formatDateTime(contact.lastSeenAt)
    }));

    downloadCsv(
      `pawtx-mailing-list-${new Date().toISOString().slice(0, 10)}.csv`,
      toCsv(rows, [
        'email', 'name', 'language', 'sources', 'subscribed', 'unsubscribed_at',
        'bounced_at', 'note', 'first_seen_at', 'last_seen_at'
      ])
    );
  };

  const plannedCount =
    audience === 'single' ? 1 : audience === 'list' ? listCount : counts[audience];
  const canCompose = subject.trim().length > 0 && body.trim().length > 0;

  const handleTest = async () => {
    if (!canCompose) {
      setSendError('Write a subject and a message first — a test of an empty email proves nothing.');
      return;
    }

    setIsTesting(true);
    setSendError(null);
    setTestSent(false);
    try {
      // No address argument, on purpose: the function takes the recipient from
      // the signed-in session, so "test" can never become a way to send
      // one-off mail to somebody else from this screen.
      await sendBroadcastTest({ subject: subject.trim(), body: body.trim() });
      setTestSent(true);
    } catch (testError) {
      console.error('[PAWTX] Test send failed', testError);
      // The thrown message names what actually went wrong — an unverified
      // sender reads very differently from a missing key — and guessing
      // "may not be configured" over the top of it sends somebody to check
      // the one thing that is already fine.
      setSendError(
        testError instanceof Error && testError.message
          ? testError.message
          : 'The test did not go out. Outbound mail may not be configured.'
      );
    } finally {
      setIsTesting(false);
    }
  };

  const handleSend = async () => {
    if (!canCompose) {
      setSendError('A subject and a message are both required.');
      return;
    }
    if (audience === 'single' && !audienceEmail.trim()) {
      setSendError('Enter the address to send to.');
      return;
    }
    if (audience === 'list' && !audienceListId) {
      setSendError('Choose which list to send to.');
      return;
    }

    /*
     * The count is the whole decision. "Send to everybody" and "send to four
     * people" are the same two clicks from the same screen, and the number is
     * the only thing that tells them apart — so it goes in the prompt, as the
     * exact figure the database gave. An audience that could not be counted
     * says so rather than reading as a reassuringly small number.
     */
    const countText =
      audience === 'single'
        ? `1 address (${audienceEmail.trim()})`
        : plannedCount === undefined
          ? 'an unknown number of addresses — the count could not be read'
          : `${plannedCount} ${plannedCount === 1 ? 'address' : 'addresses'}`;

    // The list's own name, not the generic label. "Audience: a list you made"
    // in front of somebody about to mail nineteen people is this dialog
    // failing at the one job it has.
    const audienceText =
      audience === 'list'
        ? `the list "${chosenList?.name ?? audienceListId}"`
        : audienceLabel(audience);

    const confirmed = window.confirm(
      `Send "${subject.trim()}" to ${countText}?\n\n` +
        `Audience: ${audienceText}\n\n` +
        'An email cannot be recalled once it has gone out.'
    );
    if (!confirmed) return;

    setIsSending(true);
    setSendError(null);
    setOutcome(null);
    setTestSent(false);
    setProgress({ total: plannedCount ?? 0, sent: 0, failed: 0 });

    // Declared out here because the `catch` reads it. Set from the progress
    // callback, which `sendBroadcast` only reaches after a pass has come back
    // carrying a campaign id.
    //
    // It is NOT the whole test of whether a campaign exists, and treating it
    // as one was a bug: a pass that creates the campaign, mails part of it and
    // then fails to read its counters back answers 503, no progress callback
    // ever fires, and the admin was told nothing had happened. The error now
    // carries the campaign id for exactly that case, and either source of an
    // id means the warning applies.
    let started = false;

    try {
      const result = await sendBroadcast(
        {
          subject: subject.trim(),
          body: body.trim(),
          audience,
          audienceEmail: audience === 'single' ? audienceEmail.trim() : undefined,
          audienceListId: audience === 'list' ? audienceListId : undefined
        },
        (passProgress) => {
          started = true;
          setProgress(passProgress);
        }
      );
      setOutcome(result);
    } catch (broadcastError) {
      console.error('[PAWTX] Broadcast failed', broadcastError);

      // Most of what lands here is a refusal from before anything was written:
      // an audience with nobody in it, an address that is not on the list, a
      // session that is no longer an admin's. Telling that admin the send
      // "stopped partway" and that pressing Send again would write to people a
      // second time is frightening, false, and talks them out of the retry
      // that would have worked. The thrown message already says what happened,
      // campaign id included where there is one.
      const reason =
        broadcastError instanceof Error && broadcastError.message
          ? broadcastError.message
          : 'The send could not be completed.';

      const campaignExists =
        started ||
        Boolean((broadcastError as { campaignId?: string | null } | null)?.campaignId);

      setSendError(
        campaignExists
          ? `${reason} Because the send had already begun, pressing Send again starts a *new* ` +
            'campaign, which would write a second time to everyone who has already received this one.'
          : reason
      );
    } finally {
      setIsSending(false);
      setProgress(null);
      // Either way there is a campaign row now, and it is the honest account
      // of what happened — including when this browser lost the connection
      // halfway and the function carried on.
      await loadCampaigns();
    }
  };

  const selectedAudience = AUDIENCES.find((option) => option.value === audience);

  /**
   * What the chosen audience means, in words, including for a list.
   *
   * A list that has gone missing gets its own sentence rather than a blank:
   * the dropdown then shows nothing selected, and "choose another audience" is
   * the only honest reading of that state. It happens when a list is deleted
   * in another tab, or on the Lists tab after the composer was opened.
   */
  const audienceHint =
    audience === 'list'
      ? chosenList
        ? `Everybody in "${chosenList.name}" who has not unsubscribed. ${
            chosenList.memberCount - chosenList.sendableCount > 0
              ? `${chosenList.memberCount - chosenList.sendableCount} of its ${chosenList.memberCount} members will be left out.`
              : 'All of its members can be written to.'
          }`
        : 'That list is no longer there — choose another audience.'
      : selectedAudience?.hint;
  const hasFilters = debouncedSearch !== '' || sourceFilter !== 'all' || statusFilter !== 'all';

  return (
    <div className="space-y-6">
      <div className="bg-aged-paper rounded-2xl p-6 border border-warm-taupe space-y-4">
        <div className="flex items-start gap-3">
          <Mail className="w-5 h-5 text-terracotta mt-0.5 shrink-0" aria-hidden="true" />
          <div>
            <h2 className="text-lg font-serif font-bold text-graphite">Mailing list</h2>
            <p className="text-xs text-charcoal mt-1 leading-relaxed">
              Every address the organisation holds, in one place. Nobody keeps this list up to
              date by hand: RSVPs, paid tickets, donations, enquiries, volunteer applications,
              event helper sign-ups and staff accounts all write into it as they happen, and the
              same person appears once however many of those things they did. Unsubscribes arrive
              the same way, from the link at the foot of every email.
            </p>
          </div>
        </div>

        <div className="inline-flex rounded-full bg-parchment border border-warm-taupe p-1">
          {[
            { value: 'contacts' as const, label: 'Addresses', icon: Users },
            { value: 'lists' as const, label: 'Lists', icon: ListChecks },
            { value: 'compose' as const, label: 'Write an email', icon: Send }
          ].map(({ value, label, icon: Icon }) => (
            <button
              key={value}
              type="button"
              onClick={() => setView(value)}
              aria-pressed={view === value}
              className={`flex items-center gap-2 px-4 py-2 rounded-full text-xs font-bold uppercase tracking-wider transition-colors cursor-pointer ${
                view === value ? 'bg-terracotta text-white' : 'text-graphite hover:bg-warm-taupe'
              }`}
            >
              <Icon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div role="alert" className="pawtx-callout">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="font-semibold">{error}</span>
        </div>
      )}

      {notice && (
        <div role="status" className="pawtx-callout-olive">
          <Check className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="font-semibold">{notice}</span>
        </div>
      )}

      {view === 'contacts' ? (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="relative">
              <label className="pawtx-label" htmlFor="mailing-search">
                Search
              </label>
              <Search
                className="w-4 h-4 text-charcoal absolute left-3.5 bottom-3"
                aria-hidden="true"
              />
              <input
                id="mailing-search"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Address or name…"
                className="pawtx-field pl-10"
              />
            </div>

            <div>
              <label className="pawtx-label" htmlFor="mailing-source">
                Source
              </label>
              <select
                id="mailing-source"
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value as EmailContactSource | 'all')}
                className="pawtx-field"
              >
                {SOURCE_FILTERS.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="pawtx-label" htmlFor="mailing-status">
                Status
              </label>
              <select
                id="mailing-status"
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as 'all' | 'subscribed' | 'unsubscribed')
                }
                className="pawtx-field"
              >
                {STATUS_FILTERS.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap">
            {/* Counts the rows these filters brought back, which is what is on
                the screen rather than the size of the list — and it says
                "shown" so it cannot be mistaken for the second thing. The
                number a send would reach is the one the composer reads from
                the database for each audience. */}
            <p className="text-xs font-bold uppercase tracking-wider text-charcoal">
              {isLoading ? 'Loading…' : `${subscribedCount} subscribed of ${contacts.length} shown`}
            </p>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => {
                  setIsImportOpen((open) => !open);
                  setIsAddOpen(false);
                  setNotice(null);
                }}
                aria-expanded={isImportOpen}
                className="py-2 px-4 rounded-full font-bold text-xs uppercase tracking-widest text-graphite bg-parchment hover:bg-warm-taupe border border-warm-taupe transition-colors cursor-pointer flex items-center gap-2"
              >
                {isImportOpen ? (
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{isImportOpen ? 'Cancel import' : 'Import'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setIsAddOpen((open) => !open);
                  setIsImportOpen(false);
                }}
                aria-expanded={isAddOpen}
                className="py-2 px-4 rounded-full font-bold text-xs uppercase tracking-widest text-graphite bg-parchment hover:bg-warm-taupe border border-warm-taupe transition-colors cursor-pointer flex items-center gap-2"
              >
                {isAddOpen ? (
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{isAddOpen ? 'Cancel' : 'Add address'}</span>
              </button>

              <button
                type="button"
                onClick={exportCsv}
                disabled={contacts.length === 0}
                className="py-2 px-4 rounded-full font-bold text-xs uppercase tracking-widest text-graphite bg-parchment hover:bg-warm-taupe border border-warm-taupe transition-colors cursor-pointer flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Export CSV</span>
              </button>
            </div>
          </div>

          {!isLoading && contacts.length === CONTACT_PAGE_SIZE && (
            <p className="text-xs text-charcoal">
              Showing the {CONTACT_PAGE_SIZE} most recently seen addresses, which is as many as
              one request brings back. There may be older ones — search for the address or the
              name to find them.
            </p>
          )}

          {isImportOpen && (
            <ImportPanel
              lists={lists}
              onClose={() => setIsImportOpen(false)}
              onListCreated={() => void loadLists()}
              onImported={(result, listName) => {
                setNotice(
                  `${result.accepted} ${result.accepted === 1 ? 'address' : 'addresses'} ` +
                    `imported, ${result.created} of them new` +
                    (listName ? ` and ${result.addedToList} put in "${listName}"` : '') +
                    '.'
                );
                // Both, and in this order: the addresses screen behind the
                // panel is now wrong, and so are the list counts.
                void loadContacts();
                void loadLists();
              }}
            />
          )}

          {/* Only while something is ticked. A bar that is always there is a
              bar people stop seeing, and this one is about to write to the
              database on behalf of rows they chose. */}
          {selectedIds.length > 0 && (
            <div className="bg-aged-paper border border-terracotta/40 rounded-2xl p-4 flex items-center gap-3 flex-wrap">
              <span className="text-xs font-bold uppercase tracking-wider text-graphite">
                {selectedIds.length} selected
              </span>

              {lists.length === 0 ? (
                <span className="text-xs text-charcoal">
                  There are no lists yet — make one on the Lists tab, then come back.
                </span>
              ) : (
                <>
                  <select
                    value={bulkListId}
                    onChange={(event) => setBulkListId(event.target.value)}
                    aria-label="Which list to add the selected addresses to"
                    className="pawtx-field sm:w-auto"
                  >
                    <option value="">Choose a list…</option>
                    {lists.map((list) => (
                      <option key={list.id} value={list.id}>
                        {list.name} — {list.memberCount}{' '}
                        {list.memberCount === 1 ? 'person' : 'people'}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    onClick={() => void addSelectedToList()}
                    disabled={!bulkListId || isBulkSaving}
                    className="pawtx-cta flex items-center gap-2 disabled:cursor-not-allowed"
                  >
                    <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{isBulkSaving ? 'Adding…' : 'Add to list'}</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="pawtx-cta-outline"
              >
                Clear
              </button>
            </div>
          )}

          {isAddOpen && (
            <form onSubmit={handleAdd} className="pawtx-card">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="pawtx-label" htmlFor="mailing-new-email">
                    Email address
                  </label>
                  <input
                    id="mailing-new-email"
                    type="email"
                    required
                    value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                    className="pawtx-field"
                  />
                </div>
                <div>
                  <label className="pawtx-label" htmlFor="mailing-new-name">
                    Name (optional)
                  </label>
                  <input
                    id="mailing-new-name"
                    type="text"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    className="pawtx-field"
                  />
                </div>
                <div>
                  <label className="pawtx-label" htmlFor="mailing-new-language">
                    Language
                  </label>
                  <select
                    id="mailing-new-language"
                    value={newLanguage}
                    onChange={(e) => setNewLanguage(e.target.value as '' | 'en' | 'es')}
                    className="pawtx-field"
                  >
                    <option value="">Not stated</option>
                    <option value="en">English</option>
                    <option value="es">Spanish</option>
                  </select>
                </div>
              </div>

              {/* Both halves of this matter to whoever is typing. The list is
                  keyed on the address, so entering one that is already here
                  adds nothing but the name — and it will not undo an
                  unsubscribe, which is the one thing somebody typing an
                  address back in might be expecting it to do. */}
              <p className="text-xs text-charcoal leading-relaxed">
                For an address somebody gave you on paper or in person. If it is already on the
                list this only fills in what you state here — leave the language as{' '}
                <strong>Not stated</strong> and theirs is left alone; somebody who unsubscribed
                stays unsubscribed, and putting them back is a separate, deliberate action on
                their row. A new address with no language stated is written to in English.
              </p>

              <button type="submit" disabled={isSavingNew} className="pawtx-cta">
                {isSavingNew ? 'Adding…' : 'Add to the list'}
              </button>
            </form>
          )}

          {!isLoading && contacts.length === 0 && (
            <div className="bg-aged-paper rounded-2xl p-6 border border-warm-taupe">
              <p className="text-sm text-charcoal">
                {hasFilters
                  ? 'No address matches those filters.'
                  : 'Nothing on the list yet. Addresses arrive on their own as people book events, give, write in or sign up to help — there is nothing to set up first.'}
              </p>
            </div>
          )}

          {contacts.length > 0 && (
            <div className="bg-aged-paper border border-warm-taupe rounded-2xl overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-parchment text-xs uppercase tracking-wider text-charcoal">
                  <tr>
                    <th className="text-left p-4 w-10">
                      {/* Ticks what is on the screen, which is what the
                          filters brought back — never "the whole list", a
                          promise this page is in no position to keep. */}
                      <input
                        type="checkbox"
                        checked={selectedIds.length === contacts.length && contacts.length > 0}
                        onChange={(event) => {
                          setNotice(null);
                          setSelectedIds(
                            event.target.checked ? contacts.map((contact) => contact.id) : []
                          );
                        }}
                        aria-label="Select every address shown"
                        className="w-4 h-4 accent-terracotta cursor-pointer"
                      />
                    </th>
                    <th className="text-left p-4">Address</th>
                    <th className="text-left p-4">Where from</th>
                    <th className="text-left p-4">Language</th>
                    <th className="text-left p-4">Status</th>
                    <th className="text-left p-4">Last seen</th>
                    <th className="text-right p-4">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {contacts.map((contact) => {
                    const isBusy = busyId === contact.id;

                    return (
                      <tr key={contact.id} className="border-t border-warm-taupe align-top">
                        <td className="p-4">
                          <input
                            type="checkbox"
                            checked={selectedIds.includes(contact.id)}
                            onChange={() => toggleSelected(contact.id)}
                            aria-label={`Select ${contact.email}`}
                            className="w-4 h-4 accent-terracotta cursor-pointer"
                          />
                        </td>

                        <td className="p-4">
                          <a
                            href={`mailto:${contact.email}`}
                            className="font-bold text-sm text-terracotta hover:underline break-all"
                          >
                            {contact.email}
                          </a>
                          {contact.fullName && (
                            <div className="text-xs text-charcoal mt-0.5">{contact.fullName}</div>
                          )}
                          {contact.note && (
                            <p className="text-2xs text-graphite mt-1.5 bg-parchment border border-warm-taupe rounded-lg px-2.5 py-1.5">
                              {contact.note}
                            </p>
                          )}
                        </td>

                        <td className="p-4">
                          <div className="flex flex-wrap gap-1">
                            {contact.sources.length === 0 && (
                              <span className="text-xs text-charcoal">—</span>
                            )}
                            {contact.sources.map((source) => {
                              const badge = SOURCE_LABELS[source];
                              return (
                                <span
                                  key={source}
                                  title={badge?.hint}
                                  className="px-2 py-0.5 rounded-full text-3xs font-bold uppercase tracking-wider bg-parchment text-charcoal border border-warm-taupe whitespace-nowrap"
                                >
                                  {badge?.label ?? source}
                                </span>
                              );
                            })}
                          </div>
                        </td>

                        <td className="p-4 text-xs whitespace-nowrap">
                          {contact.language === 'es' ? 'Spanish' : 'English'}
                        </td>

                        {/* The word, not only the colour. Whether this person
                            opted out is the one fact on the row that must not
                            depend on telling olive from taupe. */}
                        <td className="p-4 whitespace-nowrap">
                          <span
                            title={
                              contact.subscribed
                                ? 'Will receive a broadcast sent to an audience they belong to.'
                                : contact.unsubscribedAt
                                  ? `Opted out on ${formatDateTime(contact.unsubscribedAt)}.`
                                  : 'Opted out.'
                            }
                            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold ${
                              contact.subscribed
                                ? 'bg-olive/15 text-[#3F462F] border border-olive/30'
                                : 'bg-warm-taupe text-graphite border border-[#D6D0C4]'
                            }`}
                          >
                            {contact.subscribed ? (
                              <Check className="w-3 h-3" aria-hidden="true" />
                            ) : (
                              <BellOff className="w-3 h-3" aria-hidden="true" />
                            )}
                            {contact.subscribed ? 'Subscribed' : 'Unsubscribed'}
                          </span>
                          {contact.bouncedAt && (
                            <span
                              title={`Mail to this address bounced on ${formatDateTime(contact.bouncedAt)}. It is left out of every send.`}
                              className="block mt-1 w-fit px-2.5 py-1 rounded-full text-[11px] font-bold bg-red-100 text-red-800 border border-red-300"
                            >
                              Bounced
                            </span>
                          )}
                        </td>

                        <td className="p-4 text-xs whitespace-nowrap">
                          {formatDateTime(contact.lastSeenAt)}
                        </td>

                        <td className="p-4">
                          <div className="flex items-center justify-end gap-1">
                            {contact.subscribed ? (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => changeSubscription(contact, false)}
                                aria-label={`Unsubscribe ${contact.email}`}
                                title="Unsubscribe"
                                className="pawtx-icon-btn disabled:opacity-50"
                              >
                                <BellOff className="w-4 h-4" aria-hidden="true" />
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => changeSubscription(contact, true)}
                                aria-label={`Put ${contact.email} back on the mailing list`}
                                title="Resubscribe — only if they asked"
                                className="pawtx-icon-btn disabled:opacity-50"
                              >
                                <RotateCcw className="w-4 h-4" aria-hidden="true" />
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDelete(contact)}
                              aria-label={`Delete ${contact.email} from the mailing list`}
                              title="Delete from the list"
                              className="pawtx-icon-btn-accent disabled:opacity-50"
                            >
                              <Trash2 className="w-4 h-4" aria-hidden="true" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : view === 'lists' ? (
        <ListsPanel
          lists={lists}
          isLoading={isLoadingLists}
          onReload={loadLists}
          onWriteTo={(listId) => {
            // Straight into the composer with this list chosen. The three
            // clicks it saves are not the point: picking the list again from a
            // dropdown is where somebody picks the one above it.
            setAudience('list');
            setAudienceListId(listId);
            setOutcome(null);
            setSendError(null);
            setView('compose');
          }}
        />
      ) : (
        <>
          {!emailEnabled ? (
            /*
             * Outbound mail is off at build time, so there is no composer here
             * at all rather than a composer with a dead button. A draft this
             * screen cannot send is a draft somebody will write, press Send
             * on, and believe went out — the same reason DonationWidget shows
             * an address instead of a button it cannot honour. Collecting
             * addresses is the half of this feature that works without
             * Resend, so the other view is untouched.
             */
            <div className="bg-aged-paper rounded-2xl p-6 border border-warm-taupe">
              <div className="flex items-start gap-3">
                <AlertCircle
                  className="w-5 h-5 text-terracotta mt-0.5 shrink-0"
                  aria-hidden="true"
                />
                <div className="space-y-2">
                  <h3 className="text-lg font-serif font-bold text-graphite">
                    Outbound email is not configured yet
                  </h3>
                  <p className="text-sm text-charcoal leading-relaxed">
                    Nothing can be sent from here until the site is built with email turned on.
                    That means <strong>RESEND_API_KEY</strong> in the Edge Function secrets, the{' '}
                    <strong>send-broadcast</strong> function deployed, and{' '}
                    <strong>VITE_EMAIL_ENABLED=true</strong> in the build environment — the GitHub
                    Actions one as well as a local <code>.env.local</code>, or production stays
                    off whatever development shows.
                  </p>
                  <p className="text-sm text-charcoal leading-relaxed">
                    The list itself keeps working in the meantime: addresses are still collected,
                    still exportable, and an unsubscribe still holds. Nothing is lost by waiting.
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div className="pawtx-card">
              <div>
                <label className="pawtx-label" htmlFor="broadcast-subject">
                  Subject
                </label>
                <input
                  id="broadcast-subject"
                  type="text"
                  maxLength={200}
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  disabled={isSending}
                  className="pawtx-field"
                />
              </div>

              <div>
                <label className="pawtx-label" htmlFor="broadcast-body">
                  Message
                </label>
                <textarea
                  id="broadcast-body"
                  rows={12}
                  maxLength={20000}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  disabled={isSending}
                  aria-describedby="broadcast-body-help"
                  className="pawtx-field"
                />
                <p id="broadcast-body-help" className="text-xs text-charcoal mt-1 leading-relaxed">
                  Plain text — not Markdown, not HTML. A blank line starts a new paragraph, bare
                  links become clickable, and <code>{'{{name}}'}</code> is replaced with each
                  person&rsquo;s first name (or &ldquo;friend&rdquo;, &ldquo;amigo&rdquo; in
                  Spanish, where the list has no name for them). The unsubscribe footer is added
                  for you, in that person&rsquo;s language.
                </p>
              </div>

              <div>
                <label className="pawtx-label" htmlFor="broadcast-audience">
                  Send to
                </label>
                {/* One control for both kinds of audience, with the lists in
                    their own group. A second dropdown that only appears once
                    "a list" is chosen is one more state to get wrong, and the
                    count belongs beside the name either way. The value for a
                    list carries its id, which is why it is parsed below
                    rather than cast. */}
                <select
                  id="broadcast-audience"
                  value={audience === 'list' ? `list:${audienceListId}` : audience}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw.startsWith('list:')) {
                      setAudience('list');
                      setAudienceListId(raw.slice('list:'.length));
                    } else {
                      setAudience(raw as BroadcastAudience);
                      setAudienceListId('');
                    }
                    setOutcome(null);
                  }}
                  disabled={isSending}
                  className="pawtx-field"
                >
                  {AUDIENCES.map(({ value, label }) => {
                    const count = counts[value];
                    return (
                      <option key={value} value={value}>
                        {label}
                        {value === 'single'
                          ? ''
                          : count === undefined
                            ? ' — counting…'
                            : ` — ${count} ${count === 1 ? 'address' : 'addresses'}`}
                      </option>
                    );
                  })}

                  {lists.length > 0 && (
                    <optgroup label="Lists you made">
                      {lists.map((list) => (
                        <option key={list.id} value={`list:${list.id}`}>
                          {list.name} — {list.sendableCount}{' '}
                          {list.sendableCount === 1 ? 'address' : 'addresses'}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
                {audienceHint && <p className="text-xs text-charcoal mt-1">{audienceHint}</p>}
              </div>

              {audience === 'single' && (
                <div>
                  <label className="pawtx-label" htmlFor="broadcast-single">
                    Address
                  </label>
                  {/* A search against the whole list, not a datalist of
                      whatever the addresses screen had loaded — and
                      deliberately still not a check. Typing an address in full
                      is allowed: the real rule lives in the function, which
                      writes only to an address already on the list, because a
                      send-to-anybody box would turn a stolen admin session
                      into an open relay. */}
                  <ContactPicker
                    id="broadcast-single"
                    value={audienceEmail}
                    onChange={setAudienceEmail}
                    disabled={isSending}
                    describedBy="broadcast-single-help"
                  />
                  <p id="broadcast-single-help" className="text-xs text-charcoal mt-1">
                    Has to be an address already on the list — anything else is refused. Start
                    typing to search every address, not just the ones on the other tab.
                  </p>
                </div>
              )}

              {sendError && (
                <div role="alert" className="pawtx-callout">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span className="font-semibold">{sendError}</span>
                </div>
              )}

              {testSent && (
                <div className="pawtx-callout-olive">
                  <Check className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span className="font-semibold">
                    Test sent to {adminEmail ?? 'the address on your own account'}. Nobody on the
                    list received it.
                  </span>
                </div>
              )}

              {progress && (
                <div role="status" aria-live="polite" className="space-y-2">
                  <p className="text-xs font-bold uppercase tracking-wider text-charcoal">
                    Sending — {progress.sent} of {progress.total} sent
                    {progress.failed > 0 ? `, ${progress.failed} failed` : ''}
                  </p>
                  <div className="h-2 rounded-full bg-warm-taupe overflow-hidden">
                    <div
                      className="h-full bg-terracotta transition-[width] duration-300"
                      style={{
                        width: `${
                          progress.total > 0
                            ? Math.min(
                                100,
                                Math.round(
                                  ((progress.sent + progress.failed) / progress.total) * 100
                                )
                              )
                            : 0
                        }%`
                      }}
                    />
                  </div>
                  {/* This browser asks the function for the next batch each
                      time it returns, so the tab has to stay open until the
                      bar fills: an Edge Function cannot run for the length of
                      a thousand-address send, and hands back what is left
                      rather than being killed partway. */}
                  <p className="text-xs text-charcoal">Leave this tab open until it finishes.</p>
                </div>
              )}

              {outcome && !isSending && (
                <div
                  role="status"
                  className={outcome.failed > 0 ? 'pawtx-callout' : 'pawtx-callout-olive'}
                >
                  {outcome.failed > 0 ? (
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  ) : (
                    <Check className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                  )}
                  <span className="font-semibold">
                    {outcome.sent} of {outcome.total} sent
                    {outcome.failed > 0
                      ? `, ${outcome.failed} failed — the campaign below carries the error.`
                      : '.'}
                  </span>
                </div>
              )}

              <div className="flex items-center gap-3 flex-wrap">
                <button
                  type="button"
                  onClick={handleSend}
                  disabled={isSending || !canCompose}
                  className="pawtx-cta flex items-center gap-2 disabled:cursor-not-allowed"
                >
                  <Send className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{isSending ? 'Sending…' : 'Send'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleTest}
                  disabled={isSending || isTesting || !canCompose}
                  className="pawtx-cta-outline disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isTesting ? 'Sending test…' : 'Send test to myself'}
                </button>

                <p className="text-xs text-charcoal">
                  {audience === 'single'
                    ? 'One address.'
                    : plannedCount === undefined
                      ? 'The recipient count could not be read.'
                      : `${plannedCount} ${plannedCount === 1 ? 'person' : 'people'} would receive this.`}
                </p>
              </div>
            </div>
          )}

          <section className="space-y-3">
            <h3 className="text-sm font-bold uppercase tracking-wider text-charcoal">
              Recent sends
            </h3>

            {campaigns.length === 0 ? (
              <div className="bg-aged-paper rounded-2xl p-6 border border-warm-taupe">
                <p className="text-sm text-charcoal">Nothing has been sent from here yet.</p>
              </div>
            ) : (
              <div className="space-y-2">
                {campaigns.map((campaign) => {
                  const status = CAMPAIGN_STATUS[campaign.status];

                  return (
                    <div
                      key={campaign.id}
                      className="bg-aged-paper border border-warm-taupe rounded-2xl p-4"
                    >
                      <div className="flex items-start justify-between gap-3 flex-wrap">
                        <div className="min-w-0">
                          <div className="font-bold text-sm text-graphite break-words">
                            {campaign.subject}
                            {campaign.isTest && (
                              <span className="ml-2 px-2 py-0.5 rounded-full text-3xs font-bold uppercase tracking-wider bg-parchment text-charcoal border border-warm-taupe">
                                Test
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-charcoal mt-0.5">
                            {audienceLabel(campaign.audience)}
                            {campaign.audienceEmail ? ` · ${campaign.audienceEmail}` : ''}
                            {/* The name the campaign stored, not a lookup: the
                                list may well have been deleted since, and this
                                row is the record of where the letter went. */}
                            {campaign.audienceListName ? ` · ${campaign.audienceListName}` : ''} ·{' '}
                            {formatDateTime(campaign.createdAt)}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0 flex-wrap">
                          <span
                            className={`px-2.5 py-1 rounded-full text-[11px] font-bold ${status.className}`}
                          >
                            {status.label}
                          </span>
                          <span className="text-xs text-charcoal whitespace-nowrap">
                            {campaign.sentCount} of {campaign.recipientCount} sent
                            {campaign.failedCount > 0 ? ` · ${campaign.failedCount} failed` : ''}
                          </span>
                        </div>
                      </div>

                      {/* Kept verbatim. Whoever reads this is working out why
                          an email did not arrive, and a tidied-up version of
                          the provider's answer is no use to them. */}
                      {campaign.lastError && (
                        <p className="text-xs text-terracotta font-semibold mt-2 break-words">
                          {campaign.lastError}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
};
