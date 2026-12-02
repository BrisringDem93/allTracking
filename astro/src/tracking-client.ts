import {collectAttribution, normalizeConfig, normalizeConsent, readConsent, record, UUID} from './tracking.ts';
import {normalizeOptions} from './options.ts';

type TrackingWindow = Window & {
  dataLayer?: unknown[];
  gtag?: (...args: unknown[]) => void;
  fbq?: ((...args: unknown[]) => void) & {queue?: unknown[][]; loaded?: boolean; version?: string; callMethod?: (...args: unknown[]) => void};
};

declare global {
  interface Window {
    nativeTracking?: ReturnType<typeof createTracking>;
  }
}

const gtmClients = new WeakMap<Document, ReturnType<typeof trackingClient>>();

/** Nessun consenso viene salvato qui: la CMP resta l'unica fonte. */
export function createTracking(w: TrackingWindow, value: unknown, active: () => boolean = () => true, options: {pageViewEndpoint?: string; eventEndpoint?: string} = {}) {
  const config = normalizeConfig(value);
  const pageViewEndpoint = options.pageViewEndpoint === undefined ? '' : normalizeOptions({pageViewEndpoint: options.pageViewEndpoint}).pageViewEndpoint ?? '';
  const eventEndpoint = options.eventEndpoint === undefined ? '' : normalizeOptions({eventEndpoint: options.eventEndpoint}).eventEndpoint ?? '';
  if (config.enabled && config.mode === 'gtm' && config.gtmId) {
    const current = gtmClients.get(w.document);
    if (current) return current;
  }
  return trackingClient(w, config, active, pageViewEndpoint, eventEndpoint);
}

// Our own UI and forms that are never a visitor interaction worth an event.
const IGNORED = '[data-consent-ui],[data-alltracking-debug],[data-tracking-settings],[data-alltracking-ignore]';
const isSearch = (form: HTMLFormElement) => form.getAttribute('role') === 'search' || !!form.querySelector('input[type="search"]');
const formLabel = (form: HTMLFormElement) => (form.id || form.getAttribute('name') || 'form').slice(0, 80);
const fieldValue = (form: HTMLFormElement, selector: string) => {
  for (const field of form.querySelectorAll<HTMLInputElement>(selector)) {
    const value = typeof field.value === 'string' ? field.value.trim() : '';
    if (value) return value.slice(0, 254);
  }
  return '';
};

