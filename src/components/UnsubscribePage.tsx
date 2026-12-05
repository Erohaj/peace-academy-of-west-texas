import React, { useState } from 'react';
import { MailX, Check, AlertCircle } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { unsubscribeByToken } from '../lib/api/emailContacts';
import type { UnsubscribeOutcome } from '../lib/api/emailContacts';
import { ORG_EMAIL } from '../data/orgLinks';

/**
 * Where a reader lands from the "unsubscribe" link in a broadcast.
 *
 * It is a page on this site rather than the Edge Function's own URL because
 * Supabase rewrites an HTML response from a function to `text/plain` with
 * `nosniff` — deliberately, so nobody hosts a page on the platform's domain —
 * and somebody who clicked that link would be shown the markup. The site is
 * static on its own origin, so nothing rewrites it. The function still handles
 * the write, and still answers the `List-Unsubscribe` header that mail clients
 * POST without rendering anything; see
 * supabase/functions/email-unsubscribe/index.ts.
 *
 * **Nothing happens until the button is pressed.** Mail clients and corporate
 * security gateways fetch every URL in a message to preview it or scan it for
 * malware, so a page that unsubscribed on load would empty the list on its own
 * and nobody would understand why. That is the same rule the function keeps by
 * refusing to act on a GET, kept here too because this page is now the address
 * in the letter.
 */

const COPY = {
  en: {
    heading: 'Leave the mailing list',
    lead: 'Press the button below and we will stop sending you our news and invitations. It takes effect immediately.',
    keeps:
      'This only affects our mailing list. Confirmations for an event you book, and receipts for a donation you make, still reach you — those are replies to something you did, not mail we send out.',
    action: 'Unsubscribe me',
    working: 'One moment…',
    done: 'Done. You have been removed from the mailing list.',
    doneLead: 'You will not receive our news or invitations again. Thank you for the time you gave us.',
    already: 'You were already off the list.',
    alreadyLead: 'Nothing changed, because this address had already been removed. No further mailings will go to it.',
    unknown: 'This link is no longer valid.',
    unknownLead:
      'It may have been replaced by a newer one, or the address may already have been removed from our records. Write to us and we will take care of it by hand.',
    broken: 'Something went wrong at our end.',
    brokenLead:
      'The request did not go through. Please try once more, and if it fails again, write to us — we will remove the address ourselves.',
    retry: 'Try again',
    writeTo: 'Write to us'
  },
  es: {
    heading: 'Darse de baja de la lista',
    lead: 'Pulse el botón y dejaremos de enviarle nuestras noticias e invitaciones. Tiene efecto de inmediato.',
    keeps:
      'Esto solo afecta a nuestra lista de correo. Las confirmaciones de un evento que reserve, y los recibos de una donación que haga, le seguirán llegando: son respuestas a algo que usted hizo, no correo que enviamos.',
    action: 'Darme de baja',
    working: 'Un momento…',
    done: 'Listo. Le hemos quitado de la lista de correo.',
    doneLead: 'No volverá a recibir nuestras noticias ni invitaciones. Gracias por el tiempo que nos dio.',
    already: 'Ya no estaba en la lista.',
    alreadyLead: 'No cambió nada, porque esta dirección ya había sido retirada. No se le enviará nada más.',
    unknown: 'Este enlace ya no es válido.',
    unknownLead:
      'Puede que haya sido sustituido por uno más nuevo, o que la dirección ya no esté en nuestros registros. Escríbanos y lo resolvemos a mano.',
    broken: 'Algo falló de nuestro lado.',
    brokenLead:
      'La solicitud no se completó. Inténtelo una vez más y, si vuelve a fallar, escríbanos: retiraremos la dirección nosotros mismos.',
    retry: 'Intentar de nuevo',
    writeTo: 'Escríbanos'
  }
} as const;

interface UnsubscribePageProps {
  token: string;
}

export const UnsubscribePage: React.FC<UnsubscribePageProps> = ({ token }) => {
  const language = useAppStore((state) => state.language);
  const copy = COPY[language === 'es' ? 'es' : 'en'];

  const [isWorking, setIsWorking] = useState(false);
  const [outcome, setOutcome] = useState<UnsubscribeOutcome | null>(null);

  const submit = async () => {
    setIsWorking(true);
    try {
      setOutcome(await unsubscribeByToken(token));
    } catch (error) {
      // The address is the one thing a reader can always fall back on, so a
      // failure here has to end somewhere they can act rather than in a
      // console nobody opens.
      console.error('[PAWTX] Unsubscribe failed', error);
      setOutcome('broken');
    } finally {
      setIsWorking(false);
    }
  };

  const settled = outcome === 'done' || outcome === 'already';

  // Colour is not the only carrier: each state leads with its own icon and
  // says in words what happened, because "green box" is not a message.
  const icon = settled ? Check : outcome ? AlertCircle : MailX;
  const Icon = icon;

  const headline = outcome ? copy[outcome] : copy.heading;
  const detail = outcome
    ? copy[`${outcome}Lead` as 'doneLead' | 'alreadyLead' | 'unknownLead' | 'brokenLead']
    : copy.lead;

  return (
    <section className="py-20 bg-parchment min-h-[70vh] text-graphite">
      <div className="max-w-xl mx-auto px-4 sm:px-6">
        <div className="bg-aged-paper border border-warm-taupe rounded-2xl p-8 shadow-sm text-center space-y-5">
          <div
            className={`w-14 h-14 rounded-2xl flex items-center justify-center mx-auto ${
              settled ? 'bg-olive/15 text-[#3F462F]' : 'bg-terracotta/10 text-terracotta'
            }`}
          >
            <Icon className="w-7 h-7" aria-hidden="true" />
          </div>

          <div className="text-xs font-bold uppercase tracking-[0.2em] text-terracotta">
            Peace Academy of West Texas
          </div>

          <h1 className="text-2xl font-serif font-bold">{headline}</h1>

          <p className="text-sm text-charcoal leading-relaxed">{detail}</p>

          {!outcome && (
            <>
              <button
                onClick={submit}
                disabled={isWorking}
                className="bg-terracotta hover:bg-[#8E4029] disabled:opacity-60 disabled:cursor-not-allowed text-white px-8 py-3 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer"
              >
                {isWorking ? copy.working : copy.action}
              </button>

              <p className="text-xs text-charcoal/80 leading-relaxed pt-1">{copy.keeps}</p>
            </>
          )}

          {outcome === 'broken' && (
            <button
              onClick={submit}
              disabled={isWorking}
              className="bg-graphite hover:bg-black disabled:opacity-60 text-white px-8 py-3 rounded-full text-xs font-bold uppercase tracking-widest cursor-pointer"
            >
              {isWorking ? copy.working : copy.retry}
            </button>
          )}

          {(outcome === 'unknown' || outcome === 'broken') && (
            <p className="text-xs text-charcoal">
              <a className="text-terracotta underline" href={`mailto:${ORG_EMAIL}`}>
                {copy.writeTo}
              </a>
            </p>
          )}
        </div>
      </div>
    </section>
  );
};
