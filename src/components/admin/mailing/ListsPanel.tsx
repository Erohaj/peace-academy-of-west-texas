import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  BellOff,
  ChevronDown,
  ChevronRight,
  Pencil,
  Plus,
  Search,
  Send,
  Trash2,
  UserMinus,
  X
} from 'lucide-react';
import {
  createEmailList,
  deleteEmailList,
  fetchListMembers,
  isDuplicateName,
  removeContactsFromList,
  updateEmailList
} from '../../../lib/api/emailLists';
import type { EmailContact, EmailList } from '../../../types';

/**
 * Lists somebody made, and who is in them.
 *
 * The distinction this screen has to keep visible is between a list and a
 * subscription. Being in a list is a grouping staff wrote down; being
 * subscribed is a decision the person made. So every list shows two numbers —
 * how many people are in it, and how many of them a send would actually reach
 * — and an unsubscribed member is shown, greyed, rather than hidden or
 * removed. Quietly dropping them would leave an admin comparing "19 people"
 * against a send that went to 16 with nothing on screen to explain it.
 */

/** Members loaded when a list is opened. More than this needs the CSV. */
const MEMBER_LIMIT = 500;

interface ListsPanelProps {
  lists: EmailList[];
  isLoading: boolean;
  /** Reloads the lists and their counts after anything here changes them. */
  onReload: () => void | Promise<void>;
  /** Takes the admin to the composer with this list already chosen. */
  onWriteTo: (listId: string) => void;
}

