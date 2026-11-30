<?php
// php tests/meta-relay-tests.php — nessuna rete, né WordPress né Meta reali.
if ( PHP_SAPI !== 'cli' ) { exit; }
require __DIR__ . '/wp-stubs.php';
require dirname( __DIR__ ) . '/includes/server-tracking.php';
require dirname( __DIR__ ) . '/includes/settings-page.php';

function check( $ok, $msg ) { if ( ! $ok ) { throw new RuntimeException( $msg ); } }
function wp_remote_post( $url, $args ) {
    check( $url === 'https://relay.invalid/private', 'Unexpected destination' );
    $GLOBALS['posts'][] = json_decode( $args['body'], true );
    return $GLOBALS['reply'];
}
class WP_Error { function get_error_message() { return 'private transport detail'; } }
function is_wp_error( $r ) { return $r instanceof WP_Error; }
function wp_remote_retrieve_response_code( $r ) { return $r[0]; }
function wp_remote_retrieve_body( $r ) { return $r[1]; }
class WP_REST_Request { function get_param( $key ) { return $_POST[ $key ] ?? ''; } }
function rest_ensure_response( $r ) { return $r; }
function wp_die( $msg ) { throw new RuntimeException( $msg ); }
function wp_send_json( $data, $code = null ) { throw new RuntimeException( json_encode( $data ) ); }
function latest() {
    $row = get_option( 'ati_meta_relay_log', [] )[0] ?? '';
    check( ! preg_match( '/private|TEST12345|TEST999|' . hash( 'sha256', 'private@example.invalid' ) . '/', $row ), 'Sensitive log data' );
    return $row;
}

$posts = [];
$reply = [ 200, '{"events_received":1,"messages":["private response detail"]}' ];
update_option( 'ati_server_endpoint', 'https://relay.invalid/private' );
update_option( 'ati_meta_capi_token', 'private-token' );
update_option( 'ati_meta_test_mode', '1' );
update_option( 'ati_meta_test_event_code', 'TEST12345' );
$GLOBALS['__ati_marketing_consent'] = true;
$_COOKIE['fst_uid'] = 'private-cookie';
$_POST = [ 'event_id' => 'evt_1735939200000_private1', 'test_event_code' => 'TEST999', 'eventID' => 'evt_1735939200000_private1', 'type' => 'Lead', 'email' => 'private@example.invalid' ];
try { fst_ajax_pageview_handler(); } catch ( RuntimeException $e ) { check( json_decode( $e->getMessage(), true ) === [ 'event_id' => 'evt_1735939200000_private1', 'retry' => false ], 'Unexpected AJAX exit' ); }
check( count( $posts ) === 1 && ( $posts[0]['test_event_code'] ?? '' ) === 'TEST12345', 'Missing server-configured top-level test_event_code' );
check( $posts[0]['data'][0]['event_name'] === 'PageView' && $posts[0]['data'][0]['event_id'] === 'evt_1735939200000_private1', 'PageView identity changed' );
check( ! isset( $posts[0]['data'][0]['test_event_code'] ) && strpos( latest(), 'meta_receipt' ) !== false, 'Missing receipt or misplaced code' );
echo 'Intercepted JSON: ', json_encode( [ 'test_event_code' => $posts[0]['test_event_code'], 'event_name' => $posts[0]['data'][0]['event_name'] ] ), "\n", latest(), "\n";
foreach ( [ '', 'bad code', ['TEST12345'] ] as $invalid ) {
    update_option( 'ati_meta_test_event_code', $invalid );
    fst_rest_event_handler( new WP_REST_Request() );
    check( count( $posts ) === 1 && strpos( latest(), 'invalid_test_code' ) !== false, 'Invalid test mode sent an event' );
}
update_option( 'ati_meta_test_event_code', 'TEST12345' );
update_option( 'ati_meta_test_mode', '0' );
foreach ( [
    [ [202, '{"ok":true}'], 'relay_ack_only' ], [ [200, 'non-json'], 'relay_ack_only' ],
    [ [200, '{"events_received":0}'], 'meta_zero' ], [ [200, '{"events_received":"1"}'], 'relay_ack_only' ],
    [ [400, '{"events_received":1}'], 'http_error' ], [ [200, '{"events_received":1,"error":{"code":190,"message":"private error"}}'], 'meta_error' ],
    [ new WP_Error(), 'transport_error' ],
] as [ $reply, $expected ] ) {
    $before = count( $posts );
    fst_rest_event_handler( new WP_REST_Request() );
    $last = end( $posts );
    check( count( $posts ) === $before + 1 && $last['data'][0]['event_name'] === 'Lead' && ! isset( $last['test_event_code'] ), 'Production relay contract' );
    check( strpos( latest(), $expected ) !== false, $expected );
    echo latest(), "\n";
}
$before = count( $posts );
$GLOBALS['__ati_marketing_consent'] = false;
fst_rest_event_handler( new WP_REST_Request() );
check( count( $posts ) === $before, 'Relay without marketing consent' );
$GLOBALS['__ati_marketing_consent'] = true;
update_option( 'ati_disable_logged_in', '1' );
$GLOBALS['__ati_logged_in'] = true;
fst_rest_event_handler( new WP_REST_Request() );
check( count( $posts ) === $before, 'Logged-in exclusion bypassed' );
$GLOBALS['__ati_logged_in'] = false;
update_option( 'ati_server_endpoint', '' );
fst_rest_event_handler( new WP_REST_Request() );
check( count( $posts ) === $before, 'Missing endpoint should do nothing' );
update_option( 'ati_server_endpoint', 'https://relay.invalid/private' );
$_POST['type'] = 'private-event-name';
$rejected = fst_rest_event_handler( new WP_REST_Request() );
check( count( $posts ) === $before && 'error' === $rejected['status'], 'Unknown event type relayed' );
$_POST['type'] = 'deepPlus';
$reply = [ 200, '{"events_received":1}' ];
for ( $i = 0; $i < 21; $i++ ) { fst_rest_event_handler( new WP_REST_Request() ); }
$log = get_option( 'ati_meta_relay_log' );
check( count( $log ) === 20 && strpos( latest(), '| deepPlus |' ) !== false, 'Unbounded log or event name not logged' );
// Lo stesso dispatcher che protegge le impostazioni deve proteggere lo storico.
function current_user_can( $cap ) { return 'manage_options' === $cap && $GLOBALS['operator']; }
function __( $s ) { return $s; }
function esc_html( $s ) { return htmlspecialchars( $s, ENT_QUOTES ); }
function esc_html_e( $s ) { echo esc_html( $s ); }
function admin_url( $s ) { return home_url( '/wp-admin/' . $s ); }
function esc_url( $s ) { return esc_attr( $s ); }
function checked( $a, $b ) { if ( $a === $b ) { echo 'checked'; } }
function settings_fields( $group ) { check( 'ati_server_settings' === $group, 'Wrong settings group' ); }
function submit_button() {}
$_GET['tab'] = 'server';
foreach ( [ false, true ] as $operator ) {
    ob_start(); ati_settings_page(); $html = ob_get_clean();
    check( $operator ? strpos( $html, esc_html( latest() ) ) !== false : '' === $html, 'Operator log visibility' );
}
echo "PASS: test/live wire bodies, negative gates, receipt classification, bounded redacted log\n";
