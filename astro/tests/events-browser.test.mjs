import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const client = await import('../src/tracking-client.ts');

const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const config = {enabled:true, mode:'direct', metaPixelId:'123456789', attribution:true, formEvents:true};
const ENDPOINT = '/_alltracking/event';
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const html = `
  <button id="cta" type="button">Scarica la guida</button>
  <a href="/prezzi">Vedi   prezzi</a>
  <form id="contatti"><input name="nome"><input type="email" name="email" value=" Mario@Example.test "><input name="telefono" value="+39 333 1234567"><button>Invia</button></form>
  <form role="search"><input type="search" name="q"><button>Cerca</button></form>
  <form id="app" data-lead="confirm"><input name="email" value="app@example.test"></form>
  <div data-consent-ui><button type="button" data-consent-accept>Accetta</button><form method="dialog"><input name="x"></form></div>
  <button type="button" data-alltracking-ignore>Chiudi</button>`;

/** jsdom window with captured fetch calls and a controllable 90 s timer. */
function page(consent = {analytics:true, marketing:true}) {
  const d = new JSDOM(html, {url:'https://site.test/offerta?fbclid=CLICK'}), w = d.window;
  const calls = [], timers = [];
  w.fetch = async (url, init) => { calls.push({url, init, body:JSON.parse(init.body)}); return Response.json({status:'meta_receipt'}); };
  const realTimeout = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms, ...args) => ms === 90000 ? (timers.push(fn), 0) : realTimeout(fn, ms, ...args);
  w.allTrackingConsent = consent;
  w.nativeConsent = {useCMP() {}, receipt: () => ({subjectId:'11111111-1111-4111-8111-111111111111', receiptId:'22222222-2222-4222-8222-222222222222', version:'1'})};
  const events = () => calls.filter(c => c.url === ENDPOINT).map(c => c.body);
  const pixel = () => Array.from(w.fbq?.queue ?? [], x => Array.from(x)).filter(x => x[0] === 'track' || x[0] === 'trackCustom');
  return {d, w, calls, timers, events, pixel, close: () => d.window.close()};
}
const click = (w, selector) => w.document.querySelector(selector).dispatchEvent(new w.MouseEvent('click', {bubbles:true, cancelable:true}));
const focus = (w, selector) => w.document.querySelector(selector).dispatchEvent(new w.FocusEvent('focusin', {bubbles:true}));
const submit = (w, selector) => w.document.querySelector(selector).dispatchEvent(new w.Event('submit', {bubbles:true, cancelable:true}));

test('built-in mode sends the WordPress events, each with one id shared by Pixel and server', async () => {
  const p = page();
  p.w.document.addEventListener('click', e => e.preventDefault()); // keep jsdom on the page
  const tracker = client.createTracking(p.w, config, () => true, {eventEndpoint:ENDPOINT});
  await flush();
  click(p.w, '#cta');
  click(p.w, 'a[href="/prezzi"]');
  click(p.w, '#contatti button');       // submit button: tracked as Lead, not ButtonClick
  click(p.w, '[data-consent-accept]');  // own consent UI
  click(p.w, '[data-alltracking-ignore]');
  focus(p.w, '#contatti input[name="nome"]');
  focus(p.w, '#contatti input[name="email"]'); // same form: FormStart once
  focus(p.w, 'form[role="search"] input');
  submit(p.w, '#contatti');
  submit(p.w, '#contatti');               // double submit
  submit(p.w, 'form[role="search"]');
  submit(p.w, '#app');                     // application confirms the Lead itself
  submit(p.w, '[data-consent-ui] form');
  await flush();
  const events = p.events();
  assert.deepEqual(events.map(e => [e.name, e.label]), [
    ['PageView', undefined],
    ['ButtonClick', 'cta'],
    ['ButtonClick', 'Vedi prezzi'],
    ['FormStart', 'contatti'],
    ['Lead', 'contatti'],
  ]);
  assert.equal(events[0].eventId, tracker.pageViewId);
  for (const e of events) {
    assert.match(e.eventId, UUID4);
    assert.equal(e.page, 'https://site.test/offerta');
    assert.deepEqual(e.tracking.consent, {analytics:true, marketing:true});
    assert.equal(e.tracking.receipt.receiptId, '22222222-2222-4222-8222-222222222222');
  }
  assert.equal(new Set(events.map(e => e.eventId)).size, events.length, 'unique ids');
  const lead = events.at(-1);
  assert.equal(lead.email, 'Mario@Example.test', 'sent to the own server only, hashed there');
  assert.equal(lead.phone, '+39 333 1234567');
  assert.equal(events.slice(0, -1).some(e => 'email' in e || 'phone' in e), false);
  for (const {init} of p.calls) {
    assert.equal(init.keepalive, true);
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
  }
  assert.deepEqual(p.pixel(), [
    ['track', 'PageView', {}, {eventID:events[0].eventId}],
    ['trackCustom', 'ButtonClick', {label:'cta'}, {eventID:events[1].eventId}],
    ['trackCustom', 'ButtonClick', {label:'Vedi prezzi'}, {eventID:events[2].eventId}],
    ['trackCustom', 'FormStart', {label:'contatti'}, {eventID:events[3].eventId}],
    ['track', 'Lead', {label:'contatti'}, {eventID:events[4].eventId}],
  ]);
  assert.equal(JSON.stringify(p.pixel()).includes('Mario'), false, 'no contact data in the browser Pixel');
  p.close();
});

