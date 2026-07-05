<?php
// +------------------------------------------------------------------------+
// | WorldMates — PHP session -> Node.js access-token bridge
// +------------------------------------------------------------------------+
// | The browser needs an `access-token` to call the Node.js real-time API
// | (REST + Socket.IO) directly, the same way the Android/Windows apps do.
// | Node validates that header against a row in Wo_AppsSessions — the SAME
// | table WoWonder's own mobile login (api/v2/endpoints/auth.php) writes to.
// | Since the user is already authenticated here via the PHP session, we
// | mint (or reuse) a Wo_AppsSessions row for them, platform='web', without
// | asking for their password again.
// +------------------------------------------------------------------------+
if ($f == 'get_node_token') {
    header('Content-type: application/json');

    $user_id = (int) $wo['user']['user_id'];
    if (empty($user_id)) {
        echo json_encode(array('api_status' => 400, 'error_message' => 'Not logged in'));
        exit();
    }

    // Reuse an existing web-session token for this user if one is already there
    // (avoids growing Wo_AppsSessions with a fresh row on every page load).
    $existing = mysqli_query(
        $sqlConnect,
        "SELECT `session_id` FROM " . T_APP_SESSIONS . " WHERE `user_id` = {$user_id} AND `platform` = 'web' ORDER BY `time` DESC LIMIT 1"
    );
    $row = $existing ? mysqli_fetch_assoc($existing) : null;

    if ($row && !empty($row['session_id'])) {
        $access_token = $row['session_id'];
    } else {
        // Same token shape as api/v2/endpoints/auth.php:51
        $access_token = sha1(rand(111111111, 999999999)) . md5(microtime()) . rand(11111111, 99999999) . md5(rand(5555, 9999));
        $time         = time();
        $created      = mysqli_query(
            $sqlConnect,
            "INSERT INTO " . T_APP_SESSIONS . " (`user_id`, `session_id`, `platform`, `time`) VALUES ('{$user_id}', '{$access_token}', 'web', '{$time}')"
        );
        if (!$created) {
            echo json_encode(array('api_status' => 500, 'error_message' => 'Could not create session'));
            exit();
        }
    }

    echo json_encode(array(
        'api_status'  => 200,
        'node_token'  => $access_token,
        'user_id'     => $user_id,
    ));
    exit();
}
