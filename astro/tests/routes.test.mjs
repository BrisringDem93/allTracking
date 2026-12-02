import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
const {consentRoute, eventRoute, clientIp, configResponse, policyResponse} = await import('../src/routes.ts');
const {normalizeBuiltIn} = await import('../src/options.ts');

const settings = normalizeBuiltIn({tracking:{mode:'direct', metaPixelId:'123456789', ga4Id:'G-TEST123'}, policy:{version:'v2'}});
const SUBJECT = '11111111-1111-4111-8111-111111111111', RECEIPT = '22222222-2222-4222-8222-222222222222', EVENT = '33333333-3333-4333-8333-333333333333';
const sha = value => createHash('sha256').update(value).digest('hex');
const env = (values = {}) => key => values[key];
const ENV = {ALLTRACKING_META_ENDPOINT:'https://n8n.test/webhook/meta'};

const request = (path, body, headers = {}) => new Request(`https://site.test${path}`, {
  method:'POST',
  headers:{'content-type':'application/json', origin:'https://site.test', 'sec-fetch-site':'same-origin', ...headers},
  body:typeof body === 'string' ? body : JSON.stringify(body),
});
const receiptBody = (extra = {}) => ({necessary:true, analytics:true, marketing:true, subjectId:SUBJECT, receiptId:RECEIPT, version:'v2', signal:'none', ...extra});
const tracking = (extra = {}) => ({
  consent:{analytics:true, marketing:true},
  attribution:{fbclid:'CLICK', fbp:'fb.1.1700000000000.123', external_id:'55555555-5555-4555-8555-555555555555', utm_source:'ads'},
  receipt:{subjectId:SUBJECT, receiptId:RECEIPT, version:'v2'},
  ...extra,
});
const eventBody = (extra = {}) => ({name:'PageView', eventId:EVENT, page:'https://site.test/offerta?utm_source=ads', tracking:tracking(), ...extra});
const relay = (reply = () => Response.json({events_received:1})) => {
  const calls = [];
  const fetcher = async (url, init) => { calls.push({url, init, body:JSON.parse(init.body)}); return reply(calls.length); };
  return {calls, fetcher};
};
const quiet = t => { t.mock.method(console, 'info', () => {}); t.mock.method(console, 'warn', () => {}); };

