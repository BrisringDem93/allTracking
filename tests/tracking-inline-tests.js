/**
 * Test di COMPORTAMENTO degli script inline del tracciamento (includes/tag-inserter.php)
 * per gli eventi Meta: PageView server dopo il consenso, Lead confermato dal server,
 * event_id univoci, dataLayer GTM.
 *
 * Esegui: node tests/tracking-inline-tests.js
 *
 * Gli script vengono generati da PHP (tests/render-inline-js.php) ed eseguiti in jsdom
 * con fetch, fbq e jQuery simulati; il "server" simulato inoltra solo con il cookie di
 * consenso, come ati_has_marketing_consent(). Richiede `php` e jsdom (preso da
 * astro/node_modules dopo `npm ci` in astro/): se mancano il test stampa NOT RUN ed
 * esce con codice 0, come tests/db-tests.php.
 */
const path = require('path');
const { execFileSync } = require('child_process');

let JSDOM;
for (const candidate of ['jsdom', path.join(__dirname, '..', 'astro', 'node_modules', 'jsdom')]) {
  try { ({ JSDOM } = require(candidate)); break; } catch (e) { /* prossimo */ }
}
function render(gtm, providers) {
  return JSON.parse(execFileSync('php', [path.join(__dirname, 'render-inline-js.php'), gtm ? '1' : '0', providers ? '1' : '0'], { encoding: 'utf8' }));
}
let scriptsCache = {};
function scripts(gtm, providers) {
  const key = gtm + '|' + providers;
  if (!scriptsCache[key]) scriptsCache[key] = render(gtm, providers);
  return scriptsCache[key];
}
if (!JSDOM) {
  console.log('NOT RUN: jsdom non disponibile (esegui `npm ci` in astro/).');
  process.exit(0);
}
try { scripts(false, true); } catch (e) {
  console.log('NOT RUN: php CLI non disponibile per generare gli script.');
  process.exit(0);
}

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  PASS  ' + msg); }
  else { fail++; console.log('  FAIL  ' + msg); }
}
function section(t) { console.log('\n== ' + t + ' =='); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const EVENT_ID = /^evt_\d{10,16}_[a-z0-9]{1,32}$/;

/**
 * Pagina simulata. opts: consent (cookie al caricamento), gtm, providers, html, pixel.
 */
function page(opts) {
  const dom = new JSDOM('<!doctype html><html><head><title>Landing</title></head><body>' + (opts.html || '') + '</body></html>', {
    url: 'https://example.com/landing?fbclid=TESTCLICK',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  const calls = { pageviews: [], rest: [], fbq: [] };
  if (opts.consent) w.document.cookie = 'cmplz_marketing=allow; path=/';

  // Server simulato: inoltra solo se il cookie di consenso è presente nella richiesta.
  w.fetch = function (url, init) {
    const body = init && init.body;
    let data = {};
    if (url.indexOf('/wp-json/fst/v1/event') !== -1) {
      calls.rest.push(JSON.parse(body));
      data = { status: 'ok' };
    } else {
      const params = new w.URLSearchParams(String(body));
      if (params.get('action') === 'fst_pageview') {
        const consent = /(?:^|; )cmplz_marketing=allow/.test(w.document.cookie);
        calls.pageviews.push({ id: params.get('event_id'), retry: params.get('retry') === '1', forwarded: consent });
        data = { event_id: params.get('event_id'), retry: !consent };
      } else {
        data = { success: false };
      }
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
  };
  if (opts.pixel) w.fbq = function () { calls.fbq.push(Array.prototype.slice.call(arguments)); };

  // jQuery minimo: registra gli handler su document, i test li invocano.
  const jq = {};
  w.jQuery = function () { return { on: function (name, fn) { jq[name] = fn; } }; };

  for (const js of scripts(!!opts.gtm, opts.providers !== false)) w.eval(js);
  return { w, calls, jq, close: () => w.close() };
}

function submit(p, form) {
  let seenId = null;
  // Il "plugin form" legge i campi in fase di target, come Fluent/Elementor/CF7.
  form.addEventListener('submit', e => { e.preventDefault(); seenId = new p.w.FormData(form).get('fst_lead_event_id'); }, { once: true });
  form.dispatchEvent(new p.w.Event('submit', { bubbles: true, cancelable: true }));
  return seenId;
}
const pixelLeads = p => p.calls.fbq.filter(c => c[0] === 'track' && c[1] === 'Lead');
const restLeads = p => p.calls.rest.filter(b => b.type === 'Lead');

(async () => {
  section('PageView server: consenso DOPO il caricamento');
  {
    const p = page({ consent: false });
    await sleep(50);
    ok(p.calls.pageviews.length === 1 && !p.calls.pageviews[0].forwarded, 'al caricamento: 1 richiesta, non inoltrata (consenso assente)');
    p.w.document.cookie = 'cmplz_marketing=allow; path=/';
    p.w.document.dispatchEvent(new p.w.CustomEvent('cmplz_enable_category', { detail: { category: 'marketing' } }));
    await sleep(100);
    const pv = p.calls.pageviews;
    ok(pv.length === 2 && pv[1].retry && pv[1].forwarded, 'dopo il consenso: rimandato e inoltrato');
    ok(pv[0].id === pv[1].id && EVENT_ID.test(pv[0].id), 'stesso event_id del primo invio (e del Pixel)');
    ok(pv[0].id === p.w.fstLastPageViewId, 'event_id = window.fstLastPageViewId usato dal Pixel');
    p.w.document.dispatchEvent(new p.w.CustomEvent('cmplz_enable_category', { detail: { category: 'marketing' } }));
    p.w.fstServerPageViewRetry();
    await sleep(700); // include un ciclo del polling consenso (500 ms)
    ok(p.calls.pageviews.filter(x => x.forwarded).length === 1, 'altri segnali di consenso: nessun secondo PageView inoltrato');
    p.close();
  }

  section('PageView server: consenso già presente');
  {
    const p = page({ consent: true, pixel: true });
    await sleep(50);
    p.w.fstServerPageViewRetry();
    p.w.document.dispatchEvent(new p.w.CustomEvent('cmplz_enable_category', { detail: { category: 'marketing' } }));
    await sleep(100);
    ok(p.calls.pageviews.length === 1 && p.calls.pageviews[0].forwarded, '1 sola richiesta, inoltrata');
    const pixelPv = p.calls.fbq.find(c => c[1] === 'PageView');
    ok(pixelPv && pixelPv[3] && pixelPv[3].eventID === p.calls.pageviews[0].id, 'Pixel PageView con lo stesso eventID');
    p.close();
  }

  section('PageView server: il consenso non arriva mai');
  {
    const p = page({ consent: false });
    await sleep(50);
    p.w.fstServerPageViewRetry();
    await sleep(50);
    ok(p.calls.pageviews.length === 1, 'nessun nuovo invio senza consenso');
    p.close();
  }

  section('Lead confermato dal server: Fluent Forms');
  {
    const p = page({ consent: true, pixel: true, html: '<form id="fluentform_1" class="frm-fluent-form fluent_form_1"><input type="email" name="email" value="Mario@Example.it"><button type="submit">Invia</button></form>' });
    await sleep(20);
    const form = p.w.document.getElementById('fluentform_1');
    const id = submit(p, form);
    ok(EVENT_ID.test(id || ''), 'event_id passato al server nel campo fst_lead_event_id');
    ok(restLeads(p).length === 0, 'al submit nessun Lead dal browser');
    p.jq.fluentform_submission_success({ target: form }, { form: [form] });
    p.jq.fluentform_submission_success({ target: form }, { form: [form] }); // Fluent lo emette due volte
    await sleep(20);
    ok(pixelLeads(p).length === 1 && pixelLeads(p)[0][3].eventID === id, 'al successo: 1 Pixel Lead con lo stesso event_id del server');
    ok(restLeads(p).length === 0, 'al successo nessun Lead REST (lo invia il server)');
    p.close();
  }

  section('Lead confermato dal server: tentativo fallito poi riuscito');
  {
    const p = page({ consent: true, pixel: true, html: '<form id="fluentform_2" class="frm-fluent-form"><button type="submit">Invia</button></form>' });
    const form = p.w.document.getElementById('fluentform_2');
    const first = submit(p, form);   // validazione fallita: nessun evento di successo
    const second = submit(p, form);
    p.jq.fluentform_submission_success({ target: form }, { form: [form] });
    await sleep(20);
    ok(first !== second, 'ogni tentativo ha un event_id nuovo');
    ok(pixelLeads(p).length === 1 && pixelLeads(p)[0][3].eventID === second, 'Pixel con l\'ID del tentativo riuscito');
    p.close();
  }

  section('Lead confermato dal server: Contact Form 7 ed Elementor');
  {
    const p = page({ consent: true, pixel: true, html:
      '<div class="wpcf7"><form class="wpcf7-form"><input type="email" name="your-email" value="a@b.it"></form></div>' +
      '<form class="elementor-form"><input type="email" name="form_fields[email]" value="c@d.it"></form>' });
    const cf7 = p.w.document.querySelector('.wpcf7-form');
    const el = p.w.document.querySelector('.elementor-form');
    const cf7Id = submit(p, cf7);
    cf7.dispatchEvent(new p.w.CustomEvent('wpcf7mailsent', { bubbles: true }));
    const elId = submit(p, el);
    p.jq.submit_success({ target: el });
    await sleep(20);
    const leads = pixelLeads(p).map(c => c[3].eventID);
    ok(EVENT_ID.test(cf7Id || '') && EVENT_ID.test(elId || ''), 'event_id passato al server per CF7 ed Elementor');
    ok(leads.length === 2 && leads[0] === cf7Id && leads[1] === elId, 'Pixel Lead con gli stessi ID');
    ok(restLeads(p).length === 0, 'nessun Lead REST dal browser');
    p.close();
  }

  section('Form senza conferma server: Lead dal browser');
  {
    const p = page({ consent: true, pixel: true, html: '<form id="contatti"><input type="email" name="email" value="x@y.it"></form>' });
    const form = p.w.document.getElementById('contatti');
    const id = submit(p, form);
    await sleep(20);
    ok(id === null, 'nessun campo nascosto sui form generici');
    const rest = restLeads(p);
    ok(rest.length === 1 && EVENT_ID.test(rest[0].eventID) && rest[0].email === 'x@y.it', 'Lead REST al submit con email');
    ok(pixelLeads(p).length === 1 && pixelLeads(p)[0][3].eventID === rest[0].eventID, 'Pixel Lead con lo stesso eventID');
    p.close();
  }

  section('Provider non attivi sul server: comportamento precedente');
  {
    const p = page({ consent: true, pixel: true, providers: false, html: '<form id="fluentform_3" class="frm-fluent-form"><input type="email" name="email" value="x@y.it"></form>' });
    const form = p.w.document.getElementById('fluentform_3');
    const id = submit(p, form);
    ok(id === null && restLeads(p).length === 0, 'al submit: niente campo nascosto, Lead in attesa del successo');
    p.jq.fluentform_submission_success({ target: form }, { form: [form] });
    await sleep(20);
    ok(restLeads(p).length === 1, 'al successo: Lead REST dal browser');
    p.close();
  }

  section('event_id univoci per eventi ravvicinati');
  {
    const p = page({ consent: true, html: '<button type="button" id="a">A</button><a href="#b" id="b">B</a>' });
    p.w.document.getElementById('a').click();
    p.w.document.getElementById('b').click();
    await sleep(20);
    const ids = p.calls.rest.filter(b => b.type === 'ButtonClick').map(b => b.eventID);
    ok(ids.length === 2 && ids[0] !== ids[1] && ids.every(i => EVENT_ID.test(i)), 'due click = due event_id diversi');
    p.close();
  }

  section('GTM: event_id esposti nel dataLayer');
  {
    const p = page({ consent: true, gtm: true, pixel: true, html: '<button type="button" id="cta">Scopri</button><form id="ff" class="frm-fluent-form"></form>' });
    await sleep(20);
    const meta = () => p.w.dataLayer.filter(e => e && e.event === 'fst_meta_event');
    ok(meta().some(e => e.fst_event_name === 'PageView' && e.fst_event_id === p.w.fstLastPageViewId), 'PageView con lo stesso ID del server');
    p.w.document.getElementById('cta').click();
    await sleep(20);
    const click = p.calls.rest.find(b => b.type === 'ButtonClick');
    ok(click && meta().some(e => e.fst_event_name === 'ButtonClick' && e.fst_event_id === click.eventID), 'ButtonClick con lo stesso ID inviato al server');
    const form = p.w.document.getElementById('ff');
    const id = submit(p, form);
    p.jq.fluentform_submission_success({ target: form }, { form: [form] });
    await sleep(20);
    ok(meta().some(e => e.fst_event_name === 'Lead' && e.fst_event_id === id), 'Lead confermato dal server con lo stesso ID');
    ok(p.calls.fbq.length === 0, 'con GTM il plugin non chiama mai fbq');
    p.close();
  }

  console.log('\n---------------------------------------');
  console.log('RISULTATO: ' + pass + ' PASS / ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
