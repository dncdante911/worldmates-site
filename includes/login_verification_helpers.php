<?php
// +------------------------------------------------------------------------+
// | Login verification (new device / login code) — website integration.
// | Shared by xhr/login.php (the direct login path) and xhr/login_verify.php
// | (the post-code-entry path), so both produce EXACTLY the same PHP session
// | once the user is let through.
// +------------------------------------------------------------------------+

require_once __DIR__ . '/node_internal_client.php';

/**
 * Checks whether this (user, device) pair needs a login-verification code.
 *
 * @param string $username
 * @param string $deviceFingerprint  Long-lived browser-side identifier (cookie), may be empty.
 * @return true|array
 *   true                                          — device trusted (or Node unreachable — fail open), proceed with normal login.
 *   ['status'=>601,'verification_id'=>..,'delivery_channel'=>..] — code required, show the modal.
 *   ['status'=>429,'error_message'=>'...']         — rate limited.
 */
function Wo_CheckLoginVerification($username, $deviceFingerprint) {
    $userId = Wo_UserIdForLogin($username);
    if (empty($userId)) {
        return true; // let the normal login flow report "user not found" as usual
    }

    $result = Wo_NodeInternalCall('/api/internal/login-verify/start', array(
        'user_id'            => (int) $userId,
        'device_fingerprint' => $deviceFingerprint,
        'platform'           => 'web',
        'device_label'       => Wo_WebDeviceLabel(),
        'ip'                 => Wo_Secure(get_ip_address()),
    ));

    // Node unreachable / misconfigured — fail open rather than lock the site out.
    if ($result === null) {
        return true;
    }

    if (!empty($result['rate_limited'])) {
        return array('status' => 429, 'error_message' => 'Too many sign-in attempts. Please try again later.');
    }

    if (!empty($result['trusted'])) {
        return true;
    }

    if (isset($result['verification_id'])) {
        return array(
            'status'           => 601,
            'verification_id'  => $result['verification_id'],
            'delivery_channel' => isset($result['delivery_channel']) ? $result['delivery_channel'] : 'email',
        );
    }

    // Unexpected shape — fail open.
    return true;
}

/**
 * Submits a code for an in-progress web login-verification. On success,
 * completes the SAME session bootstrap a normal login would (via
 * Wo_CompleteLoginSession), so the caller only needs to relay $data to the browser.
 *
 * @return array  ['ok'=>true,'data'=>[...]] | ['ok'=>false,'error_message'=>'...']
 */
function Wo_SubmitLoginVerificationCode($verificationId, $code) {
    $result = Wo_NodeInternalCall('/api/internal/login-verify/verify', array(
        'verification_id' => $verificationId,
        'code'            => $code,
    ));

    if ($result === null) {
        return array('ok' => false, 'error_message' => 'Server error. Please try again.');
    }

    if (empty($result['ok'])) {
        $messages = array(
            'denied'            => 'Sign-in denied by the account owner.',
            'expired'           => 'Code expired. Please try signing in again.',
            'too_many_attempts' => 'Too many attempts. Please try again later.',
            'wrong_code'        => 'Incorrect code.',
        );
        $reason = isset($result['reason']) ? $result['reason'] : 'wrong_code';
        return array('ok' => false, 'error_message' => isset($messages[$reason]) ? $messages[$reason] : $messages['wrong_code']);
    }

    $userId = (int) $result['user_id'];
    $userData = Wo_UserData($userId);
    if (empty($userData) || empty($userData['username'])) {
        return array('ok' => false, 'error_message' => 'Server error. Please try again.');
    }

    $data = Wo_CompleteLoginSession($userData['username'], null);
    return array('ok' => true, 'data' => $data);
}

/**
 * Small "browser / OS" label for the new-device alert's "Устройство:" field.
 * Best-effort parse of User-Agent — good enough for a security notification,
 * not meant to be a full device-detection library.
 */