test('routes module is runtime-neutral: only relative imports, no node:*', () => {
  const source = readFileSync(new URL('../src/routes.ts', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^\s*import\b[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1]);
  assert.deepEqual(imports.sort(), ['./options.ts', './server.ts', './tracking.ts']);
  assert.doesNotMatch(source, /\bimport\(|require\(|process\.env/);
});

test('config and policy routes serve the validated public setup only', async () => {
  const config = await configResponse(settings)().json();
  assert.deepEqual(config, {enabled:true, mode:'direct', ga4Id:'G-TEST123', metaPixelId:'123456789', cmp:'bridge', attribution:true, formEvents:true, serverMeta:true});
  const policy = await policyResponse(settings)().json();
  assert.equal(policy.ready, true);
  assert.equal(policy.version, 'v2');
  assert.ok(policy.privacy.length > 10 && policy.cookie.length > 10, 'default texts keep the banner usable');
});

test('consent route confirms a valid receipt for the current policy and logs it', async t => {
  const logs = [];
  t.mock.method(console, 'info', line => logs.push(line));
  const route = consentRoute(settings, env());
  const response = await route({request:request('/_alltracking/consent', receiptBody())});
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.ok, true);
  const {createdAt, ...receipt} = result.receipt;
  assert.deepEqual(receipt, receiptBody());
  assert.ok(Math.abs(Date.parse(createdAt) - Date.now()) < 5000);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[alltracking\] consent \{.*"receiptId":"22222222-2222-4222-8222-222222222222"/);
});

test('consent route rejects foreign origins, wrong shapes and old policy versions', async t => {
  quiet(t);
  const route = consentRoute(settings, env());
  const status = async (req) => (await route({request:req})).status;
  assert.equal(await status(request('/c', receiptBody(), {origin:'https://evil.test'})), 403);
  assert.equal(await status(request('/c', receiptBody(), {'sec-fetch-site':'cross-site'})), 403);
  assert.equal(await status(request('/c', receiptBody(), {origin:''})), 403, 'missing Origin');
  assert.equal(await status(request('/c', receiptBody(), {'content-type':'text/plain'})), 415);
  assert.equal(await status(request('/c', JSON.stringify(receiptBody()) + ' '.repeat(1100))), 413);
  assert.equal(await status(request('/c', '{not json')), 400);
  for (const body of [receiptBody({extra:1}), receiptBody({necessary:false}), receiptBody({analytics:'yes'}), receiptBody({subjectId:'x'}), receiptBody({signal:'maybe'}), [receiptBody()]]) {
    assert.equal(await status(request('/c', body)), 400, JSON.stringify(body));
  }
  assert.equal(await status(request('/c', receiptBody({version:'v1'}))), 409);
  assert.equal(await status(new Request('https://site.test/c', {method:'GET', headers:{origin:'https://site.test'}})), 405);
});

test('consent log endpoint must store the receipt before it is confirmed', async t => {
  quiet(t);
  const ok = relay(() => new Response(null, {status:204}));
  const values = {ALLTRACKING_CONSENT_LOG_ENDPOINT:'https://n8n.test/webhook/consent', ALLTRACKING_META_AUTH_HEADER:'X-Key', ALLTRACKING_META_AUTH_VALUE:'secret'};
  const response = await consentRoute(settings, env(values), ok.fetcher)({request:request('/c', receiptBody())});
  assert.equal(response.status, 200);
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].url, 'https://n8n.test/webhook/consent');
  assert.equal(ok.calls[0].init.headers['X-Key'], 'secret');
  assert.equal(ok.calls[0].init.redirect, 'error');
  assert.equal(ok.calls[0].body.type, 'consent');
  assert.equal(ok.calls[0].body.receipt.receiptId, RECEIPT);
  for (const fetcher of [relay(() => new Response('', {status:500})).fetcher, async () => { throw new TypeError('offline'); }]) {
    assert.equal((await consentRoute(settings, env(values), fetcher)({request:request('/c', receiptBody())})).status, 503);
  }
  assert.equal((await consentRoute(settings, env({ALLTRACKING_CONSENT_LOG_ENDPOINT:'http://n8n.test/x'}), ok.fetcher)({request:request('/c', receiptBody())})).status, 503, 'https only');
});

test('event route relays a PageView to n8n in the WordPress envelope', async t => {
  quiet(t);
  const {calls, fetcher} = relay();
  const route = eventRoute(settings, env({...ENV, ALLTRACKING_META_TEST_EVENT_CODE:'TEST123', ALLTRACKING_META_AUTH_HEADER:'X-Key', ALLTRACKING_META_AUTH_VALUE:'secret'}), fetcher);
  const response = await route({request:request('/_alltracking/event', eventBody(), {'user-agent':'Mozilla/5.0 Test', 'x-forwarded-for':'10.0.0.1, 203.0.113.7'}), clientAddress:'127.0.0.1'});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {status:'meta_receipt'});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://n8n.test/webhook/meta');
  assert.equal(calls[0].init.headers['X-Key'], 'secret');
  const {data, ...envelope} = calls[0].body;
  assert.deepEqual(envelope, {pixel_id:'123456789', test_event_code:'TEST123'});
  assert.equal(data.length, 1);
  const [event] = data;
  assert.equal(event.event_name, 'PageView');
  assert.equal(event.event_id, EVENT);
  assert.equal(event.action_source, 'website');
  assert.equal(event.event_source_url, 'https://site.test/offerta');
  assert.equal(event.user_data.client_ip_address, '203.0.113.7', 'first public forwarded address');
  assert.equal(event.user_data.client_user_agent, 'Mozilla/5.0 Test');
  assert.equal(event.user_data.fbp, 'fb.1.1700000000000.123');
  assert.equal(event.user_data.external_id, '55555555-5555-4555-8555-555555555555');
  assert.equal(event.user_data.em, undefined);
  assert.equal(JSON.stringify(calls[0].body).includes('utm_source'), false);
});

