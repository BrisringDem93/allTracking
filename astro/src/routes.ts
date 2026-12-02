/**
 * Built-in server routes (installed by the integration when `tracking` is set).
 * Runtime-neutral: no node:* imports. Secrets come from `getSecret` (astro:env/server), never from options.
 *
 * Destination: option `server` in astro.config, or these environment variables (an env value wins):
 *   ALLTRACKING_META_ENDPOINT        server.endpoint: n8n webhook (or Graph API `/events` URL with direct). Unset = no server events.
 *   ALLTRACKING_META_PIXEL_ID        server.pixelId (default: tracking.metaPixelId)
 *   ALLTRACKING_META_TEST_EVENT_CODE server.testEventCode (empty = production)
 *   ALLTRACKING_META_DIRECT=1        server.direct
 *   ALLTRACKING_META_AUTH_HEADER     server.authHeader
 *   ALLTRACKING_CONSENT_LOG_ENDPOINT server.consentLogEndpoint
 * Secrets, environment only:
 *   ALLTRACKING_META_ACCESS_TOKEN    CAPI token, if the relay expects it in the body
 *   ALLTRACKING_META_AUTH_VALUE      value of the relay auth header
 */
import {META_EVENT_NAMES, metaServerEvent, sendMetaEvents, validIp, type MetaEventName, type MetaRelayStatus} from './server.ts';
import {normalizeConsent, record, UUID} from './tracking.ts';
import type {normalizeBuiltIn} from './options.ts';

export type BuiltInSettings = ReturnType<typeof normalizeBuiltIn> & {
  /** Astro `site`, accepted as an extra origin behind proxies that rewrite Host. */
  site?: string;
};
export type GetSecret = (key: string) => string | undefined;
/** Subset of Astro's APIContext: `clientAddress` is a getter that throws on adapters without it. */
export interface RouteContext {request: Request; readonly clientAddress?: string}

const SIGNALS = ['none', 'gpc', 'dnt'];
const RECEIPT_KEYS = ['necessary', 'analytics', 'marketing', 'subjectId', 'receiptId', 'version', 'signal'];
const EVENT_KEYS = ['name', 'eventId', 'page', 'label', 'email', 'phone', 'tracking'];
/** Statuses after which a resend could not help: the event id is spent. */
const FINAL: MetaRelayStatus[] = ['meta_receipt', 'meta_zero', 'relay_ack_only', 'meta_error', 'skipped', 'invalid_config', 'invalid_test_code'];
const SENT: MetaRelayStatus[] = ['meta_receipt', 'meta_zero', 'relay_ack_only'];

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
});

const secret = (get: GetSecret, key: string) => {
  try { const value = get(key); return typeof value === 'string' ? value.trim() : ''; } catch { return ''; }
};
/** Environment value when set, otherwise the `server` option from astro.config. */
const setting = (get: GetSecret, key: string, fallback: string | undefined) => secret(get, key) || (fallback ?? '');

/** Hosts this site answers on. Browsers always send Origin on fetch POST; it must be one of them. */
function sameOrigin(request: Request, settings: BuiltInSettings): URL | null {
  if (request.headers.get('sec-fetch-site') === 'cross-site') return null;
  const origin = request.headers.get('origin');
  if (!origin) return null;
  let from: URL;
  try { from = new URL(origin); } catch { return null; }
  if (from.protocol !== 'https:' && from.protocol !== 'http:') return null;
  const hosts = new Set<string>();
  try { hosts.add(new URL(request.url).host); } catch { /* relative URL: other sources below */ }
  for (const name of ['host', 'x-forwarded-host']) {
    const value = request.headers.get(name)?.split(',')[0]?.trim().toLowerCase();
    if (value) hosts.add(value);
  }
  if (settings.site) { try { hosts.add(new URL(settings.site).host); } catch { /* invalid site ignored */ } }
  return hosts.has(from.host) ? from : null;
}

async function readJson(request: Request, max: number): Promise<{status: number; body?: Record<string, unknown>}> {
  if (request.method !== 'POST') return {status: 405};
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) return {status: 415};
  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > max) return {status: 413};
  let text: string;
  try { text = await request.text(); } catch { return {status: 400}; }
  if (text.length > max) return {status: 413};
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {status: 400};
    return {status: 200, body: value as Record<string, unknown>};
  } catch { return {status: 400}; }
}

