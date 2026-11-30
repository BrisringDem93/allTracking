<?php
/**
 * Server-Side Tracking Handler
 * 
 * Questo file gestisce il tracciamento server-side per eventi Facebook e GA4.
 * Il flusso funziona così:
 * 1. JavaScript genera un event_id univoco sul client
 * 2. JavaScript invia l'evento sia a Facebook che al server
 * 3. Il server riceve l'evento con lo stesso event_id per evitare duplicazioni
 * 
 * ========================================
 * ARCHITETTURA DEL SISTEMA
 * ========================================
 * 
 * FRONTEND (JavaScript):
 * - Genera event_id univoci (formato: evt_timestamp_random)
 * - Invia a Facebook Pixel direttamente
 * - Invia al server WordPress via AJAX/REST
 * 
 * BACKEND (questo file):
 * - Riceve eventi con event_id dal frontend
 * - Costruisce user_data (IP, cookies, pseudonimi)
 * - Inoltra a n8n per Facebook Conversions API
 * - Inoltra a GA4 via Measurement Protocol (opzionale)
 * 
 * ENDPOINT DISPONIBILI:
 * - AJAX: wp-admin/admin-ajax.php?action=fst_pageview (solo PageView)
 * - REST: /wp-json/fst/v1/event (eventi personalizzati)
 * 
 * FUNZIONI PRINCIPALI:
 * - fst_ajax_pageview_handler(): Gestisce PageView via AJAX
 * - fst_rest_event_handler(): Gestisce eventi personalizzati via REST
 * - fst_build_user_data(): Costruisce dati utente per Facebook
 * - fst_get_uid(): Genera/recupera pseudonimo utente persistente
 * - fst_send_to_n8n(): Invia a webhook n8n
 * - fst_send_to_ga4(): Invia a Google Analytics 4
 * 
 * ========================================
 * DEDUPLICA EVENTI
 * ========================================
 * 
 * Il sistema evita eventi duplicati usando event_id condivisi:
 * 1. JavaScript genera: evt_1735939200_abc123def
 * 2. Facebook riceve: PageView con eventID = evt_1735939200_abc123def  
 * 3. Server riceve: stesso event_id e lo passa a n8n
 * 4. n8n invia a Facebook API con stesso event_id
 * 5. Facebook deduplica automaticamente usando l'ID
 * 
 * Risultato: 1 solo evento contato, massima precisione.
 * 
 * @package QuickTrackingIntegration
 * @version 1.1
 * @author Francesco de Minicis
 */

// Sicurezza: impedisce accesso diretto al file
if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

// ========================================
// SEZIONE 1: AJAX HANDLER PER PAGEVIEW
// ========================================

/**
 * Registra gli endpoint AJAX per il tracciamento PageView
 * 
 * wp_ajax_fst_pageview = per utenti autenticati
 * wp_ajax_nopriv_fst_pageview = per utenti non autenticati (visitatori anonimi)
 * 
 * Questo sostituisce il vecchio approccio template_redirect che tracciava
 * automaticamente ogni caricamento pagina lato server.
 * Ora il JavaScript controlla quando tracciare e genera l'event_id.
 */
add_action( 'wp_ajax_fst_pageview', 'fst_ajax_pageview_handler' );
add_action( 'wp_ajax_nopriv_fst_pageview', 'fst_ajax_pageview_handler' );

// Test per verificare che gli hook siano registrati
if ( WP_DEBUG ) {
    error_log( '[FST] 🔧 Hook AJAX registrati per fst_pageview' );
}

/**
 * Gestisce le richieste AJAX per il tracciamento PageView
 * 
 * Riceve dal JavaScript:
 * - event_id: ID univoco generato dal client per evitare duplicazioni
 * - page_url: URL della pagina corrente
 * - page_title: Titolo della pagina
 * 
 * Flusso:
 * 1. Valida i dati ricevuti
 * 2. Costruisce l'evento con user_data (cookie Meta, IP, etc.)
 * 3. Invia a n8n (se configurato)
 * 4. Invia a GA4 server-side (se abilitato)
 * 5. Restituisce conferma con event_id
 * 
 * @since 1.1
 * @return void Termina con wp_die() e messaggio di conferma
 */