test('event route sends every WordPress event name; contact data only for Lead, hashed', async t => {
  quiet(t);
  const {calls, fetcher} = relay();
  const route = eventRoute(settings, env(ENV), fetcher);
  const names = ['PageView', 'ButtonClick', 'FormStart', 'Lead', 'deepInterest', 'deepPlus'];
  for (const [i, name] of names.entries()) {
    const eventId = `33333333-3333-4333-8333-33333333333${i}`;
    const response = await route({request:request('/e', eventBody({name, eventId, label:` ${name} label `, email:' Mario.Rossi@Example.TEST ', phone:'0039 333 123 4567'}))});
    assert.equal(response.status, 200, name);
  }
  assert.deepEqual(calls.map(c => c.body.data[0].event_name), names);
  for (const call of calls) {
    const event = call.body.data[0];
    assert.equal(event.custom_data.label, `${event.event_name} label`);
    if (event.event_name === 'Lead') {
      assert.equal(event.user_data.em, sha('mario.rossi@example.test'));
      assert.equal(event.user_data.ph, sha('393331234567'));
    } else {
      assert.equal(event.user_data.em, undefined, event.event_name);
      assert.equal(event.user_data.ph, undefined, event.event_name);
    }
  }
});

test('event route never sends without marketing consent and a receipt for the current policy', async t => {
  quiet(t);
  const {calls, fetcher} = relay();
  const route = eventRoute(settings, env(ENV), fetcher);
  for (const extra of [
    {consent:{analytics:true, marketing:false}},
    {consent:{marketing:'true'}},
    {receipt:undefined},
    {receipt:{subjectId:SUBJECT, receiptId:RECEIPT, version:'v1'}},
    {receipt:{subjectId:'x', receiptId:RECEIPT, version:'v2'}},
  ]) {
    const response = await route({request:request('/e', eventBody({tracking:tracking(extra)}))});
    assert.equal(response.status, 200, 'not an error: the browser must not retry');
    assert.deepEqual(await response.json(), {status:'no_consent'}, JSON.stringify(extra));
  }
  assert.equal(calls.length, 0);
});

test('event route validates origin, name, id, page and shape', async t => {
  quiet(t);
  const {calls, fetcher} = relay();
  const route = eventRoute(settings, env(ENV), fetcher);
  const status = async (body, headers) => (await route({request:request('/e', body, headers)})).status;
  assert.equal(await status(eventBody(), {origin:'https://evil.test'}), 403);
  assert.equal(await status(eventBody(), {'sec-fetch-site':'cross-site'}), 403);
  for (const body of [
    eventBody({name:'Purchase'}), eventBody({name:'FormSubmit'}), eventBody({eventId:'evt_1_abc'}),
    eventBody({page:'https://evil.test/'}), eventBody({page:'javascript:alert(1)'}), eventBody({extra:true}),
  ]) assert.equal(await status(body), 400, JSON.stringify(body).slice(0, 80));
  assert.equal(await status(JSON.stringify(eventBody({label:'x'.repeat(9000)}))), 413);
  assert.equal(calls.length, 0);
  // Behind a proxy that rewrites the request URL, the public Host / X-Forwarded-Host / site still match.
  const proxied = new Request('http://127.0.0.1:4321/_alltracking/event', {method:'POST', headers:{'content-type':'application/json', origin:'https://site.test', 'x-forwarded-host':'site.test'}, body:JSON.stringify(eventBody())});
  assert.equal((await route({request:proxied})).status, 200);
  const viaSite = eventRoute({...settings, site:'https://site.test'}, env(ENV), fetcher);
  const internal = new Request('http://127.0.0.1:4321/_alltracking/event', {method:'POST', headers:{'content-type':'application/json', origin:'https://site.test'}, body:JSON.stringify(eventBody({eventId:'33333333-3333-4333-8333-3333333333aa'}))});
  assert.equal((await viaSite({request:internal})).status, 200);
});

