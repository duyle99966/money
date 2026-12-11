/* Dedicated Web Worker for heavy cryptographic KDF (PBKDF2 / Argon2id) & SHA-256 / HMAC
 * Keeps the main UI thread completely free at 60fps during login & password changes.
 * Prefers Rust WASM (wasm/money_core.wasm) when compiled; falls back to WebCrypto + shared Pure-JS Argon2id v1.3 (crypto-fallback.js).
 */
'use strict';

let wasmExports = null;
let wasmMem = null;
let _wasmDisabled = false;
const enc = new TextEncoder();
const dec = new TextDecoder();

if (typeof self !== 'undefined' && !self.MONEY_CRYPTO_FALLBACK && typeof importScripts === 'function') {
  importScripts('crypto-fallback.js?v=25');
}
const {
  bytesToB64,
  b64ToBytes,
  ctEqualStr: timingSafeEqual,
  verifyArgon2idJs,
  hashArgon2idJs
} = (typeof self !== 'undefined' && self.MONEY_CRYPTO_FALLBACK) || globalThis.MONEY_CRYPTO_FALLBACK;

function wasmCallBytes(fn) {
  const len = fn();
  const ptr = wasmExports.wasm_res_ptr();
  return new Uint8Array(wasmMem.buffer, ptr, len).slice();
}

function writeWasmStr(str) {
  const bytes = enc.encode(String(str ?? ''));
  const ptr = wasmExports.wasm_alloc(bytes.length);
  if (bytes.length > 0) new Uint8Array(wasmMem.buffer, ptr, bytes.length).set(bytes);
  return { ptr, len: bytes.length };
}

function writeWasmBytes(bytes) {
  const ptr = wasmExports.wasm_alloc(bytes.length);
  if (bytes.length > 0) new Uint8Array(wasmMem.buffer, ptr, bytes.length).set(bytes);
  return { ptr, len: bytes.length };
}

async function initWasm() {
  if (_wasmDisabled) return false;
  if (wasmExports) return true;
  try {
    const mResp = await fetch('../wasm/manifest.json');
    if (mResp.ok) {
      const meta = await mResp.json();
      if (!meta || meta.compiled !== true) return false;
    }
    const resp = await fetch('../wasm/money_core.wasm');
    if (!resp.ok) return false;
    const buf = await resp.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(buf, {});
    wasmExports = instance.exports;
    wasmMem = wasmExports.memory;
    return true;
  } catch (_) {
    wasmExports = null;
    wasmMem = null;
    return false;
  }
}

async function pbkdf2WebCrypto(password, saltBytes, iterations) {
  const keyMat = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations },
    keyMat,
    256
  );
  return `pbkdf2-sha256$${iterations}$${bytesToB64(saltBytes)}$${bytesToB64(new Uint8Array(bits))}`;
}

