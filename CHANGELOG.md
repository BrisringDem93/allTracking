# Changelog — Quick Tracking Integration

Formato basato su [Keep a Changelog](https://keepachangelog.com/it/).

## [0.16.0] - 2026-11-30 — Eventi Meta server: Lead confermato, PageView dopo il consenso, deduplica

### Aggiunto
- **Lead Meta confermato dal server** per Fluent Forms, Elementor Pro e Contact Form 7
  (`includes/meta-confirmed-lead.php`): il Lead verso n8n parte dall'hook PHP eseguito dopo
  il salvataggio reale (`fluentform/submission_inserted`, `elementor_pro/forms/new_record`,
  `wpcf7_mail_sent`), con email e telefono presi dai campi del form e hashati. Un invio
  fallito non produce più un Lead. Al submit il browser genera l'event_id e lo passa nel campo
  nascosto `fst_lead_event_id`; al successo invia solo il Pixel con lo stesso ID. Senza un
  event_id valido (pagina in cache con il JavaScript precedente) il server non invia: il Lead
  segue il percorso browser, quindi mai due Lead server per lo stesso invio. L'invio al relay
  avviene a fine richiesta e, con PHP-FPM/LiteSpeed, dopo aver chiuso la risposta al form.
  Gli altri form restano sul percorso browser (evento di successo o submit).
- **GTM: event_id nel dataLayer.** Con Tag Manager attivo, per ogni evento inoltrato al server
  il plugin pubblica `{event: 'fst_meta_event', fst_event_name, fst_event_id}`: il tag Meta
  del contenitore può usare lo stesso eventID e Meta deduplica browser e server.

### Corretto
- **PageView server perso con consenso dato dopo il caricamento** (primo accesso con banner):
  il server ora risponde `retry: true` quando non inoltra per mancanza di consenso e il
  browser rimanda lo stesso PageView (stesso event_id del Pixel) quando il visitatore accetta.
  Si rimanda solo dopo quella risposta esplicita, una richiesta per volta e al massimo tre
  tentativi: verso n8n arriva al più un PageView per pagina. Il page_view GA4 server-side non
  viene ripetuto.
- **Endpoint pubblici accettavano qualsiasi evento.** `/wp-json/fst/v1/event` inoltrava a n8n
  qualunque nome (es. un `Purchase` falso). Ora accetta solo `ButtonClick`, `FormStart`,
  `Lead`, `deepInterest`, `deepPlus` (filtro `fst_server_event_names`), un event_id nel formato
  del plugin e richieste dal sito stesso (`Origin`/`Sec-Fetch-Site`); lo stesso per il PageView
  AJAX. Rimosso `FormSubmit`, non più inviato dal browser. Un nonce non è stato aggiunto:
  per i visitatori anonimi è uguale per tutti e scade nelle pagine in cache.
- **event_id riusato da eventi ravvicinati**: l'ID restava condiviso finché la richiesta
  precedente non terminava, quindi due click rapidi avevano lo stesso event_id e Meta ne
  scartava uno. Ora ogni evento ha il suo.
- **IP del visitatore dietro proxy/CDN**: `client_ip_address` usava `REMOTE_ADDR` (l'IP di
  Cloudflare o del proxy). Ora usa `CF-Connecting-IP`, `True-Client-IP`, `X-Real-IP` o il primo
  IP pubblico di `X-Forwarded-For`, con ripiego su `REMOTE_ADDR` (filtro `fst_client_ip`).
- Telefono per Meta senza il prefisso internazionale `00`; etichette e titoli troncati.
- Log relay: `deepInterest` e `deepPlus` registrati con il loro nome invece di `custom`.

### Test
- `tests/meta-server-tests.php` (71): validazione richieste, IP, hash, PageView rimandato, Lead
  confermato per Fluent/CF7/Elementor, doppio hook, pagina in cache.
- `tests/tracking-inline-tests.js` (27): script inline eseguiti in jsdom (generati da
  `tests/render-inline-js.php`); NOT RUN se jsdom (da `astro/node_modules`) o php mancano.
- `tests/meta-relay-tests.php` aggiornato alle nuove regole.

## [0.15.0] — Meta Test Events

- Modalità test opzionale sul relay Meta/n8n con codice server, consenso marketing e blocco in caso di codice invalido. Il consenso è richiesto anche dagli invii normali al relay.
- Storico diagnostico riservato agli amministratori: distingue risposta HTTP del relay e conteggio Meta riportato. Rimossi identificatori e valori cookie dai log di debug del percorso Meta.

## [0.14.1] - 2026-11-06 — Fix consenso iubenda (server e browser)

### Corretto
- **Consenso marketing iubenda mai rilevato lato server** (`ati_has_marketing_consent()`):
  WordPress applica magic-quotes a `$_COOKIE`, quindi il JSON di `_iub_cs-*` arrivava con
  le virgolette escapate e `json_decode()` falliva sempre. Effetti con consenso completo:
  colonna «Server» del widget con marketing «assente», **Facebook Pixel mai caricato**
  (i loader AJAX `ati_load_tracking_tags` / `ati_reload_facebook_pixel` rispondevano
  «consenso marketing non presente») e cookie marketing trattati come non consentiti.
  Ora il valore passa da `wp_unslash()` prima del parsing, come già facevano GA4
  server-side e `ATI_Cookie_Consent` (problema segnalato nella nota della 0.8.2).
- **Consenso iubenda letto dal cookie sbagliato nel browser**: iubenda scrive
  `_iub_cs-<id>-uspr` (US privacy) già al caricamento, quindi in `document.cookie` viene
  prima di `_iub_cs-<id>`. Tutti i lettori lato client prendevano il primo
  `_iub_cs-*`, non trovavano `purposes` e segnavano ogni categoria come negata: il blocco
  cookie bloccava `_ga`, `_gcl_au`, `fst_uid`, … anche dopo «Accetta tutto» e il widget
  (anche con «Aggiorna») mostrava il consenso «assente». Ora viene usato il cookie che
  contiene `purposes`/`consent` (`cookie-guard.js`, ripiego su cookie in
  `tag-inserter.php` e `settings-page.php`). Osservato su staging3.elektarealestate.com
  in navigazione ospite.
- **Blocco cookie con consenso in cache**: lo stato veniva riletto solo durante le passate
  periodiche (che terminano dopo `sweepDuration`) o su eventi che iubenda non emette,
  quindi i tag avviati da GTM subito dopo il consenso venivano bloccati. Ora il consenso
  viene riletto a ogni scrittura di cookie.
- Test: cookie `-uspr` prima di quello del consenso e consenso dato dopo il caricamento
  senza eventi (`tests/cookie-guard-tests.js`, +3).

## [0.14.0] - 2026-10-09 — Widget di debug: modalità pubblica e trascinamento

### Aggiunto
- **Modalità «Sempre, per TUTTI i visitatori»** per il widget di debug (tab *Generale*):
  il pannello compare anche ai visitatori non loggati, per verificare consenso e cookie come
  li vede un utente anonimo. **Solo staging/test, mai in produzione**: avviso in rosso nella
  pagina impostazioni, fascia di avviso nel pannello e avviso permanente in bacheca finché è
  attiva. Ai non amministratori viene nascosto anche l'host del webhook n8n. La costante
  `ATI_DEBUG_BAR=false` la spegne come le altre modalità.
- In modalità pubblica le pagine non vengono messe in cache (`DONOTCACHEPAGE` +
  `nocache_headers()`): altrimenti i visitatori riceverebbero la fotografia lato server di
  un'altra richiesta e il widget resterebbe in cache anche dopo averlo spento.
- **Widget trascinabile** con mouse, dito o penna (Pointer Events): dal pulsante quando è
  chiuso, dall'intestazione quando è aperto. La posizione è salvata in `localStorage`,
  viene riportata dentro la finestra a ogni apertura e ridimensionamento, e un doppio clic
  sull'intestazione la riporta nell'angolo. Un trascinamento non apre il pannello e i
  pulsanti dell'intestazione restano cliccabili.
- Test: visibilità per modalità/login/permessi/costante e oscuramento dei dati in modalità
  pubblica (`tests/debug-bar-tests.php`, +14), limiti di posizione del trascinamento
  (`tests/debug-bar-tests.js`, +5), consenso cambiato dopo il caricamento e motore dei
  cookie caricato dopo il widget (`tests/debug-bar-tests.js`, +5), regole `fst_*`/GHL e
  migrazione dei preset (`tests/cookie-guard-tests.php`, +17).

### Corretto
- **`fst_uid` e `fst_clid` restavano dopo la revoca del consenso marketing**: erano
  nell'allowlist non modificabile del blocco cookie, quindi nessuna regola poteva
  cancellarli. Ora l'allowlist protegge solo i cookie tecnici del plugin (`ati_*`) e due
  nuove regole predefinite marketing (`block_delete`) li cancellano quando il consenso
  viene ritirato. Vengono sempre scritti solo con il consenso, come prima.
- **Cookie GoHighLevel/LeadConnector scritto dopo «Rifiuta»**: nuova regola predefinita
  marketing `lc_session_tk_*` (osservato su staging2.milanoviainganni.it dopo il rifiuto;
  il tag GHL va comunque condizionato al consenso in GTM).
- Le tre regole nuove arrivano anche a chi aveva già salvato le proprie regole:
  `ATI_Cookie_Rules::maybe_add_new_presets()` (su `init`) le aggiunge **una sola volta**,
  in coda e attive, senza duplicare valori già presenti e senza riproporle se vengono poi
  eliminate (opzione `ati_cg_presets_seen`, rimossa alla disinstallazione).
- **Consenso marketing iubenda mai riconosciuto con cookie a nome prefissato**
  (`_iub_cs-s4597678`, il formato usato da staging2.milanoviainganni.it): il percorso
  Meta/Pixel (`tag-inserter.php`) cercava solo `_iub_cs-<numero>`. Effetti: lato server
  `ati_has_marketing_consent()` era sempre falso (Pixel non stampato nella pagina,
  `fbclid`/`_fbc` mai salvati, meno dati di matching verso n8n/Meta CAPI, segnale ads del
  GA4 server-side negato, colonna «Server» del widget sempre «assente»); nel browser il
  consenso iniziale era falso e veniva recuperato solo se l'API iubenda era già pronta.
  Ora i 4 controlli accettano qualunque suffisso, come `ATI_Cookie_Consent`, il blocco
  cookie e il GA4 server-side (che già lo facevano).
- **Il widget non vedeva il consenso dato dopo il caricamento della pagina** (es. banner
  iubenda accettato): ascoltava solo eventi che iubenda non emette, quindi serviva
  ricaricare. Ora osserva `document.cookie` (ogni secondo) e si aggiorna appena il CMP
  scrive il suo cookie, con qualunque CMP; la posizione di scorrimento del pannello resta
  invariata. Se il consenso nel browser differisce da quello visto dal server al
  caricamento, un avviso spiega che la colonna «Server» e le segnalazioni lato server si
  riferiscono al caricamento.
- **Colonna «Browser (ora)» ferma su «n/d»**: l'API del motore dei cookie veniva letta una
  sola volta all'avvio del widget. Se il motore partiva dopo (ottimizzazioni JS dei plugin
  di cache che combinano o differiscono gli script) il widget non la trovava più. Ora viene
  risolta al momento dell'uso.

