(function (globalScope) {
  'use strict';

  var STORAGE_KEY = 'tryvibe_server_url';
  var DEFAULT_PRODUCTION_URL = 'https://tryvibe.vn';
  var DEFAULT_DEV_URL = 'http://10.0.2.2:3000';
  var PROBE_TIMEOUT_MS = 4500;
  var VERIFIED_APP_LINK_HOSTS = ['tryvibe.vn', 'www.tryvibe.vn'];

  var pendingDeepLinkPath = '';

  function hasControlChars(value) {
    for (var i = 0; i < value.length; i += 1) {
      var code = value.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) {
        return true;
      }
    }
    return false;
  }

  function isTrustedProductionHost(hostname) {
    var host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
    if (!host || host.indexOf('..') !== -1 || host.charAt(0) === '.') {
      return false;
    }
    return host === 'tryvibe.vn' || host.slice(-11) === '.tryvibe.vn';
  }

  function isVerifiedAppLinkHost(hostname) {
    var host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
    for (var i = 0; i < VERIFIED_APP_LINK_HOSTS.length; i += 1) {
      if (VERIFIED_APP_LINK_HOSTS[i] === host) {
        return true;
      }
    }
    return false;
  }

  function isReleaseLocked(overrideFlag) {
    if (typeof overrideFlag === 'boolean') {
      return overrideFlag;
    }
    if (typeof globalScope !== 'undefined' && typeof globalScope.__TRYVIBE_RELEASE_LOCK__ === 'boolean') {
      return globalScope.__TRYVIBE_RELEASE_LOCK__;
    }
    if (typeof document !== 'undefined' && document && document.documentElement) {
      var mode = String(document.documentElement.getAttribute('data-release-mode') || '')
        .trim()
        .toLowerCase();
      if (mode === 'production' || mode === 'release') {
        return true;
      }
    }
    if (typeof globalScope !== 'undefined' && globalScope && globalScope.location) {
      var proto = String(globalScope.location.protocol || '').toLowerCase();
      var host = String(globalScope.location.hostname || '').toLowerCase();
      if (proto === 'https:' && isTrustedProductionHost(host)) {
        return true;
      }
    }
    return false;
  }

  function getDefaultServerUrl(releaseLocked) {
    return isReleaseLocked(releaseLocked) ? DEFAULT_PRODUCTION_URL : DEFAULT_DEV_URL;
  }

  function getCapacitor() {
    return typeof globalScope !== 'undefined' && globalScope && globalScope.Capacitor
      ? globalScope.Capacitor
      : null;
  }

  function getPreferencesPlugin() {
    var cap = getCapacitor();
    return cap && cap.Plugins && cap.Plugins.Preferences ? cap.Plugins.Preferences : null;
  }

  function hideSplashScreenSafely() {
    var cap = getCapacitor();
    if (
      cap &&
      cap.Plugins &&
      cap.Plugins.SplashScreen &&
      typeof cap.Plugins.SplashScreen.hide === 'function'
    ) {
      try {
        cap.Plugins.SplashScreen.hide();
      } catch (_err) {
        // Ignore splash hide errors on non-native preview
      }
    }
  }

  function normalizeServerUrl(raw, releaseLocked) {
    var locked = isReleaseLocked(releaseLocked);
    var trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (!trimmed || hasControlChars(trimmed) || trimmed.indexOf('\\') !== -1) {
      return null;
    }
    try {
      var parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        return null;
      }
      var protocol = parsed.protocol.toLowerCase();
      if (locked) {
        if (protocol !== 'https:') {
          return null;
        }
        if (parsed.port && parsed.port !== '443') {
          return null;
        }
        if (!isTrustedProductionHost(parsed.hostname)) {
          return null;
        }
      } else if (protocol !== 'http:' && protocol !== 'https:') {
        return null;
      }
      return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    } catch (_err) {
      return null;
    }
  }

  function hasUnsafePathSegments(rawPath) {
    var pathOnly = String(rawPath || '').split(/[?#]/)[0];
    if (!pathOnly) {
      return false;
    }
    if (pathOnly.indexOf('\\') !== -1) {
      return true;
    }
    var decoded = pathOnly;
    try {
      decoded = decodeURIComponent(pathOnly);
    } catch (_err) {
      return true;
    }
    if (decoded.indexOf('\\') !== -1) {
      return true;
    }

    var candidates = [pathOnly, decoded];
    for (var c = 0; c < candidates.length; c += 1) {
      var segments = candidates[c].split('/');
      for (var i = 0; i < segments.length; i += 1) {
        if (segments[i] === '..') {
          return true;
        }
      }
    }
    return false;
  }

  function normalizeDeepLinkPath(rawUrl) {
    if (typeof rawUrl !== 'string') {
      return '';
    }
    var trimmed = rawUrl.trim();
    if (!trimmed || hasControlChars(trimmed) || trimmed.indexOf('\\') !== -1) {
      return '';
    }
    if (trimmed.indexOf('//') === 0) {
      return '';
    }

    // Check raw path segment before WHATWG URL collapses dot-segments (e.g. /a/../../etc/passwd)
    var rawPathPortion = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
    if (rawPathPortion.indexOf('//') === 0 || hasUnsafePathSegments(rawPathPortion)) {
      return '';
    }

    try {
      var parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        return '';
      }

      var protocol = parsed.protocol.toLowerCase();

      if (protocol === 'tryvibe:') {
        if (parsed.port) {
          return '';
        }
        var hostPart = parsed.hostname ? '/' + parsed.hostname : '';
        var pathPart = parsed.pathname === '/' && hostPart ? '' : parsed.pathname;
        var combined = (hostPart + pathPart || '/').replace(/\/{2,}/g, '/');
        if (combined.charAt(0) !== '/' || combined.indexOf('//') === 0 || hasUnsafePathSegments(combined)) {
          return '';
        }
        return combined + parsed.search + parsed.hash;
      }

      if (protocol === 'https:') {
        if (parsed.port && parsed.port !== '443') {
          return '';
        }
        if (!isVerifiedAppLinkHost(parsed.hostname)) {
          return '';
        }
        var appPath = parsed.pathname || '/';
        if (appPath.charAt(0) !== '/' || appPath.indexOf('//') === 0 || hasUnsafePathSegments(appPath)) {
          return '';
        }
        return appPath + parsed.search + parsed.hash;
      }

      return '';
    } catch (_err) {
      return '';
    }
  }

  var exportedApi = {
    DEFAULT_PRODUCTION_URL: DEFAULT_PRODUCTION_URL,
    DEFAULT_DEV_URL: DEFAULT_DEV_URL,
    VERIFIED_APP_LINK_HOSTS: VERIFIED_APP_LINK_HOSTS.slice(),
    isReleaseLocked: isReleaseLocked,
    getDefaultServerUrl: getDefaultServerUrl,
    isTrustedProductionHost: isTrustedProductionHost,
    normalizeServerUrl: normalizeServerUrl,
    normalizeDeepLinkPath: normalizeDeepLinkPath,
  };

  if (typeof globalScope !== 'undefined' && globalScope) {
    globalScope.__TRYVIBE_BOOT__ = exportedApi;
  }
  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = exportedApi;
  }

  // Skip DOM bootstrap when evaluated in non-browser test runners (Node / Vitest)
  if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') {
    return;
  }

  var spinnerEl = document.getElementById('spinner');
  var statusDotEl = document.getElementById('status-dot');
  var statusTextEl = document.getElementById('status-text');
  var setupPanelEl = document.getElementById('setup-panel');
  var releaseRetryPanelEl = document.getElementById('release-retry-panel');
  var releaseErrorMsgEl = document.getElementById('release-error-msg');
  var releaseRetryBtnEl = document.getElementById('release-retry-btn');
  var inputEl = document.getElementById('server-url-input');
  var errorMsgEl = document.getElementById('error-msg');
  var connectBtnEl = document.getElementById('connect-btn');
  var retryBtnEl = document.getElementById('retry-btn');
  var footerMetaEl = document.getElementById('footer-meta');
  var presetButtons = document.querySelectorAll('[data-preset]');

  function applyReleaseLockUi() {
    if (setupPanelEl) {
      setupPanelEl.classList.remove('visible');
      setupPanelEl.setAttribute('hidden', 'hidden');
      setupPanelEl.setAttribute('aria-hidden', 'true');
    }
    if (inputEl) {
      inputEl.value = DEFAULT_PRODUCTION_URL;
      inputEl.readOnly = true;
      inputEl.disabled = true;
    }
    if (connectBtnEl) {
      connectBtnEl.disabled = true;
    }
    for (var i = 0; i < presetButtons.length; i += 1) {
      presetButtons[i].disabled = true;
      presetButtons[i].setAttribute('hidden', 'hidden');
    }
  }

  async function readSavedServerUrl() {
    if (isReleaseLocked()) {
      return DEFAULT_PRODUCTION_URL;
    }

    var prefs = getPreferencesPlugin();
    if (prefs && typeof prefs.get === 'function') {
      try {
        var result = await prefs.get({ key: STORAGE_KEY });
        if (result && result.value) {
          var normalized = normalizeServerUrl(result.value, false);
          if (normalized) {
            return normalized;
          }
        }
      } catch (_err) {
        // Fall through to localStorage fallback
      }
    }

    try {
      var fallback = globalScope.localStorage.getItem(STORAGE_KEY);
      var normalizedFallback = normalizeServerUrl(fallback, false);
      if (normalizedFallback) {
        return normalizedFallback;
      }
    } catch (_err) {
      // Storage unavailable
    }

    return DEFAULT_DEV_URL;
  }

  async function saveServerUrl(url) {
    if (isReleaseLocked()) {
      return;
    }
    var prefs = getPreferencesPlugin();
    if (prefs && typeof prefs.set === 'function') {
      try {
        await prefs.set({ key: STORAGE_KEY, value: url });
      } catch (_err) {
        // Continue to localStorage mirror
      }
    }
    try {
      globalScope.localStorage.setItem(STORAGE_KEY, url);
    } catch (_err) {
      // Ignore storage quota / privacy mode errors
    }
  }

  function setBusyState(message) {
    if (spinnerEl) spinnerEl.classList.remove('hidden');
    if (statusDotEl) statusDotEl.classList.remove('visible', 'error');
    if (statusTextEl) statusTextEl.textContent = message;
    if (errorMsgEl) errorMsgEl.textContent = '';
    if (releaseErrorMsgEl) releaseErrorMsgEl.textContent = '';
    if (connectBtnEl) connectBtnEl.disabled = true;
    if (retryBtnEl) retryBtnEl.disabled = true;
    if (releaseRetryBtnEl) releaseRetryBtnEl.disabled = true;
  }

  function setErrorState(statusMessage, detailMessage) {
    if (spinnerEl) spinnerEl.classList.add('hidden');
    if (statusDotEl) statusDotEl.classList.add('visible', 'error');
    if (statusTextEl) statusTextEl.textContent = statusMessage;

    if (isReleaseLocked()) {
      applyReleaseLockUi();
      if (releaseErrorMsgEl) releaseErrorMsgEl.textContent = detailMessage || '';
      if (releaseRetryPanelEl) {
        releaseRetryPanelEl.removeAttribute('hidden');
        releaseRetryPanelEl.classList.add('visible');
      }
      if (releaseRetryBtnEl) releaseRetryBtnEl.disabled = false;
    } else {
      if (errorMsgEl) errorMsgEl.textContent = detailMessage || '';
      if (setupPanelEl) setupPanelEl.classList.add('visible');
      if (connectBtnEl) connectBtnEl.disabled = false;
      if (retryBtnEl) retryBtnEl.disabled = false;
    }

    hideSplashScreenSafely();
  }

  function setSuccessState(message) {
    if (spinnerEl) spinnerEl.classList.add('hidden');
    if (statusDotEl) {
      statusDotEl.classList.remove('error');
      statusDotEl.classList.add('visible');
    }
    if (statusTextEl) statusTextEl.textContent = message;
  }

  async function probeStorefront(baseUrl) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timerId = controller
      ? setTimeout(function () {
          controller.abort();
        }, PROBE_TIMEOUT_MS)
      : null;

    try {
      var probeUrl = baseUrl + '/manifest.webmanifest';
      var response = await fetch(probeUrl, {
        method: 'GET',
        mode: 'no-cors',
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });

      if (response.type === 'opaque') {
        return true;
      }
      return response.ok || (response.status >= 200 && response.status < 400);
    } catch (_err) {
      return false;
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    }
  }

  async function connectToServer(rawUrl, persist) {
    var locked = isReleaseLocked();
    var candidateUrl = locked ? DEFAULT_PRODUCTION_URL : rawUrl;
    var targetBase = normalizeServerUrl(candidateUrl, locked);

    if (!targetBase) {
      setErrorState(
        'Địa chỉ máy chủ chưa hợp lệ.',
        locked
          ? 'Bản phát hành chỉ cho phép kết nối HTTPS tới tryvibe.vn.'
          : 'Vui lòng nhập URL bắt đầu bằng http:// hoặc https:// (ví dụ http://10.0.2.2:3000).',
      );
      return;
    }

    if (inputEl) {
      inputEl.value = targetBase;
    }
    if (persist && !locked) {
      await saveServerUrl(targetBase);
    }

    setBusyState('Đang kết nối tới ' + targetBase + ' ...');

    var reachable = await probeStorefront(targetBase);
    if (reachable) {
      var destination = pendingDeepLinkPath ? targetBase + pendingDeepLinkPath : targetBase;
      setSuccessState('Đã kết nối · Đang mở TryVibe Atelier...');
      globalScope.location.replace(destination);
      return;
    }

    setErrorState(
      'Chưa kết nối được tới ' + targetBase,
      locked
        ? 'Không thể kết nối tới máy chủ TryVibe. Vui lòng kiểm tra kết nối mạng (Wi-Fi/4G) và thử lại.'
        : 'Hãy chắc chắn Storefront (:3000) đang chạy hoặc kiểm tra IP LAN cùng mạng Wi-Fi.',
    );
  }

  function attachDeepLinkCapture() {
    var cap = getCapacitor();
    var appPlugin = cap && cap.Plugins && cap.Plugins.App ? cap.Plugins.App : null;
    if (appPlugin && typeof appPlugin.addListener === 'function') {
      try {
        appPlugin.addListener('appUrlOpen', function (event) {
          var route = normalizeDeepLinkPath(event && event.url);
          if (route) {
            pendingDeepLinkPath = route;
          }
        });
      } catch (_err) {
        // Ignore if App plugin is not registered
      }
    }
  }

  async function init() {
    var locked = isReleaseLocked();
    var cap = getCapacitor();
    var platform = cap && typeof cap.getPlatform === 'function' ? cap.getPlatform() : 'web';
    if (footerMetaEl) {
      footerMetaEl.textContent =
        'TryVibe Capacitor · ' +
        String(platform).toUpperCase() +
        (locked ? ' · RELEASE' : ' · DEV') +
        ' · v3.0';
    }

    attachDeepLinkCapture();

    if (locked) {
      applyReleaseLockUi();
      if (releaseRetryBtnEl) {
        releaseRetryBtnEl.addEventListener('click', function () {
          connectToServer(DEFAULT_PRODUCTION_URL, false);
        });
      }
      await connectToServer(DEFAULT_PRODUCTION_URL, false);
      return;
    }

    if (setupPanelEl) {
      setupPanelEl.addEventListener('submit', function (event) {
        event.preventDefault();
        connectToServer(inputEl ? inputEl.value : DEFAULT_DEV_URL, true);
      });
    }

    if (retryBtnEl) {
      retryBtnEl.addEventListener('click', function () {
        connectToServer((inputEl && inputEl.value) || DEFAULT_DEV_URL, false);
      });
    }

    for (var i = 0; i < presetButtons.length; i += 1) {
      presetButtons[i].addEventListener('click', function (event) {
        var preset = event.currentTarget.getAttribute('data-preset');
        if (preset) {
          if (inputEl) inputEl.value = preset;
          connectToServer(preset, true);
        }
      });
    }

    var savedUrl = await readSavedServerUrl();
    if (inputEl) inputEl.value = savedUrl;
    await connectToServer(savedUrl, false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
