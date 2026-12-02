import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
const server = await import('../src/server.ts');
const {metaServerEvent, sendMetaEvents} = server;

const ID = '44444444-4444-4444-8444-444444444444';
const yes = {analytics:false, marketing:true};
const sha = value => createHash('sha256').update(value).digest('hex');
const base = {name:'Lead', eventId:ID, url:'https://site.test/contatti?email=x@y.test#form', consent:yes, time:1_764_500_000_000};

test('server module is runtime-neutral: only relative imports, no node:*', () => {
  const source = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^\s*import\b[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1]);
  assert.deepEqual(imports, ['./tracking.ts']);
  assert.doesNotMatch(source, /\bimport\(|require\(/);
});

test('metaServerEvent requires verified marketing consent', async () => {
  for (const consent of [undefined, null, {}, {analytics:true, marketing:false}, {marketing:'true'}, {marketing:1}]) {
    assert.equal(await metaServerEvent({...base, consent}), null, JSON.stringify(consent));
  }
  assert.ok(await metaServerEvent(base));
});

test('metaServerEvent validates name, eventId and url', async () => {
  for (const name of ['Purchase', 'pageview', '', undefined]) assert.equal(await metaServerEvent({...base, name}), null, String(name));
  for (const eventId of ['evt_1_abc', '44444444-4444-1444-8444-444444444444', `${ID}\n`, '', 7]) assert.equal(await metaServerEvent({...base, eventId}), null, String(eventId));
  for (const url of ['javascript:alert(1)', 'ftp://site.test/', 'not a url', '', undefined]) assert.equal(await metaServerEvent({...base, url}), null, String(url));
  assert.equal(await metaServerEvent(null), null);
});

test('metaServerEvent builds the WordPress-compatible CAPI event', async () => {
  const event = await metaServerEvent({
    ...base,
    ip:' 203.0.113.7 ',
    userAgent:'  Mozilla/5.0 Test  ',
    attribution:{external_id:'55555555-5555-4555-8555-555555555555', fbp:'fb.1.1700000000000.123', fbc:'fb.1.1700000000000.CLICK', fbclid:'CLICK', utm_source:'ads', email:'private@example.test'},
    email:'  Mario.Rossi@Example.TEST ',
    phone:'+39 333-123 4567',
  });
  assert.deepEqual(event, {
    event_name:'Lead',
    event_time:1_764_500_000,
    event_source_url:'https://site.test/contatti',
    action_source:'website',
    event_id:ID,
    user_data:{
      client_ip_address:'203.0.113.7',
      client_user_agent:'Mozilla/5.0 Test',
      external_id:'55555555-5555-4555-8555-555555555555',
      fbp:'fb.1.1700000000000.123',
      fbc:'fb.1.1700000000000.CLICK',
      em:sha('mario.rossi@example.test'),
      ph:sha('393331234567'),
    },
  });
  assert.doesNotMatch(JSON.stringify(event), /private@|fbclid|utm_source|email=/);
});

test('metaServerEvent hashing matches a known SHA-256 vector and drops invalid fields', async () => {
  const known = await metaServerEvent({...base, phone:'123-456'});
  assert.equal(known.user_data.ph, '8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92');
  const prefixed = await metaServerEvent({...base, phone:'0039 333 1234567'});
  assert.equal(prefixed.user_data.ph, sha('393331234567'), 'international 00 prefix dropped like the WordPress plugin');
  const event = await metaServerEvent({...base, name:'PageView', time:1_764_500_000, ip:'1.2.3.256', userAgent:'bad\nagent', email:'not-an-email', phone:'12345', attribution:{fbc:'bad value', external_id:'nope'}});
  assert.equal(event.event_name, 'PageView');
  assert.equal(event.event_time, 1_764_500_000, 'seconds are kept');
  assert.deepEqual(event.user_data, {});
  for (const ip of ['2001:db8::1', '::ffff:192.0.2.1']) assert.equal((await metaServerEvent({...base, ip})).user_data.client_ip_address, ip);
  for (const ip of ['::1%eth0', 'abc', '2001:db8::g', '[::1]', '1.2.3']) assert.equal((await metaServerEvent({...base, ip})).user_data.client_ip_address, undefined, ip);
  assert.equal((await metaServerEvent({...base, userAgent:'x'.repeat(600)})).user_data.client_user_agent.length, 512);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(Math.abs((await metaServerEvent({...base, time:undefined})).event_time - now) <= 2);
  assert.deepEqual((await metaServerEvent({...base, consent:{analytics:true, marketing:true}, attribution:{fbclid:'CLICK', utm_source:'ads'}})).user_data, {}, 'only Meta identifiers reach user_data');
});

const relay = (response, calls = []) => async (url, init) => { calls.push({url, init, body:JSON.parse(init.body)}); return typeof response === 'function' ? response() : response; };
const options = {endpoint:'https://n8n.example.test/webhook/meta'};

test('sendMetaEvents sends the WordPress relay envelope', async () => {
  const event = await metaServerEvent(base), calls = [];
  const result = await sendMetaEvents([event, null, {event_name:'Purchase'}], {...options, pixelId:'123456789', accessToken:' TOKEN ', testEventCode:'TEST123', headers:{'X-Relay-Key':'secret', 'Content-Type':'text/plain'}, fetch:relay(Response.json({events_received:1}), calls)});
  assert.deepEqual(result, {status:'meta_receipt', http:200, eventsReceived:1});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, options.endpoint);
  assert.deepEqual(calls[0].body, {data:[event], pixel_id:'123456789', access_token:'TOKEN', test_event_code:'TEST123'});
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(calls[0].init.headers, {'X-Relay-Key':'secret', 'Content-Type':'application/json'});
  assert.ok(calls[0].init.signal);

  const direct = [];
  await sendMetaEvents([event], {endpoint:'https://graph.facebook.com/v99.0/123456789/events', pixelId:'123456789', accessToken:'TOKEN', direct:true, fetch:relay(Response.json({events_received:1}), direct)});
  assert.deepEqual(direct[0].body, {data:[event], access_token:'TOKEN'}, 'direct Graph API call has no pixel_id');

  const minimal = [];
  await sendMetaEvents([event], {...options, testEventCode:'', fetch:relay(Response.json({events_received:1}), minimal)});
  assert.deepEqual(minimal[0].body, {data:[event]}, 'empty test code = production, no credentials unless configured');
});

