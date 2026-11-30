<?php
/**
 * Lead Meta confermato dal server (Conversions API via n8n).
 *
 * Per i form plugin con un hook PHP eseguito DOPO il salvataggio reale (Fluent Forms,
 * Elementor Pro, Contact Form 7) il Lead non lo decide più il browser: lo invia il
 * server dall'hook del provider, quindi un invio fallito (validazione, errore) non
 * produce mai un Lead.
 *
 * Deduplica con il Pixel: al submit il JavaScript del plugin genera l'event_id e lo
 * scrive nel campo nascosto `fst_lead_event_id`, che viaggia con la submission. Il
 * server usa quell'ID per la Conversions API; il browser, all'evento di successo del
 * provider, invia SOLO il Pixel `Lead` con lo stesso ID e non chiama l'endpoint REST.
 *
 * Senza un event_id valido (pagina in cache con il JavaScript precedente, JS assente)
 * il server NON invia: in quel caso il Lead segue il percorso browser → REST. Così uno
 * stesso invio non può mai produrre due Lead server con ID diversi.
 *
 * L'invio verso n8n avviene a fine richiesta (shutdown): con PHP-FPM/LiteSpeed la
 * risposta al form viene chiusa prima, quindi il relay non rallenta il visitatore.
 *
 * @package QuickTrackingIntegration
 * @since 0.16.0
 */

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

/**
 * Form plugin attivi il cui Lead Meta è confermato dal server.
 *
 * Usata sia dagli hook PHP sia dal JavaScript (tag-inserter.php): browser e server
 * devono concordare su quali form il Lead parte dal server.
 *
 * @return string[] Slug: fluentform, elementor, cf7.
 */
function fst_meta_lead_providers() {
    $providers = array();
    if ( defined( 'FLUENTFORM_VERSION' ) || function_exists( 'wpFluentForm' ) ) {
        $providers[] = 'fluentform';
    }
    if ( defined( 'ELEMENTOR_PRO_VERSION' ) ) {
        $providers[] = 'elementor';
    }
    if ( defined( 'WPCF7_VERSION' ) ) {
        $providers[] = 'cf7';
    }
    $providers = apply_filters( 'fst_meta_lead_providers', $providers );
    return is_array( $providers ) ? array_values( array_intersect( $providers, array( 'fluentform', 'elementor', 'cf7' ) ) ) : array();
}

/**
 * Cerca email e telefono nei campi di un form (valori in chiaro, mai registrati).
 *
 * @param array $fields Campi nome => valore.
 * @param array $typed  Valori già classificati dal provider: ['email' => [...], 'tel' => [...]].
 * @return array{email:string,phone:string}
 */
function fst_extract_contact( array $fields, array $typed = array() ) {
    $emails = isset( $typed['email'] ) ? (array) $typed['email'] : array();
    $phones = isset( $typed['tel'] ) ? (array) $typed['tel'] : array();
    foreach ( $fields as $key => $value ) {
        if ( ! is_scalar( $value ) ) {
            continue;
        }
        $key = strtolower( (string) $key );
        if ( false !== strpos( $key, 'mail' ) ) {
            $emails[] = $value;
        }
        if ( preg_match( '/phone|telefono|cellulare|mobile|whatsapp|(^|[^a-z])tel([^a-z]|$)/', $key ) ) {
            $phones[] = $value;
        }
    }
    // Ultima risorsa per l'email: qualsiasi valore che sia un indirizzo valido.
    foreach ( $fields as $value ) {
        if ( is_scalar( $value ) ) {
            $emails[] = $value;
        }
    }

    $email = '';
    foreach ( $emails as $candidate ) {
        $candidate = strtolower( trim( (string) $candidate ) );
        if ( '' !== $candidate && false !== filter_var( $candidate, FILTER_VALIDATE_EMAIL ) ) {
            $email = $candidate;
            break;
        }
    }
    $phone = '';
    foreach ( $phones as $candidate ) {
        $digits = preg_replace( '/\D+/', '', (string) $candidate );
        if ( strlen( $digits ) >= 6 && strlen( $digits ) <= 17 ) {
            $phone = (string) $candidate;
            break;
        }
    }
    return array( 'email' => $email, 'phone' => $phone );
}

/**
 * Prepara il Lead confermato e lo accoda per l'invio a fine richiesta.
 *
 * @param string $provider Slug del provider (fluentform, elementor, cf7).
 * @param mixed  $event_id event_id generato dal browser (campo fst_lead_event_id).
 * @param string $label    Etichetta del form (custom_data.label).
 * @param array  $contact  ['email' => ..., 'phone' => ...] in chiaro.
 * @return string Esito: queued, provider_off, logged_in, missing_event_id, duplicate, off, no_consent.
 */
