import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.47.10';
import { emailLayout, escapeHtml } from '../_shared/email.ts';

/**
 * The page at the end of every "unsubscribe" link this organisation sends.
 *
 * Deploy WITHOUT JWT verification — the person clicking a link in an email has
 * no Supabase session, and their mail client certainly does not:
 *
 *   supabase functions deploy email-unsubscribe --no-verify-jwt
 *
 * The `unsubscribe_token` in the query string is the whole credential. It is a
 * random uuid, unique per contact, and it can do exactly one thing: take that
 * one address off the broadcast list. Nothing here reads a name, an address or
 * any other row, so a leaked link costs its holder nothing beyond the mailing
 * they were already receiving — and guessing one is guessing a v4 uuid.
 *
 * **A GET never unsubscribes anybody.** Mail clients and corporate security
 * gateways fetch every URL in a message before a human sees it, to render a
 * preview or to check the link for malware. An endpoint that acted on GET
 * would therefore silently remove people who never clicked anything, and the
 * organisation would watch its list drain with no explanation. So GET renders
 * a form and only POST writes — which is also what RFC 8058's one-click
 * header pair promises the mail client it can do.
 *
 * Everything it answers is HTML, because the reader is a person in a browser
 * who arrived from their inbox, not a caller with an error handler. A JSON
 * body or a stack trace would be the same thing as a blank page to them.
 */

/**
 * This function's own CORS set. `_shared/cors.ts` allows POST and OPTIONS only,
 * which is right for every other function here — they are all called by the
 * site's own fetch and none of them should answer a GET — so this endpoint
 * sends its own header list rather than widening the shared one for functions
 * that would then quietly accept a method they do not want.
 */
const UNSUBSCRIBE_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ContactLanguage = 'en' | 'es';

interface PageCopy {
  heading: string;
  lines: string[];
}

interface Copy {
  en: PageCopy;
  es: PageCopy;
}

/** Offered before anything has been written, so it promises nothing yet. */
const CONFIRM: Copy = {
  en: {
    heading: 'Leave the Peace Academy mailing list',
    lines: [
      'Press the button below and we will stop sending you our newsletters and announcements.',
      'You will still get the confirmations and receipts for anything you register for, donate to or sign — those are not part of this list.'
    ]
  },
  es: {
    heading: 'Cancelar la suscripción a los correos de Peace Academy',
    lines: [
      'Pulsa el botón de abajo y dejaremos de enviarte nuestros boletines y anuncios.',
      'Seguirás recibiendo las confirmaciones y los recibos de lo que reserves, dones o firmes — eso no forma parte de esta lista.'
    ]
  }
};

const DONE: Copy = {
  en: {
    heading: 'You have been unsubscribed',
    lines: [
      'We will not send you any more newsletters or announcements.',
      'If this was a mistake, reply to any email from us and we will put you back on the list.'
    ]
  },
  es: {
    heading: 'Has cancelado la suscripción',
    lines: [
      'No te enviaremos más boletines ni anuncios.',
      'Si fue un error, responde a cualquiera de nuestros correos y te volveremos a añadir a la lista.'
    ]
  }
};

const ALREADY: Copy = {
  en: {
    heading: 'You are already unsubscribed',
    lines: [
      'This address came off our mailing list earlier, and nothing has changed just now.',
      'If our newsletters are still arriving, reply to one of them and we will look into it.'
    ]
  },
  es: {
    heading: 'Ya habías cancelado la suscripción',
    lines: [
      'Esta dirección salió de nuestra lista anteriormente y ahora no ha cambiado nada.',
      'Si nuestros boletines siguen llegando, responde a uno de ellos y lo revisaremos.'
    ]
  }
};

/**
 * The answer to a token that matches nothing, is malformed, or is missing
 * altogether — one page for all three.
 *
 * It says nothing about which it was. "No such subscriber" and "already
 * unsubscribed" as two distinguishable answers would turn this endpoint into a
 * way to test whether a token — and so an address — is on the list, and it is
 * reachable without any authentication at all.
 */