function fst_ajax_pageview_handler() {
    // STEP 0: Controllo utenti loggati - blocca tutto se disabilitato
    if ( get_option( 'ati_disable_logged_in', false ) && is_user_logged_in() ) {
        if ( WP_DEBUG ) {
            error_log( '[FST] ❌ PageView AJAX bloccato - utente loggato' );
        }
        wp_die( 'Tracking disabilitato per utenti loggati' );
    }
    
    // STEP 1: Log di debug per verificare che la funzione venga chiamata
    if ( WP_DEBUG ) {
        error_log( '[FST] AJAX PageView handler chiamato' );
        // PII-safe: non logghiamo i dati POST completi.
    }
    
    // STEP 2: Sanitizza e valida i dati ricevuti dal JavaScript
    $event_id = sanitize_text_field( $_POST['event_id'] ?? '' );     // ID univoco generato dal client
    $page_url = esc_url_raw( $_POST['page_url'] ?? '' );            // URL della pagina (es: https://sito.com/pagina)
    $page_title = fst_short_text( $_POST['page_title'] ?? '', 200 ); // Titolo della pagina (es: "Homepage - Il mio sito")
    $fbclid = sanitize_text_field( $_POST['fbclid'] ?? '' );         // Facebook Click ID se presente
    // Secondo invio dello STESSO PageView dopo un consenso dato a pagina già caricata.
    $is_retry = ! empty( $_POST['retry'] );

    // STEP 3: Solo richieste dal sito stesso, con un event_id nel formato generato dal plugin
    // (obbligatorio: è la chiave di deduplica con il Pixel).
    if ( ! fst_same_origin_request() || ! fst_valid_event_id( $event_id ) ) {
        if ( WP_DEBUG ) {
            error_log( '[FST] ❌ PageView rifiutato: origine o event_id non validi' );
        }
        wp_send_json( array( 'error' => 'invalid_request' ), 400 );
    }

    // STEP 3: Costruisce l'oggetto evento nel formato standard per Facebook Conversions API
    $event = [
        'event_name'       => 'PageView',                 // Nome evento Facebook
        'event_time'       => time(),                     // Timestamp Unix corrente
        'event_source_url' => $page_url,                 // URL sorgente evento
        'action_source'    => 'website',                 // Tipo sorgente (sempre "website")
        'event_id'         => $event_id,                 // ID per deduplica client/server
        'user_data'        => fst_build_user_data( $fbclid ),     // Dati utente (IP, cookies, etc.)
        'custom_data'      => [
            'page_title' => $page_title,                 // Titolo pagina personalizzato
            'triggered_by' => 'javascript'               // Indicatore che proviene da JS
        ]
    ];
    
    // NUOVO: Aggiunge fbclid ai custom_data se presente
    if ( ! empty( $fbclid ) ) {
        $event['custom_data']['fbclid'] = $fbclid;
    }

    // STEP 5: Invia l'evento al webhook n8n (se configurato nelle impostazioni)
    $relay = fst_send_to_n8n( [ 'data' => [ $event ] ] );

    // STEP 6: PageView server-side GA4 (MODALITÀ AVANZATA, OFF di default).
    // Il Google Tag invia già page_view dal browser: per evitare duplicazioni,
    // il page_view server-side parte solo se l'amministratore lo abilita
    // esplicitamente (ati_ga4_server_pageview) oltre al legacy ati_enable_ga4_server.
    // Mai sul secondo invio: GA4 lo ha già ricevuto con la prima richiesta.
    if ( ! $is_retry && get_option( 'ati_enable_ga4_server' ) === '1'
        && class_exists( 'ATI_GA4_Config' ) && ATI_GA4_Config::server_pageview_enabled() ) {
        fst_send_to_ga4( 'page_view', [ 'page_title' => $page_title ], $page_url );
    }

    // STEP 7: Risposta al browser. `retry` è vero SOLO se il relay non è partito per
    // mancanza di consenso: il browser rimanda questo stesso PageView (stesso event_id)
    // quando il visitatore accetta. In ogni altro caso (inviato, relay spento, errore)
    // non si rimanda nulla, quindi verso n8n parte al massimo un PageView per pagina.
    // Nessun dettaglio sul relay: la risposta è pubblica.
    wp_send_json( array( 'event_id' => $event_id, 'retry' => 'no_consent' === $relay ) );
}

// ========================================
// SEZIONE 2: REST API PER ALTRI EVENTI
// ========================================

/**
 * Registra endpoint REST API per eventi personalizzati
 * 
 * Endpoint: /wp-json/fst/v1/event
 * Metodo: POST
 * 
 * Eventi ammessi (fst_server_event_names()): ButtonClick, FormStart, Lead (form senza
 * conferma server), deepInterest, deepPlus. Qualsiasi altro nome viene rifiutato.
 * 
 * Permette a JavaScript di inviare eventi personalizzati con maggiore flessibilità
 * rispetto agli endpoint AJAX (che sono limitati a PageView).
 */
add_action( 'rest_api_init', function() {
    register_rest_route( 'fst/v1', '/event', [
        'methods'             => 'POST',                    // Solo richieste POST
        'callback'            => 'fst_rest_event_handler', // Funzione che gestisce la richiesta
        'permission_callback' => '__return_true',          // Permette accesso a tutti (pubblico)
    ] );
} );

/**
 * Gestisce richieste REST API per eventi personalizzati
 * 
 * Parametri attesi nel body della richiesta POST:
 * - type: tipo evento (uno di fst_server_event_names())
 * - label: etichetta descrittiva dell'evento
 * - page: URL della pagina dove avviene l'evento
 * - eventID: ID generato dal JavaScript, formato evt_<ms>_<base36> (OBBLIGATORIO)
 * - email: email utente (solo per Lead, verrà hashata)
 * - phone: telefono utente (solo per Lead, verrà hashato)
 * 
 * @param WP_REST_Request $req Oggetto richiesta REST di WordPress
 * @return WP_REST_Response Risposta JSON con status e event_id
 * @since 1.1
 */