const PRIVATE_V4 = [/^10\./, /^127\./, /^0\./, /^169\.254\./, /^192\.168\./, /^172\.(?:1[6-9]|2\d|3[01])\./, /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^(?:22[4-9]|2[3-5]\d)\./];
function publicIp(value: unknown): string {
  const ip = validIp(typeof value === 'string' ? value.trim().replace(/^\[|\]$/g, '') : '');
  if (!ip) return '';
  if (ip.includes(':')) return /^(?:::1?$|f[cd]|fe[89ab]|::ffff:)/i.test(ip) ? '' : ip;
  return PRIVATE_V4.some(range => range.test(ip)) ? '' : ip;
}

/** Same order as the WordPress plugin: CDN/proxy headers (public addresses only), then the socket address. */
export function clientIp(context: RouteContext): string {
  const headers = context.request.headers;
  for (const name of ['cf-connecting-ip', 'true-client-ip', 'x-real-ip']) {
    const ip = publicIp(headers.get(name));
    if (ip) return ip;
  }
  for (const part of (headers.get('x-forwarded-for') ?? '').split(',').slice(0, 20)) {
    const ip = publicIp(part);
    if (ip) return ip;
  }
  try { return validIp(context.clientAddress); } catch { return ''; }
}

/** GET config.json (prerendered): the public tracking setup. */
export const configResponse = (settings: BuiltInSettings) => () => reply(200, settings.tracking);
/** GET policy.json (prerendered): policy version and texts. */
export const policyResponse = (settings: BuiltInSettings) => () => reply(200, settings.policy);

/**
 * POST consent: validates the receipt, records it (server log + optional webhook) and confirms it.
 * Without a database the record is the hosting log line and/or ALLTRACKING_CONSENT_LOG_ENDPOINT.
 */
export function consentRoute(settings: BuiltInSettings, getSecret: GetSecret, fetcher: typeof fetch = globalThis.fetch) {
  return async ({request}: RouteContext): Promise<Response> => {
    if (!sameOrigin(request, settings)) return reply(403, {ok: false});
    const {status, body} = await readJson(request, 1024);
    if (!body) return reply(status, {ok: false});
    const keys = Object.keys(body);
    if (keys.length !== RECEIPT_KEYS.length || !RECEIPT_KEYS.every(key => keys.includes(key))
      || body.necessary !== true || typeof body.analytics !== 'boolean' || typeof body.marketing !== 'boolean'
      || typeof body.subjectId !== 'string' || !UUID.test(body.subjectId) || typeof body.receiptId !== 'string' || !UUID.test(body.receiptId)
      || !SIGNALS.includes(String(body.signal))) return reply(400, {ok: false});
    if (body.version !== settings.policy.version) return reply(409, {ok: false, error: 'version'});
    const receipt = {
      subjectId: body.subjectId, receiptId: body.receiptId, version: body.version,
      necessary: true, analytics: body.analytics, marketing: body.marketing, signal: body.signal,
      createdAt: new Date().toISOString(),
    };
    const logEndpoint = setting(getSecret, 'ALLTRACKING_CONSENT_LOG_ENDPOINT', settings.server?.consentLogEndpoint);
    if (logEndpoint) {
      // Confirm only after the external record succeeded: an unrecorded grant stays denied.
      try {
        const target = new URL(logEndpoint);
        if (target.protocol !== 'https:' || target.username || target.password) return reply(503, {ok: false});
        const response = await fetcher(target.href, {
          method: 'POST', headers: {...authHeader(settings, getSecret), 'Content-Type': 'application/json'},
          body: JSON.stringify({type: 'consent', receipt}), redirect: 'error', signal: AbortSignal.timeout(4000),
        });
        if (!response.ok) return reply(503, {ok: false});
      } catch { return reply(503, {ok: false}); }
    }
    console.info(`[alltracking] consent ${JSON.stringify(receipt)}`);
    return reply(200, {ok: true, receipt});
  };
}

