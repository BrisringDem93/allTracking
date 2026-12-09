/**
 * Server-side Meta helpers (Conversions API via n8n relay or direct Graph API).
 * Runtime-neutral: no node:* imports, only fetch + Web Crypto (Workers/edge, Node >=22.18).
 * Never throws and never logs. Does NOT verify consent receipts: the caller must re-read the
 * receipt from its database before calling metaServerEvent().
 */
import {normalizeConsent, sanitizeAttribution, UUID} from './tracking.ts';

/** Same event names as the WordPress plugin, so one n8n workflow serves both. */
export type MetaEventName = 'PageView' | 'Lead' | 'ButtonClick' | 'FormStart' | 'deepInterest' | 'deepPlus';
export const META_EVENT_NAMES: readonly MetaEventName[] = ['PageView', 'Lead', 'ButtonClick', 'FormStart', 'deepInterest', 'deepPlus'];

export interface MetaServerEventInput {
  name: MetaEventName;
  /** UUID v4 shared with the browser Pixel (PageView: tracker.pageViewId; Lead: confirmed eventId). */
  eventId: string;
  /** Page URL; only origin + pathname are sent. */
  url: string;
  /** Consent ALREADY VERIFIED against the stored receipt. Only `marketing === true` allows an event. */
  consent: unknown;
  /** Unix time in seconds or milliseconds; default: now. */
  time?: number;
  ip?: string;
  userAgent?: string;
  /** `payload().attribution` from the browser: re-filtered here with the verified consent. */
  attribution?: unknown;
  email?: string;
  phone?: string;
  /** Flat `custom_data` (e.g. `{label}`): keys `[a-z_]`, string/number/boolean values, strings max 200 chars. */
  customData?: Record<string, unknown>;
}

export interface MetaServerEvent {
  event_name: MetaEventName;
  event_time: number;
  event_source_url: string;
  action_source: 'website';
  event_id: string;
  user_data: {
    client_ip_address?: string;
    client_user_agent?: string;
    external_id?: string;
    fbp?: string;
    fbc?: string;
    em?: string;
    ph?: string;
  };
  custom_data?: Record<string, string | number | boolean>;
}

export type MetaRelayStatus =
  | 'skipped' | 'invalid_config' | 'invalid_test_code' | 'transport_error'
  | 'meta_error' | 'http_error' | 'relay_ack_only' | 'meta_receipt' | 'meta_zero';