async function shaLegacyWebCrypto(password) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode('sochung|' + password));
  return [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256WebCrypto(keyStr, msgStr) {
  const k = await crypto.subtle.importKey('raw', enc.encode(String(keyStr ?? '')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(String(msgStr ?? '')));
  return [...new Uint8Array(sig)].map(x => x.toString(16).padStart(2, '0')).join('');
}

self.onmessage = async (ev) => {
  const { id, op, payload } = ev.data || {};
  try {
    if (op === 'setWasmEnabled') {
      _wasmDisabled = !(payload && payload.enabled);
      self.postMessage({ id, ok: true, result: { wasmEnabled: !_wasmDisabled } });
      return;
    }
    const useWasm = await initWasm();
    if (op === 'verifyPassword') {
      const { password, storedHash } = payload;
      if (useWasm && wasmExports) {
        const p = writeWasmStr(password);
        const h = writeWasmStr(storedHash);
        const code = wasmExports.wasm_verify_password(p.ptr, p.len, h.ptr, h.len);
        wasmExports.wasm_dealloc(p.ptr, p.len);
        wasmExports.wasm_dealloc(h.ptr, h.len);
        self.postMessage({ id, ok: true, result: { ok: code !== 0, isLegacy: code === 2, engine: 'rust-wasm' } });
        return;
      }
      if (!storedHash || typeof storedHash !== 'string') {
        self.postMessage({ id, ok: true, result: { ok: false, isLegacy: false, engine: 'webcrypto' } });
        return;
      }
      if (/^[0-9a-f]{64}$/i.test(storedHash)) {
        const computed = await shaLegacyWebCrypto(password || '');
        self.postMessage({
          id,
          ok: true,
          result: { ok: timingSafeEqual(computed, storedHash.toLowerCase()), isLegacy: true, engine: 'webcrypto' }
        });
        return;
      }
      if (storedHash.startsWith('pbkdf2-sha256$')) {
        const parts = storedHash.split('$');
        if (parts.length !== 4) {
          self.postMessage({ id, ok: true, result: { ok: false, isLegacy: false, engine: 'webcrypto' } });
          return;
        }
        const iter = parseInt(parts[1], 10);
        if (!Number.isSafeInteger(iter) || iter < 1000 || iter > 2000000) {
          self.postMessage({ id, ok: true, result: { ok: false, isLegacy: false, engine: 'webcrypto' } });
          return;
        }
        const salt = b64ToBytes(parts[2]);
        const computed = await pbkdf2WebCrypto(password || '', salt, iter);
        self.postMessage({
          id,
          ok: true,
          result: { ok: timingSafeEqual(computed, storedHash), isLegacy: false, engine: 'webcrypto' }
        });
        return;
      }
      if (storedHash.startsWith('$argon2id$v=19$')) {
        const ok = verifyArgon2idJs(password || '', storedHash);
        self.postMessage({
          id,
          ok: true,
          result: { ok, isLegacy: false, engine: 'js-argon2id' }
        });
        return;
      }
      self.postMessage({ id, ok: true, result: { ok: false, isLegacy: false, engine: 'webcrypto' } });
    } else if (op === 'hashPbkdf2') {
      const { password, salt, iterations } = payload;
      const saltBytes = new Uint8Array(salt);
      if (useWasm && wasmExports) {
        const p = writeWasmStr(password);
        const s = writeWasmBytes(saltBytes);
        const outBytes = wasmCallBytes(() => wasmExports.wasm_pbkdf2_phc(p.ptr, p.len, s.ptr, s.len, iterations));
        wasmExports.wasm_dealloc(p.ptr, p.len);
        wasmExports.wasm_dealloc(s.ptr, s.len);
        self.postMessage({ id, ok: true, result: { hash: dec.decode(outBytes), engine: 'rust-wasm' } });
        return;
      }
      const hash = await pbkdf2WebCrypto(password, saltBytes, iterations);
      self.postMessage({ id, ok: true, result: { hash, engine: 'webcrypto' } });
    } else if (op === 'hashArgon2id') {
      const { password, salt, memKib, timeCost } = payload;
      const saltBytes = new Uint8Array(salt);
      if (useWasm && wasmExports) {
        const p = writeWasmStr(password);
        const s = writeWasmBytes(saltBytes);
        const outBytes = wasmCallBytes(() => wasmExports.wasm_argon2id_phc(p.ptr, p.len, s.ptr, s.len, memKib, timeCost));
        wasmExports.wasm_dealloc(p.ptr, p.len);
        wasmExports.wasm_dealloc(s.ptr, s.len);
        const hash = dec.decode(outBytes);
        if (hash) {
          self.postMessage({ id, ok: true, result: { hash, engine: 'rust-wasm' } });
          return;
        }
      }
      const aHash = hashArgon2idJs(password, saltBytes, memKib || 19456, timeCost || 2);
      if (aHash) {
        self.postMessage({ id, ok: true, result: { hash: aHash, engine: 'js-argon2id' } });
        return;
      }
      const hash = await pbkdf2WebCrypto(password, saltBytes, 250000);
      self.postMessage({ id, ok: true, result: { hash, engine: 'webcrypto-pbkdf2-fallback' } });
    } else if (op === 'hmacSha256') {
      const { key, message } = payload || {};
      if (useWasm && wasmExports) {
        const k = writeWasmStr(key);
        const m = writeWasmStr(message);
        const outBytes = wasmCallBytes(() => wasmExports.wasm_hmac_sha256_hex(k.ptr, k.len, m.ptr, m.len));
        wasmExports.wasm_dealloc(k.ptr, k.len);
        wasmExports.wasm_dealloc(m.ptr, m.len);
        self.postMessage({ id, ok: true, result: { hex: dec.decode(outBytes), engine: 'rust-wasm' } });
        return;
      }
      const hex = await hmacSha256WebCrypto(key, message);
      self.postMessage({ id, ok: true, result: { hex, engine: 'webcrypto' } });
    } else {
      self.postMessage({ id, ok: false, error: 'Unknown worker op' });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