function trackingClient(w: TrackingWindow, config: ReturnType<typeof normalizeConfig>, active: () => boolean, pageViewEndpoint: string, eventEndpoint: string) {
  w.nativeConsent?.useCMP(config.cmp,config.ga4Id);
  let attribution: Record<string, string> = {};
  let gaLoaded = false, metaLoaded = false;
  let lastGTM: ReturnType<typeof normalizeConsent> | undefined;
  // One PageView id per document: Pixel eventID == server PageView event_id, so Meta deduplicates.
  let pageViewId = '';
  try { const id = w.crypto.randomUUID(); if (UUID.test(id)) pageViewId = id; } catch { /* no entropy: Pixel without eventID, no beacon */ }
  let beaconAttempts = 0, beaconBusy = false, beaconDone = false;
  const storage = (analytics: boolean, marketing: boolean) => ({analytics_storage: analytics ? 'granted' : 'denied', ad_storage: marketing ? 'granted' : 'denied', ad_user_data: marketing ? 'granted' : 'denied', ad_personalization: marketing ? 'granted' : 'denied'});
  const page = w.location.origin + w.location.pathname;
  const tag = (src: string) => {
    const script = w.document.createElement('script');
    script.async = true;
    script.src = src;
    w.document.head.append(script);
  };
  const google = (...args: unknown[]) => {
    w.dataLayer ??= [];
    w.gtag ??= function () { w.dataLayer!.push(arguments); };
    w.gtag(...args);
  };
  const payload = () => {
    const consent = config.enabled && active() ? readConsent(config.cmp, w) : {analytics: false, marketing: false};
    if (config.enabled && config.attribution) {
      let cookies = '';
      if (consent.marketing) {
        try { cookies = w.document.cookie; } catch { /* storage bloccato */ }
      }
      attribution = collectAttribution(w.location.href, cookies, attribution, consent, Date.now());
      // ponytail: pseudonimo solo in memoria per questa pagina, non cookie persistenti.
      if (consent.marketing) attribution.external_id ??= w.crypto.randomUUID();
    }
    let clientId: string | undefined;
    if (consent.analytics) {
      try { clientId = w.document.cookie.match(/(?:^|;\s*)_ga=GA\d+\.\d+\.(\d{1,20}\.\d{1,20})(?:;|$)/)?.[1]; } catch { /* cookie non disponibile: nessun ID inventato */ }
    }
    const receipt = active() ? w.nativeConsent?.receipt() : undefined;
    return {consent, attribution, ...(receipt ? {receipt} : {}), ...(clientId ? {clientId} : {})};
  };
  // Server PageView: once per document, only with CURRENT marketing consent (also when it arrives
  // after load). A network error/non-2xx allows one retry on a later sync; the backend still
  // deduplicates durably by eventId, since a lost response can look like a failure.
  const post = (endpoint: string, body: Record<string, unknown>): Promise<Response> => {
    try {
      return w.fetch(endpoint, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body), credentials:'same-origin', keepalive:true, referrerPolicy:'no-referrer', redirect:'error'});
    } catch (error) { return Promise.reject(error); }
  };
  // The event endpoint (built-in mode) receives the PageView too, tagged with its name.
  const beaconEndpoint = eventEndpoint || pageViewEndpoint;
  const beacon = (snapshot: ReturnType<typeof payload>) => {
    if (!beaconEndpoint || !snapshot.consent.marketing || !pageViewId || beaconDone || beaconBusy || beaconAttempts >= 2 || !active()) return;
    beaconBusy = true; beaconAttempts++;
    let ok = false;
    post(beaconEndpoint, {...(eventEndpoint ? {name:'PageView'} : {}), eventId:pageViewId, page, tracking:snapshot})
      .then(response => { ok = response.ok; }, () => { /* retried on a later sync */ }).finally(() => { beaconBusy = false; if (ok) beaconDone = true; });
  };
  /**
   * Meta event with one id shared by Pixel and server (WordPress parity): browser Pixel (direct mode, or the
   * allTracking GTM Pixel template), dataLayer `fst_meta_event` in GTM mode, and the server event endpoint.
   * Only with CURRENT marketing consent; nothing is queued for later.
   */
  const metaEvent = (name: string, details: {eventId?: string; label?: string; email?: string; phone?: string} = {}): boolean => {
    if (!config.enabled || !eventEndpoint || !active()) return false;
    const snapshot = payload();
    if (!snapshot.consent.marketing) return false;
    let eventId = details.eventId ?? '';
    if (!eventId) { try { eventId = w.crypto.randomUUID(); } catch { return false; } }
    if (!UUID.test(eventId)) return false;
    const label = (details.label ?? '').slice(0, 100);
    const params = label ? {label} : {};
    if (config.mode === 'gtm') {
      if (lastGTM) w.dataLayer?.push({event:'fst_meta_event', fst_event_name:name, fst_event_id:eventId});
      const fbq = w.fbq as (TrackingWindow['fbq'] & {allTrackingReady?: boolean}) | undefined;
      if (fbq?.allTrackingReady === true) fbq(name === 'Lead' ? 'track' : 'trackCustom', name, params, {eventID: eventId});
    } else if (metaLoaded) w.fbq?.(name === 'Lead' ? 'track' : 'trackCustom', name, params, {eventID: eventId});
    const body: Record<string, unknown> = {name, eventId, page, ...(label ? {label} : {}), tracking: snapshot};
    if (name === 'Lead') {
      if (details.email) body.email = details.email;
      if (details.phone) body.phone = details.phone;
    }
    post(eventEndpoint, body).catch(() => { /* best effort, like the Pixel */ });
    return true;
  };
  const sync = () => {
    const snapshot = payload(), {consent, attribution: fields} = snapshot;
    for (const form of w.document.querySelectorAll<HTMLFormElement>('form[data-landing-form]')) {
      // Every associated control (select, textarea, form="id", added later) counts as application-owned.
      const appOwns = (name: string) => [...form.elements].some(el => (el as HTMLInputElement).name === name && !('attribution' in (el as HTMLElement).dataset));
      for (const input of form.querySelectorAll<HTMLInputElement>('input[data-attribution]')) {
        if (!Object.hasOwn(fields, input.name) || appOwns(input.name)) input.remove();
      }
      for (const [name, value] of Object.entries(fields)) {
        if (appOwns(name)) continue;
        let input = form.querySelector<HTMLInputElement>(`input[data-attribution][name="${name}"]`);
        if (!input) {
          input = w.document.createElement('input');
          input.type = 'hidden';
          input.name = name;
          input.dataset.attribution = '';
          form.append(input);
        }
        input.value = value;
      }
    }
    if (!config.enabled) return;
    beacon(snapshot);
    // Consent Mode denial alone can still send cookieless pings after load.
    if (config.ga4Id) (w as unknown as Record<string, unknown>)[`ga-disable-${config.ga4Id}`] = !consent.analytics;
    if (config.mode === 'gtm') {
      if (!config.gtmId || (!lastGTM && !active())) return;
      if (lastGTM?.analytics === consent.analytics && lastGTM.marketing === consent.marketing) return;
      const first = !lastGTM;
      lastGTM = consent;
      if (first) {
        google('consent', 'default', storage(false, false));
        w.dataLayer!.push({'gtm.start': Date.now(), event: 'gtm.js'});
      }
      google('consent', 'update', storage(consent.analytics, consent.marketing));
      w.dataLayer!.push({event:'alltracking_consent_update', analytics:consent.analytics, marketing:consent.marketing});
      if (first) tag(`https://www.googletagmanager.com/gtm.js?id=${config.gtmId}`);
      return;
    }
    if (gaLoaded) google('consent', 'update', storage(consent.analytics, consent.marketing));
    if (metaLoaded) w.fbq?.('consent', consent.marketing ? 'grant' : 'revoke');
    if (!gaLoaded && consent.analytics && config.mode === 'direct' && config.ga4Id) {
      google('consent', 'default', storage(false, false));
      google('consent', 'update', storage(true, consent.marketing));
      google('js', new Date());
      google('config', config.ga4Id, {send_page_view: false, allow_google_signals: false, page_location: page, page_referrer: ''});
      google('event', 'page_view', {page_location: page, page_referrer: ''});
      tag(`https://www.googletagmanager.com/gtag/js?id=${config.ga4Id}`);
      gaLoaded = true;
    }
    if (!metaLoaded && consent.marketing && config.mode === 'direct' && config.metaPixelId) {
      const fbq: NonNullable<TrackingWindow['fbq']> = function (...args) {
        if (fbq.callMethod) fbq.callMethod(...args);
        else fbq.queue!.push(args);
      };
      fbq.queue = []; fbq.loaded = true; fbq.version = '2.0';
      w.fbq = fbq;
      fbq('consent', 'grant');
      fbq('init', config.metaPixelId);
      fbq('set', 'autoConfig', false, config.metaPixelId);
      if (pageViewId) fbq('track', 'PageView', {}, {eventID: pageViewId});
      else fbq('track', 'PageView');
      tag('https://connect.facebook.net/en_US/fbevents.js');
      metaLoaded = true;
    }
  };
  const consentEvents = ['alltracking:consent', 'CookiebotOnConsentReady', 'CookiebotOnAccept', 'CookiebotOnDecline', 'iubenda:consent'];
  for (const event of consentEvents) w.addEventListener(event, sync);
  w.document.addEventListener('submit', sync, true);
  if (config.enabled && eventEndpoint) {
    // Same interactions as the WordPress plugin, with the same names and labels.
    const ignored = (element: Element) => !!element.closest(IGNORED);
    const notLead = (form: HTMLFormElement) => ignored(form) || isSearch(form) || form.getAttribute('method')?.toLowerCase() === 'dialog';
    w.document.addEventListener('click', event => {
      const control = (event.target as Element | null)?.closest?.('button, a[href], [role="button"], input[type="button"]') as HTMLButtonElement | null;
      if (!control || ignored(control)) return;
      if (control.form && control.type === 'submit') return; // The submit is tracked as Lead.
      const text = (control.textContent || control.value || '').replace(/\s+/g, ' ').trim();
      metaEvent('ButtonClick', {label: (control.id || text || 'button').slice(0, 80)});
    });
    // deepInterest: 60% scrolled and 90 s on the page. deepPlus: deepInterest plus a started form.
    let formStarted = false, scrolled = false, timed = false, deepInterest = false, deepPlus = false;
    const tryDeepPlus = () => {
      if (!deepPlus && deepInterest && formStarted) deepPlus = metaEvent('deepPlus', {label:'deepInterest_formStart'});
    };
    const tryDeepInterest = () => {
      if (!deepInterest && scrolled && timed) deepInterest = metaEvent('deepInterest', {label:'scroll60_time90s'});
      tryDeepPlus();
    };
    // A milestone reached before consent is sent as soon as consent arrives.
    for (const event of consentEvents) w.addEventListener(event, tryDeepInterest);
    const started = new WeakSet<HTMLFormElement>();
    w.document.addEventListener('focusin', event => {
      const form = (event.target as Element | null)?.closest?.('form') as HTMLFormElement | null;
      if (!form || started.has(form) || notLead(form)) return;
      formStarted = true;
      if (metaEvent('FormStart', {label: formLabel(form)})) started.add(form);
      tryDeepPlus();
    });
    const checkScroll = () => {
      const max = w.document.documentElement.scrollHeight - w.innerHeight;
      if (scrolled || !(max <= 0 || w.scrollY / max >= 0.6)) return;
      scrolled = true;
      w.removeEventListener('scroll', checkScroll);
      tryDeepInterest();
    };
    w.addEventListener('scroll', checkScroll, {passive: true});
    checkScroll();
    w.setTimeout(() => { timed = true; tryDeepInterest(); }, 90000);
    // Lead at submit for every form, except forms whose application confirms the Lead itself
    // (data-lead="confirm" + tracker.confirm()) and search/dialog/consent forms.
    const lastLead = new WeakMap<HTMLFormElement, number>();
    w.document.addEventListener('submit', event => {
      const form = event.target as HTMLFormElement | null;
      if (!form || form.tagName !== 'FORM' || !config.formEvents || notLead(form) || form.dataset.lead === 'confirm') return;
      const now = Date.now();
      if (now - (lastLead.get(form) ?? 0) < 4000) return; // Double submit.
      const sent = metaEvent('Lead', {
        label: formLabel(form),
        email: fieldValue(form, 'input[type="email"], input[name*="mail" i]'),
        phone: fieldValue(form, 'input[type="tel"], input[name*="phone" i], input[name*="telefono" i], input[name*="cellulare" i], input[name*="mobile" i], input[name*="whatsapp" i]'),
      });
      if (sent) lastLead.set(form, now);
    });
  }
  const seen = new Set<string>();
  const confirm = (value: unknown, submittedConsent: unknown) => {
    const result = record(value), server = record(result.tracking);
    if (!active() || !config.enabled || !config.formEvents || result.ok !== true || result.confirmed !== true || server.enabled !== true || typeof result.eventId !== 'string' || !UUID.test(result.eventId) || seen.has(result.eventId)) return;
    seen.add(result.eventId);
    sync();
    const current = payload().consent, submitted = normalizeConsent(submittedConsent);
    const analytics = current.analytics && submitted.analytics, marketing = current.marketing && submitted.marketing;
    // Event endpoint: Pixel + server Lead with the confirmed id, unless the application's backend already sent it.
    const serverLead = marketing && !!eventEndpoint && server.serverMeta !== true && metaEvent('Lead', {eventId: result.eventId, label: 'confirmed'});
    if (config.mode === 'gtm') {
      if (analytics && marketing) w.dataLayer?.push({event: 'generate_lead', event_id: result.eventId});
      return;
    }
    if (analytics && gaLoaded && server.serverGA4 !== true) google('event', 'generate_lead', {event_id: result.eventId, page_location: page, page_referrer: ''});
    if (marketing && metaLoaded && !serverLead) w.fbq?.('track', 'Lead', {}, {eventID: result.eventId});
  };
  const tracker = {payload, confirm, pageViewId};
  if (config.enabled && config.mode === 'gtm' && config.gtmId && active()) gtmClients.set(w.document, tracker);
  sync();
  return tracker;
}