### Modificato
- La modalità `Sempre` è descritta come «anche senza WP_DEBUG, solo per gli
  amministratori» (il comportamento non cambia).
- Su schermi stretti il pannello è limitato a `100vw - 24px` invece di `max-width:none`,
  così resta intero anche dopo essere stato spostato.

## [0.13.1] - 2026-10-09 — Fix triplo Lead Meta/n8n con formManageWP

### Corretto
- Con i form di **formManageWP** (`form.js-ajax-form`) un solo invio riuscito mandava
  **3 Lead** a n8n: uno al `submit` (prima della risposta del server, anche sugli invii
  poi rifiutati), uno su `myFormSuccess` emesso dal form e uno su un secondo evento di
  successo emesso dal Custom JS di formManageWP. I due eventi di successo condividevano
  l'`event_id` (Facebook li deduplicava), quello al submit no.
- I form `js-ajax-form` ora **attendono l'evento di successo custom** come Fluent Forms e
  Contact Form 7 (solo se «Evento successo form custom» è configurato; altrimenti resta
  l'invio al submit, per non perdere il Lead).
- Il debounce anti doppio-invio (4s) è ora **globale** e copre **tutti** i percorsi di
  conferma, evento custom incluso (prima era per-form ed escludeva l'evento custom).
- Un evento di successo senza riferimento al form usa il payload catturato al submit
  dell'ultimo form in attesa, così email/telefono per l'Advanced Matching non si perdono.
- Telefono per l'Advanced Matching con i form formManageWP: il prefisso internazionale
  scelto nel menu `.fmwp-phone-prefix` viene anteposto al numero nazionale
  (`393331234567` invece di `3331234567`). Prima lo forniva il Custom JS di formManageWP
  (patch su `window.fetch`, ora da rimuovere: formManageWP emette `myFormSuccess` nativo).

## [0.13.0] - 2026-07-29 — Widget di debug del tracking sul front-end

### Aggiunto
- **Widget di diagnostica a schermo** (`includes/debug-bar/`, `assets/js/debug-bar.js`):
  pannello richiudibile in basso a destra, visibile **solo a un utente loggato con
  permessi di amministrazione e solo con `WP_DEBUG` attivo**. Risponde alla domanda
  «questo cookie ci dovrebbe essere o no?» senza aprire i DevTools. Cinque schede:
  - **Consenso** — stato per categoria affiancato lato *server* (cookie della richiesta) e
    lato *browser in tempo reale*, CMP configurato e CMP realmente rilevati nelle due
    viste, valore dei cookie di consenso personalizzati. Si aggiorna sugli eventi dei CMP
    supportati, senza ricaricare la pagina.
  - **Cookie** — tutti i cookie leggibili da JavaScript con l'esito che hanno con le regole
    attive (allowlist / consentito / da bloccare / da cancellare), categoria e regola che
    li colpisce; in coda i cookie ricevuti **solo dal server** (`HttpOnly` e di terze
    parti), che JavaScript non può vedere.
  - **Attesi** — per ogni cookie del plugin l'esito **atteso** in base alla configurazione
    e al consenso (`deve esserci` / `non deve esserci` / `dipende`), confrontato con la
    realtà: un cookie presente che non dovrebbe esserci viene segnalato come errore, uno
    atteso e assente come avviso, con la motivazione in chiaro.
  - **Blocco** — modalità del blocco cookie, se sta davvero agendo su questa richiesta,
    regole attive, pulizia lato server, passate periodiche e contatori reali di scritture
    bloccate e cookie cancellati nella pagina corrente.
  - **Tag & GA4** — tag client-side configurati, cosa è realmente caricato nella pagina
    (`dataLayer`, `gtag`, `fbq`, bridge GA4, script dei campi hidden), stato della pipeline
    GA4 server-side (`client_id`/`session_id` reali, conteggi della coda, prossimo worker)
    ed endpoint n8n / credenziali Meta CAPI come **sola presenza**.
- Pulsante **Copia JSON**: fotografia completa (server + browser) negli appunti, pronta da
  incollare in un ticket. Nessun segreto: API Secret GA4, token CAPI, header di
  autenticazione e path del webhook n8n non vengono mai inviati al browser — solo flag di
  presenza — e del webhook si mostra il solo host.
- Nuova impostazione **«Widget di debug (front-end)»** nel tab *Generale*:
  `Automatico` (default, solo con `WP_DEBUG`), `Sempre`, `Mai`. La costante
  `ATI_DEBUG_BAR` in `wp-config.php` ha la precedenza su tutto (`true` forza il widget
  anche senza `WP_DEBUG`, `false` lo spegne in ogni caso).
- `tests/debug-bar-tests.php` (56 test sulla logica pura delle attese e della
  diagnostica): derivazione del cookie di sessione GA4 dal Measurement ID, attese per
  ciascun cookie in funzione di tag attivi / consenso / GTM / «disattiva per utenti
  loggati», tag spuntato senza ID, e segnalazioni (CMP assente, blocco escluso per i
  loggati, regole a zero, GA4 server-side incompleto, coda in errore).
- `tests/debug-bar-tests.js` (24 test, `window`/`document` simulati) sul confronto
  atteso/reale nel browser: match esatto e per prefisso, classificazione dell'esito,
  isolamento dei cookie visibili solo al server e conteggio dei problemi **senza
  doppioni** (un cookie bloccato dalle regole e già segnalato dalle attese è un problema,
  non due). Le funzioni sono esposte in sola lettura su `window.atiDebugBarApi`, quindi
  interrogabili anche dalla console del browser.
- Filtri: `ati_debug_bar_visible`, `ati_debug_bar_capability` (per default
  `manage_options`; con `read` il widget è visibile a qualunque utente loggato),
  `ati_debug_expected_cookies`, `ati_debug_notices`.

### Sicurezza
- Il widget è di **sola lettura**: non scrive cookie, non invia eventi, non altera il
  tracking. Non viene stampato per i visitatori anonimi, quindi non può modificare quello
  che vede un utente finale, e non compare in admin, AJAX, REST, cron, feed ed embed.
- Il motore di valutazione **non è duplicato**: il widget usa `atiCookieGuardApi`, esposto
  dallo stesso `assets/js/cookie-guard.js` del front-end. Quando il blocco non è attivo
  sulla richiesta (caso tipico: escluso per gli utenti loggati) il motore viene caricato
  con `mode=off`, che non installa nulla — e il pannello dichiara che gli esiti sono una
  simulazione, invitando a verificare in navigazione anonima.
- Nessun valore di cookie viene inviato dal server: la fotografia contiene solo nomi,
  esiti e flag. I valori mostrati nella scheda Consenso sono letti nel browser e troncati.

## [0.12.0] - 2026-07-29 — Blocco dei cookie senza consenso

### Aggiunto
- **Nuovo tab "Blocco Cookie"** (`includes/cookie-guard/`, `assets/js/cookie-guard.js`):
  impedisce la scrittura dei cookie non consentiti e cancella quelli già presenti, con
  regole **granulari per categoria di consenso**. Il guard viene stampato inline in
  `wp_head` a **priorità 0** — prima del container GTM e di qualunque script accodato —
  e sostituisce il setter di `document.cookie`: la valutazione avviene quindi *prima*
  che un pixel possa scrivere. Una passata periodica cancella inoltre i cookie
  preesistenti che violano le regole.
- **Regole con operatori espliciti**: è esattamente / contiene / inizia con / finisce con
  / *inizia con … e finisce con …* / pattern con `*` e `?` / regex / appartiene al
  dominio (sottodomini inclusi). Ogni regola ha categoria
  (`marketing`, `analytics`, `preferences`, `always`), opzione maiuscole/minuscole e
  azione (blocca la scrittura, cancella se presente, entrambe). Vince la prima regola
  che blocca; una regola blocca **solo quando manca il consenso della sua categoria**.
- **22 regole predefinite ATTIVE out of the box** (GA `_ga`/`_ga_*`/`_gid`/`_gat*`,
  Google Ads/DoubleClick `_gcl_*`/`_gac_*`/`IDE`, Meta `_fbp`/`_fbc`, Hotjar, Clarity,
  Matomo, UET, LinkedIn, TikTok, Pinterest, X, Yandex, Snapchat): il blocco funziona
  appena installato, senza configurare nulla. Le regole sono modificabili dal backend —
  si disattivano una per una, si eliminano (svuotando il campo «Valore») o si
  ripristinano con **"Ripristina configurazione predefinita"**. Nessuna regola
  predefinita colpisce cookie di sistema o del CMP (verificato dai test).
- Le regole predefinite sono un **default virtuale**: finché l'amministratore non salva,
  l'opzione `ati_cg_rules` non esiste e `rules()` restituisce `default_rules()`. Chi
  elimina tutte le regole e salva non se le vede riapparire (opzione salvata vuota e
  opzione mai salvata sono stati distinti). Filtro `ati_cookie_guard_default_rules`.
- **Pannello di controllo del consenso**: stato per categoria affiancato lato **server**
  (cookie della richiesta) e lato **browser in tempo reale**, CMP rilevati, elenco dei
  cookie presenti con l'esito che ciascuno avrebbe, elenco dei cookie ricevuti dal
  server (inclusi gli `HttpOnly`) e **tester** interattivo su un nome di cookie.
  Il pannello usa lo stesso `cookie-guard.js` del front-end in sola lettura
  (`mode=off`, `expose=true`): l'anteprima non può divergere dal comportamento reale.
- **Rilevamento consenso granulare** (`ATI_Cookie_Consent`) per Complianz, iubenda,
  Cookiebot e OneTrust, con categoria "preferenze/funzionali" (nuova) oltre a marketing
  e analytics. Opzione per **forzare un CMP** quando sul sito ne convivono più di uno e
  indici dei purpose iubenda configurabili (default 3/4/5).
- **Pulizia lato server opzionale** (`ati_cg_server_cleanup`, disattivata): invalida via
  `Set-Cookie` scaduto i cookie della richiesta che violano le regole, su tutte le
  varianti di dominio. Intercetta anche i cookie scritti da header HTTP, invisibili a
  JavaScript.
- `tests/cookie-guard-tests.php` (129 test sul motore di regole PHP) e
  `tests/cookie-guard-tests.js` (87 test sul guard con DOM simulato). Gli stessi casi di
  matching sono verificati su entrambe le implementazioni, che devono restare allineate.
  Coperti anche: copertura delle regole predefinite sui nomi di cookie reali,
  disattivazione di una singola regola predefinita, salvataggio vuoto ed esclusione
  degli utenti loggati.
- Filtri: `ati_cookie_guard_protected_patterns`, `ati_cookie_guard_active`,
  `ati_cookie_guard_script_config`, `ati_cookie_guard_consent_state`.

### Sicurezza
- **Attivo di default** (modalità `enforce`) con le regole predefinite. Una regola blocca
  soltanto quando manca il consenso della sua categoria: con il consenso concesso il
  comportamento del sito è identico alla 0.11.0. Si spegne con un menu a tendina
  (**Disattivato**, che conserva le regole) o si porta in **Monitoraggio**, che logga in
  console cosa bloccherebbe senza toccare nulla.
- Il tab avvisa in modo esplicito quando **nessun CMP è rilevato** e il blocco è attivo:
  in quello scenario il consenso risulterebbe sempre assente e i cookie di analytics e
  marketing verrebbero bloccati per tutti.
- **Allowlist non modificabile** sui cookie che romperebbero il sito o cancellerebbero la
  scelta di consenso: sessione WordPress (`wordpress*`, `wp-*`, `wp_*`), `PHPSESSID`,
  WooCommerce, cookie dei CMP (`cmplz_*`, `_iub_cs-*`, `CookieConsent*`,
  `OptanonConsent`, `cookielawinfo-*`, `cky-*`, …) e del plugin (`fst_*`, `ati_*`).
  Ha la precedenza su qualunque regola, categoria `always` inclusa. Estendibile con
  un'allowlist personalizzata.
- Le **cancellazioni di cookie non vengono mai bloccate** (`expires` nel passato o
  `max-age<=0`): altrimenti nessuno potrebbe più rimuovere un cookie.
- Il blocco **non si applica agli utenti loggati** per default.
- Qualunque eccezione nella valutazione lascia passare la scrittura: il guard non può
  rompere una funzionalità del sito.
- Le regex fornite dall'amministratore vengono compilate in modo isolato: una regex non
  valida non produce match né errori, ed è segnalata nel pannello.

### Invariato
- GA4 server-side, Meta Pixel / Conversions API, n8n, compilazione dei campi hidden e
  rilevamento del consenso marketing esistente: nessuna logica modificata. Il consenso
  marketing e quello analytics del blocco cookie **delegano** alle funzioni già in uso
  (`ati_has_marketing_consent()`, `ATI_Consent_Service::has_analytics_consent()`), così
  le due parti non possono divergere.

## [0.11.0] - 2026-07-29 — Compilazione automatica dei campi hidden nei form

### Aggiunto
- **Campi hidden compilati automaticamente** (`assets/js/form-fields.js`,
  `includes/form-fields.php`): se un form contiene input hidden con nomi noti, il plugin
  li valorizza prima dell'invio, così il provider del form li salva e li inoltra a
  CRM/n8n/Meta CAPI. Nomi riconosciuti: `fbclid`, `gclid`, `fbc`, `fbp`, `gbraid`,
  `wbraid`, `msclkid`, `ttclid`, `twclid`, `li_fat_id`, `utm_source`, `utm_medium`,
  `utm_campaign`, `utm_term`, `utm_content`, `external_id`. Il match funziona anche su
  `form_fields[fbclid]` (Elementor), id `form-field-fbclid`, classe `ati-field-fbclid` e
  attributo `data-ati-field="fbclid"`.
- Sorgenti dei valori: parametri URL, cookie `_fbc` / `_fbp` / `_gcl_aw` / `fst_uid` e
  persistenza dei click id (cookie `fst_clid` 90 giorni + sessionStorage) **solo con
  consenso marketing**, così il click id sopravvive alla navigazione fino al form.
  Senza consenso i valori restano in memoria e i campi si compilano con quanto è
  nell'URL della pagina corrente.
- Nuova impostazione **"Campi hidden nei form"** (`ati_enable_form_fields`, attiva di
  default) nel tab Generale.
- `tests/form-fields-tests.js`: 35 test con DOM simulato (`node tests/form-fields-tests.js`).
- **`_fbc` generato prima del render della pagina** (`fst_capture_fbclid_from_url()`, hook
  `template_redirect`): se l'URL contiene `fbclid`, il cookie `_fbc` non esiste e c'è il
  consenso marketing, il valore viene costruito e persistito **al primo byte di HTML**,
  prima che parta qualsiasi JS. Il campo hidden `fbc` riceve quindi lo **stesso identico
  valore** inviato alla Conversions API. Prima il cookie nasceva solo al ritorno della
  chiamata AJAX/REST: i form compilati (o inviati) prima di quel momento restavano senza `fbc`.

### Corretto
- **`_fbc` con timestamp in millisecondi** (era in secondi): Meta specifica
  `fb.<subdomain>.<creation-time>.<fbclid>` con `creation-time` in millisecondi, come
  lo scrive il Pixel. Il valore costruito lato server era di 3 ordini di grandezza
  inferiore e incoerente con quello client-side. Logica estratta in
  `fst_build_fbc_from_fbclid()` (unica fonte di verità, riusata da
  `fst_build_user_data()` e dalla cattura su `template_redirect`) e coperta da 9 test
  in `tests/run-tests.php`.

### Privacy — nessuno storage senza consenso marketing
- **`_fbc` non viene più scritto senza consenso** (`fst_persist_fbc_cookie()`): prima il
  cookie veniva impostato in ogni caso, appena arrivava un `fbclid`. Il campo `fbc` del
  form resta comunque compilato: `form-fields.js` ricostruisce il valore dal `fbclid`
  dell'URL, senza toccare cookie o storage. `$_COOKIE` viene aggiornato solo quando il
  cookie viene davvero inviato, così rispecchia sempre lo stato del browser.
- **Cookie `fst_ev_id` rimosso** (`tag-inserter.php`): l'event_id per la deduplica Meta
  vive quanto il singolo invio, quindi ora è una variabile in memoria. Prima era un
  cookie da 1 ora scritto anche senza consenso. Nessuna funzione server-side lo leggeva:
  comportamento invariato, un cookie non consentito in meno.
- **Persistenza click id gated in lettura e scrittura**: senza consenso `form-fields.js`
  non scrive né legge `fst_clid` (né cookie né sessionStorage). Se il consenso arriva
  dopo, lo storage viene idratato e i valori in memoria persistiti.
- Audit completo: gli unici punti che scrivono storage sono ora `_fbc`, `fst_uid` e
  `fst_clid`, tutti e tre condizionati al consenso marketing.

### Note
- Nessun identificatore viene inventato: se il valore non esiste il campo resta vuoto.
  Unica costruzione ammessa è `fbc` = `fb.1.<timestamp>.<fbclid>` (stesso formato di
  `fst_build_user_data()`); il cookie `_fbc` reale ha sempre la precedenza. `fbp` è
  copiato solo dal cookie `_fbp` del Pixel, mai generato.
- I campi già valorizzati dal sito non vengono sovrascritti; i campi hidden non
  riconosciuti (es. `_wpnonce`) non vengono toccati.
- La compilazione viene ripetuta sui form inseriti via AJAX/popup, al cambio di consenso
  e in fase di **capture** del submit: i cookie `_fbp`/`_fbc` che compaiono dopo
  l'accettazione del banner finiscono comunque nell'invio.

## [0.10.0] - 2026-07-28 — Pagina settings unificata a tab + credenziali Meta per n8n

### Modificato
- **Menu unificato**: le due pagine "Tracking Integration" e "GA4 Server-Side" sono ora
  un'unica pagina a tab (Generale / Server-Side (n8n & Meta) / GA4 Server-Side) sotto
  un'unica voce di menu. Il vecchio slug `ati-ga4-settings` viene rediretto al tab GA4
  (link/bookmark salvati continuano a funzionare). Nessuna opzione è stata rinominata.
- Le impostazioni n8n (`ati_server_endpoint`, `ati_server_auth_key`,
  `ati_server_auth_value`) sono state spostate nel settings group dedicato
  `ati_server_settings` (stesso nome opzione, valori conservati): ogni tab salva solo
  le proprie opzioni.

### Aggiunto
- **Credenziali Meta CAPI nel tab Server-Side**: campi `ati_meta_dataset_id`
  (Pixel/Dataset ID, fallback sul Facebook Pixel ID client-side) e
  `ati_meta_capi_token` (access token, mascherato: mai renderizzato in HTML, stessa
  logica dell'API Secret GA4). Se impostati vengono inclusi nel payload inviato a n8n
  come `pixel_id` e `access_token` accanto a `data`: il workflow n8n li legge dalla
  richiesta e non deve più tenerli hardcodati.

## [0.9.0] - 2026-07-27 — Visibilità pipeline (log worker + tabella eventi)

### Aggiunto
- Log `[ATI GA4]` anche nel worker della coda: `event_sent`, `event_failed`,
  `event_discarded` (prima l'invio a GA4 dal cron non lasciava traccia nel log).
- Tabella **"Ultimi eventi"** nel pannello (evento, stato, reason_code, tentativi,
  event_id, aggiornamento): fonte di verità della pipeline **indipendente** dal file di
  log PHP (utile quando si consulta il log via FTP/snapshot). Se la tabella è vuota ma
  GA4 riceve comunque un lead, l'evento non arriva dal plugin (probabile tag GTM client-side).

## [0.8.9] - 2026-07-27 — Fix doppio Lead Meta (Fluent emette il successo 2 volte)

### Corretto
- Fluent Forms emette `fluentform_submission_success` **due volte** per lo stesso invio:
  il percorso Meta/n8n inviava il Lead 2 volte (stesso event_id → Facebook dedup, ma 2
  richieste a n8n). Aggiunto debounce per-form (4s) in `fstFlushLead`. Il bridge GA4 era
  già protetto dal proprio debounce (per questo GA4 riceveva un solo `generate_lead`).

## [0.8.8] - 2026-07-27 — Lead Meta su invio riuscito + evento custom form

### Corretto (Meta/n8n, su autorizzazione)
- Il Lead Meta/n8n (`tag-inserter.php`) ora parte **solo su invio riuscito** per i form
  con evento di successo affidabile (Fluent Forms `fluentform_submission_success`,
  Contact Form 7 `wpcf7mailsent`): niente più Lead sui tentativi falliti. Email/telefono
  per l'Advanced Matching vengono catturati al submit e usati alla conferma. Per gli altri
  form il comportamento resta invariato (invio al submit).

### Aggiunto
- Impostazione **"Evento successo form custom"** (`ati_ga4_custom_success_event`): nome di
  un evento JS che i form personalizzati emettono all'invio riuscito. Agganciato sia da
  GA4 (bridge) sia da Meta/n8n. Contratto:
  `document.dispatchEvent(new CustomEvent(nome, { detail: { form_id, email, phone } }))`.
  `email`/`phone` (opzionali) vanno solo a Meta (Advanced Matching), mai a GA4.

## [0.8.7] - 2026-07-27 — Lead solo su invio riuscito + cache-bust bridge

### Corretto
- Modalità "invio form client-side" ora conta il lead **solo su invio realmente
  riuscito**, non sul submit grezzo (che scattava anche sui tentativi falliti):
  - Fluent Forms → evento ufficiale `fluentform_submission_success`;
  - Contact Form 7 → evento nativo `wpcf7mailsent`;
  - form nativi non-AJAX → `submit` non prevenuto (invio reale);
  - le AJAX form note vengono saltate dal submit grezzo (niente falsi positivi).
- **Cache-bust del bridge JS**: la versione dello script ora è `ATI_PLUGIN_VERSION`
  (prima fissa `1.0.0`), così il file si aggiorna a ogni release senza restare in cache.

## [0.8.6] - 2026-07-27 — Trigger lead client-side (compatibile con tutti i form)

### Aggiunto
- Impostazione **"Trigger del lead"** (`ati_ga4_lead_trigger`):
  - `server` (default): hook PHP ufficiali dei provider;
  - `submit`: il bridge invia `generate_lead` all'invio di un **qualsiasi** form
    (utile con form/versioni non supportate, es. Fluent Forms datato). Legge
    client_id/session_id reali dal Google Tag, rispetta consenso e deduplica; con
    debounce anti doppio-invio (3s). Possibili falsi positivi su invii non riusciti.
- In modalità `submit`, i provider server-side **non** emettono il lead (nessun doppione).

### Motivazione
Su versioni datate di Fluent Forms l'hook `fluentform/submission_inserted` può non
scattare: la modalità client-side garantisce copertura ampia e indipendente dal plugin form.

## [0.8.5] - 2026-07-27 — Diagnostica Fluent Forms

### Aggiunto
- Adapter Fluent: registrazione anche dell'hook variante underscore
  `fluentform_submission_inserted` (compatibilità), protetto da dedup (`event_id`
  stabile `ff_<entry_id>`).
- Diagnostica log-only su `fluentform/before_insert_submission` (`fluent_before_insert`)
  per capire se Fluent avvia l'elaborazione della submission quando `submission_inserted`
  non scatta.

## [0.8.4] - 2026-07-27 — DebugView opzionale

### Aggiunto
- Opzione **`ati_ga4_debug_mode`** (OFF di default): aggiunge `debug_mode` agli invii
  `/mp/collect`, così gli eventi server-side diventano visibili in **GA4 DebugView**.
  Checkbox nel pannello con avviso "solo per test". Nota: NON influenza l'anteprima di
  Google Tag Manager (che mostra solo gli eventi client-side).

## [0.8.3] - 2026-07-27 — Indicatore versione / diagnostica deploy

### Aggiunto
- Box **"Stato / versione attiva"** nel pannello GA4: versione plugin runtime vs header,
  schema installato vs atteso, presenza colonna `reason_code`, firma (md5+mtime) del
  bridge JS su disco, stato pipeline/configurazione, provider attivi. Serve a smascherare
  codice servito da cache/OPcache.
- Campo `v` (versione plugin) nella config inline del bridge (`window.atiGa4Bridge`),
  visibile in "Visualizza sorgente" per confermare che il PHP in esecuzione è aggiornato.
- `providers_registered` nel log (provider form attivi/non disponibili).
- Adapter Fluent: `event_id` stabile `ff_<entry_id>` (dedup a prova di doppio scatto hook).

## [0.8.2] - 2026-07-27 — Bugfix consenso iubenda / GA4

### Corretto (bloccante)
- **Consenso analytics iubenda non rilevato lato server** → GA4 non inviava nulla.
  Causa: WordPress applica magic-quotes a `$_COOKIE`, quindi il JSON iubenda arriva con
  le virgolette escapate e `json_decode()` falliva. Aggiunto `wp_unslash()`
  (`clean_cookie()`) prima del parsing in `ATI_Consent_Service::detect_analytics_from_cmps()`.
  Ora vengono riconosciuti anche i nomi cookie con prefisso (es. `_iub_cs-s4597678`).
- **session_id non estratto dal cookie `_ga_*` in formato GS2**
  (`GS2.1.s<sessionId>$...`). Regex aggiornata per GS1 e GS2.

### Aggiunto
- Debug PII-free potenziato: `confirmed_event_received` (event, provider, source,
  has_cid, has_sid, consent), `confirmed_event_queued`/`duplicate`/`blocked`,
  `provider_hook_fired` (Elementor/Fluent), `rest_event_received`.
- Test: cookie iubenda slashato, nome con prefisso, purpose assente, session_id GS2 (58 asserzioni).

### Nota (non modificato)
- `ati_has_marketing_consent()` (percorso Meta/n8n, `tag-inserter.php`) ha lo stesso
  problema di slash sul JSON iubenda lato server: NON toccato per non alterare il
  comportamento Meta senza autorizzazione. Lato client il consenso marketing è corretto.

## [0.8.1] - 2026-07-24 — Hardening

### Corretto (bloccante)
- **Stati coda coerenti**: un evento non inviato non viene **mai** marcato `sent`.
  Estratta la logica pura `ATI_Event_Queue::classify_delivery()`; aggiunta colonna
  `reason_code` (schema v2) e lo stato **`discarded`**.
- **client_id assente**: nessun UUID casuale; l'evento è `discarded` con
  `reason_code=missing_client_id` (non recuperabile nel worker), conteggiato nella
  diagnostica coda (`discarded_reasons()`). Guardia difensiva anche in
  `ATI_GA4_Adapter::send()` (nessuna richiesta HTTP senza client_id).
- **Configurazione assente** → `failed` ritentabile (mai `sent`).

### Aggiunto
- Bridge: shim `gtag` per **GTM**, attesa con timeout (`waitForGtag`), diagnostica
  PII-free, priorità esplicita gtag→(fallback cookie solo server-side)→nessuna identità.
- Diagnostica consenso nel pannello (provider rilevati, stato analytics, modalità,
  purpose iubenda) senza mostrare i cookie.
- `ATI_Event_Queue::reclaim_stuck()` e `schema_sql()` (testabili).
- Test: `tests/db-tests.php` (13 test su **MariaDB reale**), suite unitaria estesa a 53
  asserzioni (macchina a stati, guardie adapter, consenso negato, parsing cookie).
- Documentazione: comportamento iubenda dettagliato e **limite di `sent`** (collect non
  valida semanticamente; validation endpoint obbligatorio).

### Note
- Il formato dei cookie `_ga`/`_ga_*` è trattato come **non stabile**: parsing difensivo
  con degrado esplicito.

## [0.8.0] - 2026-07-24

### Aggiunto — GA4 "server-side first"
- Modello evento interno **neutrale** (`ATI_Event`) senza PII, disaccoppiato da GA4/Meta/n8n.
- **Consenso analytics separato** dal marketing (`ATI_Consent_Service`,
  `ati_has_analytics_consent()`), con rilevamento della categoria *statistiche* per
  Complianz, iubenda, Cookiebot, OneTrust e cookie custom. Il consenso marketing non è
  mai usato come consenso analytics.
- **GA4 Measurement Protocol adapter** (`ATI_GA4_Adapter`) con payload completo:
  `client_id`, `timestamp_micros`, `session_id`, `engagement_time_msec`, `page_location`,
  `page_title`, `page_referrer`, parametri commerciali, `event_id`.
- **Endpoint regionali** EU (`region1`, default) / Global, con endpoint di
  validazione/debug, centralizzati in `ATI_GA4_Endpoints`.
- **API pubblica** `ati_track_confirmed_event()` e hook `ati_confirmed_lead` per i lead
  confermati.
- **Adapter form** basati su hook ufficiali: Elementor Pro
  (`elementor_pro/forms/new_record`), Fluent Forms (`fluentform/submission_inserted`).
  Breakdance predisposto ma non ancora supportato.
- **Bridge JavaScript** (`ga4-bridge.js`) che recupera `client_id`/`session_id` reali dal
  Google Tag; nessun secret, nessuna PII, fallback controllato.
- **Coda asincrona** (`wp_ati_event_queue`) con worker WP-Cron/Action Scheduler, claim
  atomico anti-concorrenza, retry con backoff, recupero elementi stuck, cleanup,
  diagnostica, retry/eliminazione manuale.
- **Deduplica interna** (`event_id + event_name + destination`, TTL 24h) con vincolo
  `UNIQUE` come backstop atomico.
- **Endpoint REST irrobustito** (`ati/v1/ga4-lead`): allowlist eventi/parametri, schema,
  limiti body/valori, validazione hostname, rate limiting (IP hashato), token first-party
  HMAC, deduplica.
- **Pannello "GA4 Server-Side"**: classificazione del progetto, mapping form, API secret
  mascherato, regione, "Testa configurazione GA4", diagnostica coda.
- Migrazione schema **idempotente e versionata**; documentazione (`docs/`).

### Modificato
- Il **submit DOM generico non genera più `generate_lead`** in GA4: la conversione parte
  solo dopo la conferma reale del provider.
- **PageView server-side GA4 disattivato di default** (modalità avanzata con avviso).
- `fst_send_to_ga4` usa il **client_id/session_id reali** dai cookie `_ga`/`_ga_*` e
  include timestamp/engagement/session; **rimosso l'UUID casuale per richiesta**.
- **Logging privo di PII**: rimossi `error_log` con `$_POST`/`$_COOKIE`/user_data/IP/UA/
  payload n8n completi.
- **API Secret mai reso in HTML**: gestione mascherata; supporto costante
  `ATI_GA4_API_SECRET`.
- `uninstall.php` rimuove tutte le opzioni, le tabelle personalizzate e gli eventi cron.
- Versione plugin allineata a **0.8.0** (`ATI_PLUGIN_VERSION`).

### Invariato
- Meta Pixel, Meta Conversions API, Advanced Matching e n8n mantengono il comportamento
  precedente (nessuna modifica funzionale).
