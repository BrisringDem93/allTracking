<?php
/**
 * Genera gli script inline del tracciamento (fst_inline_tracking_js) come li riceve il
 * browser, per i test di comportamento in tests/tracking-inline-tests.js.
 *
 * Uso: php tests/render-inline-js.php <gtm 0|1> <providers 0|1> <debug 0|1>
 * Stampa un array JSON con il contenuto dei tag <script>.
 *
 * Stub minimi, indipendenti da wp-stubs.php (che definisce già la funzione di consenso
 * dichiarata da tag-inserter.php).
 *
 * @package QuickTrackingIntegration\Tests
 */

if ( PHP_SAPI !== 'cli' ) {
	exit;
}
$gtm       = ( $argv[1] ?? '0' ) === '1';
$providers = ( $argv[2] ?? '1' ) === '1';
define( 'ABSPATH', __DIR__ . '/' );
define( 'WP_DEBUG', ( $argv[3] ?? '0' ) === '1' );
define( 'DAY_IN_SECONDS', 86400 );

$GLOBALS['__opts'] = array(
	'ati_enable_gtm'               => $gtm,
	'ati_ga4_custom_success_event' => 'myFormSuccess',
);
function get_option( $k, $d = false ) { return array_key_exists( $k, $GLOBALS['__opts'] ) ? $GLOBALS['__opts'][ $k ] : $d; }
function add_action() {}
function add_filter() {}
function apply_filters( $t, $v ) { return $v; }
function esc_js( $s ) { return addslashes( (string) $s ); }
function esc_attr( $s ) { return htmlspecialchars( (string) $s, ENT_QUOTES ); }
function esc_url( $s ) { return (string) $s; }
function esc_url_raw( $s ) { return (string) $s; }
function admin_url( $p = '' ) { return 'https://example.com/wp-admin/' . $p; }
function home_url( $p = '' ) { return 'https://example.com' . $p; }
function wp_create_nonce( $a ) { return 'nonce'; }
function plugin_dir_url( $f ) { return 'https://example.com/wp-content/plugins/quick-tracking/includes/'; }
function wp_json_encode( $d ) { return json_encode( $d ); }
function is_user_logged_in() { return false; }
function sanitize_text_field( $s ) { return trim( strip_tags( (string) $s ) ); }
function wp_unslash( $s ) { return $s; }

if ( $providers ) {
	define( 'FLUENTFORM_VERSION', 'test' );
	define( 'ELEMENTOR_PRO_VERSION', 'test' );
	define( 'WPCF7_VERSION', 'test' );
}

require dirname( __DIR__ ) . '/includes/tag-inserter.php';
require dirname( __DIR__ ) . '/includes/server-tracking.php';
require dirname( __DIR__ ) . '/includes/meta-confirmed-lead.php';

ob_start();
fst_inline_tracking_js();
preg_match_all( '#<script[^>]*>(.*?)</script>#s', ob_get_clean(), $m );
echo json_encode( $m[1] );
