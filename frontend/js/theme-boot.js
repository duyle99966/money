/* Zero-FOUC early theme loader & static anti-framing guard (extracted from inline script for strict CSP) */
(function () {
  try {
    if (typeof window !== 'undefined' && window.top && window.self && window.top !== window.self) {
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.setAttribute('hidden', '');
      }
      window.top.location = window.self.location.href;
    }
  } catch (_) {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.setAttribute('hidden', '');
    }
  }
  try {
    var sRaw = localStorage.getItem('sochung.session');
    var sObj = sRaw ? JSON.parse(sRaw) : null;
    var u = (sObj && (sObj.v === 2 || sObj.v === 3) && sObj.u) ? String(sObj.u) : '';
    var pref = (u && localStorage.getItem('sochung.theme.' + u)) || localStorage.getItem('sochung.theme') || 'obsidian';
    var eff = pref === 'auto'
      ? (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'ivory' : 'obsidian')
      : pref;
    var map = {
      ivory: ['#F2EFE9', 'light'],
      nordic: ['#EFF2F5', 'light'],
      matcha: ['#EFF2EE', 'light'],
      sakura: ['#F4EFEF', 'light'],
      ocean: ['#0B1017', 'dark']
    };
    if (map[eff]) {
      document.documentElement.setAttribute('data-theme', eff);
      document.documentElement.setAttribute('data-scheme', map[eff][1]);
      var tc = document.querySelector('meta[name="theme-color"]');
      var cs = document.querySelector('meta[name="color-scheme"]');
      if (tc) tc.setAttribute('content', map[eff][0]);
      if (cs) cs.setAttribute('content', map[eff][1]);
    }
  } catch (_) {}

  // Thông báo rõ ràng nếu người dùng mở nhầm trực tiếp file:// (trình duyệt chặn ES Module & WebAssembly)
  if (typeof location !== 'undefined' && location.protocol === 'file:') {
    window.addEventListener('DOMContentLoaded', function () {
      var errBox = document.getElementById('loginErr');
      if (errBox && !errBox.innerHTML) {
        errBox.innerHTML =
          '<div class="err"><b>Không thể chạy trực tiếp qua file://</b><br>' +
          'Trình duyệt chặn ES Module, Web Worker và WebAssembly khi mở file trực tiếp.<br>' +
          'Hãy nhấp đúp vào file <b>MO_WEB.bat</b> trong thư mục này (hoặc chạy <code>node backend/server/start-web.mjs</code>) để mở web tại <code>http://127.0.0.1:4173</code>.</div>';
      }
    });
  }
})();