function fst_rest_event_handler( WP_REST_Request $req ) {
    // STEP 0: Controllo utenti loggati - blocca tutto se disabilitato
    if ( get_option( 'ati_disable_logged_in', false ) && is_user_logged_in() ) {
        if ( WP_DEBUG ) {
            error_log( '[FST] ❌ REST Event bloccato - utente loggato' );
        }
        return rest_ensure_response( [
            'status' => 'disabled',
            'message' => 'Tracking disabilitato per utenti loggati'
        ] );
    }
    
    // STEP 1: Estrae e sanitizza i parametri base della richiesta
    $type    = sanitize_text_field( $req->get_param( 'type' ) );  // Tipo evento (ButtonClick, FormStart, etc.)
    $label   = fst_short_text( $req->get_param( 'label' ), 100 ); // Etichetta descrittiva (es: "Download PDF")
    $page    = esc_url_raw( $req->get_param( 'page' ) );          // URL pagina sorgente
    $fbclid  = sanitize_text_field( $req->get_param( 'fbclid' ) ?? '' ); // Facebook Click ID se presente

    // STEP 2: L'endpoint è pubblico per necessità (lo chiamano i visitatori anonimi), quindi
    // si inoltra a n8n/Meta solo ciò che il plugin stesso genera: nomi evento della lista,
    // event_id nel formato del plugin (chiave di deduplica, mai generato qui) e richieste
    // provenienti dal sito. Un nonce non basterebbe: per i visitatori anonimi è uguale per
    // tutti, si legge dall'HTML e scade nelle pagine in cache.
    $event_id = sanitize_text_field( (string) $req->get_param( 'eventID' ) );
    if ( ! in_array( $type, fst_server_event_names(), true ) ) {
        return rest_ensure_response( [ 'status' => 'error', 'message' => 'Evento non ammesso' ] );
    }
    if ( ! fst_valid_event_id( $event_id ) ) {
        return rest_ensure_response( [ 'status' => 'error', 'message' => 'eventID non valido' ] );
    }
    if ( ! fst_same_origin_request() ) {
        return rest_ensure_response( [ 'status' => 'error', 'message' => 'Origine non ammessa' ] );
    }

    // STEP 3: Costruisce l'evento base nel formato Facebook Conversions API
    $event = [
        'event_name'       => $type,                     // Nome evento personalizzato
        'event_time'       => time(),                   // Timestamp corrente
        'event_source_url' => $page,                    // URL sorgente
        'action_source'    => 'website',               // Sempre "website"
        'event_id'         => $event_id,               // ID per deduplica client/server
        'custom_data'      => [ 'label' => $label ],   // Dati personalizzati
        'user_data'        => fst_build_user_data( $fbclid ),   // Dati utente (IP, cookie, etc.)
    ];
    
    // NUOVO: Aggiunge fbclid ai custom_data se presente
    if ( ! empty( $fbclid ) ) {
        $event['custom_data']['fbclid'] = $fbclid;
    }

    // STEP 4: Lead - email e telefono viaggiano solo come hash SHA-256 (formato Meta).
    if ( 'Lead' === $type ) {
        $event['user_data'] = array_merge(
            $event['user_data'],
            fst_hashed_contact( (string) $req->get_param( 'email' ), (string) $req->get_param( 'phone' ) )
        );
    }

    // STEP 6: Invia a n8n (webhook personalizzato)
    fst_send_to_n8n( [ 'data' => [ $event ] ] );
    
    // STEP 7: GA4 server-side legacy (Measurement Protocol).
    //
    // IMPORTANTE (server-side first): quando la nuova pipeline "eventi confermati"
    // è attiva, il submit generico NON deve più generare generate_lead. In quel caso
    // Lead viene ESCLUSO da questo percorso legacy: il generate_lead
    // parte solo dopo la conferma reale del provider (ati_track_confirmed_event).
    if ( get_option( 'ati_enable_ga4_server' ) === '1' ) {
        // Mappa i nomi degli eventi ai nomi ufficiali GA4 (Measurement Protocol)
        $ga4_name_map = [
            'FormStart'    => 'form_start',       // Evento raccomandato GA4 per inizio form
            'deepInterest' => 'deep_interest',    // Evento personalizzato
            'deepPlus'     => 'deep_plus',        // Evento personalizzato
        ];

        // SERVER-SIDE FIRST: il submit DOM generico NON è una conversione confermata.
        // Lead non genera MAI generate_lead da questo percorso legacy.
        // Il generate_lead parte esclusivamente dalla pipeline "eventi confermati"
        // (ati_track_confirmed_event) dopo la conferma reale del provider.
        $is_unconfirmed_lead = 'Lead' === $type;

        if ( ! $is_unconfirmed_lead ) {
            $ga4_event_name = isset( $ga4_name_map[ $type ] )
                ? $ga4_name_map[ $type ]
                // Fallback camelCase → snake_case.
                : strtolower( preg_replace( '/([A-Z])/', '_$1', lcfirst( $type ) ) );
            fst_send_to_ga4( $ga4_event_name, [ 'label' => $label ], $page );
        }
    }

    // STEP 8: Restituisce risposta JSON di successo
    return rest_ensure_response( [ 'status' => 'ok', 'event_id' => $event_id ] );
}

// ========================================
// SEZIONE 3: FUNZIONI HELPER
// ========================================