const UNKNOWN: Copy = {
  en: {
    heading: 'This unsubscribe link is no longer valid',
    lines: [
      'The link may have expired, been shortened by a mail client, or belong to a message we no longer have on file.',
      'Reply to any email from us asking to be removed and we will take care of it by hand.'
    ]
  },
  es: {
    heading: 'Este enlace para cancelar la suscripción ya no es válido',
    lines: [
      'El enlace puede haber caducado, haber sido acortado por tu programa de correo, o pertenecer a un mensaje que ya no tenemos registrado.',
      'Responde a cualquier correo nuestro pidiendo que te demos de baja y lo haremos a mano.'
    ]
  }
};

/** Honest about a failure rather than confirming something that did not happen. */
const BROKEN: Copy = {
  en: {
    heading: 'We could not complete that just now',
    lines: [
      'Something on our side went wrong, so nothing has changed. Please try the link again in a few minutes.',
      'If it keeps failing, reply to any email from us asking to be removed and we will do it by hand.'
    ]
  },
  es: {
    heading: 'No hemos podido completar la operación',
    lines: [
      'Ha fallado algo por nuestra parte, así que no ha cambiado nada. Vuelve a intentarlo dentro de unos minutos.',
      'Si sigue fallando, responde a cualquier correo nuestro pidiendo que te demos de baja y lo haremos a mano.'
    ]
  }
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: UNSUBSCRIBE_CORS });
  }

  const token = await readToken(req);

  /**
   * Whether the caller wants an answer rather than a page.
   *
   * This exists because Supabase's gateway will not let an Edge Function serve
   * HTML. Whatever `Content-Type` the code sets, a response from
   * `*.supabase.co/functions/v1/...` comes back as `text/plain` alongside
   * `X-Content-Type-Options: nosniff` and `Content-Security-Policy:
   * default-src 'none'; sandbox` — deliberate, so that nobody hosts a phishing
   * page on the platform's own domain. Verified against the deployed function
   * on 2026-12-05: the markup below arrives at the browser as text and the
   * person sees tags instead of a button.
   *
   * So the page a human reads lives on pawtx.org, where the site is static on
   * its own origin and nothing rewrites it, and it talks to this endpoint for
   * the one thing it cannot do itself — `unsubscribe_email_contact` is granted
   * to the service role alone. The HTML paths below stay for the two callers
   * that are not that page: a mail client POSTing RFC 8058's one-click body,
   * which renders nothing, and somebody who opens this URL directly, who gets
   * a plain-text answer that is still a true and readable one.
   */
  const wantsJson = (req.headers.get('accept') ?? '').includes('application/json');

  const jsonReply = (outcome: string, language: ContactLanguage = 'en', status = 200) =>
    new Response(JSON.stringify({ outcome, language }), {
      status,
      headers: { ...UNSUBSCRIBE_CORS, 'Content-Type': 'application/json' }
    });

  // A link scanner's GET (or HEAD) gets the form and nothing else happens.
  // Whether the token matches a contact is deliberately not checked here, so
  // the page turns only on the shape of the string in the URL and never on
  // whether an address is on the list.
  if (req.method === 'GET' || req.method === 'HEAD') {
    return token ? htmlPage(CONFIRM, 'en', { form: token }) : htmlPage(UNKNOWN, 'en');
  }

  if (req.method !== 'POST') {
    return new Response('Method not allowed', {
      status: 405,
      headers: { ...UNSUBSCRIBE_CORS, 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }

  // Refused before it reaches Postgres, which would raise 22P02 for anything
  // that is not a uuid — and the neutral page is the answer to that anyway.
  if (!token) return wantsJson ? jsonReply('unknown') : htmlPage(UNKNOWN, 'en');

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } }
  );

  // EXECUTE on this function is granted to the service role alone: the whole
  // table is PII, and the anon key that would otherwise reach it through
  // PostgREST ships in the public bundle.
  const { data, error } = await admin.rpc('unsubscribe_email_contact', { p_token: token });

  if (error) {
    console.error('[PAWTX] Unsubscribe failed', error);
    return wantsJson ? jsonReply('broken', 'en', 500) : htmlPage(BROKEN, 'en', { status: 500 });
  }

  // No rows means no contact carries that token, and that gets the same page as
  // a malformed one. The function returns a set, so PostgREST sends an array —
  // a lone object is accepted too rather than being read as "not found".
  const rows = Array.isArray(data) ? data : data ? [data] : [];
  const row = rows[0];
  if (!row) return wantsJson ? jsonReply('unknown') : htmlPage(UNKNOWN, 'en');

  const language: ContactLanguage = row.language === 'es' ? 'es' : 'en';

  return wantsJson
    ? jsonReply(row.already ? 'already' : 'done', language)
    : htmlPage(row.already ? ALREADY : DONE, language);
});