test('event route: off without relay, deduplicates, and allows one resend after a relay failure', async t => {
  quiet(t);
  assert.deepEqual(await (await eventRoute(settings, env(), relay().fetcher)({request:request('/e', eventBody())})).json(), {status:'off'});
  let failing = true;
  const {calls, fetcher} = relay(() => failing ? new Response('', {status:500}) : Response.json({events_received:1}));
  const route = eventRoute(settings, env(ENV), fetcher);
  const first = await route({request:request('/e', eventBody())});
  assert.equal(first.status, 502, 'the browser may retry');
  failing = false;
  assert.equal((await route({request:request('/e', eventBody())})).status, 200);
  assert.deepEqual(await (await route({request:request('/e', eventBody())})).json(), {status:'duplicate'});
  assert.equal(calls.length, 2);
  // Direct Graph API: no pixel_id in the body.
  const direct = relay();
  await eventRoute(settings, env({ALLTRACKING_META_ENDPOINT:'https://graph.facebook.com/v21.0/123456789/events', ALLTRACKING_META_DIRECT:'1', ALLTRACKING_META_ACCESS_TOKEN:'TOKEN'}), direct.fetcher)({request:request('/e', eventBody())});
  assert.equal(direct.calls[0].body.pixel_id, undefined);
  assert.equal(direct.calls[0].body.access_token, 'TOKEN');
});

test('clientIp prefers public proxy addresses, then the socket address', () => {
  const ctx = (headers, clientAddress) => ({request:new Request('https://site.test/', {headers}), get clientAddress() { if (clientAddress instanceof Error) throw clientAddress; return clientAddress; }});
  assert.equal(clientIp(ctx({'cf-connecting-ip':'198.51.100.4', 'x-forwarded-for':'203.0.113.7'}, '10.0.0.2')), '198.51.100.4');
  assert.equal(clientIp(ctx({'x-real-ip':'192.168.1.4', 'x-forwarded-for':'10.1.1.1, 172.16.0.3, 2001:db8::1'}, '10.0.0.2')), '2001:db8::1');
  assert.equal(clientIp(ctx({'x-forwarded-for':'fd00::1, fe80::1, ::1, 100.64.0.1'}, '127.0.0.1')), '127.0.0.1', 'only private: socket address');
  assert.equal(clientIp(ctx({'x-forwarded-for':'not-an-ip'}, new Error('unsupported adapter'))), '');
});

test('server option from astro.config is the destination; environment variables win', async t => {
  quiet(t);
  const configured = normalizeBuiltIn({tracking:{mode:'gtm', gtmId:'GTM-TEST123'}, policy:{version:'v2'}, server:{endpoint:'https://n8n.example.com/webhook/meta', pixelId:'987654321', testEventCode:'OPT1', authHeader:'X-API-Key', consentLogEndpoint:'https://n8n.example.com/webhook/consent'}});
  const fromOption = relay();
  await eventRoute(configured, env({ALLTRACKING_META_AUTH_VALUE:'k3y'}), fromOption.fetcher)({request:request('/e', eventBody())});
  assert.equal(fromOption.calls[0].url, 'https://n8n.example.com/webhook/meta');
  assert.equal(fromOption.calls[0].body.pixel_id, '987654321');
  assert.equal(fromOption.calls[0].body.test_event_code, 'OPT1');
  assert.equal(fromOption.calls[0].init.headers['X-API-Key'], 'k3y', 'header name from the option, value from the environment');
  const overridden = relay();
  await eventRoute(configured, env({ALLTRACKING_META_ENDPOINT:'https://staging.test/hook', ALLTRACKING_META_TEST_EVENT_CODE:'ENV9'}), overridden.fetcher)({request:request('/e', eventBody())});
  assert.equal(overridden.calls[0].url, 'https://staging.test/hook');
  assert.equal(overridden.calls[0].body.test_event_code, 'ENV9');
  assert.equal(overridden.calls[0].init.headers['X-API-Key'], undefined, 'no value, no header');
  const log = relay(() => new Response(null, {status:204}));
  assert.equal((await consentRoute(configured, env(), log.fetcher)({request:request('/c', receiptBody())})).status, 200);
  assert.equal(log.calls[0].url, 'https://n8n.example.com/webhook/consent');
});