/**
 * Costruisce l'oggetto user_data per Facebook Conversions API
 * 
 * Raccoglie tutti i dati disponibili sull'utente per migliorare il matching
 * e l'attribuzione degli eventi. Include:
 * 
 * - external_id: Pseudonimo persistente generato internamente
 * - fbp: Cookie Facebook Pixel (_fbp) se presente
 * - fbc: Cookie Facebook Click (_fbc) se presente, o costruito da fbclid
 * - client_user_agent: User Agent del browser
 * - client_ip_address: Indirizzo IP del visitatore
 * 
 * Tutti i dati sono anonimi o pseudonimi per rispettare la privacy.
 * 
 * @param string $fbclid Facebook Click ID dal frontend (opzionale)
 * @return array Dati utente formattati per Facebook API
 * @since 1.1
 */
function fst_build_user_data( $fbclid = '' ) {
    // DEBUG: Log di tutti i cookie disponibili
    if ( WP_DEBUG ) {
        error_log( '[FST] Costruzione user_data (cookie non loggati per privacy)' );
    }
    
    // Gestione cookie _fbp con log dettagliato
    $fbp_value = null;
    if ( isset( $_COOKIE['_fbp'] ) ) {
        $fbp_value = sanitize_text_field( $_COOKIE['_fbp'] );
        if ( WP_DEBUG ) {
            error_log( '[FST] Cookie _fbp presente' ); // Valore non loggato (identificatore).
        }
    } else {
        if ( WP_DEBUG ) {
            error_log( '[FST] Cookie _fbp assente' );
        }
    }
    
    $user_data = [
        // Pseudonimo utente persistente (generato internamente, non invasivo)
        'external_id'       => fst_get_uid(),
        
        // Cookie Facebook Pixel (se l'utente ha visitato una pagina con FB Pixel)
        'fbp'               => $fbp_value,
        
        // User Agent del browser (per device matching)
        'client_user_agent' => $_SERVER['HTTP_USER_AGENT'] ?? '',
        
        // Indirizzo IP del visitatore (per geo matching), anche dietro CDN/proxy
        'client_ip_address' => fst_client_ip(),
    ];
    
    // GESTIONE INTELLIGENTE DEL COOKIE _fbc
    // Prima prova a usare il cookie _fbc esistente
    if ( isset( $_COOKIE['_fbc'] ) ) {
        $user_data['fbc'] = sanitize_text_field( $_COOKIE['_fbc'] );
        if ( WP_DEBUG ) {
            error_log( '[FST] _fbc cookie presente' ); // Valore non loggato.
        }
    } elseif ( ! empty( $fbclid ) ) {
        // Se non c'è cookie _fbc ma abbiamo fbclid, costruisce il valore manualmente.
        $fbc_value        = fst_build_fbc_from_fbclid( $fbclid );
        $user_data['fbc'] = $fbc_value;

        if ( WP_DEBUG ) {
            error_log( '[FST] _fbc costruito da FBCLID' ); // Valore non loggato.
        }

        // Persiste il cookie: le richieste successive (e i campi hidden dei form)
        // useranno lo STESSO valore inviato alla Conversions API.
        fst_persist_fbc_cookie( $fbc_value );

    } else {
        $user_data['fbc'] = null;
        if ( WP_DEBUG ) {
            error_log( '[FST] 📘 Nessun _fbc o FBCLID disponibile' );
        }
    }
    
    // DEBUG: Log finale dei dati user_data costruiti
    if ( WP_DEBUG ) {
        // PII-safe: logghiamo solo la PRESENZA dei campi, mai i valori (external_id, fbp, fbc, IP, UA).
        error_log( '[FST] User data costruiti: ' . wp_json_encode( array(
            'external_id' => ! empty( $user_data['external_id'] ),
            'fbp'         => ! empty( $user_data['fbp'] ),
            'fbc'         => ! empty( $user_data['fbc'] ),
            'ip'          => ! empty( $user_data['client_ip_address'] ),
            'ua'          => ! empty( $user_data['client_user_agent'] ),
        ) ) );
    }
    
    return $user_data;
}

/**
 * Costruisce il valore del cookie _fbc a partire da un fbclid.
 *
 * Formato ufficiale Meta: fb.{subdomain-index}.{creation-time}.{fbclid}
 * dove creation-time è il tempo UNIX in MILLISECONDI (come lo scrive il Pixel).
 *
 * @param string $fbclid Facebook Click ID.
 * @return string Valore _fbc, stringa vuota se il fbclid è vuoto.
 * @since 0.11.0
 */
function fst_build_fbc_from_fbclid( $fbclid ) {
    $fbclid = trim( (string) $fbclid );
    if ( '' === $fbclid ) {
        return '';
    }

    // Indice sottodominio (0 = 'com', 1 = 'example.com', 2 = 'www.example.com').
    $subdomain_index = 1; // Default: cookie impostato su example.com.

    // Il referrer permette di riconoscere i domini fb*.example.com / m.example.com.
    $referrer = $_SERVER['HTTP_REFERER'] ?? '';
    if ( ! empty( $referrer ) ) {
        $referrer_parts = wp_parse_url( $referrer );
        if ( ! empty( $referrer_parts['host'] ) ) {
            if ( preg_match( '/^fb(\d+)\./', $referrer_parts['host'], $matches ) ) {
                $subdomain_index = (int) $matches[1];
            } elseif ( strpos( $referrer_parts['host'], 'm.' ) === 0 ) {
                $subdomain_index = 0; // 'm' considerato dominio base.
            }
        }
    }

    // Millisecondi: è ciò che specifica Meta e ciò che scrive il Pixel.
    $creation_time = (int) round( microtime( true ) * 1000 );

    return "fb.{$subdomain_index}.{$creation_time}.{$fbclid}";
}

