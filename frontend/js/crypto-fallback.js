/* Canonical Pure-JS Cryptographic Fallback for So Chung (Money-Rust)
 * Shared by both rust-bridge.js (main thread) and crypto-worker.js (Web Worker)
 * to eliminate ~45 KB of duplicate SHA-256 / HMAC / PBKDF2 / Blake2b / Argon2id v1.3 code.
 */
(function (root) {
  'use strict';

  const enc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  function encodeUtf8(str) {
    const s = String(str ?? '');
    if (enc) return enc.encode(s);
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 128) out.push(c);
      else if (c < 2048) out.push((c >> 6) | 192, (c & 63) | 128);
      else out.push((c >> 12) | 224, ((c >> 6) & 63) | 128, (c & 63) | 128);
    }
    return new Uint8Array(out);
  }

  const B64_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function bytesToB64(bytes, pad = true) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i];
      const has1 = i + 1 < bytes.length, b1 = has1 ? bytes[i + 1] : 0;
      const has2 = i + 2 < bytes.length, b2 = has2 ? bytes[i + 2] : 0;
      const n = (b0 << 16) | (b1 << 8) | b2;
      out += B64_ALPHA[(n >>> 18) & 63];
      out += B64_ALPHA[(n >>> 12) & 63];
      out += has1 ? B64_ALPHA[(n >>> 6) & 63] : (pad ? '=' : '');
      out += has2 ? B64_ALPHA[n & 63] : (pad ? '=' : '');
    }
    return out;
  }

  function b64ToBytes(b64) {
    const clean = String(b64 || '').replace(/=+$/, '');
    if (clean.length % 4 === 1) throw new Error('Invalid base64');
    const outLen = (clean.length * 3) >> 2;
    const out = new Uint8Array(outLen);
    let oi = 0;
    for (let i = 0; i < clean.length; i += 4) {
      const v0 = B64_ALPHA.indexOf(clean[i]);
      const v1 = B64_ALPHA.indexOf(clean[i + 1]);
      const c2 = clean[i + 2], v2 = c2 !== undefined ? B64_ALPHA.indexOf(c2) : 0;
      const c3 = clean[i + 3], v3 = c3 !== undefined ? B64_ALPHA.indexOf(c3) : 0;
      if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) throw new Error('Invalid base64');
      const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
      out[oi++] = (n >>> 16) & 0xff;
      if (c2 !== undefined && oi < outLen) out[oi++] = (n >>> 8) & 0xff;
      if (c3 !== undefined && oi < outLen) out[oi++] = n & 0xff;
    }
    return out;
  }

  function ctEqualStr(a, b) {
    const sa = String(a || ''), sb = String(b || '');
    const len = Math.max(sa.length, sb.length);
    let diff = sa.length ^ sb.length;
    for (let i = 0; i < len; i++) {
      diff |= sa.charCodeAt(i % (sa.length || 1)) ^ sb.charCodeAt(i % (sb.length || 1));
    }
    return diff === 0 && sa.length > 0;
  }

  function ctEqualBytes(a, b) {
    if (!a || !b) return false;
    const len = Math.max(a.length, b.length);
    let diff = a.length ^ b.length;
    for (let i = 0; i < len; i++) diff |= a[i % (a.length || 1)] ^ b[i % (b.length || 1)];
    return diff === 0 && a.length > 0;
  }

  const SHA256_K = new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ]);
  const SHA256_IV = new Uint32Array([
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19
  ]);

  function sha256CompressJs(h, chunk, off, w) {
    for (let i = 0; i < 16; i++) {
      const o = off + i * 4;
      w[i] = ((chunk[o] << 24) | (chunk[o + 1] << 16) | (chunk[o + 2] << 8) | chunk[o + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }

  function sha256BytesJs(bytes) {
    const h = new Uint32Array(SHA256_IV);
    const w = new Uint32Array(64);
    const fullEnd = Math.floor(bytes.length / 64) * 64;
    for (let off = 0; off < fullEnd; off += 64) sha256CompressJs(h, bytes, off, w);
    const rem = bytes.length - fullEnd;
    const tailLen = rem + 9 <= 64 ? 64 : 128;
    const tail = new Uint8Array(tailLen);
    if (rem > 0) tail.set(bytes.subarray(fullEnd));
    tail[rem] = 0x80;
    const bitLen = bytes.length * 8;
    const hi = Math.floor(bitLen / 0x100000000);
    const lo = bitLen >>> 0;
    tail[tailLen - 8] = (hi >>> 24) & 0xff; tail[tailLen - 7] = (hi >>> 16) & 0xff;
    tail[tailLen - 6] = (hi >>> 8) & 0xff;  tail[tailLen - 5] = hi & 0xff;
    tail[tailLen - 4] = (lo >>> 24) & 0xff; tail[tailLen - 3] = (lo >>> 16) & 0xff;
    tail[tailLen - 2] = (lo >>> 8) & 0xff;  tail[tailLen - 1] = lo & 0xff;
    for (let off = 0; off < tailLen; off += 64) sha256CompressJs(h, tail, off, w);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[i * 4] = (h[i] >>> 24) & 0xff;
      out[i * 4 + 1] = (h[i] >>> 16) & 0xff;
      out[i * 4 + 2] = (h[i] >>> 8) & 0xff;
      out[i * 4 + 3] = h[i] & 0xff;
    }
    return out;
  }

  function toHexJs(bytes) {
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return hex;
  }

  function sha256HexJs(strOrBytes) {
    const bytes = strOrBytes instanceof Uint8Array ? strOrBytes : encodeUtf8(strOrBytes);
    return toHexJs(sha256BytesJs(bytes));
  }

  function hmacSha256BytesJs(keyBytes, msgBytes) {
    const k = keyBytes.length > 64 ? sha256BytesJs(keyBytes) : keyBytes;
    const ipad = new Uint8Array(64).fill(0x36);
    const opad = new Uint8Array(64).fill(0x5c);
    for (let i = 0; i < k.length; i++) { ipad[i] ^= k[i]; opad[i] ^= k[i]; }
    const w = new Uint32Array(64);
    const ih = new Uint32Array(SHA256_IV);
    sha256CompressJs(ih, ipad, 0, w);
    const fullEnd = Math.floor(msgBytes.length / 64) * 64;
    for (let off = 0; off < fullEnd; off += 64) sha256CompressJs(ih, msgBytes, off, w);
    const rem = msgBytes.length - fullEnd;
    const tailLen = rem + 9 <= 64 ? 64 : 128;
    const tail = new Uint8Array(tailLen);
    if (rem > 0) tail.set(msgBytes.subarray(fullEnd));
    tail[rem] = 0x80;
    const bitLen = (64 + msgBytes.length) * 8;
    const hi = Math.floor(bitLen / 0x100000000), lo = bitLen >>> 0;
    tail[tailLen - 8] = (hi >>> 24) & 0xff; tail[tailLen - 7] = (hi >>> 16) & 0xff;
    tail[tailLen - 6] = (hi >>> 8) & 0xff;  tail[tailLen - 5] = hi & 0xff;
    tail[tailLen - 4] = (lo >>> 24) & 0xff; tail[tailLen - 3] = (lo >>> 16) & 0xff;
    tail[tailLen - 2] = (lo >>> 8) & 0xff;  tail[tailLen - 1] = lo & 0xff;
    for (let off = 0; off < tailLen; off += 64) sha256CompressJs(ih, tail, off, w);
    const oh = new Uint32Array(SHA256_IV);
    sha256CompressJs(oh, opad, 0, w);
    const oTail = new Uint8Array(64);
    for (let i = 0; i < 8; i++) {
      oTail[i * 4] = (ih[i] >>> 24) & 0xff; oTail[i * 4 + 1] = (ih[i] >>> 16) & 0xff;
      oTail[i * 4 + 2] = (ih[i] >>> 8) & 0xff; oTail[i * 4 + 3] = ih[i] & 0xff;
    }
    oTail[32] = 0x80;
    oTail[62] = 0x03; oTail[63] = 0x00;
    sha256CompressJs(oh, oTail, 0, w);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[i * 4] = (oh[i] >>> 24) & 0xff; out[i * 4 + 1] = (oh[i] >>> 16) & 0xff;
      out[i * 4 + 2] = (oh[i] >>> 8) & 0xff; out[i * 4 + 3] = oh[i] & 0xff;
    }
    return out;
  }

  function hmacSha256HexJs(keyStr, msgStr) {
    return toHexJs(hmacSha256BytesJs(encodeUtf8(keyStr), encodeUtf8(msgStr)));
  }

  function pbkdf2Sha256Js(pwBytes, saltBytes, iter) {
    const firstMsg = new Uint8Array(saltBytes.length + 4);
    firstMsg.set(saltBytes, 0);
    firstMsg[saltBytes.length + 3] = 1;
    let u = hmacSha256BytesJs(pwBytes, firstMsg);
    const acc = new Uint8Array(u);
    for (let r = 1; r < iter; r++) {
      u = hmacSha256BytesJs(pwBytes, u);
      for (let i = 0; i < 32; i++) acc[i] ^= u[i];
    }
    return acc;
  }

  const B2B_IV = new Uint32Array([
    0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85,
    0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
    0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c,
    0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19
  ]);
  const B2B_SIGMA = [
    0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,
    14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3,
    11,8,12,0,5,2,15,13,10,14,3,6,7,1,9,4,
    7,9,3,1,13,12,11,14,2,6,5,10,4,0,15,8,
    9,0,5,7,2,4,10,15,14,1,11,12,6,8,3,13,
    2,12,6,10,0,11,8,3,4,13,7,5,15,14,1,9,
    12,5,1,15,14,13,4,10,0,7,6,3,9,2,8,11,
    13,11,7,14,12,1,3,9,5,0,15,4,8,6,2,10,
    6,15,14,9,11,3,0,8,12,2,13,7,1,4,10,5,
    10,2,8,4,7,6,1,5,15,11,9,14,3,12,13,0,
    0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,
    14,10,4,8,9,15,13,6,1,12,0,2,11,7,5,3
  ];

  function b2bAdd(v, aIdx, bLo, bHi) {
    const ai = aIdx << 1;
    const sLo = (v[ai] + bLo) >>> 0;
    const carry = sLo < (v[ai] >>> 0) ? 1 : 0;
    v[ai] = sLo;
    v[ai + 1] = (v[ai + 1] + bHi + carry) >>> 0;
  }

  function b2bG(v, m, a, b, c, d, sIdxX, sIdxY) {
    const ai = a << 1, bi = b << 1, ci = c << 1, di = d << 1;
    const mx = sIdxX << 1, my = sIdxY << 1;
    b2bAdd(v, a, v[bi], v[bi + 1]); b2bAdd(v, a, m[mx], m[mx + 1]);
    let xLo = v[di] ^ v[ai], xHi = v[di + 1] ^ v[ai + 1];
    v[di] = xHi >>> 0; v[di + 1] = xLo >>> 0;
    b2bAdd(v, c, v[di], v[di + 1]);
    xLo = v[bi] ^ v[ci]; xHi = v[bi + 1] ^ v[ci + 1];
    v[bi] = ((xLo >>> 24) | (xHi << 8)) >>> 0; v[bi + 1] = ((xHi >>> 24) | (xLo << 8)) >>> 0;
    b2bAdd(v, a, v[bi], v[bi + 1]); b2bAdd(v, a, m[my], m[my + 1]);
    xLo = v[di] ^ v[ai]; xHi = v[di + 1] ^ v[ai + 1];
    v[di] = ((xLo >>> 16) | (xHi << 16)) >>> 0; v[di + 1] = ((xHi >>> 16) | (xLo << 16)) >>> 0;
    b2bAdd(v, c, v[di], v[di + 1]);
    xLo = v[bi] ^ v[ci]; xHi = v[bi + 1] ^ v[ci + 1];
    v[bi] = ((xLo << 1) | (xHi >>> 31)) >>> 0; v[bi + 1] = ((xHi << 1) | (xLo >>> 31)) >>> 0;
  }

  function blake2bJs(outLen, data) {
    const h = new Uint32Array(B2B_IV);
    h[0] ^= (0x01010000 | (outLen & 0xff)) >>> 0;
    const m = new Uint32Array(32), v = new Uint32Array(32), blk = new Uint8Array(128);
    const comp = (tLo, last) => {
      for (let i = 0; i < 32; i++) {
        const o = i * 4;
        m[i] = (blk[o] | (blk[o + 1] << 8) | (blk[o + 2] << 16) | (blk[o + 3] << 24)) >>> 0;
      }
      for (let i = 0; i < 16; i++) { v[i] = h[i]; v[16 + i] = B2B_IV[i]; }
      v[24] ^= tLo >>> 0;
      if (last) { v[28] = (~v[28]) >>> 0; v[29] = (~v[29]) >>> 0; }
      for (let r = 0; r < 12; r++) {
        const s = r * 16;
        b2bG(v, m, 0, 4, 8, 12, B2B_SIGMA[s], B2B_SIGMA[s + 1]);
        b2bG(v, m, 1, 5, 9, 13, B2B_SIGMA[s + 2], B2B_SIGMA[s + 3]);
        b2bG(v, m, 2, 6, 10, 14, B2B_SIGMA[s + 4], B2B_SIGMA[s + 5]);
        b2bG(v, m, 3, 7, 11, 15, B2B_SIGMA[s + 6], B2B_SIGMA[s + 7]);
        b2bG(v, m, 0, 5, 10, 15, B2B_SIGMA[s + 8], B2B_SIGMA[s + 9]);
        b2bG(v, m, 1, 6, 11, 12, B2B_SIGMA[s + 10], B2B_SIGMA[s + 11]);
        b2bG(v, m, 2, 7, 8, 13, B2B_SIGMA[s + 12], B2B_SIGMA[s + 13]);
        b2bG(v, m, 3, 4, 9, 14, B2B_SIGMA[s + 14], B2B_SIGMA[s + 15]);
      }
      for (let i = 0; i < 16; i++) h[i] = (h[i] ^ v[i] ^ v[16 + i]) >>> 0;
    };
    if (data.length === 0) {
      comp(0, true);
    } else {
      let off = 0;
      while (off + 128 < data.length) {
        blk.set(data.subarray(off, off + 128));
        off += 128;
        comp(off, false);
      }
      blk.fill(0);
      const rem = data.length - off;
      if (rem > 0) blk.set(data.subarray(off, data.length));
      comp(data.length, true);
    }
    const hb = new Uint8Array(64);
    for (let i = 0; i < 16; i++) {
      const w = h[i], o = i * 4;
      hb[o] = w & 0xff; hb[o + 1] = (w >>> 8) & 0xff; hb[o + 2] = (w >>> 16) & 0xff; hb[o + 3] = (w >>> 24) & 0xff;
    }
    return hb.slice(0, outLen);
  }

  function writeU32LE(buf, off, val) {
    buf[off] = val & 0xff; buf[off + 1] = (val >>> 8) & 0xff;
    buf[off + 2] = (val >>> 16) & 0xff; buf[off + 3] = (val >>> 24) & 0xff;
  }

  function argon2HPrimeJs(outLen, inp) {
    const pref = new Uint8Array(4 + inp.length);
    writeU32LE(pref, 0, outLen);
    pref.set(inp, 4);
    if (outLen <= 64) return blake2bJs(outLen, pref);
    const out = new Uint8Array(outLen);
    let v = blake2bJs(64, pref);
    out.set(v.subarray(0, 32), 0);
    let pos = 32, rem = outLen - 32;
    while (rem > 64) { v = blake2bJs(64, v); out.set(v.subarray(0, 32), pos); pos += 32; rem -= 32; }
    out.set(blake2bJs(rem, v), pos);
    return out;
  }

  function argon2FBlam(z, ai, bi) {
    const aLo = z[ai] >>> 0, aHi = z[ai + 1] >>> 0, bLo = z[bi] >>> 0, bHi = z[bi + 1] >>> 0;
    const x0 = aLo & 0xffff, x1 = aLo >>> 16, y0 = bLo & 0xffff, y1 = bLo >>> 16;
    const p00 = Math.imul(x0, y0) >>> 0, p01 = Math.imul(x0, y1) >>> 0;
    const p10 = Math.imul(x1, y0) >>> 0, p11 = Math.imul(x1, y1) >>> 0;
    const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
    const mLo = ((p00 & 0xffff) | ((mid & 0xffff) << 16)) >>> 0;
    const mHi = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) >>> 0;
    const dLo = (mLo << 1) >>> 0, dHi = ((mHi << 1) | (mLo >>> 31)) >>> 0;
    const s1Lo = (aLo + bLo) >>> 0, s1Hi = (aHi + bHi + (s1Lo < aLo ? 1 : 0)) >>> 0;
    const s2Lo = (s1Lo + dLo) >>> 0, s2Hi = (s1Hi + dHi + (s2Lo < s1Lo ? 1 : 0)) >>> 0;
    z[ai] = s2Lo; z[ai + 1] = s2Hi;
  }

  function argon2Gb(z, a, b, c, d) {
    const ai = a << 1, bi = b << 1, ci = c << 1, di = d << 1;
    argon2FBlam(z, ai, bi);
    let xLo = z[di] ^ z[ai], xHi = z[di + 1] ^ z[ai + 1];
    z[di] = xHi >>> 0; z[di + 1] = xLo >>> 0;
    argon2FBlam(z, ci, di);
    xLo = z[bi] ^ z[ci]; xHi = z[bi + 1] ^ z[ci + 1];
    z[bi] = ((xLo >>> 24) | (xHi << 8)) >>> 0; z[bi + 1] = ((xHi >>> 24) | (xLo << 8)) >>> 0;
    argon2FBlam(z, ai, bi);
    xLo = z[di] ^ z[ai]; xHi = z[di + 1] ^ z[ai + 1];
    z[di] = ((xLo >>> 16) | (xHi << 16)) >>> 0; z[di + 1] = ((xHi >>> 16) | (xLo << 16)) >>> 0;
    argon2FBlam(z, ci, di);
    xLo = z[bi] ^ z[ci]; xHi = z[bi + 1] ^ z[ci + 1];
    z[bi] = ((xLo << 1) | (xHi >>> 31)) >>> 0; z[bi + 1] = ((xHi << 1) | (xLo >>> 31)) >>> 0;
  }

  function argon2CompressJs(x, xOff, y, yOff, out, outOff, zScr) {
    for (let i = 0; i < 256; i++) { const v = (x[xOff + i] ^ y[yOff + i]) >>> 0; zScr[i] = v; out[outOff + i] = v; }
    for (let row = 0; row < 8; row++) {
      const b = row * 16;
      argon2Gb(zScr, b + 0, b + 4, b + 8, b + 12); argon2Gb(zScr, b + 1, b + 5, b + 9, b + 13);
      argon2Gb(zScr, b + 2, b + 6, b + 10, b + 14); argon2Gb(zScr, b + 3, b + 7, b + 11, b + 15);
      argon2Gb(zScr, b + 0, b + 5, b + 10, b + 15); argon2Gb(zScr, b + 1, b + 6, b + 11, b + 12);
      argon2Gb(zScr, b + 2, b + 7, b + 8, b + 13); argon2Gb(zScr, b + 3, b + 4, b + 9, b + 14);
    }
    for (let col = 0; col < 8; col++) {
      const c = col * 2;
      argon2Gb(zScr, c, 32 + c, 64 + c, 96 + c); argon2Gb(zScr, c + 1, 32 + c + 1, 64 + c + 1, 96 + c + 1);
      argon2Gb(zScr, 16 + c, 48 + c, 80 + c, 112 + c); argon2Gb(zScr, 16 + c + 1, 48 + c + 1, 80 + c + 1, 112 + c + 1);
      argon2Gb(zScr, c, 32 + c + 1, 80 + c, 112 + c + 1); argon2Gb(zScr, c + 1, 48 + c, 80 + c + 1, 96 + c);
      argon2Gb(zScr, 16 + c, 48 + c + 1, 64 + c, 96 + c + 1); argon2Gb(zScr, 16 + c + 1, 32 + c, 64 + c + 1, 112 + c);
    }
    for (let i = 0; i < 256; i++) out[outOff + i] = (out[outOff + i] ^ zScr[i]) >>> 0;
  }

  function indexAlphaJs(pass, slice, index, segLen, laneLen, j1, sameLane) {
    let refArea;
    if (pass === 0) {
      if (slice === 0) refArea = index - 1;
      else if (sameLane) refArea = slice * segLen + index - 1;
      else refArea = slice * segLen - (index === 0 ? 1 : 0);
    } else if (sameLane) {
      refArea = laneLen - segLen + index - 1;
    } else {
      refArea = laneLen - segLen - (index === 0 ? 1 : 0);
    }
    const j1b = BigInt(j1 >>> 0);
    const rel = (j1b * j1b) >> 32n;
    const rel2 = (BigInt(refArea >>> 0) * rel) >> 32n;
    const relPos = BigInt(refArea >>> 0) - 1n - rel2;
    const startPos = (pass !== 0 && slice !== 3) ? BigInt((slice + 1) * segLen) : 0n;
    return Number((startPos + relPos) % BigInt(laneLen));
  }

  function argon2idRawJs(pwBytes, saltBytes, memKib, timeCost, parallelism, tagLen) {
    if (!parallelism || parallelism > 4 || !timeCost || timeCost > 16 || memKib < 8 * parallelism || memKib > 131072 || !tagLen || tagLen > 64) {
      return null;
    }
    const p = parallelism;
    let mBlocks = Math.floor(memKib / (4 * p)) * (4 * p);
    if (mBlocks < 8 * p) mBlocks = 8 * p;
    const laneLen = mBlocks / p;
    const segLen = laneLen / 4;
    const h0In = new Uint8Array(40 + pwBytes.length + saltBytes.length);
    writeU32LE(h0In, 0, p); writeU32LE(h0In, 4, tagLen); writeU32LE(h0In, 8, memKib);
    writeU32LE(h0In, 12, timeCost); writeU32LE(h0In, 16, 0x13); writeU32LE(h0In, 20, 2);
    writeU32LE(h0In, 24, pwBytes.length); h0In.set(pwBytes, 28);
    const sOff = 28 + pwBytes.length;
    writeU32LE(h0In, sOff, saltBytes.length); h0In.set(saltBytes, sOff + 4);
    const h0 = blake2bJs(64, h0In);
    const mem = new Uint32Array(mBlocks * 256);
    const seed = new Uint8Array(72);
    seed.set(h0, 0);
    for (let lane = 0; lane < p; lane++) {
      for (let idx = 0; idx < 2; idx++) {
        writeU32LE(seed, 64, idx); writeU32LE(seed, 68, lane);
        const blk = argon2HPrimeJs(1024, seed);
        const base = (lane * laneLen + idx) * 256;
        for (let i = 0; i < 256; i++) {
          const o = i * 4;
          mem[base + i] = (blk[o] | (blk[o + 1] << 8) | (blk[o + 2] << 16) | (blk[o + 3] << 24)) >>> 0;
        }
      }
    }
    const zero = new Uint32Array(256), inBlk = new Uint32Array(256), tmpBlk = new Uint32Array(256);
    const addrBlk = new Uint32Array(256), nxtBlk = new Uint32Array(256), zScr = new Uint32Array(256);
    for (let pass = 0; pass < timeCost; pass++) {
      for (let slice = 0; slice < 4; slice++) {
        const dataIndep = pass === 0 && slice < 2;
        for (let lane = 0; lane < p; lane++) {
          const startIdx = (pass === 0 && slice === 0) ? 2 : 0;
          let addrCtr = 0;
          for (let index = startIdx; index < segLen; index++) {
            const curOff = (lane * laneLen + slice * segLen + index) * 256;
            const prevOff = ((slice === 0 && index === 0) ? (lane * laneLen + laneLen - 1) : (lane * laneLen + slice * segLen + index - 1)) * 256;
            let j1, j2;
            if (dataIndep) {
              const idxInBlk = index % 128;
              if (index === startIdx || idxInBlk === 0) {
                addrCtr += 1;
                inBlk.fill(0);
                inBlk[0] = pass; inBlk[2] = lane; inBlk[4] = slice;
                inBlk[6] = mBlocks; inBlk[8] = timeCost; inBlk[10] = 2; inBlk[12] = addrCtr;
                argon2CompressJs(zero, 0, inBlk, 0, tmpBlk, 0, zScr);
                argon2CompressJs(zero, 0, tmpBlk, 0, addrBlk, 0, zScr);
              }
              j1 = addrBlk[idxInBlk * 2]; j2 = addrBlk[idxInBlk * 2 + 1];
            } else {
              j1 = mem[prevOff]; j2 = mem[prevOff + 1];
            }
            let refLane = (j2 >>> 0) % p;
            if (pass === 0 && slice === 0) refLane = lane;
            const refIdx = indexAlphaJs(pass, slice, index, segLen, laneLen, j1, refLane === lane);
            const refOff = (refLane * laneLen + refIdx) * 256;
            argon2CompressJs(mem, prevOff, mem, refOff, nxtBlk, 0, zScr);
            if (pass === 0) mem.set(nxtBlk, curOff);
            else for (let k = 0; k < 256; k++) mem[curOff + k] = (mem[curOff + k] ^ nxtBlk[k]) >>> 0;
          }
        }
      }
    }
    const fin = new Uint32Array(256);
    fin.set(mem.subarray((laneLen - 1) * 256, laneLen * 256));
    for (let lane = 1; lane < p; lane++) {
      const off = (lane * laneLen + laneLen - 1) * 256;
      for (let k = 0; k < 256; k++) fin[k] = (fin[k] ^ mem[off + k]) >>> 0;
    }
    const finBytes = new Uint8Array(1024);
    for (let i = 0; i < 256; i++) writeU32LE(finBytes, i * 4, fin[i]);
    return argon2HPrimeJs(tagLen, finBytes);
  }

  function hashArgon2idJs(password, saltBytes, memKib, timeCost) {
    const tag = argon2idRawJs(encodeUtf8(password), saltBytes, memKib, timeCost, 1, 32);
    if (!tag) return null;
    return `$argon2id$v=19$m=${memKib},t=${timeCost},p=1$${bytesToB64(saltBytes, false)}$${bytesToB64(tag, false)}`;
  }

  function verifyArgon2idJs(password, storedHash) {
    const parts = String(storedHash || '').split('$');
    if (parts.length !== 6 || parts[1] !== 'argon2id' || parts[2] !== 'v=19') return false;
    let memKib = 0, timeCost = 0, par = 0;
    for (const kv of parts[3].split(',')) {
      if (kv.startsWith('m=')) memKib = parseInt(kv.slice(2), 10) || 0;
      else if (kv.startsWith('t=')) timeCost = parseInt(kv.slice(2), 10) || 0;
      else if (kv.startsWith('p=')) par = parseInt(kv.slice(2), 10) || 0;
    }
    try {
      const salt = b64ToBytes(parts[4]), exp = b64ToBytes(parts[5]);
      if (!exp.length || exp.length > 64) return false;
      const tag = argon2idRawJs(encodeUtf8(password), salt, memKib, timeCost, par, exp.length);
      return !!(tag && ctEqualBytes(tag, exp));
    } catch (_) {
      return false;
    }
  }

  const cfApi = Object.freeze({
    bytesToB64,
    b64ToBytes,
    ctEqualStr,
    ctEqualBytes,
    sha256BytesJs,
    sha256HexJs,
    toHexJs,
    hmacSha256BytesJs,
    hmacSha256HexJs,
    pbkdf2Sha256Js,
    blake2bJs,
    argon2idRawJs,
    hashArgon2idJs,
    verifyArgon2idJs
  });
  root.MONEY_CRYPTO_FALLBACK = cfApi;
  if (typeof module !== 'undefined' && module.exports) module.exports = cfApi;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : window));