test('sendMetaEvents never sends invalid input and never falls back to production', async () => {
  const event = await metaServerEvent(base);
  let sent = 0;
  const fetch = async () => { sent++; return Response.json({events_received:1}); };
  assert.deepEqual(await sendMetaEvents([event], {...options, testEventCode:'bad code!', fetch}), {status:'invalid_test_code'});
  assert.deepEqual(await sendMetaEvents([], {...options, fetch}), {status:'skipped'});
  assert.deepEqual(await sendMetaEvents([null, {}, 'x'], {...options, fetch}), {status:'skipped'});
  assert.deepEqual(await sendMetaEvents('nope', {...options, fetch}), {status:'skipped'});
  for (const endpoint of ['http://n8n.example.test/hook', 'n8n/hook', '', 'https://user:pass@n8n.example.test/hook']) {
    assert.deepEqual(await sendMetaEvents([event], {endpoint, fetch}), {status:'invalid_config'}, endpoint);
  }
  assert.deepEqual(await sendMetaEvents([event], {...options, pixelId:'abc', fetch}), {status:'invalid_config'});
  assert.deepEqual(await sendMetaEvents([event], null), {status:'invalid_config'});
  assert.equal(sent, 0);
});

test('sendMetaEvents classifies replies exactly like the WordPress relay log', async () => {
  const event = await metaServerEvent(base);
  const send = response => sendMetaEvents([event], {...options, fetch:relay(response)});
  assert.deepEqual(await send(Response.json({events_received:2})), {status:'meta_receipt', http:200, eventsReceived:2});
  assert.deepEqual(await send(Response.json({events_received:0})), {status:'meta_zero', http:200, eventsReceived:0});
  assert.deepEqual(await send(Response.json({error:{message:'Invalid token'}}, {status:400})), {status:'meta_error', http:400});
  assert.deepEqual(await send(Response.json({error:'x', events_received:1})), {status:'meta_error', http:200, eventsReceived:1});
  assert.deepEqual(await send(Response.json({}, {status:500})), {status:'http_error', http:500});
  assert.deepEqual(await send(new Response('Workflow was started', {status:200})), {status:'relay_ack_only', http:200});
  for (const count of [-1, 1.5, '1', null]) assert.deepEqual(await send(Response.json({events_received:count})), {status:'relay_ack_only', http:200}, String(count));
  assert.deepEqual(await sendMetaEvents([event], {...options, fetch:async () => { throw new TypeError('network'); }}), {status:'transport_error'});
  // AbortSignal.timeout() timers are unref'd in Node: a ref'd timer keeps this test's loop alive.
  const hang = (_url, init) => new Promise((_resolve, reject) => {
    const alive = setTimeout(() => {}, 5000);
    init.signal.addEventListener('abort', () => { clearTimeout(alive); reject(init.signal.reason); });
  });
  assert.deepEqual(await sendMetaEvents([event], {...options, timeoutMs:20, fetch:hang}), {status:'transport_error'});
});

test('metaServerEvent accepts the WordPress event names and a sanitized flat custom_data', async () => {
  assert.deepEqual([...server.META_EVENT_NAMES], ['PageView', 'Lead', 'ButtonClick', 'FormStart', 'deepInterest', 'deepPlus']);
  for (const name of server.META_EVENT_NAMES) assert.equal((await metaServerEvent({...base, name})).event_name, name);
  const event = await metaServerEvent({...base, name:'ButtonClick', customData:{label:'  Scarica\n la guida  ', long:'x'.repeat(300), score:3, ok:true, Bad:'x', 'bad-key':'x', nested:{a:1}, nan:Number.NaN, empty:'   '}});
  assert.deepEqual(event.custom_data, {label:'Scarica la guida', long:'x'.repeat(200), score:3, ok:true});
  assert.equal(Object.hasOwn(await metaServerEvent({...base, customData:{Bad:'x'}}), 'custom_data'), false);
  assert.equal(Object.hasOwn(await metaServerEvent({...base, customData:'label'}), 'custom_data'), false);
});