/**
 * Persiste il cookie _fbc (90 giorni), SOLO con consenso marketing.
 *
 * Senza consenso non viene scritto nulla sul browser: il valore `fbc` continua ad
 * arrivare al form perché assets/js/form-fields.js lo ricostruisce dal `fbclid`
 * presente nell'URL, senza toccare cookie o storage. Stessa regola già applicata
 * a `fst_uid` da fst_get_uid().
 *
 * Il cookie NON è httponly: deve restare leggibile dal Pixel e dallo script che
 * compila i campi hidden dei form. $_COOKIE viene aggiornato solo quando il
 * cookie viene davvero inviato, così rispecchia sempre lo stato del browser.
 *
 * @param string $fbc_value Valore _fbc da persistere.
 * @return bool True se il cookie è stato inviato.
 * @since 0.11.0
 */
function fst_persist_fbc_cookie( $fbc_value ) {
    $fbc_value = trim( (string) $fbc_value );
    if ( '' === $fbc_value ) {
        return false;
    }

    // GDPR: nessun cookie senza consenso marketing, in nessun caso.
    if ( ! ati_has_marketing_consent() ) {
        if ( defined( 'WP_DEBUG' ) && WP_DEBUG ) {
            error_log( '[FST] Cookie _fbc NON impostato: consenso marketing assente' );
        }
        return false;
    }

    if ( headers_sent() ) {
        if ( defined( 'WP_DEBUG' ) && WP_DEBUG ) {
            error_log( '[FST] Cookie _fbc non impostato: header gia inviati' );
        }
        return false;
    }

    setcookie( '_fbc', $fbc_value, time() + 7776000, '/', '', false, false ); // 90 giorni.
    $_COOKIE['_fbc'] = $fbc_value;
    if ( defined( 'WP_DEBUG' ) && WP_DEBUG ) {
        error_log( '[FST] Cookie _fbc impostato' );
    }
    return true;
}

/**
 * Cattura il fbclid dall'URL e persiste _fbc PRIMA che la pagina venga generata.
 *
 * Senza questo hook il cookie nasceva solo al ritorno della chiamata AJAX/REST di
 * tracciamento: i campi hidden dei form compilati prima di quel momento restavano
 * senza `fbc`, e il valore poteva differire da quello inviato alla CAPI.
 * Agganciato a `template_redirect`: gli header non sono ancora stati inviati,
 * quindi il cookie è già disponibile al primo byte di HTML.
 *
 * La scrittura avviene solo con consenso marketing (vedi fst_persist_fbc_cookie()).
 * Senza consenso il campo `fbc` del form viene comunque compilato, ricostruito
 * lato client dal `fbclid` dell'URL: nessuno storage coinvolto.
 *
 * @return void
 * @since 0.11.0
 */
function fst_capture_fbclid_from_url() {
    if ( is_admin() || wp_doing_ajax() ) {
        return;
    }
    if ( get_option( 'ati_disable_logged_in', false ) && is_user_logged_in() ) {
        return;
    }
    // Cookie già presente (Pixel o visita precedente): è la fonte di verità.
    if ( isset( $_COOKIE['_fbc'] ) && '' !== trim( (string) $_COOKIE['_fbc'] ) ) {
        return;
    }

    $fbclid = isset( $_GET['fbclid'] ) ? sanitize_text_field( wp_unslash( $_GET['fbclid'] ) ) : ''; // phpcs:ignore WordPress.Security.NonceVerification
    if ( '' === $fbclid ) {
        return;
    }

    fst_persist_fbc_cookie( fst_build_fbc_from_fbclid( $fbclid ) );
}
add_action( 'template_redirect', 'fst_capture_fbclid_from_url' );

/**
 * Genera o recupera pseudonimo utente persistente
 *
 * Crea un identificatore unico per ogni visitatore che persiste tra le sessioni
 * ma rimane anonimo. Utilizza:
 * 
 * - Cookie 'fst_uid' con durata 2 anni
 * - UUID4 generato da WordPress (sicuro e univoco)  
 * - Non traccia dati personali, solo un codice casuale
 * 
 * Questo permette di:
 * - Collegare eventi della stessa persona
 * - Migliorare l'attribuzione Facebook
 * - Rispettare la privacy (nessun dato identificabile)
 * 
 * @return string Pseudonimo utente (es: "a1b2c3d4-e5f6-7890-abcd-ef1234567890")
 * @since 1.1
 */
