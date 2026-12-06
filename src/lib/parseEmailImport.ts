/**
 * Turning a pasted block of addresses into rows worth importing.
 *
 * Nobody types a hundred addresses one at a time, so the panel takes whatever
 * somebody has: a column copied out of a spreadsheet, a CSV exported from the
 * old mail tool, the To: line of a message forwarded round the committee. The
 * three arrive in genuinely different shapes and this file is where that
 * untidiness stops — everything downstream handles one address, one name, one
 * language.
 *
 * Pure, and kept out of the component on purpose: this is the part of the
 * import with rules worth reading, and the part that has to be reasoned about
 * before a hundred addresses are written anywhere. It touches no network, no
 * store and no Supabase client.
 */

/** One address the import is prepared to send to `admin_add_email_contact`. */
export interface ImportCandidate {
  /** Folded to lower case here, the same way the database stores it. */
  email: string;
  fullName: string | null;
  /** Null means "not stated" — the contact keeps whatever language it has. */
  language: 'en' | 'es' | null;
  /** 1-based, so the preview can say which line of the paste was wrong. */
  line: number;
}

export type ImportRejectionReason = 'no-address' | 'not-an-address' | 'too-long';

/** A line the parser could not turn into an address, kept with its text. */
export interface ImportRejection {
  raw: string;
  line: number;
  reason: ImportRejectionReason;
}

export interface ParsedImport {
  rows: ImportCandidate[];
  rejected: ImportRejection[];
  /**
   * How many times an address repeated inside the paste itself.
   *
   * Not an error and not a rejection: a column copied out of a spreadsheet
   * routinely has the same person twice. The first occurrence is kept, the
   * rest are counted, and the count is shown so nobody is left wondering why
   * 104 lines became 100 addresses.
   */
  repeated: number;
}

/**
 * Deliberately stricter than the database.
 *
 * `email_contact_upsert` accepts anything with an `@` in the middle, no
 * whitespace and 254 characters or less — correct for a trigger, whose job is
 * to let a donation through rather than to audit an address. An import is the
 * opposite situation: a hundred addresses arrive at once, nobody will read
 * them, and `ana@gmail` (a real typo, and one the database would happily
 * store) becomes a permanent bounce nobody traces back to this paste. So a
 * dot in the domain is required here, where there is still somebody watching.
 *
 * The single "Add address" form keeps the looser rule, because there the
 * person typing can see what they typed.
 */
const EMAIL_PATTERN = /^[^\s@,;:<>()"'\\]+@[^\s@,;:<>()"'\\.]+(\.[^\s@,;:<>()"'\\.]+)+$/;

/** Mirrors the CHECK on `email_contacts.email`. */
const MAX_EMAIL_LENGTH = 254;

/**
 * Mirrors `email_contact_upsert`, which truncates at 120 rather than failing.
 *
 * Done here as well so the preview shows the name that will actually be
 * stored, instead of the full one the database is about to shorten.
 */
const MAX_NAME_LENGTH = 120;

/** Fields are separated by any of these, which covers CSV, TSV and Outlook. */
const FIELD_SEPARATORS = /[,;\t]/;

/** What a spreadsheet's first row looks like when it is a header, not data. */
const HEADER_PATTERN = /^(e[-\s]?mail|email_address|address|correo)$/i;

const LANGUAGE_WORDS: Record<string, 'en' | 'es'> = {
  en: 'en',
  eng: 'en',
  english: 'en',
  ingles: 'en',
  es: 'es',
  esp: 'es',
  spanish: 'es',
  espanol: 'es',
  'español': 'es'
};

/**
 * Splits one line into fields, honouring double quotes.
 *
 * A name with a comma in it — "Ramirez, Ana" — is the whole reason CSV has
 * quoting, and a parser that ignores it turns that line into an address and a
 * fragment. Minimal on purpose: no escaped quotes, no embedded newlines.
 * Anything that needs those is a spreadsheet, and a spreadsheet can export a
 * column of addresses.
 */
function splitFields(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let quoted = false;

  for (const char of line) {
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && FIELD_SEPARATORS.test(char)) {
      fields.push(current);
      current = '';
      continue;
    }
    current += char;
  }

  fields.push(current);
  return fields.map((field) => field.trim());
}

/**
 * The address inside one field, or null.
 *
 * `Ana Ramirez <ana@example.org>` is what every mail client puts on the
 * clipboard, and the angle brackets are the reliable part of it: whatever is
 * inside them is the address, whatever is outside is the name.
 */
function extractEmail(field: string): string | null {
  const bracketed = field.match(/<([^<>]+)>/);
  const candidate = (bracketed ? bracketed[1] : field).trim().toLowerCase();
  return candidate.length > 0 ? candidate : null;
}

