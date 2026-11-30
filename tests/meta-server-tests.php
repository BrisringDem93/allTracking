<?php
/**
 * Test degli eventi Meta lato server (0.16.0): validazione delle richieste pubbliche,
 * IP dietro proxy, hash dei contatti, PageView rimandato dopo il consenso e Lead
 * confermato dal server per Fluent Forms, Elementor Pro e Contact Form 7.
 *
 * Esegui: php tests/meta-server-tests.php — nessuna rete, né WordPress né Meta reali.
 *
 * @package QuickTrackingIntegration\Tests
 */

if ( PHP_SAPI !== 'cli' ) {
	exit;
}
require __DIR__ . '/wp-stubs.php';

// Provider form presenti in questo "sito": Fluent Forms e CF7, Elementor Pro no.
define( 'FLUENTFORM_VERSION', 'test' );
define( 'WPCF7_VERSION', 'test' );

$GLOBALS['__transients'] = array();
function get_transient( $k ) { return $GLOBALS['__transients'][ $k ] ?? false; }
function set_transient( $k, $v, $ttl = 0 ) { $GLOBALS['__transients'][ $k ] = $v; return true; }
$GLOBALS['__posts'] = array();
function wp_remote_post( $url, $args ) {
	$GLOBALS['__posts'][] = array( 'url' => $url, 'raw' => $args['body'], 'body' => json_decode( $args['body'], true ) );
	return array( 200, '{"events_received":1}' );
}
function is_wp_error( $r ) { return false; }
function wp_remote_retrieve_response_code( $r ) { return $r[0]; }
function wp_remote_retrieve_body( $r ) { return $r[1]; }
function rest_ensure_response( $r ) { return $r; }
function wp_send_json( $data, $code = null ) { throw new RuntimeException( json_encode( array( 'code' => $code, 'data' => $data ) ) ); }
function site_url( $p = '' ) { return 'https://example.com' . $p; }
class WP_REST_Request {
	private $p;
	function __construct( array $p ) { $this->p = $p; }
	function get_param( $k ) { return $this->p[ $k ] ?? null; }
}

require dirname( __DIR__ ) . '/includes/server-tracking.php';
require dirname( __DIR__ ) . '/includes/meta-confirmed-lead.php';

$pass = 0;
$fail = 0;
function ok( $cond, $msg ) {
	global $pass, $fail;
	if ( $cond ) { $pass++; echo "  PASS  $msg\n"; } else { $fail++; echo "  FAIL  $msg\n"; }
}
function section( $t ) { echo "\n== $t ==\n"; }
function reset_request( array $server = array() ) {
	$_SERVER = array_merge( array( 'HTTP_HOST' => 'example.com', 'REMOTE_ADDR' => '203.0.113.7', 'HTTP_USER_AGENT' => 'UA' ), $server );
	$_POST   = array();
}
function ajax_pageview( array $post ) {
	$_POST = $post;
	try { fst_ajax_pageview_handler(); } catch ( RuntimeException $e ) { return json_decode( $e->getMessage(), true ); }
	return null;
}
function posts() { return $GLOBALS['__posts']; }
function last_event() { $p = end( $GLOBALS['__posts'] ); return $p ? $p['body']['data'][0] : null; }

$ID  = 'evt_1735939200000_abc123def';
$ID2 = 'evt_1735939200001_zz9';
update_option( 'ati_server_endpoint', 'https://relay.invalid/hook' );
$_COOKIE = array( 'fst_uid' => 'uid-1', '_fbp' => 'fb.1.1.1', '_fbc' => 'fb.1.1.CLICK' );

section( 'event_id generati dal plugin' );
ok( fst_valid_event_id( $ID ), 'formato del plugin accettato' );
foreach ( array( '', 'private-event-id', 'evt_123_abc', 'evt_1735939200000_', 'evt_1735939200000_ABC', 'evt_1735939200000_a b', array( $ID ), "$ID\n" ) as $bad ) {
	ok( ! fst_valid_event_id( $bad ), 'rifiutato: ' . json_encode( $bad ) );
}

