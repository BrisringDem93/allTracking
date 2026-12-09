# Changelog — @alltracking/astro

Formato basato su [Keep a Changelog](https://keepachangelog.com/it/). Versioni del solo pacchetto Astro, indipendenti da quelle del plugin WordPress (vedi `../CHANGELOG.md`).

## [0.4.0] - 2026-11-30 — Modalità integrata: funziona appena installato, eventi server come WordPress

### Aggiunto
- **Modalità integrata (opzione `tracking`)**: l'integrazione crea da sola le rotte che prima il progetto doveva scrivere. Nessun backend da implementare: basta un adapter Astro (Node, Vercel, Netlify, Cloudflare); le pagine restano statiche.
  - `/_alltracking/config.json` e `/_alltracking/policy.json`: file statici.
  - `/_alltracking/consent`: valida e registra la ricevuta (log del server più webhook facoltativo).
  - `/_alltracking/event`: inoltra gli eventi a n8n o a Meta.
- **Gli stessi eventi server di WordPress**, con gli stessi nomi e etichette: `PageView`, `ButtonClick`, `FormStart`, `Lead` (invio form, email e telefono cifrati sul server), `deepInterest` (60% di scroll + 90 s), `deepPlus` (`deepInterest` + form iniziato).
  - Ogni evento usa un solo id per Pixel e server, così Meta deduplica; il server scarta anche gli id già inviati.
  - Senza consenso marketing e senza una ricevuta della policy corrente non parte nulla.
- **Opzione `server`** (come "Endpoint server" del plugin WordPress, esempio n8n): `endpoint`, `pixelId`, `testEventCode`, `direct`, `authHeader`, `consentLogEndpoint`.
  - Ogni valore ha una variabile d'ambiente `ALLTRACKING_*`, che vince sull'opzione.
  - Token e valore dell'header di autenticazione solo come variabili d'ambiente: messi nell'opzione fermano la build.
- **GTM**: `dataLayer` `fst_meta_event` con `fst_event_name`/`fst_event_id`, gli stessi nomi di WordPress. Il template `gtm/meta-pageview.html` passa al Pixel anche gli altri eventi (`fbq.allTrackingReady`).
- `confirm()` in modalità integrata invia anche il Lead server con l'id confermato, salvo `tracking.serverMeta === true` nella risposta dell'applicazione. I form con `data-lead="confirm"` sono esclusi dal Lead automatico.
- `eventEndpoint` per chi usa un backend proprio con lo stesso contratto.
- `metaServerEvent()` accetta i sei nomi di WordPress e `customData` (`custom_data` piatto e ripulito).

### Compatibilità
- Senza l'opzione `tracking` nulla cambia: stessi endpoint, stesso beacon `pageViewEndpoint`, nessun evento automatico.
- Modalità integrata senza adapter: la build si ferma con l'indicazione `npx astro add node`. `astro dev` funziona anche senza.

### Test
- `routes.test.mjs`: origine, schema, versione della policy, log del consenso, busta n8n, i sei eventi, hash solo per il Lead, assenza di consenso, deduplica, nuovo tentativo dopo errore, opzione `server` e precedenza dell'ambiente, IP.
- `builtin.test.mjs`: validazione delle opzioni, rotte generate, adapter, `base`, nessun endpoint nelle pagine né nei file statici.
- `events-browser.test.mjs`: eventi nel browser, id condivisi Pixel/server, esclusioni, consenso tardivo, GTM.
- Fixture: errore chiaro senza adapter.
- Verifica manuale su build reale con `@astrojs/node` (consenso e sei eventi ricevuti da un n8n di prova) e con `@astrojs/cloudflare` in workerd (rotte e variabili lette).

## [0.3.0] - 2026-11-30 — Eventi Meta server-side

### Aggiunto
- **Helper server `@alltracking/astro/server`**: `metaServerEvent()` costruisce l'evento Conversions API (`PageView`/`Lead`) solo con consenso marketing già verificato, `eventId` UUID v4 e URL http(s); invia solo origin + pathname, IP/UA validati, `external_id`/`fbp`/`fbc` rifiltrati, email e telefono in SHA-256 (telefono: solo cifre, senza prefisso internazionale `00`, come il plugin WordPress). `sendMetaEvents()` invia la **stessa busta del plugin WordPress** (`{data, pixel_id?, access_token?, test_event_code?}`) al relay n8n o, con `direct:true`, alla Graph API, e classifica la risposta come il log relay WordPress (`meta_receipt`, `meta_zero`, `relay_ack_only`, `http_error`, `meta_error`, `transport_error`). Codice test invalido = nessun invio, mai ripiego sulla produzione. Nessun `node:*`: funziona su Worker/edge.
- **PageView server opzionale** (`pageViewEndpoint`, spento per default): un solo POST per documento con `{eventId, page, tracking}` appena il consenso marketing corrente è concesso, anche se arriva dopo il caricamento; un solo nuovo tentativo dopo errore di rete o risposta non 2xx. Il backend verifica la ricevuta e usa gli helper server.
- `window.nativeTracking.pageViewId`: UUID del documento condiviso fra Pixel e server.

### Corretto
- **PageView Pixel senza `eventID`**: in modalità direct e nel template GTM `gtm/meta-pageview.html` il PageView ora usa `eventID` = `pageViewId`, quindi Meta può deduplicarlo con il PageView server. Aggiornare il tag nel contenitore GTM.

### Test
- `tests/server.test.mjs` (consenso, validazioni, hash con vettore SHA-256 noto, busta, esiti, timeout), beacon e `eventID` in `tracking-browser`, opzione in `integration` e `runtime`, tipi del nuovo export e `eventID` del Pixel nella fixture con il tarball reale. 136 test.

## [0.2.3] - 2026-11-27 — Ciclo consenso GTM

- GTM parte una volta con default negato e notifica `alltracking_consent_update` sul primo stato e sui cambi effettivi. Verificare i trigger prima dell'upgrade; esempio Meta per Astro senza relay WordPress in `gtm/meta-pageview.html`.

## [0.2.2] - 2026-11-24 — Audit: form con ClientRouter, ricevute, guard e editor

### Corretto
- **Form POST persi con `<ClientRouter />`**: annullando `astro:before-preparation`, Astro ripiegava su `location.href`, cioè un GET senza corpo verso l'action. Lead e form nativi/Astro Actions non arrivavano al server. Ora ogni form viene marcato `data-astro-reload` prima del ClientRouter e il browser esegue l'invio nativo (`runtime.ts`).
- **Consenso mai confermato con orologio del visitatore indietro**: la ricevuta veniva scartata se `createdAt` del server superava anche di pochi millisecondi l'ora locale. Ora c'è una tolleranza di 24 ore e la data salvata è limitata all'ora locale (`consent-client.ts`).
- **Ricevute di rifiuto inventate da Cookiebot/iubenda**: un evento CMP (anche «Accept») arrivato con un consenso nativo in attesa o non confermato registrava un rifiuto e scartava il consenso in corso. Ora viene degradato solo un consenso confermato che la CMP nega.
- **Avviso «Registrazione non confermata» invisibile**: veniva scritto nel dialog già chiuso e cancellato al primo focus. Ora sta fuori dal dialog, resta visibile e viene annunciato fino al salvataggio successivo (`ConsentPanel.astro`, `consent-ui.ts`).
- **Dialog preferenze**: focus, storage o il controllo iubenda resettavano gli interruttori non salvati; «Salva» poteva quindi ri-concedere un consenso appena revocato.
- **Storage pieno**: con `setItem` fallito ma `removeItem` riuscito, il primo focus cancellava il consenso confermato in memoria.
- **Guard alla partenza**: su `pagehide` (e prima ancora su `astro:before-preparation`) il setter nativo veniva ripristinato, quindi le scritture di listener `pagehide`/`unload` passavano senza consenso. Ora il guard resta installato con il consenso congelato e senza pulizie (`early.ts`).
- **Runtime «morto» dopo una navigazione annullata che non scarica la pagina** (download, 204, Stop): lo smontaggio ora avviene solo su `pagehide`.
- **Cookie consentiti cancellati dopo un cambio di pathname via `history`**: la pulizia ora richiede che il documento sia ancora attivo.
- **Scritture «in scadenza» con data non valida** (es. `expires=0`): `Date.parse` le considerava passate e le lasciava passare, mentre i parser cookie le memorizzano come cookie di sessione. Per i nomi bloccati ora viene forzato `Max-Age=0`; vale l'ultimo `Max-Age` valido. I nomi vuoti (`=_ga=…`) sono valutati come il browser li espone.
- **`stats()` disattivava le pulizie** quando un altro script sostituiva `document.cookie`: ora è in sola lettura.
- **`TrackingHead` su pagine on-demand**: leggeva `early.inline.js` dal disco con `import.meta.resolve` a ogni render, quindi falliva su output bundled/serverless/edge. Ora il bundle è incluso come stringa a build time (`?raw`) tramite il nuovo `head.ts`, senza `node:*`.
- **Validazione percorsi con backtracking esponenziale** (`options.ts`): un percorso errato di ~35 caratteri bloccava `astro build` per minuti. La regex ora è lineare e la lunghezza viene controllata prima.
- **Attribuzione**: i campi hidden duplicavano controlli applicativi `select`/`textarea`/`form="id"` o aggiunti dopo; `fbc` derivato cambiava timestamp a ogni chiamata in presenza di un `_fbc` vecchio; email, URL e marker segreti codificati due volte passavano il filtro campagne.
- **Diagnostica**: guard `off` (default) segnalato come guasto («!»/ATTENZIONE); valore di un cookie senza nome mostrato come nome; CMP assente/non valido mostrato come «bridge»; il polling di 1 s cancellava la selezione del testo; dopo un trascinamento touch il tocco successivo su un pulsante veniva ignorato.
- **Editor impostazioni**: allowlist «personalizzata» precompilata con i 54 pattern protetti; `settingsPath` esportabili ma poi rifiutati da `allTracking()`; campo durata vuoto esportato come 0 (pulizie temporizzate disattivate); errori in inglese con indice da 0; tester bloccato da errori estranei agli ID; focus perso con «Su»/«Elimina»; editor inattivo dopo un ripristino dalla BFCache.
- **Test su Windows**: path Windows passati al compilatore Astro e `npm` invocato senza `npm.cmd` (solo harness di test).

### Test
- `tests/regressions.test.mjs` più casi in `consent-ui`, `settings`, `runtime`, `startup` e fixture (ClientRouter reale con form POST). 120 test in totale; i 17 nuovi o aggiornati falliscono sul codice 0.2.1.
