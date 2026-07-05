<?php
// Revoke this browser's Node.js access-token (minted by xhr/get_node_token.php)
// before the PHP session is torn down below, so a stale 'web' token can't
// outlive the web login.
if (!empty($wo['user']['user_id'])) {
    $logout_user_id = (int) $wo['user']['user_id'];
    mysqli_query($sqlConnect, "DELETE FROM " . T_APP_SESSIONS . " WHERE `user_id` = {$logout_user_id} AND `platform` = 'web'");
}
session_unset();
if (!empty($_SESSION['user_id'])) {
    $_SESSION['user_id'] = '';
    $query               = mysqli_query($sqlConnect, "DELETE FROM " . T_APP_SESSIONS . " WHERE `session_id` = '" . Wo_Secure($_SESSION['user_id']) . "'");
}
session_destroy();
if (isset($_COOKIE['user_id'])) {
    $query              = mysqli_query($sqlConnect, "DELETE FROM " . T_APP_SESSIONS . " WHERE `session_id` = '" . Wo_Secure($_COOKIE['user_id']) . "'");
    $_COOKIE['user_id'] = '';
    unset($_COOKIE['user_id']);
    setcookie('user_id', '', -1);
    setcookie('user_id', '', -1, '/');
}
if(isset($_COOKIE['switched_accounts']) && $_COOKIE['switched_accounts'] !== '') {
    $_COOKIE['switched_accounts'] = '';
    unset($_COOKIE['switched_accounts']);
    setcookie('switched_accounts', '', -1);
    setcookie('switched_accounts', '', time() - 3600, '/');
setcookie('switched_accounts', '', -1,'/');
}
$_SESSION = array();
unset($_SESSION);
header("Location: " . $wo['config']['site_url'] . "/?cache=" . time());
exit();
