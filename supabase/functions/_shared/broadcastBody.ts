/**
 * Turning one admin's typed message into the two bodies a bulk email needs.
 *
 * The compose box is a plain textarea — not Markdown, not HTML. The people who
 * write these letters write the rest of the organisation's post in Word, and a
 * stray asterisk or a quoted angle bracket must neither reach a subscriber as
 * markup nor vanish from the message on the way. So everything typed is text,
 * escaped once, and the only structure read out of it is the structure a typist
 * already uses: a blank line starts a paragraph, a single newline is a line
 * break, and something beginning with http:// is a link.
 *
 * This lives in _shared with one caller today. `send-broadcast` is almost
 * entirely about ordering, resuming and pacing a send; none of that has
 * anything to say about wording, and reading either concern was getting harder
 * because the other was in the way. Every function here is pure — given the
 * same contact it returns the same bytes — which is also the only part of a
 * broadcast that can be checked without a campaign row and an API key.
 */

import { escapeHtml } from './email.ts';

export type ContactLanguage = 'en' | 'es';

/**
 * What `{{name}}` becomes for somebody whose name was never recorded.
 *
 * A donation made through Stripe Checkout can arrive with no name on it at
 * all, and a form can be filled in with initials, so this is a normal case
 * rather than a broken one. "Hi ," and "Dear Valued Supporter," are both worse
 * than a word a human would actually use.
 */
const FALLBACK_NAME: Record<ContactLanguage, string> = {
  en: 'friend',
  es: 'amigo'
};

/**
 * The footer every broadcast carries, in the language the contact was recorded
 * in.
 *
 * The "why you are getting this" line is not decoration: a bulk message that
 * does not say how the address was obtained reads as spam to the reader and to
 * Gmail, and this list is fed by seven different things the person actually
 * did. The unsubscribe line is the visible half of the same promise the
 * List-Unsubscribe header makes to the mail client.
 */
const FOOTER: Record<ContactLanguage, { why: string; action: string }> = {
  en: {
    why:
      'You are receiving this because you registered for an event, volunteered, ' +
      'donated or wrote to Peace Academy of West Texas.',
    action: 'Unsubscribe from these emails'
  },
  es: {
    why:
      'Recibes este mensaje porque te registraste en un evento, fuiste voluntario, ' +
      'donaste o escribiste a Peace Academy of West Texas.',
    action: 'Cancelar la suscripción a estos correos'
  }
};

/**
 * A bare URL in the typed text, ending at the first whitespace.
 *
 * The scheme is required on purpose. A linkifier that takes anything with a
 * dot in it turns "Odessa, TX. Everyone is welcome" into a link to tx.everyone,
 * and the admin has no way to say they did not mean that. Typing `http://` is
 * the admin saying they did.
 */
