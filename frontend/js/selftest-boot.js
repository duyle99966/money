/* Conditional selftest loader (loopback + non-prod only, strict CSP compliant) */
(function () {
  if (typeof location === 'undefined') return;
  var host = String(location.hostname || '').toLowerCase();
  var isLoopback = !host || host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  if (!isLoopback || new URLSearchParams(location.search).get('selftest') !== '1') return;

  function wipeTestHooks() {
    window.__SOCHUNG_PROD__ = true;
    try {
      if (window.MONEY_RUST && typeof window.MONEY_RUST.disableTestHooksForProd === 'function') {
        window.MONEY_RUST.disableTestHooksForProd();
      }
    } catch (_) {}
    ['__SOCHUNG_V4__', '__SOCHUNG_V5__', '__SOCHUNG_V6__', '__SOCHUNG_V7__', '__SOCHUNG_V8__'].forEach(function (k) {
      try { delete window[k]; } catch (_) { window[k] = undefined; }
    });
  }

  window.addEventListener('DOMContentLoaded', function () {
    fetch('/api/health', { cache: 'no-store' })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .catch(function () { return null; })
      .then(function (h) {
        if (h && h.prod === true) {
          wipeTestHooks();
          return;
        }
        var s = document.createElement('script');
        s.src = '__selftest__/selftest.js?v=26&selftest=1';
        document.body.appendChild(s);
      });
  });
})();
