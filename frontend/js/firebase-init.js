/* Firebase Realtime Database + Firebase Auth adapter (module, strict CSP compliant) */
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js";
import {
  getDatabase, ref, set, get, remove, onValue, update, runTransaction,
  query, orderByChild, equalTo, limitToLast
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js";
import {
  getAuth,
  initializeAuth,
  browserLocalPersistence,
  indexedDBLocalPersistence,
  inMemoryPersistence,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updatePassword,
  deleteUser,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";

const firebaseConfig = {
  apiKey: "AIzaSyDkVBjLD4FVKWL2wkAeM48Q-8PKJVV1c6c",
  authDomain: "money-3273d.firebaseapp.com",
  databaseURL: "https://money-3273d-default-rtdb.firebaseio.com",
  projectId: "money-3273d",
  storageBucket: "money-3273d.firebasestorage.app",
  messagingSenderId: "798055443947",
  appId: "1:798055443947:web:440305518c32c609f2fdae",
  measurementId: "G-C27MKKBNPL"
};

const AUTH_DOMAIN_SUFFIX = '@sochung.money-3273d.internal';
const AUTH_KDF_V2_ITER = 60000;
const cleanUsername = (username) => String(username || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toLowerCase();
const toInternalEmail = (username, epoch = 0) => {
  const u = cleanUsername(username);
  const ep = Math.trunc(Number(epoch) || 0);
  return ep > 0 ? `${u}.r${ep}${AUTH_DOMAIN_SUFFIX}` : `${u}${AUTH_DOMAIN_SUFFIX}`;
};

function b64ToHex(b64) {
  const bin = atob(String(b64 || ''));
  let hex = '';
  for (let i = 0; i < bin.length; i++) {
    hex += bin.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return hex;
}

async function deriveAuthSecretV1(username, password) {
  const uname = cleanUsername(username);
  const keyStr = 'sochung-fb-auth-v1|' + uname;
  const msgStr = String(password ?? '');
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.hmacSha256HexSync === 'function') {
    const res = globalThis.MONEY_RUST.hmacSha256HexSync(keyStr, msgStr);
    if (res && /^[0-9a-f]{64}$/.test(res)) return res;
  }
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(msgStr));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function deriveAuthSecretV2(username, password, authSalt) {
  const uname = cleanUsername(username);
  const pwStr = String(password ?? '');
  const enc = new TextEncoder();
  const saltBytes = enc.encode(`sochung-fb-auth-v2|money-3273d|${authSalt || 'bootstrap'}|${uname}`);
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.hashPbkdf2Async === 'function') {
    try {
      const res = await globalThis.MONEY_RUST.hashPbkdf2Async(pwStr, saltBytes, AUTH_KDF_V2_ITER);
      if (res && typeof res.hash === 'string') {
        const parts = res.hash.split('$');
        if (parts.length === 4) {
          const hex = b64ToHex(parts[3]);
          if (/^[0-9a-f]{64}$/.test(hex)) return hex;
        }
      }
    } catch (_) {}
  }
  const keyMat = await crypto.subtle.importKey('raw', enc.encode(pwStr), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: AUTH_KDF_V2_ITER },
    keyMat,
    256
  );
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const _isLocalSandbox = typeof location !== 'undefined' && new URLSearchParams(location.search).get('local') === '1';

if (_isLocalSandbox) {
  window.FIREBASE_STORE = null;
  window.FIREBASE_READY = Promise.resolve(false);
} else try {
  const app = initializeApp(firebaseConfig);
  const rtdb = getDatabase(app);
  const isStandaloneOrIOS = typeof window !== 'undefined' && (
    (typeof navigator !== 'undefined' && (navigator.standalone === true || /iPhone|iPad|iPod/i.test(navigator.userAgent || '')))
    || (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches)
  );
  let auth;
  try {
    auth = initializeAuth(app, {
      persistence: isStandaloneOrIOS
        ? [browserLocalPersistence, inMemoryPersistence]
        : [browserLocalPersistence, indexedDBLocalPersistence, inMemoryPersistence]
    });
  } catch (_) {
    auth = getAuth(app);
  }
  let _offset = 0;
  let _connected = true;
  let _cachedAuthSalt = null;
  let _verifiedBoundKey = '';

  async function fetchRtdbJson(path, timeoutMs = 2500) {
    if (typeof fetch !== 'function' || !firebaseConfig.databaseURL) return undefined;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : 0;
    try {
      const base = firebaseConfig.databaseURL.replace(/\/+$/, '');
      const rel = String(path || '').replace(/^\/+/, '');
      const res = await fetch(`${base}/${rel}.json`, {
        method: 'GET',
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined
      });
      if (!res.ok) return undefined;
      return await res.json();
    } catch (_) {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function getProjectAuthSalt() {
    if (typeof _cachedAuthSalt === 'string') return _cachedAuthSalt;
    const restVal = await fetchRtdbJson('config/client/auth_salt');
    if (restVal !== undefined) {
      const val = restVal === null ? '' : String(restVal || '');
      if (val) _cachedAuthSalt = val;
      return val;
    }
    try {
      const snap = await Promise.race([
        get(ref(rtdb, 'config/client/auth_salt')),
        new Promise(r => setTimeout(() => r(null), 2000))
      ]);
      const val = snap && typeof snap.exists === 'function' && snap.exists() ? String(snap.val() || '') : '';
      if (val) _cachedAuthSalt = val;
      return val;
    } catch (_) {
      return '';
    }
  }

  async function getUserAuthEpoch(uname) {
    const cleanU = String(uname || '').trim().toLowerCase();
    if (cleanU) {
      const restVal = await fetchRtdbJson('config/auth_epochs/' + encodeURIComponent(cleanU));
      if (restVal !== undefined) {
        const v = Math.trunc(Number(restVal) || 0);
        return v > 0 ? v : 0;
      }
    }
    try {
      const snap = await Promise.race([
        get(ref(rtdb, 'config/auth_epochs/' + uname)),
        new Promise(r => setTimeout(() => r(null), 2000))
      ]);
      if (snap && typeof snap.exists === 'function' && snap.exists()) {
        const v = Math.trunc(Number(snap.val()) || 0);
        return v > 0 ? v : 0;
      }
      return 0;
    } catch (_) {
      return 0;
    }
  }

  let _authSettled = false;
  const _authReadyPromise = new Promise((resolve) => {
    let unsub = null;
    unsub = onAuthStateChanged(auth, user => {
      if (!user) _verifiedBoundKey = '';
      if (!_authSettled) {
        _authSettled = true;
        resolve(true);
      }
      if (typeof unsub === 'function') {
        try { unsub(); } catch (_) {}
      }
    }, () => {
      if (!_authSettled) {
        _authSettled = true;
        resolve(false);
      }
    });
    setTimeout(() => {
      if (!_authSettled) {
        _authSettled = true;
        resolve(false);
      }
    }, 3000);
  });

  onValue(ref(rtdb, '.info/serverTimeOffset'), s => {
    const v = s.val();
    _offset = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  }, () => {});

  onValue(ref(rtdb, '.info/connected'), s => {
    _connected = !!s.val();
  }, () => {});

  window.FIREBASE_STORE = {
    doc(path) {
      const r = ref(rtdb, path);
      return {
        async set(data) { await set(r, data); },
        async get() { const snap = await get(r); return { exists: snap.exists(), data: snap.val() }; },
        async delete() { await remove(r); },
        async update(part) { await update(r, part); },
        async transaction(fn) {
          const res = await runTransaction(r, fn, { applyLocally: false });
          return {
            committed: !!res.committed,
            exists: res.snapshot ? res.snapshot.exists() : false,
            data: res.snapshot ? res.snapshot.val() : null
          };
        }
      };
    },
    watchDoc(path, cb, errCb) {
      const r = ref(rtdb, path);
      return onValue(r, snap => {
        cb(snap.exists() ? snap.val() : null);
      }, err => { if (errCb) errCb(err); });
    },
    collection(path) {
      const r = ref(rtdb, path);
      return {
        onSnapshot(cb, errCb) {
          return onValue(r, snap => {
            const val = snap.val() || {};
            cb({ docs: Object.entries(val).map(([id, data]) => ({ id, data })) });
          }, err => { if (errCb) errCb(err); });
        }
      };
    },
    queryCollection(path, opts = {}) {
      const constraints = [];
      if (opts && opts.orderBy) {
        constraints.push(orderByChild(String(opts.orderBy)));
        if (opts.equalTo !== undefined) constraints.push(equalTo(opts.equalTo));
      }
      if (opts && typeof opts.limitToLast === 'number' && opts.limitToLast > 0) {
        constraints.push(limitToLast(Math.trunc(opts.limitToLast)));
      }
      const qRef = constraints.length ? query(ref(rtdb, path), ...constraints) : ref(rtdb, path);
      return {
        onSnapshot(cb, errCb) {
          return onValue(qRef, snap => {
            const docs = [];
            if (typeof snap.forEach === 'function') {
              snap.forEach(ch => { docs.push({ id: ch.key, data: ch.val() }); });
            } else {
              const val = snap.val() || {};
              for (const [id, data] of Object.entries(val)) docs.push({ id, data });
            }
            cb({ docs });
          }, err => { if (errCb) errCb(err); });
        }
      };
    },
    async multi(map) {
      await update(ref(rtdb), map);
    },
    onConnection(cb) {
      return onValue(ref(rtdb, '.info/connected'), s => cb(!!s.val()), () => cb(false));
    },
    isConnected() { return _connected; },
    serverOffset() { return _offset; },

    async waitAuthReady() {
      return _authReadyPromise;
    },
    authCurrentUser() {
      return auth.currentUser || null;
    },
    async authenticateOrProvision(username, password) {
      const uname = cleanUsername(username);
      if (!uname) return { ok: false, fallback: false, code: 'auth/invalid-username' };
      const [authSalt, epoch] = await Promise.all([getProjectAuthSalt(), getUserAuthEpoch(uname)]);
      const email = toInternalEmail(uname, epoch);
      const v2Secret = await deriveAuthSecretV2(uname, password, authSalt);
      const isFallbackCode = c => c === 'auth/operation-not-allowed' || c === 'auth/configuration-not-found'
        || c === 'auth/network-request-failed' || c === 'auth/too-many-requests' || c === 'auth/internal-error';
      const isRetryCode = c => c === 'auth/user-not-found' || c === 'auth/invalid-credential'
        || c === 'auth/invalid-login-credentials' || c === 'auth/wrong-password';

      try {
        const cred = await signInWithEmailAndPassword(auth, email, v2Secret);
        return { ok: true, uid: cred.user.uid, email, provisioned: false, epoch, kdf: 'v2' };
      } catch (err) {
        const code = (err && err.code) || '';
        if (isFallbackCode(code)) {
          return { ok: false, fallback: true, code };
        }
        if (isRetryCode(code)) {
          if (authSalt) {
            // Tài khoản được khởi tạo trước khi ADMIN ghi config/client/auth_salt (dùng muối 'bootstrap')
            const bootV2Secret = await deriveAuthSecretV2(uname, password, '');
            if (bootV2Secret !== v2Secret) {
              try {
                const credBoot = await signInWithEmailAndPassword(auth, email, bootV2Secret);
                updatePassword(credBoot.user, v2Secret).catch(() => {});
                return { ok: true, uid: credBoot.user.uid, email, provisioned: false, epoch, kdf: 'v2-bootstrap-upgraded' };
              } catch (_) {}
            }
          }
          if (epoch === 0) {
            // Thử tương thích ngược với tài khoản v1 trước đó rồi nâng cấp âm thầm lên PBKDF2 v2
            const v1Secret = await deriveAuthSecretV1(uname, password);
            if (v1Secret !== v2Secret) {
              try {
                const cred1 = await signInWithEmailAndPassword(auth, email, v1Secret);
                updatePassword(cred1.user, v2Secret).catch(() => {});
                return { ok: true, uid: cred1.user.uid, email, provisioned: false, epoch, kdf: 'v1-upgraded' };
              } catch (_) {}
            }
          }
          try {
            const created = await createUserWithEmailAndPassword(auth, email, v2Secret);
            return { ok: true, uid: created.user.uid, email, provisioned: true, epoch, kdf: 'v2' };
          } catch (cErr) {
            const cCode = (cErr && cErr.code) || '';
            if (isFallbackCode(cCode)) {
              return { ok: false, fallback: true, code: cCode };
            }
            if (cCode === 'auth/email-already-in-use') {
              return { ok: false, fallback: false, code: 'auth/wrong-password' };
            }
            return { ok: false, fallback: false, code: cCode || code };
          }
        }
        return { ok: false, fallback: false, code };
      }
    },
    async ensureAuthUidBound(username) {
      const u = auth.currentUser;
      const uname = cleanUsername(username);
      if (!u || !uname) return { ok: false, code: 'auth/no-current-user' };
      const epoch = await getUserAuthEpoch(uname);
      const expectedEmail = toInternalEmail(uname, epoch);
      if (u.uid !== uname && u.email && u.email.toLowerCase() !== expectedEmail.toLowerCase()) {
        return { ok: false, code: 'auth/email-epoch-mismatch' };
      }
      const cacheKey = `${u.uid}:${uname}:${epoch}`;
      if (_verifiedBoundKey === cacheKey) return { ok: true, cached: true };

      const payload = {
        username: uname,
        email: u.email || expectedEmail,
        epoch,
        updated_at: new Date().toISOString()
      };

      let idToken = '';
      if (typeof u.getIdToken === 'function') {
        try { idToken = await u.getIdToken(); } catch (_) {}
      }

      if (typeof fetch === 'function' && firebaseConfig.databaseURL && idToken) {
        const base = firebaseConfig.databaseURL.replace(/\/+$/, '');
        const authUrl = `${base}/auth_uids/${encodeURIComponent(u.uid)}.json?auth=${encodeURIComponent(idToken)}`;
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 3500) : 0;
        try {
          const getRes = await fetch(authUrl, {
            method: 'GET',
            cache: 'no-store',
            signal: ctrl ? ctrl.signal : undefined
          });
          if (getRes.ok) {
            const cur = await getRes.json();
            if (cur && cur.username === uname) {
              _verifiedBoundKey = cacheKey;
              return { ok: true, alreadyBound: true };
            }
          }
          const putRes = await fetch(authUrl, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: ctrl ? ctrl.signal : undefined
          });
          if (putRes.ok) {
            _verifiedBoundKey = cacheKey;
            return { ok: true, boundViaRest: true };
          }
          if (putRes.status === 401 || putRes.status === 403) {
            return { ok: false, code: 'PERMISSION_DENIED' };
          }
        } catch (_) {
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      try {
        const snap = await Promise.race([
          get(ref(rtdb, `auth_uids/${u.uid}`)),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3500))
        ]);
        if (snap && typeof snap.exists === 'function' && snap.exists()) {
          const cur = snap.val();
          if (cur && cur.username === uname) {
            _verifiedBoundKey = cacheKey;
            return { ok: true, alreadyBound: true };
          }
        }
        await Promise.race([
          set(ref(rtdb, `auth_uids/${u.uid}`), payload),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3500))
        ]);
        _verifiedBoundKey = cacheKey;
        return { ok: true, boundViaSdk: true };
      } catch (err) {
        return { ok: false, code: String((err && (err.code || err.message)) || 'bind-failed') };
      }
    },
    async bindAuthUid(username) {
      const res = await this.ensureAuthUidBound(username);
      return !!(res && res.ok);
    },
    async rollbackProvisionedAuth() {
      const u = auth.currentUser;
      if (!u) return;
      try {
        await deleteUser(u);
      } catch (_) {
        try { await signOut(auth); } catch (_) {}
      }
    },
    async syncAuthPassword(username, newPassword, currentPassword) {
      const uname = cleanUsername(username);
      const authSalt = await getProjectAuthSalt();
      const nextSecret = await deriveAuthSecretV2(uname, newPassword, authSalt);
      const u = auth.currentUser;
      if (u) {
        try {
          await updatePassword(u, nextSecret);
          return true;
        } catch (_) {}
      }
      if (uname && currentPassword !== undefined && currentPassword !== null) {
        try {
          const re = await this.authenticateOrProvision(uname, currentPassword);
          if (re && re.ok && auth.currentUser) {
            await updatePassword(auth.currentUser, nextSecret);
            return true;
          }
        } catch (_) {}
      }
      return false;
    },
    async signOutAuth() {
      _verifiedBoundKey = '';
      try { await signOut(auth); } catch (_) {}
    }
  };
  window.FIREBASE_READY = Promise.resolve(true);
} catch (err) {
  console.error('Firebase init failed:', err);
  window.FIREBASE_ERROR = err;
  window.FIREBASE_READY = Promise.resolve(false);
}