test('deepInterest after 60% scroll + 90 s, deepPlus once a form is started; held until consent', async () => {
  const p = page({analytics:false, marketing:false});
  client.createTracking(p.w, config, () => true, {eventEndpoint:ENDPOINT});
  assert.equal(p.timers.length, 1);
  p.timers[0]();                       // 90 s elapsed (short page: already "scrolled")
  focus(p.w, '#contatti input');       // form started, but no consent yet
  await flush();
  assert.deepEqual(p.events(), [], 'nothing without marketing consent');
  p.w.allTrackingConsent = {analytics:false, marketing:true};
  p.w.dispatchEvent(new p.w.Event('alltracking:consent'));
  await flush();
  assert.deepEqual(p.events().map(e => [e.name, e.label]), [
    ['PageView', undefined], ['deepInterest', 'scroll60_time90s'], ['deepPlus', 'deepInterest_formStart'],
  ]);
  p.w.dispatchEvent(new p.w.Event('alltracking:consent'));
  focus(p.w, '#contatti input');       // FormStart now allowed: the form was never counted
  await flush();
  assert.deepEqual(p.events().slice(3).map(e => e.name), ['FormStart']);
  p.close();

  const q = page();
  client.createTracking(q.w, config, () => true, {eventEndpoint:ENDPOINT});
  q.timers[0]();
  await flush();
  assert.deepEqual(q.events().map(e => e.name), ['PageView', 'deepInterest'], 'no deepPlus before a form is started');
  focus(q.w, '#contatti input');
  await flush();
  assert.deepEqual(q.events().slice(2).map(e => e.name), ['FormStart', 'deepPlus']);
  q.close();
});

test('no events without consent, without endpoint, on inactive documents or with tracking disabled', async () => {
  for (const [consent, options, active, cfg] of [
    [{analytics:true, marketing:false}, {eventEndpoint:ENDPOINT}, true, config],
    [{analytics:true, marketing:true}, {}, true, config],
    [{analytics:true, marketing:true}, {pageViewEndpoint:'/api/pageview'}, true, config],
    [{analytics:true, marketing:true}, {eventEndpoint:ENDPOINT}, false, config],
    [{analytics:true, marketing:true}, {eventEndpoint:ENDPOINT}, true, {...config, enabled:false}],
  ]) {
    const p = page(consent);
    client.createTracking(p.w, cfg, () => active, options);
    click(p.w, '#cta'); focus(p.w, '#contatti input'); submit(p.w, '#contatti'); p.timers.forEach(fn => fn());
    await flush();
    assert.deepEqual(p.calls.filter(c => c.body.name !== undefined || c.url === ENDPOINT), [], JSON.stringify(options));
    p.close();
  }
  const noForms = page();
  client.createTracking(noForms.w, {...config, formEvents:false}, () => true, {eventEndpoint:ENDPOINT});
  submit(noForms.w, '#contatti');
  await flush();
  assert.equal(noForms.events().some(e => e.name === 'Lead'), false, 'formEvents:false disables the automatic Lead');
  noForms.close();
});

test('confirm() in built-in mode: one Pixel Lead and one server Lead with the confirmed id', async () => {
  const p = page();
  const tracker = client.createTracking(p.w, config, () => true, {eventEndpoint:ENDPOINT});
  const eventId = '33333333-3333-4333-8333-333333333333';
  tracker.confirm({ok:true, confirmed:true, eventId, tracking:{enabled:true}}, {analytics:true, marketing:true});
  tracker.confirm({ok:true, confirmed:true, eventId, tracking:{enabled:true}}, {analytics:true, marketing:true});
  await flush();
  assert.deepEqual(p.events().filter(e => e.name === 'Lead').map(e => [e.eventId, e.label]), [[eventId, 'confirmed']]);
  assert.deepEqual(p.pixel().filter(x => x[1] === 'Lead'), [['track', 'Lead', {label:'confirmed'}, {eventID:eventId}]]);
  p.close();
  const own = page();
  const second = client.createTracking(own.w, config, () => true, {eventEndpoint:ENDPOINT});
  second.confirm({ok:true, confirmed:true, eventId, tracking:{enabled:true, serverMeta:true}}, {analytics:true, marketing:true});
  await flush();
  assert.equal(own.events().some(e => e.name === 'Lead'), false, 'the application backend already sent it');
  assert.deepEqual(own.pixel().filter(x => x[1] === 'Lead'), [['track', 'Lead', {}, {eventID:eventId}]]);
  own.close();
});

test('GTM mode: dataLayer fst_meta_event (WordPress names) and the allTracking Pixel template', async () => {
  const p = page();
  const gtm = {...config, mode:'gtm', gtmId:'GTM-TEST123'};
  const tracker = client.createTracking(p.w, gtm, () => true, {eventEndpoint:ENDPOINT});
  const template = readFileSync(new URL('../gtm/meta-pageview.html', import.meta.url), 'utf8').trim().slice('<script>'.length, -'</script>'.length).replace('REPLACE_WITH_PIXEL_ID', '123456789');
  p.w.nativeConsent.get = () => ({marketing:true});
  p.w.nativeTracking = tracker;
  click(p.w, '#cta');                        // before the template: dataLayer + server only
  runInNewContext(template, {window:p.w, document:p.w.document});
  p.w.document.querySelector('script[src*="fbevents"]').onload();
  click(p.w, '#cta');
  await flush();
  const meta = p.w.dataLayer.filter(x => x.event === 'fst_meta_event');
  const clicks = p.events().filter(e => e.name === 'ButtonClick');
  assert.deepEqual(meta.map(x => [x.fst_event_name, x.fst_event_id]), clicks.map(e => ['ButtonClick', e.eventId]));
  assert.deepEqual(JSON.parse(JSON.stringify(p.pixel())), [
    ['track', 'PageView', {}, {eventID:tracker.pageViewId}],
    ['trackCustom', 'ButtonClick', {label:'cta'}, {eventID:clicks[1].eventId}],
  ]);
  p.close();
});
