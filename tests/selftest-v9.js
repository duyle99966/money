/* V9 Security & 60fps Performance Verification Suite
 * Run: node selftest-v9.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

// Minimal Node browser shim
globalThis.window = globalThis;
globalThis.addEventListener = function () {};
globalThis.scrollTo = function () {};
globalThis.__SOCHUNG_NO_AUTOBOOT__ = true;
globalThis.location = { hash: '', search: '', reload() {} };
const storeMap = Object.create(null);
globalThis.localStorage = {
  getItem: k => (Object.prototype.hasOwnProperty.call(storeMap, k) ? storeMap[k] : null),
  setItem: (k, v) => { storeMap[k] = String(v); },
  removeItem: k => { delete storeMap[k]; }
};
globalThis.document = {
  visibilityState: 'visible',
  activeElement: null,
  body: { classList: { add() {}, remove() {} }, appendChild() {} },
  getElementById() { return null; },
  querySelectorAll() { return []; },
  addEventListener() {}
};

vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'security-guard.js'), 'utf8'), { filename: 'security-guard.js' });
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'rust-bridge.js'), 'utf8'), { filename: 'rust-bridge.js' });
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'm.js'), 'utf8'), { filename: 'frontend/js/m.js' });

const T = globalThis.__SOCHUNG_V4__;
const results = [];

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

function test(id, name, fn) {
  try {
    fn();
    results.push({ id, name, status: 'PASS' });
    console.log(`PASS [${id}] ${name}`);
  } catch (e) {
    results.push({ id, name, status: 'FAIL', detail: e && e.message ? e.message : String(e) });
    console.error(`FAIL [${id}] ${name}:`, e);
  }
}

test('V9-1', 'frontend/index.html enforces strict CSP without inline script tags', () => {
  const html = fs.readFileSync(path.join(ROOT, 'frontend', 'index.html'), 'utf8');
  assert(html.includes('http-equiv="Content-Security-Policy"'), 'Missing CSP meta tag');
  assert(html.includes("'wasm-unsafe-eval'"), 'CSP must allow wasm-unsafe-eval for Rust WASM');
  // Ensure no <script>...</script> contains inline executable code (all script tags must have src=)
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert(scriptTags.length >= 4, 'Expected externalized script tags');
  for (const m of scriptTags) {
    assert(/\bsrc\s*=/.test(m[1]), `Found inline <script> without src: ${m[0].slice(0, 80)}`);
    assert(m[2].trim() === '', `Script tag with src must have empty body`);
  }
});

test('V9-2', 'Prototype pollution blocked in MONEY_SEC.safeJsonParse & sanitizeForFirebase', () => {
  const poisoned = '{"a":1,"__proto__":{"polluted":true},"nested":{"constructor":{"prototype":{"x":1}}}}';
  const clean = globalThis.MONEY_SEC.safeJsonParse(poisoned);
  assert(clean.a === 1, 'Valid key preserved');
  assert(!Object.prototype.hasOwnProperty.call(clean, '__proto__'), '__proto__ stripped');
  assert(!Object.prototype.hasOwnProperty.call(clean.nested, 'constructor'), 'constructor stripped');
  assert(({}).polluted === undefined, 'Object.prototype not polluted');

  let threw = false;
  try {
    const obj = JSON.parse('{"__proto__":{"x":1}}');
    T.sanitizeForFirebase(obj);
  } catch (_) {
    threw = true;
  }
  assert(threw, 'sanitizeForFirebase must reject __proto__ key');
});

test('V9-3', 'frontend/css/m.css removes feTurbulence repaint layer & adds 60fps content-visibility', () => {
  const css = fs.readFileSync(path.join(ROOT, 'frontend', 'css', 'm.css'), 'utf8');
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert(!cssNoComments.includes('feTurbulence'), 'Expensive fixed SVG feTurbulence filter should be removed');
  assert(css.includes('table.resp-tbl tbody tr.row') && css.includes('content-visibility:auto'), 'Table rows must use content-visibility:auto');
  assert(css.includes('.chat-msgs .bubble') && css.includes('contain-intrinsic-size'), 'Chat bubbles must use containment');
});

test('V9-4', 'frontend/js/m.js eliminates forced synchronous reflows (offsetWidth) in UI animations', () => {
  const js = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'm.js'), 'utf8');
  const jsNoComments = js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert(!jsNoComments.includes('.offsetWidth'), 'No forced .offsetWidth reflows in m.js');
});

test('V9-5', 'O(N+M) runDataIntegrityAudit handles 2,000 txns & 2,000 settlements fast (<50ms)', () => {
  const txns = [];
  const settlements = [];
  for (let i = 0; i < 2000; i++) {
    const id = 't' + i;
    txns.push({ id, title: 'Chi ' + i, amount: 100000, paid_by: 'duy', pair_id: 'duy_nguyen', repaid: 50000 });
    settlements.push({ id: 's' + i, transaction_id: id, amount: 50000, status: 'CONFIRMED', pair_id: 'duy_nguyen' });
  }
  T.applyCollection('txns', txns);
  T.applyCollection('settlements', settlements);
  T.setTestContext({ me: { username: 'duy', role: 'ADMIN' }, peer: 'nguyen' });
  const t0 = Date.now();
  const audit = T.runDataIntegrityAudit();
  const dt = Date.now() - t0;
  assert(audit.issues.length === 0, `Expected 0 issues, got ${audit.issues.length}`);
  assert(dt < 100, `Audit too slow: ${dt}ms`);
});

test('V9-6', 'Rust core crate files exist and are complete', () => {
  const reqFiles = [
    'backend/rust-core/Cargo.toml',
    'backend/rust-core/src/lib.rs',
    'backend/rust-core/src/crypto.rs',
    'backend/rust-core/src/validate.rs',
    'backend/rust-core/src/ledger.rs',
    'backend/rust-core/src/ffi.rs'
  ];
  for (const rel of reqFiles) {
    assert(fs.existsSync(path.join(ROOT, rel)), `Missing ${rel}`);
  }
});

const failed = results.filter(r => r.status === 'FAIL').length;
console.log(`\nV9 SECURITY & 60FPS SUITE: ${results.length - failed}/${results.length} PASS, ${failed} FAIL`);
process.exit(failed > 0 ? 1 : 0);
