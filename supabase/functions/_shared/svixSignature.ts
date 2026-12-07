/**
 * Svix webhook signatures, which is the scheme Resend signs its webhooks with.
 *
 * Reimplemented here rather than pulled from npm for the reason every other
 * dependency in these functions is weighed: this runs on the only endpoint in
 * the project that an unauthenticated stranger can POST to and have it write
 * to `email_contacts`. The whole security of that endpoint is these forty
 * lines, so they are worth reading rather than trusting.
 *
 * The scheme, from Svix's own description:
 *
 *   signed content = "<id>.<timestamp>.<raw body>"
 *   signature      = base64( HMAC-SHA256( base64decode(secret minus prefix),
 *                                         signed content ) )
 *
 * and the `svix-signature` header carries a space-delimited list of
 * "<version>,<signature>" entries, of which any one matching is a pass. The
 * list exists so a secret can be rotated without dropping messages: during the
 * overlap both the old and the new signature are sent.
 *
 * The raw body is required. Parsing the JSON and re-serialising it changes the
 * bytes -- key order, spacing, unicode escapes -- and the signature is over
 * the bytes.
 */

export interface SvixHeaders {
  id: string | null;
  timestamp: string | null;
  signature: string | null;
}

/**
 * The same three values go by two sets of names: Svix's own `svix-*` and the
 * Standard Webhooks `webhook-*` they are aliases of. Resend sends the former
 * today; reading both costs nothing and survives them moving.
 */
export function readSvixHeaders(headers: Headers): SvixHeaders {
  return {
    id: headers.get('svix-id') ?? headers.get('webhook-id'),
    timestamp: headers.get('svix-timestamp') ?? headers.get('webhook-timestamp'),
    signature: headers.get('svix-signature') ?? headers.get('webhook-signature')
  };
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < view.length; i += 1) binary += String.fromCharCode(view[i]);
  return btoa(binary);
}

/**
 * Compares without leaking how far the match got through timing. Overkill for
 * a base64 digest and standard practice all the same; the cost is nothing.
 */
function equalsConstantTime(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

export type SvixVerification = { ok: true } | { ok: false; reason: string };

export interface VerifyOptions {
  /** The endpoint's signing secret, with or without the `whsec_` prefix. */
  secret: string;
  headers: SvixHeaders;
  /** The body exactly as received. */
  body: string;
  /**
   * How far out of date a signature may be. Pass 0 to skip the check.
   *
   * Deliberately generous where this is called from, and the reasoning is
   * worth stating: Svix's own libraries default to five minutes, but neither
   * Resend nor Svix documents whether a retried delivery is re-signed with a
   * fresh timestamp or replays the original headers -- and Resend retries at
   * five minutes, thirty minutes, two hours and out to ten. If the headers are
   * replayed, a five-minute window silently drops every retry, which is to say
   * it drops exactly the bounces that arrived while the database was down. The
   * window is a defence against replay of a genuine captured request; every
   * write behind it is set-once and idempotent, so a replay changes nothing.
   * Losing a bounce is the worse failure, so the window is wide.
   */
  toleranceSeconds: number;
  /** Unix seconds. Injectable so the published test vectors can be checked. */
  nowSeconds?: number;
}

export async function verifySvixSignature(options: VerifyOptions): Promise<SvixVerification> {
  const { secret, headers, body, toleranceSeconds } = options;
  const { id, timestamp, signature } = headers;

  if (!id || !timestamp || !signature) return { ok: false, reason: 'missing signature headers' };

  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt)) return { ok: false, reason: 'timestamp is not a number' };

  if (toleranceSeconds > 0) {
    const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - sentAt) > toleranceSeconds) return { ok: false, reason: 'timestamp outside tolerance' };
  }

  const rawSecret = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;

  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      'raw',
      base64ToBytes(rawSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
  } catch {
    // A secret that is not base64 is a configuration error, not a forgery, but
    // it has to fail closed all the same.
    return { ok: false, reason: 'signing secret is not valid base64' };
  }

  const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  const expected = bytesToBase64(await crypto.subtle.sign('HMAC', key, signed));

  // Any v1 entry matching is a pass. Entries of other versions are left alone
  // rather than rejected: a v2 appearing alongside v1 during a scheme change
  // must not make a valid v1 look invalid.
  for (const entry of signature.split(' ')) {
    const comma = entry.indexOf(',');
    if (comma < 0) continue;
    if (entry.slice(0, comma) !== 'v1') continue;
    if (equalsConstantTime(entry.slice(comma + 1), expected)) return { ok: true };
  }

  return { ok: false, reason: 'no matching signature' };
}