function fst_queue_confirmed_lead( $provider, $event_id, $label, array $contact ) {
    static $seen = array();

    if ( ! in_array( $provider, fst_meta_lead_providers(), true ) ) {
        return 'provider_off';
    }
    if ( get_option( 'ati_disable_logged_in', false ) && is_user_logged_in() ) {
        return 'logged_in';
    }
    $event_id = is_string( $event_id ) ? trim( $event_id ) : '';
    if ( ! fst_valid_event_id( $event_id ) ) {
        return 'missing_event_id';
    }
    // Alcuni provider emettono l'hook due volte (Fluent: variante con slash e con underscore).
    if ( isset( $seen[ $event_id ] ) || get_transient( 'fst_lead_' . md5( $event_id ) ) ) {
        return 'duplicate';
    }
    $seen[ $event_id ] = true;

    // Stessi cancelli di fst_send_to_n8n(), verificati SUBITO: user_data scrive cookie
    // (fst_uid, _fbc) e va costruito prima che la risposta sia inviata.
    if ( '' === trim( (string) get_option( 'ati_server_endpoint', '' ) ) ) {
        return 'off';
    }
    if ( ! ati_has_marketing_consent() ) {
        return 'no_consent';
    }

    $page   = isset( $_SERVER['HTTP_REFERER'] ) ? esc_url_raw( wp_unslash( $_SERVER['HTTP_REFERER'] ) ) : '';
    $query  = (string) wp_parse_url( $page, PHP_URL_QUERY );
    $params = array();
    if ( '' !== $query ) {
        parse_str( $query, $params );
    }
    $fbclid = isset( $params['fbclid'] ) && is_string( $params['fbclid'] ) ? sanitize_text_field( $params['fbclid'] ) : '';

    $event = array(
        'event_name'       => 'Lead',
        'event_time'       => time(),
        'event_source_url' => $page,
        'action_source'    => 'website',
        'event_id'         => $event_id,
        'user_data'        => array_merge(
            fst_build_user_data( $fbclid ),
            fst_hashed_contact( $contact['email'] ?? '', $contact['phone'] ?? '' )
        ),
        'custom_data'      => array(
            'label'        => fst_short_text( $label, 100 ),
            'confirmed_by' => $provider,
        ),
    );
    if ( '' !== $fbclid ) {
        $event['custom_data']['fbclid'] = $fbclid;
    }

    set_transient( 'fst_lead_' . md5( $event_id ), 1, DAY_IN_SECONDS );
    fst_defer_relay( $event );
    return 'queued';
}

/**
 * Accoda un evento per l'invio a n8n a fine richiesta.
 *
 * @param array $event Evento in formato Conversions API.
 * @return void
 */
function fst_defer_relay( array $event ) {
    if ( empty( $GLOBALS['fst_deferred_relay'] ) ) {
        $GLOBALS['fst_deferred_relay'] = array();
        // Dopo wp_ob_end_flush_all (shutdown, priorità 1): l'output è già stato inviato.
        add_action( 'shutdown', 'fst_flush_deferred_relay', 1000 );
    }
    $GLOBALS['fst_deferred_relay'][] = $event;
}

/**
 * Invia a n8n gli eventi accodati. Chiude prima la risposta HTTP quando il server lo consente.
 *
 * @return void
 */
function fst_flush_deferred_relay() {
    $events = isset( $GLOBALS['fst_deferred_relay'] ) ? (array) $GLOBALS['fst_deferred_relay'] : array();
    $GLOBALS['fst_deferred_relay'] = array();
    if ( ! $events ) {
        return;
    }
    if ( function_exists( 'fastcgi_finish_request' ) ) {
        fastcgi_finish_request();
    } elseif ( function_exists( 'litespeed_finish_request' ) ) {
        litespeed_finish_request();
    }
    foreach ( $events as $event ) {
        fst_send_to_n8n( array( 'data' => array( $event ) ) );
    }
}

/**
 * event_id inviato dal browser nella submission corrente (richiesta POST del form).
 *
 * @return string
 */
function fst_posted_lead_event_id() {
    return isset( $_POST['fst_lead_event_id'] ) && is_string( $_POST['fst_lead_event_id'] ) // phpcs:ignore WordPress.Security.NonceVerification
        ? sanitize_text_field( wp_unslash( $_POST['fst_lead_event_id'] ) ) // phpcs:ignore WordPress.Security.NonceVerification
        : '';
}