export const ListsPanel: React.FC<ListsPanelProps> = ({
  lists,
  isLoading,
  onReload,
  onWriteTo
}) => {
  const [isCreating, setIsCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');

  const [openId, setOpenId] = useState<string | null>(null);
  const [members, setMembers] = useState<EmailContact[]>([]);
  const [isLoadingMembers, setIsLoadingMembers] = useState(false);
  const [memberSearch, setMemberSearch] = useState('');
  const [busyContactId, setBusyContactId] = useState<string | null>(null);

  const visibleMembers = useMemo(() => {
    const needle = memberSearch.trim().toLowerCase();
    if (!needle) return members;
    return members.filter(
      (member) =>
        member.email.includes(needle) || (member.fullName ?? '').toLowerCase().includes(needle)
    );
  }, [members, memberSearch]);

  const openList = async (list: EmailList) => {
    if (openId === list.id) {
      setOpenId(null);
      return;
    }

    setOpenId(list.id);
    setMembers([]);
    setMemberSearch('');
    setIsLoadingMembers(true);
    setError(null);

    try {
      setMembers(await fetchListMembers(list.id, MEMBER_LIMIT));
    } catch (loadError) {
      console.error('[PAWTX] Could not load the list members', loadError);
      setError(`Could not read who is in "${list.name}".`);
    } finally {
      setIsLoadingMembers(false);
    }
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = newName.trim();
    if (!name) return;

    setIsSaving(true);
    setError(null);
    try {
      await createEmailList(name, newDescription);
      setNewName('');
      setNewDescription('');
      setIsCreating(false);
      await onReload();
    } catch (createError) {
      console.error('[PAWTX] Could not create the list', createError);
      setError(
        isDuplicateName(createError)
          ? `There is already a list called "${name}".`
          : 'That list could not be created.'
      );
    } finally {
      setIsSaving(false);
    }
  };

  const saveEdit = async (list: EmailList) => {
    const name = editName.trim();
    if (!name) return;

    setIsSaving(true);
    setError(null);
    try {
      await updateEmailList(list.id, { name, description: editDescription });
      setEditingId(null);
      await onReload();
    } catch (saveError) {
      console.error('[PAWTX] Could not rename the list', saveError);
      setError(
        isDuplicateName(saveError)
          ? `There is already a list called "${name}".`
          : 'That change could not be saved.'
      );
    } finally {
      setIsSaving(false);
    }
  };

  const remove = async (list: EmailList) => {
    /*
     * Worth a prompt, and worth one that says what is *not* lost. Deleting a
     * list is forgetting a grouping; the addresses themselves stay exactly
     * where they are, and so does every campaign already sent to it, which
     * keeps its own copy of the name. Somebody who thinks this deletes people
     * will never press it, and somebody who thinks it is harmless will press
     * it without reading — the sentence has to rule out both.
     */
    const confirmed = window.confirm(
      `Delete the list "${list.name}"?\n\n` +
        `The ${list.memberCount} ${list.memberCount === 1 ? 'address' : 'addresses'} in it stay ` +
        'on the mailing list — only the grouping is forgotten. Emails already sent to this list ' +
        'keep their record of it.'
    );
    if (!confirmed) return;

    setIsSaving(true);
    setError(null);
    try {
      await deleteEmailList(list.id);
      if (openId === list.id) setOpenId(null);
      await onReload();
    } catch (deleteError) {
      console.error('[PAWTX] Could not delete the list', deleteError);
      setError('That list could not be deleted.');
    } finally {
      setIsSaving(false);
    }
  };

  const removeMember = async (list: EmailList, contact: EmailContact) => {
    setBusyContactId(contact.id);
    setError(null);
    try {
      await removeContactsFromList(list.id, [contact.id]);
      setMembers((current) => current.filter((member) => member.id !== contact.id));
      await onReload();
    } catch (removeError) {
      console.error('[PAWTX] Could not remove a list member', removeError);
      setError('That person could not be taken out of the list.');
    } finally {
      setBusyContactId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <p className="text-xs text-charcoal leading-relaxed max-w-2xl">
          A list is a group you put together yourself — the people from one workshop, the parents
          of one class — and it can be written to as its own audience, as often as you like.
          Being in a list is not the same as being subscribed: somebody who opted out stays in the
          list and is still never written to, which is why each list shows both numbers.
        </p>

        <button
          type="button"
          onClick={() => setIsCreating((open) => !open)}
          aria-expanded={isCreating}
          className="py-2 px-4 rounded-full font-bold text-xs uppercase tracking-widest text-graphite bg-parchment hover:bg-warm-taupe border border-warm-taupe transition-colors cursor-pointer flex items-center gap-2 shrink-0"
        >
          {isCreating ? (
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          ) : (
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          )}
          <span>{isCreating ? 'Cancel' : 'New list'}</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="pawtx-callout">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="font-semibold">{error}</span>
        </div>
      )}

      {isCreating && (
        <form onSubmit={create} className="pawtx-card">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="pawtx-label" htmlFor="mailing-list-name">
                Name
              </label>
              <input
                id="mailing-list-name"
                type="text"
                required
                maxLength={80}
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="Thursday reading group"
                className="pawtx-field"
              />
            </div>
            <div>
              <label className="pawtx-label" htmlFor="mailing-list-description">
                What it is for (optional)
              </label>
              <input
                id="mailing-list-description"
                type="text"
                maxLength={300}
                value={newDescription}
                onChange={(event) => setNewDescription(event.target.value)}
                className="pawtx-field"
              />
            </div>
          </div>

          <p className="text-xs text-charcoal">
            Add people to it from the Addresses tab — tick the rows and choose this list — or by
            importing a block of addresses straight into it.
          </p>

          <button type="submit" disabled={isSaving} className="pawtx-cta">
            {isSaving ? 'Saving…' : 'Create the list'}
          </button>
        </form>
      )}

      {isLoading && <p className="text-xs text-charcoal">Loading…</p>}

      {!isLoading && lists.length === 0 && (
        <div className="bg-aged-paper rounded-2xl p-6 border border-warm-taupe">
          <p className="text-sm text-charcoal">
            No lists yet. The five built-in audiences — everyone, attendees, donors, volunteers,
            enquiries — cover the questions the database can answer by itself; a list is for the
            ones it cannot, like the fourteen people who came to one workshop.
          </p>
        </div>
      )}

      {lists.map((list) => {
        const isOpen = openId === list.id;
        const isEditing = editingId === list.id;
        const silent = list.memberCount - list.sendableCount;

        return (
          <div key={list.id} className="bg-aged-paper border border-warm-taupe rounded-2xl">
            <div className="p-4 flex items-start justify-between gap-3 flex-wrap">
              <div className="min-w-0 flex-1">
                {isEditing ? (
                  <div className="space-y-2">
                    <input
                      type="text"
                      maxLength={80}
                      value={editName}
                      onChange={(event) => setEditName(event.target.value)}
                      aria-label={`Rename ${list.name}`}
                      className="pawtx-field"
                    />
                    <input
                      type="text"
                      maxLength={300}
                      value={editDescription}
                      onChange={(event) => setEditDescription(event.target.value)}
                      aria-label={`What "${list.name}" is for`}
                      placeholder="What it is for (optional)"
                      className="pawtx-field"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void saveEdit(list)}
                        disabled={isSaving}
                        className="pawtx-cta"
                      >
                        {isSaving ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="pawtx-cta-outline"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void openList(list)}
                      aria-expanded={isOpen}
                      className="flex items-center gap-2 text-left cursor-pointer group"
                    >
                      {isOpen ? (
                        <ChevronDown className="w-4 h-4 text-charcoal shrink-0" aria-hidden="true" />
                      ) : (
                        <ChevronRight
                          className="w-4 h-4 text-charcoal shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <span className="font-bold text-sm text-graphite group-hover:text-terracotta break-words">
                        {list.name}
                      </span>
                    </button>

                    {list.description && (
                      <p className="text-xs text-charcoal mt-1 ml-6 break-words">
                        {list.description}
                      </p>
                    )}

                    {/* Two numbers, and the gap between them named. "19
                        people, 16 can be written to" is the whole story; a
                        single figure would be read as both. */}
                    <p className="text-xs text-charcoal mt-1 ml-6">
                      {list.memberCount} {list.memberCount === 1 ? 'person' : 'people'} ·{' '}
                      {list.sendableCount} can be written to
                      {silent > 0 && (
                        <span className="text-terracotta">
                          {' '}
                          · {silent} unsubscribed or bouncing
                        </span>
                      )}
                    </p>
                  </>
                )}
              </div>

              {!isEditing && (
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => onWriteTo(list.id)}
                    disabled={list.sendableCount === 0}
                    title={
                      list.sendableCount === 0
                        ? 'Nobody in this list can be written to'
                        : `Write to "${list.name}"`
                    }
                    aria-label={`Write to ${list.name}`}
                    className="pawtx-icon-btn disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Send className="w-4 h-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingId(list.id);
                      setEditName(list.name);
                      setEditDescription(list.description ?? '');
                      setError(null);
                    }}
                    aria-label={`Rename ${list.name}`}
                    title="Rename"
                    className="pawtx-icon-btn"
                  >
                    <Pencil className="w-4 h-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void remove(list)}
                    disabled={isSaving}
                    aria-label={`Delete the list ${list.name}`}
                    title="Delete this list"
                    className="pawtx-icon-btn-accent disabled:opacity-50"
                  >
                    <Trash2 className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>

            {isOpen && (
              <div className="border-t border-warm-taupe p-4 space-y-3">
                {isLoadingMembers ? (
                  <p className="text-xs text-charcoal">Loading…</p>
                ) : members.length === 0 ? (
                  <p className="text-sm text-charcoal">
                    Nobody in this list yet. Tick addresses on the Addresses tab and choose this
                    list, or import a block of them straight into it.
                  </p>
                ) : (
                  <>
                    <div className="relative max-w-sm">
                      <Search
                        className="w-4 h-4 text-charcoal absolute left-3.5 top-3"
                        aria-hidden="true"
                      />
                      <input
                        type="search"
                        value={memberSearch}
                        onChange={(event) => setMemberSearch(event.target.value)}
                        placeholder="Find somebody in this list…"
                        aria-label={`Search inside ${list.name}`}
                        className="pawtx-field-icon"
                      />
                    </div>

                    {members.length === MEMBER_LIMIT && (
                      <p className="text-xs text-charcoal">
                        Showing the {MEMBER_LIMIT} most recently added, which is as many as one
                        request brings back.
                      </p>
                    )}

                    <ul className="divide-y divide-warm-taupe">
                      {visibleMembers.map((member) => (
                        <li
                          key={member.id}
                          className="py-2 flex items-center justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <span className="block text-sm font-bold text-graphite break-all">
                              {member.email}
                            </span>
                            {member.fullName && (
                              <span className="block text-xs text-charcoal">
                                {member.fullName}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            {!member.subscribed && (
                              <span
                                title="Opted out. Still in the list, never written to."
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-3xs font-bold uppercase tracking-wider bg-warm-taupe text-graphite"
                              >
                                <BellOff className="w-3 h-3" aria-hidden="true" />
                                Unsubscribed
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => void removeMember(list, member)}
                              disabled={busyContactId === member.id}
                              aria-label={`Take ${member.email} out of ${list.name}`}
                              title="Take out of this list"
                              className="pawtx-icon-btn disabled:opacity-50"
                            >
                              <UserMinus className="w-4 h-4" aria-hidden="true" />
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>

                    {visibleMembers.length === 0 && (
                      <p className="text-xs text-charcoal">Nobody here matches that.</p>
                    )}

                    {/* Taking somebody out of a list is not an unsubscribe,
                        and this is the screen where the two are easiest to
                        confuse. Removing is "they are not part of this
                        group"; unsubscribing is "do not write to them at
                        all", and it lives on the address itself. */}
                    <p className="text-xs text-charcoal leading-relaxed">
                      Taking somebody out of this list does not unsubscribe them — they stay on
                      the mailing list and will still receive anything sent to an audience they
                      belong to. To stop emailing somebody entirely, unsubscribe them on the
                      Addresses tab.
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
