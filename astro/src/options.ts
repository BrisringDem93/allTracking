import {normalizeGuard, type GuardOptions} from './guard-config.ts';
import {safeSettingsPath, type DebugSettings} from './diagnostics.ts';

/** Public tracking setup served by the built-in config route. Never put secrets here. */
export interface TrackingSettings {
  mode: 'direct' | 'gtm';
  gtmId?: string;
  ga4Id?: string;
  /** Browser Pixel (direct mode) and default `pixel_id` for the server relay (both modes). */
  metaPixelId?: string;
  /** Default `bridge` (built-in banner). */
  cmp?: 'bridge' | 'cookiebot' | 'iubenda';
  /** Default true. */
  attribution?: boolean;
  /** Default true. */
  formEvents?: boolean;
}

/** Consent policy served by the built-in policy route. Changing `version` asks every visitor again. */
export interface PolicySettings {
  version?: string;
  privacy?: string;
  cookie?: string;
}

/**
 * Where the built-in server sends Meta events (the WordPress "endpoint server", e.g. an n8n webhook).
 * Only non-secret values: the access token and the auth header value come from environment variables.
 * An environment variable, when set, wins over the value here (e.g. a staging test code).
 */
export interface ServerSettings {
  /** https n8n webhook, or the Graph API `/events` URL with `direct: true`. Env: ALLTRACKING_META_ENDPOINT. */
  endpoint?: string;
  /** Dataset/Pixel id sent as `pixel_id` (default: tracking.metaPixelId). Env: ALLTRACKING_META_PIXEL_ID. */
  pixelId?: string;
  /** Events Manager test code; omit in production. Env: ALLTRACKING_META_TEST_EVENT_CODE. */
  testEventCode?: string;
  /** Call the Graph API directly instead of a relay. Env: ALLTRACKING_META_DIRECT=1. */
  direct?: boolean;
  /** Auth header name for the relay (e.g. X-API-Key); its value only from env ALLTRACKING_META_AUTH_VALUE. */
  authHeader?: string;
  /** https webhook that stores every consent receipt. Env: ALLTRACKING_CONSENT_LOG_ENDPOINT. */
  consentLogEndpoint?: string;
}

export interface Options {
  disabled?: boolean;
  /** Exact pathname and its descendants, not a glob. */
  exclude?: string[];
  /** Built-in mode: the integration serves config, policy, consent receipts and Meta server events itself. */
  tracking?: TrackingSettings;
  policy?: PolicySettings;
  /** Built-in mode: destination of the Meta server events (n8n webhook or Graph API). */
  server?: ServerSettings;
  configEndpoint?: string;
  policyEndpoint?: string;
  consentEndpoint?: string;
  /** Optional same-origin POST target for the server PageView beacon. Omitted = beacon off. */
  pageViewEndpoint?: string;
  /** Same-origin POST target for every Meta server event (set automatically in built-in mode). */
  eventEndpoint?: string;
  guard?: GuardOptions;
  debug?: DebugSettings;
}

export const BUILT_IN_ROUTES = {
  configEndpoint: '/_alltracking/config.json',
  policyEndpoint: '/_alltracking/policy.json',
  consentEndpoint: '/_alltracking/consent',
  eventEndpoint: '/_alltracking/event',
} as const;

const DEFAULT_POLICY = {
  version: '1',
  privacy: 'I dati di navigazione sono usati solo per le finalità che hai accettato. Puoi cambiare la scelta in qualsiasi momento.',
  cookie: 'I cookie di statistica e marketing si attivano solo dopo il tuo consenso.',
};

// Mandatory separators keep matching linear: an optional "/" between repeated segments backtracks exponentially.
const path = (input: unknown): string => {
  if (typeof input !== 'string' || input.length > 200 || !/^\/(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)*\/?)?$(?![\s\S])/.test(input)) throw new TypeError('Invalid local endpoint/path');
  return input;
};