const BARE_URL = /https?:\/\/[^\s<>"']+/g;

/** Trailing characters far likelier to belong to the sentence than to the URL. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"]+$/;

const NAME_TOKEN = /\{\{\s*name\s*\}\}/g;

/** Where a paragraph ends: one blank line, however much trailing space it has. */
const PARAGRAPH_BREAK = /\n[ \t]*\n+/;

/**
 * The name to greet this contact by.
 *
 * First word only — the lists these addresses come from hold full names, and
 * "Hi Maria Elena Rodriguez," is a mail merge talking, not a person. A single
 * character is treated as no name at all, because "J Smith" greeted as "Hi J,"
 * is worse than the fallback.
 */
export function greetingName(fullName: string | null, language: ContactLanguage): string {
  const first = (fullName ?? '').trim().split(/\s+/)[0] ?? '';
  return first.length > 1 ? first : FALLBACK_NAME[language];
}

/**
 * Escapes a block of typed text and turns the URLs in it into links.
 *
 * Both sides of the anchor are escaped, and that is not belt-and-braces: an
 * `&` in a query string has to be written `&amp;` inside an href attribute to
 * arrive at the server as a single `&`, and the reader should see the same
 * string that the link goes to. Everything outside a URL is escaped by the
 * same pass, so nothing typed can open a tag.
 */
function linkify(text: string): string {
  let html = '';
  let cursor = 0;

  for (const match of text.matchAll(BARE_URL)) {
    const raw = match[0];
    const start = match.index ?? 0;
    // "Details at https://pawtx.org/events." — the full stop is the sentence's.
    const href = raw.replace(TRAILING_PUNCTUATION, '');

    html += escapeHtml(text.slice(cursor, start));
    html += `<a href="${escapeHtml(href)}" style="color:#A64D32;">${escapeHtml(href)}</a>`;
    html += escapeHtml(raw.slice(href.length));
    cursor = start + raw.length;
  }

  return html + escapeHtml(text.slice(cursor));
}

/**
 * Blank-line separated blocks become paragraphs; single newlines inside a block
 * become line breaks, which is what somebody typing an address or a short list
 * means by them.
 *
 * The `<br />` pass has to come after `linkify`, which is what escapes the
 * text: run the other way round the tags it inserts would be escaped into
 * visible `&lt;br /&gt;`. Newlines survive escaping untouched, and a URL can
 * contain no whitespace, so no break can land inside an href.
 */
function paragraphsToHtml(text: string): string {
  return text
    .split(PARAGRAPH_BREAK)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map(
      (block) =>
        `<p style="font-size:15px;line-height:1.7;margin:0 0 16px;">${linkify(block).replace(
          /\n/g,
          '<br />'
        )}</p>`
    )
    .join('\n');
}

export interface BroadcastCopyInput {
  subject: string;
  body: string;
  language: ContactLanguage;
  fullName: string | null;
  /**
   * The page a reader is sent to, on the organisation's own site.
   *
   * Not the Edge Function URL. Supabase rewrites an HTML response from a
   * function to `text/plain`, so that address shows somebody the markup
   * instead of a button; the function URL belongs in the List-Unsubscribe
   * header, where only a mail client reads it. See the note in
   * supabase/functions/email-unsubscribe/index.ts.
   */
  unsubscribePageUrl: string;
}

export interface BroadcastCopy {
  /** The subject line, with `{{name}}` resolved. */
  subject: string;
  /** The message body, for `emailLayout()` to wrap. */
  bodyHtml: string;
  /** The plain-text alternative, carrying the same footer and address. */
  text: string;
}

export function renderBroadcast(input: BroadcastCopyInput): BroadcastCopy {
  const language: ContactLanguage = input.language === 'es' ? 'es' : 'en';
  const name = greetingName(input.fullName, language);

  // Substituted into the raw text, before anything is escaped, so that a name
  // with an apostrophe in it is escaped exactly once on the way out rather
  // than reaching the reader as `O&#39;Brien`.
  // A function replacement, not a string one: `$&`, `$'` and `$1` are special
  // in a string replacement, and the name comes from whatever somebody typed
  // into a public form. A surname of `$&` would otherwise paste `{{name}}`
  // back into the letter.
  const body = input.body.replace(NAME_TOKEN, () => name);
  // The subject gets the same treatment. Somebody who writes "{{name}}, come
  // to Saturday's dinner" in the box above the message meant the same thing
  // there, and a subject line reading literally "{{name}}" is the single most
  // visible way for this feature to embarrass the organisation.
  const subject = input.subject.replace(NAME_TOKEN, () => name);

  const footer = FOOTER[language];

  const bodyHtml = `
        ${paragraphsToHtml(body)}
        <p style="font-size:12px;color:#5A5A5A;line-height:1.6;margin:28px 0 0;">
          ${escapeHtml(footer.why)}<br />
          <a href="${escapeHtml(input.unsubscribePageUrl)}" style="color:#A64D32;">${escapeHtml(
            footer.action
          )}</a>
        </p>
  `;

  // The last two lines repeat what `emailLayout` already renders in HTML. They
  // are written out again because that helper only speaks HTML and a reader
  // whose client shows the text part must still see a postal address — it is
  // what CAN-SPAM asks of a commercial bulk message, and the one piece of the
  // footer that cannot be a link.
  const text = [
    body.trim(),
    '',
    '--',
    footer.why,
    `${footer.action}: ${input.unsubscribePageUrl}`,
    '',
    'Peace Academy of West Texas - 3411 Brentwood Dr, Odessa, TX 79762',
    '501(c)(3) non-profit - Engaging Minds, Building Community'
  ].join('\n');

  return { subject, bodyHtml, text };
}
