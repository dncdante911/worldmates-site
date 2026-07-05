<?php
require_once __DIR__ . '/../includes/login_verification_helpers.php';
if ($f == 'login') {
    $sessionUserId = null;
    if (!empty($_SESSION['user_id'])) {
        $sessionUserId = $_SESSION['user_id'];
        $_SESSION['user_id'] = '';
        unset($_SESSION['user_id']);
    }
    if (!empty($_COOKIE['user_id'])) {
        $sessionUserId =$_COOKIE['user_id'];
        $_COOKIE['user_id'] = '';
        unset($_COOKIE['user_id']);
        setcookie('user_id', '', -1);
        setcookie('user_id', '', -1, '/');
    }
    $data_ = array();
    $phone = 0;
    if (isset($_POST['username']) && isset($_POST['password'])) {
        if ($wo['config']['prevent_system'] == 1) {
            if (!WoCanLogin()) {
                $errors[] = $error_icon . $wo['lang']['login_attempts'];
                header("Content-type: application/json");
                echo json_encode(array(
                    'errors' => $errors
                ));
                exit();
            }
        }
        $username = Wo_Secure($_POST['username']);
        $password = $_POST['password'];

        $result   = Wo_Login($username, $password);
        if ($result === false) {
            $errors[] = $error_icon . $wo['lang']['incorrect_username_or_password_label'];
            if ($wo['config']['prevent_system'] == 1) {
                WoAddBadLoginLog();
            }
        } else if (Wo_UserInactive($_POST['username']) === true) {
            $errors[] = $error_icon . $wo['lang']['account_disbaled_contanct_admin_label'];
        } else if (Wo_VerfiyIP($_POST['username']) === false) {
            $_SESSION['code_id'] = Wo_UserIdForLogin($username);
            $two_factor_hash = bin2hex(random_bytes(18));
            $db->where('user_id',$_SESSION['code_id'])->update(T_USERS,array('two_factor_hash' => $two_factor_hash));
            cache($_SESSION['code_id'], 'users', 'delete');
            $user_data = Wo_UserData($_SESSION['code_id']);
            setcookie("two_factor_method", $user_data['two_factor_method'], time() + (60 * 60), "/");
            setcookie("two_factor_username", $user_data['username'], time() + (60 * 60), "/");
            $_SESSION['two_factor_hash'] = $two_factor_hash;
            setcookie("two_factor_hash", $two_factor_hash, time() + (60 * 60));
            $_SESSION['code_id'] = Wo_UserIdForLogin($username);
            $data_               = array(
                'status' => 600,
                'location' => Wo_SeoLink('index.php?link1=unusual-login')
            );
            $phone               = 1;
        } else if (Wo_TwoFactor($_POST['username']) === false) {
            $_SESSION['code_id'] = Wo_UserIdForLogin($username);
            $two_factor_hash = bin2hex(random_bytes(18));
            $db->where('user_id',$_SESSION['code_id'])->update(T_USERS,array('two_factor_hash' => $two_factor_hash));
            cache($_SESSION['code_id'], 'users', 'delete');
            $user_data = Wo_UserData($_SESSION['code_id']);
            setcookie("two_factor_method", $user_data['two_factor_method'], time() + (60 * 60), "/");
            setcookie("two_factor_username", $user_data['username'], time() + (60 * 60), "/");
            $_SESSION['two_factor_hash'] = $two_factor_hash;
            setcookie("two_factor_hash", $two_factor_hash, time() + (60 * 60));
            $data_               = array(
                'status' => 600,
                'location' => $wo['config']['site_url'] . '/unusual-login?type=two-factor'
            );
            $phone               = 1;
        } else if (Wo_UserActive($_POST['username']) === false) {
            $_SESSION['code_id'] = Wo_UserIdForLogin($username);
            $data_               = array(
                'status' => 600,
                'location' => Wo_SeoLink('index.php?link1=user-activation')
            );
            $phone               = 1;
        } else if (($__login_verify = Wo_CheckLoginVerification($username, isset($_POST['device_fingerprint']) ? $_POST['device_fingerprint'] : '')) !== true) {
            // New device for this account — hold off completing the login. Status 601
            // (distinct from the stock 600 redirect flows above) tells the front-end JS
            // to show an in-page code-entry modal instead of redirecting.
            $data_ = $__login_verify;
            $phone = 1;
        }
        if (empty($errors) && $phone == 0) {
            // Extracted to includes/login_verification_helpers.php so that completing
            // a login via a verification code (xhr/login_verify.php) produces an
            // IDENTICAL session/cookie set to this normal password-only path.
            $data = Wo_CompleteLoginSession($username, $sessionUserId);
        }
    }
    header("Content-type: application/json");
    if (!empty($errors)) {
        echo json_encode(array(
            'errors' => $errors
        ));
    } else if (!empty($data_)) {
        echo json_encode($data_);
    } else {

        echo json_encode($data);
    }
    exit();
}