section( 'Origine della richiesta' );
reset_request();
ok( fst_same_origin_request(), 'senza intestazioni di origine: ammessa' );
reset_request( array( 'HTTP_ORIGIN' => 'https://example.com', 'HTTP_SEC_FETCH_SITE' => 'same-origin' ) );
ok( fst_same_origin_request(), 'stessa origine: ammessa' );
reset_request( array( 'HTTP_ORIGIN' => 'https://evil.test' ) );
ok( ! fst_same_origin_request(), 'Origin di un altro sito: rifiutata' );
reset_request( array( 'HTTP_SEC_FETCH_SITE' => 'cross-site' ) );
ok( ! fst_same_origin_request(), 'Sec-Fetch-Site cross-site: rifiutata' );
reset_request( array( 'HTTP_HOST' => 'www.example.com', 'HTTP_ORIGIN' => 'https://example.com', 'HTTP_SEC_FETCH_SITE' => 'same-site' ) );
ok( fst_same_origin_request(), 'host di home_url() (sottodominio diverso dalla richiesta): ammessa' );
reset_request( array( 'HTTP_HOST' => 'example.com:8443', 'HTTP_ORIGIN' => 'https://example.com:8443' ) );
ok( fst_same_origin_request(), 'porta inclusa nel confronto' );
reset_request( array( 'HTTP_ORIGIN' => 'null' ) );
ok( ! fst_same_origin_request(), 'Origin "null" (iframe sandbox, file://): rifiutata' );

section( 'IP del visitatore dietro proxy' );
reset_request();
ok( '203.0.113.7' === fst_client_ip(), 'senza proxy: REMOTE_ADDR' );
reset_request( array( 'REMOTE_ADDR' => '172.70.1.1', 'HTTP_CF_CONNECTING_IP' => '198.51.100.20' ) );
ok( '198.51.100.20' === fst_client_ip(), 'Cloudflare: CF-Connecting-IP' );
reset_request( array( 'REMOTE_ADDR' => '10.0.0.2', 'HTTP_X_FORWARDED_FOR' => '10.1.1.1, 198.51.100.30, 172.16.0.1' ) );
ok( '198.51.100.30' === fst_client_ip(), 'X-Forwarded-For: primo IP pubblico' );
reset_request( array( 'HTTP_X_FORWARDED_FOR' => '192.168.1.5', 'HTTP_X_REAL_IP' => 'not-an-ip' ) );
ok( '203.0.113.7' === fst_client_ip(), 'intestazioni private o non valide: REMOTE_ADDR' );
reset_request( array( 'HTTP_X_REAL_IP' => '2001:db8::1', 'HTTP_TRUE_CLIENT_IP' => '2606:4700::6810:84e5' ) );
ok( '2606:4700::6810:84e5' === fst_client_ip(), 'IPv6 pubblico (True-Client-IP prima di X-Real-IP)' );
reset_request( array( 'REMOTE_ADDR' => 'garbage' ) );
ok( '' === fst_client_ip(), 'REMOTE_ADDR non valido: vuoto' );

section( 'Hash dei contatti (formato Meta)' );
$h = fst_hashed_contact( '  Mario.Rossi@Example.IT ', '+39 333 123 4567' );
ok( hash( 'sha256', 'mario.rossi@example.it' ) === $h['em'], 'email: minuscole, senza spazi' );
ok( hash( 'sha256', '393331234567' ) === $h['ph'], 'telefono: solo cifre con prefisso paese' );
ok( hash( 'sha256', '393331234567' ) === fst_hashed_contact( '', '0039 333 1234567' )['ph'], 'prefisso 00 rimosso' );
ok( array() === fst_hashed_contact( 'non-una-email', '12345' ), 'email non valida e telefono troppo corto: omessi' );