/**
 * Fluent Forms: submission salvata (`fluentform/submission_inserted`).
 *
 * @param int   $entry_id  ID della submission.
 * @param array $form_data Dati inviati (contengono anche il campo nascosto del plugin).
 * @param mixed $form      Oggetto form.
 * @return void
 */
function fst_meta_fluent_lead( $entry_id, $form_data = array(), $form = null ) {
    $data     = is_array( $form_data ) ? $form_data : array();
    $event_id = isset( $data['fst_lead_event_id'] ) && is_string( $data['fst_lead_event_id'] ) ? $data['fst_lead_event_id'] : '';
    if ( '' === $event_id && isset( $_POST['data'] ) && is_string( $_POST['data'] ) ) { // phpcs:ignore WordPress.Security.NonceVerification
        // Fluent invia i campi serializzati in `data`.
        parse_str( wp_unslash( $_POST['data'] ), $raw ); // phpcs:ignore WordPress.Security.NonceVerification
        $event_id = isset( $raw['fst_lead_event_id'] ) && is_string( $raw['fst_lead_event_id'] ) ? $raw['fst_lead_event_id'] : '';
    }
    $label = is_object( $form ) && isset( $form->id ) ? 'fluentform_' . (int) $form->id : 'fluentform';
    fst_queue_confirmed_lead( 'fluentform', sanitize_text_field( $event_id ), $label, fst_extract_contact( $data ) );
}
add_action( 'fluentform/submission_inserted', 'fst_meta_fluent_lead', 20, 3 );
add_action( 'fluentform_submission_inserted', 'fst_meta_fluent_lead', 20, 3 );

/**
 * Elementor Pro: submission valida (`elementor_pro/forms/new_record`).
 *
 * @param mixed $record  Record del form.
 * @param mixed $handler Handler AJAX.
 * @return void
 */
function fst_meta_elementor_lead( $record, $handler = null ) {
    $fields = array();
    $typed  = array();
    $label  = 'elementor';
    if ( is_object( $record ) && method_exists( $record, 'get' ) ) {
        foreach ( (array) $record->get( 'fields' ) as $id => $field ) {
            if ( ! is_array( $field ) || ! isset( $field['value'] ) || ! is_scalar( $field['value'] ) ) {
                continue;
            }
            $fields[ (string) $id ] = (string) $field['value'];
            $type = isset( $field['type'] ) ? (string) $field['type'] : '';
            if ( 'email' === $type || 'tel' === $type ) {
                $typed[ $type ][] = (string) $field['value'];
            }
        }
    }
    if ( is_object( $record ) && method_exists( $record, 'get_form_settings' ) ) {
        $name  = (string) $record->get_form_settings( 'form_name' );
        $label = '' !== $name ? $name : $label;
    }
    fst_queue_confirmed_lead( 'elementor', fst_posted_lead_event_id(), $label, fst_extract_contact( $fields, $typed ) );
}
add_action( 'elementor_pro/forms/new_record', 'fst_meta_elementor_lead', 20, 2 );

/**
 * Contact Form 7: mail inviata (`wpcf7_mail_sent`), stesso momento di `wpcf7mailsent` nel browser.
 *
 * @param mixed $contact_form Form CF7.
 * @return void
 */
function fst_meta_cf7_lead( $contact_form ) {
    $fields = array();
    $typed  = array();
    if ( class_exists( 'WPCF7_Submission' ) ) {
        $submission = WPCF7_Submission::get_instance();
        if ( $submission && method_exists( $submission, 'get_posted_data' ) ) {
            $fields = (array) $submission->get_posted_data();
        }
    }
    if ( is_object( $contact_form ) && method_exists( $contact_form, 'scan_form_tags' ) ) {
        foreach ( (array) $contact_form->scan_form_tags() as $tag ) {
            $base = is_object( $tag ) && isset( $tag->basetype ) ? (string) $tag->basetype : '';
            $name = is_object( $tag ) && isset( $tag->name ) ? (string) $tag->name : '';
            if ( ( 'email' === $base || 'tel' === $base ) && isset( $fields[ $name ] ) && is_scalar( $fields[ $name ] ) ) {
                $typed[ $base ][] = (string) $fields[ $name ];
            }
        }
    }
    $label = is_object( $contact_form ) && method_exists( $contact_form, 'id' ) ? 'wpcf7_' . (int) $contact_form->id() : 'wpcf7';
    fst_queue_confirmed_lead( 'cf7', fst_posted_lead_event_id(), $label, fst_extract_contact( $fields, $typed ) );
}
add_action( 'wpcf7_mail_sent', 'fst_meta_cf7_lead', 20, 1 );
