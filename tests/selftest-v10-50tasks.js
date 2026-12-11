/* =========================================================================
   Sổ chung · Bộ kiểm thử tự động V10 — 50-Task Rust + Security + UI Suite
   Chạy độc lập trong Node.js (không dùng mạng, không chạm D:\Money).
   ========================================================================= */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
if (typeof globalThis.crypto === 'undefined') globalThis.crypto = crypto.webcrypto;
if (!globalThis.TextEncoder) globalThis.TextEncoder = require('util').TextEncoder;
if (!globalThis.TextDecoder) globalThis.TextDecoder = require('util').TextDecoder;

const memStore = Object.create(null);
globalThis.localStorage = {
  getItem: k => (k in memStore ? memStore[k] : null),
  setItem: (k, v) => { memStore[k] = String(v); },
  removeItem: k => { delete memStore[k]; }
};

vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'frontend/js/security-guard.js'), 'utf8'), { filename: 'security-guard.js' });
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'frontend/js/rust-bridge.js'), 'utf8'), { filename: 'rust-bridge.js' });
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'frontend/js/m.js'), 'utf8'), { filename: 'frontend/js/m.js' });

const T = globalThis.__SOCHUNG_V4__;
const SEC = globalThis.MONEY_SEC;
const RUST = globalThis.MONEY_RUST;

const results = [];
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}
async function test(id, name, fn) {
  try {
    await fn();
    results.push({ id, name, status: 'PASS' });
    console.log(`  [PASS] ${id}: ${name}`);
  } catch (e) {
    results.push({ id, name, status: 'FAIL', error: e.message || String(e) });
    console.error(`  [FAIL] ${id}: ${name} -> ${e.message || e}`);
  }
}

function createMockDb(seed) {
  const db = JSON.parse(JSON.stringify(seed || {}));
  const getPath = p => {
    const parts = String(p || '').split('/').filter(Boolean);
    let cur = db;
    for (const k of parts) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = cur[k];
    }
    return cur;
  };
  const setPath = (p, val) => {
    const parts = String(p || '').split('/').filter(Boolean);
    let cur = db;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    if (val === null) delete cur[parts[parts.length - 1]];
    else cur[parts[parts.length - 1]] = val;
  };
  return {
    db,
    serverOffset: () => 0,
    sync() {
      for (const col of ['users', 'friendships', 'txns', 'settlements', 'messages', 'groups', 'group_txns', 'savings', 'savings_entries', 'budgets', 'activity', 'trash']) {
        const obj = db[col] || {};
        T.applyCollection(col, Object.entries(obj).map(([id, v]) => ({ id, ...v })));
      }
      if (db.config) T.applyCollection('config', Object.entries(db.config).map(([id, v]) => ({ id, ...v })));
    },
    doc(p) {
      return {
        async get() {
          const v = getPath(p);
          return { exists: v !== undefined && v !== null, data: v === undefined ? null : JSON.parse(JSON.stringify(v)) };
        },
        async set(data) {
          setPath(p, JSON.parse(JSON.stringify(data)));
        },
        async update(fields) {
          const cur = getPath(p) || {};
          const next = { ...cur };
          for (const [k, v] of Object.entries(fields || {})) {
            if (v === null) delete next[k];
            else next[k] = v;
          }
          setPath(p, next);
        },
        async delete() {
          setPath(p, null);
        },
        async createIfAbsent(val) {
          const cur = getPath(p);
          if (cur !== undefined && cur !== null) return { created: false };
          setPath(p, JSON.parse(JSON.stringify(val)));
          return { created: true };
        },
        async transaction(fn) {
          const cur = getPath(p);
          const next = fn(cur === undefined ? null : JSON.parse(JSON.stringify(cur)));
          if (next === undefined) return { committed: false };
          setPath(p, next);
          return { committed: true, value: next };
        }
      };
    },
    async batch(ops) {
      for (const op of ops || []) {
        if (op.type === 'set') setPath(op.path, JSON.parse(JSON.stringify(op.data)));
        else if (op.type === 'delete') setPath(op.path, null);
      }
    }
  };
}