/**
 * The token, from the query string first and the body second.
 *
 * RFC 8058's one-click POST carries `List-Unsubscribe=One-Click` as its entire
 * body and nothing else, so for a mail client's own unsubscribe button the
 * token can only come from the URL in the header. The body is read for the
 * benefit of the form on the confirmation page, in whichever of the three
 * encodings a browser or a client might use for it.
 */
async function readToken(req: Request): Promise<string | null> {
  const fromQuery = normaliseToken(new URL(req.url).searchParams.get('token'));
  if (fromQuery) return fromQuery;

  if (req.method !== 'POST') return null;

  const contentType = req.headers.get('content-type') ?? '';

  try {
    if (contentType.includes('application/json')) {
      const body = await req.json();
      return normaliseToken(body?.token);
    }

    if (contentType.includes('multipart/form-data')) {
      const form = await req.formData();
      return normaliseToken(form.get('token'));
    }

    return normaliseToken(new URLSearchParams(await req.text()).get('token'));
  } catch {
    // An unreadable body is a missing token, which is a neutral page.
    return null;
  }
}

function normaliseToken(value: unknown): string | null {
  const token = String(value ?? '').trim();
  return UUID_PATTERN.test(token) ? token.toLowerCase() : null;
}

/**
 * One bilingual page, built out of `emailLayout` so that the card, the colours
 * and the organisation's postal line are the same bytes the emails carry
 * rather than a second copy of them that drifts.
 *
 * Both languages are always rendered: this page is reached from an email whose
 * language we know, but also from a link scanner, a forwarded message and a
 * shared phone, and a reader who cannot read the heading cannot tell whether
 * the button did anything. The contact's own language leads where we know it.
 */
function htmlPage(
  copy: Copy,
  primary: ContactLanguage,
  options: { status?: number; form?: string | null } = {}
): Response {
  const secondary: ContactLanguage = primary === 'es' ? 'en' : 'es';
  const lead = copy[primary];
  const follow = copy[secondary];

  const paragraphs = (block: PageCopy) =>
    block.lines
      .map(
        (line) =>
          `<p style="font-size:14px;line-height:1.7;margin:0 0 12px;">${escapeHtml(line)}</p>`
      )
      .join('');

  const form = options.form
    ? `
        <form method="post" action="?token=${encodeURIComponent(options.form)}" style="margin:24px 0 0;">
          <input type="hidden" name="token" value="${escapeHtml(options.form)}" />
          <button type="submit" style="background:#A64D32;color:#ffffff;border:none;cursor:pointer;padding:12px 24px;border-radius:999px;font-size:14px;font-weight:700;font-family:inherit;">
            Unsubscribe &bull; Cancelar suscripción
          </button>
        </form>
      `
    : '';

  // `lang` on the second block matters to a screen reader: without it the
  // Spanish is read out with English pronunciation rules, which is worse than
  // not being there.
  const body = `
        <div lang="${primary}">${paragraphs(lead)}</div>
        ${form}
        <hr style="border:none;border-top:1px solid #E5E0D8;margin:28px 0 16px;" />
        <div lang="${secondary}">
          <div style="font-weight:700;font-size:15px;margin:0 0 10px;">${escapeHtml(
            follow.heading
          )}</div>
          ${paragraphs(follow)}
        </div>
  `;

  // `noindex` because an unsubscribe URL carries a token in the query string
  // and must never end up in a search index or a crawler's log.
  const document = `<!doctype html>
<html lang="${primary}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${escapeHtml(lead.heading)} &bull; Peace Academy of West Texas</title>
  </head>
  <body style="margin:0;background:#FDFBF7;color:#2A2A2A;">
    ${emailLayout(lead.heading, body)}
  </body>
</html>
`;

  return new Response(document, {
    status: options.status ?? 200,
    headers: { ...UNSUBSCRIBE_CORS, 'Content-Type': 'text/html; charset=utf-8' }
  });
}