section( 'REST /fst/v1/event: solo eventi del plugin' );
$GLOBALS['__ati_marketing_consent'] = true;
reset_request( array( 'HTTP_ORIGIN' => 'https://example.com' ) );
$base = array( 'type' => 'ButtonClick', 'label' => 'CTA', 'page' => 'https://example.com/p', 'eventID' => $ID );
$n = count( posts() );
foreach ( array( 'Purchase', 'FormSubmit', 'PageView', '' ) as $type ) {
	$r = fst_rest_event_handler( new WP_REST_Request( array_merge( $base, array( 'type' => $type ) ) ) );
	ok( 'error' === $r['status'] && count( posts() ) === $n, "evento \"$type\" rifiutato e non inoltrato" );
}
$r = fst_rest_event_handler( new WP_REST_Request( array_merge( $base, array( 'eventID' => 'fake' ) ) ) );
ok( 'error' === $r['status'] && count( posts() ) === $n, 'event_id non valido rifiutato' );
reset_request( array( 'HTTP_ORIGIN' => 'https://evil.test' ) );
$r = fst_rest_event_handler( new WP_REST_Request( $base ) );
ok( 'error' === $r['status'] && count( posts() ) === $n, 'richiesta da un altro sito rifiutata' );
reset_request( array( 'HTTP_ORIGIN' => 'https://example.com' ) );
foreach ( fst_server_event_names() as $type ) {
	$r = fst_rest_event_handler( new WP_REST_Request( array_merge( $base, array( 'type' => $type ) ) ) );
	ok( 'ok' === $r['status'] && last_event()['event_name'] === $type, "evento \"$type\" inoltrato" );
}
$r = fst_rest_event_handler( new WP_REST_Request( array_merge( $base, array( 'type' => 'Lead', 'label' => str_repeat( 'x', 300 ), 'email' => 'A@B.it', 'phone' => '+39 333 1234567' ) ) ) );
$raw = end( $GLOBALS['__posts'] )['raw'];
ok( last_event()['user_data']['em'] === hash( 'sha256', 'a@b.it' ) && last_event()['user_data']['ph'] === hash( 'sha256', '393331234567' ), 'Lead: email e telefono hashati' );
ok( false === stripos( $raw, 'a@b.it' ) && false === strpos( $raw, '3331234567' ), 'Lead: nessun contatto in chiaro verso n8n' );
ok( 100 === strlen( last_event()['custom_data']['label'] ), 'etichetta limitata a 100 caratteri' );

section( 'PageView: rimandato solo se il consenso mancava' );
reset_request( array( 'HTTP_ORIGIN' => 'https://example.com' ) );
$n = count( posts() );
$GLOBALS['__ati_marketing_consent'] = false;
$r = ajax_pageview( array( 'event_id' => $ID, 'page_url' => 'https://example.com/landing' ) );
ok( true === $r['data']['retry'] && count( posts() ) === $n, 'senza consenso: non inoltrato, retry=true' );
$GLOBALS['__ati_marketing_consent'] = true;
$r = ajax_pageview( array( 'event_id' => $ID, 'page_url' => 'https://example.com/landing', 'retry' => '1' ) );
ok( false === $r['data']['retry'] && count( posts() ) === $n + 1 && last_event()['event_id'] === $ID, 'dopo il consenso: inoltrato con lo stesso event_id, retry=false' );
ok( array( 'event_id', 'retry' ) === array_keys( $r['data'] ), 'risposta pubblica senza dettagli del relay' );
update_option( 'ati_server_endpoint', '' );
$r = ajax_pageview( array( 'event_id' => $ID ) );
ok( false === $r['data']['retry'], 'relay spento: nessun nuovo tentativo' );
update_option( 'ati_server_endpoint', 'https://relay.invalid/hook' );
$r = ajax_pageview( array( 'event_id' => 'private-event-id' ) );
ok( 400 === $r['code'] && count( posts() ) === $n + 1, 'event_id non valido: 400, nessun invio' );
reset_request( array( 'HTTP_SEC_FETCH_SITE' => 'cross-site' ) );
$r = ajax_pageview( array( 'event_id' => $ID ) );
ok( 400 === $r['code'] && count( posts() ) === $n + 1, 'da un altro sito: 400, nessun invio' );