function Wo_WebDeviceLabel() {
    $ua = isset($_SERVER['HTTP_USER_AGENT']) ? $_SERVER['HTTP_USER_AGENT'] : '';
    $browser = 'Unknown browser';
    if (strpos($ua, 'Edg/') !== false) $browser = 'Edge';
    else if (strpos($ua, 'Chrome/') !== false) $browser = 'Chrome';
    else if (strpos($ua, 'Firefox/') !== false) $browser = 'Firefox';
    else if (strpos($ua, 'Safari/') !== false) $browser = 'Safari';

    $os = 'Unknown OS';
    if (strpos($ua, 'Windows') !== false) $os = 'Windows';
    else if (strpos($ua, 'Mac OS') !== false) $os = 'macOS';
    else if (strpos($ua, 'Android') !== false) $os = 'Android';
    else if (strpos($ua, 'iPhone') !== false || strpos($ua, 'iPad') !== false) $os = 'iOS';
    else if (strpos($ua, 'Linux') !== false) $os = 'Linux';

    return $browser . ' / ' . $os;
}

// +------------------------------------------------------------------------+
// | Session completion — extracted verbatim from xhr/login.php's original
// | inline completion block (previously lines 79-147) so that finishing a
// | login via a verification code produces an IDENTICAL session/cookie set
// | to a normal password-only login.
// +------------------------------------------------------------------------+
function Wo_CompleteLoginSession($username, $sessionUserId) {
    global $wo, $sqlConnect;

    if ($wo['loggedin'] == true && $username !== $wo['user']['name']) {
        $user_id = Wo_UserIdForLogin($username);
        $add = true;
        if (!empty($wo['switched_accounts'])) {
            foreach ($wo['switched_accounts'] as $key => $value) {
                if ($value['user_id'] == $wo['user']['user_id']) {
                    $add = false;
                }
                if ($user_id == $value['user_id']) {
                    unset($wo['switched_accounts'][$key]);
                }
            }
        }
        if ($add == true) {
            $session_user = '';
            if ($sessionUserId) {
                $session_user = $sessionUserId;
            }
            $info = array(
                'email'   => $wo['user']['email'],
                'name'    => $wo['user']['name'],
                'avatar'  => $wo['user']['avatar'],
                'session' => $session_user,
                'user_id' => $wo['user']['user_id'],
            );
            $wo['switched_accounts'][] = $info;
            setcookie("switched_accounts", json_encode($wo['switched_accounts']), time() + (10 * 365 * 24 * 60 * 60));
        }
        session_unset();
        $_SESSION['user_id'] = '';
        session_destroy();
        $_SESSION = array();
        unset($_SESSION);
        if (isset($_COOKIE['user_id'])) {
            $_COOKIE['user_id'] = '';
            unset($_COOKIE['user_id']);
            setcookie('user_id', '', -1);
            setcookie('user_id', '', -1, '/');
        }
    }

    $userid = Wo_UserIdForLogin($username);
    $ip     = Wo_Secure(get_ip_address());
    mysqli_query($sqlConnect, "UPDATE " . T_USERS . " SET `ip_address` = '{$ip}' WHERE `user_id` = '{$userid}'");
    cache($userid, 'users', 'delete');
    $session = Wo_CreateLoginSession(Wo_UserIdForLogin($username));
    $_SESSION['user_id'] = $session;
    Wo_DeleteBadLogins();
    if ($wo['config']['remember_device'] == 1 && !empty($_POST['remember_device']) && $_POST['remember_device'] == 'on') {
        setcookie("user_id", $session, time() + (10 * 365 * 24 * 60 * 60));
    }
    setcookie('ad-con', htmlentities(json_encode(array(
        'date' => date('Y-m-d'),
        'ads'  => array(),
    ))), time() + (10 * 365 * 24 * 60 * 60));

    $data = array('status' => 200);
    if (!empty($_POST['last_url'])) {
        $data['location'] = $_POST['last_url'];
    } else {
        $data['location'] = $wo['config']['site_url'] . "/?cache=" . time();
    }
    $user_data = Wo_UserData($userid);
    if ($wo['config']['membership_system'] == 1 && $user_data['is_pro'] == 0) {
        $data['location'] = Wo_SeoLink('index.php?link1=go-pro');
    }
    return $data;
}