function authHeader(settings: BuiltInSettings, getSecret: GetSecret): Record<string, string> {
  const name = setting(getSecret, 'ALLTRACKING_META_AUTH_HEADER', settings.server?.authHeader), value = secret(getSecret, 'ALLTRACKING_META_AUTH_VALUE');
  return name && value && /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name) && !/[\r\n]/.test(value) ? {[name]: value} : {};
}

/**
 * POST event: one Meta event (PageView, ButtonClick, FormStart, Lead, deepInterest, deepPlus) from this site's
 * browser runtime, forwarded to the relay with the same event_id the Pixel used. Requires current marketing
 * consent and a receipt for the current policy version, like the WordPress plugin requires its consent cookie.
 */
export function eventRoute(settings: BuiltInSettings, getSecret: GetSecret, fetcher?: typeof fetch) {
  // Per-instance dedup (serverless instances do not share it; Meta also deduplicates by event_id).
  const seen = new Map<string, number>();
  return async (context: RouteContext): Promise<Response> => {
    const {request} = context;
    const origin = sameOrigin(request, settings);
    if (!origin) return reply(403, {status: 'forbidden'});
    const {status, body} = await readJson(request, 8192);
    if (!body) return reply(status, {status: 'invalid'});
    if (Object.keys(body).some(key => !EVENT_KEYS.includes(key))) return reply(400, {status: 'invalid'});
    const name = body.name as MetaEventName, eventId = body.eventId;
    if (!META_EVENT_NAMES.includes(name) || typeof eventId !== 'string' || !UUID.test(eventId)) return reply(400, {status: 'invalid'});
    let page: URL;
    try { page = new URL(String(body.page)); } catch { return reply(400, {status: 'invalid'}); }
    if (page.origin !== origin.origin) return reply(400, {status: 'invalid'});

    const tracking = record(body.tracking), consent = normalizeConsent(tracking.consent), receipt = record(tracking.receipt);
    const receiptValid = typeof receipt.subjectId === 'string' && UUID.test(receipt.subjectId)
      && typeof receipt.receiptId === 'string' && UUID.test(receipt.receiptId) && receipt.version === settings.policy.version;
    // Not an error for the browser: without consent nothing is sent and nothing should be retried.
    if (!consent.marketing || !receiptValid) return reply(200, {status: 'no_consent'});

    const endpoint = setting(getSecret, 'ALLTRACKING_META_ENDPOINT', settings.server?.endpoint);
    if (!endpoint) return reply(200, {status: 'off'});
    if (seen.has(eventId)) return reply(200, {status: 'duplicate'});
    seen.set(eventId, Date.now());
    if (seen.size > 5000) seen.delete(seen.keys().next().value as string);

    const lead = name === 'Lead';
    const label = typeof body.label === 'string' ? body.label : '';
    const event = await metaServerEvent({
      name, eventId, url: page.href, consent, attribution: tracking.attribution,
      ip: clientIp(context), userAgent: request.headers.get('user-agent') ?? '',
      ...(lead && typeof body.email === 'string' ? {email: body.email} : {}),
      ...(lead && typeof body.phone === 'string' ? {phone: body.phone} : {}),
      ...(label ? {customData: {label}} : {}),
    });
    if (!event) { seen.delete(eventId); return reply(400, {status: 'invalid'}); }
    const direct = secret(getSecret, 'ALLTRACKING_META_DIRECT') === '1' || settings.server?.direct === true;
    const result = await sendMetaEvents([event], {
      endpoint, direct,
      pixelId: setting(getSecret, 'ALLTRACKING_META_PIXEL_ID', settings.server?.pixelId || settings.tracking.metaPixelId),
      accessToken: secret(getSecret, 'ALLTRACKING_META_ACCESS_TOKEN'),
      testEventCode: setting(getSecret, 'ALLTRACKING_META_TEST_EVENT_CODE', settings.server?.testEventCode),
      headers: authHeader(settings, getSecret),
      ...(fetcher ? {fetch: fetcher} : {}),
    });
    // Network/HTTP failures may be retried by the browser with the same id.
    if (!FINAL.includes(result.status)) seen.delete(eventId);
    if (!SENT.includes(result.status)) console.warn(`[alltracking] meta ${name} ${result.status}${result.http ? ` http ${result.http}` : ''}`);
    return reply(SENT.includes(result.status) || FINAL.includes(result.status) ? 200 : 502, {status: result.status});
  };
}