section( 'Contatti dai campi del form' );
$c = fst_extract_contact( array( 'nome' => 'Mario', 'email' => 'Mario@Example.it', 'phone' => '+39 333 1234567' ) );
ok( 'mario@example.it' === $c['email'] && '+39 333 1234567' === $c['phone'], 'per nome del campo (email, phone)' );
$c = fst_extract_contact( array( 'field_a' => 'x@y.it', 'field_b' => '3331234567' ), array( 'tel' => array( '3331234567' ) ) );
ok( 'x@y.it' === $c['email'] && '3331234567' === $c['phone'], 'per tipo del campo (Elementor/CF7) e email trovata nei valori' );
$c = fst_extract_contact( array( 'hotel' => '3331234567', 'your-tel' => '0039 06 1234567', 'names' => array( 'first' => 'M' ) ) );
ok( '0039 06 1234567' === $c['phone'], '"hotel" non è un telefono, "your-tel" sì; campi annidati ignorati' );
ok( array( 'email' => '', 'phone' => '' ) === fst_extract_contact( array( 'messaggio' => 'ciao' ) ), 'nessun contatto: vuoti' );

section( 'Lead confermato dal server' );
reset_request( array( 'HTTP_REFERER' => 'https://example.com/contatti?fbclid=CLICK123' ) );
$GLOBALS['__ati_marketing_consent'] = true;
$n = count( posts() );
ok( array( 'fluentform', 'cf7' ) === fst_meta_lead_providers(), 'provider attivi: solo quelli installati' );
ok( 'provider_off' === fst_queue_confirmed_lead( 'elementor', $ID, 'f', array() ), 'Elementor Pro assente: nessun invio' );
ok( 'missing_event_id' === fst_queue_confirmed_lead( 'fluentform', '', 'f', array() ), 'senza event_id dal browser: nessun invio (il Lead segue il percorso browser)' );
ok( 'missing_event_id' === fst_queue_confirmed_lead( 'fluentform', 'forged', 'f', array() ), 'event_id non valido: nessun invio' );
update_option( 'ati_disable_logged_in', '1' );
$GLOBALS['__ati_logged_in'] = true;
ok( 'logged_in' === fst_queue_confirmed_lead( 'fluentform', $ID, 'f', array() ), 'utente loggato escluso' );
$GLOBALS['__ati_logged_in'] = false;
$GLOBALS['__ati_marketing_consent'] = false;
ok( 'no_consent' === fst_queue_confirmed_lead( 'fluentform', 'evt_1735939200002_nc', 'f', array() ), 'senza consenso marketing: nessun invio' );
$GLOBALS['__ati_marketing_consent'] = true;
fst_flush_deferred_relay();
ok( count( posts() ) === $n, 'nulla accodato dai casi negativi' );

