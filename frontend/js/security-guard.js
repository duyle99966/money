/* Security Guard for So Chung
 * 1. Non-extractable WebCrypto HMAC-SHA256 key in IndexedDB for session & login-guard integrity.
 * 2. Deep prototype-pollution sanitizer for untrusted JSON (backup import, localStorage).
 * 3. Idle auto-lock helper (client-side only, zero data loss).
 */
(function (root) {
  'use strict';

  const DB_NAME = 'sochung_sec_db';
  const STORE_NAME = 'keys';
  const KEY_ID = 'device_hmac_v1';
  const GUARD_PREFIX = 'guard_';
  const PIN_PBKDF2_ITER = 120000;

  let _cachedKey = null;
  const _memGuards = Object.create(null);

  function clonePlainGuard(val) {
    if (!val || typeof val !== 'object') return null;
    if (Array.isArray(val)) return val.map(x => (x && typeof x === 'object') ? { ...x } : x);
    const out = {};
    for (const k of Object.keys(val)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const v = val[k];
      out[k] = Array.isArray(v) ? v.slice() : ((v && typeof v === 'object') ? { ...v } : v);
    }
    return out;
  }

  async function saveGuardState(slot, value) {
    const key = GUARD_PREFIX + String(slot || '');
    const cloned = clonePlainGuard(value);
    if (!cloned) return false;
    _memGuards[key] = cloned;
    try {
      const db = await openKeyDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const req = tx.objectStore(STORE_NAME).put(cloned, key);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
      db.close();
    } catch (_) {}
    return true;
  }

  async function loadGuardState(slot) {
    const key = GUARD_PREFIX + String(slot || '');
    try {
      const db = await openKeyDb();
      const rec = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
      db.close();
      if (rec && typeof rec === 'object') {
        _memGuards[key] = clonePlainGuard(rec);
        return clonePlainGuard(rec);
      }
    } catch (_) {}
    return _memGuards[key] ? clonePlainGuard(_memGuards[key]) : null;
  }

  async function clearGuardState(slot) {
    const key = GUARD_PREFIX + String(slot || '');
    delete _memGuards[key];
    try {
      const db = await openKeyDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const req = tx.objectStore(STORE_NAME).delete(key);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
      db.close();
    } catch (_) {}
  }

  function openKeyDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('NO_IDB'));
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(arg);
      };
      const timer = setTimeout(() => done(reject, new Error('IDB_TIMEOUT')), 1200);
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onblocked = () => done(reject, new Error('IDB_BLOCKED'));
        req.onsuccess = () => done(resolve, req.result);
        req.onerror = () => done(reject, req.error || new Error('IDB_ERR'));
      } catch (err) {
        done(reject, err || new Error('IDB_OPEN_ERR'));
      }
    });
  }

  async function getDeviceHmacKey() {
    if (_cachedKey) return _cachedKey;
    if (typeof crypto === 'undefined' || !crypto.subtle) return null;
    try {
      const db = await openKeyDb();
      const existing = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(KEY_ID);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
      if (existing) {
        _cachedKey = existing;
        db.close();
        return _cachedKey;
      }
      // Generate non-extractable HMAC key bound to this browser profile
      const key = await crypto.subtle.generateKey(
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify']
      );
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const req = tx.objectStore(STORE_NAME).put(key, KEY_ID);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
      db.close();
      _cachedKey = key;
      return key;
    } catch (_) {
      return null;
    }
  }

  function bytesToHex(buf) {
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function hexToBytes(hex) {
    if (typeof hex !== 'string' || hex.length % 2 !== 0) return null;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      const v = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      if (!Number.isFinite(v)) return null;
      out[i] = v;
    }
    return out;
  }

  async function signPayload(payloadStr) {
    const key = await getDeviceHmacKey();
    if (!key) return null;
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadStr));
    return bytesToHex(sig);
  }

  async function verifyPayload(payloadStr, sigHex) {
    const key = await getDeviceHmacKey();
    if (!key) return false;
    const sigBytes = hexToBytes(sigHex);
    if (!sigBytes) return false;
    try {
      return await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(payloadStr));
    } catch (_) {
      return false;
    }
  }

  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  /**
   * Deeply clones plain JSON values while stripping __proto__, constructor, and prototype keys.
   */
  function stripProtoPollution(val, depth = 0) {
    if (depth > 32) throw new Error('JSON nesting depth limit exceeded');
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) {
      return val.map(item => stripProtoPollution(item, depth + 1));
    }
    const clean = {};
    for (const k of Object.keys(val)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      clean[k] = stripProtoPollution(val[k], depth + 1);
    }
    return clean;
  }

  function safeJsonParse(raw) {
    const parsed = JSON.parse(raw);
    return stripProtoPollution(parsed, 0);
  }

  async function hashPinLegacyV1(pin, saltHex) {
    const cleanPin = String(pin ?? '').trim();
    if (!/^\d{4,6}$/.test(cleanPin)) return '';
    const msg = `sochung-pin-v1|${saltHex}|${cleanPin}`;
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(msg));
      return bytesToHex(buf);
    }
    return '';
  }

  async function hashPinPbkdf2(username, pin, saltHex, iterations = PIN_PBKDF2_ITER) {
    const cleanPin = String(pin ?? '').trim();
    if (!/^\d{4,6}$/.test(cleanPin)) return '';
    const uname = String(username || '').trim().toLowerCase();
    const iter = Number.isSafeInteger(iterations) && iterations >= 100000 ? iterations : PIN_PBKDF2_ITER;
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const enc = new TextEncoder();
      const keyMat = await crypto.subtle.importKey('raw', enc.encode(cleanPin), 'PBKDF2', false, ['deriveBits']);
      const bits = await crypto.subtle.deriveBits(
        {
          name: 'PBKDF2',
          hash: 'SHA-256',
          salt: enc.encode(`sochung-pin-v2|${uname}|${saltHex}`),
          iterations: iter
        },
        keyMat,
        256
      );
      return bytesToHex(bits);
    }
    return '';
  }

  async function createPinRecord(username, pin, idleMin) {
    const uname = String(username || '').trim().toLowerCase();
    const saltBytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(saltBytes);
    const salt = bytesToHex(saltBytes);
    const hash = await hashPinPbkdf2(uname, pin, salt, PIN_PBKDF2_ITER);
    if (!hash) return null;
    const mins = Math.max(0, Math.min(120, Math.trunc(Number(idleMin) || 0)));
    const payload = `pin2|${uname}|${PIN_PBKDF2_ITER}|${salt}|${hash}|${mins}`;
    const sig = await signPayload(payload);
    return {
      v: 2,
      kdf: 'pbkdf2-sha256',
      iter: PIN_PBKDF2_ITER,
      salt,
      hash,
      idleMin: mins,
      sig: sig || ''
    };
  }

  async function verifyPinRecordIntegrity(username, rec) {
    if (!rec || typeof rec !== 'object' || !rec.salt || !rec.hash) return false;
    const uname = String(username || '').trim().toLowerCase();
    const mins = Math.trunc(Number(rec.idleMin) || 0);
    const hmacKey = await getDeviceHmacKey();
    if (rec.v === 2) {
      if (!Number.isSafeInteger(rec.iter) || rec.iter < 100000 || rec.iter > 1000000) return false;
      if (hmacKey) {
        if (!rec.sig) return false;
        const payload = `pin2|${uname}|${rec.iter}|${rec.salt}|${rec.hash}|${mins}`;
        if (await verifyPayload(payload, rec.sig)) return true;
        if (username && String(username) !== uname) {
          return await verifyPayload(`pin2|${username}|${rec.iter}|${rec.salt}|${rec.hash}|${mins}`, rec.sig);
        }
        return false;
      }
      return true;
    }
    if (rec.v === 1) {
      if (hmacKey) {
        if (!rec.sig) return false;
        const payload = `pin1|${username}|${rec.salt}|${rec.hash}|${mins}`;
        if (await verifyPayload(payload, rec.sig)) return true;
        if (uname !== String(username)) {
          return await verifyPayload(`pin1|${uname}|${rec.salt}|${rec.hash}|${mins}`, rec.sig);
        }
        return false;
      }
      return true;
    }
    return false;
  }

  async function verifyPinCode(username, pin, rec) {
    const okInt = await verifyPinRecordIntegrity(username, rec);
    if (!okInt) return false;
    const computed = rec.v === 2
      ? await hashPinPbkdf2(username, pin, rec.salt, rec.iter)
      : await hashPinLegacyV1(pin, rec.salt);
    if (!computed || computed.length !== rec.hash.length) return false;
    let diff = 0;
    for (let i = 0; i < computed.length; i++) {
      diff |= computed.charCodeAt(i) ^ rec.hash.charCodeAt(i);
    }
    return diff === 0;
  }

  const secApi = {
    PIN_PBKDF2_ITER,
    getDeviceHmacKey,
    signPayload,
    verifyPayload,
    saveGuardState,
    loadGuardState,
    clearGuardState,
    stripProtoPollution,
    safeJsonParse,
    createPinRecord,
    verifyPinRecordIntegrity,
    verifyPinCode
  };
  Object.freeze(secApi);
  root.MONEY_SEC = secApi;
})(typeof globalThis !== 'undefined' ? globalThis : window);
