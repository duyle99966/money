//! Constant-time cryptography for So Chung:
//! - SHA-256 (FIPS 180-4)
//! - HMAC-SHA256 (RFC 2104)
//! - PBKDF2-HMAC-SHA256 (RFC 2898 / 8018)
//! - Blake2b-512 & Argon2id v1.3 (RFC 9106)
//! - Constant-time byte slice comparison
//! - Backward-compatible verification for legacy SHA-256 ('sochung|' + pw) & PBKDF2

#![forbid(unsafe_code)]

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/// Constant-time comparison of two byte slices (prevents timing side-channels under LTO).
#[inline(never)]
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    let a_len = core::hint::black_box(a.len());
    let b_len = core::hint::black_box(b.len());
    let mut diff: u8 = if a_len == b_len { 0 } else { 1 };
    if a_len == 0 || b_len == 0 {
        return core::hint::black_box(diff == 0);
    }
    let max_len = if a_len > b_len { a_len } else { b_len };
    for i in 0..max_len {
        let ba = core::hint::black_box(a[i % a_len]);
        let bb = core::hint::black_box(b[i % b_len]);
        diff |= ba ^ bb;
    }
    core::hint::black_box(diff == 0)
}

#[inline(always)]
fn sha256_compress(h: &mut [u32; 8], chunk: &[u8; 64]) {
    let mut w = [0u32; 64];
    for i in 0..16 {
        let j = i * 4;
        w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
    }
    for i in 16..64 {
        let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
        let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16]
            .wrapping_add(s0)
            .wrapping_add(w[i - 7])
            .wrapping_add(s1);
    }

    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = *h;
    for i in 0..64 {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = (e & f) ^ ((!e) & g);
        let temp1 = hh
            .wrapping_add(s1)
            .wrapping_add(ch)
            .wrapping_add(SHA256_K[i])
            .wrapping_add(w[i]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) ^ (a & c) ^ (b & c);
        let temp2 = s0.wrapping_add(maj);

        hh = g;
        g = f;
        f = e;
        e = d.wrapping_add(temp1);
        d = c;
        c = b;
        b = a;
        a = temp1.wrapping_add(temp2);
    }

    h[0] = h[0].wrapping_add(a);
    h[1] = h[1].wrapping_add(b);
    h[2] = h[2].wrapping_add(c);
    h[3] = h[3].wrapping_add(d);
    h[4] = h[4].wrapping_add(e);
    h[5] = h[5].wrapping_add(f);
    h[6] = h[6].wrapping_add(g);
    h[7] = h[7].wrapping_add(hh);
}

/// Zero-heap-allocation streaming SHA-256 state supporting cheap `Copy` midstates for HMAC/PBKDF2.
#[derive(Clone, Copy)]
pub struct Sha256State {
    h: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256State {
    pub const fn new() -> Self {
        Self {
            h: SHA256_IV,
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        let mut offset = 0usize;
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            offset += take;
            if self.buf_len == 64 {
                let blk = self.buf;
                sha256_compress(&mut self.h, &blk);
                self.buf_len = 0;
            }
        }
        while offset + 64 <= data.len() {
            let mut blk = [0u8; 64];
            blk.copy_from_slice(&data[offset..offset + 64]);
            sha256_compress(&mut self.h, &blk);
            offset += 64;
        }
        if offset < data.len() {
            let rem = data.len() - offset;
            self.buf[..rem].copy_from_slice(&data[offset..]);
            self.buf_len = rem;
        }
    }

    pub fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let blk = self.buf;
            sha256_compress(&mut self.h, &blk);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let blk = self.buf;
        sha256_compress(&mut self.h, &blk);

        let mut out = [0u8; 32];
        for i in 0..8 {
            out[i * 4..i * 4 + 4].copy_from_slice(&self.h[i].to_be_bytes());
        }
        out
    }
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut st = Sha256State::new();
    st.update(data);
    st.finalize()
}

pub fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    to_hex(&sha256(data))
}

#[inline]
fn hmac_midstates(key: &[u8]) -> (Sha256State, Sha256State) {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let kh = sha256(key);
        k_block[..32].copy_from_slice(&kh);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for i in 0..64 {
        ipad[i] = k_block[i] ^ 0x36;
        opad[i] = k_block[i] ^ 0x5c;
    }

    let mut ipad_mid = Sha256State::new();
    ipad_mid.update(&ipad);
    let mut opad_mid = Sha256State::new();
    opad_mid.update(&opad);
    (ipad_mid, opad_mid)
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let (mut inner_st, mut outer_st) = hmac_midstates(key);
    inner_st.update(data);
    let inner = inner_st.finalize();
    outer_st.update(&inner);
    outer_st.finalize()
}

