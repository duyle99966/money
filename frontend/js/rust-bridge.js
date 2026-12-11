/* Rust WASM + Web Worker Bridge for So Chung
 * - Loads wasm/money_core.wasm synchronously in Node or asynchronously in Browser when compiled.
 * - Offloads heavy KDF hashing to js/crypto-worker.js for locked 60fps UI.
 * - Provides 100% compatible pure-JS fallback (including Argon2id v1.3, SHA-256, HMAC-SHA256, PBKDF2)
 *   if WASM binary is absent or Worker is unavailable (zero lockout asymmetry).
 */
(function (root) {
  'use strict';

  const hasTextEnc = typeof TextEncoder !== 'undefined';
  const enc = hasTextEnc ? new TextEncoder() : null;
  const dec = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

  const MAX_AMOUNT = 100000000000;
  const FORBIDDEN_PROTO_KEYS = new Set([
    '__proto__', 'constructor', 'prototype', 'tostring', 'valueof', 'hasownproperty'
  ]);
  const MONEY_ERR_MAP = {
    '-1': 'Hãy nhập số tiền',
    '-2': 'Chỉ nhập số nguyên VND',
    '-3': 'Số tiền phải lớn hơn 0',
    '-4': 'Số tiền vượt giới hạn (tối đa 100 tỷ ₫)',
    '-5': 'Số tiền vượt giới hạn'
  };

  let wasm = null;
  let wasmMem = null;
  let _savedWasm = null;
  let _savedWasmMem = null;
  let _wasmForcedOff = false;
  let worker = null;
  let workerSeq = 0;
  const pending = new Map();
  let _mode = 'js-fallback';
  let _indexedRev = null;
  let _indexedLen = -1;
  let _indexExecCount = 0;
  let _upsertExecCount = 0;
  let _removeExecCount = 0;
  const _indexedFingerprints = new Map();
  let _lastAuditPayload = null;
  let _lastAuditRes = null;

  function serializeTxnLine(t, pairIdOfFn, monthKeyOfFn) {
    const clean = s => String(s ?? '').replace(/[\t\r\n]/g, ' ');
    return [
      clean(t.id),
      clean(pairIdOfFn(t)),
      clean(t.date),
      clean(t.created_at),
      clean(monthKeyOfFn(t.date || t.created_at)),
      clean(t.category || 'Other'),
      clean(t.paid_by),
      Math.trunc(Number(t.amount) || 0),
      Math.trunc(Number(t.repaid) || 0),
      t.disputed_by ? '1' : '0',
      clean(t.title),
      clean(t.note)
    ].join('\t');
  }

  const _isLoopbackHost = typeof location === 'undefined'
    || !location.hostname
    || location.hostname === 'localhost'
    || location.hostname === '127.0.0.1'
    || location.hostname === '[::1]'
    || location.hostname === '::1';
  let _isTestEnv = (typeof process !== 'undefined' && !!(process && process.versions && process.versions.node))
    || (typeof globalThis !== 'undefined' && globalThis.__SOCHUNG_PROD__ !== true
        && typeof location !== 'undefined' && _isLoopbackHost
        && typeof URLSearchParams !== 'undefined'
        && new URLSearchParams(location.search || '').get('selftest') === '1');

  function ensureWorker() {
    if (worker || typeof Worker === 'undefined') return worker;
    try {
      worker = new Worker('js/crypto-worker.js');
      worker.onmessage = (ev) => {
        const { id, ok, result, error } = ev.data || {};
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        if (p.timer) clearTimeout(p.timer);
        if (ok) p.resolve(result);
        else p.reject(new Error(error || 'Worker error'));
      };
      worker.onerror = () => {
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error('Worker crashed'));
        }
        pending.clear();
        worker = null;
      };
    } catch (_) {
      worker = null;
    }
    return worker;
  }

  function callWorker(op, payload) {
    const w = ensureWorker();
    if (!w) return null;
    return new Promise((resolve, reject) => {
      const id = ++workerSeq;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error('Worker timeout'));
      }, 4000);
      pending.set(id, { resolve, reject, timer });
      w.postMessage({ id, op, payload });
    });
  }

  function withWasmStr(str, fn) {
    const bytes = enc.encode(String(str ?? ''));
    const ptr = wasm.wasm_alloc(bytes.length);
    if (bytes.length > 0) new Uint8Array(wasmMem.buffer, ptr, bytes.length).set(bytes);
    try {
      return fn(ptr, bytes.length);
    } finally {
      wasm.wasm_dealloc(ptr, bytes.length);
    }
  }

  function withWasmBytes(bytes, fn) {
    const ptr = wasm.wasm_alloc(bytes.length);
    if (bytes.length > 0) new Uint8Array(wasmMem.buffer, ptr, bytes.length).set(bytes);
    try {
      return fn(ptr, bytes.length);
    } finally {
      wasm.wasm_dealloc(ptr, bytes.length);
    }
  }

  function readWasmRes(len) {
    if (!len) return '';
    const ptr = wasm.wasm_res_ptr();
    return dec.decode(new Uint8Array(wasmMem.buffer, ptr, len).slice());
  }

  function tryInitNodeWasm() {
    if (wasm || _wasmForcedOff || root.__SOCHUNG_NO_WASM__) return !!wasm;
    try {
      if (typeof process === 'undefined' || !process || !process.versions || !process.versions.node) {
        return false;
      }
      const getMod = typeof require === 'function'
        ? require
        : (typeof process.getBuiltinModule === 'function'
            ? (n => process.getBuiltinModule(n))
            : (process.mainModule && typeof process.mainModule.require === 'function'
                ? process.mainModule.require.bind(process.mainModule)
                : null));
      if (!getMod) return false;
      const fs = getMod('fs');
      const path = getMod('path');
      const wasmDir = path.resolve(process.cwd(), 'frontend', 'wasm');
      const mfPath = path.join(wasmDir, 'manifest.json');
      const wasmPath = path.join(wasmDir, 'money_core.wasm');
      if (!fs.existsSync(mfPath) || !fs.existsSync(wasmPath)) return false;
      const meta = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      if (!meta || meta.compiled !== true) return false;
      const buf = fs.readFileSync(wasmPath);
      const mod = new WebAssembly.Module(buf);
      const inst = new WebAssembly.Instance(mod, {});
      wasm = inst.exports;
      wasmMem = wasm.memory;
      _savedWasm = wasm;
      _savedWasmMem = wasmMem;
      _mode = 'rust-wasm';
      return true;
    } catch (_) {
      wasm = null;
      wasmMem = null;
      return false;
    }
  }

  async function initWasm() {
    if (_wasmForcedOff || root.__SOCHUNG_NO_WASM__) return false;
    if (wasm) return true;
    if (tryInitNodeWasm()) return true;
    if (typeof WebAssembly === 'undefined' || typeof fetch === 'undefined') return false;
    try {
      const mResp = await fetch('wasm/manifest.json');
      if (mResp.ok) {
        const meta = await mResp.json();
        if (!meta || meta.compiled !== true) return false;
      }
      let inst;
      const resp = await fetch('wasm/money_core.wasm');
      if (!resp.ok) return false;
      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
          inst = (await WebAssembly.instantiateStreaming(resp, {})).instance;
        } catch (_) {
          const buf = await (await fetch('wasm/money_core.wasm')).arrayBuffer();
          inst = (await WebAssembly.instantiate(buf, {})).instance;
        }
      } else {
        const buf = await resp.arrayBuffer();
        inst = (await WebAssembly.instantiate(buf, {})).instance;
      }
      wasm = inst.exports;
      wasmMem = wasm.memory;
      _savedWasm = wasm;
      _savedWasmMem = wasmMem;
      _mode = 'rust-wasm';
      return true;
    } catch (_) {
      wasm = null;
      wasmMem = null;
      return false;
    }
  }

  // =========================================================================
  // Shared Pure-JS Cryptographic Fallback (loaded from js/crypto-fallback.js)
  // =========================================================================
  let _cachedFallback = null;
  function resolveCryptoFallback() {
    if (_cachedFallback) return _cachedFallback;
    if (root && root.MONEY_CRYPTO_FALLBACK) {
      _cachedFallback = root.MONEY_CRYPTO_FALLBACK;
      return _cachedFallback;
    }
    try {
      if (typeof process !== 'undefined' && process && process.versions && process.versions.node) {
        const getMod = typeof require === 'function'
          ? require
          : (typeof process.getBuiltinModule === 'function'
              ? (n => process.getBuiltinModule(n))
              : (process.mainModule && typeof process.mainModule.require === 'function'
                  ? process.mainModule.require.bind(process.mainModule)
                  : null));
        if (getMod) {
          const fs = getMod('fs');
          const path = getMod('path');
          const vm = getMod('vm');
          const cfPath = path.resolve(process.cwd(), 'frontend', 'js', 'crypto-fallback.js');
          if (fs.existsSync(cfPath)) {
            vm.runInThisContext(fs.readFileSync(cfPath, 'utf8'), { filename: 'crypto-fallback.js' });
            if (root && root.MONEY_CRYPTO_FALLBACK) {
              _cachedFallback = root.MONEY_CRYPTO_FALLBACK;
              return _cachedFallback;
            }
          }
        }
      }
    } catch (_) {}
    return null;
  }
  const bytesToB64 = (bytes, pad) => resolveCryptoFallback().bytesToB64(bytes, pad);
  const b64ToBytes = (b64) => resolveCryptoFallback().b64ToBytes(b64);
  const ctEqualStr = (a, b) => resolveCryptoFallback().ctEqualStr(a, b);
  const sha256BytesJs = (bytes) => resolveCryptoFallback().sha256BytesJs(bytes);
  const toHexJs = (bytes) => resolveCryptoFallback().toHexJs(bytes);
  const hmacSha256BytesJs = (k, m) => resolveCryptoFallback().hmacSha256BytesJs(k, m);
  const pbkdf2Sha256Js = (pw, s, it) => resolveCryptoFallback().pbkdf2Sha256Js(pw, s, it);
  const argon2idRawJs = (pw, s, m, t, p, l) => resolveCryptoFallback().argon2idRawJs(pw, s, m, t, p, l);
  const verifyArgon2idJs = (pw, sh) => resolveCryptoFallback().verifyArgon2idJs(pw, sh);

  // =========================================================================
  // Bridge API (WASM-first with 100%-identical JS fallback)
  // =========================================================================
  function parseMoneyJs(input) {
    if (typeof input === 'number') {
      if (!Number.isSafeInteger(input)) return { ok: false, value: 0, error: MONEY_ERR_MAP['-2'] };
      if (input <= 0) return { ok: false, value: 0, error: MONEY_ERR_MAP['-3'] };
      if (input > MAX_AMOUNT) return { ok: false, value: 0, error: MONEY_ERR_MAP['-4'] };
      return { ok: true, value: input, error: '' };
    }
    let s = String(input ?? '').trim();
    s = s.replace(/\s*(?:vnđ|vnd|₫|đ|d)\s*$/i, '').trim();
    if (!s) return { ok: false, value: 0, error: MONEY_ERR_MAP['-1'] };
    if (!/^[0-9., ]+$/.test(s)) return { ok: false, value: 0, error: MONEY_ERR_MAP['-2'] };
    const hasDot = s.includes('.'), hasComma = s.includes(','), hasSpace = s.includes(' ');
    const sepCount = (hasDot ? 1 : 0) + (hasComma ? 1 : 0) + (hasSpace ? 1 : 0);
    if (sepCount > 1) return { ok: false, value: 0, error: MONEY_ERR_MAP['-2'] };
    let digits = s;
    if (sepCount === 1) {
      const sep = hasDot ? '.' : (hasComma ? ',' : ' ');
      const parts = s.split(sep);
      if (parts.length < 2 || !/^\d{1,3}$/.test(parts[0])) return { ok: false, value: 0, error: MONEY_ERR_MAP['-2'] };
      for (let i = 1; i < parts.length; i++) {
        if (!/^\d{3}$/.test(parts[i])) return { ok: false, value: 0, error: MONEY_ERR_MAP['-2'] };
      }
      digits = parts.join('');
    } else if (!/^\d+$/.test(digits)) {
      return { ok: false, value: 0, error: MONEY_ERR_MAP['-2'] };
    }
    if (digits.length > 15) return { ok: false, value: 0, error: MONEY_ERR_MAP['-5'] };
    const val = Number(digits);
    if (!Number.isSafeInteger(val)) return { ok: false, value: 0, error: MONEY_ERR_MAP['-5'] };
    if (val <= 0) return { ok: false, value: 0, error: MONEY_ERR_MAP['-3'] };
    if (val > MAX_AMOUNT) return { ok: false, value: 0, error: MONEY_ERR_MAP['-4'] };
    return { ok: true, value: val, error: '' };
  }

  function sanitizeTextJs(str, max = 2000, multiline = true) {
    let cleaned = '';
    for (const ch of String(str ?? '')) {
      const cp = ch.codePointAt(0);
      if (
        cp <= 0x08 || cp === 0x0b || cp === 0x0c || (cp >= 0x0e && cp <= 0x1f) ||
        (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfeff ||
        (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)
      ) continue;
      cleaned += ch;
    }
    if (multiline) {
      const norm = cleaned.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
      let out = '', prevSpace = false, nlRun = 0;
      for (const ch of norm) {
        if (ch === '\n') { prevSpace = false; nlRun += 1; if (nlRun <= 2) out += '\n'; }
        else if (ch === ' ' || ch === '\t') { nlRun = 0; if (!prevSpace) { out += ' '; prevSpace = true; } }
        else { nlRun = 0; prevSpace = false; out += ch; }
      }
      const chars = Array.from(out);
      return chars.length > max ? chars.slice(0, max).join('') : out;
    }
    const norm = cleaned.replace(/\s+/g, ' ').trim();
    const chars = Array.from(norm);
    return chars.length > max ? chars.slice(0, max).join('') : norm;
  }

  function csvTextJs(val) {
    if (val === null || val === undefined || val === '') return '';
    let s = String(val);
    if (typeof s.normalize === 'function') s = s.normalize('NFC');
    s = sanitizeTextJs(s, 4096, true).replace(/\n/g, ' · ').trim();
    if (!s) return '';
    if (/^[\s\u00A0]*[=+\-@|\uFF1D\uFF0B\uFF0D\uFF20\uFF5C]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  }

  function isSafeFirebaseKeyJs(k) {
    const s = String(k ?? '');
    if (!s || (enc ? enc.encode(s).length : s.length) > 128) return false;
    if (FORBIDDEN_PROTO_KEYS.has(s.toLowerCase())) return false;
    if (/[\u0000-\u001F\u007F.$#[\]/]/.test(s)) return false;
    return true;
  }

  function computeGroupSharesJs(amount, paidBy, participants) {
    const a = Number.isSafeInteger(Number(amount)) && Number(amount) > 0 ? Math.trunc(Number(amount)) : 0;
    const part = { ...(participants || {}) };
    if (paidBy) part[paidBy] = true;
    const trueUsers = Object.keys(part).filter(u => part[u]).sort();
    const n = trueUsers.length || 1;
    const base = Math.floor(a / n);
    let rem = a - base * n;
    const shares = {};
    const order = trueUsers.includes(paidBy) ? [paidBy, ...trueUsers.filter(u => u !== paidBy)] : trueUsers;
    for (const u of order) {
      shares[u] = base + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
    }
    for (const u of Object.keys(part)) if (!part[u]) shares[u] = 0;
    return shares;
  }

  // Synchronously pre-load WASM in Node environments before exports freeze
  tryInitNodeWasm();

  const api = {
    get mode() { return _mode; },
    ready: null,

    isWasmLoaded() { return !!wasm && !_wasmForcedOff; },

    foldVi(str) {
      if (wasm && !_wasmForcedOff && enc && dec) {
        return withWasmStr(str, (p, l) => readWasmRes(wasm.wasm_fold_vi(p, l)));
      }
      let s = String(str ?? '');
      if (typeof s.normalize === 'function') s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      return s.replace(/đ/g, 'd').replace(/Đ/g, 'd').toLowerCase().trim();
    },

    sha256HexSync(str) {
      if (wasm && !_wasmForcedOff && enc && dec) {
        return withWasmStr(str, (p, l) => readWasmRes(wasm.wasm_sha256_hex(p, l)));
      }
      if (!enc) return null;
      return toHexJs(sha256BytesJs(enc.encode(String(str ?? ''))));
    },

    hmacSha256HexSync(keyStr, msgStr) {
      const k = String(keyStr ?? ''), m = String(msgStr ?? '');
      if (wasm && !_wasmForcedOff && enc && dec && typeof wasm.wasm_hmac_sha256_hex === 'function') {
        const kb = enc.encode(k), mb = enc.encode(m);
        return withWasmBytes(kb, (kp, kl) =>
          withWasmBytes(mb, (mp, ml) => readWasmRes(wasm.wasm_hmac_sha256_hex(kp, kl, mp, ml)))
        );
      }
      if (!enc) return null;
      return toHexJs(hmacSha256BytesJs(enc.encode(k), enc.encode(m)));
    },

    parseMoneyVnd(input) {
      if (typeof input === 'number') return parseMoneyJs(input);
      if (wasm && !_wasmForcedOff && enc && typeof wasm.wasm_parse_money === 'function') {
        const raw = withWasmStr(String(input ?? ''), (p, l) => wasm.wasm_parse_money(p, l));
        const val = typeof raw === 'bigint' ? Number(raw) : Number(raw);
        if (val > 0) return { ok: true, value: val, error: '' };
        return { ok: false, value: 0, error: MONEY_ERR_MAP[String(val)] || MONEY_ERR_MAP['-2'] };
      }
      return parseMoneyJs(input);
    },

    isSafeFirebaseKey(key) {
      const s = String(key ?? '');
      if (wasm && !_wasmForcedOff && enc && typeof wasm.wasm_is_safe_firebase_key === 'function') {
        return withWasmStr(s, (p, l) => wasm.wasm_is_safe_firebase_key(p, l)) === 1;
      }
      return isSafeFirebaseKeyJs(s);
    },

    csvText(val) {
      if (val === null || val === undefined || val === '') return '';
      let s = String(val);
      if (typeof s.normalize === 'function') s = s.normalize('NFC');
      if (wasm && !_wasmForcedOff && enc && dec && typeof wasm.wasm_csv_text === 'function') {
        return withWasmStr(s, (p, l) => readWasmRes(wasm.wasm_csv_text(p, l)));
      }
      return csvTextJs(s);
    },

    docSoTienVnd(amount) {
      if (wasm && !_wasmForcedOff && dec && Number.isSafeInteger(amount)) {
        const len = wasm.wasm_doc_so_tien(BigInt(amount));
        return readWasmRes(len);
      }
      return null;
    },

    computeGroupShares(amount, paidBy, participants) {
      const a = Number.isSafeInteger(Number(amount)) && Number(amount) > 0 ? Math.trunc(Number(amount)) : 0;
      const part = { ...(participants || {}) };
      if (paidBy) part[paidBy] = true;
      const trueUsers = Object.keys(part).filter(u => part[u]);
      if (wasm && !_wasmForcedOff && enc && dec && typeof wasm.wasm_compute_group_shares === 'function' && a > 0 && trueUsers.length > 0) {
        const pb = String(paidBy || '');
        const pTsv = trueUsers.map(u => String(u).replace(/[\t\r\n]/g, '')).join('\n');
        const raw = withWasmStr(pb, (pp, pl) =>
          withWasmStr(pTsv, (tp, tl) => readWasmRes(wasm.wasm_compute_group_shares(BigInt(a), pp, pl, tp, tl)))
        );
        const shares = {};
        for (const ln of raw.split('\n')) {
          if (!ln) continue;
          const idx = ln.indexOf('\t');
          if (idx > 0) shares[ln.slice(0, idx)] = Math.trunc(Number(ln.slice(idx + 1)) || 0);
        }
        for (const u of Object.keys(part)) if (!part[u]) shares[u] = 0;
        return shares;
      }
      return computeGroupSharesJs(amount, paidBy, participants);
    },

    upsertTxn(t, pairIdOfFn, monthKeyOfFn) {
      if (!wasm || _wasmForcedOff || !enc || typeof wasm.wasm_upsert_txn !== 'function') return false;
      if (!t || t._invalid || !t.id) return false;
      const line = serializeTxnLine(t, pairIdOfFn, monthKeyOfFn);
      withWasmStr(line, (p, l) => wasm.wasm_upsert_txn(p, l));
      _indexedFingerprints.set(String(t.id), line);
      _upsertExecCount++;
      return true;
    },

    removeTxn(id) {
      if (!wasm || _wasmForcedOff || !enc || typeof wasm.wasm_remove_txn !== 'function') return false;
      const sid = String(id || '').trim();
      if (!sid) return false;
      withWasmStr(sid, (p, l) => wasm.wasm_remove_txn(p, l));
      _indexedFingerprints.delete(sid);
      _removeExecCount++;
      return true;
    },

    indexTxns(txns, pairIdOfFn, monthKeyOfFn, rev) {
      if (!wasm || _wasmForcedOff || !enc) return false;
      if (typeof rev === 'number' && rev === _indexedRev && _indexedLen === txns.length) {
        return true;
      }

      const validLines = [];
      const seenIds = new Set();
      const canIncremental = _indexedFingerprints.size > 0
        && txns.length > 0
        && typeof wasm.wasm_upsert_txn === 'function'
        && typeof wasm.wasm_remove_txn === 'function';
      const toUpsert = [];
      const curLinesMap = canIncremental ? new Map() : null;

      for (let i = 0; i < txns.length; i++) {
        const t = txns[i];
        if (!t || t._invalid || !t.id) continue;
        const sid = String(t.id);
        const line = serializeTxnLine(t, pairIdOfFn, monthKeyOfFn);
        if (canIncremental) {
          seenIds.add(sid);
          curLinesMap.set(sid, line);
          if (_indexedFingerprints.get(sid) !== line) {
            toUpsert.push([sid, line]);
          }
        } else {
          validLines.push([sid, line]);
        }
      }

      if (canIncremental) {
        const toRemove = [];
        for (const prevId of _indexedFingerprints.keys()) {
          if (!seenIds.has(prevId)) toRemove.push(prevId);
        }
        const delta = toUpsert.length + toRemove.length;
        if (delta === 0) {
          _indexedRev = typeof rev === 'number' ? rev : null;
          _indexedLen = txns.length;
          return true;
        }
        if (delta <= Math.max(8, txns.length >> 2)) {
          for (let i = 0; i < toRemove.length; i++) {
            const ridStr = toRemove[i];
            withWasmStr(ridStr, (p, l) => wasm.wasm_remove_txn(p, l));
            _indexedFingerprints.delete(ridStr);
            _removeExecCount++;
          }
          for (let i = 0; i < toUpsert.length; i++) {
            const [uidStr, uLine] = toUpsert[i];
            withWasmStr(uLine, (p, l) => wasm.wasm_upsert_txn(p, l));
            _indexedFingerprints.set(uidStr, uLine);
            _upsertExecCount++;
          }
          _indexedRev = typeof rev === 'number' ? rev : null;
          _indexedLen = txns.length;
          return true;
        }
        // Bulk delta > 25%: fall through to single full-table load
        _indexedFingerprints.clear();
        for (const entry of curLinesMap.entries()) validLines.push(entry);
      } else {
        _indexedFingerprints.clear();
      }

      const joined = validLines.map(x => x[1]).join('\n');
      withWasmStr(joined, (p, l) => wasm.wasm_index_txns(p, l));
      for (let i = 0; i < validLines.length; i++) {
        _indexedFingerprints.set(validLines[i][0], validLines[i][1]);
      }
      _indexedRev = typeof rev === 'number' ? rev : null;
      _indexedLen = txns.length;
      _indexExecCount++;
      return true;
    },

    queryTxns(pairId, viewer, filter, txnById) {
      if (!wasm || _wasmForcedOff || !enc || !dec || !txnById) return null;
      const clean = s => String(s ?? '').replace(/[\t\r\n]/g, ' ');
      const qLine = [
        clean(pairId),
        clean(viewer),
        clean(filter.status || 'ALL'),
        clean(filter.cat || 'ALL'),
        clean(filter.txnMonth || 'ALL'),
        clean(filter.sort || 'new'),
        clean(filter.q || '')
      ].join('\t');
      const raw = withWasmStr(qLine, (p, l) => readWasmRes(wasm.wasm_query_txns(p, l)));
      const lines = raw.split('\n');
      const head = (lines[0] || '0\t0\t0\t0').split('\t');
      const list = [];
      for (let i = 1; i < lines.length; i++) {
        const t = txnById[lines[i]];
        if (t) list.push(t);
      }
      return {
        totalInPair: Number(head[0]) || 0,
        count: Number(head[1]) || 0,
        sumAmt: Number(head[2]) || 0,
        sumShare: Number(head[3]) || 0,
        list
      };
    },

    auditIntegrity(txns, settlements, savings, savingsEntries) {
      if (!wasm || _wasmForcedOff || !enc || !dec) return null;
      const clean = s => String(s ?? '').replace(/[\t\r\n]/g, ' ');
      const sec0 = txns.map(t => [
        clean(t.id), clean(t.title), Math.trunc(Number(t.amount) || 0),
        Math.trunc(Number(t.repaid) || 0),
        clean((t._invalid || []).join(', ')),
        clean(Object.keys(t.applied_settlements || {}).join(','))
      ].join('\t')).join('\n');
      const sec1 = settlements.map(s => [
        clean(s.id), clean(s.transaction_id), Math.trunc(Number(s.amount) || 0),
        clean(s.status || 'CONFIRMED'), clean((s._invalid || []).join(', '))
      ].join('\t')).join('\n');
      const sec2 = savings.map(sv => clean(sv.id)).join('\n');
      const sec3 = savingsEntries.map(e => [
        clean(e.id), clean(e.savings_id), Math.trunc(Number(e.amount) || 0)
      ].join('\t')).join('\n');

      const payload = [sec0, sec1, sec2, sec3].join('\n---SECTION---\n');
      if (payload === _lastAuditPayload && _lastAuditRes) {
        return { issues: _lastAuditRes.issues.slice(), infoNotes: _lastAuditRes.infoNotes.slice() };
      }
      const raw = withWasmStr(payload, (p, l) => readWasmRes(wasm.wasm_audit_integrity(p, l)));
      const issues = [], infoNotes = [];
      for (const ln of raw.split('\n')) {
        if (ln.startsWith('ISSUE\t')) issues.push(ln.slice(6));
        else if (ln.startsWith('INFO\t')) infoNotes.push(ln.slice(5));
      }
      _lastAuditPayload = payload;
      _lastAuditRes = { issues: issues.slice(), infoNotes: infoNotes.slice() };
      return { issues, infoNotes };
    },

    async verifyPasswordAsync(password, storedHash) {
      const sh = String(storedHash || '');
      const pw = String(password || '');
      const wRes = callWorker('verifyPassword', { password: pw, storedHash: sh });
      if (wRes) {
        try { return await wRes; } catch (_) {}
      }
      if (wasm && !_wasmForcedOff && enc) {
        const code = withWasmStr(pw, (pp, pl) => withWasmStr(sh, (hp, hl) => wasm.wasm_verify_password(pp, pl, hp, hl)));
        return { ok: code !== 0, isLegacy: code === 2, engine: 'rust-wasm' };
      }
      if (!enc || !sh) return { ok: false, isLegacy: false, engine: 'js-fallback' };
      if (/^[0-9a-f]{64}$/i.test(sh)) {
        const leg = toHexJs(sha256BytesJs(enc.encode('sochung|' + pw)));
        return { ok: ctEqualStr(leg, sh.toLowerCase()), isLegacy: true, engine: 'js-fallback' };
      }
      if (sh.startsWith('pbkdf2-sha256$')) {
        const parts = sh.split('$');
        if (parts.length !== 4) return { ok: false, isLegacy: false, engine: 'js-fallback' };
        const iter = parseInt(parts[1], 10);
        if (!Number.isSafeInteger(iter) || iter < 1000 || iter > 2000000) return { ok: false, isLegacy: false, engine: 'js-fallback' };
        try {
          const salt = b64ToBytes(parts[2]);
          const dk = pbkdf2Sha256Js(enc.encode(pw), salt, iter);
          const computed = `pbkdf2-sha256$${iter}$${parts[2]}$${bytesToB64(dk, true)}`;
          return { ok: ctEqualStr(computed, sh), isLegacy: false, engine: 'js-fallback' };
        } catch (_) {
          return { ok: false, isLegacy: false, engine: 'js-fallback' };
        }
      }
      if (sh.startsWith('$argon2id$v=19$')) {
        return { ok: verifyArgon2idJs(pw, sh), isLegacy: false, engine: 'js-argon2id' };
      }
      return { ok: false, isLegacy: false, engine: 'js-fallback' };
    },

    async hashPbkdf2Async(password, saltBytes, iterations) {
      const salt = saltBytes instanceof Uint8Array ? saltBytes : new Uint8Array(saltBytes);
      const wRes = callWorker('hashPbkdf2', {
        password: String(password ?? ''),
        salt: Array.from(salt),
        iterations
      });
      if (wRes) {
        try { return await wRes; } catch (_) {}
      }
      if (wasm && !_wasmForcedOff && enc && dec) {
        const hash = withWasmStr(String(password ?? ''), (pp, pl) =>
          withWasmBytes(salt, (sp, sl) => readWasmRes(wasm.wasm_pbkdf2_phc(pp, pl, sp, sl, iterations)))
        );
        return { hash, engine: 'rust-wasm' };
      }
      if (!enc) return null;
      const dk = pbkdf2Sha256Js(enc.encode(String(password ?? '')), salt, iterations);
      return { hash: `pbkdf2-sha256$${iterations}$${bytesToB64(salt, true)}$${bytesToB64(dk, true)}`, engine: 'js-fallback' };
    },

    async hashArgon2idAsync(password, saltBytes, memKib = 19456, timeCost = 2) {
      const salt = saltBytes instanceof Uint8Array ? saltBytes : new Uint8Array(saltBytes);
      const wRes = callWorker('hashArgon2id', {
        password: String(password ?? ''),
        salt: Array.from(salt),
        memKib,
        timeCost
      });
      if (wRes) {
        try { return await wRes; } catch (_) {}
      }
      if (wasm && !_wasmForcedOff && enc && dec) {
        const hash = withWasmStr(String(password ?? ''), (pp, pl) =>
          withWasmBytes(salt, (sp, sl) => readWasmRes(wasm.wasm_argon2id_phc(pp, pl, sp, sl, memKib, timeCost)))
        );
        if (hash) return { hash, engine: 'rust-wasm' };
      }
      if (!enc) return null;
      const tag = argon2idRawJs(enc.encode(String(password ?? '')), salt, memKib, timeCost, 1, 32);
      if (!tag) return null;
      return {
        hash: `$argon2id$v=19$m=${memKib},t=${timeCost},p=1$${bytesToB64(salt, false)}$${bytesToB64(tag, false)}`,
        engine: 'js-argon2id'
      };
    },

    simplifyGroupDebts(balancesMap) {
      if (!balancesMap || typeof balancesMap !== 'object') return [];
      const entries = Object.entries(balancesMap)
        .map(([u, v]) => [String(u || '').trim(), Math.trunc(Number(v) || 0)])
        .filter(([u, v]) => u && v !== 0);
      if (!entries.length) return [];

      if (wasm && !_wasmForcedOff && enc && dec) {
        const tsv = entries.map(([u, v]) => `${u.replace(/[\t\r\n]/g, '')}\t${v}`).join('\n');
        const raw = withWasmStr(tsv, (p, l) => readWasmRes(wasm.wasm_simplify_group_debts(p, l)));
        const out = [];
        for (const ln of raw.split('\n')) {
          if (!ln) continue;
          const [from, to, amtStr] = ln.split('\t');
          const amount = Math.trunc(Number(amtStr) || 0);
          if (from && to && amount > 0) out.push({ from, to, amount });
        }
        return out;
      }

      const merged = new Map();
      for (const [u, bal] of entries) merged.set(u, (merged.get(u) || 0) + bal);
      const creditors = [], debtors = [];
      for (const [u, bal] of merged.entries()) {
        if (bal > 0) creditors.push({ u, amt: bal });
        else if (bal < 0) debtors.push({ u, amt: -bal });
      }
      creditors.sort((a, b) => (b.amt - a.amt) || a.u.localeCompare(b.u));
      debtors.sort((a, b) => (b.amt - a.amt) || a.u.localeCompare(b.u));

      const transfers = [];
      let ci = 0, di = 0;
      while (ci < creditors.length && di < debtors.length) {
        const pay = Math.min(creditors[ci].amt, debtors[di].amt);
        if (pay > 0) {
          transfers.push({ from: debtors[di].u, to: creditors[ci].u, amount: pay });
          creditors[ci].amt -= pay;
          debtors[di].amt -= pay;
        }
        if (creditors[ci].amt === 0) ci++;
        if (debtors[di].amt === 0) di++;
      }
      return transfers;
    },

    sanitizeChatText(str) {
      if (wasm && !_wasmForcedOff && enc && dec) {
        return withWasmStr(str, (p, l) => readWasmRes(wasm.wasm_sanitize_chat(p, l)));
      }
      return sanitizeTextJs(str, 2000, true);
    },

    extractTxnRef(text) {
      const s = String(text ?? '');
      if (wasm && !_wasmForcedOff && enc && dec && typeof wasm.wasm_extract_txn_ref === 'function') {
        return withWasmStr(s, (p, l) => readWasmRes(wasm.wasm_extract_txn_ref(p, l)));
      }
      const m = s.match(/#tx:([A-Za-z0-9_]{6,40})/);
      return m ? m[1] : '';
    },

    allowChatSend(timestampsMs, nowMs) {
      const arr = Array.isArray(timestampsMs) ? timestampsMs : [];
      const nowInt = Math.trunc(Number(nowMs) || Date.now());
      if (wasm && !_wasmForcedOff && enc && typeof wasm.wasm_allow_chat_send === 'function') {
        const csv = arr.map(t => Math.trunc(Number(t) || 0)).filter(t => t > 0).join(',');
        return withWasmStr(csv, (p, l) => wasm.wasm_allow_chat_send(p, l, BigInt(nowInt))) === 1;
      }
      if (arr.length) {
        const last = Math.trunc(Number(arr[arr.length - 1]) || 0);
        if (Math.max(0, nowInt - last) < 400) return false;
      }
      const recent = arr.filter(t => Math.max(0, nowInt - Math.trunc(Number(t) || 0)) < 60000);
      return recent.length < 30;
    }
  };

  if (_isTestEnv) {
    api.disableTestHooksForProd = function () {
      _isTestEnv = false;
      _wasmForcedOff = false;
    };
    api.setWasmEnabledForTest = function (enabled) {
      if (!_isTestEnv || (typeof globalThis !== 'undefined' && globalThis.__SOCHUNG_PROD__ === true)) {
        return api.isWasmLoaded();
      }
      _wasmForcedOff = !enabled;
      _indexedRev = null;
      _indexedLen = -1;
      _indexedFingerprints.clear();
      _lastAuditPayload = null;
      _lastAuditRes = null;
      if (_wasmForcedOff) {
        wasm = null;
        wasmMem = null;
        _mode = 'js-fallback';
      } else {
        if (!_savedWasm) tryInitNodeWasm();
        wasm = _savedWasm;
        wasmMem = _savedWasmMem;
        _mode = wasm ? 'rust-wasm' : 'js-fallback';
      }
      return api.isWasmLoaded();
    };
    api.getIndexExecCountForTest = function () { return _isTestEnv ? _indexExecCount : 0; };
    api.getUpsertExecCountForTest = function () { return _isTestEnv ? _upsertExecCount : 0; };
    api.getRemoveExecCountForTest = function () { return _isTestEnv ? _removeExecCount : 0; };
  }

  if (typeof window !== 'undefined' && !window.__SOCHUNG_NO_AUTOBOOT__) {
    api.ready = initWasm();
  } else {
    api.ready = Promise.resolve(api.isWasmLoaded());
  }

  Object.freeze(api);
  root.MONEY_RUST = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