export interface SendMetaOptions {
  /** https URL: n8n webhook, or the full Graph API `/events` URL with `direct: true`. */
  endpoint: string;
  /** Numeric Pixel/Dataset id, sent as `pixel_id` to the relay (omitted with `direct`). */
  pixelId?: string;
  accessToken?: string;
  /** Events Manager → Test Events code. Empty/undefined = production. Invalid = nothing sent. */
  testEventCode?: string;
  /** Extra headers, e.g. the relay auth header. Content-Type is always JSON. */
  headers?: Record<string, string>;
  /** Direct Graph API call: body without `pixel_id`. */
  direct?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface MetaRelayResult {
  status: MetaRelayStatus;
  http?: number;
  eventsReceived?: number;
}

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const EMAIL = /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[^\s@<>()",;:\\]+$/;
const TEST_CODE = /^[A-Za-z0-9_-]{1,64}$/;

export function validIp(value: unknown): string {
  if (typeof value !== 'string') return '';
  const ip = value.trim();
  if (IPV4.test(ip)) return ip;
  if (ip.length > 45 || !ip.includes(':') || !/^[0-9A-Fa-f:.]+$/.test(ip)) return '';
  // WHATWG URL parsing validates IPv6 syntax without node:net.
  try { new URL(`http://[${ip}]/`); return ip; } catch { return ''; }
}

async function sha256(value: string): Promise<string> {
  try {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch { return ''; }
}

/** Builds one CAPI event in the same shape the WordPress plugin sends to n8n; null when not allowed. */
export async function metaServerEvent(input: MetaServerEventInput): Promise<MetaServerEvent | null> {
  try {
    if (!input || typeof input !== 'object') return null;
    const consent = normalizeConsent(input.consent);
    if (!consent.marketing) return null;
    if (!META_EVENT_NAMES.includes(input.name)) return null;
    if (typeof input.eventId !== 'string' || !UUID.test(input.eventId)) return null;
    let source: URL;
    try { source = new URL(String(input.url)); } catch { return null; }
    if (source.protocol !== 'https:' && source.protocol !== 'http:') return null;
    const raw = typeof input.time === 'number' && Number.isFinite(input.time) && input.time > 0 ? input.time : Date.now();
    // Below 1e11 the value can only be seconds (1e11 ms is 1973).
    const time = Math.floor(raw < 1e11 ? raw : raw / 1000);

    const user: MetaServerEvent['user_data'] = {};
    const ip = validIp(input.ip);
    if (ip) user.client_ip_address = ip;
    const agent = typeof input.userAgent === 'string' ? input.userAgent.trim().slice(0, 512) : '';
    if (agent && !/[\x00-\x1f\x7f]/.test(agent)) user.client_user_agent = agent;
    const attribution = sanitizeAttribution(input.attribution, consent);
    for (const key of ['external_id', 'fbp', 'fbc'] as const) if (attribution[key]) user[key] = attribution[key];
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (email.length <= 254 && EMAIL.test(email)) {
      const hash = await sha256(email);
      if (hash) user.em = hash;
    }
    // Digits only, without the international "00" prefix (same normalization as the WordPress plugin).
    const phone = typeof input.phone === 'string' ? input.phone.replace(/\D+/g, '').replace(/^00/, '') : '';
    if (phone.length >= 6 && phone.length <= 15) {
      const hash = await sha256(phone);
      if (hash) user.ph = hash;
    }

    const custom: Record<string, string | number | boolean> = {};
    if (input.customData && typeof input.customData === 'object' && !Array.isArray(input.customData)) {
      for (const [key, value] of Object.entries(input.customData).slice(0, 10)) {
        if (!/^[a-z_]{1,40}$/.test(key)) continue;
        if (typeof value === 'string') {
          const text = value.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
          if (text) custom[key] = text;
        } else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') custom[key] = value;
      }
    }

    return {
      event_name: input.name,
      event_time: time,
      event_source_url: source.origin + source.pathname,
      action_source: 'website',
      event_id: input.eventId,
      user_data: user,
      ...(Object.keys(custom).length ? {custom_data: custom} : {}),
    };
  } catch {
    return null;
  }
}

const validEvent = (event: unknown): event is MetaServerEvent => {
  if (!event || typeof event !== 'object') return false;
  const e = event as Record<string, unknown>;
  return META_EVENT_NAMES.includes(e.event_name as MetaEventName) && typeof e.event_id === 'string' && UUID.test(e.event_id)
    && e.action_source === 'website' && typeof e.event_time === 'number' && typeof e.event_source_url === 'string'
    && !!e.user_data && typeof e.user_data === 'object';
};

/**
 * POSTs `{data, pixel_id?, access_token?, test_event_code?}` (the WordPress relay envelope) and
 * classifies the answer exactly like the plugin's relay log.
 */
export async function sendMetaEvents(events: readonly unknown[], options: SendMetaOptions): Promise<MetaRelayResult> {
  try {
    const data = Array.isArray(events) ? events.filter(validEvent) : [];
    if (!data.length || data.length > 1000) return {status: 'skipped'};
    if (!options || typeof options !== 'object') return {status: 'invalid_config'};
    let endpoint: URL;
    try { endpoint = new URL(String(options.endpoint)); } catch { return {status: 'invalid_config'}; }
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) return {status: 'invalid_config'};
    const pixel = options.pixelId === undefined || options.pixelId === '' ? '' : String(options.pixelId).trim();
    if (pixel && !/^\d{5,25}$/.test(pixel)) return {status: 'invalid_config'};
    const test = options.testEventCode === undefined || options.testEventCode === '' ? '' : String(options.testEventCode);
    if (test && !TEST_CODE.test(test)) return {status: 'invalid_test_code'}; // Never fall back to production.
    const token = typeof options.accessToken === 'string' ? options.accessToken.trim() : '';

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.headers ?? {})) if (typeof value === 'string') headers[name] = value;
    headers['Content-Type'] = 'application/json';
    const body = {
      data,
      ...(pixel && !options.direct ? {pixel_id: pixel} : {}),
      ...(token ? {access_token: token} : {}),
      ...(test ? {test_event_code: test} : {}),
    };
    const send = options.fetch ?? globalThis.fetch;
    const timeout = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 5000;

    let response: Response;
    try {
      response = await send(endpoint.href, {method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeout)});
    } catch { return {status: 'transport_error'}; }
    const http = response.status;
    let parsed: Record<string, unknown> = {};
    try {
      const text = await response.text();
      const value: unknown = text.length <= 65536 ? JSON.parse(text) : null;
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch { /* non-JSON acknowledgement */ }
    const count = parsed.events_received;
    const received = typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : undefined;
    let status: MetaRelayStatus;
    if (parsed.error !== undefined && parsed.error !== null) status = 'meta_error';
    else if (http < 200 || http >= 300) status = 'http_error';
    else if (received === undefined) status = 'relay_ack_only';
    else status = received > 0 ? 'meta_receipt' : 'meta_zero';
    return {status, http, ...(received === undefined ? {} : {eventsReceived: received})};
  } catch {
    return {status: 'transport_error'};
  }
}