// Fluent Forms: event_id nei dati della submission.
fst_meta_fluent_lead( 41, array( 'fst_lead_event_id' => $ID, 'email' => 'Lead@Example.it', 'phone' => '+39 333 7654321' ), (object) array( 'id' => 3 ) );
fst_meta_fluent_lead( 41, array( 'fst_lead_event_id' => $ID, 'email' => 'Lead@Example.it' ), (object) array( 'id' => 3 ) ); // hook doppio
ok( count( posts() ) === $n, 'nessun invio prima della fine della richiesta' );
fst_flush_deferred_relay();
ok( count( posts() ) === $n + 1, 'Fluent: un solo Lead anche con l\'hook emesso due volte' );
$e = last_event();
ok( 'Lead' === $e['event_name'] && $ID === $e['event_id'], 'Fluent: Lead con l\'event_id del browser (deduplica con il Pixel)' );
ok( hash( 'sha256', 'lead@example.it' ) === $e['user_data']['em'] && hash( 'sha256', '393337654321' ) === $e['user_data']['ph'], 'Fluent: contatti hashati' );
ok( 'fluentform' === $e['custom_data']['confirmed_by'] && 'fluentform_3' === $e['custom_data']['label'], 'Fluent: provider ed etichetta' );
ok( 'https://example.com/contatti?fbclid=CLICK123' === $e['event_source_url'] && 'CLICK123' === $e['custom_data']['fbclid'], 'pagina del form e fbclid dal referer' );
ok( 'uid-1' === $e['user_data']['external_id'] && '203.0.113.7' === $e['user_data']['client_ip_address'] && 'fb.1.1.CLICK' === $e['user_data']['fbc'], 'user_data completo (external_id, IP, fbc)' );
ok( false === stripos( end( $GLOBALS['__posts'] )['raw'], 'lead@example.it' ), 'nessuna email in chiaro verso n8n' );

// Stesso event_id in una richiesta successiva (transient).
fst_meta_fluent_lead( 42, array( 'fst_lead_event_id' => $ID ), null );
fst_flush_deferred_relay();
ok( count( posts() ) === $n + 1, 'stesso event_id in un\'altra richiesta: scartato' );

// Fluent: event_id solo nel campo serializzato `data` della richiesta AJAX.
$_POST['data'] = 'email=f%40g.it&fst_lead_event_id=' . $ID2;
fst_meta_fluent_lead( 43, array( 'email' => 'f@g.it' ), (object) array( 'id' => 3 ) );
fst_flush_deferred_relay();
ok( count( posts() ) === $n + 2 && $ID2 === last_event()['event_id'], 'Fluent: event_id letto anche da $_POST[data]' );

// Contact Form 7: event_id in $_POST, contatti dai tag email/tel.
class WPCF7_Submission {
	static function get_instance() { return new self(); }
	function get_posted_data() { return array( 'your-name' => 'Ada', 'campo-1' => 'cf7@example.it', 'campo-2' => '06 1234567' ); }
}
$form = new class() {
	function id() { return 77; }
	function scan_form_tags() { return array( (object) array( 'basetype' => 'email', 'name' => 'campo-1' ), (object) array( 'basetype' => 'tel', 'name' => 'campo-2' ) ); }
};
$_POST = array( 'fst_lead_event_id' => 'evt_1735939200003_cf7' );
fst_meta_cf7_lead( $form );
fst_flush_deferred_relay();
$e = last_event();
ok( count( posts() ) === $n + 3 && 'evt_1735939200003_cf7' === $e['event_id'] && 'wpcf7_77' === $e['custom_data']['label'], 'CF7: Lead con event_id ed etichetta' );
ok( hash( 'sha256', 'cf7@example.it' ) === $e['user_data']['em'] && hash( 'sha256', '061234567' ) === $e['user_data']['ph'], 'CF7: contatti dai tag email/tel' );
$_POST = array();
fst_meta_cf7_lead( $form );
fst_flush_deferred_relay();
ok( count( posts() ) === $n + 3, 'CF7 senza event_id (pagina in cache col JS precedente): nessun Lead server' );

// Elementor Pro non installato: l'hook non invia nulla.
$_POST = array( 'fst_lead_event_id' => 'evt_1735939200004_el' );
$record = new class() {
	function get( $k ) { return array( 'email' => array( 'type' => 'email', 'value' => 'el@example.it' ) ); }
	function get_form_settings( $k ) { return 'Contatti'; }
};
fst_meta_elementor_lead( $record );
fst_flush_deferred_relay();
ok( count( posts() ) === $n + 3, 'Elementor Pro non attivo: nessun invio' );

echo "\n---------------------------------------\n";
echo "RISULTATO: $pass PASS / $fail FAIL\n";
exit( $fail ? 1 : 0 );