function fst_get_uid() {
    $cookie = 'fst_uid';
    
    // Se il cookie esiste già, restituisce il valore esistente
    if ( isset( $_COOKIE[ $cookie ] ) ) {
        return sanitize_text_field( $_COOKIE[ $cookie ] );
    }
    
    // Senza consenso marketing non creiamo né persistiamo alcun identificatore (GDPR).
    // tag-inserter.php è caricato prima di server-tracking.php in plugin.php,
    // quindi ati_has_marketing_consent() è sempre disponibile.
    if ( ! ati_has_marketing_consent() ) {
        return '';
    }

    // Genera nuovo UUID4 unico e lo salva nel cookie per 2 anni
    $uid = wp_generate_uuid4();
    setcookie( $cookie, $uid, time() + 63072000, COOKIEPATH, COOKIE_DOMAIN );
    return $uid;
}

/**
 * Nomi evento che il browser può chiedere di inoltrare a Meta via REST.
 * PageView ha il suo endpoint AJAX; Lead dei form con conferma server parte dal server.
 *
 * @return string[]
 * @since 0.16.0
 */
function fst_server_event_names() {
    $names = apply_filters( 'fst_server_event_names', array( 'ButtonClick', 'FormStart', 'Lead', 'deepInterest', 'deepPlus' ) );
    return is_array( $names ) ? array_values( array_filter( $names, 'is_string' ) ) : array();
}

/**
 * event_id generato dal JavaScript del plugin: evt_<millisecondi>_<base36>.
 *
 * @param mixed $id Valore ricevuto.
 * @return bool
 * @since 0.16.0
 */
function fst_valid_event_id( $id ) {
    return is_string( $id ) && 1 === preg_match( '/^evt_\d{10,16}_[a-z0-9]{1,32}$/D', $id );
}

/**
 * La richiesta arriva da una pagina del sito stesso?
 *
 * Blocca gli invii fatti dal browser del visitatore mentre si trova su un ALTRO sito
 * (che userebbe i suoi cookie di consenso e _fbp per iniettare eventi). Senza intestazioni
 * di origine (browser vecchi, client non browser) la richiesta passa: questi controlli
 * filtrano gli abusi via browser, non sostituiscono la lista dei nomi evento.
 *
 * @return bool
 * @since 0.16.0
 */
function fst_same_origin_request() {
    $site = isset( $_SERVER['HTTP_SEC_FETCH_SITE'] ) ? strtolower( trim( (string) $_SERVER['HTTP_SEC_FETCH_SITE'] ) ) : '';
    if ( 'cross-site' === $site ) {
        return false;
    }
    $origin = isset( $_SERVER['HTTP_ORIGIN'] ) ? trim( (string) $_SERVER['HTTP_ORIGIN'] ) : '';
    if ( '' === $origin ) {
        return true;
    }
    $host_of = function ( $url ) {
        $parts = wp_parse_url( $url );
        if ( ! is_array( $parts ) || empty( $parts['host'] ) ) {
            return '';
        }
        return strtolower( $parts['host'] ) . ( isset( $parts['port'] ) ? ':' . (int) $parts['port'] : '' );
    };
    $allowed = array_filter( array(
        isset( $_SERVER['HTTP_HOST'] ) ? strtolower( trim( (string) $_SERVER['HTTP_HOST'] ) ) : '',
        $host_of( home_url( '/' ) ),
        function_exists( 'site_url' ) ? $host_of( site_url( '/' ) ) : '',
    ) );
    return in_array( $host_of( $origin ), $allowed, true );
}

/**
 * IP del visitatore per il matching Meta, anche dietro Cloudflare o un reverse proxy.
 *
 * Le intestazioni dei proxy hanno la precedenza su REMOTE_ADDR (che dietro un proxy è
 * l'IP del proxy) solo se contengono un IP pubblico valido. Un client può falsificarle,
 * ma altererebbe solo i propri eventi: nessun impatto su sicurezza o altri utenti.
 * Personalizzabile con il filtro `fst_client_ip`.
 *
 * @return string
 * @since 0.16.0
 */
function fst_client_ip() {
    $public = FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE;
    $ip     = '';
    foreach ( array( 'HTTP_CF_CONNECTING_IP', 'HTTP_TRUE_CLIENT_IP', 'HTTP_X_REAL_IP', 'HTTP_X_FORWARDED_FOR' ) as $header ) {
        if ( empty( $_SERVER[ $header ] ) ) {
            continue;
        }
        foreach ( explode( ',', (string) $_SERVER[ $header ] ) as $candidate ) {
            $candidate = trim( $candidate );
            if ( false !== filter_var( $candidate, FILTER_VALIDATE_IP, $public ) ) {
                $ip = $candidate;
                break 2;
            }
        }
    }
    if ( '' === $ip ) {
        $remote = isset( $_SERVER['REMOTE_ADDR'] ) ? trim( (string) $_SERVER['REMOTE_ADDR'] ) : '';
        $ip     = false !== filter_var( $remote, FILTER_VALIDATE_IP ) ? $remote : '';
    }
    return (string) apply_filters( 'fst_client_ip', $ip );
}

/**
 * Testo breve ripulito (etichette, titoli) con limite di lunghezza.
 *
 * @param mixed $value Valore.
 * @param int   $max   Caratteri massimi.
 * @return string
 * @since 0.16.0
 */
function fst_short_text( $value, $max ) {
    $text = sanitize_text_field( is_scalar( $value ) ? (string) $value : '' );
    return function_exists( 'mb_substr' ) ? mb_substr( $text, 0, $max ) : substr( $text, 0, $max );
}

