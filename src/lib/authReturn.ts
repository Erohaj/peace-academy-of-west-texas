/**
 * Reads the error Supabase Auth hands back when a sign-in link does not work.
 *
 * There is no router here, so this lands on the same single page as everything
 * else and has to be picked up by hand -- the same shape as `donationReturn`,
 * and for the same reason.
 *
 * Both halves of the URL are read, because there are two flows. The PKCE links
 * this site sends come back as `?error=access_denied&error_code=otp_expired`;
 * an implicit-grant link puts the identical fields in the fragment instead.
 * Reading happens during the first render, which is the only thing that makes
 * the fragment case work at all: the tab writer in App.tsx rewrites the URL
 * from an effect, and effects run after render.
 *
 * Supabase's own wording ("Email link is invalid or has expired") is carried
 * along but never shown -- it is English-only and it is theirs. The portal
 * picks a translated sentence off `code`.
 */

export interface AuthLinkError {
  /** `otp_expired`, `access_denied`, ... -- whichever Supabase gave. */
  code: string;
  /** Supabase's wording, for the console rather than the page. */
  description: string | null;
  /** Which half of the URL carried it. Only that half is cleared. */
  source: 'query' | 'hash';
}

function readFrom(params: URLSearchParams, source: 'query' | 'hash'): AuthLinkError | null {
  // `error_code` is the specific one (`otp_expired`); `error` is the category
  // (`access_denied`). Prefer the first and fall back to the second, so a code
  // this file has never heard of still produces an honest "it did not work".
  const code = params.get('error_code') ?? params.get('error');
  if (!code) return null;

  return { code, description: params.get('error_description'), source };
}

export function readAuthLinkError(): AuthLinkError | null {
  if (typeof window === 'undefined') return null;

  const fromQuery = readFrom(new URLSearchParams(window.location.search), 'query');
  if (fromQuery) return fromQuery;

  return readFrom(new URLSearchParams(window.location.hash.replace(/^#/, '')), 'hash');
}

/**
 * Strips the parameters once they have been read, so a refresh does not replay
 * the message and the address does not ride along into whatever the visitor
 * shares next. replaceState rather than pushState: there is nothing here worth
 * stepping back to.
 */
export function clearAuthLinkError(error: AuthLinkError): void {
  if (typeof window === 'undefined') return;

  const url = new URL(window.location.href);

  if (error.source === 'query') {
    url.searchParams.delete('error');
    url.searchParams.delete('error_code');
    url.searchParams.delete('error_description');
  } else {
    // The whole fragment, because that is all it held: Supabase puts nothing
    // else there, and the tab writer is about to put the open tab back.
    url.hash = '';
  }

  window.history.replaceState({}, '', url.toString());
}
