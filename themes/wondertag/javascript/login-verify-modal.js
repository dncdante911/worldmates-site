/**
 * Login verification modal — shown when xhr/login.php responds with
 * status 601 (new device for this account, see
 * includes/login_verification_helpers.php on the server side).
 *
 * Shared by both content-startup.phtml and content-simple.phtml so the
 * modal/cookie/submit logic isn't duplicated across the two near-identical
 * login templates.
 */
(function () {
  'use strict';

  var DEVICE_COOKIE = 'wm_device_id';
  var DEVICE_COOKIE_DAYS = 730; // ~2 years — a long-lived "known browser" identifier

  function readCookie(name) {
    var match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return match ? decodeURIComponent(match[1]) : null;
  }

  function writeCookie(name, value, days) {
    var expires = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toUTCString();
    document.cookie = name + '=' + encodeURIComponent(value) + '; expires=' + expires + '; path=/; SameSite=Lax';
  }

  function uuidv4() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    // Fallback for older browsers
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function wmGetOrCreateDeviceFingerprint() {
    var existing = readCookie(DEVICE_COOKIE);
    if (existing) return existing;
    var fresh = uuidv4();
    writeCookie(DEVICE_COOKIE, fresh, DEVICE_COOKIE_DAYS);
    return fresh;
  }

  var STYLE_ID = 'wm-login-verify-style';
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '.wm-lv-overlay{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;',
      'background:rgba(10,10,20,.55);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);}',
      '.wm-lv-card{width:340px;max-width:90vw;border-radius:18px;padding:28px 26px;',
      'background:rgba(30,30,45,.85);border:1px solid rgba(255,255,255,.08);',
      'box-shadow:0 12px 40px rgba(0,0,0,.4);color:#f2f2f7;font-family:inherit;text-align:center;}',
      '.wm-lv-card h3{margin:0 0 8px;font-size:19px;font-weight:700;',
      'background:linear-gradient(135deg,#8e6bff,#6200EA);-webkit-background-clip:text;background-clip:text;color:transparent;}',
      '.wm-lv-card p{margin:0 0 18px;font-size:13.5px;line-height:1.5;color:#c9c9d6;}',
      '.wm-lv-input{width:100%;box-sizing:border-box;text-align:center;font-size:24px;letter-spacing:8px;',
      'padding:12px 10px;border-radius:12px;border:1px solid rgba(255,255,255,.14);',
      'background:rgba(255,255,255,.06);color:#fff;outline:none;margin-bottom:14px;}',
      '.wm-lv-input:focus{border-color:#8e6bff;}',
      '.wm-lv-btn{width:100%;padding:11px;border:none;border-radius:12px;cursor:pointer;',
      'font-size:14.5px;font-weight:600;background:linear-gradient(135deg,#8e6bff,#6200EA);color:#fff;}',
      '.wm-lv-btn:disabled{opacity:.6;cursor:default;}',
      '.wm-lv-error{color:#ff6b6b;font-size:13px;margin-top:10px;min-height:16px;}',
    ].join('');
    document.head.appendChild(style);
  }

  var overlayEl = null;

  function closeModal() {
    if (overlayEl && overlayEl.parentNode) overlayEl.parentNode.removeChild(overlayEl);
    overlayEl = null;
  }

  /**
   * @param {{verification_id:string, delivery_channel:string}} verifyData
   * @param {function(object):void} onComplete  called with the server's normal
   *   login success payload ({status:200, location:...}) once the code is verified.
   */
  function wmShowLoginVerifyModal(verifyData, onComplete) {
    ensureStyle();
    closeModal();

    var sentTo = verifyData.delivery_channel === 'push'
      ? (window.WM_I18N && window.WM_I18N.sentToDevice || 'We sent a code to your other active device.')
      : (window.WM_I18N && window.WM_I18N.sentToEmail  || 'We sent a code to your email.');

    overlayEl = document.createElement('div');
    overlayEl.className = 'wm-lv-overlay';
    overlayEl.innerHTML =
      '<div class="wm-lv-card">' +
        '<h3>' + ((window.WM_I18N && window.WM_I18N.title) || 'Sign-in verification') + '</h3>' +
        '<p>' + sentTo + '</p>' +
        '<input class="wm-lv-input" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="------" />' +
        '<button class="wm-lv-btn">' + ((window.WM_I18N && window.WM_I18N.submit) || 'Continue') + '</button>' +
        '<div class="wm-lv-error"></div>' +
      '</div>';
    document.body.appendChild(overlayEl);

    var input   = overlayEl.querySelector('.wm-lv-input');
    var button  = overlayEl.querySelector('.wm-lv-btn');
    var errorEl = overlayEl.querySelector('.wm-lv-error');
    input.focus();

    function submit() {
      var code = (input.value || '').trim();
      if (code.length < 4) return;
      button.disabled = true;
      errorEl.textContent = '';

      jQuery.post(Wo_Ajax_Requests_File() + '?f=login_verify', {
        verification_id: verifyData.verification_id,
        code: code,
      }, function (data) {
        button.disabled = false;
        if (data && data.status == 200) {
          closeModal();
          onComplete(data);
        } else {
          errorEl.textContent = (data && data.errors && data.errors.join(' ')) || 'Incorrect code.';
        }
      }, 'json').fail(function () {
        button.disabled = false;
        errorEl.textContent = 'Server error. Please try again.';
      });
    }

    button.addEventListener('click', submit);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') submit();
    });
  }

  window.wmGetOrCreateDeviceFingerprint = wmGetOrCreateDeviceFingerprint;
  window.wmShowLoginVerifyModal = wmShowLoginVerifyModal;
})();