/**
 * Email e telefono nel formato richiesto da Meta: SHA-256 dei valori normalizzati.
 *
 * Email: minuscole e senza spazi, solo se valida. Telefono: solo cifre, senza il
 * prefisso internazionale "00" (Meta vuole il prefisso del paese senza zeri iniziali),
 * da 6 a 15 cifre. I valori in chiaro non lasciano mai questa funzione.
 *
 * @param string $email Email in chiaro.
 * @param string $phone Telefono in chiaro.
 * @return array{em?:string,ph?:string}
 * @since 0.16.0
 */
function fst_hashed_contact( $email, $phone ) {
    $out   = array();
    $email = strtolower( trim( (string) $email ) );
    if ( '' !== $email && false !== filter_var( $email, FILTER_VALIDATE_EMAIL ) ) {
        $out['em'] = hash( 'sha256', $email );
    }
    $digits = preg_replace( '/^00/', '', preg_replace( '/\D+/', '', (string) $phone ) );
    if ( strlen( $digits ) >= 6 && strlen( $digits ) <= 15 ) {
        $out['ph'] = hash( 'sha256', $digits );
    }
    return $out;
}

// ========================================
// SEZIONE 4: FUNZIONI DI INVIO DATI
// ========================================

// Codice opaco di Events Manager: ASCII, senza spazi o caratteri di controllo.
function fst_meta_test_code( $value ) {
    return is_string( $value ) && preg_match( '/^[A-Za-z0-9_-]{1,64}$/D', $value ) ? $value : '';
}

/**
 * Invia eventi al webhook n8n con debug dettagliato
 * 
 * n8n è una piattaforma di automazione che può ricevere gli eventi
 * e inoltrarli a Facebook Conversions API, CRM, database, etc.
 * 
 * Processo:
 * 1. Verifica che l'endpoint sia configurato
 * 2. Aggiunge autenticazione (se configurata)
 * 3. Codifica il payload in JSON
 * 4. Invia richiesta POST con timeout 5 secondi
 * 5. Logga tutto in dettaglio per debugging
 * 
 * Configurazione richiesta (nelle impostazioni WordPress):
 * - ati_server_endpoint: URL del webhook n8n
 * - ati_server_auth_key: Nome header autenticazione (opzionale)
 * - ati_server_auth_value: Valore header autenticazione (opzionale)
 * - ati_meta_dataset_id: Pixel/Dataset ID Meta incluso nel payload (opzionale,
 *   fallback su ati_fb_pixel_id)
 * - ati_meta_capi_token: Access token Meta CAPI incluso nel payload (opzionale)
 *
 * @param array $payload Dati evento formattati per Facebook API
 * @return string Esito: off (endpoint assente), no_consent, invalid_test_code,
 *                transport_error, http_error, meta_error, relay_ack_only, meta_receipt, meta_zero.
 * @since 1.1
 */
function fst_send_to_n8n( array $payload ) {
    // STEP 1: Verifica che l'endpoint n8n sia configurato
    $endpoint = trim( get_option( 'ati_server_endpoint', '' ) );
    if ( ! $endpoint ) {
        return 'off';
    }
    if ( ! ati_has_marketing_consent() ) {
        return 'no_consent';
    }

    $test = '1' === get_option( 'ati_meta_test_mode' );
    $event = $payload['data'][0]['event_name'] ?? '';
    // Mai registrare nomi evento arbitrari: solo quelli che il plugin genera.
    $event = in_array( $event, array_merge( [ 'PageView' ], fst_server_event_names() ), true ) ? $event : 'custom';
    if ( $test ) {
        $test_code = fst_meta_test_code( get_option( 'ati_meta_test_event_code', '' ) );
        if ( '' === $test_code ) {
            fst_log_meta_relay( $event, $test, 'invalid_test_code' );
            return 'invalid_test_code'; // Non ripiegare su un invio di produzione.
        }
        $payload['test_event_code'] = $test_code;
    }

    // STEP 1b: Credenziali Meta CAPI opzionali. Se configurate viaggiano nel
    // payload (accanto a "data", stesso formato del body della Graph API):
    // il workflow n8n le legge dalla richiesta invece di tenerle hardcodate.
    $dataset_id = trim( (string) get_option( 'ati_meta_dataset_id', '' ) );
    if ( '' === $dataset_id ) {
        $dataset_id = trim( (string) get_option( 'ati_fb_pixel_id', '' ) ); // Fallback: pixel client-side.
    }
    $capi_token = trim( (string) get_option( 'ati_meta_capi_token', '' ) );
    if ( '' !== $dataset_id ) {
        $payload['pixel_id'] = $dataset_id;
    }
    if ( '' !== $capi_token ) {
        $payload['access_token'] = $capi_token;
    }

    // STEP 2: Configura autenticazione (se necessaria)
    $auth_key = trim( get_option( 'ati_server_auth_key', '' ) );   // Nome header (es: "X-API-Key")
    $auth_val = trim( get_option( 'ati_server_auth_value', '' ) ); // Valore header (es: "abc123")
    $headers  = [ 'Content-Type' => 'application/json' ];
    
    // Aggiunge header di autenticazione se configurato
    if ( $auth_key && $auth_val ) {
        $headers[ $auth_key ] = $auth_val;
    }
    
    // STEP 3: Codifica il payload in JSON
    $body = wp_json_encode( $payload );
    
    // STEP 5: Invia richiesta POST al webhook n8n
    $response = wp_remote_post( $endpoint, [
        'headers' => $headers,
        'body'    => $body,
        'timeout' => 5,
        'limit_response_size' => 16384,
    ] );
    
    if ( is_wp_error( $response ) ) {
        fst_log_meta_relay( $event, $test, 'transport_error' );
        return 'transport_error';
    }
    $http = (int) wp_remote_retrieve_response_code( $response );
    $body = json_decode( wp_remote_retrieve_body( $response ), true );
    $count = $body['events_received'] ?? null;
    if ( isset( $body['error'] ) ) {
        $status = 'meta_error';
    } elseif ( $http < 200 || $http >= 300 ) {
        $status = 'http_error';
    } elseif ( ! is_int( $count ) || $count < 0 ) {
        $status = 'relay_ack_only';
    } else {
        $status = $count > 0 ? 'meta_receipt' : 'meta_zero';
    }
    fst_log_meta_relay( $event, $test, $status, $http, is_int( $count ) && $count >= 0 ? $count : null );
    return $status;
}