const plain = (value: unknown, name: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`Invalid ${name} options`);
  return value as Record<string, unknown>;
};

/** Strict validation of the built-in setup: a wrong ID fails the build instead of silently disabling tracking. */
export function normalizeBuiltIn(value: Options) {
  const tracking = plain(value.tracking, 'tracking');
  for (const key of Object.keys(tracking)) if (!['mode','gtmId','ga4Id','metaPixelId','cmp','attribution','formEvents'].includes(key)) throw new TypeError(`Unknown tracking option: ${key}`);
  if (tracking.mode !== 'direct' && tracking.mode !== 'gtm') throw new TypeError('tracking.mode must be "direct" or "gtm"');
  const id = (key: string, pattern: RegExp) => {
    if (tracking[key] === undefined) return '';
    if (typeof tracking[key] !== 'string' || !pattern.test(tracking[key])) throw new TypeError(`Invalid tracking.${key}`);
    return tracking[key] as string;
  };
  const gtmId = id('gtmId', /^GTM-[A-Z0-9]{4,20}$/), ga4Id = id('ga4Id', /^G-[A-Z0-9]{4,20}$/), metaPixelId = id('metaPixelId', /^\d{5,25}$/);
  if (tracking.mode === 'gtm' && !gtmId) throw new TypeError('tracking.gtmId is required in gtm mode');
  if (tracking.mode === 'direct' && !ga4Id && !metaPixelId) throw new TypeError('tracking.ga4Id or tracking.metaPixelId is required in direct mode');
  if (tracking.cmp !== undefined && !['bridge','cookiebot','iubenda'].includes(tracking.cmp as string)) throw new TypeError('Invalid tracking.cmp');
  for (const key of ['attribution','formEvents']) if (tracking[key] !== undefined && typeof tracking[key] !== 'boolean') throw new TypeError(`tracking.${key} must be boolean`);

  const policy = value.policy === undefined ? {} : plain(value.policy, 'policy');
  for (const key of Object.keys(policy)) if (!['version','privacy','cookie'].includes(key)) throw new TypeError(`Unknown policy option: ${key}`);
  const version = policy.version ?? DEFAULT_POLICY.version;
  if (typeof version !== 'string' || !/^[A-Za-z0-9._-]{1,128}$(?![\s\S])/.test(version)) throw new TypeError('Invalid policy.version');
  const text = (key: 'privacy' | 'cookie') => {
    const v = policy[key] ?? DEFAULT_POLICY[key];
    if (typeof v !== 'string' || !v.trim() || v.length > 50000) throw new TypeError(`Invalid policy.${key}`);
    return v;
  };
  const server = value.server === undefined ? {} : plain(value.server, 'server');
  for (const key of Object.keys(server)) {
    if (['accessToken','token','authValue','secret'].includes(key)) throw new TypeError(`server.${key} is a secret: set it as an environment variable (ALLTRACKING_META_ACCESS_TOKEN / ALLTRACKING_META_AUTH_VALUE), never in astro.config`);
    if (!['endpoint','pixelId','testEventCode','direct','authHeader','consentLogEndpoint'].includes(key)) throw new TypeError(`Unknown server option: ${key}`);
  }
  const https = (key: string) => {
    if (server[key] === undefined) return '';
    let url: URL;
    try { url = new URL(String(server[key])); } catch { throw new TypeError(`Invalid server.${key}: https URL required`); }
    if (typeof server[key] !== 'string' || url.protocol !== 'https:' || url.username || url.password) throw new TypeError(`Invalid server.${key}: https URL required, without credentials`);
    return url.href;
  };
  const match = (key: string, pattern: RegExp) => {
    if (server[key] === undefined) return '';
    if (typeof server[key] !== 'string' || !pattern.test(server[key])) throw new TypeError(`Invalid server.${key}`);
    return server[key] as string;
  };
  if (server.direct !== undefined && typeof server.direct !== 'boolean') throw new TypeError('server.direct must be boolean');
  const relay = {
    endpoint: https('endpoint'), consentLogEndpoint: https('consentLogEndpoint'),
    pixelId: match('pixelId', /^\d{5,25}$/), testEventCode: match('testEventCode', /^[A-Za-z0-9_-]{1,64}$/),
    authHeader: match('authHeader', /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/), direct: server.direct === true,
  };
  return {
    server: relay,
    tracking: {
      enabled: true as const, mode: tracking.mode,
      ...(gtmId ? {gtmId} : {}), ...(ga4Id ? {ga4Id} : {}), ...(metaPixelId ? {metaPixelId} : {}),
      cmp: (tracking.cmp ?? 'bridge') as 'bridge' | 'cookiebot' | 'iubenda',
      attribution: tracking.attribution !== false,
      formEvents: tracking.formEvents !== false,
      serverMeta: true as const,
    },
    policy: {ready: true as const, version, privacy: text('privacy'), cookie: text('cookie')},
  };
}