/** The name in front of a bracketed address, if there is one. */
function extractName(field: string): string | null {
  const bracketed = field.match(/^([^<>]*)<[^<>]+>\s*$/);
  const name = bracketed?.[1]?.trim().replace(/^["']|["']$/g, '').trim();
  return name && name.length > 0 ? name : null;
}

function cleanName(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().replace(/^["']|["']$/g, '').trim();
  if (trimmed.length === 0) return null;
  // An address in the name column is a column that was mislabelled, not a
  // name. Storing it would put a second copy of the address where the panel
  // shows people's names — and `@` rather than "is a valid address", because a
  // mistyped one is still not somebody's name.
  if (trimmed.includes('@')) return null;
  return trimmed.slice(0, MAX_NAME_LENGTH);
}

function readLanguage(value: string | null | undefined): 'en' | 'es' | null {
  if (!value) return null;
  return LANGUAGE_WORDS[value.trim().toLowerCase()] ?? null;
}

/**
 * Everything usable in a pasted block, in the order it was pasted.
 *
 * One rule decides every shape: **the field with an `@` in it is the address**,
 * and of whatever else is on the line, a field that reads as a language is the
 * language and the next one is the name. So all of these work, and none of
 * them needs a setting:
 *
 *   ana@example.org
 *   ana@example.org, Ana Ramirez
 *   ana@example.org, Ana Ramirez, es
 *   Ana Ramirez, ana@example.org          (a spreadsheet with the name first)
 *   Ana Ramirez <ana@example.org>
 *   ana@example.org, bob@example.org      (a To: line)
 *
 * Several fields with an `@` means the line is a list of addresses, and
 * nothing on it is a name — that is the To:-line case, which is the one people
 * actually paste. The cost is that a name containing an `@` is not importable,
 * and it shows up in the preview as a rejected line rather than vanishing.
 *
 * A leading `#` comments a line out, and a first line reading `email` is
 * dropped as a spreadsheet header rather than reported as a bad address.
 */
export function parseEmailImport(text: string): ParsedImport {
  const rows: ImportCandidate[] = [];
  const rejected: ImportRejection[] = [];
  const seen = new Set<string>();
  let repeated = 0;

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let sawContent = false;

  const accept = (
    field: string,
    name: string | null,
    language: 'en' | 'es' | null,
    raw: string,
    lineNumber: number
  ) => {
    const email = extractEmail(field);

    if (!email) {
      rejected.push({ raw, line: lineNumber, reason: 'no-address' });
      return;
    }
    if (email.length > MAX_EMAIL_LENGTH) {
      rejected.push({ raw, line: lineNumber, reason: 'too-long' });
      return;
    }
    if (!EMAIL_PATTERN.test(email)) {
      rejected.push({ raw, line: lineNumber, reason: 'not-an-address' });
      return;
    }
    if (seen.has(email)) {
      repeated += 1;
      return;
    }

    seen.add(email);
    rows.push({ email, fullName: cleanName(name), language, line: lineNumber });
  };

  lines.forEach((rawLine, index) => {
    const line = rawLine.trim();
    const lineNumber = index + 1;

    if (line.length === 0 || line.startsWith('#')) return;

    const fields = splitFields(line).filter((field) => field.length > 0);
    const first = fields[0] ?? '';

    // Only ever the first line with anything on it, and only when it is not
    // itself an address: a header row is a header row, but somebody whose
    // address sits in the first cell must not lose it to this check.
    if (!sawContent && !first.includes('@') && HEADER_PATTERN.test(first)) {
      sawContent = true;
      return;
    }
    sawContent = true;

    // An `@` is the test, not validity. A field holding `ana@gmail` is a
    // mistyped address and has to be reported as one; treating it as a name
    // because it fails the pattern would file the typo under somebody's name
    // and lose the address silently.
    const addressFields = fields.filter((field) => field.includes('@'));

    if (addressFields.length === 0) {
      rejected.push({ raw: line, line: lineNumber, reason: 'no-address' });
      return;
    }

    if (addressFields.length > 1) {
      for (const field of addressFields) {
        accept(field, extractName(field), null, line, lineNumber);
      }
      return;
    }

    const addressField = addressFields[0];
    const others = fields.filter((field) => field !== addressField);
    // Searched for rather than read off a fixed position, so a column order
    // nobody warned us about still lands in the right place.
    const languageField = others.find((field) => readLanguage(field) !== null);
    const nameField = others.find((field) => field !== languageField);

    accept(
      addressField,
      extractName(addressField) ?? nameField ?? null,
      readLanguage(languageField),
      line,
      lineNumber
    );
  });

  return { rows, rejected, repeated };
}

/** What the preview says went wrong with a line, in words. */
export const REJECTION_TEXT: Record<ImportRejectionReason, string> = {
  'no-address': 'No address on this line',
  'not-an-address': 'Not a usable address — check for a missing dot or a stray character',
  'too-long': `Longer than ${MAX_EMAIL_LENGTH} characters`
};
