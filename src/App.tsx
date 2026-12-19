import React, { Suspense, lazy, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { useAppStore } from './store/useAppStore';
import { Navbar } from './components/Navbar';
import { Hero } from './components/Hero';
import { NextEventSpotlight } from './components/NextEventSpotlight';
import { MissionSection } from './components/MissionSection';
import { BrochureShowcase } from './components/BrochureShowcase';
import { EventFeed } from './components/EventFeed';
import { SocialMediaFeed } from './components/SocialMediaFeed';
import { Gallery } from './components/Gallery';
import { DonationWidget } from './components/DonationWidget';
import { RSVPModal } from './components/RSVPModal';
import { EventDetailsModal } from './components/EventDetailsModal';
import { EventVolunteerModal } from './components/EventVolunteerModal';
import {
  clearEventParam,
  clearVolunteerParam,
  readEventRequest,
  readVolunteerRequest
} from './lib/eventShare';
import { ContactModal } from './components/ContactModal';
import { SearchModal } from './components/SearchModal';
import { TicketReturn } from './components/TicketReturn';
import { Footer } from './components/Footer';
import { ErrorBoundary } from './components/ErrorBoundary';
import { clearDonationParams, readDonationReturn } from './lib/donationReturn';
import { clearTicketParams, readTicketReturn } from './lib/ticketReturn';
import { clearAuthLinkError, readAuthLinkError } from './lib/authReturn';
import { SITE_NAME, SITE_TITLE } from './lib/seo';
import { ActiveTab } from './types';
import { ramadanCalendarEnabled } from './lib/features';

// Staff-only, and a sizeable chunk of forms and tables. Loading it lazily
// keeps it out of the bundle every ordinary visitor downloads.
const AdminPanel = lazy(() =>
  import('./components/admin/AdminPanel').then((module) => ({ default: module.AdminPanel }))
);

// Same reasoning, one step further out: the volunteer portal pulls in the
// onboarding wizard, the markdown renderer for the legal documents and the
// certificate view — none of which a visitor reading about the events needs.
const VolunteerPortal = lazy(() =>
  import('./components/VolunteerPortal').then((module) => ({ default: module.VolunteerPortal }))
);

// Reached only by scanning the QR code on a printed certificate.
// Lazy for the same reason as the three above, and more so: this one is
// reached by people who are leaving, from a link in one mailing. Nobody
// reading the home page should download it.
const UnsubscribePage = lazy(() =>
  import('./components/UnsubscribePage').then((module) => ({ default: module.UnsubscribePage }))
);

// Volunteers with calendar access only, and only during the run-up to
// Ramadan — no reason for anybody else to download it.
const RamadanCalendarPage = lazy(() =>
  import('./components/ramadan/RamadanCalendarPage').then((module) => ({
    default: module.RamadanCalendarPage
  }))
);

const CertificateVerify = lazy(() =>
  import('./components/CertificateVerify').then((module) => ({ default: module.CertificateVerify }))
);

/** Tabs that may be opened straight from a URL hash. */
const LINKABLE_TABS: ActiveTab[] = [
  'home',
  'events',
  'social',
  'gallery',
  'donate',
  'volunteer',
  'admin',
  // Only while the calendar is switched on; otherwise #ramadan is an unknown
  // hash and falls through to the home page like any other.
  ...(ramadanCalendarEnabled ? (['ramadan'] as ActiveTab[]) : [])
];

export const App: React.FC = () => {
  const {
    activeTab,
    setActiveTab,
    initialize,
    dataStatus,
    dataError,
    refreshContent,
    language,
    events,
    openEventDetails,
    openVolunteerSignup
  } = useAppStore();
  const [isContactOpen, setIsContactOpen] = useState(false);
  const { t } = useTranslation();

  // Read once: the value comes from the URL the visitor arrived on, and
  // re-reading it on every render would fight the hash writer below.
  const [verifyRequest] = useState(() =>
    typeof window === 'undefined'
      ? null
      : new URLSearchParams(window.location.search).get('verify')
  );

  // ?unsubscribe=<token> — read once, like the one above, and for the same
  // reason. The token is not acted on here: the page it opens waits for the
  // reader to press a button, because a mail client's link scanner fetches
  // every URL in a message and must not be able to empty the list.
  const [unsubscribeRequest] = useState(() =>
    typeof window === 'undefined'
      ? null
      : new URLSearchParams(window.location.search).get('unsubscribe')
  );

  // ?event=<id> — the address the share button hands out. Read during render
  // like the two above, and held in state because it has to be given up once
  // acted on; see the effect further down for why it cannot act immediately.
  const [eventRequest, setEventRequest] = useState(() => readEventRequest());

  // ?volunteer=<id> — the address recruitment is done with. Same lifecycle as
  // the one above, and a separate parameter because the two land in different
  // places: this one opens the shift list and the form, not the write-up.
  const [volunteerRequest, setVolunteerRequest] = useState(() => readVolunteerRequest());

  // The Stripe return is read here, once, and handed down — see the effect
  // below. Read during render for the same reason as `verifyRequest`.
  const [donationReturn] = useState(() => readDonationReturn());

  // Paying for a seat comes back on its own parameter and is its own screen,
  // mounted at this root like the other dialogs. Dismissing it clears the
  // state so a closed confirmation stays closed.
  const [ticketReturn, setTicketReturn] = useState(() => readTicketReturn());

  // ?error=access_denied&error_code=otp_expired -- what Supabase Auth appends
  // when a sign-in link has expired or has already been used. Read during
  // render like the rest, and read here rather than in the portal because the
  // portal is not mounted until the tab is open, and the effect below is what
  // opens it.
  const [authLinkError] = useState(() => readAuthLinkError());

  // Loads events, gallery and shifts, and subscribes to auth changes. Guarded
  // inside the store against StrictMode's double effect in development.
  useEffect(() => {
    void initialize();
  }, [initialize]);

  // Stripe returns the donor to this page with ?donation=... . There is no
  // router, so route it by hand: the donation widget lives on the donate tab
  // (and on home), and the thank-you screen belongs on the former.
  //
  // This app owns the donation return outright: it reads the parameters, routes
  // on them, clears them, and passes the result down to whichever
  // `DonationWidget` is mounted. Having the widget read the URL for itself does
  // not survive the redirect. Both copies of it read during render and one
  // cleared the URL in its effect, so the order decided the outcome: React runs
  // a child's effects before its parent's, so the home-page copy wiped the
  // parameters before this effect ever saw them; routing to the donate tab then
  // mounted a second copy that read a URL already emptied, and showed the donor
  // a blank form instead of the receipt they had just paid for.
  useEffect(() => {
    if (!donationReturn) return;
    setActiveTab('donate');
    // Cleared once, here, so a refresh or a shared link cannot replay the
    // thank-you screen — and so no child has a reason to touch the URL.
    clearDonationParams();
  }, [donationReturn, setActiveTab]);

  // A paid seat belongs with the events, not on the donate tab: what the
  // attendee wants next is the date, and the panel offers to put it in their
  // calendar. Same one-read-one-clear discipline as the donation return — the
  // parameters are consumed here and nowhere else.
  useEffect(() => {
    if (!ticketReturn) return;
    setActiveTab('events');
    clearTicketParams();
  }, [ticketReturn, setActiveTab]);

  // ?verify=PAWTX-XXXX-XXXX — what the QR code on a certificate points at.
  // A query parameter rather than a hash so the address survives being typed
  // out or pasted into an email, and so the tab logic below stays untouched.
  useEffect(() => {
    if (verifyRequest) setActiveTab('verify');
  }, [verifyRequest, setActiveTab]);

  // ?unsubscribe=<token> — the link in the footer of a broadcast. Same shape
  // as ?verify= and for the same reason: it is pasted, forwarded and clicked
  // from a mail client, so it has to survive being handled as plain text.
  useEffect(() => {
    if (unsubscribeRequest) setActiveTab('unsubscribe');
  }, [unsubscribeRequest, setActiveTab]);

  // A sign-in link that has expired or been used already brings the visitor
  // back with the failure in the URL and nothing else: no session, no message,
  // and the home page rendered as though they had simply arrived. Route it to
  // the portal, which is the one screen that can both explain it and hand out
  // a fresh link. Consumed here and nowhere else, like the returns above.
  useEffect(() => {
    if (!authLinkError) return;
    setActiveTab('volunteer');
    clearAuthLinkError(authLinkError);
  }, [authLinkError, setActiveTab]);

  /**
   * Opens the event a shared link asked for.
   *
   * Waits for the content, because an id means nothing until there are events
   * to match it against -- on a cold load this effect runs first with an empty
   * list, and `initialize` filling it is what brings it back.
   *
   * The parameter is given up either way. An id that matches nothing is an
   * event taken down since the link was sent, and the events tab is the honest
   * answer to that; keeping the parameter would only re-run the lookup on
   * every render and ride along in whatever the recipient shares next.
   */
  useEffect(() => {
    if (!eventRequest || dataStatus !== 'ready') return;

    const match = events.find((candidate) => candidate.id === eventRequest);
    setActiveTab('events');
    if (match) openEventDetails(match);

    setEventRequest(null);
    clearEventParam();
  }, [eventRequest, dataStatus, events, setActiveTab, openEventDetails]);

  /**
   * Opens the volunteer form a shared link asked for.
   *
   * Waits for the content for the reason above, and for one more: the form
   * lists the event's shifts out of the store, so arriving before
   * `initialize` has filled it would show "no shifts are open" to somebody who
   * followed a link asking them to take one.
   */
  useEffect(() => {
    if (!volunteerRequest || dataStatus !== 'ready') return;

    const match = events.find((candidate) => candidate.id === volunteerRequest);
    setActiveTab('events');
    if (match) openVolunteerSignup(match);

    setVolunteerRequest(null);
    clearVolunteerParam();
  }, [volunteerRequest, dataStatus, events, setActiveTab, openVolunteerSignup]);

  // Bookmarkable section links, e.g. .../#admin — the admin panel is otherwise
  // reachable only through a footer link that appears after signing in, which
  // is a poor thing to have to rediscover. Runs after the donation check so a
  // Stripe return still wins; guarded by the tab whitelist so a stray hash
  // can't put the app in an unknown state. It grants nothing on its own:
  // AdminPanel still checks the session, and RLS still checks every query.
  //
  // Kept listening rather than read once at mount, so the back button steps
  // back through the tabs the visitor opened instead of leaving the site.
  // `popstate` as well as `hashchange` because a traversal that lands on the
  // bare URL, with no fragment left to change, only fires the former.
  useEffect(() => {
    // An absent fragment means "home" when the visitor navigated back to it,
    // but means nothing at all on the first render — the effect above may
    // have just sent a returning donor to the donate tab, and falling back to
    // home here would snatch the thank-you screen away from them.
    const applyHash = (fallBackToHome: boolean) => {
      const requested = window.location.hash.replace('#', '') as ActiveTab;
      if (requested && LINKABLE_TABS.includes(requested)) setActiveTab(requested);
      else if (fallBackToHome) setActiveTab('home');
    };

    const onHistoryNavigation = () => applyHash(true);

    applyHash(false);
    window.addEventListener('hashchange', onHistoryNavigation);
    window.addEventListener('popstate', onHistoryNavigation);
    return () => {
      window.removeEventListener('hashchange', onHistoryNavigation);
      window.removeEventListener('popstate', onHistoryNavigation);
    };
  }, [setActiveTab]);

  // The other direction: opening a tab records it in the URL, so the address
  // bar can be copied and the back button has somewhere to go.
  //
  // pushState rather than assigning location.hash, for two reasons: it can
  // clear the fragment entirely on the home tab (assigning '' leaves a bare
  // '#' behind), and it does not fire hashchange, so this cannot ping-pong
  // with the listener above.
  useEffect(() => {
    // 'verify' is addressed by ?verify=..., not by a fragment. Writing #verify
    // would put a tab in the URL that the reader above does not recognise —
    // it is not in LINKABLE_TABS — so going back would land on home instead.
    if (activeTab === 'verify' || activeTab === 'unsubscribe') return;

    const target =
      activeTab === 'home'
        ? `${window.location.pathname}${window.location.search}`
        : `#${activeTab}`;

    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const resolved = new URL(target, window.location.href);

    if (`${resolved.pathname}${resolved.search}${resolved.hash}` !== current) {
      window.history.pushState(null, '', target);
    }
  }, [activeTab]);

  /**
   * The browser tab caption, which is the one piece of head metadata that
   * genuinely varies per tab: it is what the visitor reads in their tab strip
   * and what their history and bookmarks record.
   *
   * Descriptions and og: tags used to vary here too. They were removed
   * because they could not work: there is one URL for the whole site, so a
   * search engine has one page to index and a shared link always resolves to
   * the home page. The static tags in index.html describe it — and unlike
   * these, they are visible to crawlers, which do not run the bundle.
   */
  const getTabTitle = (tab: string) => {
    switch (tab) {
      case 'events':
        return `${t('nav.events')} | ${SITE_NAME}`;
      case 'social':
        return `${t('nav.social')} | ${SITE_NAME}`;
      case 'gallery':
        return `${t('nav.gallery')} | ${SITE_NAME}`;
      case 'volunteer':
        return `${t('nav.volunteer')} | ${SITE_NAME}`;
      case 'donate':
        return `${t('nav.donate')} | ${SITE_NAME}`;
      case 'admin':
        return `${t('footer.adminPanel')} | ${SITE_NAME}`;
      case 'ramadan':
        return `${t('ramadan.title')} | ${SITE_NAME}`;
      case 'verify':
        return `${t('common.verifyTab')} | ${SITE_NAME}`;
      case 'unsubscribe':
        return `Unsubscribe | ${SITE_NAME}`;
      case 'home':
      default:
        return SITE_TITLE;
    }
  };

  // Written straight onto the document rather than rendered as head elements.
  // React 19 hoists a rendered <title> into the head *alongside* the static
  // one in index.html, which has to stay there for crawlers — assigning to
  // document.title updates that one tag instead of adding a second.
  useEffect(() => {
    document.title = getTabTitle(activeTab);
    // Screen readers switch pronunciation on this, and it is otherwise stuck
    // at the "en" index.html was served with.
    document.documentElement.lang = language;
  }, [activeTab, language, t]);

  /**
   * Wraps the three lazily-loaded tabs.
   *
   * A volunteer clicking the magic link in their email lands straight on
   * #volunteer, so this fallback — not the portal — is the first thing they
   * see. It says "loading" rather than showing an empty page.
   */
  const lazyTab = (node: React.ReactNode) => (
    <Suspense
      fallback={<div className="py-20 text-center text-sm text-charcoal">{t('common.loading')}</div>}
    >
      {node}
    </Suspense>
  );

  return (
    /* `bg-[#fef9ef]` here was overriding the parchment index.css already sets
       on body, and it is a shade off — which is what put a visible seam
       between the social feed and the gallery. The text and selection colors
       were hand-typed approximations of graphite and terracotta. */
    <div className="min-h-screen bg-parchment font-sans antialiased text-graphite flex flex-col selection:bg-terracotta selection:text-white">
      {/* Sticky Top Navigation */}
      <Navbar onOpenContact={() => setIsContactOpen(true)} />

      {/* Dynamic View Routing */}
      <main className="flex-grow pt-16">
        <ErrorBoundary>
          {/* Content comes from Supabase now, so a failed load has to be
              visible. Donations and the volunteer portal talk to the backend
              directly and surface their own errors, so this banner sits above
              the page rather than replacing it. */}
          {dataStatus === 'error' && (
            <div className="max-w-3xl mx-auto px-4 pt-8">
              <div className="flex items-start gap-3 bg-terracotta/10 border border-terracotta/30 rounded-2xl px-5 py-4">
                <AlertCircle className="w-5 h-5 text-terracotta shrink-0 mt-0.5" />
                <div className="flex-1 text-sm">
                  <div className="font-bold text-terracotta">
                    {dataError === 'not_configured'
                      ? t('common.notConfiguredTitle')
                      : t('common.loadErrorTitle')}
                  </div>
                  <p className="text-xs text-charcoal mt-1">
                    {dataError === 'not_configured'
                      ? t('common.notConfiguredText')
                      : t('common.loadErrorText')}
                  </p>
                </div>
                {dataError !== 'not_configured' && (
                  <button
                    onClick={() => void refreshContent()}
                    className="shrink-0 flex items-center gap-1.5 bg-terracotta hover:bg-terracotta-deep text-white px-4 py-2 rounded-full text-xs font-bold uppercase tracking-wider transition-colors cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{t('common.retry')}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {activeTab === 'home' && (
            <>
              <Hero />
              {/* The soonest event comes before the story: a visitor landing
                  here for the first time is most likely to act on a date they
                  can still make, and the "Who We Are" section reads just as
                  well one band lower. */}
              <NextEventSpotlight />
              <MissionSection />
              <BrochureShowcase />
              <EventFeed />
              <SocialMediaFeed />
              <Gallery />
              <DonationWidget donationReturn={donationReturn} />
            </>
          )}

          {/* asPageTitle: on their own tab these sections are the whole page,
              so their title is the h1. Stacked on home above, the hero owns
              it and they stay at h2. */}
          {activeTab === 'events' && <EventFeed asPageTitle />}

          {activeTab === 'social' && <SocialMediaFeed asPageTitle />}

          {activeTab === 'gallery' && <Gallery asPageTitle />}

          {activeTab === 'volunteer' && lazyTab(<VolunteerPortal linkError={authLinkError} />)}

          {activeTab === 'donate' && (
            <DonationWidget asPageTitle donationReturn={donationReturn} />
          )}

          {activeTab === 'verify' &&
            lazyTab(<CertificateVerify initialNumber={verifyRequest ?? undefined} />)}

          {activeTab === 'unsubscribe' &&
            unsubscribeRequest &&
            lazyTab(<UnsubscribePage token={unsubscribeRequest} />)}

          {activeTab === 'admin' && lazyTab(<AdminPanel />)}

          {activeTab === 'ramadan' && ramadanCalendarEnabled && lazyTab(<RamadanCalendarPage />)}
        </ErrorBoundary>
      </main>

      {/* Global Footer */}
      <Footer onOpenContact={() => setIsContactOpen(true)} />

      {/* Modal Dialogs */}
      <RSVPModal />
      {ticketReturn && (
        <TicketReturn params={ticketReturn} onClose={() => setTicketReturn(null)} />
      )}
      <EventDetailsModal />
      <EventVolunteerModal />
      <ContactModal isOpen={isContactOpen} onClose={() => setIsContactOpen(false)} />
      <SearchModal />

    </div>
  );
};

export default App;
