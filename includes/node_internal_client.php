<?php
// +------------------------------------------------------------------------+
// | Internal (server-to-server) client for the Node.js login-verification
// | bridge — see nodejs/routes/internal/login-verification-bridge.js.
// | Mirrors the precedent set by xhr/get_node_token.php (PHP calling Node
// | for session-related work) rather than duplicating the code-generation /
// | rate-limiting / Redis logic here.
// |
// | Fails OPEN on any network error (returns null) — a Node hiccup must
// | never lock legitimate users out of the website entirely. The caller
// | (Wo_CheckLoginVerification in login_verification_helpers.php) treats a
// | null response the same as "device trusted" and lets the login proceed.
// +------------------------------------------------------------------------+

function Wo_NodeInternalCall($path, $payload, $method = 'POST') {
    global $node_internal_base_url, $node_internal_secret;

    if (empty($node_internal_base_url) || empty($node_internal_secret)) {
        error_log('[NodeInternalClient] node_internal_base_url/secret not configured — skipping call to ' . $path);
        return null;
    }

    $url = rtrim($node_internal_base_url, '/') . $path;
    $ch  = curl_init($url);

    $headers = array(
        'Content-Type: application/json',
        'X-Internal-Secret: ' . $node_internal_secret,
    );

    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_TIMEOUT, 5);
    curl_setopt($ch, CURLOPT_CONNECTTIMEOUT, 3);
    curl_setopt($ch, CURLOPT_SSL_VERIFYPEER, true);

    if ($method === 'GET') {
        curl_setopt($ch, CURLOPT_HTTPGET, true);
        curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
    } else {
        curl_setopt($ch, CURLOPT_CUSTOMREQUEST, 'POST');
        curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($payload ?: array()));
        curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
    }

    $raw  = curl_exec($ch);
    $errno = curl_errno($ch);
    $err   = curl_error($ch);
    curl_close($ch);

    if ($errno !== 0) {
        error_log('[NodeInternalClient] cURL error calling ' . $path . ': ' . $err);
        return null;
    }

    $decoded = json_decode($raw, true);
    if (!is_array($decoded)) {
        error_log('[NodeInternalClient] Non-JSON response from ' . $path . ': ' . substr((string) $raw, 0, 200));
        return null;
    }

    return $decoded;
}