function fst_log_meta_relay( $event, $test, $status, $http = 0, $count = null ) {
    $line = gmdate( 'Y-m-d H:i:s' ) . ' UTC | ' . ( $test ? 'test' : 'live' ) . " | $event | $status";
    if ( $http ) { $line .= " | HTTP $http"; }
    if ( null !== $count ) { $line .= " | events_received=$count"; }
    // ponytail: storico diagnostico best effort; non è un audit atomico tra richieste concorrenti.
    $log = (array) get_option( 'ati_meta_relay_log', [] );
    array_unshift( $log, $line );
    update_option( 'ati_meta_relay_log', array_slice( $log, 0, 20 ), false );
}

/**
 * Invia eventi a Google Analytics 4 via Measurement Protocol
 * 
 * Questa funzione è opzionale e invia gli stessi eventi anche a GA4
 * oltre che a Facebook. Utilizza il Measurement Protocol di GA4 che
 * permette di inviare eventi direttamente dal server.
 * 
 * Vantaggi del server-side GA4:
 * - Eventi non bloccabili da adblocker
 * - Maggiore precisione dei dati
 * - Supporta eventi offline/delayed
 * 
 * Configurazione richiesta:
 * - ati_ga4_id: ID Google Analytics (es: "G-XXXXXXXXXX")
 * - ati_ga4_api_secret: Secret per Measurement Protocol
 * - ati_enable_ga4_server: deve essere "1" per abilitare
 * 
 * NOTA (server-side first): questa funzione è il percorso GA4 LEGACY, usato solo
 * per il PageView server-side avanzato e per gli eventi non-lead quando il vecchio
 * invio è attivo. Le conversioni confermate (generate_lead) passano invece dalla
 * nuova pipeline (ati_track_confirmed_event -> coda -> ATI_GA4_Adapter).
 *
 * Il client_id/session_id sono quelli REALI del Google Tag (cookie _ga/_ga_*),
 * NON viene più generato un UUID casuale per richiesta. Include ora anche
 * timestamp_micros, session_id ed engagement_time_msec.
 *
 * @param string $eventName Nome evento GA4 (es: "page_view", "button_click")
 * @param array  $params    Parametri personalizzati dell'evento
 * @param string $page_url  URL pagina sorgente (opzionale)
 * @return void
 * @since 1.1
 */
function fst_send_to_ga4( string $eventName, array $params = [], string $page_url = '' ) {
    // Richiede il sottosistema GA4 (centralizza config, endpoint, client context).
    if ( ! class_exists( 'ATI_GA4_Config' ) || ! class_exists( 'ATI_GA4_Adapter' ) ) {
        return;
    }
    if ( ! ATI_GA4_Config::is_ready() ) {
        return; // Measurement ID + API secret non configurati.
    }

    // client_id/session_id reali dal Google Tag (cookie first-party). Nessun UUID casuale.
    $ctx = ATI_GA4_Client_Context::from_cookies();
    if ( '' === $ctx['client_id'] ) {
        // Attribuzione degradata esplicita: senza client_id reale non si inventa un ID.
        if ( defined( 'WP_DEBUG' ) && WP_DEBUG ) {
            error_log( '[FST] GA4 legacy: client_id reale assente, evento non inviato (' . sanitize_key( $eventName ) . ')' );
        }
        return;
    }

    $event = ATI_Event::from_array( array(
        'event_name'           => $eventName,
        'event_timestamp_micros' => (int) round( microtime( true ) * 1000000 ),
        'client_id'            => $ctx['client_id'],
        'session_id'           => $ctx['session_id'],
        'engagement_time_msec' => 1,
        'page_location'        => $page_url,
        'source'               => 'server_pageview',
        'params'               => $params,
    ) );

    if ( defined( 'WP_DEBUG' ) && WP_DEBUG ) {
        error_log( '[FST] GA4 legacy invio: ' . sanitize_key( $eventName ) );
    }

    ATI_GA4_Adapter::send( $event );
}
?>