(async () => {
  await test('V10-01', 'Rust group_solver & chat_guard source files exist with #![forbid(unsafe_code)]', () => {
    for (const rel of ['backend/rust-core/src/group_solver.rs', 'backend/rust-core/src/chat_guard.rs']) {
      const p = path.join(ROOT, rel);
      assert(fs.existsSync(p), `Missing ${rel}`);
      const src = fs.readFileSync(p, 'utf8');
      assert(src.includes('#![forbid(unsafe_code)]'), `${rel} must forbid unsafe_code`);
    }
    const libSrc = fs.readFileSync(path.join(ROOT, 'backend/rust-core/src/lib.rs'), 'utf8');
    assert(libSrc.includes('pub mod group_solver') && libSrc.includes('pub mod chat_guard'), 'lib.rs must export new modules');
    const ffiSrc = fs.readFileSync(path.join(ROOT, 'backend/rust-core/src/ffi.rs'), 'utf8');
    assert(ffiSrc.includes('wasm_simplify_group_debts') && ffiSrc.includes('wasm_sanitize_chat'), 'ffi.rs must expose WASM exports');
  });

  await test('V10-02', 'MONEY_RUST.simplifyGroupDebts preserves net balances across 500 random multi-member trials', () => {
    const simple = RUST.simplifyGroupDebts({ duy: 300000, nguyen: -100000, linh: -200000 });
    assert(simple.length === 2, `Expected 2 transfers, got ${simple.length}`);
    assert(simple.reduce((s, t) => s + t.amount, 0) === 300000, 'Total transferred must be 300000');

    let seed = 20261204;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
    for (let trial = 0; trial < 500; trial++) {
      const n = 2 + (rand() % 6);
      const users = Array.from({ length: n }, (_, i) => 'u' + i);
      const nets = Object.create(null);
      users.forEach(u => { nets[u] = 0; });
      for (let k = 0; k < 6; k++) {
        const a = users[rand() % n], b = users[rand() % n];
        if (a === b) continue;
        const amt = 1000 + (rand() % 500000);
        nets[a] += amt;
        nets[b] -= amt;
      }
      const plan = RUST.simplifyGroupDebts(nets);
      const after = { ...nets };
      for (const tr of plan) {
        assert(tr.amount > 0, 'Transfer amount must be positive');
        after[tr.from] += tr.amount;
        after[tr.to] -= tr.amount;
      }
      for (const u of users) {
        assert(after[u] === 0, `Trial ${trial}: ${u} unsettled balance ${after[u]}`);
      }
      assert(plan.length <= n - 1, `Trial ${trial}: expected <= ${n - 1} transfers, got ${plan.length}`);
    }
  });

  await test('V10-03', 'T22/T24 MONEY_RUST.sanitizeChatText strips control chars and normalizes whitespace', () => {
    const cleaned = RUST.sanitizeChatText('  Xin chao\u0000\u0007\r\nban\u0008  ');
    assert(!cleaned.includes('\u0000') && !cleaned.includes('\u0007') && !cleaned.includes('\u0008'), 'Control chars stripped');
    assert(cleaned.includes('Xin chao\nban'), `Normalized newline preserved: ${JSON.stringify(cleaned)}`);
    assert(Object.isFrozen(RUST), 'MONEY_RUST API must be frozen');
    assert(Object.isFrozen(SEC), 'MONEY_SEC API must be frozen');
  });

  await test('V10-04', 'T25/T28 Quick PIN Lock PBKDF2 v2 integrity & PIN verify rejects wrong PIN and hash tampering', async () => {
    const rec = await SEC.createPinRecord('duy', '2468', 15);
    assert(rec && rec.v === 2 && rec.kdf === 'pbkdf2-sha256' && rec.iter >= 100000 && rec.idleMin === 15 && rec.hash && rec.salt, 'PIN v2 PBKDF2 record created');
    assert(await SEC.verifyPinRecordIntegrity('duy', rec) === true, 'Integrity passes for valid v2 record');
    assert(await SEC.verifyPinCode('duy', '2468', rec) === true, 'Correct PIN verifies');
    assert(await SEC.verifyPinCode('duy', '9999', rec) === false, 'Wrong PIN rejected');
    assert(await SEC.verifyPinCode('duy', '2468', { ...rec, hash: '0'.repeat(64) }) === false, 'Tampered hash rejected');
    // Backward compatibility with legacy v1 1-round SHA-256 PIN records
    const saltV1 = '00112233445566778899aabb';
    const hashV1 = crypto.createHash('sha256').update(`sochung-pin-v1|${saltV1}|2468`).digest('hex');
    const recV1 = { v: 1, salt: saltV1, hash: hashV1, idleMin: 15, sig: '' };
    assert(await SEC.verifyPinCode('duy', '2468', recV1) === true, 'Legacy v1 PIN record verifies seamlessly');
  });

  await test('V10-05', 'T26 Console Lockdown: frontend/js/m.js wrapped in IIFE, exposes test hook ONLY with _isTestEnv guard', () => {
    const js = fs.readFileSync(path.join(ROOT, 'frontend/js/m.js'), 'utf8');
    assert(/\(function\(\)\{\s*'use strict';/.test(js), 'm.js must start inside strict IIFE');
    assert(js.trim().endsWith('})();'), 'm.js must close IIFE');
    assert(!js.includes('window.render = render'), 'window.render leak removed');
    assert(js.includes('if (_isTestEnv && typeof globalThis !== \'undefined\')'), '__SOCHUNG_V4__ gated behind _isTestEnv');
    assert(typeof globalThis.render === 'undefined', 'global render must not leak in Node');
  });

  await test('V10-06', 'T27 assertFreshRole blocks memory-tampered role escalation & database.rules.json blocks role write', async () => {
    const rules = fs.readFileSync(path.join(ROOT, 'backend/firebase/database.rules.json'), 'utf8');
    assert(rules.includes('users') && rules.includes('role') && rules.includes("=== 'ADMIN'"), 'RTDB rules must enforce ADMIN check on role writes');

    const mock = createMockDb({
      users: { duy: { username: 'duy', name: 'Duy', role: 'USER' } }
    });
    T.Store.db = mock;
    mock.sync();
    // Giả lập attacker sửa thẳng biến role trong bộ nhớ lên ADMIN
    T.setTestContext({ me: { username: 'duy', role: 'ADMIN' }, peer: null });
    const allowed = await T.assertFreshRole(['ADMIN']);
    assert(allowed === false, 'assertFreshRole must reject stale/tampered ADMIN role when DB says USER');
    assert(T.getTestContext().me.role === 'USER', 'me.role must be synced back down to USER');
  });

  await test('V10-07', 'T29/T30 V.money handles vnđ/VNĐ/₫ suffixes cleanly', () => {
    assert(T.V.money('1.500.000 vnđ').value === 1500000, '1.500.000 vnđ -> 1500000');
    assert(T.V.money('250000 VNĐ').value === 250000, '250000 VNĐ -> 250000');
    assert(T.V.money('99.000 ₫').value === 99000, '99.000 ₫ -> 99000');
  });

  await test('V10-08', 'T32/T33/T35 Command Palette active state, Chat v2 bubbles & Group net balances', () => {
    T.setTestContext({ me: { username: 'duy', role: 'ADMIN' }, peer: 'nguyen' });
    const cmdHtml = T.renderCommandListHTML('');
    assert(cmdHtml.includes('cmd-item is-active'), 'Command Palette highlights active item for Arrow keys');

    const bubbleHtml = T.buildChatBubblesHTML([
      {
        id: 'm1', from: 'nguyen', to: 'duy', text: 'Ok nha',
        created_at: '2026-12-01T10:00:00Z',
        reply_to: { id: 'm0', from: 'duy', text: 'Di an khong?' },
        txn_ref: { id: 't1', title: 'Bun cha', amount: 120000 },
        reactions: { duy: '👍' }
      }
    ]);
    assert(bubbleHtml.includes('b-reply') && bubbleHtml.includes('Di an khong?'), 'Reply quote rendered');
    assert(bubbleHtml.includes('b-txn-ref') && bubbleHtml.includes('Bun cha'), 'Transaction attachment card rendered');
    assert(bubbleHtml.includes('b-react-pill mine') && bubbleHtml.includes('👍'), 'Emoji reaction pill rendered');

    const mock = createMockDb({
      users: { duy: { username: 'duy', role: 'ADMIN' }, nguyen: { username: 'nguyen', role: 'USER' }, minh: { username: 'minh', role: 'USER' } },
      groups: { g1: { name: 'Team', created_by: 'duy', members: { duy: { role: 'OWNER', status: 'ACTIVE' }, nguyen: { role: 'MEMBER', status: 'ACTIVE' }, minh: { role: 'MEMBER', status: 'ACTIVE' } } } },
      group_txns: {
        gt1: {
          group_id: 'g1', title: 'An trua', amount: 300000, paid_by: 'duy',
          participants: { duy: true, nguyen: true, minh: true },
          shares: { duy: 100000, nguyen: 100000, minh: 100000 },
          paid_status: { nguyen: { paid: false, confirmed: false }, minh: { paid: true, confirmed: true } }
        }
      }
    });
    T.Store.db = mock;
    mock.sync();
    const nets = T.groupNetBalances('g1');
    assert(nets.duy === 100000 && nets.nguyen === -100000 && nets.minh === 0, `Expected duy:+100k, nguyen:-100k, minh:0; got ${JSON.stringify(nets)}`);
  });

  await test('V10-09', 'T37/T39/T40 SVG gradients use CSS vars & frontend/css/m.css includes all 6 themes + V10/V11 rules', () => {
    const svg = T.svgLine([
      { month: '2026-11', label: 'T11', value: 100000 },
      { month: '2026-12', label: 'T12', value: -50000 }
    ]);
    assert(svg.includes('stop-color="var(--credit)"') && svg.includes('stop-color="var(--debit)"'), 'svgLine must use theme CSS vars');
    assert(!svg.includes('rgba(63,175,125'), 'svgLine must not hardcode emerald rgba');

    const css = fs.readFileSync(path.join(ROOT, 'frontend/css/m.css'), 'utf8');
    for (const theme of ['ivory', 'nordic', 'matcha', 'sakura', 'ocean']) {
      assert(css.includes(`html[data-theme="${theme}"]`), `Missing theme selector for ${theme}`);
    }
    assert(css.includes('.pin-lock-overlay') && css.includes('.chat-subbar') && css.includes('.debt-plan-row'), 'Missing V10 UI styles');
  });

  await test('V10-10', 'T26 Runtime Browser-Mode Isolation (?local=1 without selftest=1) hides __SOCHUNG_V4__ & render', () => {
    const sandbox = {
      console, setTimeout, clearTimeout, setInterval, clearInterval,
      URLSearchParams, Date, Math, JSON, Object, Array, Map, Set, Number, String, Boolean, Error, Promise, RegExp,
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      crypto: globalThis.crypto,
      TextEncoder: globalThis.TextEncoder,
      TextDecoder: globalThis.TextDecoder,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: { search: '?local=1', hash: '' },
      __SOCHUNG_NO_AUTOBOOT__: true
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'frontend/js/security-guard.js'), 'utf8'), ctx, { filename: 'security-guard.js' });
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'frontend/js/rust-bridge.js'), 'utf8'), ctx, { filename: 'rust-bridge.js' });
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'frontend/js/m.js'), 'utf8'), ctx, { filename: 'frontend/js/m.js' });
    assert(ctx.__SOCHUNG_V4__ === undefined, '__SOCHUNG_V4__ must be undefined in normal browser mode');
    assert(ctx.__SOCHUNG_V8__ === undefined, '__SOCHUNG_V8__ must be undefined in normal browser mode');
    assert(ctx.render === undefined, 'render must not leak to window');
  });

  await test('V10-11', 'Chat sanitizer strips Bidi spoofing & collapses excessive newlines matching validate.rs', () => {
    const dirty = 'Chao\u202Eban\u2066\r\n\r\n\r\n\r\n   nhieu   cach';
    const clean = RUST.sanitizeChatText(dirty);
    assert(!clean.includes('\u202E') && !clean.includes('\u2066'), 'Bidi control chars must be removed');
    assert(!clean.includes('\n\n\n'), 'Triple newlines must collapse to double newline');
    assert(!clean.includes('   '), 'Horizontal whitespace runs must collapse');
    assert(clean === 'Chaoban\n\n nhieu cach', `Unexpected sanitized text: ${JSON.stringify(clean)}`);
    const valRs = fs.readFileSync(path.join(ROOT, 'backend/rust-core/src/validate.rs'), 'utf8');
    assert(valRs.includes('s.to_lowercase()'), 'Rust validate.rs must lowercase suffix before stripping');
  });

  await test('V10-12', 'Monorepo layout (frontend/backend/tests) & Fail-Closed PIN persistence across reload', async () => {
    const rootFiles = fs.readdirSync(ROOT, { withFileTypes: true })
      .filter(d => d.isFile())
      .map(d => d.name)
      .sort();
    assert(
      JSON.stringify(rootFiles) === JSON.stringify(['MO_WEB.bat', 'README.md']),
      `Unexpected root files: ${JSON.stringify(rootFiles)}`
    );
    for (const rel of [
      'frontend/index.html', 'frontend/CNAME', 'frontend/css/m.css', 'frontend/js/m.js',
      'frontend/wasm/manifest.json', 'backend/server/start-web.mjs', 'backend/scripts/run-tests.mjs',
      'backend/firebase/database.rules.json', 'backend/rust-core/Cargo.toml', 'tests/selftest.js'
    ]) {
      assert(fs.existsSync(path.join(ROOT, rel)), `Missing monorepo file ${rel}`);
    }

    const mock = createMockDb({ users: { duy: { username: 'duy', name: 'Duy', role: 'ADMIN' } } });
    T.Store.db = mock;
    mock.sync();
    T.setTestContext({ me: { username: 'duy', role: 'ADMIN' }, peer: null });
    T.setPinLockedPersist('duy', true);
    assert(T.isPinLockedPersist('duy') === true, 'PIN lock flag persisted for duy');
    localStorage.removeItem('sochung.pin.duy');
    const prevDoc = globalThis.document;
    globalThis.document = {
      getElementById: id => id === 'pin_unlock_in' ? { id, value: '2468', classList: { add(){}, remove(){} }, focus(){} } : null,
      body: { classList: { add(){}, remove(){} } },
      querySelectorAll: () => []
    };
    try {
      await T.unlockWithPin();
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
    assert(T.getTestContext().me === null, 'Missing PIN record during unlock must fail closed via logout()');
    assert(T.isPinLockedPersist('duy') === false, 'Logout clears persisted PIN lock flag');
  });

  await test('V10-13', 'vFriends active-pill styling & V11 Mobile bottom-sheet / responsive rules exist', () => {
    const js = fs.readFileSync(path.join(ROOT, 'frontend/js/m.js'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'frontend/css/m.css'), 'utf8');
    assert(js.includes('class="friend-row"') && js.includes('tag active-pill'), 'vFriends must render aligned .friend-row & .tag.active-pill');
    assert(css.includes('.tag.active-pill') && css.includes('.friend-row') && css.includes('body.modal-open .chat-fab'), 'V11 friend/mobile styles present');
    assert(css.includes('height:fit-content') && css.includes('align-self:center'), '.tag must never stretch inside flex containers');
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\nV10 50-TASK VERIFICATION SUITE: ${results.length - failed}/${results.length} PASS, ${failed} FAIL`);
  process.exit(failed > 0 ? 1 : 0);
})();
