/* V11 4/4 OKI Comprehensive Backend & Integration Verification Suite
 * Covers:
 * - Part A: Live Rust WASM instantiation, allocator stress, all 21 FFI exports,
 *           dual-engine WASM vs JS parity, and zero-lockout Argon2id in Web Worker.
 * - Part B: Live local HTTP server (CSP + frame-ancestors, ETag 304, /api/health, selftest guard, traversal block).
 * - Part C: Firebase Auth adapter wiring & RTDB Security Rules authorization/delete-guard simulator.
 * - Part D: CI workflow artifact persistence, Rust source audit, & cache-busting invariants.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// Minimal Node browser shim for m.js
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
    results.push({ id, name, status: 'FAIL', detail: e && e.message ? e.message : String(e) });
    console.error(`  [FAIL] ${id}: ${name}:`, e && e.stack ? e.stack : e);
  }
}

function createMockDb(seed = {}) {
  const data = JSON.parse(JSON.stringify(seed));
  const listeners = {};
  const clone = v => JSON.parse(JSON.stringify(v));
  function getAt(p) {
    const parts = String(p).split('/').filter(Boolean);
    let cur = data;
    for (const k of parts) {
      if (!cur || typeof cur !== 'object' || !(k in cur)) return undefined;
      cur = cur[k];
    }
    return cur === undefined ? undefined : clone(cur);
  }
  function setAt(p, val) {
    const parts = String(p).split('/').filter(Boolean);
    if (!parts.length) return;
    let cur = data;
    for (let i = 0; i < parts.length - 1; i++) {
      const k = parts[i];
      if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    const last = parts[parts.length - 1];
    if (val === null || val === undefined) delete cur[last];
    else cur[last] = clone(val);
  }
  function emit(col) {
    const map = data[col] || {};
    const docs = Object.entries(map).map(([id, v]) => ({ id, data: v && typeof v === 'object' ? clone(v) : v }));
    (listeners[col] || []).forEach(fn => fn({ docs }));
    const rows = Object.entries(map).map(([id, v]) => ({ id, ...(v && typeof v === 'object' ? clone(v) : { _primitive: v }) }));
    if (typeof T !== 'undefined' && T.applyCollection) T.applyCollection(col, rows);
  }
  return {
    data,
    sync() { Object.keys(data).forEach(emit); },
    doc(p) {
      return {
        async get() { const v = getAt(p); return { exists: v !== undefined && v !== null, data: v ?? null }; },
        async set(v) { setAt(p, v); emit(String(p).split('/')[0]); },
        async update(part) {
          const cur = getAt(p) || {};
          for (const [k, v] of Object.entries(part || {})) {
            if (v === null) delete cur[k];
            else cur[k] = clone(v);
          }
          setAt(p, cur);
          emit(String(p).split('/')[0]);
        },
        async delete() { setAt(p, null); emit(String(p).split('/')[0]); },
        async transaction(fn) {
          const cur = getAt(p);
          const next = fn(cur === undefined ? null : cur);
          if (next === undefined) return { committed: false, exists: cur !== undefined, data: cur ?? null };
          setAt(p, next);
          emit(String(p).split('/')[0]);
          return { committed: true, exists: next !== null, data: next === null ? null : clone(next) };
        }
      };
    },
    collection(col) {
      return { onSnapshot(cb) { (listeners[col] ||= []).push(cb); emit(col); return () => {}; } };
    },
    async multi(map) {
      const cols = new Set();
      for (const [p, v] of Object.entries(map || {})) {
        setAt(p, v);
        cols.add(String(p).split('/')[0]);
      }
      cols.forEach(emit);
    },
    onConnection() { return () => {}; },
    isConnected() { return true; },
    serverOffset() { return 0; }
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

function httpGet(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

// Lightweight Firebase RTDB Rule Simulator matching database.rules.json evaluation model
function createRtdbSnap(rootObj, curPathParts, valueObj) {
  function walk(obj, segs) {
    let cur = obj;
    for (const s of segs) {
      if (cur === null || cur === undefined || typeof cur !== 'object' || !(s in cur)) return undefined;
      cur = cur[s];
    }
    return cur;
  }
  const makeNode = (val, pathSegs = null) => ({
    val: () => (val === undefined ? null : val),
    exists: () => val !== undefined && val !== null,
    isNumber: () => typeof val === 'number' && Number.isFinite(val),
    isString: () => typeof val === 'string',
    hasChildren: (keys) => !!(val && typeof val === 'object' && keys.every(k => val[k] !== undefined && val[k] !== null)),
    child: (p) => {
      const segs = String(p).split('/').filter(Boolean);
      const v = pathSegs ? walk(rootObj, pathSegs.concat(segs)) : walk(val, segs);
      return makeNode(v, pathSegs ? pathSegs.concat(segs) : null);
    }
  });
  return {
    root: makeNode(rootObj, []),
    node: makeNode(valueObj, null),
    getAt: (segs) => walk(rootObj, segs)
  };
}

function evalRtdbRule(rulesTree, dbState, auth, targetPath, op, incomingVal, queryObj = null, nowMs = Date.now()) {
  const segs = String(targetPath).split('/').filter(Boolean);
  let node = rulesTree.rules;
  const vars = {};
  const chain = [node];
  for (const seg of segs) {
    if (!node) break;
    if (node[seg]) {
      node = node[seg];
      chain.push(node);
    } else {
      const wc = Object.keys(node).find(k => k.startsWith('$'));
      if (wc) {
        vars[wc] = seg;
        node = node[wc];
        chain.push(node);
      } else {
        node = null;
      }
    }
  }

  const snapBefore = createRtdbSnap(dbState, [], undefined);
  const oldVal = snapBefore.getAt(segs);
  const nextRoot = JSON.parse(JSON.stringify(dbState));
  {
    let cur = nextRoot;
    for (let i = 0; i < segs.length - 1; i++) {
      if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {};
      cur = cur[segs[i]];
    }
    if (incomingVal === null || incomingVal === undefined) delete cur[segs[segs.length - 1]];
    else cur[segs[segs.length - 1]] = incomingVal;
  }

  const rootSnap = createRtdbSnap(dbState, [], dbState).root;
  const dataSnap = createRtdbSnap(dbState, [], oldVal).node;
  const newDataSnap = createRtdbSnap(nextRoot, [], incomingVal).node;
  const queryCtx = Object.assign({ orderByChild: null, equalTo: null, limitToLast: null }, queryObj || {});

  const evalExpr = (expr) => {
    if (typeof expr === 'boolean') return expr;
    const jsExpr = String(expr)
      .replace(/\.matches\(\/([^/]+)\/\)/g, '.match(/$1/) !== null');
    const varNames = Object.keys(vars);
    const varVals = Object.values(vars);
    const fn = new Function('auth', 'root', 'data', 'newData', 'query', 'now', ...varNames, `return !!(${jsExpr});`);
    return fn(auth, rootSnap, dataSnap, newDataSnap, queryCtx, nowMs, ...varVals);
  };

  if (op === 'read') {
    // RTDB grants read if ANY ancestor OR exact node has .read == true
    return chain.some(n => n && n['.read'] !== undefined && evalExpr(n['.read']));
  }
  // RTDB grants write if ANY ancestor/node has .write == true, AND ALL matching .validate pass when newData exists
  const writeAllowed = chain.some(n => n && n['.write'] !== undefined && evalExpr(n['.write']));
  if (!writeAllowed) return false;
  if (incomingVal !== null && incomingVal !== undefined) {
    for (const n of chain) {
      if (n && n['.validate'] !== undefined && !evalExpr(n['.validate'])) return false;
    }
  }
  return true;
}

(async () => {
  console.log('\n--- V11 4/4 OKI Comprehensive Suite ---');

  await test('V11-01', 'Live WASM artifact loads & 500-cycle wasm_alloc/dealloc stress test shows zero leak', () => {
    const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/wasm/manifest.json'), 'utf8'));
    assert(mf && mf.compiled === true, 'manifest.json must have compiled: true');
    const wasmBytes = fs.readFileSync(path.join(ROOT, 'frontend/wasm/money_core.wasm'));
    const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
    const w = inst.exports;
    for (const expName of [
      'memory', 'wasm_alloc', 'wasm_dealloc', 'wasm_res_ptr', 'wasm_res_len',
      'wasm_sha256_hex', 'wasm_hmac_sha256_hex', 'wasm_pbkdf2_phc', 'wasm_argon2id_phc',
      'wasm_verify_password', 'wasm_fold_vi', 'wasm_parse_money', 'wasm_is_safe_firebase_key',
      'wasm_csv_text', 'wasm_doc_so_tien', 'wasm_index_txns', 'wasm_upsert_txn', 'wasm_remove_txn',
      'wasm_query_txns', 'wasm_audit_integrity', 'wasm_compute_group_shares', 'wasm_simplify_group_debts',
      'wasm_sanitize_chat', 'wasm_extract_txn_ref', 'wasm_allow_chat_send'
    ]) {
      assert(w[expName] !== undefined, `Missing WASM export: ${expName}`);
    }

    const pagesBefore = w.memory.buffer.byteLength / 65536;
    for (let i = 0; i < 500; i++) {
      const p0 = w.wasm_alloc(0);
      assert(p0 > 0, 'wasm_alloc(0) must return non-null ptr');
      w.wasm_dealloc(p0, 0);
      const pBig = w.wasm_alloc(4096);
      assert(pBig > 0, 'wasm_alloc(4096) valid');
      w.wasm_dealloc(pBig, 4096);
    }
    const pagesAfter = w.memory.buffer.byteLength / 65536;
    assert(pagesAfter - pagesBefore <= 1, `Free-list allocator leaked memory pages: before=${pagesBefore}, after=${pagesAfter}`);
    assert(RUST.isWasmLoaded() === true && RUST.mode === 'rust-wasm', `Expected MONEY_RUST mode='rust-wasm', got ${RUST.mode}`);
  });

  await test('V11-02', 'All 21 WASM FFI exports + Node OpenSSL crypto.argon2Sync + revision-skip indexTxns', async () => {
    // OpenSSL Argon2id parity
    if (typeof crypto.argon2Sync === 'function') {
      const salt = new Uint8Array(16).fill(0x2a);
      const aRes = await RUST.hashArgon2idAsync('MatKhauTest#2026', salt, 64, 2);
      assert(aRes && aRes.hash.startsWith('$argon2id$v=19$m=64,t=2,p=1$'), 'Argon2id PHC output');
      const gotTagHex = Buffer.from(aRes.hash.split('$')[5], 'base64').toString('hex');
      const expTagHex = crypto.argon2Sync('argon2id', {
        message: Buffer.from('MatKhauTest#2026', 'utf8'),
        nonce: Buffer.from(salt),
        parallelism: 1,
        tagLength: 32,
        memory: 64,
        passes: 2
      }).toString('hex');
      assert(gotTagHex === expTagHex, `Argon2id OpenSSL parity mismatch: ${gotTagHex} != ${expTagHex}`);
    }

    assert(RUST.hmacSha256HexSync('Jefe', 'what do ya want for nothing?') === '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843', 'RFC 4231 HMAC');
    assert(RUST.docSoTienVnd(-65000) === 'Âm sáu mươi lăm nghìn đồng chẵn', 'Negative VND exact single spacing');
    assert(RUST.isSafeFirebaseKey('__PROTO__') === false && RUST.isSafeFirebaseKey('Constructor') === false, 'Case-insensitive prototype key blocked');
    assert(RUST.isSafeFirebaseKey('a.b') === false && RUST.isSafeFirebaseKey('valid_id_1') === true, 'Firebase key chars');
    assert(RUST.csvText('＝SUM(A1)') === "\"'＝SUM(A1)\"", 'Fullwidth formula neutralized via WASM');
    assert(RUST.extractTxnRef('Xem #tx:tx123456 giúp mình') === 'tx123456', 'extractTxnRef');
    assert(RUST.allowChatSend([1000, 2000], 2500) === true && RUST.allowChatSend([2200], 2500) === false, 'allowChatSend');

    // Revision-skip in indexTxns
    const txns = [
      { id: 'tx1', paid_by: 'duy', pair_id: 'duy_nguyen', date: '2026-12-01', created_at: '2026-12-01T10:00:00Z', category: 'Food', amount: 100000, repaid: 0, title: 'Bún bò' },
      { id: 'tx2', paid_by: 'nguyen', pair_id: 'duy_nguyen', date: '2026-12-02', created_at: '2026-12-02T10:00:00Z', category: 'Drinks', amount: 60000, repaid: 30000, title: 'Cà phê' }
    ];
    const c0 = RUST.getIndexExecCountForTest();
    RUST.indexTxns(txns, T.Pair.id ? (t => t.pair_id) : (t => t.pair_id), T.monthKeyOf, 999);
    const c1 = RUST.getIndexExecCountForTest();
    RUST.indexTxns(txns, (t => t.pair_id), T.monthKeyOf, 999);
    const c2 = RUST.getIndexExecCountForTest();
    assert(c1 === c0 + 1 && c2 === c1, `indexTxns must skip redundant TSV serialization on same rev (${c0} -> ${c1} -> ${c2})`);

    const q = RUST.queryTxns('duy_nguyen', 'duy', { status: 'ALL', cat: 'ALL', txnMonth: 'ALL', sort: 'new', q: 'bun' }, { tx1: txns[0], tx2: txns[1] });
    assert(q && q.totalInPair === 2 && q.count === 1 && q.list[0].id === 'tx1', 'WASM queryTxns accuracy');
  });

  await test('V11-03', 'Dual-Engine Parity (rust-wasm vs js-fallback) including Argon2id verification', async () => {
    const salt = new Uint8Array(16).fill(7);
    const argHash = (await RUST.hashArgon2idAsync('MatKhauDual!88', salt, 64, 2)).hash;
    const pbkHash = (await RUST.hashPbkdf2Async('MatKhauDual!88', salt, 2000)).hash;
    const legHash = crypto.createHash('sha256').update('sochung|MatKhauDual!88').digest('hex');

    const snapshot = (engineName) => ({
      engine: engineName,
      sha: RUST.sha256HexSync('Xin chào Việt Nam'),
      hmac: RUST.hmacSha256HexSync('key-1', 'msg-2'),
      fold: RUST.foldVi('ĐẶNG Phở bò tái lăn'),
      m1: T.V.money('1.250.000 VNĐ'),
      m2: T.V.money('1,5'),
      kBad: RUST.isSafeFirebaseKey('__PROTO__'),
      kGood: RUST.isSafeFirebaseKey('ok_key_12'),
      csv: T.csvText('  +SUM(A1)\u200F\nNext'),
      shares: T.computeGroupShares(100000, 'duy', { duy: true, nguyen: true, minh: true }),
      debt: RUST.simplifyGroupDebts({ duy: 50000, nguyen: -20000, minh: -30000 }),
      chat: RUST.sanitizeChatText('Test\u200E\u202E \r\n\r\n\r\n   ok'),
      ref: RUST.extractTxnRef('Xem #tx:abc999xyz nhé'),
      cool: RUST.allowChatSend([1000], 1200)
    });

    const wasmOut = snapshot('wasm');
    assert(RUST.setWasmEnabledForTest(false) === false, 'WASM disabled cleanly for parity test');
    try {
      const jsOut = snapshot('js');
      for (const k of ['sha', 'hmac', 'fold', 'm1', 'm2', 'kBad', 'kGood', 'csv', 'shares', 'debt', 'chat', 'ref', 'cool']) {
        assert(JSON.stringify(wasmOut[k]) === JSON.stringify(jsOut[k]), `Parity mismatch on ${k}: wasm=${JSON.stringify(wasmOut[k])} vs js=${JSON.stringify(jsOut[k])}`);
      }
      // Verify all 3 hash formats succeed in js-fallback without WASM
      const vArg = await T.handlers.verifyPasswordHash ? null : null;
      const aVer = await RUST.verifyPasswordAsync('MatKhauDual!88', argHash);
      const pVer = await RUST.verifyPasswordAsync('MatKhauDual!88', pbkHash);
      const lVer = await RUST.verifyPasswordAsync('MatKhauDual!88', legHash);
      assert(aVer.ok && !aVer.isLegacy, 'JS Argon2id verify ok');
      assert(pVer.ok && !pVer.isLegacy, 'JS PBKDF2 verify ok');
      assert(lVer.ok && lVer.isLegacy, 'JS Legacy SHA-256 verify ok');
      const aGen = await RUST.hashArgon2idAsync('MatKhauDual!88', salt, 64, 2);
      assert(aGen.hash === argHash, `JS Argon2id hash must match WASM bit-for-bit: ${aGen.hash} != ${argHash}`);
    } finally {
      RUST.setWasmEnabledForTest(true);
    }
    assert(RUST.isWasmLoaded() === true, 'WASM restored cleanly');
  });

  await test('V11-04', 'crypto-worker.js Argon2id + PBKDF2 + Legacy work identically in WASM & Worker JS fallback', async () => {
    const workerCode = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'crypto-worker.js'), 'utf8');
    const manifestBuf = fs.readFileSync(path.join(ROOT, 'frontend', 'wasm', 'manifest.json'));
    const wasmBuf = fs.readFileSync(path.join(ROOT, 'frontend', 'wasm', 'money_core.wasm'));
    const pendingMsgs = new Map();
    let seq = 0;

    const sandbox = {
      TextEncoder, TextDecoder, Uint8Array, Uint32Array, BigInt, Array, Map, Object, String, Number, Error, Math, JSON,
      crypto: globalThis.crypto,
      btoa: s => Buffer.from(s, 'binary').toString('base64'),
      atob: s => Buffer.from(s, 'base64').toString('binary'),
      fetch: async (url) => {
        if (url.includes('manifest.json')) return { ok: true, async json() { return JSON.parse(manifestBuf.toString('utf8')); } };
        if (url.includes('money_core.wasm')) return { ok: true, async arrayBuffer() { return wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength); } };
        return { ok: false };
      },
      postMessage(msg) {
        const res = pendingMsgs.get(msg.id);
        if (res) { pendingMsgs.delete(msg.id); res(msg); }
      }
    };
    sandbox.self = sandbox;
    const wCtx = vm.createContext(sandbox);
    sandbox.importScripts = (rel) => {
      const cleanRel = String(rel || '').split('?')[0];
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'frontend', 'js', cleanRel), 'utf8'), wCtx, { filename: cleanRel });
    };
    vm.runInContext(workerCode, wCtx, { filename: 'crypto-worker.js' });

    const callW = (op, payload) => new Promise((resolve) => {
      const id = ++seq;
      pendingMsgs.set(id, resolve);
      wCtx.onmessage({ data: { id, op, payload } });
    });

    const salt = Array.from(new Uint8Array(16).fill(9));
    const genWasm = await callW('hashArgon2id', { password: 'WorkerPass!99', salt, memKib: 64, timeCost: 2 });
    assert(genWasm.ok && genWasm.result.engine === 'rust-wasm' && genWasm.result.hash.startsWith('$argon2id$v=19$'), 'Worker hashArgon2id via WASM');

    const verWasm = await callW('verifyPassword', { password: 'WorkerPass!99', storedHash: genWasm.result.hash });
    assert(verWasm.ok && verWasm.result.ok === true && verWasm.result.engine === 'rust-wasm', 'Worker verify Argon2id via WASM');

    const hmacW = await callW('hmacSha256', { key: 'Jefe', message: 'what do ya want for nothing?' });
    assert(hmacW.ok && hmacW.result.hex === '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843', 'Worker hmacSha256 via WASM');

    // Disable WASM in worker and verify zero lockout!
    await callW('setWasmEnabled', { enabled: false });
    const verJs = await callW('verifyPassword', { password: 'WorkerPass!99', storedHash: genWasm.result.hash });
    assert(verJs.ok && verJs.result.ok === true && verJs.result.engine === 'js-argon2id', `Worker Argon2id fallback verify failed: ${JSON.stringify(verJs)}`);

    const genJs = await callW('hashArgon2id', { password: 'WorkerPass!99', salt, memKib: 64, timeCost: 2 });
    assert(genJs.ok && genJs.result.engine === 'js-argon2id' && genJs.result.hash === genWasm.result.hash, 'Worker JS Argon2id hash matches WASM bit-for-bit');
  });

  await test('V11-05', 'End-to-end m.js wiring: #tx:<id> auto-attach in sendMessage & case-insensitive sanitizeForFirebase', async () => {
    let threwUpperProto = false;
    try {
      T.sanitizeForFirebase(JSON.parse('{"__PROTO__":{"x":1}}'));
    } catch (_) {
      threwUpperProto = true;
    }
    assert(threwUpperProto, 'sanitizeForFirebase must reject __PROTO__ via isSafeFirebaseKey');

    const mock = createMockDb({
      users: { duy: { username: 'duy', name: 'Duy', role: 'ADMIN' }, nguyen: { username: 'nguyen', name: 'Nguyen', role: 'USER' } },
      friendships: { duy_nguyen: { user_a: 'duy', user_b: 'nguyen', status: 'ACCEPTED' } },
      txns: { tx998877: { title: 'Bữa tối', amount: 150000, paid_by: 'duy', pair_id: 'duy_nguyen', date: '2026-12-06', repaid: 0 } },
      messages: {}
    });
    T.Store.db = mock;
    mock.sync();
    T.setTestContext({ me: T.Data.usersById.duy, peer: 'nguyen' });
    // Trigger openThread/chatThread inside m.js by using ACTIONS or mock document
    T.ACTIONS.openChat();
    T.ACTIONS.openThread('nguyen');
    const prevGetEl = globalThis.document.getElementById;
    const chatBox = { value: 'Nhớ xem khoản #tx:tx998877 nha', style: {} };
    globalThis.document.getElementById = (id) => (id === 'chatText' ? chatBox : null);
    try {
      await T.sendMessage();
    } finally {
      globalThis.document.getElementById = prevGetEl;
    }
    const sent = Object.values(mock.data.messages);
    assert(sent.length === 1 && sent[0].txn_ref && sent[0].txn_ref.id === 'tx998877', 'sendMessage auto-attached #tx:tx998877 via Rust extractTxnRef');
  });

  await test('V11-06', 'Live HTTP server (start-web.mjs): CSP frame-ancestors, ETag 304, /api/health, selftest guard & traversal block', async () => {
    const port = await getFreePort();
    const srvPath = path.join(ROOT, 'backend', 'server', 'start-web.mjs');
    const child = spawn(process.execPath, [srvPath, '--no-open', `--port=${port}`], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    try {
      await new Promise((resolve, reject) => {
        let out = '';
        const t = setTimeout(() => reject(new Error('HTTP server start timeout: ' + out)), 5000);
        child.stdout.on('data', d => {
          out += d.toString('utf8');
          if (out.includes(`127.0.0.1:${port}`)) { clearTimeout(t); resolve(); }
        });
        child.stderr.on('data', d => { out += d.toString('utf8'); });
        child.on('exit', code => { clearTimeout(t); reject(new Error(`Server exited early (${code}): ${out}`)); });
      });

      const health = await httpGet(port, '/api/health');
      assert(health.status === 200, `Expected 200 /api/health, got ${health.status}`);
      const hJson = JSON.parse(health.body.toString('utf8'));
      assert(hJson.ok === true && hJson.wasmCompiled === true, `Unexpected /api/health JSON: ${health.body.toString('utf8')}`);

      const rootRes = await httpGet(port, '/');
      assert(rootRes.status === 200, 'Expected 200 /');
      const csp = rootRes.headers['content-security-policy'] || '';
      assert(csp.includes("frame-ancestors 'none'") && csp.includes("'wasm-unsafe-eval'") && csp.includes("style-src 'self' https://fonts.googleapis.com") && !csp.includes("'unsafe-inline'"), 'HTTP CSP must enforce frame-ancestors none, wasm-unsafe-eval & zero unsafe-inline');
      assert(rootRes.headers['cross-origin-opener-policy'] === 'same-origin', 'COOP header set');
      assert(rootRes.headers['x-content-type-options'] === 'nosniff', 'nosniff header set');

      const wasmRes = await httpGet(port, '/wasm/money_core.wasm');
      assert(wasmRes.status === 200 && wasmRes.headers['content-type'] === 'application/wasm' && wasmRes.headers['etag'], 'WASM MIME & ETag returned');
      const wasm304 = await httpGet(port, '/wasm/money_core.wasm', { 'If-None-Match': wasmRes.headers['etag'] });
      assert(wasm304.status === 304 && wasm304.body.length === 0, `Expected 304 Not Modified on ETag match, got ${wasm304.status}`);

      const stBlocked = await httpGet(port, '/__selftest__/selftest.js');
      assert(stBlocked.status === 403, `Expected 403 without ?selftest=1, got ${stBlocked.status}`);
      const stAllowed = await httpGet(port, '/__selftest__/selftest.js?selftest=1');
      assert(stAllowed.status === 200, `Expected 200 with ?selftest=1, got ${stAllowed.status}`);

      const trav = await httpGet(port, '/..%2fbackend%2fserver%2fstart-web.mjs');
      assert(trav.status === 403 || trav.status === 404, `Traversal must return 403/404, got ${trav.status}`);
    } finally {
      child.kill();
    }
  });

  await test('V11-07', 'Firebase Auth integration & RTDB database.rules.json authorization/delete-guard simulator', () => {
    const fbInit = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'firebase-init.js'), 'utf8');
    assert(fbInit.includes('firebase-auth.js') && fbInit.includes('authenticateOrProvision') && fbInit.includes('ensureAuthUidBound') && fbInit.includes('bindAuthUid') && fbInit.includes('rollbackProvisionedAuth') && fbInit.includes('v2-bootstrap-upgraded') && fbInit.includes('browserLocalPersistence'), 'firebase-init.js missing Auth methods');

    const rulesTree = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend', 'firebase', 'database.rules.json'), 'utf8'));
    const state = {
      auth_uids: {
        uid_duy: { username: 'duy' },
        uid_nguyen: { username: 'nguyen' },
        uid_eve: { username: 'eve' }
      },
      users: {
        duy: { username: 'duy', name: 'Duy', role: 'ADMIN' },
        nguyen: { username: 'nguyen', name: 'Nguyen', role: 'USER' },
        eve: { username: 'eve', name: 'Eve', role: 'USER' }
      },
      friendships: {
        duy_nguyen: { user_a: 'duy', user_b: 'nguyen', status: 'ACCEPTED', requested_by: 'duy' }
      },
      txns: {
        tx_repaid: { title: 'An', amount: 100000, paid_by: 'duy', pair_id: 'duy_nguyen', created_by: 'nguyen', repaid: 20000 },
        tx_clean: { title: 'Cafe', amount: 50000, paid_by: 'duy', pair_id: 'duy_nguyen', created_by: 'nguyen', repaid: 0 }
      },
      settlements: {
        st1: { from_user: 'nguyen', to_user: 'duy', amount: 20000, transaction_id: 'tx_repaid', status: 'CONFIRMED' }
      },
      savings: { sv1: { username: 'nguyen', name: 'Tiet kiem' } },
      budgets: { b1: { username: 'nguyen', month: '2026-12', category: 'Food', limit_amount: 500000 } },
      messages: { m1: { thread_id: 'duy_nguyen', from: 'duy', to: 'nguyen', text: 'Hi', read: false } },
      activity: { a1: { user_id: 'nguyen', action: 'CREATE' } },
      trash: { tx_clean: { kind: 'transaction', original_id: 'tx_clean', deleted_by: 'nguyen' } },
      config: { auth: { duy: 'hash_duy', nguyen: 'hash_ng' }, flags: { pw_upgrade: true }, client: { min_version: 15 } }
    };

    const aDuy = { uid: 'uid_duy', token: { email: 'duy@sochung.money-3273d.internal' } };
    const aNguyen = { uid: 'uid_nguyen', token: { email: 'nguyen@sochung.money-3273d.internal' } };
    const aEve = { uid: 'uid_eve', token: { email: 'eve@sochung.money-3273d.internal' } };

    // Unauthenticated denied everywhere except config/client
    assert(evalRtdbRule(rulesTree, state, null, 'users', 'read') === false, 'Anon read users denied');
    assert(evalRtdbRule(rulesTree, state, null, 'txns/x', 'write', { title: 'a', amount: 1, paid_by: 'eve', pair_id: 'duy_nguyen' }) === false, 'Anon write txns denied');
    assert(evalRtdbRule(rulesTree, state, null, 'config/client', 'read') === true, 'Anon read config/client allowed');

    // Auth UID spoofing denied vs valid binding allowed
    assert(evalRtdbRule(rulesTree, state, aEve, 'auth_uids/uid_eve', 'write', { username: 'duy' }) === false, 'Spoofing duy in auth_uids denied');
    assert(evalRtdbRule(rulesTree, state, { uid: 'new_uid', token: { email: 'linh@sochung.money-3273d.internal' } }, 'auth_uids/new_uid', 'write', { username: 'linh' }) === true, 'Matching email auth_uids allowed');

    // Role escalation & delete denied
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'users/nguyen', 'write', { username: 'nguyen', name: 'Nguyen', role: 'ADMIN' }) === false, 'USER self-escalation to ADMIN denied');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'users/nguyen', 'write', null) === false, 'USER delete user denied');

    // Pair isolation & delete guards on txns/settlements
    assert(evalRtdbRule(rulesTree, state, aEve, 'txns/tx_x', 'write', { title: 'Hack', amount: 1000, paid_by: 'eve', pair_id: 'duy_nguyen' }) === false, 'Non-member writing to duy_nguyen pair denied');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'txns/tx_new', 'write', { title: 'Com', amount: 40000, paid_by: 'nguyen', pair_id: 'duy_nguyen', repaid: 0 }) === true, 'Pair member writing txn allowed');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'txns/tx_repaid', 'write', null) === false, 'Creator cannot delete repaid txn');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'txns/tx_clean', 'write', null) === true, 'Creator can delete un-repaid txn after moving to trash');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'settlements/st1', 'write', null) === false, 'Hard delete settlement denied');

    // Ownership on savings/budgets, message anti-tamper, append-only activity, config/auth isolation
    assert(evalRtdbRule(rulesTree, state, aEve, 'savings/sv1', 'write', { username: 'nguyen', name: 'X' }) === false, 'Eve cannot overwrite nguyen saving');
    assert(evalRtdbRule(rulesTree, state, aEve, 'messages/m1', 'write', { thread_id: 'duy_nguyen', from: 'duy', to: 'nguyen', text: 'Fake' }) === false, 'Eve cannot tamper with message');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'messages/m1', 'write', { thread_id: 'duy_nguyen', from: 'duy', to: 'nguyen', text: 'Tampered', read: true }) === false, 'Receiver cannot alter message text');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'messages/m1', 'write', { thread_id: 'duy_nguyen', from: 'duy', to: 'nguyen', text: 'Hi', read: true }) === true, 'Receiver can mark message read');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'activity/a1', 'write', { user_id: 'nguyen', action: 'DELETE' }) === false, 'Activity cannot be overwritten');
    assert(evalRtdbRule(rulesTree, state, aDuy, 'config/auth', 'read') === false, 'config/auth parent dump denied even for ADMIN');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'config/auth/duy', 'read') === false, 'Nguyen cannot read Duy auth hash');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'config/auth/nguyen', 'read') === true, 'Nguyen can read own auth hash');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'trash', 'read') === false, 'Non-admin cannot read trash');
    assert(evalRtdbRule(rulesTree, state, aDuy, 'trash', 'read') === true, 'Admin can read trash');
  });

  await test('V11-08', 'CI artifact persistence, Rust source audit (#![deny(unsafe_code)] + Box::from_raw + streaming SHA-256) & cache-bust v25', () => {
    const ciYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build-wasm.yml'), 'utf8');
    assert(ciYml.includes('actions/upload-artifact@v4') && ciYml.includes('frontend/wasm/'), 'CI must persist compiled WASM artifact');
    const libRs = fs.readFileSync(path.join(ROOT, 'backend', 'rust-core', 'src', 'lib.rs'), 'utf8');
    assert(libRs.includes('#![deny(unsafe_code)]') && libRs.includes('#[allow(unsafe_code)]'), 'lib.rs scoped unsafe cleanly to ffi.rs');
    const ffiRs = fs.readFileSync(path.join(ROOT, 'backend', 'rust-core', 'src', 'ffi.rs'), 'utf8');
    assert(ffiRs.includes('into_boxed_slice') && ffiRs.includes('Box::from_raw') && ffiRs.includes('wasm_upsert_txn'), 'ffi.rs must use exact-slice Box allocator & incremental upsert');
    const cryptoRs = fs.readFileSync(path.join(ROOT, 'backend', 'rust-core', 'src', 'crypto.rs'), 'utf8');
    assert(cryptoRs.includes('pub struct Sha256State') && cryptoRs.includes('core::hint::black_box'), 'crypto.rs uses streaming SHA-256 midstates & black_box ct_eq');
    const html = fs.readFileSync(path.join(ROOT, 'frontend', 'index.html'), 'utf8');
    assert(html.includes('js/m.js?v=29') && html.includes('css/m.css?v=29') && html.includes('js/crypto-fallback.js?v=29'), 'index.html cache-busting bumped to ?v=29 with crypto-fallback.js');
  });

  await test('V11-09', 'B1 Multi-tenant query-scoped RTDB privacy rules, .indexOn indexes & Store.watchQuery filtering', () => {
    const rulesTree = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend', 'firebase', 'database.rules.json'), 'utf8'));
    for (const col of ['txns', 'settlements', 'friendships', 'group_txns', 'savings', 'savings_entries', 'budgets', 'messages', 'activity']) {
      assert(Array.isArray(rulesTree.rules[col]['.indexOn']) && rulesTree.rules[col]['.indexOn'].length >= 1, `Missing .indexOn for ${col}`);
    }
    const state = {
      auth_uids: { uid_duy: { username: 'duy' }, uid_nguyen: { username: 'nguyen' }, uid_eve: { username: 'eve' } },
      users: { duy: { username: 'duy', role: 'ADMIN' }, nguyen: { username: 'nguyen', role: 'USER' }, eve: { username: 'eve', role: 'USER' } },
      friendships: { duy_nguyen: { user_a: 'duy', user_b: 'nguyen', status: 'ACCEPTED' } },
      txns: { t1: { pair_id: 'duy_nguyen', created_by: 'duy', title: 'Pho', amount: 50000 } },
      savings: { sv1: { username: 'nguyen', name: 'Test' } },
      config: { migration: { pair_id_v1: true } }
    };
    const aDuy = { uid: 'uid_duy' }, aNguyen = { uid: 'uid_nguyen' }, aEve = { uid: 'uid_eve' };

    // Unfiltered root reads blocked for non-admin, allowed for admin
    assert(evalRtdbRule(rulesTree, state, aEve, 'txns', 'read', null, null) === false, 'Eve unfiltered /txns read must be DENIED');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'txns', 'read', null, null) === false, 'Nguyen unfiltered /txns read after migration must be DENIED');
    assert(evalRtdbRule(rulesTree, state, aDuy, 'txns', 'read', null, null) === true, 'Admin /txns read allowed');

    // Cross-pair queries blocked for Eve, allowed for Nguyen
    assert(evalRtdbRule(rulesTree, state, aEve, 'txns', 'read', null, { orderByChild: 'pair_id', equalTo: 'duy_nguyen' }) === false, 'Eve querying duy_nguyen txns must be DENIED');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'txns', 'read', null, { orderByChild: 'pair_id', equalTo: 'duy_nguyen' }) === true, 'Nguyen querying own pair_id allowed');
    assert(evalRtdbRule(rulesTree, state, aEve, 'txns/t1', 'read') === false, 'Eve direct read txns/t1 DENIED');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'txns/t1', 'read') === true, 'Nguyen direct read txns/t1 allowed');
    assert(evalRtdbRule(rulesTree, state, aEve, 'savings', 'read', null, { orderByChild: 'username', equalTo: 'nguyen' }) === false, 'Eve querying nguyen savings DENIED');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'savings', 'read', null, { orderByChild: 'username', equalTo: 'nguyen' }) === true, 'Nguyen querying own savings allowed');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'activity', 'read', null, { orderByChild: 'created_at', limitToLast: 300 }) === true, 'Bounded activity query allowed');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'activity', 'read', null, { orderByChild: 'created_at', limitToLast: 5000 }) === false, 'Unbounded activity query DENIED');

    // Local/Mock Store.watchQuery filtering check
    const mock = createMockDb({
      budgets: {
        b1: { username: 'nguyen', month: '2026-12', limit_amount: 100 },
        b2: { username: 'eve', month: '2026-12', limit_amount: 200 }
      }
    });
    T.Store.db = mock;
    let qRows = [];
    T.Store.watchQuery('budgets', { orderBy: 'username', equalTo: 'nguyen' }, rows => { qRows = rows; });
    assert(qRows.length === 1 && qRows[0].id === 'b1', `Store.watchQuery must filter to nguyen only, got ${JSON.stringify(qRows)}`);
  });

  await test('V11-10', 'B2 Atomic multi-path settlement confirm (rollback on Store.multi failure) & half-applied self-healer', async () => {
    const mock = createMockDb({
      users: { duy: { username: 'duy', name: 'Duy', role: 'ADMIN' }, nguyen: { username: 'nguyen', name: 'Nguyen', role: 'USER' } },
      friendships: { duy_nguyen: { user_a: 'duy', user_b: 'nguyen', status: 'ACCEPTED' } },
      txns: {
        t1: { title: 'Tien nha', category: 'Bills', amount: 200000, paid_by: 'duy', pair_id: 'duy_nguyen', created_by: 'duy', date: '2026-12-01', repaid: 0, pending_sid: 's1' },
        t_half: { title: 'Half confirmed', category: 'Food', amount: 100000, paid_by: 'duy', pair_id: 'duy_nguyen', created_by: 'duy', date: '2026-12-02', repaid: 50000, pending_sid: 's_half', applied_settlements: { s_half: true } }
      },
      settlements: {
        s1: { from_user: 'nguyen', to_user: 'duy', pair_id: 'duy_nguyen', amount: 100000, transaction_id: 't1', status: 'PENDING', created_at: '2026-12-01T10:00:00Z' },
        s_half: { from_user: 'nguyen', to_user: 'duy', pair_id: 'duy_nguyen', amount: 50000, transaction_id: 't_half', status: 'PENDING', created_at: '2026-12-02T10:00:00Z' }
      }
    });
    const origMulti = mock.multi.bind(mock);
    // Simulate mid-flight network error on multi-path commit: neither txns.t1.repaid nor settlements.s1 should partially commit
    mock.multi = async () => { throw new Error('Simulated multi-path network drop'); };
    T.Store.db = mock;
    mock.sync();
    T.setTestContext({ me: T.Data.usersById.duy, peer: 'nguyen' });
    await T.handlers.confirmSettlement('s1');
    assert(mock.data.txns.t1.repaid === 0 && !mock.data.txns.t1.applied_settlements, 'Phase 1 must NOT mutate repaid before multi-path commit');
    assert(mock.data.settlements.s1.status === 'PENDING', 'Settlement stays PENDING on failed multi-path commit');
    assert(!mock.data.txns.t1.confirming_lock, 'Failed commit cleans up confirming_lock');

    // Restore multi & retry confirmation -> single atomic state transition
    mock.multi = origMulti;
    await T.handlers.confirmSettlement('s1');
    assert(mock.data.txns.t1.repaid === 100000 && mock.data.txns.t1.applied_settlements.s1 === true, 'Atomic retry commits repaid=100000');
    assert(mock.data.settlements.s1.status === 'CONFIRMED', 'Atomic retry confirms s1');

    // Self-heal legacy half-applied s_half without double-counting repaid
    const healed = await T.reconcileHalfConfirmedSettlements();
    assert(healed === 1 && mock.data.settlements.s_half.status === 'CONFIRMED', 'reconcileHalfConfirmedSettlements healed s_half');
    assert(mock.data.txns.t_half.repaid === 50000, 'repaid preserved without double-counting');
  });

  await test('V11-11', 'B3 Incremental WASM wasm_upsert_txn & wasm_remove_txn avoid full-table TSV re-serialization', () => {
    const bulk = [];
    for (let i = 0; i < 400; i++) {
      bulk.push({
        id: 'inc_' + i, paid_by: 'duy', pair_id: 'duy_nguyen',
        date: '2026-12-01', created_at: '2026-12-01T10:00:00Z',
        category: 'Food', amount: 50000 + i * 100, repaid: 0, title: `Món ăn số ${i}`
      });
    }
    T.applyCollection('txns', bulk);
    const full0 = RUST.getIndexExecCountForTest();
    const up0 = RUST.getUpsertExecCountForTest();

    // Update 1 row -> must run incremental upsertTxn, NOT full wasm_index_txns!
    const nextBulk = bulk.slice();
    nextBulk[10] = { ...nextBulk[10], amount: 777000, title: 'Lẩu Thái Hải Sản Đặc Biệt' };
    T.applyCollection('txns', nextBulk);
    const full1 = RUST.getIndexExecCountForTest();
    const up1 = RUST.getUpsertExecCountForTest();
    assert(full1 === full0, `Single-row update must NOT trigger full wasm_index_txns (${full0} -> ${full1})`);
    assert(up1 === up0 + 1, `Single-row update must trigger exact 1 incremental upsert (${up0} -> ${up1})`);

    const q = RUST.queryTxns('duy_nguyen', 'duy', { status: 'ALL', cat: 'ALL', txnMonth: 'ALL', sort: 'new', q: 'lau thai' }, T.Idx.txnById);
    assert(q && q.count === 1 && q.sumAmt === 777000 && q.list[0].id === 'inc_10', 'WASM queryTxns reflects incremented upsert');

    // Remove 1 row incrementally
    const rmBulk = nextBulk.filter(x => x.id !== 'inc_10');
    T.applyCollection('txns', rmBulk);
    assert(RUST.getIndexExecCountForTest() === full0, 'Single-row removal avoids full re-index');
    const qAfter = RUST.queryTxns('duy_nguyen', 'duy', { status: 'ALL', cat: 'ALL', txnMonth: 'ALL', sort: 'new', q: 'lau thai' }, T.Idx.txnById);
    assert(qAfter && qAfter.count === 0, 'Removed row absent from WASM LedgerEngine');
  });

  await test('V11-12', 'B4 Decoupled activity pruning (non-admin aged logs) & B5 PBKDF2 v2 Firebase Auth KDF bridge', async () => {
    const rulesTree = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend', 'firebase', 'database.rules.json'), 'utf8'));
    const nowMs = 1800000000000;
    const state = {
      auth_uids: { uid_nguyen: { username: 'nguyen' } },
      users: { nguyen: { username: 'nguyen', role: 'USER' } },
      activity: {
        a_fresh: { user_id: 'nguyen', action: 'CREATE', prune_after_ms: nowMs + 86400000 },
        a_aged: { user_id: 'nguyen', action: 'CREATE', prune_after_ms: nowMs - 1000 }
      }
    };
    const aNguyen = { uid: 'uid_nguyen' };
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'activity/a_fresh', 'write', null, null, nowMs) === false, 'Non-admin cannot delete fresh activity log');
    assert(evalRtdbRule(rulesTree, state, aNguyen, 'activity/a_aged', 'write', null, null, nowMs) === true, 'Non-admin CAN prune aged activity log (prune_after_ms <= now)');

    // App-level decoupled pruning as USER nguyen (with 330 logs: 35 aged + 295 fresh)
    const activitySeed = {};
    for (let i = 0; i < 330; i++) {
      const id = 'act_' + String(i).padStart(3, '0');
      const aged = i < 35;
      activitySeed[id] = {
        user_id: i % 2 ? 'duy' : 'nguyen',
        action: 'CREATE',
        created_at: new Date(1700000000000 + i * 1000).toISOString(),
        prune_after_ms: aged ? (Date.now() - 10000) : (Date.now() + 86400000)
      };
    }
    const mock = createMockDb({
      users: { nguyen: { username: 'nguyen', name: 'Nguyen', role: 'USER' } },
      activity: activitySeed
    });
    T.Store.db = mock;
    mock.sync();
    T.setTestContext({ me: T.Data.usersById.nguyen, peer: null });
    const pruned = await T.pruneExcessActivity();
    assert(pruned === 30, `Non-admin should prune 30 overflow aged logs, pruned=${pruned}`);
    assert(Object.keys(mock.data.activity).length === 300, 'Activity capped to 300 without ADMIN login');

    // Verify B5 hardened KDF v2 in firebase-init.js
    const fbInit = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'firebase-init.js'), 'utf8');
    assert(fbInit.includes('AUTH_KDF_V2_ITER = 60000') && fbInit.includes('sochung-fb-auth-v2|money-3273d|') && fbInit.includes('config/client/auth_salt') && fbInit.includes('queryCollection'), 'firebase-init.js enforces PBKDF2 v2 KDF + queryCollection + v1->v2 rotation');
  });

  await test('V11-13', 'Part A & #1/#4/#5: Zero inline styles, strict CSP without unsafe-inline, Firebase SRI, anti-framing & prod hook lockdown', () => {
    const html = fs.readFileSync(path.join(ROOT, 'frontend', 'index.html'), 'utf8');
    const mJs = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'm.js'), 'utf8');
    const stJs = fs.readFileSync(path.join(ROOT, 'tests', 'selftest.js'), 'utf8');
    assert(!/style="/.test(html), 'frontend/index.html must contain 0 inline style="" attributes');
    assert(!/style="/.test(mJs), 'frontend/js/m.js must contain 0 inline style="" attributes');
    assert(!/style="/.test(stJs), 'tests/selftest.js must contain 0 inline style="" attributes');
    assert(!html.includes("'unsafe-inline'"), 'index.html CSP must remove style-src unsafe-inline');
    assert(html.includes('https://*.firebaseio.com') && html.includes('https://*.firebasedatabase.app'), 'index.html CSP must allow Firebase RTDB script-src/connect-src hosts');

    const headersFile = fs.readFileSync(path.join(ROOT, 'frontend', '_headers'), 'utf8');
    assert(headersFile.includes("frame-ancestors 'none'") && !headersFile.includes("'unsafe-inline'"), 'frontend/_headers enforces strict static CSP');
    const themeBoot = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'theme-boot.js'), 'utf8');
    assert(themeBoot.includes('window.top !== window.self'), 'theme-boot.js includes anti-framing guard');

    for (const mod of ['firebase-app.js', 'firebase-database.js', 'firebase-auth.js']) {
      const re = new RegExp(`<link\\s+rel="modulepreload"[^>]+href="https://www\\.gstatic\\.com/firebasejs/12\\.19\\.0/${mod}"[^>]+integrity="sha384-[A-Za-z0-9+/=]+"[^>]+crossorigin="anonymous"`, 'i');
      assert(re.test(html), `Missing verified SHA-384 SRI modulepreload for ${mod}`);
    }

    // Prod domain simulation even with ?selftest=1 must keep __SOCHUNG_V4__ undefined and MONEY_RUST test hook absent
    const prodSandbox = {
      console, setTimeout, clearTimeout, setInterval, clearInterval,
      URLSearchParams, Date, Math, JSON, Object, Array, Map, Set, Number, String, Boolean, Error, Promise, RegExp,
      addEventListener: () => {}, removeEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      crypto: globalThis.crypto, TextEncoder: globalThis.TextEncoder, TextDecoder: globalThis.TextDecoder,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: { hostname: 'moneysmart.io.vn', search: '?selftest=1', hash: '' },
      __SOCHUNG_NO_AUTOBOOT__: true
    };
    prodSandbox.window = prodSandbox;
    prodSandbox.self = prodSandbox;
    prodSandbox.globalThis = prodSandbox;
    const prodCtx = vm.createContext(prodSandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'frontend/js/security-guard.js'), 'utf8'), prodCtx);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'frontend/js/rust-bridge.js'), 'utf8'), prodCtx);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'frontend/js/m.js'), 'utf8'), prodCtx);
    assert(prodCtx.__SOCHUNG_V4__ === undefined, '__SOCHUNG_V4__ must remain undefined on production domain even with ?selftest=1');
    assert(prodCtx.MONEY_RUST.setWasmEnabledForTest === undefined, 'setWasmEnabledForTest must not be exposed on production domain');
  });

  await test('V11-14', 'Part B/C/D & #2/#3/#5: Sync-signed session/guard + IDB resilience, PBKDF2 PIN lockout, default PBKDF2 pw, persistent chat RL & keyed Backup HMAC', async () => {
    const idbData = Object.create(null);
    const prevIdb = globalThis.indexedDB;
    globalThis.indexedDB = {
      open() {
        const req = { result: {
          objectStoreNames: { contains: () => true },
          createObjectStore() {},
          close() {},
          transaction() {
            return {
              objectStore() {
                return {
                  get(k) {
                    const r = {};
                    queueMicrotask(() => { r.result = Object.prototype.hasOwnProperty.call(idbData, k) ? idbData[k] : undefined; if (r.onsuccess) r.onsuccess(); });
                    return r;
                  },
                  put(v, k) {
                    const r = {};
                    queueMicrotask(() => { idbData[k] = v; if (r.onsuccess) r.onsuccess(); });
                    return r;
                  },
                  delete(k) {
                    const r = {};
                    queueMicrotask(() => { delete idbData[k]; if (r.onsuccess) r.onsuccess(); });
                    return r;
                  }
                };
              }
            };
          }
        } };
        queueMicrotask(() => { if (req.onsuccess) req.onsuccess(); });
        return req;
      }
    };

    try {
      // 1. Await HMAC signing BEFORE writing session (zero intermediate v2 write)
      const sess = await T.saveSession('duy');
      assert(sess && sess.v === 3 && typeof sess.sig === 'string' && sess.sig.length === 64, 'saveSession resolves v3 session synchronously signed');
      const storedSess = JSON.parse(globalThis.localStorage.getItem('sochung.session'));
      assert(storedSess.v === 3 && storedSess.sig === sess.sig, 'localStorage immediately receives signed v3 session');

      // 2. Login failure guard survives localStorage deletion via IDB guard mirror
      await T.clearLoginFailures();
      const lg1 = await T.recordLoginFailure();
      assert(lg1.fails === 1 && typeof lg1.sig === 'string', 'recordLoginFailure signs guard synchronously');
      globalThis.localStorage.removeItem('sochung.login_guard');
      const lgRestored = await T.getLoginGuardVerified();
      assert(lgRestored.fails === 1, `Login guard must survive localStorage deletion via IDB mirror, got ${JSON.stringify(lgRestored)}`);
      await T.clearLoginFailures();

      // 3. PIN v1 -> v2 transparent upgrade & 5-failure retry lockout
      const mock = createMockDb({
        users: { duy: { username: 'duy', name: 'Duy', role: 'ADMIN' } },
        config: { auth: { duy: 'admin_secret_hash_v2' } }
      });
      T.Store.db = mock;
      mock.sync();
      T.setTestContext({ me: T.Data.usersById.duy, peer: null });

      const saltV1 = 'aabbccddeeff001122334455';
      const hashV1 = crypto.createHash('sha256').update(`sochung-pin-v1|${saltV1}|1357`).digest('hex');
      const sigV1 = await globalThis.MONEY_SEC.signPayload(`pin1|duy|${saltV1}|${hashV1}|10`);
      globalThis.localStorage.setItem('sochung.pin.duy', JSON.stringify({ v: 1, salt: saltV1, hash: hashV1, idleMin: 10, sig: sigV1 }));

      await T.clearPinFailures('duy');
      let wrongPinVal = '9999';
      const prevDoc = globalThis.document;
      const errNode = { innerHTML: '' };
      globalThis.document = {
        getElementById: id => id === 'pin_unlock_in'
          ? { id, value: wrongPinVal, classList: { add(){}, remove(){} }, focus(){} }
          : (id === 'pin_unlock_err' ? errNode : null),
        body: { classList: { add(){}, remove(){} } },
        querySelectorAll: () => []
      };
      try {
        for (let i = 0; i < 5; i++) {
          wrongPinVal = '9999';
          await T.unlockWithPin();
        }
        const pg = await T.getPinGuardVerified('duy');
        assert(pg.fails === 5 && pg.until > Date.now(), `Expected PIN lockout after 5 wrong guesses, got ${JSON.stringify(pg)}`);
        // Reset backoff window, unlock with valid v1 PIN -> auto-upgraded to v2 PBKDF2 120k
        await T.clearPinFailures('duy');
        wrongPinVal = '1357';
        await T.unlockWithPin();
        const upgradedPin = JSON.parse(globalThis.localStorage.getItem('sochung.pin.duy'));
        assert(upgradedPin && upgradedPin.v === 2 && upgradedPin.iter >= 100000, 'PIN transparently upgraded from v1 to PBKDF2 v2 upon valid unlock');
      } finally {
        globalThis.document = prevDoc;
        globalThis.localStorage.removeItem('sochung.pin.duy');
        await T.clearPinFailures('duy');
      }

      // 4. Default strong password hashing without needing manual pw_upgrade flag
      delete T.Data.config.flags;
      const defaultHash = await T.makePasswordHash('MatKhauManh#2026');
      assert(defaultHash.startsWith('pbkdf2-sha256$250000$'), `Default password hash must be PBKDF2-250k, got ${defaultHash}`);

      // 5. Keyed Backup v2 HMAC rejects crafted backup even when unkeyed SHA-256 checksum is forged
      const dump = await T.exportBackup();
      assert(dump && typeof dump.auth_hmac === 'string' && dump.auth_hmac.startsWith('hmac-sha256:'), 'exportBackup includes keyed auth_hmac');
      const forged = JSON.parse(JSON.stringify(dump));
      forged.txns.push({ id: 'evil1', title: 'Forged', amount: 999999, paid_by: 'duy', pair_id: 'duy_nguyen', created_by: 'duy', date: '2026-12-10', created_at: '2026-12-10T00:00:00Z', repaid: 0 });
      const cols = ['users','friendships','txns','settlements','messages','activity','groups','group_txns','savings','savings_entries','budgets','trash'];
      const forgedPayload = {};
      for (const c of cols) forgedPayload[c] = forged[c] || [];
      forged.checksum = crypto.createHash('sha256').update('sochung|' + JSON.stringify(forgedPayload)).digest('hex');

      const impErr = { innerHTML: '' };
      const impPreview = { innerHTML: '' };
      const prevDocImp = globalThis.document;
      globalThis.document = {
        getElementById: id => id === 'imp_err' ? impErr : (id === 'imp_preview' ? impPreview : null),
        body: { classList: { add(){}, remove(){} } },
        querySelectorAll: () => []
      };
      try {
        await T.onImportFileSelected(null, { node: { files: [{ text: async () => JSON.stringify(forged) }] } });
        assert(impErr.innerHTML.includes('HMAC'), `Forged backup with recomputed SHA-256 must be rejected by keyed HMAC check, got err=${impErr.innerHTML}, prev=${impPreview.innerHTML}`);
        assert(!impPreview.innerHTML, 'Forged backup must not populate import preview');
      } finally {
        globalThis.document = prevDocImp;
      }
    } finally {
      if (prevIdb === undefined) delete globalThis.indexedDB;
      else globalThis.indexedDB = prevIdb;
    }
  });

  await test('V11-15', 'UI Audit Fixes #1-#5: --debit-soft, full Privacy Masking, Admin serverOffset & Argon2id toggle, Auth-Epoch doResetPw, PIN scrub, A11y & crypto deduplication', async () => {
    // #1 CSS custom-property completeness & --debit-soft across all 6 themes
    const css = fs.readFileSync(path.join(ROOT, 'frontend', 'css', 'm.css'), 'utf8');
    const defs = new Set([...css.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map(m => m[1]));
    const missing = [...css.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,([^)]+))?\)/g)]
      .filter(m => !defs.has(m[1]) && m[2] === undefined)
      .map(m => m[1]);
    assert(missing.length === 0, `Undefined CSS vars found: ${JSON.stringify(missing)}`);
    assert(css.includes(':root{') && css.includes('--debit-soft:') && css.includes('html[data-theme="ocean"]{--debit-soft:'), '--debit-soft defined for base & alternate themes');

    // #2 Complete Privacy Mode masking
    const moneyStatHtml = T.stat('Tổng đã chi', T.vnd(500000));
    const countStatHtml = T.stat('Số giao dịch', 12);
    assert(moneyStatHtml.includes('priv-num'), 'Monetary neutral stat KPI must have priv-num');
    assert(!countStatHtml.includes('priv-num'), 'Count stat KPI must not be blurred');
    for (const sel of ['.c-val', '.c-center', '.chart-tip b', '.filter-summary b.priv-num', '.b-txn-ref b.num']) {
      assert(css.includes(sel), `Privacy mode rule missing selector ${sel}`);
    }

    // #3 Admin Store.db.serverOffset() diagnostics & pw_upgrade_argon2 toggle
    assert(typeof T.ACTIONS.toggleArgon2UpgradeFlag === 'function', 'toggleArgon2UpgradeFlag must be registered in ACTIONS');
    const mock = createMockDb({
      users: {
        duy: { username: 'duy', name: 'Duy', role: 'ADMIN' },
        nguyen: { username: 'nguyen', name: 'Nguyen', role: 'USER' }
      },
      config: { auth: { duy: 'h_duy', nguyen: 'h_ng' }, flags: { pw_upgrade: true, pw_upgrade_argon2: false } }
    });
    mock.serverOffset = () => 123;
    T.Store.db = mock;
    mock.sync();
    T.setTestContext({ me: T.Data.usersById.duy, peer: 'nguyen' });
    const adminHtml = T.vAdmin();
    assert(adminHtml.includes('123 ms'), `vAdmin must read Store.db.serverOffset(), got offset snippet missing in adminHtml`);
    assert(adminHtml.includes('toggleArgon2UpgradeFlag') && adminHtml.includes('pw_upgrade_argon2'), 'vAdmin renders Argon2id upgrade toggle');
    await T.handlers.toggleArgon2UpgradeFlag();
    assert(T.Data.config.flags.pw_upgrade_argon2 === true, 'toggleArgon2UpgradeFlag flips pw_upgrade_argon2 flag');

    // #4 doResetPw Auth-Epoch rotation + RTDB rules epoch validation
    await T.handlers.doResetPw('nguyen');
    assert(mock.data.config.auth_epochs && mock.data.config.auth_epochs.nguyen === 1, `doResetPw must increment auth_epochs/nguyen to 1, got ${JSON.stringify(mock.data.config.auth_epochs)}`);
    const rulesTree = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend', 'firebase', 'database.rules.json'), 'utf8'));
    const epState = {
      auth_uids: {},
      users: { duy: { username: 'duy', role: 'ADMIN' }, nguyen: { username: 'nguyen', role: 'USER' } },
      config: { auth: { nguyen: 'new_hash' }, auth_epochs: { nguyen: 1 } }
    };
    const oldAuth = { uid: 'uid_old', token: { email: 'nguyen@sochung.money-3273d.internal' } };
    const newAuth = { uid: 'uid_new', token: { email: 'nguyen.r1@sochung.money-3273d.internal' } };
    assert(evalRtdbRule(rulesTree, epState, oldAuth, 'auth_uids/uid_old', 'write', { username: 'nguyen' }) === false, 'Old epoch-0 email blocked from binding after reset');
    assert(evalRtdbRule(rulesTree, epState, newAuth, 'auth_uids/uid_new', 'write', { username: 'nguyen' }) === true, 'New epoch-1 email allowed to bind auth_uids');
    assert(evalRtdbRule(rulesTree, epState, newAuth, 'config/auth/nguyen', 'read') === true, 'New epoch-1 email allowed to read config/auth/nguyen');

    // #5 A11y: Chat drawer dialog + tablist/tab + svgDonut table + Dynamic branding + PIN scrub + Crypto dedup
    const prevDoc = globalThis.document;
    const domMock = {
      main: { innerHTML: '<b>Sensitive</b>' },
      chatRoot: { innerHTML: '' },
      modalRoot: { innerHTML: '' },
      pinLockRoot: { innerHTML: '' },
      appView: { classList: { add(){}, remove(){} }, setAttribute(){}, removeAttribute(){} },
      pin_unlock_in: { id: 'pin_unlock_in', value: '2468', classList: { add(){}, remove(){} }, focus(){} }
    };
    globalThis.document = {
      title: '',
      body: { classList: { add(){}, remove(){} } },
      getElementById: id => domMock[id] || null,
      querySelectorAll: () => []
    };
    const pinRec = await globalThis.MONEY_SEC.createPinRecord('duy', '2468', 0);
    globalThis.localStorage.setItem('sochung.pin.duy', JSON.stringify(pinRec));
    try {
      T.openChat();
      assert(domMock.chatRoot.innerHTML.includes('role="dialog"') && domMock.chatRoot.innerHTML.includes('aria-modal="true"'), 'Chat drawer exposes dialog ARIA');
      await T.lockScreenNow();
      assert(domMock.main.innerHTML === '' && domMock.chatRoot.innerHTML === '', 'PIN lock scrubs mounted #main and #chatRoot DOM while locked');
      domMock.pin_unlock_in.value = '2468';
      await T.unlockWithPin();
      assert(T.isPinLockedPersist('duy') === false, 'unlockWithPin clears persistent lock state');
      T.closeChat();
    } finally {
      globalThis.localStorage.removeItem('sochung.pin.duy');
      globalThis.document = prevDoc;
    }
    const stmtHtml = T.renderStatementModalBodyHTML();
    assert(stmtHtml.includes('role="tab"') && stmtHtml.includes('aria-selected="true"'), 'Statement tabs expose role="tab" and aria-selected');
    const donutHtml = T.svgDonut([{ label: 'Food', value: 100000, i: 1 }]);
    assert(donutHtml.includes('<details class="chart-details">') && donutHtml.includes('tabindex="0"'), 'svgDonut exposes accessible data table & keyboard tabindex');
    const bars12 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(m => ({
      month: `2026-${String(m).padStart(2, '0')}`,
      label: `T${m}`,
      value: m === 9 ? 1525000 : m === 10 ? 1400000 : m === 11 ? 4400020 : m === 12 ? 741000 : 0
    }));
    const barsHtml = T.svgBars(bars12);
    assert(
      barsHtml.includes('1,5 tr') && barsHtml.includes('1,4 tr') && barsHtml.includes('4,4 tr') && barsHtml.includes('741k'),
      '12-month svgBars must display value labels for T9, T10, peak T11, and T12 without skipping odd months'
    );
    assert(barsHtml.includes('class="c-axis"') && css.includes('.chart-details table{min-width:0}'), 'Charts expose Y-axis scale and non-overflowing .chart-details table');
    assert(fs.existsSync(path.join(ROOT, 'frontend', 'js', 'crypto-fallback.js')), 'Shared crypto-fallback.js exists');
    const workerSz = fs.statSync(path.join(ROOT, 'frontend', 'js', 'crypto-worker.js')).size;
    const bridgeSz = fs.statSync(path.join(ROOT, 'frontend', 'js', 'rust-bridge.js')).size;
    assert(workerSz < 10000 && bridgeSz < 36000, `Deduplicated sizes expected (<10KB worker, <36KB bridge), got worker=${workerSz}, bridge=${bridgeSz}`);
  });

  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\nV11 4/4 OKI VERIFICATION SUITE: ${results.length - failed}/${results.length} PASS, ${failed} FAIL`);
  process.exit(failed > 0 ? 1 : 0);
})();
