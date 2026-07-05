<?php
// +------------------------------------------------------------------------+
// | Submits a 6-digit login-verification code for an in-progress web login
// | (triggered when xhr/login.php responded with status 601 — see
// | Wo_CheckLoginVerification in includes/login_verification_helpers.php).
// | On success, completes the session exactly as xhr/login.php's normal path
// | would, so the front-end's existing status:200 success handling applies.
// +------------------------------------------------------------------------+
require_once __DIR__ . '/../includes/login_verification_helpers.php';

if ($f == 'login_verify') {
    header("Content-type: application/json");

    $verificationId = isset($_POST['verification_id']) ? trim($_POST['verification_id']) : '';
    $code           = isset($_POST['code']) ? trim($_POST['code']) : '';

    if (empty($verificationId) || empty($code)) {
        echo json_encode(array('errors' => array('Enter the verification code.')));
        exit();
    }

    $result = Wo_SubmitLoginVerificationCode($verificationId, $code);

    if (empty($result['ok'])) {
        echo json_encode(array('errors' => array($result['error_message'])));
        exit();
    }

    echo json_encode($result['data']);
    exit();
}