/** `base` is Astro's base path: built-in routes live under it. */
export function normalizeOptions(value: Options = {}, base = '/') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid options');
  const keys = ['disabled','exclude','tracking','policy','server','configEndpoint','policyEndpoint','consentEndpoint','pageViewEndpoint','eventEndpoint','guard','debug'];
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new TypeError(`Unknown option: ${key}`);
  if (value.disabled !== undefined && typeof value.disabled !== 'boolean') throw new TypeError('disabled must be boolean');
  if (value.exclude !== undefined && (!Array.isArray(value.exclude) || value.exclude.length > 100)) throw new TypeError('Invalid exclude paths');
  const debug = value.debug ?? {mode:'off' as const};
  if (value.debug === null || !debug || typeof debug !== 'object' || Array.isArray(debug)
    || Object.keys(debug).some(key => !['mode','settingsPath'].includes(key))
    || !['off','public'].includes(debug.mode)) throw new TypeError('Invalid debug options');
  if (debug.settingsPath !== undefined && (!safeSettingsPath(debug.settingsPath) || !path(debug.settingsPath))) throw new TypeError('Invalid settings path');
  const builtIn = value.tracking !== undefined;
  for (const key of ['policy','server'] as const) if (!builtIn && value[key] !== undefined) throw new TypeError(`${key} requires tracking (built-in mode)`);
  let endpoints: {configEndpoint: string; policyEndpoint: string; consentEndpoint: string; pageViewEndpoint?: string; eventEndpoint?: string};
  if (builtIn) {
    // The routes are injected by the integration: a host endpoint here would never be called.
    for (const key of ['configEndpoint','policyEndpoint','consentEndpoint','pageViewEndpoint','eventEndpoint'] as const) {
      if (value[key] !== undefined) throw new TypeError(`${key} cannot be combined with tracking: built-in mode serves its own endpoints`);
    }
    normalizeBuiltIn(value);
    const prefix = path(typeof base === 'string' && base ? base : '/').replace(/\/+$/, '');
    endpoints = Object.fromEntries(Object.entries(BUILT_IN_ROUTES).map(([key, route]) => [key, path(prefix + route)])) as typeof endpoints;
  } else {
    endpoints = {
      configEndpoint: path(value.configEndpoint ?? '/api/tracking-config'),
      policyEndpoint: path(value.policyEndpoint ?? '/api/consent-policy'),
      consentEndpoint: path(value.consentEndpoint ?? '/api/consent'),
      // Omitted when unset: normalized options are re-normalized (inline head, page bootstrap).
      ...(value.pageViewEndpoint === undefined ? {} : {pageViewEndpoint: path(value.pageViewEndpoint)}),
      ...(value.eventEndpoint === undefined ? {} : {eventEndpoint: path(value.eventEndpoint)}),
    };
  }
  return {
    disabled: value.disabled === true,
    exclude: (value.exclude ?? ['/admin']).map(path),
    ...endpoints,
    guard: normalizeGuard(value.guard),
    debug: {...debug},
  };
}