pub fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let (ipad_mid, opad_mid) = hmac_midstates(password);

    let mut inner_st = ipad_mid;
    inner_st.update(salt);
    inner_st.update(&1u32.to_be_bytes());
    let inner = inner_st.finalize();

    let mut outer_st = opad_mid;
    outer_st.update(&inner);
    let mut u = outer_st.finalize();

    let mut dk = u;
    for _ in 1..iterations {
        let mut st_in = ipad_mid;
        st_in.update(&u);
        let h_in = st_in.finalize();

        let mut st_out = opad_mid;
        st_out.update(&h_in);
        u = st_out.finalize();

        for j in 0..32 {
            dk[j] ^= u[j];
        }
    }
    dk
}

// ---------- Base64 (Standard & Unpadded PHC) ----------
const B64_ALPHA: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64_encode(input: &[u8], pad: bool) -> String {
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ALPHA[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_ALPHA[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_ALPHA[((n >> 6) & 0x3f) as usize] as char);
        } else if pad {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_ALPHA[(n & 0x3f) as usize] as char);
        } else if pad {
            out.push('=');
        }
    }
    out
}

pub fn b64_decode(s: &str) -> Result<Vec<u8>, &'static str> {
    let bytes = s.trim_end_matches('=').as_bytes();
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for &c in bytes {
        let val = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("invalid base64"),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

// ---------- Blake2b-512 & Argon2id v1.3 (RFC 7693 / RFC 9106) ----------
const BLAKE2B_IV: [u64; 8] = [
    0x6a09e667f3bcc908, 0xbb67ae8584caa73b, 0x3c6ef372fe94f82b, 0xa54ff53a5f1d36f1,
    0x510e527fade682d1, 0x9b05688c2b3e6c1f, 0x1f83d9abfb41bd6b, 0x5be0cd19137e2179,
];

const BLAKE2B_SIGMA: [[usize; 16]; 12] = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
    [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
    [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
    [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
    [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
    [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
    [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
    [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
    [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
];

#[inline(always)]
fn blake2b_g(v: &mut [u64; 16], a: usize, b: usize, c: usize, d: usize, x: u64, y: u64) {
    v[a] = v[a].wrapping_add(v[b]).wrapping_add(x);
    v[d] = (v[d] ^ v[a]).rotate_right(32);
    v[c] = v[c].wrapping_add(v[d]);
    v[b] = (v[b] ^ v[c]).rotate_right(24);
    v[a] = v[a].wrapping_add(v[b]).wrapping_add(y);
    v[d] = (v[d] ^ v[a]).rotate_right(16);
    v[c] = v[c].wrapping_add(v[d]);
    v[b] = (v[b] ^ v[c]).rotate_right(63);
}

fn blake2b_compress(h: &mut [u64; 8], block: &[u8; 128], t: u64, last: bool) {
    let mut m = [0u64; 16];
    for i in 0..16 {
        let j = i * 8;
        m[i] = u64::from_le_bytes([
            block[j], block[j + 1], block[j + 2], block[j + 3],
            block[j + 4], block[j + 5], block[j + 6], block[j + 7],
        ]);
    }
    let mut v = [0u64; 16];
    v[..8].copy_from_slice(h);
    v[8..16].copy_from_slice(&BLAKE2B_IV);
    v[12] ^= t;
    if last {
        v[14] = !v[14];
    }
    for r in 0..12 {
        let s = &BLAKE2B_SIGMA[r];
        blake2b_g(&mut v, 0, 4, 8, 12, m[s[0]], m[s[1]]);
        blake2b_g(&mut v, 1, 5, 9, 13, m[s[2]], m[s[3]]);
        blake2b_g(&mut v, 2, 6, 10, 14, m[s[4]], m[s[5]]);
        blake2b_g(&mut v, 3, 7, 11, 15, m[s[6]], m[s[7]]);
        blake2b_g(&mut v, 0, 5, 10, 15, m[s[8]], m[s[9]]);
        blake2b_g(&mut v, 1, 6, 11, 12, m[s[10]], m[s[11]]);
        blake2b_g(&mut v, 2, 7, 8, 13, m[s[12]], m[s[13]]);
        blake2b_g(&mut v, 3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for i in 0..8 {
        h[i] ^= v[i] ^ v[i + 8];
    }
}

pub fn blake2b(out_len: usize, data: &[u8]) -> Vec<u8> {
    let mut h = BLAKE2B_IV;
    h[0] ^= 0x01010000 ^ (out_len as u64);

    if data.is_empty() {
        let block = [0u8; 128];
        blake2b_compress(&mut h, &block, 0, true);
    } else {
        let mut offset = 0usize;
        while offset + 128 < data.len() {
            let mut block = [0u8; 128];
            block.copy_from_slice(&data[offset..offset + 128]);
            offset += 128;
            blake2b_compress(&mut h, &block, offset as u64, false);
        }
        let mut block = [0u8; 128];
        let rem = data.len() - offset;
        block[..rem].copy_from_slice(&data[offset..]);
        blake2b_compress(&mut h, &block, data.len() as u64, true);
    }

    let mut full = Vec::with_capacity(64);
    for &w in &h {
        full.extend_from_slice(&w.to_le_bytes());
    }
    full.truncate(out_len);
    full
}

// Argon2 H' variable-length hash (RFC 9106 Section 3.2)
fn argon2_h_prime(out_len: usize, input: &[u8]) -> Vec<u8> {
    let mut prefixed = Vec::with_capacity(4 + input.len());
    prefixed.extend_from_slice(&(out_len as u32).to_le_bytes());
    prefixed.extend_from_slice(input);

    if out_len <= 64 {
        return blake2b(out_len, &prefixed);
    }
    let mut out = Vec::with_capacity(out_len);
    let mut v = blake2b(64, &prefixed);
    out.extend_from_slice(&v[..32]);
    let mut remaining = out_len - 32;
    while remaining > 64 {
        v = blake2b(64, &v);
        out.extend_from_slice(&v[..32]);
        remaining -= 32;
    }
    let last = blake2b(remaining, &v);
    out.extend_from_slice(&last);
    out
}

#[inline(always)]
fn f_blamka(x: u64, y: u64) -> u64 {
    let x_lo = (x & 0xffff_ffff) as u64;
    let y_lo = (y & 0xffff_ffff) as u64;
    x.wrapping_add(y).wrapping_add(2u64.wrapping_mul(x_lo.wrapping_mul(y_lo)))
}

#[inline(always)]
fn argon2_gb(v: &mut [u64; 128], a: usize, b: usize, c: usize, d: usize) {
    v[a] = f_blamka(v[a], v[b]);
    v[d] = (v[d] ^ v[a]).rotate_right(32);
    v[c] = f_blamka(v[c], v[d]);
    v[b] = (v[b] ^ v[c]).rotate_right(24);
    v[a] = f_blamka(v[a], v[b]);
    v[d] = (v[d] ^ v[a]).rotate_right(16);
    v[c] = f_blamka(v[c], v[d]);
    v[b] = (v[b] ^ v[c]).rotate_right(63);
}

#[inline(always)]
fn argon2_p(v: &mut [u64; 128], idx: [usize; 16]) {
    argon2_gb(v, idx[0], idx[4], idx[8], idx[12]);
    argon2_gb(v, idx[1], idx[5], idx[9], idx[13]);
    argon2_gb(v, idx[2], idx[6], idx[10], idx[14]);
    argon2_gb(v, idx[3], idx[7], idx[11], idx[15]);
    argon2_gb(v, idx[0], idx[5], idx[10], idx[15]);
    argon2_gb(v, idx[1], idx[6], idx[11], idx[12]);
    argon2_gb(v, idx[2], idx[7], idx[8], idx[13]);
    argon2_gb(v, idx[3], idx[4], idx[9], idx[14]);
}

fn argon2_compress(x: &[u64; 128], y: &[u64; 128]) -> [u64; 128] {
    let mut r = [0u64; 128];
    for i in 0..128 {
        r[i] = x[i] ^ y[i];
    }
    let mut z = r;
    for row in 0..8 {
        let base = row * 16;
        argon2_p(
            &mut z,
            [
                base, base + 1, base + 2, base + 3,
                base + 4, base + 5, base + 6, base + 7,
                base + 8, base + 9, base + 10, base + 11,
                base + 12, base + 13, base + 14, base + 15,
            ],
        );
    }
    for col in 0..8 {
        let c = col * 2;
        argon2_p(
            &mut z,
            [
                c, c + 1, 16 + c, 16 + c + 1,
                32 + c, 32 + c + 1, 48 + c, 48 + c + 1,
                64 + c, 64 + c + 1, 80 + c, 80 + c + 1,
                96 + c, 96 + c + 1, 112 + c, 112 + c + 1,
            ],
        );
    }
    let mut out = [0u64; 128];
    for i in 0..128 {
        out[i] = r[i] ^ z[i];
    }
    out
}

fn bytes_to_block(b: &[u8]) -> [u64; 128] {
    let mut blk = [0u64; 128];
    for i in 0..128 {
        let j = i * 8;
        blk[i] = u64::from_le_bytes([
            b[j], b[j + 1], b[j + 2], b[j + 3],
            b[j + 4], b[j + 5], b[j + 6], b[j + 7],
        ]);
    }
    blk
}

fn index_alpha(pass: u32, slice: u32, index: u32, segment_len: u32, lane_len: u32, j1: u32, same_lane: bool) -> u32 {
    let ref_area_size = if pass == 0 {
        if slice == 0 {
            index - 1
        } else if same_lane {
            slice * segment_len + index - 1
        } else {
            slice * segment_len - if index == 0 { 1 } else { 0 }
        }
    } else if same_lane {
        lane_len - segment_len + index - 1
    } else {
        lane_len - segment_len - if index == 0 { 1 } else { 0 }
    };

    let rel = (j1 as u64).wrapping_mul(j1 as u64) >> 32;
    let rel2 = (ref_area_size as u64).wrapping_mul(rel) >> 32;
    let rel_pos = (ref_area_size as u64) - 1 - rel2;
    let start_pos = if pass != 0 && slice != 3 {
        (slice + 1) * segment_len
    } else {
        0
    };
    ((start_pos as u64 + rel_pos) % (lane_len as u64)) as u32
}

/// Argon2id v1.3 (RFC 9106) - supports p=1..4, safe parameter bounds for browser WASM.
pub fn argon2id_raw(
    password: &[u8],
    salt: &[u8],
    mem_kib: u32,
    time_cost: u32,
    parallelism: u32,
    tag_len: usize,
) -> Result<Vec<u8>, &'static str> {
    argon2id_raw_with_key_ad(password, salt, b"", b"", mem_kib, time_cost, parallelism, tag_len)
}

/// Argon2id v1.3 (RFC 9106) with optional secret key and associated data.
pub fn argon2id_raw_with_key_ad(
    password: &[u8],
    salt: &[u8],
    secret: &[u8],
    ad: &[u8],
    mem_kib: u32,
    time_cost: u32,
    parallelism: u32,
    tag_len: usize,
) -> Result<Vec<u8>, &'static str> {
    if parallelism == 0 || parallelism > 4 || time_cost == 0 || time_cost > 16 || mem_kib < 8 * parallelism || mem_kib > 131_072 || tag_len == 0 || tag_len > 64 {
        return Err("invalid argon2id parameters");
    }
    let p = parallelism;
    let mut m_blocks = (mem_kib / (4 * p)) * (4 * p);
    if m_blocks < 8 * p {
        m_blocks = 8 * p;
    }
    let lane_len = m_blocks / p;
    let segment_len = lane_len / 4;

    // H0 = Blake2b-64(p || tag_len || mem_kib || time_cost || 0x13 || 2 (Argon2id) || len(P) || P || len(S) || S || len(K) || K || len(X) || X)
    let mut h0_in = Vec::with_capacity(48 + password.len() + salt.len() + secret.len() + ad.len());
    h0_in.extend_from_slice(&p.to_le_bytes());
    h0_in.extend_from_slice(&(tag_len as u32).to_le_bytes());
    h0_in.extend_from_slice(&mem_kib.to_le_bytes());
    h0_in.extend_from_slice(&time_cost.to_le_bytes());
    h0_in.extend_from_slice(&0x13u32.to_le_bytes()); // version 1.3 (19)
    h0_in.extend_from_slice(&2u32.to_le_bytes());    // type Argon2id = 2
    h0_in.extend_from_slice(&(password.len() as u32).to_le_bytes());
    h0_in.extend_from_slice(password);
    h0_in.extend_from_slice(&(salt.len() as u32).to_le_bytes());
    h0_in.extend_from_slice(salt);
    h0_in.extend_from_slice(&(secret.len() as u32).to_le_bytes());
    h0_in.extend_from_slice(secret);
    h0_in.extend_from_slice(&(ad.len() as u32).to_le_bytes());
    h0_in.extend_from_slice(ad);
    let h0 = blake2b(64, &h0_in);

    let mut mem = vec![[0u64; 128]; m_blocks as usize];
    for lane in 0..p {
        for idx in 0..2u32 {
            let mut seed = [0u8; 72];
            seed[..64].copy_from_slice(&h0);
            seed[64..68].copy_from_slice(&idx.to_le_bytes());
            seed[68..72].copy_from_slice(&lane.to_le_bytes());
            let blk_bytes = argon2_h_prime(1024, &seed);
            mem[(lane * lane_len + idx) as usize] = bytes_to_block(&blk_bytes);
        }
    }

    for pass in 0..time_cost {
        for slice in 0..4u32 {
            let data_independent = pass == 0 && slice < 2;
            for lane in 0..p {
                let start_idx = if pass == 0 && slice == 0 { 2 } else { 0 };
                let mut addr_counter = 0u64;
                let mut addr_block = [0u64; 128];
                for index in start_idx..segment_len {
                    let cur_offset = lane * lane_len + slice * segment_len + index;
                    let prev_offset = if slice == 0 && index == 0 {
                        lane * lane_len + lane_len - 1
                    } else {
                        cur_offset - 1
                    };

                    let (j1, j2) = if data_independent {
                        let idx_in_blk = (index as usize) % 128;
                        if index == start_idx || idx_in_blk == 0 {
                            addr_counter += 1;
                            let mut input_blk = [0u64; 128];
                            input_blk[0] = pass as u64;
                            input_blk[1] = lane as u64;
                            input_blk[2] = slice as u64;
                            input_blk[3] = m_blocks as u64;
                            input_blk[4] = time_cost as u64;
                            input_blk[5] = 2u64; // Argon2id
                            input_blk[6] = addr_counter;
                            let zero = [0u64; 128];
                            let tmp = argon2_compress(&zero, &input_blk);
                            addr_block = argon2_compress(&zero, &tmp);
                        }
                        let w = addr_block[idx_in_blk];
                        ((w & 0xffff_ffff) as u32, (w >> 32) as u32)
                    } else {
                        let w = mem[prev_offset as usize][0];
                        ((w & 0xffff_ffff) as u32, (w >> 32) as u32)
                    };

                    let mut ref_lane = j2 % p;
                    if pass == 0 && slice == 0 {
                        ref_lane = lane;
                    }
                    let ref_index = index_alpha(pass, slice, index, segment_len, lane_len, j1, ref_lane == lane);
                    let ref_offset = ref_lane * lane_len + ref_index;

                    let next_blk = argon2_compress(&mem[prev_offset as usize], &mem[ref_offset as usize]);
                    if pass == 0 {
                        mem[cur_offset as usize] = next_blk;
                    } else {
                        for k in 0..128 {
                            mem[cur_offset as usize][k] ^= next_blk[k];
                        }
                    }
                }
            }
        }
    }

    let mut final_blk = mem[(lane_len - 1) as usize];
    for lane in 1..p {
        let off = (lane * lane_len + lane_len - 1) as usize;
        for k in 0..128 {
            final_blk[k] ^= mem[off][k];
        }
    }
    let mut final_bytes = Vec::with_capacity(1024);
    for &w in &final_blk {
        final_bytes.extend_from_slice(&w.to_le_bytes());
    }
    Ok(argon2_h_prime(tag_len, &final_bytes))
}

// ---------- High-level Password & Session APIs ----------

pub fn legacy_sochung_sha256(password: &str) -> String {
    let mut s = String::with_capacity(8 + password.len());
    s.push_str("sochung|");
    s.push_str(password);
    sha256_hex(s.as_bytes())
}

pub fn make_pbkdf2_phc(password: &str, salt: &[u8], iterations: u32) -> String {
    let dk = pbkdf2_hmac_sha256(password.as_bytes(), salt, iterations);
    format!(
        "pbkdf2-sha256${}${}${}",
        iterations,
        b64_encode(salt, true),
        b64_encode(&dk, true)
    )
}

pub fn make_argon2id_phc(password: &str, salt: &[u8], mem_kib: u32, time_cost: u32) -> Result<String, &'static str> {
    let tag = argon2id_raw(password.as_bytes(), salt, mem_kib, time_cost, 1, 32)?;
    Ok(format!(
        "$argon2id$v=19$m={},t={},p=1${}${}",
        mem_kib,
        time_cost,
        b64_encode(salt, false),
        b64_encode(&tag, false)
    ))
}

/// Returns (ok, is_legacy):
/// - Legacy SHA-256 ('sochung|...') -> is_legacy = true
/// - PBKDF2-SHA256 -> is_legacy = false
/// - Argon2id ($argon2id$v=19$...) -> is_legacy = false
pub fn verify_password_hash(password: &str, stored_hash: &str) -> (bool, bool) {
    let sh = stored_hash.trim();
    if sh.len() == 64 && sh.bytes().all(|b| b.is_ascii_hexdigit()) {
        let computed = legacy_sochung_sha256(password);
        let lower_stored = sh.to_ascii_lowercase();
        return (ct_eq(computed.as_bytes(), lower_stored.as_bytes()), true);
    }

    if let Some(rest) = sh.strip_prefix("pbkdf2-sha256$") {
        let parts: Vec<&str> = rest.split('$').collect();
        if parts.len() != 3 {
            return (false, false);
        }
        let Ok(iter) = parts[0].parse::<u32>() else { return (false, false); };
        if !(1000..=2_000_000).contains(&iter) {
            return (false, false);
        }
        let Ok(salt) = b64_decode(parts[1]) else { return (false, false); };
        let computed = make_pbkdf2_phc(password, &salt, iter);
        return (ct_eq(computed.as_bytes(), sh.as_bytes()), false);
    }

    if sh.starts_with("$argon2id$v=19$") {
        let parts: Vec<&str> = sh.split('$').collect();
        // ["", "argon2id", "v=19", "m=...,t=...,p=...", salt, hash]
        if parts.len() != 6 {
            return (false, false);
        }
        let mut mem_kib = 0u32;
        let mut time_cost = 0u32;
        let mut par = 0u32;
        for kv in parts[3].split(',') {
            if let Some(v) = kv.strip_prefix("m=") {
                mem_kib = v.parse().unwrap_or(0);
            } else if let Some(v) = kv.strip_prefix("t=") {
                time_cost = v.parse().unwrap_or(0);
            } else if let Some(v) = kv.strip_prefix("p=") {
                par = v.parse().unwrap_or(0);
            }
        }
        let Ok(salt) = b64_decode(parts[4]) else { return (false, false); };
        let Ok(expected) = b64_decode(parts[5]) else { return (false, false); };
        if expected.is_empty() || expected.len() > 64 {
            return (false, false);
        }
        let Ok(computed) = argon2id_raw(password.as_bytes(), &salt, mem_kib, time_cost, par, expected.len()) else {
            return (false, false);
        };
        return (ct_eq(&computed, &expected), false);
    }

    (false, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn pbkdf2_rfc6070_vector() {
        let dk = pbkdf2_hmac_sha256(b"password", b"salt", 2);
        assert_eq!(
            to_hex(&dk),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
    }

    #[test]
    fn argon2id_rfc9106_vector_t3_m32_p4() {
        // RFC 9106 Section 5.3 Argon2id test vector:
        // password = 0x01 * 32, salt = 0x02 * 16, secret = 0x03 * 8, ad = 0x04 * 12, p=4, taglen=32, m=32 KiB, t=3
        let pw = [1u8; 32];
        let salt = [2u8; 16];
        let secret = [3u8; 8];
        let ad = [4u8; 12];
        let tag_with_ad = argon2id_raw_with_key_ad(&pw, &salt, &secret, &ad, 32, 3, 4, 32).unwrap();
        assert_eq!(
            to_hex(&tag_with_ad),
            "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659"
        );
        // Empty secret & ad (standard PHC password hashing mode)
        let tag_no_ad = argon2id_raw(&pw, &salt, 32, 3, 4, 32).unwrap();
        assert_eq!(
            to_hex(&tag_no_ad),
            "03aab965c12001c9d7d0d2de33192c0494b684bb148196d73c1df1acaf6d0c2e"
        );
    }

    #[test]
    fn verify_all_formats() {
        let leg = legacy_sochung_sha256("MatKhau123!");
        assert_eq!(verify_password_hash("MatKhau123!", &leg), (true, true));
        assert_eq!(verify_password_hash("wrong", &leg), (false, true));

        let pbk = make_pbkdf2_phc("MatKhau123!", b"1234567890123456", 2000);
        assert_eq!(verify_password_hash("MatKhau123!", &pbk), (true, false));

        let arg = make_argon2id_phc("MatKhau123!", b"1234567890123456", 64, 2).unwrap();
        assert_eq!(verify_password_hash("MatKhau123!", &arg), (true, false));
        assert_eq!(verify_password_hash("wrong", &arg), (false, false));
    }
}
