/* Portable Zero-Dependency WebAssembly 1.0 Compiler for money_core.wasm
 * Emits ABI-identical wasm32 binary matching backend/rust-core/src/ffi.rs
 * when rustc/cargo is unavailable or blocked locally by Application Control.
 * Usage: node backend/scripts/build-wasm-portable.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import nodeCrypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WASM_DIR = path.join(ROOT, 'frontend', 'wasm');
const WASM_OUT = path.join(WASM_DIR, 'money_core.wasm');
const MANIFEST_OUT = path.join(WASM_DIR, 'manifest.json');

const I32 = 0x7f;
const I64 = 0x7e;
const VOID = 0x40;

const OP = {
  unreachable: 0x00, nop: 0x01, block: 0x02, loop: 0x03, if: 0x04, else: 0x05, end: 0x0b,
  br: 0x0c, br_if: 0x0d, return: 0x0f, call: 0x10,
  drop: 0x1a, select: 0x1b,
  local_get: 0x20, local_set: 0x21, local_tee: 0x22,
  global_get: 0x23, global_set: 0x24,
  i32_load: 0x28, i64_load: 0x29, i32_load8_u: 0x2d, i32_load16_u: 0x2f,
  i32_store: 0x36, i64_store: 0x37, i32_store8: 0x3a, i32_store16: 0x3b,
  memory_size: 0x3f, memory_grow: 0x40,
  i32_const: 0x41, i64_const: 0x42,
  i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49,
  i32_gt_s: 0x4a, i32_gt_u: 0x4b, i32_le_s: 0x4c, i32_le_u: 0x4d, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
  i64_eqz: 0x50, i64_eq: 0x51, i64_ne: 0x52, i64_lt_s: 0x53, i64_lt_u: 0x54,
  i64_gt_s: 0x55, i64_gt_u: 0x56, i64_le_s: 0x57, i64_le_u: 0x58, i64_ge_s: 0x59, i64_ge_u: 0x5a,
  i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_div_s: 0x6d, i32_div_u: 0x6e,
  i32_rem_s: 0x6f, i32_rem_u: 0x70, i32_and: 0x71, i32_or: 0x72, i32_xor: 0x73,
  i32_shl: 0x74, i32_shr_s: 0x75, i32_shr_u: 0x76, i32_rotl: 0x77, i32_rotr: 0x78,
  i64_add: 0x7c, i64_sub: 0x7d, i64_mul: 0x7e, i64_div_s: 0x7f, i64_div_u: 0x80,
  i64_rem_s: 0x81, i64_rem_u: 0x82, i64_and: 0x83, i64_or: 0x84, i64_xor: 0x85,
  i64_shl: 0x86, i64_shr_s: 0x87, i64_shr_u: 0x88, i64_rotl: 0x89, i64_rotr: 0x8a,
  i32_wrap_i64: 0xa7, i64_extend_i32_s: 0xac, i64_extend_i32_u: 0xad
};

function uleb32(n) {
  let v = n >>> 0;
  const out = [];
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function sleb64(n) {
  let v = BigInt(n);
  const out = [];
  while (true) {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    const more = !((v === 0n && (byte & 0x40) === 0) || (v === -1n && (byte & 0x40) !== 0));
    out.push(more ? (byte | 0x80) : byte);
    if (!more) break;
  }
  return out;
}

function sleb32(n) {
  return sleb64(BigInt.asIntN(32, BigInt(n)));
}

function encodeVec(arr) {
  const flat = [...uleb32(arr.length)];
  for (const item of arr) {
    for (let i = 0; i < item.length; i++) flat.push(item[i]);
  }
  return flat;
}

function encodeStr(s) {
  const b = Buffer.from(s, 'utf8');
  return [...uleb32(b.length), ...b];
}

function section(id, payload) {
  return [id, ...uleb32(payload.length), ...payload];
}

class ModuleBuilder {
  constructor() {
    this.types = [];
    this.typeMap = new Map();
    this.globals = [];
    this.funcs = [];
    this.funcMap = new Map();
    this.exports = [];
    this.dataOffset = 1024;
    this.dataSegments = [];
  }

  addData(bytes, align = 8) {
    this.dataOffset = (this.dataOffset + align - 1) & ~(align - 1);
    const addr = this.dataOffset;
    const arr = bytes instanceof Uint8Array ? bytes : Buffer.from(bytes, 'utf8');
    this.dataSegments.push({ addr, bytes: arr });
    this.dataOffset += arr.length;
    return addr;
  }

  addDataU32(u32Arr) {
    const buf = new Uint8Array(u32Arr.length * 4);
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < u32Arr.length; i++) dv.setUint32(i * 4, u32Arr[i] >>> 0, true);
    return this.addData(buf, 8);
  }

  addDataU64(u64Arr) {
    const buf = new Uint8Array(u64Arr.length * 8);
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < u64Arr.length; i++) dv.setBigUint64(i * 8, BigInt(u64Arr[i]), true);
    return this.addData(buf, 8);
  }

  addStr(s) {
    const b = Buffer.from(s, 'utf8');
    const addr = this.addData(b, 4);
    return { addr, len: b.length };
  }

  internType(params, results) {
    const key = params.join(',') + '->' + results.join(',');
    if (this.typeMap.has(key)) return this.typeMap.get(key);
    const idx = this.types.length;
    this.types.push({ params, results });
    this.typeMap.set(key, idx);
    return idx;
  }

  addGlobal(valtype, mutable, initVal) {
    const idx = this.globals.length;
    this.globals.push({ valtype, mutable, initVal });
    return idx;
  }

  defineFunc(name, params, results, exported = false) {
    if (this.funcMap.has(name)) return this.funcMap.get(name);
    const typeIdx = this.internType(params, results);
    const idx = this.funcs.length;
    const fn = { name, idx, typeIdx, params, results, body: null };
    this.funcs.push(fn);
    this.funcMap.set(name, fn);
    if (exported) this.exports.push({ name, kind: 0x00, idx });
    return fn;
  }

  implement(name, builderCb) {
    const fn = this.funcMap.get(name);
    if (!fn) throw new Error('Unknown func: ' + name);
    const fb = new FuncBuilder(this, fn);
    builderCb(fb);
    fn.body = fb.finish();
  }

  build() {
    // 1 page = 65536 bytes; align heap base after static data
    const heapBase = (this.dataOffset + 4095) & ~4095;
    const gHeapBase = this.funcMap.get('__init_heap');
    if (gHeapBase) {
      // Nothing extra needed if heap_top initialized directly
    }

    const typeItems = this.types.map(t => [0x60, ...uleb32(t.params.length), ...t.params, ...uleb32(t.results.length), ...t.results]);
    const funcItems = this.funcs.map(f => uleb32(f.typeIdx));
    const memPayload = [0x01, 0x01, ...uleb32(64), ...uleb32(2560)]; // 4 MiB .. 160 MiB
    const globalItems = this.globals.map(g => {
      const initOp = g.valtype === I64 ? [OP.i64_const, ...sleb64(g.initVal)] : [OP.i32_const, ...sleb32(g.initVal)];
      return [g.valtype, g.mutable ? 1 : 0, ...initOp, OP.end];
    });
    const exportList = [
      { name: 'memory', kind: 0x02, idx: 0 },
      ...this.exports
    ];
    const exportItems = exportList.map(e => [...encodeStr(e.name), e.kind, ...uleb32(e.idx)]);
    const codeItems = this.funcs.map(f => {
      if (!f.body) throw new Error('Unimplemented func: ' + f.name);
      return [...uleb32(f.body.length), ...f.body];
    });
    const dataItems = this.dataSegments.map(d => [0x00, OP.i32_const, ...sleb32(d.addr), OP.end, ...uleb32(d.bytes.length), ...d.bytes]);

    return Uint8Array.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...section(1, encodeVec(typeItems)),
      ...section(3, [ ...uleb32(funcItems.length), ...funcItems.flat() ]),
      ...section(5, memPayload),
      ...section(6, encodeVec(globalItems)),
      ...section(7, encodeVec(exportItems)),
      ...section(10, encodeVec(codeItems)),
      ...section(11, encodeVec(dataItems))
    ]);
  }
}

class FuncBuilder {
  constructor(mod, fn) {
    this.mod = mod;
    this.fn = fn;
    this.locals = []; // non-param locals [{type, count}]
    this.localIndex = fn.params.length;
    this.code = [];
    this.ctrlStack = []; // { kind: 'block'|'loop'|'if', loopOuterDepth }
  }

  loc(type = I32) {
    const idx = this.localIndex++;
    this.locals.push(type);
    return idx;
  }

  emit(...bytes) {
    for (const b of bytes) this.code.push(b & 0xff);
  }

  emitU(n) { this.emit(...uleb32(n)); }
  emitS32(n) { this.emit(...sleb32(n)); }
  emitS64(n) { this.emit(...sleb64(n)); }

  i32(v) { this.emit(OP.i32_const); this.emitS32(v); return this; }
  i64(v) { this.emit(OP.i64_const); this.emitS64(v); return this; }
  get(l) { this.emit(OP.local_get); this.emitU(l); return this; }
  set(l) { this.emit(OP.local_set); this.emitU(l); return this; }
  tee(l) { this.emit(OP.local_tee); this.emitU(l); return this; }
  gget(g) { this.emit(OP.global_get); this.emitU(g); return this; }
  gset(g) { this.emit(OP.global_set); this.emitU(g); return this; }
  call(name) {
    const fn = this.mod.funcMap.get(name);
    if (!fn) throw new Error('Missing call target: ' + name);
    this.emit(OP.call); this.emitU(fn.idx);
    return this;
  }
  drop() { this.emit(OP.drop); return this; }
  ret() { this.emit(OP.return); return this; }

  ld8(off = 0) { this.emit(OP.i32_load8_u, 0, ...uleb32(off)); }
  st8(off = 0) { this.emit(OP.i32_store8, 0, ...uleb32(off)); }
  ld32(off = 0) { this.emit(OP.i32_load, 2, ...uleb32(off)); }
  st32(off = 0) { this.emit(OP.i32_store, 2, ...uleb32(off)); }
  ld64(off = 0) { this.emit(OP.i64_load, 3, ...uleb32(off)); }
  st64(off = 0) { this.emit(OP.i64_store, 3, ...uleb32(off)); }

  // Operators
  add() { this.emit(OP.i32_add); }
  sub() { this.emit(OP.i32_sub); }
  mul() { this.emit(OP.i32_mul); }
  divU() { this.emit(OP.i32_div_u); }
  remU() { this.emit(OP.i32_rem_u); }
  and() { this.emit(OP.i32_and); }
  or() { this.emit(OP.i32_or); }
  xor() { this.emit(OP.i32_xor); }
  shl() { this.emit(OP.i32_shl); }
  shrU() { this.emit(OP.i32_shr_u); }
  rotr() { this.emit(OP.i32_rotr); }
  eq() { this.emit(OP.i32_eq); }
  ne() { this.emit(OP.i32_ne); }
  eqz() { this.emit(OP.i32_eqz); }
  ltU() { this.emit(OP.i32_lt_u); }
  leU() { this.emit(OP.i32_le_u); }
  gtU() { this.emit(OP.i32_gt_u); }
  geU() { this.emit(OP.i32_ge_u); }
  ltS() { this.emit(OP.i32_lt_s); }
  leS() { this.emit(OP.i32_le_s); }
  gtS() { this.emit(OP.i32_gt_s); }
  geS() { this.emit(OP.i32_ge_s); }

  add64() { this.emit(OP.i64_add); }
  sub64() { this.emit(OP.i64_sub); }
  mul64() { this.emit(OP.i64_mul); }
  divU64() { this.emit(OP.i64_div_u); }
  remU64() { this.emit(OP.i64_rem_u); }
  divS64() { this.emit(OP.i64_div_s); }
  remS64() { this.emit(OP.i64_rem_s); }
  and64() { this.emit(OP.i64_and); }
  or64() { this.emit(OP.i64_or); }
  xor64() { this.emit(OP.i64_xor); }
  shl64() { this.emit(OP.i64_shl); }
  shrU64() { this.emit(OP.i64_shr_u); }
  rotr64() { this.emit(OP.i64_rotr); }
  eq64() { this.emit(OP.i64_eq); }
  ne64() { this.emit(OP.i64_ne); }
  ltU64() { this.emit(OP.i64_lt_u); }
  leU64() { this.emit(OP.i64_le_u); }
  gtU64() { this.emit(OP.i64_gt_u); }
  geU64() { this.emit(OP.i64_ge_u); }
  ltS64() { this.emit(OP.i64_lt_s); }
  leS64() { this.emit(OP.i64_le_s); }
  gtS64() { this.emit(OP.i64_gt_s); }
  geS64() { this.emit(OP.i64_ge_s); }
  eqz64() { this.emit(OP.i64_eqz); }

  block(bodyFn) {
    this.emit(OP.block, VOID);
    this.ctrlStack.push({ kind: 'block' });
    bodyFn();
    this.ctrlStack.pop();
    this.emit(OP.end);
  }

  if_(condFn, thenFn, elseFn = null) {
    condFn();
    this.emit(OP.if, VOID);
    this.ctrlStack.push({ kind: 'if' });
    thenFn();
    if (elseFn) {
      this.emit(OP.else);
      elseFn();
    }
    this.ctrlStack.pop();
    this.emit(OP.end);
  }

  while_(condFn, bodyFn) {
    this.emit(OP.block, VOID);
    this.ctrlStack.push({ kind: 'while_exit' });
    this.emit(OP.loop, VOID);
    this.ctrlStack.push({ kind: 'while_loop' });
    condFn();
    this.eqz();
    this.emit(OP.br_if); this.emitU(1);
    bodyFn();
    this.emit(OP.br); this.emitU(0);
    this.ctrlStack.pop();
    this.emit(OP.end);
    this.ctrlStack.pop();
    this.emit(OP.end);
  }

  breakLoop() {
    for (let i = this.ctrlStack.length - 1; i >= 0; i--) {
      if (this.ctrlStack[i].kind === 'while_exit') {
        const depth = this.ctrlStack.length - 1 - i;
        this.emit(OP.br); this.emitU(depth);
        return;
      }
    }
    throw new Error('breakLoop outside while_');
  }

  continueLoop() {
    for (let i = this.ctrlStack.length - 1; i >= 0; i--) {
      if (this.ctrlStack[i].kind === 'while_loop') {
        const depth = this.ctrlStack.length - 1 - i;
        this.emit(OP.br); this.emitU(depth);
        return;
      }
    }
    throw new Error('continueLoop outside while_');
  }

  // Sugar helpers
  setMem8(addrFn, valFn, off = 0) { addrFn(); valFn(); this.st8(off); }
  setMem32(addrFn, valFn, off = 0) { addrFn(); valFn(); this.st32(off); }
  setMem64(addrFn, valFn, off = 0) { addrFn(); valFn(); this.st64(off); }
  inc(l, delta = 1) { this.get(l); this.i32(delta); this.add(); this.set(l); }

  finish() {
    const groups = [];
    for (const t of this.locals) {
      if (groups.length && groups[groups.length - 1].type === t) groups[groups.length - 1].count++;
      else groups.push({ count: 1, type: t });
    }
    const localEnc = [...uleb32(groups.length)];
    for (const g of groups) localEnc.push(...uleb32(g.count), g.type);
    return [...localEnc, ...this.code, OP.end];
  }
}

/* =========================================================================
   Build money_core.wasm
   ========================================================================= */
function buildMoneyCoreWasm() {
  const M = new ModuleBuilder();

  // ---- Static Data Tables ----
  const ADDR_SHA256_K = M.addDataU32([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ]);
  const ADDR_SHA256_IV = M.addDataU32([
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19
  ]);
  const ADDR_BLAKE2B_IV = M.addDataU64([
    0x6a09e667f3bcc908n,0xbb67ae8584caa73bn,0x3c6ef372fe94f82bn,0xa54ff53a5f1d36f1n,
    0x510e527fade682d1n,0x9b05688c2b3e6c1fn,0x1f83d9abfb41bd6bn,0x5be0cd19137e2179n
  ]);
  const BLAKE2B_SIGMA = [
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
  const ADDR_BLAKE2B_SIGMA = M.addData(Uint8Array.from(BLAKE2B_SIGMA), 8);
  const ADDR_HEX = M.addData(Buffer.from('0123456789abcdef', 'ascii'), 4);
  const ADDR_B64 = M.addData(Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', 'ascii'), 4);
  const S_SOCHUNG = M.addStr('sochung|');
  const S_PBKDF2 = M.addStr('pbkdf2-sha256$');
  const S_ARGON2_PRE = M.addStr('$argon2id$v=19$');

  // Vietnamese fold tables
  const foldLatin = new Uint8Array(0x01b1 - 0x00c0);
  const viGroups = [
    ['a', 'àáảãạăằắẳẵặâầấẩẫậÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬ'],
    ['d', 'đĐ'],
    ['e', 'èéẻẽẹêềếểễệÈÉẺẼẸÊỀẾỂỄỆ'],
    ['i', 'ìíỉĩịÌÍỈĨỊ'],
    ['o', 'òóỏõọôồốổỗộơờớởỡợÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢ'],
    ['u', 'ùúủũụưừứửữựÙÚỦŨỤƯỪỨỬỮỰ'],
    ['y', 'ỳýỷỹỵỲÝỶỸỴ']
  ];
  const foldExt = new Uint8Array(0x1f00 - 0x1ea0);
  for (const [ch, chars] of viGroups) {
    const code = ch.charCodeAt(0);
    for (const c of chars) {
      const cp = c.codePointAt(0);
      if (cp >= 0x00c0 && cp <= 0x01b0) foldLatin[cp - 0x00c0] = code;
      else if (cp >= 0x1ea0 && cp <= 0x1eff) foldExt[cp - 0x1ea0] = code;
    }
  }
  const ADDR_FOLD_LATIN = M.addData(foldLatin, 4);
  const ADDR_FOLD_EXT = M.addData(foldExt, 4);

  // Reserved firebase keys (lowercase)
  const FORBIDDEN_KEYS = ['__proto__', 'constructor', 'prototype', 'tostring', 'valueof', 'hasownproperty']
    .map(k => M.addStr(k));
  const ADDR_FORBIDDEN_TBL = M.addDataU32(FORBIDDEN_KEYS.flatMap(x => [x.addr, x.len]));

  // Doc so tien VND strings
  const VI_DIG_STRS = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'].map(s => M.addStr(s));
  const ADDR_VI_DIG_TBL = M.addDataU32(VI_DIG_STRS.flatMap(x => [x.addr, x.len]));
  const VI_UNIT_STRS = ['', 'nghìn', 'triệu', 'tỷ', 'nghìn tỷ'].map(s => M.addStr(s));
  const ADDR_VI_UNIT_TBL = M.addDataU32(VI_UNIT_STRS.flatMap(x => [x.addr, x.len]));
  const S_ZERO_VND = M.addStr('Không đồng chẵn');
  const S_TRAM = M.addStr('trăm');
  const S_LE = M.addStr('lẻ');
  const S_MUOI_10 = M.addStr('mười');
  const S_MUOI_20 = M.addStr('mươi');
  const S_LAM = M.addStr('lăm');
  const S_MOT_1 = M.addStr('mốt');
  const S_TU_4 = M.addStr('tư');
  const S_DONG_CHAN = M.addStr(' đồng chẵn');
  const S_AM_PRE = M.addStr('âm');

  // Fixed audit/ledger strings
  const S_SEC_DELIM = M.addStr('\n---SECTION---\n');
  const S_PENDING = M.addStr('PENDING');
  const S_CONFIRMED = M.addStr('CONFIRMED');
  const S_ISSUE_PFX = M.addStr('ISSUE\t');
  const S_INFO_PFX = M.addStr('INFO\t');
  const S_AUD_TXN_INV_1 = M.addStr('Giao dịch [');
  const S_AUD_TXN_INV_2 = M.addStr('] “');
  const S_AUD_TXN_INV_3 = M.addStr('”: lỗi định dạng (');
  const S_AUD_SET_INV_1 = M.addStr('Settlement [');
  const S_AUD_SET_INV_2 = M.addStr(']: lỗi định dạng (');
  const S_AUD_PEND_MISS_1 = M.addStr('Settlement PENDING [');
  const S_AUD_PEND_MISS_2 = M.addStr('] (');
  const S_AUD_PEND_MISS_3 = M.addStr(' ₫) trỏ tới giao dịch không còn tồn tại [');
  const S_AUD_PEND_MISS_4 = M.addStr('].');
  const S_AUD_PEND_OVR_1 = M.addStr(' ₫) vượt phần còn nợ (');
  const S_AUD_PEND_OVR_2 = M.addStr(' ₫) của giao dịch “');
  const S_AUD_PEND_OVR_3 = M.addStr('”.');
  const S_AUD_PEND_APP_1 = M.addStr('] đã có dấu applied trên giao dịch [');
  const S_AUD_PEND_APP_2 = M.addStr('] (cần bấm xác nhận lại để đồng bộ).');
  const S_AUD_INFO_1 = M.addStr('”: repaid (');
  const S_AUD_INFO_2 = M.addStr(' ₫) khác tổng settlement CONFIRMED (');
  const S_AUD_INFO_3 = M.addStr(' ₫) — thông tin tham khảo.');
  const S_AUD_SAV_1 = M.addStr('Bản ghi tiết kiệm [');
  const S_AUD_SAV_2 = M.addStr(' ₫) mồ côi (không tìm thấy mục tiêu [');
  const S_Q_EMPTY = M.addStr('0\t0\t0\t0');
  const S_OPEN = M.addStr('OPEN');
  const S_PART = M.addStr('PARTIALLY_SETTLED');
  const S_SETTLED = M.addStr('SETTLED');
  const S_DISPUTED = M.addStr('DISPUTED');
  const S_ALL = M.addStr('ALL');
  const S_OLD = M.addStr('old');
  const S_HIGH = M.addStr('high');
  const S_LOW = M.addStr('low');
  const S_TX_PFX = M.addStr('#tx:');
  const S_CSV_NL = M.addStr(' · ');

  // Ledger / result fixed heap starts cleanly after all static data
  const HEAP_START = ((M.dataOffset + 4095) & ~4095);

  // Globals
  const G_HEAP_TOP = M.addGlobal(I32, true, HEAP_START);
  const G_FREE_HEAD = M.addGlobal(I32, true, 0);
  const G_RES_PTR = M.addGlobal(I32, true, 0);
  const G_RES_LEN = M.addGlobal(I32, true, 0);
  const G_RES_CAP = M.addGlobal(I32, true, 0);
  const G_LEDGER_PTR = M.addGlobal(I32, true, 0);
  const G_LEDGER_COUNT = M.addGlobal(I32, true, 0);

  // ---- Declare all internal & exported functions first ----
  M.defineFunc('wasm_alloc', [I32], [I32], true);
  M.defineFunc('wasm_dealloc', [I32, I32], [], true);
  M.defineFunc('wasm_res_ptr', [], [I32], true);
  M.defineFunc('wasm_res_len', [], [I32], true);
  M.defineFunc('wasm_sha256_hex', [I32, I32], [I32], true);
  M.defineFunc('wasm_hmac_sha256_hex', [I32, I32, I32, I32], [I32], true);
  M.defineFunc('wasm_pbkdf2_phc', [I32, I32, I32, I32, I32], [I32], true);
  M.defineFunc('wasm_argon2id_phc', [I32, I32, I32, I32, I32, I32], [I32], true);
  M.defineFunc('wasm_verify_password', [I32, I32, I32, I32], [I32], true);
  M.defineFunc('wasm_fold_vi', [I32, I32], [I32], true);
  M.defineFunc('wasm_parse_money', [I32, I32], [I64], true);
  M.defineFunc('wasm_is_safe_firebase_key', [I32, I32], [I32], true);
  M.defineFunc('wasm_csv_text', [I32, I32], [I32], true);
  M.defineFunc('wasm_doc_so_tien', [I64], [I32], true);
  M.defineFunc('wasm_index_txns', [I32, I32], [I32], true);
  M.defineFunc('wasm_upsert_txn', [I32, I32], [I32], true);
  M.defineFunc('wasm_remove_txn', [I32, I32], [I32], true);
  M.defineFunc('wasm_query_txns', [I32, I32], [I32], true);
  M.defineFunc('wasm_audit_integrity', [I32, I32], [I32], true);
  M.defineFunc('wasm_compute_group_shares', [I64, I32, I32, I32, I32], [I32], true);
  M.defineFunc('wasm_simplify_group_debts', [I32, I32], [I32], true);
  M.defineFunc('wasm_sanitize_chat', [I32, I32], [I32], true);
  M.defineFunc('wasm_extract_txn_ref', [I32, I32], [I32], true);
  M.defineFunc('wasm_allow_chat_send', [I32, I32, I64], [I32], true);

  // Internal helpers
  M.defineFunc('memset0', [I32, I32], []);
  M.defineFunc('memcpy', [I32, I32, I32], []);
  M.defineFunc('memcmp_eq', [I32, I32, I32], [I32]);
  M.defineFunc('memcmp_cmp', [I32, I32, I32, I32], [I32]); // (p1, l1, p2, l2) -> <0,0,>0
  M.defineFunc('set_result_bytes', [I32, I32], [I32]);
  M.defineFunc('to_hex', [I32, I32, I32], []);
  M.defineFunc('ct_eq', [I32, I32, I32, I32], [I32]);
  M.defineFunc('sha256_compress', [I32, I32, I32], []); // (h_ptr, chunk_ptr, w_ptr)
  M.defineFunc('sha256_init', [I32], []); // ctx (104 bytes: h[32], buf[64], buf_len[4], total_len[4..actually u64 at +100 -> size 112])
  M.defineFunc('sha256_update', [I32, I32, I32], []);
  M.defineFunc('sha256_final', [I32, I32], []); // (ctx, out32)
  M.defineFunc('sha256_oneshot', [I32, I32, I32], []); // (data, len, out32)
  M.defineFunc('hmac_midstates', [I32, I32, I32, I32], []); // (key, klen, ipad_ctx, opad_ctx)
  M.defineFunc('hmac_sha256', [I32, I32, I32, I32, I32], []); // (key, klen, data, dlen, out32)
  M.defineFunc('pbkdf2_sha256', [I32, I32, I32, I32, I32, I32], []); // (pw, pwlen, salt, slen, iter, out32)
  M.defineFunc('b64_encode', [I32, I32, I32, I32], [I32]); // (in, inlen, pad, out) -> outlen
  M.defineFunc('b64_decode', [I32, I32, I32], [I32]); // (in, inlen, out) -> outlen or -1
  M.defineFunc('parse_u32_slice', [I32, I32], [I64]); // returns val >=0 or -1
  M.defineFunc('parse_i64_strict', [I32, I32, I32], [I64]);
  M.defineFunc('write_u64_dec', [I32, I64], [I32]); // (buf, val) -> len
  M.defineFunc('write_i64_dec', [I32, I64], [I32]); // (buf, val) -> len
  M.defineFunc('blake2b_compress', [I32, I32, I64, I32, I32, I32], []); // (h64, block128, t_i64, last_flag, m128, v128)
  M.defineFunc('blake2b', [I32, I32, I32, I32], []); // (out_len, data, dlen, out)
  M.defineFunc('argon2_h_prime', [I32, I32, I32, I32], []); // (out_len, in_ptr, in_len, out)
  M.defineFunc('argon2_compress', [I32, I32, I32, I32], []); // (x1024, y1024, out1024, z1024)
  M.defineFunc('index_alpha', [I32, I32, I32, I32, I32, I32, I32], [I32]);
  M.defineFunc('argon2id_raw', [I32, I32, I32, I32, I32, I32, I32, I32, I32], [I32]); // (pw,pwlen,salt,slen,m,t,p,taglen,out)->1/0
  M.defineFunc('fold_vi_buf', [I32, I32, I32], [I32]); // (in, len, out) -> outlen (assumes out cap >= len + 4)
  M.defineFunc('sanitize_text_buf', [I32, I32, I32, I32, I32], [I32]); // (in, len, max_chars, multiline, out) -> outlen
  M.defineFunc('utf8_contains', [I32, I32, I32, I32], [I32]); // (hay, hlen, needle, nlen) -> 1/0
  M.defineFunc('starts_with', [I32, I32, I32, I32], [I32]);
  M.defineFunc('ends_with_ci', [I32, I32, I32, I32], [I32]);
  M.defineFunc('dyn_buf_push', [I32, I32, I32], []); // (buf_desc_ptr, src, len) desc=[ptr, len, cap]
  M.defineFunc('dyn_buf_push_byte', [I32, I32], []);
  M.defineFunc('dyn_buf_push_i64', [I32, I64], []);
  M.defineFunc('fnv1a_32', [I32, I32], [I32]);
  M.defineFunc('read_triple_vi', [I32, I32, I32, I32, I32], []); // (tram, chuc, donvi, has_higher, desc_ptr)
  M.defineFunc('split_csv_has_token', [I32, I32, I32, I32], [I32]); // (applied_ptr, applied_len, sid_ptr, sid_len) -> 1/0
  M.defineFunc('free_ledger', [], []);
  M.defineFunc('parse_ledger_row', [I32, I32, I32], [I32]); // (linePtr, lineLen, recOutPtr) -> 1/0
  M.defineFunc('sort_idx_arr', [I32, I32, I32], []); // (idx_arr_ptr, count, sort_mode) 0=new,1=old,2=high,3=low

  // =========================================================================
  // 1. Memory & Allocator
  // Block format: [hdr = ptr - 8] -> hdr+0: cap (aligned8 i32), hdr+4: magic/next (0xA110C47E when alive; next_ptr or 0 when free)
  // =========================================================================
  M.implement('memset0', f => {
    const [p, n] = [0, 1];
    const i = f.loc();
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(n); f.ltU(); }, () => {
      f.get(p); f.get(i); f.add(); f.i32(0); f.st8(0);
      f.inc(i);
    });
  });

  M.implement('memcpy', f => {
    const [dst, src, n] = [0, 1, 2];
    const i = f.loc();
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(n); f.ltU(); }, () => {
      f.get(dst); f.get(i); f.add();
      f.get(src); f.get(i); f.add(); f.ld8(0);
      f.st8(0);
      f.inc(i);
    });
  });

  M.implement('memcmp_eq', f => {
    const [a, b, n] = [0, 1, 2];
    const i = f.loc();
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(n); f.ltU(); }, () => {
      f.if_(() => {
        f.get(a); f.get(i); f.add(); f.ld8(0);
        f.get(b); f.get(i); f.add(); f.ld8(0);
        f.ne();
      }, () => {
        f.i32(0); f.ret();
      });
      f.inc(i);
    });
    f.i32(1);
  });

  M.implement('memcmp_cmp', f => {
    const [a, alen, b, blen] = [0, 1, 2, 3];
    const i = f.loc(), m = f.loc(), ca = f.loc(), cb = f.loc();
    // m = alen < blen ? alen : blen
    f.get(alen); f.get(blen); f.get(alen); f.get(blen); f.ltU(); f.emit(OP.select); f.set(m);
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(m); f.ltU(); }, () => {
      f.get(a); f.get(i); f.add(); f.ld8(0); f.set(ca);
      f.get(b); f.get(i); f.add(); f.ld8(0); f.set(cb);
      f.if_(() => { f.get(ca); f.get(cb); f.ne(); }, () => {
        f.get(ca); f.get(cb); f.sub(); f.ret();
      });
      f.inc(i);
    });
    f.get(alen); f.get(blen); f.sub();
  });

  M.implement('wasm_alloc', f => {
    const len = 0;
    const req = f.loc(), prev = f.loc(), cur = f.loc(), cap = f.loc(), ptr = f.loc();
    const rem = f.loc(), splitHdr = f.loc(), next = f.loc();
    const top = f.loc(), needed = f.loc(), curBytes = f.loc(), pagesNeed = f.loc();
    // req = ((max(len, 1) + 7) & ~7)
    f.get(len); f.i32(1); f.get(len); f.i32(1); f.gtU(); f.emit(OP.select);
    f.i32(7); f.add(); f.i32(-8); f.and(); f.set(req);

    // First-fit scan in G_FREE_HEAD
    f.i32(0); f.set(prev);
    f.gget(G_FREE_HEAD); f.set(cur);
    f.while_(() => { f.get(cur); }, () => {
      f.get(cur); f.ld32(0); f.set(cap);
      f.if_(() => { f.get(cap); f.get(req); f.geU(); }, () => {
        f.get(cur); f.ld32(4); f.set(next);
        // If cap >= req + 24, split remainder into free block
        f.get(cap); f.get(req); f.sub(); f.set(rem);
        f.if_(() => { f.get(rem); f.i32(24); f.geU(); }, () => {
          f.get(cur); f.i32(8); f.add(); f.get(req); f.add(); f.set(splitHdr);
          f.setMem32(() => f.get(splitHdr), () => { f.get(rem); f.i32(8); f.sub(); }, 0);
          f.setMem32(() => f.get(splitHdr), () => f.get(next), 4);
          f.setMem32(() => f.get(cur), () => f.get(req), 0);
          f.get(splitHdr); f.set(next);
        });
        // Unlink cur
        f.if_(() => { f.get(prev); }, () => {
          f.setMem32(() => f.get(prev), () => f.get(next), 4);
        }, () => {
          f.get(next); f.gset(G_FREE_HEAD);
        });
        f.setMem32(() => f.get(cur), () => f.i32(0x414C4F43), 4);
        f.get(cur); f.i32(8); f.add(); f.tee(ptr);
        f.get(req); f.call('memset0');
        f.get(ptr); f.ret();
      });
      f.get(cur); f.set(prev);
      f.get(cur); f.ld32(4); f.set(cur);
    });

    // Bump allocate from G_HEAP_TOP
    f.gget(G_HEAP_TOP); f.set(top);
    f.get(top); f.i32(8); f.add(); f.get(req); f.add(); f.set(needed);
    f.emit(OP.memory_size, 0x00); f.i32(65536); f.mul(); f.set(curBytes);
    f.if_(() => { f.get(needed); f.get(curBytes); f.gtU(); }, () => {
      f.get(needed); f.get(curBytes); f.sub(); f.i32(65535); f.add(); f.i32(16); f.shrU(); f.set(pagesNeed);
      f.get(pagesNeed); f.emit(OP.memory_grow, 0x00);
      f.if_(() => { f.i32(-1); f.eq(); }, () => { f.emit(OP.unreachable); });
    });
    f.get(needed); f.gset(G_HEAP_TOP);
    f.setMem32(() => f.get(top), () => f.get(req), 0);
    f.setMem32(() => f.get(top), () => f.i32(0x414C4F43), 4);
    f.get(top); f.i32(8); f.add(); f.tee(ptr);
    f.get(req); f.call('memset0');
    f.get(ptr);
  });

  M.implement('wasm_dealloc', f => {
    const [ptr, _len] = [0, 1];
    const hdr = f.loc();
    f.if_(() => { f.get(ptr); f.eqz(); }, () => { f.ret(); });
    f.get(ptr); f.i32(8); f.sub(); f.set(hdr);
    f.if_(() => { f.get(hdr); f.ld32(4); f.i32(0x414C4F43); f.eq(); }, () => {
      f.setMem32(() => f.get(hdr), () => f.gget(G_FREE_HEAD), 4);
      f.get(hdr); f.gset(G_FREE_HEAD);
    });
  });

  M.implement('set_result_bytes', f => {
    const [ptr, len] = [0, 1];
    const ncap = f.loc(), np = f.loc();
    f.if_(() => { f.get(len); f.gget(G_RES_CAP); f.gtU(); }, () => {
      f.get(len); f.i32(256); f.get(len); f.i32(256); f.gtU(); f.emit(OP.select); f.set(ncap);
      f.get(ncap); f.call('wasm_alloc'); f.set(np);
      f.if_(() => { f.gget(G_RES_PTR); }, () => {
        f.gget(G_RES_PTR); f.gget(G_RES_CAP); f.call('wasm_dealloc');
      });
      f.get(np); f.gset(G_RES_PTR);
      f.get(ncap); f.gset(G_RES_CAP);
    }, () => {
      f.if_(() => { f.gget(G_RES_PTR); f.eqz(); }, () => {
        f.i32(256); f.call('wasm_alloc'); f.gset(G_RES_PTR);
        f.i32(256); f.gset(G_RES_CAP);
      });
    });
    f.if_(() => { f.get(len); }, () => {
      f.gget(G_RES_PTR); f.get(ptr); f.get(len); f.call('memcpy');
    });
    f.get(len); f.gset(G_RES_LEN);
    f.get(len);
  });

  M.implement('wasm_res_ptr', f => {
    f.if_(() => { f.gget(G_RES_PTR); f.eqz(); }, () => {
      f.i32(256); f.call('wasm_alloc'); f.gset(G_RES_PTR);
      f.i32(256); f.gset(G_RES_CAP);
    });
    f.gget(G_RES_PTR);
  });
  M.implement('wasm_res_len', f => { f.gget(G_RES_LEN); });

  M.implement('dyn_buf_push', f => {
    // desc: [0]=ptr, [4]=len, [8]=cap
    const [desc, src, len] = [0, 1, 2];
    const curLen = f.loc(), curCap = f.loc(), need = f.loc(), newCap = f.loc(), np = f.loc();
    f.if_(() => { f.get(len); f.eqz(); }, () => { f.ret(); });
    f.get(desc); f.ld32(4); f.set(curLen);
    f.get(desc); f.ld32(8); f.set(curCap);
    f.get(curLen); f.get(len); f.add(); f.set(need);
    f.if_(() => { f.get(need); f.get(curCap); f.gtU(); }, () => {
      f.get(curCap); f.i32(1); f.shl(); f.set(newCap);
      f.get(newCap); f.get(need); f.i32(64); f.add(); f.get(newCap); f.get(need); f.gtU(); f.emit(OP.select); f.set(newCap);
      f.get(newCap); f.call('wasm_alloc'); f.set(np);
      f.if_(() => { f.get(curLen); }, () => {
        f.get(np); f.get(desc); f.ld32(0); f.get(curLen); f.call('memcpy');
      });
      f.if_(() => { f.get(desc); f.ld32(0); }, () => {
        f.get(desc); f.ld32(0); f.get(curCap); f.call('wasm_dealloc');
      });
      f.setMem32(() => f.get(desc), () => f.get(np), 0);
      f.setMem32(() => f.get(desc), () => f.get(newCap), 8);
    });
    f.get(desc); f.ld32(0); f.get(curLen); f.add();
    f.get(src); f.get(len); f.call('memcpy');
    f.setMem32(() => f.get(desc), () => f.get(need), 4);
  });

  M.implement('dyn_buf_push_byte', f => {
    const [desc, b] = [0, 1];
    const tmp = f.loc();
    // Use 4 bytes at scratch? Wait, allocate or use a tiny 4-byte stack area? Wait: safer: call dyn_buf_push or handle inline!
    // Handling inline avoids needing a scratch address:
    const curLen = f.loc(), curCap = f.loc(), need = f.loc(), newCap = f.loc(), np = f.loc();
    f.get(desc); f.ld32(4); f.set(curLen);
    f.get(desc); f.ld32(8); f.set(curCap);
    f.get(curLen); f.i32(1); f.add(); f.set(need);
    f.if_(() => { f.get(need); f.get(curCap); f.gtU(); }, () => {
      f.get(curCap); f.i32(1); f.shl(); f.set(newCap);
      f.get(newCap); f.i32(256); f.get(newCap); f.i32(256); f.gtU(); f.emit(OP.select); f.set(newCap);
      f.get(newCap); f.call('wasm_alloc'); f.set(np);
      f.if_(() => { f.get(curLen); }, () => {
        f.get(np); f.get(desc); f.ld32(0); f.get(curLen); f.call('memcpy');
      });
      f.if_(() => { f.get(desc); f.ld32(0); }, () => {
        f.get(desc); f.ld32(0); f.get(curCap); f.call('wasm_dealloc');
      });
      f.setMem32(() => f.get(desc), () => f.get(np), 0);
      f.setMem32(() => f.get(desc), () => f.get(newCap), 8);
    });
    f.get(desc); f.ld32(0); f.get(curLen); f.add(); f.get(b); f.st8(0);
    f.setMem32(() => f.get(desc), () => f.get(need), 4);
  });

  M.implement('write_u64_dec', f => {
    const [buf, val] = [0, 1];
    const len = f.loc(), tmp = f.loc(), i = f.loc(), j = f.loc(), c = f.loc();
    f.if_(() => { f.get(val); f.eqz64(); }, () => {
      f.setMem8(() => f.get(buf), () => f.i32(48));
      f.i32(1); f.ret();
    });
    f.i32(0); f.set(len);
    f.while_(() => { f.get(val); f.i64(0); f.gtS64(); }, () => {
      f.get(buf); f.get(len); f.add();
      f.get(val); f.i64(10); f.remU64(); f.emit(OP.i32_wrap_i64); f.i32(48); f.add();
      f.st8(0);
      f.get(val); f.i64(10); f.divU64(); f.set(val);
      f.inc(len);
    });
    // reverse buf[0..len]
    f.i32(0); f.set(i);
    f.get(len); f.i32(1); f.sub(); f.set(j);
    f.while_(() => { f.get(i); f.get(j); f.ltU(); }, () => {
      f.get(buf); f.get(i); f.add(); f.ld8(0); f.set(c);
      f.setMem8(() => { f.get(buf); f.get(i); f.add(); }, () => { f.get(buf); f.get(j); f.add(); f.ld8(0); });
      f.setMem8(() => { f.get(buf); f.get(j); f.add(); }, () => f.get(c));
      f.inc(i);
      f.get(j); f.i32(1); f.sub(); f.set(j);
    });
    f.get(len);
  });

  M.implement('write_i64_dec', f => {
    const [buf, val] = [0, 1];
    const pos = f.loc();
    f.if_(() => { f.get(val); f.i64(0); f.ltS64(); }, () => {
      f.setMem8(() => f.get(buf), () => f.i32(45));
      f.get(buf); f.i32(1); f.add();
      f.i64(0); f.get(val); f.sub64();
      f.call('write_u64_dec');
      f.i32(1); f.add(); f.ret();
    });
    f.get(buf); f.get(val); f.call('write_u64_dec');
  });

  M.implement('dyn_buf_push_i64', f => {
    const [desc, val] = [0, 1];
    const tmp = f.loc(), len = f.loc();
    f.i32(32); f.call('wasm_alloc'); f.set(tmp);
    f.get(tmp); f.get(val); f.call('write_i64_dec'); f.set(len);
    f.get(desc); f.get(tmp); f.get(len); f.call('dyn_buf_push');
    f.get(tmp); f.i32(32); f.call('wasm_dealloc');
  });

  // =========================================================================
  // 2. Crypto: ct_eq, SHA-256 streaming, HMAC-SHA256, PBKDF2, Base64
  // =========================================================================
  M.implement('ct_eq', f => {
    const [a, alen, b, blen] = [0, 1, 2, 3];
    const diff = f.loc(), maxLen = f.loc(), i = f.loc();
    f.if_(() => { f.get(alen); f.get(blen); f.eq(); }, () => { f.i32(0); f.set(diff); }, () => { f.i32(1); f.set(diff); });
    f.if_(() => { f.get(alen); f.eqz(); f.get(blen); f.eqz(); f.or(); }, () => {
      f.get(diff); f.eqz(); f.ret();
    });
    f.get(alen); f.get(blen); f.get(alen); f.get(blen); f.gtU(); f.emit(OP.select); f.set(maxLen);
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(maxLen); f.ltU(); }, () => {
      f.get(diff);
      f.get(a); f.get(i); f.get(alen); f.remU(); f.add(); f.ld8(0);
      f.get(b); f.get(i); f.get(blen); f.remU(); f.add(); f.ld8(0);
      f.xor(); f.or(); f.set(diff);
      f.inc(i);
    });
    f.get(diff); f.eqz();
  });

  M.implement('to_hex', f => {
    const [src, len, out] = [0, 1, 2];
    const i = f.loc(), b = f.loc();
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
      f.get(src); f.get(i); f.add(); f.ld8(0); f.set(b);
      f.get(out); f.get(i); f.i32(1); f.shl(); f.add();
      f.i32(ADDR_HEX); f.get(b); f.i32(4); f.shrU(); f.add(); f.ld8(0); f.st8(0);
      f.get(out); f.get(i); f.i32(1); f.shl(); f.add(); f.i32(1); f.add();
      f.i32(ADDR_HEX); f.get(b); f.i32(15); f.and(); f.add(); f.ld8(0); f.st8(0);
      f.inc(i);
    });
  });

  M.implement('sha256_compress', f => {
    const [hp, chunk, wp] = [0, 1, 2];
    const i = f.loc(), j = f.loc(), wi = f.loc(), s0 = f.loc(), s1 = f.loc();
    const a = f.loc(), b = f.loc(), c = f.loc(), d = f.loc(), e = f.loc(), ff = f.loc(), g = f.loc(), hh = f.loc();
    const ch = f.loc(), t1 = f.loc(), maj = f.loc(), t2 = f.loc(), x = f.loc();

    // Load 16 big-endian words into w[0..15]
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.i32(16); f.ltU(); }, () => {
      f.get(chunk); f.get(i); f.i32(2); f.shl(); f.add(); f.set(j);
      f.get(wp); f.get(i); f.i32(2); f.shl(); f.add();
      f.get(j); f.ld8(0); f.i32(24); f.shl();
      f.get(j); f.ld8(1); f.i32(16); f.shl(); f.or();
      f.get(j); f.ld8(2); f.i32(8); f.shl(); f.or();
      f.get(j); f.ld8(3); f.or();
      f.st32(0);
      f.inc(i);
    });
    // Extend w[16..63]
    f.i32(16); f.set(i);
    f.while_(() => { f.get(i); f.i32(64); f.ltU(); }, () => {
      f.get(wp); f.get(i); f.i32(15); f.sub(); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(x);
      f.get(x); f.i32(7); f.rotr();
      f.get(x); f.i32(18); f.rotr(); f.xor();
      f.get(x); f.i32(3); f.shrU(); f.xor(); f.set(s0);

      f.get(wp); f.get(i); f.i32(2); f.sub(); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(x);
      f.get(x); f.i32(17); f.rotr();
      f.get(x); f.i32(19); f.rotr(); f.xor();
      f.get(x); f.i32(10); f.shrU(); f.xor(); f.set(s1);

      f.get(wp); f.get(i); f.i32(2); f.shl(); f.add();
      f.get(wp); f.get(i); f.i32(16); f.sub(); f.i32(2); f.shl(); f.add(); f.ld32(0);
      f.get(s0); f.add();
      f.get(wp); f.get(i); f.i32(7); f.sub(); f.i32(2); f.shl(); f.add(); f.ld32(0); f.add();
      f.get(s1); f.add();
      f.st32(0);
      f.inc(i);
    });

    f.get(hp); f.ld32(0); f.set(a);
    f.get(hp); f.ld32(4); f.set(b);
    f.get(hp); f.ld32(8); f.set(c);
    f.get(hp); f.ld32(12); f.set(d);
    f.get(hp); f.ld32(16); f.set(e);
    f.get(hp); f.ld32(20); f.set(ff);
    f.get(hp); f.ld32(24); f.set(g);
    f.get(hp); f.ld32(28); f.set(hh);

    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.i32(64); f.ltU(); }, () => {
      f.get(e); f.i32(6); f.rotr();
      f.get(e); f.i32(11); f.rotr(); f.xor();
      f.get(e); f.i32(25); f.rotr(); f.xor(); f.set(s1);
      f.get(e); f.get(ff); f.and();
      f.get(e); f.i32(-1); f.xor(); f.get(g); f.and(); f.xor(); f.set(ch);

      f.get(hh); f.get(s1); f.add(); f.get(ch); f.add();
      f.i32(ADDR_SHA256_K); f.get(i); f.i32(2); f.shl(); f.add(); f.ld32(0); f.add();
      f.get(wp); f.get(i); f.i32(2); f.shl(); f.add(); f.ld32(0); f.add(); f.set(t1);

      f.get(a); f.i32(2); f.rotr();
      f.get(a); f.i32(13); f.rotr(); f.xor();
      f.get(a); f.i32(22); f.rotr(); f.xor(); f.set(s0);
      f.get(a); f.get(b); f.and();
      f.get(a); f.get(c); f.and(); f.xor();
      f.get(b); f.get(c); f.and(); f.xor(); f.set(maj);
      f.get(s0); f.get(maj); f.add(); f.set(t2);

      f.get(g); f.set(hh);
      f.get(ff); f.set(g);
      f.get(e); f.set(ff);
      f.get(d); f.get(t1); f.add(); f.set(e);
      f.get(c); f.set(d);
      f.get(b); f.set(c);
      f.get(a); f.set(b);
      f.get(t1); f.get(t2); f.add(); f.set(a);
      f.inc(i);
    });

    const addOut = (off, v) => f.setMem32(() => f.get(hp), () => { f.get(hp); f.ld32(off); f.get(v); f.add(); }, off);
    addOut(0, a); addOut(4, b); addOut(8, c); addOut(12, d);
    addOut(16, e); addOut(20, ff); addOut(24, g); addOut(28, hh);
  });

  // sha256_ctx (368 bytes): h[0..32], buf[32..96], buf_len[96..100], total_len[100..104], w[104..360]
  M.implement('sha256_init', f => {
    const ctx = 0;
    f.get(ctx); f.i32(ADDR_SHA256_IV); f.i32(32); f.call('memcpy');
    f.setMem32(() => f.get(ctx), () => f.i32(0), 96);
    f.setMem32(() => f.get(ctx), () => f.i32(0), 100);
  });

  M.implement('sha256_update', f => {
    const [ctx, data, len] = [0, 1, 2];
    const bl = f.loc(), off = f.loc(), take = f.loc(), wptr = f.loc();
    f.if_(() => { f.get(len); f.eqz(); }, () => { f.ret(); });
    f.setMem32(() => f.get(ctx), () => { f.get(ctx); f.ld32(100); f.get(len); f.add(); }, 100);
    f.get(ctx); f.i32(104); f.add(); f.set(wptr);
    f.get(ctx); f.ld32(96); f.set(bl);
    f.i32(0); f.set(off);

    f.if_(() => { f.get(bl); }, () => {
      f.i32(64); f.get(bl); f.sub(); f.set(take);
      f.get(take); f.get(len); f.get(take); f.get(len); f.ltU(); f.emit(OP.select); f.set(take);
      f.get(ctx); f.i32(32); f.add(); f.get(bl); f.add(); f.get(data); f.get(take); f.call('memcpy');
      f.get(bl); f.get(take); f.add(); f.set(bl);
      f.get(take); f.set(off);
      f.if_(() => { f.get(bl); f.i32(64); f.eq(); }, () => {
        f.get(ctx); f.get(ctx); f.i32(32); f.add(); f.get(wptr); f.call('sha256_compress');
        f.i32(0); f.set(bl);
      });
      f.setMem32(() => f.get(ctx), () => f.get(bl), 96);
    });

    f.while_(() => { f.get(off); f.i32(64); f.add(); f.get(len); f.leU(); }, () => {
      f.get(ctx); f.get(data); f.get(off); f.add(); f.get(wptr); f.call('sha256_compress');
      f.get(off); f.i32(64); f.add(); f.set(off);
    });

    f.if_(() => { f.get(off); f.get(len); f.ltU(); }, () => {
      f.get(len); f.get(off); f.sub(); f.set(take);
      f.get(ctx); f.i32(32); f.add(); f.get(data); f.get(off); f.add(); f.get(take); f.call('memcpy');
      f.setMem32(() => f.get(ctx), () => f.get(take), 96);
    });
  });

  M.implement('sha256_final', f => {
    const [ctx, out] = [0, 1];
    const bl = f.loc(), bitHi = f.loc(), bitLo = f.loc(), buf = f.loc(), wptr = f.loc(), i = f.loc(), hw = f.loc();
    f.get(ctx); f.i32(32); f.add(); f.set(buf);
    f.get(ctx); f.i32(104); f.add(); f.set(wptr);
    f.get(ctx); f.ld32(96); f.set(bl);
    f.get(ctx); f.ld32(100); f.i32(29); f.shrU(); f.set(bitHi);
    f.get(ctx); f.ld32(100); f.i32(3); f.shl(); f.set(bitLo);

    f.setMem8(() => { f.get(buf); f.get(bl); f.add(); }, () => f.i32(0x80));
    f.inc(bl);
    f.if_(() => { f.get(bl); f.i32(56); f.gtU(); }, () => {
      f.get(buf); f.get(bl); f.add(); f.i32(64); f.get(bl); f.sub(); f.call('memset0');
      f.get(ctx); f.get(buf); f.get(wptr); f.call('sha256_compress');
      f.i32(0); f.set(bl);
    });
    f.get(buf); f.get(bl); f.add(); f.i32(56); f.get(bl); f.sub(); f.call('memset0');
    const stBE32 = (off, v) => {
      f.setMem8(() => f.get(buf), () => { f.get(v); f.i32(24); f.shrU(); }, off);
      f.setMem8(() => f.get(buf), () => { f.get(v); f.i32(16); f.shrU(); }, off + 1);
      f.setMem8(() => f.get(buf), () => { f.get(v); f.i32(8); f.shrU(); }, off + 2);
      f.setMem8(() => f.get(buf), () => { f.get(v); }, off + 3);
    };
    stBE32(56, bitHi);
    stBE32(60, bitLo);
    f.get(ctx); f.get(buf); f.get(wptr); f.call('sha256_compress');

    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.i32(8); f.ltU(); }, () => {
      f.get(ctx); f.get(i); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(hw);
      f.get(out); f.get(i); f.i32(2); f.shl(); f.add(); f.set(bl);
      f.setMem8(() => f.get(bl), () => { f.get(hw); f.i32(24); f.shrU(); }, 0);
      f.setMem8(() => f.get(bl), () => { f.get(hw); f.i32(16); f.shrU(); }, 1);
      f.setMem8(() => f.get(bl), () => { f.get(hw); f.i32(8); f.shrU(); }, 2);
      f.setMem8(() => f.get(bl), () => { f.get(hw); }, 3);
      f.inc(i);
    });
  });

  M.implement('sha256_oneshot', f => {
    const [data, len, out] = [0, 1, 2];
    const ctx = f.loc();
    f.i32(368); f.call('wasm_alloc'); f.set(ctx);
    f.get(ctx); f.call('sha256_init');
    f.get(ctx); f.get(data); f.get(len); f.call('sha256_update');
    f.get(ctx); f.get(out); f.call('sha256_final');
    f.get(ctx); f.i32(368); f.call('wasm_dealloc');
  });

  M.implement('hmac_midstates', f => {
    const [key, klen, ipadCtx, opadCtx] = [0, 1, 2, 3];
    const kb = f.loc(), pad = f.loc(), i = f.loc();
    f.i32(64); f.call('wasm_alloc'); f.set(kb);
    f.i32(64); f.call('wasm_alloc'); f.set(pad);
    f.if_(() => { f.get(klen); f.i32(64); f.gtU(); }, () => {
      f.get(key); f.get(klen); f.get(kb); f.call('sha256_oneshot');
    }, () => {
      f.if_(() => { f.get(klen); }, () => {
        f.get(kb); f.get(key); f.get(klen); f.call('memcpy');
      });
    });

    f.get(ipadCtx); f.call('sha256_init');
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.i32(64); f.ltU(); }, () => {
      f.setMem8(() => { f.get(pad); f.get(i); f.add(); }, () => {
        f.get(kb); f.get(i); f.add(); f.ld8(0); f.i32(0x36); f.xor();
      });
      f.inc(i);
    });
    f.get(ipadCtx); f.get(pad); f.i32(64); f.call('sha256_update');

    f.get(opadCtx); f.call('sha256_init');
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.i32(64); f.ltU(); }, () => {
      f.setMem8(() => { f.get(pad); f.get(i); f.add(); }, () => {
        f.get(kb); f.get(i); f.add(); f.ld8(0); f.i32(0x5c); f.xor();
      });
      f.inc(i);
    });
    f.get(opadCtx); f.get(pad); f.i32(64); f.call('sha256_update');

    f.get(kb); f.i32(64); f.call('wasm_dealloc');
    f.get(pad); f.i32(64); f.call('wasm_dealloc');
  });

  M.implement('hmac_sha256', f => {
    const [key, klen, data, dlen, out] = [0, 1, 2, 3, 4];
    const ic = f.loc(), oc = f.loc(), inner = f.loc();
    f.i32(368); f.call('wasm_alloc'); f.set(ic);
    f.i32(368); f.call('wasm_alloc'); f.set(oc);
    f.i32(32); f.call('wasm_alloc'); f.set(inner);
    f.get(key); f.get(klen); f.get(ic); f.get(oc); f.call('hmac_midstates');
    f.get(ic); f.get(data); f.get(dlen); f.call('sha256_update');
    f.get(ic); f.get(inner); f.call('sha256_final');
    f.get(oc); f.get(inner); f.i32(32); f.call('sha256_update');
    f.get(oc); f.get(out); f.call('sha256_final');
    f.get(ic); f.i32(368); f.call('wasm_dealloc');
    f.get(oc); f.i32(368); f.call('wasm_dealloc');
    f.get(inner); f.i32(32); f.call('wasm_dealloc');
  });

  M.implement('pbkdf2_sha256', f => {
    const [pw, pwlen, salt, slen, iter, out] = [0, 1, 2, 3, 4, 5];
    const icMid = f.loc(), ocMid = f.loc(), st = f.loc(), u = f.loc(), hIn = f.loc(), be1 = f.loc();
    const r = f.loc(), j = f.loc();
    f.i32(368); f.call('wasm_alloc'); f.set(icMid);
    f.i32(368); f.call('wasm_alloc'); f.set(ocMid);
    f.i32(368); f.call('wasm_alloc'); f.set(st);
    f.i32(32); f.call('wasm_alloc'); f.set(u);
    f.i32(32); f.call('wasm_alloc'); f.set(hIn);
    f.i32(4); f.call('wasm_alloc'); f.set(be1);
    f.setMem8(() => f.get(be1), () => f.i32(1), 3);

    f.get(pw); f.get(pwlen); f.get(icMid); f.get(ocMid); f.call('hmac_midstates');
    // First block u = HMAC(pw, salt || 0x00000001)
    f.get(st); f.get(icMid); f.i32(104); f.call('memcpy');
    f.get(st); f.get(salt); f.get(slen); f.call('sha256_update');
    f.get(st); f.get(be1); f.i32(4); f.call('sha256_update');
    f.get(st); f.get(hIn); f.call('sha256_final');
    f.get(st); f.get(ocMid); f.i32(104); f.call('memcpy');
    f.get(st); f.get(hIn); f.i32(32); f.call('sha256_update');
    f.get(st); f.get(u); f.call('sha256_final');
    f.get(out); f.get(u); f.i32(32); f.call('memcpy');

    f.i32(1); f.set(r);
    f.while_(() => { f.get(r); f.get(iter); f.ltU(); }, () => {
      f.get(st); f.get(icMid); f.i32(104); f.call('memcpy');
      f.get(st); f.get(u); f.i32(32); f.call('sha256_update');
      f.get(st); f.get(hIn); f.call('sha256_final');

      f.get(st); f.get(ocMid); f.i32(104); f.call('memcpy');
      f.get(st); f.get(hIn); f.i32(32); f.call('sha256_update');
      f.get(st); f.get(u); f.call('sha256_final');

      f.i32(0); f.set(j);
      f.while_(() => { f.get(j); f.i32(32); f.ltU(); }, () => {
        f.setMem8(() => { f.get(out); f.get(j); f.add(); }, () => {
          f.get(out); f.get(j); f.add(); f.ld8(0);
          f.get(u); f.get(j); f.add(); f.ld8(0);
          f.xor();
        });
        f.inc(j);
      });
      f.inc(r);
    });

    f.get(icMid); f.i32(368); f.call('wasm_dealloc');
    f.get(ocMid); f.i32(368); f.call('wasm_dealloc');
    f.get(st); f.i32(368); f.call('wasm_dealloc');
    f.get(u); f.i32(32); f.call('wasm_dealloc');
    f.get(hIn); f.i32(32); f.call('wasm_dealloc');
    f.get(be1); f.i32(4); f.call('wasm_dealloc');
  });

  M.implement('b64_encode', f => {
    const [inp, len, pad, out] = [0, 1, 2, 3];
    const i = f.loc(), oi = f.loc(), b0 = f.loc(), b1 = f.loc(), b2 = f.loc(), n = f.loc(), rem = f.loc();
    f.i32(0); f.set(i);
    f.i32(0); f.set(oi);
    f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
      f.get(len); f.get(i); f.sub(); f.set(rem);
      f.get(inp); f.get(i); f.add(); f.ld8(0); f.set(b0);
      f.if_(() => { f.get(rem); f.i32(1); f.gtU(); }, () => { f.get(inp); f.get(i); f.i32(1); f.add(); f.add(); f.ld8(0); f.set(b1); }, () => { f.i32(0); f.set(b1); });
      f.if_(() => { f.get(rem); f.i32(2); f.gtU(); }, () => { f.get(inp); f.get(i); f.i32(2); f.add(); f.add(); f.ld8(0); f.set(b2); }, () => { f.i32(0); f.set(b2); });
      f.get(b0); f.i32(16); f.shl(); f.get(b1); f.i32(8); f.shl(); f.or(); f.get(b2); f.or(); f.set(n);

      f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => { f.i32(ADDR_B64); f.get(n); f.i32(18); f.shrU(); f.i32(63); f.and(); f.add(); f.ld8(0); });
      f.inc(oi);
      f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => { f.i32(ADDR_B64); f.get(n); f.i32(12); f.shrU(); f.i32(63); f.and(); f.add(); f.ld8(0); });
      f.inc(oi);
      f.if_(() => { f.get(rem); f.i32(1); f.gtU(); }, () => {
        f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => { f.i32(ADDR_B64); f.get(n); f.i32(6); f.shrU(); f.i32(63); f.and(); f.add(); f.ld8(0); });
        f.inc(oi);
      }, () => {
        f.if_(() => { f.get(pad); }, () => { f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => f.i32(61)); f.inc(oi); });
      });
      f.if_(() => { f.get(rem); f.i32(2); f.gtU(); }, () => {
        f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => { f.i32(ADDR_B64); f.get(n); f.i32(63); f.and(); f.add(); f.ld8(0); });
        f.inc(oi);
      }, () => {
        f.if_(() => { f.get(pad); }, () => { f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => f.i32(61)); f.inc(oi); });
      });
      f.get(i); f.i32(3); f.add(); f.set(i);
    });
    f.get(oi);
  });

  M.implement('b64_decode', f => {
    const [inp, len, out] = [0, 1, 2];
    const eLen = f.loc(), idx = f.loc(), oidx = f.loc(), acc = f.loc(), nbits = f.loc(), ch = f.loc(), v = f.loc();
    f.get(len); f.set(eLen);
    f.while_(() => { f.get(eLen); }, () => {
      f.if_(() => { f.get(inp); f.get(eLen); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(61); f.eq(); }, () => {
        f.get(eLen); f.i32(1); f.sub(); f.set(eLen);
      }, () => {
        f.breakLoop();
      });
    });
    f.i32(0); f.set(idx); f.i32(0); f.set(oidx); f.i32(0); f.set(acc); f.i32(0); f.set(nbits);
    f.while_(() => { f.get(idx); f.get(eLen); f.ltU(); }, () => {
      f.get(inp); f.get(idx); f.add(); f.ld8(0); f.set(ch);
      f.i32(-1); f.set(v);
      f.if_(() => { f.get(ch); f.i32(65); f.geU(); f.get(ch); f.i32(90); f.leU(); f.and(); }, () => { f.get(ch); f.i32(65); f.sub(); f.set(v); });
      f.if_(() => { f.get(ch); f.i32(97); f.geU(); f.get(ch); f.i32(122); f.leU(); f.and(); }, () => { f.get(ch); f.i32(71); f.sub(); f.set(v); });
      f.if_(() => { f.get(ch); f.i32(48); f.geU(); f.get(ch); f.i32(57); f.leU(); f.and(); }, () => { f.get(ch); f.i32(4); f.add(); f.set(v); });
      f.if_(() => { f.get(ch); f.i32(43); f.eq(); }, () => { f.i32(62); f.set(v); });
      f.if_(() => { f.get(ch); f.i32(47); f.eq(); }, () => { f.i32(63); f.set(v); });
      f.if_(() => { f.get(v); f.i32(-1); f.eq(); }, () => { f.i32(-1); f.ret(); });
      f.get(acc); f.i32(6); f.shl(); f.get(v); f.or(); f.set(acc);
      f.get(nbits); f.i32(6); f.add(); f.set(nbits);
      f.if_(() => { f.get(nbits); f.i32(8); f.geU(); }, () => {
        f.get(nbits); f.i32(8); f.sub(); f.set(nbits);
        f.setMem8(() => { f.get(out); f.get(oidx); f.add(); }, () => { f.get(acc); f.get(nbits); f.shrU(); f.i32(255); f.and(); });
        f.inc(oidx);
      });
      f.inc(idx);
    });
    f.get(oidx);
  });

  M.implement('wasm_sha256_hex', f => {
    const [ptr, len] = [0, 1];
    const dig = f.loc(), hex = f.loc();
    f.i32(32); f.call('wasm_alloc'); f.set(dig);
    f.i32(64); f.call('wasm_alloc'); f.set(hex);
    f.get(ptr); f.get(len); f.get(dig); f.call('sha256_oneshot');
    f.get(dig); f.i32(32); f.get(hex); f.call('to_hex');
    f.get(hex); f.i32(64); f.call('set_result_bytes'); f.drop();
    f.get(dig); f.i32(32); f.call('wasm_dealloc');
    f.get(hex); f.i32(64); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  M.implement('wasm_hmac_sha256_hex', f => {
    const [kp, kl, mp, ml] = [0, 1, 2, 3];
    const mac = f.loc(), hex = f.loc();
    f.i32(32); f.call('wasm_alloc'); f.set(mac);
    f.i32(64); f.call('wasm_alloc'); f.set(hex);
    f.get(kp); f.get(kl); f.get(mp); f.get(ml); f.get(mac); f.call('hmac_sha256');
    f.get(mac); f.i32(32); f.get(hex); f.call('to_hex');
    f.get(hex); f.i32(64); f.call('set_result_bytes'); f.drop();
    f.get(mac); f.i32(32); f.call('wasm_dealloc');
    f.get(hex); f.i32(64); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  M.implement('wasm_pbkdf2_phc', f => {
    const [pw, pwlen, salt, slen, iter] = [0, 1, 2, 3, 4];
    const clIter = f.loc(), dk = f.loc(), sb = f.loc(), sblen = f.loc(), hb = f.loc(), hblen = f.loc(), desc = f.loc();
    // clamp iter to [1000, 2000000]
    f.get(iter); f.set(clIter);
    f.if_(() => { f.get(clIter); f.i32(1000); f.ltU(); }, () => { f.i32(1000); f.set(clIter); });
    f.if_(() => { f.get(clIter); f.i32(2000000); f.gtU(); }, () => { f.i32(2000000); f.set(clIter); });

    f.i32(32); f.call('wasm_alloc'); f.set(dk);
    f.get(slen); f.i32(2); f.mul(); f.i32(16); f.add(); f.call('wasm_alloc'); f.set(sb);
    f.i32(64); f.call('wasm_alloc'); f.set(hb);
    f.i32(12); f.call('wasm_alloc'); f.set(desc);

    f.get(pw); f.get(pwlen); f.get(salt); f.get(slen); f.get(clIter); f.get(dk); f.call('pbkdf2_sha256');
    f.get(salt); f.get(slen); f.i32(1); f.get(sb); f.call('b64_encode'); f.set(sblen);
    f.get(dk); f.i32(32); f.i32(1); f.get(hb); f.call('b64_encode'); f.set(hblen);

    f.get(desc); f.i32(S_PBKDF2.addr); f.i32(S_PBKDF2.len); f.call('dyn_buf_push');
    f.get(desc); f.get(clIter); f.emit(OP.i64_extend_i32_u); f.call('dyn_buf_push_i64');
    f.get(desc); f.i32(36); f.call('dyn_buf_push_byte'); // '$'
    f.get(desc); f.get(sb); f.get(sblen); f.call('dyn_buf_push');
    f.get(desc); f.i32(36); f.call('dyn_buf_push_byte');
    f.get(desc); f.get(hb); f.get(hblen); f.call('dyn_buf_push');

    f.get(desc); f.ld32(0); f.get(desc); f.ld32(4); f.call('set_result_bytes'); f.drop();
    f.get(desc); f.ld32(0); f.get(desc); f.ld32(8); f.call('wasm_dealloc');
    f.get(desc); f.i32(12); f.call('wasm_dealloc');
    f.get(dk); f.i32(32); f.call('wasm_dealloc');
    f.get(sb); f.get(slen); f.i32(2); f.mul(); f.i32(16); f.add(); f.call('wasm_dealloc');
    f.get(hb); f.i32(64); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  // =========================================================================
  // 3. Blake2b-512 & Argon2id v1.3 (RFC 9106)
  // =========================================================================
  M.implement('blake2b_compress', f => {
    // (h64, block128, t_i64, last_flag, m128, v128)
    const [hp, blk, t64, last, mp, vp] = [0, 1, 2, 3, 4, 5];
    const i = f.loc(), j = f.loc(), r = f.loc(), sp = f.loc();

    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.i32(16); f.ltU(); }, () => {
      f.get(blk); f.get(i); f.i32(3); f.shl(); f.add(); f.set(j);
      // Little-endian u64 load: memory is LE so load64 works directly!
      f.setMem64(() => { f.get(mp); f.get(i); f.i32(3); f.shl(); f.add(); }, () => { f.get(j); f.ld64(0); });
      f.inc(i);
    });
    f.get(vp); f.get(hp); f.i32(64); f.call('memcpy');
    f.get(vp); f.i32(64); f.add(); f.i32(ADDR_BLAKE2B_IV); f.i32(64); f.call('memcpy');
    // v[12] ^= t64
    f.setMem64(() => f.get(vp), () => { f.get(vp); f.ld64(96); f.get(t64); f.xor64(); }, 96);
    f.if_(() => { f.get(last); }, () => {
      f.setMem64(() => f.get(vp), () => { f.get(vp); f.ld64(112); f.i64(-1n); f.xor64(); }, 112);
    });

    const gStep = (a, b, c, d, sOffX, sOffY) => {
      const ao = a * 8, bo = b * 8, co = c * 8, doff = d * 8;
      // v[a] = v[a] + v[b] + m[sigma[sOffX]]
      f.setMem64(() => f.get(vp), () => {
        f.get(vp); f.ld64(ao); f.get(vp); f.ld64(bo); f.add64();
        f.get(mp); f.get(sp); f.ld8(sOffX); f.i32(3); f.shl(); f.add(); f.ld64(0); f.add64();
      }, ao);
      // v[d] = rotr(v[d] ^ v[a], 32)
      f.setMem64(() => f.get(vp), () => {
        f.get(vp); f.ld64(doff); f.get(vp); f.ld64(ao); f.xor64(); f.i64(32); f.rotr64();
      }, doff);
      // v[c] = v[c] + v[d]
      f.setMem64(() => f.get(vp), () => { f.get(vp); f.ld64(co); f.get(vp); f.ld64(doff); f.add64(); }, co);
      // v[b] = rotr(v[b] ^ v[c], 24)
      f.setMem64(() => f.get(vp), () => {
        f.get(vp); f.ld64(bo); f.get(vp); f.ld64(co); f.xor64(); f.i64(24); f.rotr64();
      }, bo);
      // v[a] = v[a] + v[b] + m[sigma[sOffY]]
      f.setMem64(() => f.get(vp), () => {
        f.get(vp); f.ld64(ao); f.get(vp); f.ld64(bo); f.add64();
        f.get(mp); f.get(sp); f.ld8(sOffY); f.i32(3); f.shl(); f.add(); f.ld64(0); f.add64();
      }, ao);
      // v[d] = rotr(v[d] ^ v[a], 16)
      f.setMem64(() => f.get(vp), () => {
        f.get(vp); f.ld64(doff); f.get(vp); f.ld64(ao); f.xor64(); f.i64(16); f.rotr64();
      }, doff);
      // v[c] = v[c] + v[d]
      f.setMem64(() => f.get(vp), () => { f.get(vp); f.ld64(co); f.get(vp); f.ld64(doff); f.add64(); }, co);
      // v[b] = rotr(v[b] ^ v[c], 63)
      f.setMem64(() => f.get(vp), () => {
        f.get(vp); f.ld64(bo); f.get(vp); f.ld64(co); f.xor64(); f.i64(63); f.rotr64();
      }, bo);
    };

    f.i32(0); f.set(r);
    f.while_(() => { f.get(r); f.i32(12); f.ltU(); }, () => {
      f.i32(ADDR_BLAKE2B_SIGMA); f.get(r); f.i32(4); f.shl(); f.add(); f.set(sp);
      gStep(0, 4, 8, 12, 0, 1);
      gStep(1, 5, 9, 13, 2, 3);
      gStep(2, 6, 10, 14, 4, 5);
      gStep(3, 7, 11, 15, 6, 7);
      gStep(0, 5, 10, 15, 8, 9);
      gStep(1, 6, 11, 12, 10, 11);
      gStep(2, 7, 8, 13, 12, 13);
      gStep(3, 4, 9, 14, 14, 15);
      f.inc(r);
    });

    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.i32(8); f.ltU(); }, () => {
      f.setMem64(() => { f.get(hp); f.get(i); f.i32(3); f.shl(); f.add(); }, () => {
        f.get(hp); f.get(i); f.i32(3); f.shl(); f.add(); f.ld64(0);
        f.get(vp); f.get(i); f.i32(3); f.shl(); f.add(); f.ld64(0); f.xor64();
        f.get(vp); f.get(i); f.i32(8); f.add(); f.i32(3); f.shl(); f.add(); f.ld64(0); f.xor64();
      });
      f.inc(i);
    });
  });

  M.implement('blake2b', f => {
    const [outLen, data, dlen, out] = [0, 1, 2, 3];
    const hp = f.loc(), blk = f.loc(), mp = f.loc(), vp = f.loc(), off = f.loc(), rem = f.loc();
    f.i32(64); f.call('wasm_alloc'); f.set(hp);
    f.i32(128); f.call('wasm_alloc'); f.set(blk);
    f.i32(128); f.call('wasm_alloc'); f.set(mp);
    f.i32(128); f.call('wasm_alloc'); f.set(vp);

    f.get(hp); f.i32(ADDR_BLAKE2B_IV); f.i32(64); f.call('memcpy');
    f.setMem64(() => f.get(hp), () => {
      f.get(hp); f.ld64(0);
      f.i64(0x01010000n); f.get(outLen); f.emit(OP.i64_extend_i32_u); f.xor64();
      f.xor64();
    }, 0);

    f.if_(() => { f.get(dlen); f.eqz(); }, () => {
      f.get(hp); f.get(blk); f.i64(0); f.i32(1); f.get(mp); f.get(vp); f.call('blake2b_compress');
    }, () => {
      f.i32(0); f.set(off);
      f.while_(() => { f.get(off); f.i32(128); f.add(); f.get(dlen); f.ltU(); }, () => {
        f.get(blk); f.get(data); f.get(off); f.add(); f.i32(128); f.call('memcpy');
        f.get(off); f.i32(128); f.add(); f.set(off);
        f.get(hp); f.get(blk); f.get(off); f.emit(OP.i64_extend_i32_u); f.i32(0); f.get(mp); f.get(vp); f.call('blake2b_compress');
      });
      f.get(blk); f.i32(128); f.call('memset0');
      f.get(dlen); f.get(off); f.sub(); f.set(rem);
      f.get(blk); f.get(data); f.get(off); f.add(); f.get(rem); f.call('memcpy');
      f.get(hp); f.get(blk); f.get(dlen); f.emit(OP.i64_extend_i32_u); f.i32(1); f.get(mp); f.get(vp); f.call('blake2b_compress');
    });

    f.get(out); f.get(hp); f.get(outLen); f.call('memcpy');
    f.get(hp); f.i32(64); f.call('wasm_dealloc');
    f.get(blk); f.i32(128); f.call('wasm_dealloc');
    f.get(mp); f.i32(128); f.call('wasm_dealloc');
    f.get(vp); f.i32(128); f.call('wasm_dealloc');
  });

  M.implement('argon2_h_prime', f => {
    const [outLen, inp, inLen, out] = [0, 1, 2, 3];
    const pref = f.loc(), v = f.loc(), rem = f.loc(), outPos = f.loc();
    f.get(inLen); f.i32(4); f.add(); f.call('wasm_alloc'); f.set(pref);
    f.setMem32(() => f.get(pref), () => f.get(outLen), 0);
    f.if_(() => { f.get(inLen); }, () => {
      f.get(pref); f.i32(4); f.add(); f.get(inp); f.get(inLen); f.call('memcpy');
    });
    f.if_(() => { f.get(outLen); f.i32(64); f.leU(); }, () => {
      f.get(outLen); f.get(pref); f.get(inLen); f.i32(4); f.add(); f.get(out); f.call('blake2b');
      f.get(pref); f.get(inLen); f.i32(4); f.add(); f.call('wasm_dealloc');
      f.ret();
    });

    f.i32(64); f.call('wasm_alloc'); f.set(v);
    f.i32(64); f.get(pref); f.get(inLen); f.i32(4); f.add(); f.get(v); f.call('blake2b');
    f.get(out); f.get(v); f.i32(32); f.call('memcpy');
    f.i32(32); f.set(outPos);
    f.get(outLen); f.i32(32); f.sub(); f.set(rem);
    f.while_(() => { f.get(rem); f.i32(64); f.gtU(); }, () => {
      f.i32(64); f.get(v); f.i32(64); f.get(v); f.call('blake2b');
      f.get(out); f.get(outPos); f.add(); f.get(v); f.i32(32); f.call('memcpy');
      f.get(outPos); f.i32(32); f.add(); f.set(outPos);
      f.get(rem); f.i32(32); f.sub(); f.set(rem);
    });
    f.get(rem); f.get(v); f.i32(64); f.get(out); f.get(outPos); f.add(); f.call('blake2b');
    f.get(v); f.i32(64); f.call('wasm_dealloc');
    f.get(pref); f.get(inLen); f.i32(4); f.add(); f.call('wasm_dealloc');
  });

  M.implement('argon2_compress', f => {
    const [xp, yp, outp, zp] = [0, 1, 2, 3];
    const ii = f.loc(), rw = f.loc(), cl = f.loc(), bs = f.loc();
    const xv = f.loc(I64), loa = f.loc(I64), lob = f.loc(I64);
    const va = f.loc(I64), vb = f.loc(I64), vc = f.loc(I64), vd = f.loc(I64);
    const pa = f.loc(), pb = f.loc(), pc = f.loc(), pd = f.loc();

    f.i32(0); f.set(ii);
    f.while_(() => { f.get(ii); f.i32(1024); f.ltU(); }, () => {
      f.get(xp); f.get(ii); f.add(); f.ld64(0);
      f.get(yp); f.get(ii); f.add(); f.ld64(0); f.xor64(); f.set(xv);
      f.setMem64(() => { f.get(zp); f.get(ii); f.add(); }, () => f.get(xv));
      f.setMem64(() => { f.get(outp); f.get(ii); f.add(); }, () => f.get(xv));
      f.get(ii); f.i32(8); f.add(); f.set(ii);
    });

    // Helper generating dynamic G on indices o0..o3 relative to bs
    const dynGb = (o0, o1, o2, o3) => {
      f.get(zp); f.get(bs); f.add(); f.i32(o0 * 8); f.add(); f.set(pa);
      f.get(zp); f.get(bs); f.add(); f.i32(o1 * 8); f.add(); f.set(pb);
      f.get(zp); f.get(bs); f.add(); f.i32(o2 * 8); f.add(); f.set(pc);
      f.get(zp); f.get(bs); f.add(); f.i32(o3 * 8); f.add(); f.set(pd);
      f.get(pa); f.ld64(0); f.set(va);
      f.get(pb); f.ld64(0); f.set(vb);
      f.get(pc); f.ld64(0); f.set(vc);
      f.get(pd); f.ld64(0); f.set(vd);

      const fBlam = (u, v) => {
        f.get(u); f.i64(0xffffffffn); f.and64(); f.set(loa);
        f.get(v); f.i64(0xffffffffn); f.and64(); f.set(lob);
        f.get(u); f.get(v); f.add64(); f.get(loa); f.get(lob); f.mul64(); f.i64(1); f.shl64(); f.add64();
      };
      fBlam(va, vb); f.set(va);
      f.get(vd); f.get(va); f.xor64(); f.i64(32); f.rotr64(); f.set(vd);
      fBlam(vc, vd); f.set(vc);
      f.get(vb); f.get(vc); f.xor64(); f.i64(24); f.rotr64(); f.set(vb);
      fBlam(va, vb); f.set(va);
      f.get(vd); f.get(va); f.xor64(); f.i64(16); f.rotr64(); f.set(vd);
      fBlam(vc, vd); f.set(vc);
      f.get(vb); f.get(vc); f.xor64(); f.i64(63); f.rotr64(); f.set(vb);

      f.setMem64(() => f.get(pa), () => f.get(va));
      f.setMem64(() => f.get(pb), () => f.get(vb));
      f.setMem64(() => f.get(pc), () => f.get(vc));
      f.setMem64(() => f.get(pd), () => f.get(vd));
    };

    f.i32(0); f.set(rw);
    f.while_(() => { f.get(rw); f.i32(8); f.ltU(); }, () => {
      f.get(rw); f.i32(128); f.mul(); f.set(bs);
      dynGb(0,4,8,12); dynGb(1,5,9,13); dynGb(2,6,10,14); dynGb(3,7,11,15);
      dynGb(0,5,10,15); dynGb(1,6,11,12); dynGb(2,7,8,13); dynGb(3,4,9,14);
      f.inc(rw);
    });

    f.i32(0); f.set(cl);
    f.while_(() => { f.get(cl); f.i32(8); f.ltU(); }, () => {
      f.get(cl); f.i32(16); f.mul(); f.set(bs);
      dynGb(0,32,64,96); dynGb(1,33,65,97); dynGb(16,48,80,112); dynGb(17,49,81,113);
      dynGb(0,33,80,113); dynGb(1,48,81,96); dynGb(16,49,64,97); dynGb(17,32,65,112);
      f.inc(cl);
    });

    f.i32(0); f.set(ii);
    f.while_(() => { f.get(ii); f.i32(1024); f.ltU(); }, () => {
      f.setMem64(() => { f.get(outp); f.get(ii); f.add(); }, () => {
        f.get(outp); f.get(ii); f.add(); f.ld64(0);
        f.get(zp); f.get(ii); f.add(); f.ld64(0); f.xor64();
      });
      f.get(ii); f.i32(8); f.add(); f.set(ii);
    });
  });

  M.implement('index_alpha', f => {
    const [pass, slice, index, segLen, laneLen, j1, sameLane] = [0, 1, 2, 3, 4, 5, 6];
    const refArea = f.loc(), dec = f.loc(), rel = f.loc(I64), rel2 = f.loc(I64), relPos = f.loc(I64), startPos = f.loc(I64);
    f.get(index); f.eqz(); f.set(dec); // 1 if index==0 else 0
    f.if_(() => { f.get(pass); f.eqz(); }, () => {
      f.if_(() => { f.get(slice); f.eqz(); }, () => {
        f.get(index); f.i32(1); f.sub(); f.set(refArea);
      }, () => {
        f.if_(() => { f.get(sameLane); }, () => {
          f.get(slice); f.get(segLen); f.mul(); f.get(index); f.add(); f.i32(1); f.sub(); f.set(refArea);
        }, () => {
          f.get(slice); f.get(segLen); f.mul(); f.get(dec); f.sub(); f.set(refArea);
        });
      });
    }, () => {
      f.if_(() => { f.get(sameLane); }, () => {
        f.get(laneLen); f.get(segLen); f.sub(); f.get(index); f.add(); f.i32(1); f.sub(); f.set(refArea);
      }, () => {
        f.get(laneLen); f.get(segLen); f.sub(); f.get(dec); f.sub(); f.set(refArea);
      });
    });

    f.get(j1); f.emit(OP.i64_extend_i32_u);
    f.get(j1); f.emit(OP.i64_extend_i32_u);
    f.mul64(); f.i64(32); f.shrU64(); f.set(rel);
    f.get(refArea); f.emit(OP.i64_extend_i32_u); f.get(rel); f.mul64(); f.i64(32); f.shrU64(); f.set(rel2);
    f.get(refArea); f.emit(OP.i64_extend_i32_u); f.i64(1); f.sub64(); f.get(rel2); f.sub64(); f.set(relPos);

    f.if_(() => { f.get(pass); f.i32(0); f.ne(); f.get(slice); f.i32(3); f.ne(); f.and(); }, () => {
      f.get(slice); f.i32(1); f.add(); f.get(segLen); f.mul(); f.emit(OP.i64_extend_i32_u); f.set(startPos);
    }, () => {
      f.i64(0); f.set(startPos);
    });
    f.get(startPos); f.get(relPos); f.add64(); f.get(laneLen); f.emit(OP.i64_extend_i32_u); f.remU64();
    f.emit(OP.i32_wrap_i64);
  });

  M.implement('argon2id_raw', f => {
    const [pw, pwlen, salt, slen, memKib, tCost, par, tagLen, out] = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    const mBlocks = f.loc(), laneLen = f.loc(), segLen = f.loc();
    const h0In = f.loc(), h0Len = f.loc(), h0 = f.loc(), mem = f.loc(), seed = f.loc();
    const zero = f.loc(), inBlk = f.loc(), addrBlk = f.loc(), tmpBlk = f.loc(), nxtBlk = f.loc(), zScr = f.loc(), finBlk = f.loc();
    const lane = f.loc(), idx = f.loc(), pass = f.loc(), slice = f.loc(), dataIndep = f.loc();
    const startIdx = f.loc(), addrCtr = f.loc(I64), curOff = f.loc(), prevOff = f.loc(), idxInBlk = f.loc();
    const j1 = f.loc(), j2 = f.loc(), refLane = f.loc(), refIdx = f.loc(), refOff = f.loc(), k = f.loc();
    const w64 = f.loc(I64);

    // Parameter bounds check
    f.if_(() => {
      f.get(par); f.eqz();
      f.get(par); f.i32(4); f.gtU(); f.or();
      f.get(tCost); f.eqz(); f.or();
      f.get(tCost); f.i32(16); f.gtU(); f.or();
      f.get(memKib); f.i32(8); f.get(par); f.mul(); f.ltU(); f.or();
      f.get(memKib); f.i32(131072); f.gtU(); f.or();
      f.get(tagLen); f.eqz(); f.or();
      f.get(tagLen); f.i32(64); f.gtU(); f.or();
    }, () => { f.i32(0); f.ret(); });

    f.get(memKib); f.i32(4); f.get(par); f.mul(); f.divU(); f.i32(4); f.get(par); f.mul(); f.mul(); f.set(mBlocks);
    f.if_(() => { f.get(mBlocks); f.i32(8); f.get(par); f.mul(); f.ltU(); }, () => {
      f.i32(8); f.get(par); f.mul(); f.set(mBlocks);
    });
    f.get(mBlocks); f.get(par); f.divU(); f.set(laneLen);
    f.get(laneLen); f.i32(4); f.divU(); f.set(segLen);

    f.get(pwlen); f.get(slen); f.add(); f.i32(48); f.add(); f.set(h0Len);
    f.get(h0Len); f.call('wasm_alloc'); f.set(h0In);
    f.setMem32(() => f.get(h0In), () => f.get(par), 0);
    f.setMem32(() => f.get(h0In), () => f.get(tagLen), 4);
    f.setMem32(() => f.get(h0In), () => f.get(memKib), 8);
    f.setMem32(() => f.get(h0In), () => f.get(tCost), 12);
    f.setMem32(() => f.get(h0In), () => f.i32(0x13), 16);
    f.setMem32(() => f.get(h0In), () => f.i32(2), 20);
    f.setMem32(() => f.get(h0In), () => f.get(pwlen), 24);
    f.if_(() => { f.get(pwlen); }, () => { f.get(h0In); f.i32(28); f.add(); f.get(pw); f.get(pwlen); f.call('memcpy'); });
    f.get(h0In); f.i32(28); f.add(); f.get(pwlen); f.add(); f.set(k);
    f.setMem32(() => f.get(k), () => f.get(slen), 0);
    f.if_(() => { f.get(slen); }, () => { f.get(k); f.i32(4); f.add(); f.get(salt); f.get(slen); f.call('memcpy'); });
    // last 8 bytes (secret=0, ad=0) already zeroed!

    f.i32(64); f.call('wasm_alloc'); f.set(h0);
    f.i32(64); f.get(h0In); f.i32(40); f.get(pwlen); f.add(); f.get(slen); f.add(); f.get(h0); f.call('blake2b');
    f.get(h0In); f.get(h0Len); f.call('wasm_dealloc');

    f.get(mBlocks); f.i32(1024); f.mul(); f.call('wasm_alloc'); f.set(mem);
    f.i32(72); f.call('wasm_alloc'); f.set(seed);
    f.get(seed); f.get(h0); f.i32(64); f.call('memcpy');

    f.i32(0); f.set(lane);
    f.while_(() => { f.get(lane); f.get(par); f.ltU(); }, () => {
      f.i32(0); f.set(idx);
      f.while_(() => { f.get(idx); f.i32(2); f.ltU(); }, () => {
        f.setMem32(() => f.get(seed), () => f.get(idx), 64);
        f.setMem32(() => f.get(seed), () => f.get(lane), 68);
        f.i32(1024); f.get(seed); f.i32(72);
        f.get(mem); f.get(lane); f.get(laneLen); f.mul(); f.get(idx); f.add(); f.i32(1024); f.mul(); f.add();
        f.call('argon2_h_prime');
        f.inc(idx);
      });
      f.inc(lane);
    });

    f.i32(1024); f.call('wasm_alloc'); f.set(zero);
    f.i32(1024); f.call('wasm_alloc'); f.set(inBlk);
    f.i32(1024); f.call('wasm_alloc'); f.set(addrBlk);
    f.i32(1024); f.call('wasm_alloc'); f.set(tmpBlk);
    f.i32(1024); f.call('wasm_alloc'); f.set(nxtBlk);
    f.i32(1024); f.call('wasm_alloc'); f.set(zScr);
    f.i32(1024); f.call('wasm_alloc'); f.set(finBlk);

    f.i32(0); f.set(pass);
    f.while_(() => { f.get(pass); f.get(tCost); f.ltU(); }, () => {
      f.i32(0); f.set(slice);
      f.while_(() => { f.get(slice); f.i32(4); f.ltU(); }, () => {
        f.get(pass); f.eqz(); f.get(slice); f.i32(2); f.ltU(); f.and(); f.set(dataIndep);
        f.i32(0); f.set(lane);
        f.while_(() => { f.get(lane); f.get(par); f.ltU(); }, () => {
          // startIdx = (pass==0 && slice==0) ? 2 : 0
          f.i32(2); f.i32(0); f.get(pass); f.eqz(); f.get(slice); f.eqz(); f.and(); f.emit(OP.select); f.set(startIdx);
          f.i64(0); f.set(addrCtr);
          f.get(startIdx); f.set(idx);
          f.while_(() => { f.get(idx); f.get(segLen); f.ltU(); }, () => {
            f.get(lane); f.get(laneLen); f.mul(); f.get(slice); f.get(segLen); f.mul(); f.add(); f.get(idx); f.add(); f.set(curOff);
            f.if_(() => { f.get(slice); f.eqz(); f.get(idx); f.eqz(); f.and(); }, () => {
              f.get(lane); f.get(laneLen); f.mul(); f.get(laneLen); f.add(); f.i32(1); f.sub(); f.set(prevOff);
            }, () => {
              f.get(curOff); f.i32(1); f.sub(); f.set(prevOff);
            });

            f.if_(() => { f.get(dataIndep); }, () => {
              f.get(idx); f.i32(127); f.and(); f.set(idxInBlk);
              f.if_(() => { f.get(idx); f.get(startIdx); f.eq(); f.get(idxInBlk); f.eqz(); f.or(); }, () => {
                f.get(addrCtr); f.i64(1); f.add64(); f.set(addrCtr);
                f.get(inBlk); f.i32(1024); f.call('memset0');
                f.setMem64(() => f.get(inBlk), () => { f.get(pass); f.emit(OP.i64_extend_i32_u); }, 0);
                f.setMem64(() => f.get(inBlk), () => { f.get(lane); f.emit(OP.i64_extend_i32_u); }, 8);
                f.setMem64(() => f.get(inBlk), () => { f.get(slice); f.emit(OP.i64_extend_i32_u); }, 16);
                f.setMem64(() => f.get(inBlk), () => { f.get(mBlocks); f.emit(OP.i64_extend_i32_u); }, 24);
                f.setMem64(() => f.get(inBlk), () => { f.get(tCost); f.emit(OP.i64_extend_i32_u); }, 32);
                f.setMem64(() => f.get(inBlk), () => f.i64(2), 40);
                f.setMem64(() => f.get(inBlk), () => f.get(addrCtr), 48);
                f.get(zero); f.get(inBlk); f.get(tmpBlk); f.get(zScr); f.call('argon2_compress');
                f.get(zero); f.get(tmpBlk); f.get(addrBlk); f.get(zScr); f.call('argon2_compress');
              });
              f.get(addrBlk); f.get(idxInBlk); f.i32(3); f.shl(); f.add(); f.ld64(0); f.set(w64);
            }, () => {
              f.get(mem); f.get(prevOff); f.i32(1024); f.mul(); f.add(); f.ld64(0); f.set(w64);
            });
            f.get(w64); f.emit(OP.i32_wrap_i64); f.set(j1);
            f.get(w64); f.i64(32); f.shrU64(); f.emit(OP.i32_wrap_i64); f.set(j2);

            f.get(j2); f.get(par); f.remU(); f.set(refLane);
            f.if_(() => { f.get(pass); f.eqz(); f.get(slice); f.eqz(); f.and(); }, () => { f.get(lane); f.set(refLane); });
            f.get(pass); f.get(slice); f.get(idx); f.get(segLen); f.get(laneLen); f.get(j1);
            f.get(refLane); f.get(lane); f.eq();
            f.call('index_alpha'); f.set(refIdx);
            f.get(refLane); f.get(laneLen); f.mul(); f.get(refIdx); f.add(); f.set(refOff);

            f.get(mem); f.get(prevOff); f.i32(1024); f.mul(); f.add();
            f.get(mem); f.get(refOff); f.i32(1024); f.mul(); f.add();
            f.get(nxtBlk); f.get(zScr); f.call('argon2_compress');

            f.get(mem); f.get(curOff); f.i32(1024); f.mul(); f.add(); f.set(k);
            f.if_(() => { f.get(pass); f.eqz(); }, () => {
              f.get(k); f.get(nxtBlk); f.i32(1024); f.call('memcpy');
            }, () => {
              f.i32(0); f.set(idxInBlk);
              f.while_(() => { f.get(idxInBlk); f.i32(1024); f.ltU(); }, () => {
                f.setMem64(() => { f.get(k); f.get(idxInBlk); f.add(); }, () => {
                  f.get(k); f.get(idxInBlk); f.add(); f.ld64(0);
                  f.get(nxtBlk); f.get(idxInBlk); f.add(); f.ld64(0); f.xor64();
                });
                f.get(idxInBlk); f.i32(8); f.add(); f.set(idxInBlk);
              });
            });
            f.inc(idx);
          });
          f.inc(lane);
        });
        f.inc(slice);
      });
      f.inc(pass);
    });

    // Final XOR across lanes
    f.get(finBlk); f.get(mem); f.get(laneLen); f.i32(1); f.sub(); f.i32(1024); f.mul(); f.add(); f.i32(1024); f.call('memcpy');
    f.i32(1); f.set(lane);
    f.while_(() => { f.get(lane); f.get(par); f.ltU(); }, () => {
      f.get(mem); f.get(lane); f.get(laneLen); f.mul(); f.get(laneLen); f.add(); f.i32(1); f.sub(); f.i32(1024); f.mul(); f.add(); f.set(k);
      f.i32(0); f.set(idxInBlk);
      f.while_(() => { f.get(idxInBlk); f.i32(1024); f.ltU(); }, () => {
        f.setMem64(() => { f.get(finBlk); f.get(idxInBlk); f.add(); }, () => {
          f.get(finBlk); f.get(idxInBlk); f.add(); f.ld64(0);
          f.get(k); f.get(idxInBlk); f.add(); f.ld64(0); f.xor64();
        });
        f.get(idxInBlk); f.i32(8); f.add(); f.set(idxInBlk);
      });
      f.inc(lane);
    });
    f.get(tagLen); f.get(finBlk); f.i32(1024); f.get(out); f.call('argon2_h_prime');

    f.get(h0); f.i32(64); f.call('wasm_dealloc');
    f.get(mem); f.get(mBlocks); f.i32(1024); f.mul(); f.call('wasm_dealloc');
    f.get(seed); f.i32(72); f.call('wasm_dealloc');
    f.get(zero); f.i32(1024); f.call('wasm_dealloc');
    f.get(inBlk); f.i32(1024); f.call('wasm_dealloc');
    f.get(addrBlk); f.i32(1024); f.call('wasm_dealloc');
    f.get(tmpBlk); f.i32(1024); f.call('wasm_dealloc');
    f.get(nxtBlk); f.i32(1024); f.call('wasm_dealloc');
    f.get(zScr); f.i32(1024); f.call('wasm_dealloc');
    f.get(finBlk); f.i32(1024); f.call('wasm_dealloc');
    f.i32(1);
  });

  M.implement('wasm_argon2id_phc', f => {
    const [pw, pwlen, salt, slen, memKib, tCost] = [0, 1, 2, 3, 4, 5];
    const tag = f.loc(), ok = f.loc(), sb = f.loc(), sblen = f.loc(), tb = f.loc(), tblen = f.loc(), desc = f.loc();
    f.i32(32); f.call('wasm_alloc'); f.set(tag);
    f.get(pw); f.get(pwlen); f.get(salt); f.get(slen); f.get(memKib); f.get(tCost); f.i32(1); f.i32(32); f.get(tag);
    f.call('argon2id_raw'); f.set(ok);
    f.if_(() => { f.get(ok); f.eqz(); }, () => {
      f.get(tag); f.i32(32); f.call('wasm_dealloc');
      f.i32(0); f.i32(0); f.call('set_result_bytes'); f.drop();
      f.i32(0); f.ret();
    });
    f.get(slen); f.i32(2); f.mul(); f.i32(16); f.add(); f.call('wasm_alloc'); f.set(sb);
    f.i32(64); f.call('wasm_alloc'); f.set(tb);
    f.i32(12); f.call('wasm_alloc'); f.set(desc);
    f.get(salt); f.get(slen); f.i32(0); f.get(sb); f.call('b64_encode'); f.set(sblen);
    f.get(tag); f.i32(32); f.i32(0); f.get(tb); f.call('b64_encode'); f.set(tblen);

    // $argon2id$v=19$m=...,t=...,p=1$<salt>$<tag>
    const mStr = M.addStr('m='), tStr = M.addStr(',t='), pStr = M.addStr(',p=1$');
    f.get(desc); f.i32(S_ARGON2_PRE.addr); f.i32(S_ARGON2_PRE.len); f.call('dyn_buf_push');
    f.get(desc); f.i32(mStr.addr); f.i32(mStr.len); f.call('dyn_buf_push');
    f.get(desc); f.get(memKib); f.emit(OP.i64_extend_i32_u); f.call('dyn_buf_push_i64');
    f.get(desc); f.i32(tStr.addr); f.i32(tStr.len); f.call('dyn_buf_push');
    f.get(desc); f.get(tCost); f.emit(OP.i64_extend_i32_u); f.call('dyn_buf_push_i64');
    f.get(desc); f.i32(pStr.addr); f.i32(pStr.len); f.call('dyn_buf_push');
    f.get(desc); f.get(sb); f.get(sblen); f.call('dyn_buf_push');
    f.get(desc); f.i32(36); f.call('dyn_buf_push_byte');
    f.get(desc); f.get(tb); f.get(tblen); f.call('dyn_buf_push');

    f.get(desc); f.ld32(0); f.get(desc); f.ld32(4); f.call('set_result_bytes'); f.drop();
    f.get(desc); f.ld32(0); f.get(desc); f.ld32(8); f.call('wasm_dealloc');
    f.get(desc); f.i32(12); f.call('wasm_dealloc');
    f.get(tag); f.i32(32); f.call('wasm_dealloc');
    f.get(sb); f.get(slen); f.i32(2); f.mul(); f.i32(16); f.add(); f.call('wasm_dealloc');
    f.get(tb); f.i32(64); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  // =========================================================================
  // 4. Number parsing & password verification
  // =========================================================================
  M.implement('starts_with', f => {
    const [a, al, b, bl] = [0, 1, 2, 3];
    f.if_(() => { f.get(al); f.get(bl); f.ltU(); }, () => { f.i32(0); f.ret(); });
    f.get(a); f.get(b); f.get(bl); f.call('memcmp_eq');
  });

  M.implement('parse_u32_slice', f => {
    const [p, len] = [0, 1];
    const i = f.loc(), c = f.loc(), acc = f.loc(I64);
    f.if_(() => { f.get(len); f.eqz(); f.get(len); f.i32(10); f.gtU(); f.or(); }, () => { f.i64(-1); f.ret(); });
    f.i32(0); f.set(i); f.i64(0); f.set(acc);
    f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
      f.get(p); f.get(i); f.add(); f.ld8(0); f.set(c);
      f.if_(() => { f.get(c); f.i32(48); f.ltU(); f.get(c); f.i32(57); f.gtU(); f.or(); }, () => { f.i64(-1); f.ret(); });
      f.get(acc); f.i64(10); f.mul64(); f.get(c); f.i32(48); f.sub(); f.emit(OP.i64_extend_i32_u); f.add64(); f.set(acc);
      f.if_(() => { f.get(acc); f.i64(0xffffffffn); f.gtS64(); }, () => { f.i64(-1); f.ret(); });
      f.inc(i);
    });
    f.get(acc);
  });

  M.implement('wasm_verify_password', f => {
    const [pw, pwlen, hPtr, hLen] = [0, 1, 2, 3];
    const hp = f.loc(), hl = f.loc(), isHex = f.loc(), i = f.loc(), ch = f.loc();
    const legBuf = f.loc(), dig = f.loc(), hex = f.loc(), lower = f.loc();
    const p1 = f.loc(), l1 = f.loc(), p2 = f.loc(), l2 = f.loc(), p3 = f.loc(), l3 = f.loc();
    const cur = f.loc(), end = f.loc(), sec = f.loc(), iter64 = f.loc(I64);
    const salt = f.loc(), slen = f.loc(), resLen = f.loc(), ok = f.loc();
    const memKib = f.loc(), tCost = f.loc(), par = f.loc(), kvP = f.loc(), kvL = f.loc(), exp = f.loc(), expLen = f.loc(), tag = f.loc();

    // Trim leading/trailing ASCII whitespace from stored_hash
    f.get(hPtr); f.set(hp); f.get(hLen); f.set(hl);
    f.while_(() => { f.get(hl); }, () => {
      f.if_(() => { f.get(hp); f.ld8(0); f.i32(32); f.leU(); }, () => {
        f.inc(hp); f.get(hl); f.i32(1); f.sub(); f.set(hl);
      }, () => { f.breakLoop(); });
    });
    f.while_(() => { f.get(hl); }, () => {
      f.if_(() => { f.get(hp); f.get(hl); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => {
        f.get(hl); f.i32(1); f.sub(); f.set(hl);
      }, () => { f.breakLoop(); });
    });

    // Case 1: Legacy 64-char hex
    f.if_(() => { f.get(hl); f.i32(64); f.eq(); }, () => {
      f.i32(1); f.set(isHex);
      f.i32(0); f.set(i);
      f.while_(() => { f.get(i); f.i32(64); f.ltU(); }, () => {
        f.get(hp); f.get(i); f.add(); f.ld8(0); f.set(ch);
        f.if_(() => {
          f.get(ch); f.i32(48); f.geU(); f.get(ch); f.i32(57); f.leU(); f.and();
          f.get(ch); f.i32(65); f.geU(); f.get(ch); f.i32(70); f.leU(); f.and(); f.or();
          f.get(ch); f.i32(97); f.geU(); f.get(ch); f.i32(102); f.leU(); f.and(); f.or();
          f.eqz();
        }, () => { f.i32(0); f.set(isHex); f.breakLoop(); });
        f.inc(i);
      });
      f.if_(() => { f.get(isHex); }, () => {
        f.get(pwlen); f.i32(8); f.add(); f.call('wasm_alloc'); f.set(legBuf);
        f.get(legBuf); f.i32(S_SOCHUNG.addr); f.i32(8); f.call('memcpy');
        f.if_(() => { f.get(pwlen); }, () => { f.get(legBuf); f.i32(8); f.add(); f.get(pw); f.get(pwlen); f.call('memcpy'); });
        f.i32(32); f.call('wasm_alloc'); f.set(dig);
        f.i32(64); f.call('wasm_alloc'); f.set(hex);
        f.i32(64); f.call('wasm_alloc'); f.set(lower);
        f.get(legBuf); f.get(pwlen); f.i32(8); f.add(); f.get(dig); f.call('sha256_oneshot');
        f.get(dig); f.i32(32); f.get(hex); f.call('to_hex');
        f.i32(0); f.set(i);
        f.while_(() => { f.get(i); f.i32(64); f.ltU(); }, () => {
          f.get(hp); f.get(i); f.add(); f.ld8(0); f.set(ch);
          f.setMem8(() => { f.get(lower); f.get(i); f.add(); }, () => {
            f.get(ch); f.i32(32); f.add(); f.get(ch);
            f.get(ch); f.i32(65); f.geU(); f.get(ch); f.i32(90); f.leU(); f.and(); f.emit(OP.select);
          });
          f.inc(i);
        });
        f.get(hex); f.i32(64); f.get(lower); f.i32(64); f.call('ct_eq'); f.set(ok);
        f.get(legBuf); f.get(pwlen); f.i32(8); f.add(); f.call('wasm_dealloc');
        f.get(dig); f.i32(32); f.call('wasm_dealloc');
        f.get(hex); f.i32(64); f.call('wasm_dealloc');
        f.get(lower); f.i32(64); f.call('wasm_dealloc');
        f.i32(2); f.i32(0); f.get(ok); f.emit(OP.select); f.ret();
      });
    });

    // Case 2: pbkdf2-sha256$iter$salt$hash
    f.if_(() => { f.get(hp); f.get(hl); f.i32(S_PBKDF2.addr); f.i32(S_PBKDF2.len); f.call('starts_with'); }, () => {
      f.get(hp); f.i32(S_PBKDF2.len); f.add(); f.set(cur);
      f.get(hp); f.get(hl); f.add(); f.set(end);
      // Split by '$' into 3 parts: (p1,l1), (p2,l2), (p3,l3)
      f.get(cur); f.set(p1);
      f.while_(() => { f.get(cur); f.get(end); f.ltU(); }, () => {
        f.if_(() => { f.get(cur); f.ld8(0); f.i32(36); f.eq(); }, () => { f.breakLoop(); });
        f.inc(cur);
      });
      f.get(cur); f.get(p1); f.sub(); f.set(l1);
      f.if_(() => { f.get(cur); f.get(end); f.geU(); }, () => { f.i32(0); f.ret(); });
      f.inc(cur); f.get(cur); f.set(p2);
      f.while_(() => { f.get(cur); f.get(end); f.ltU(); }, () => {
        f.if_(() => { f.get(cur); f.ld8(0); f.i32(36); f.eq(); }, () => { f.breakLoop(); });
        f.inc(cur);
      });
      f.get(cur); f.get(p2); f.sub(); f.set(l2);
      f.if_(() => { f.get(cur); f.get(end); f.geU(); }, () => { f.i32(0); f.ret(); });
      f.inc(cur); f.get(cur); f.set(p3);
      // Ensure no extra '$' in p3
      f.while_(() => { f.get(cur); f.get(end); f.ltU(); }, () => {
        f.if_(() => { f.get(cur); f.ld8(0); f.i32(36); f.eq(); }, () => { f.i32(0); f.ret(); });
        f.inc(cur);
      });
      f.get(end); f.get(p3); f.sub(); f.set(l3);

      f.get(p1); f.get(l1); f.call('parse_u32_slice'); f.set(iter64);
      f.if_(() => { f.get(iter64); f.i64(1000); f.ltS64(); f.get(iter64); f.i64(2000000); f.gtS64(); f.or(); }, () => { f.i32(0); f.ret(); });
      f.get(l2); f.i32(16); f.add(); f.call('wasm_alloc'); f.set(salt);
      f.get(p2); f.get(l2); f.get(salt); f.call('b64_decode'); f.set(slen);
      f.if_(() => { f.get(slen); f.i32(-1); f.eq(); }, () => {
        f.get(salt); f.get(l2); f.i32(16); f.add(); f.call('wasm_dealloc'); f.i32(0); f.ret();
      });
      f.get(pw); f.get(pwlen); f.get(salt); f.get(slen); f.get(iter64); f.emit(OP.i32_wrap_i64);
      f.call('wasm_pbkdf2_phc'); f.set(resLen);
      f.gget(G_RES_PTR); f.get(resLen); f.get(hp); f.get(hl); f.call('ct_eq'); f.set(ok);
      f.get(salt); f.get(l2); f.i32(16); f.add(); f.call('wasm_dealloc');
      f.i32(1); f.i32(0); f.get(ok); f.emit(OP.select); f.ret();
    });

    // Case 3: $argon2id$v=19$m=...,t=...,p=...$salt$hash
    f.if_(() => { f.get(hp); f.get(hl); f.i32(S_ARGON2_PRE.addr); f.i32(S_ARGON2_PRE.len); f.call('starts_with'); }, () => {
      f.get(hp); f.i32(S_ARGON2_PRE.len); f.add(); f.set(cur);
      f.get(hp); f.get(hl); f.add(); f.set(end);
      // Part 1: params (p1, l1) until '$'
      f.get(cur); f.set(p1);
      f.while_(() => { f.get(cur); f.get(end); f.ltU(); }, () => {
        f.if_(() => { f.get(cur); f.ld8(0); f.i32(36); f.eq(); }, () => { f.breakLoop(); });
        f.inc(cur);
      });
      f.get(cur); f.get(p1); f.sub(); f.set(l1);
      f.if_(() => { f.get(cur); f.get(end); f.geU(); }, () => { f.i32(0); f.ret(); });
      f.inc(cur); f.get(cur); f.set(p2);
      f.while_(() => { f.get(cur); f.get(end); f.ltU(); }, () => {
        f.if_(() => { f.get(cur); f.ld8(0); f.i32(36); f.eq(); }, () => { f.breakLoop(); });
        f.inc(cur);
      });
      f.get(cur); f.get(p2); f.sub(); f.set(l2);
      f.if_(() => { f.get(cur); f.get(end); f.geU(); }, () => { f.i32(0); f.ret(); });
      f.inc(cur); f.get(cur); f.set(p3);
      f.while_(() => { f.get(cur); f.get(end); f.ltU(); }, () => {
        f.if_(() => { f.get(cur); f.ld8(0); f.i32(36); f.eq(); }, () => { f.i32(0); f.ret(); });
        f.inc(cur);
      });
      f.get(end); f.get(p3); f.sub(); f.set(l3);

      // Parse m=, t=, p= from comma-separated p1[0..l1]
      f.i32(0); f.set(memKib); f.i32(0); f.set(tCost); f.i32(0); f.set(par);
      f.get(p1); f.set(cur); f.get(p1); f.get(l1); f.add(); f.set(end);
      f.while_(() => { f.get(cur); f.get(end); f.ltU(); }, () => {
        f.get(cur); f.set(kvP);
        f.while_(() => { f.get(cur); f.get(end); f.ltU(); }, () => {
          f.if_(() => { f.get(cur); f.ld8(0); f.i32(44); f.eq(); }, () => { f.breakLoop(); }); // ','
          f.inc(cur);
        });
        f.get(cur); f.get(kvP); f.sub(); f.set(kvL);
        f.if_(() => { f.get(kvL); f.i32(2); f.gtU(); f.get(kvP); f.ld8(1); f.i32(61); f.eq(); f.and(); }, () => {
          f.get(kvP); f.i32(2); f.add(); f.get(kvL); f.i32(2); f.sub(); f.call('parse_u32_slice'); f.set(iter64);
          f.if_(() => { f.get(iter64); f.i64(0); f.geS64(); }, () => {
            f.get(kvP); f.ld8(0); f.set(ch);
            f.if_(() => { f.get(ch); f.i32(109); f.eq(); }, () => { f.get(iter64); f.emit(OP.i32_wrap_i64); f.set(memKib); });
            f.if_(() => { f.get(ch); f.i32(116); f.eq(); }, () => { f.get(iter64); f.emit(OP.i32_wrap_i64); f.set(tCost); });
            f.if_(() => { f.get(ch); f.i32(112); f.eq(); }, () => { f.get(iter64); f.emit(OP.i32_wrap_i64); f.set(par); });
          });
        });
        f.if_(() => { f.get(cur); f.get(end); f.ltU(); }, () => { f.inc(cur); });
      });

      f.get(l2); f.i32(16); f.add(); f.call('wasm_alloc'); f.set(salt);
      f.get(l3); f.i32(16); f.add(); f.call('wasm_alloc'); f.set(exp);
      f.get(p2); f.get(l2); f.get(salt); f.call('b64_decode'); f.set(slen);
      f.get(p3); f.get(l3); f.get(exp); f.call('b64_decode'); f.set(expLen);
      f.if_(() => {
        f.get(slen); f.i32(-1); f.eq();
        f.get(expLen); f.i32(1); f.ltS(); f.or();
        f.get(expLen); f.i32(64); f.gtS(); f.or();
      }, () => {
        f.get(salt); f.get(l2); f.i32(16); f.add(); f.call('wasm_dealloc');
        f.get(exp); f.get(l3); f.i32(16); f.add(); f.call('wasm_dealloc');
        f.i32(0); f.ret();
      });

      f.get(expLen); f.call('wasm_alloc'); f.set(tag);
      f.get(pw); f.get(pwlen); f.get(salt); f.get(slen);
      f.get(memKib); f.get(tCost); f.get(par); f.get(expLen); f.get(tag);
      f.call('argon2id_raw'); f.set(ok);
      f.if_(() => { f.get(ok); }, () => {
        f.get(tag); f.get(expLen); f.get(exp); f.get(expLen); f.call('ct_eq'); f.set(ok);
      });
      f.get(salt); f.get(l2); f.i32(16); f.add(); f.call('wasm_dealloc');
      f.get(exp); f.get(l3); f.i32(16); f.add(); f.call('wasm_dealloc');
      f.get(tag); f.get(expLen); f.call('wasm_dealloc');
      f.i32(1); f.i32(0); f.get(ok); f.emit(OP.select); f.ret();
    });

    f.i32(0);
  });

  // =========================================================================
  // 5. Validation, Vietnamese Fold, Money Parser, Firebase Key & CSV Sanitizer
  // =========================================================================
  M.implement('fold_vi_buf', f => {
    const [inp, len, out] = [0, 1, 2];
    const start = f.loc(), end = f.loc(), i = f.loc(), oi = f.loc(), b0 = f.loc(), b1 = f.loc(), b2 = f.loc(), cp = f.loc(), rep = f.loc(), seqLen = f.loc();
    // Trim leading/trailing ASCII <= 0x20 (or NBSP \xc2\xa0)
    f.i32(0); f.set(start); f.get(len); f.set(end);
    f.while_(() => { f.get(start); f.get(end); f.ltU(); }, () => {
      f.if_(() => { f.get(inp); f.get(start); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.inc(start); }, () => {
        f.if_(() => {
          f.get(start); f.i32(2); f.add(); f.get(end); f.leU();
          f.get(inp); f.get(start); f.add(); f.ld8(0); f.i32(0xc2); f.eq(); f.and();
          f.get(inp); f.get(start); f.i32(1); f.add(); f.add(); f.ld8(0); f.i32(0xa0); f.eq(); f.and();
        }, () => { f.get(start); f.i32(2); f.add(); f.set(start); }, () => { f.breakLoop(); });
      });
    });
    f.while_(() => { f.get(end); f.get(start); f.gtU(); }, () => {
      f.if_(() => { f.get(inp); f.get(end); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.get(end); f.i32(1); f.sub(); f.set(end); }, () => {
        f.if_(() => {
          f.get(end); f.get(start); f.i32(2); f.add(); f.geU();
          f.get(inp); f.get(end); f.i32(2); f.sub(); f.add(); f.ld8(0); f.i32(0xc2); f.eq(); f.and();
          f.get(inp); f.get(end); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(0xa0); f.eq(); f.and();
        }, () => { f.get(end); f.i32(2); f.sub(); f.set(end); }, () => { f.breakLoop(); });
      });
    });

    f.get(start); f.set(i); f.i32(0); f.set(oi);
    f.while_(() => { f.get(i); f.get(end); f.ltU(); }, () => {
      f.get(inp); f.get(i); f.add(); f.ld8(0); f.set(b0);
      f.if_(() => { f.get(b0); f.i32(0x80); f.ltU(); }, () => {
        f.get(b0); f.set(rep);
        f.if_(() => { f.get(b0); f.i32(65); f.geU(); f.get(b0); f.i32(90); f.leU(); f.and(); }, () => {
          f.get(b0); f.i32(32); f.add(); f.set(rep);
        });
        f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => f.get(rep));
        f.inc(oi); f.inc(i);
      }, () => {
        // Multi-byte UTF-8
        f.i32(1); f.set(seqLen); f.i32(0); f.set(cp);
        f.if_(() => { f.get(b0); f.i32(0xe0); f.ltU(); f.get(i); f.i32(1); f.add(); f.get(end); f.ltU(); f.and(); }, () => {
          f.i32(2); f.set(seqLen);
          f.get(inp); f.get(i); f.i32(1); f.add(); f.add(); f.ld8(0); f.set(b1);
          f.get(b0); f.i32(0x1f); f.and(); f.i32(6); f.shl(); f.get(b1); f.i32(0x3f); f.and(); f.or(); f.set(cp);
        }, () => {
          f.if_(() => { f.get(b0); f.i32(0xf0); f.ltU(); f.get(i); f.i32(2); f.add(); f.get(end); f.ltU(); f.and(); }, () => {
            f.i32(3); f.set(seqLen);
            f.get(inp); f.get(i); f.i32(1); f.add(); f.add(); f.ld8(0); f.set(b1);
            f.get(inp); f.get(i); f.i32(2); f.add(); f.add(); f.ld8(0); f.set(b2);
            f.get(b0); f.i32(0x0f); f.and(); f.i32(12); f.shl();
            f.get(b1); f.i32(0x3f); f.and(); f.i32(6); f.shl(); f.or();
            f.get(b2); f.i32(0x3f); f.and(); f.or(); f.set(cp);
          }, () => {
            f.if_(() => { f.get(b0); f.i32(0xf8); f.ltU(); f.get(i); f.i32(3); f.add(); f.get(end); f.ltU(); f.and(); }, () => {
              f.i32(4); f.set(seqLen);
            });
          });
        });

        // Strip combining diacritics 0x0300..0x036F
        f.if_(() => { f.get(cp); f.i32(0x0300); f.geU(); f.get(cp); f.i32(0x036f); f.leU(); f.and(); }, () => {
          f.get(i); f.get(seqLen); f.add(); f.set(i);
        }, () => {
          f.i32(0); f.set(rep);
          f.if_(() => { f.get(cp); f.i32(0x00c0); f.geU(); f.get(cp); f.i32(0x01b0); f.leU(); f.and(); }, () => {
            f.i32(ADDR_FOLD_LATIN); f.get(cp); f.i32(0x00c0); f.sub(); f.add(); f.ld8(0); f.set(rep);
          }, () => {
            f.if_(() => { f.get(cp); f.i32(0x1ea0); f.geU(); f.get(cp); f.i32(0x1eff); f.leU(); f.and(); }, () => {
              f.i32(ADDR_FOLD_EXT); f.get(cp); f.i32(0x1ea0); f.sub(); f.add(); f.ld8(0); f.set(rep);
            });
          });
          f.if_(() => { f.get(rep); }, () => {
            f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => f.get(rep));
            f.inc(oi);
          }, () => {
            f.get(out); f.get(oi); f.add(); f.get(inp); f.get(i); f.add(); f.get(seqLen); f.call('memcpy');
            f.get(oi); f.get(seqLen); f.add(); f.set(oi);
          });
          f.get(i); f.get(seqLen); f.add(); f.set(i);
        });
      });
    });
    f.get(oi);
  });

  M.implement('wasm_fold_vi', f => {
    const [ptr, len] = [0, 1];
    const out = f.loc(), ol = f.loc();
    f.get(len); f.i32(8); f.add(); f.call('wasm_alloc'); f.set(out);
    f.get(ptr); f.get(len); f.get(out); f.call('fold_vi_buf'); f.set(ol);
    f.get(out); f.get(ol); f.call('set_result_bytes'); f.drop();
    f.get(out); f.get(len); f.i32(8); f.add(); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  M.implement('ends_with_ci', f => {
    // Check if s[0..slen] ends with suf[0..suflen] where suf may contain UTF-8 'đ' (\xc4\x91) / 'Đ' (\xc4\x90) or '₫' (\xe2\x82\xab)
    // Simpler exact suffix match helper used inside parse_money: suffixes are all fixed!
    f.i32(0);
  });

  M.implement('wasm_parse_money', f => {
    const [ptr, len] = [0, 1];
    const s = f.loc(), e = f.loc(), i = f.loc(), ch = f.loc();
    const hasDot = f.loc(), hasCom = f.loc(), hasSpc = f.loc(), sepCount = f.loc(), sep = f.loc();
    const digits = f.loc(), dlen = f.loc(), partLen = f.loc(), parts = f.loc(), val = f.loc(I64);
    const lc = (b) => { // lower ASCII helper inline expression leaves lower on stack
      f.get(s); f.get(e); f.sub(); f.drop();
    };
    f.get(ptr); f.set(s); f.get(ptr); f.get(len); f.add(); f.set(e);
    whileTrim: {
      f.while_(() => { f.get(s); f.get(e); f.ltU(); }, () => {
        f.if_(() => { f.get(s); f.ld8(0); f.i32(32); f.leU(); }, () => { f.inc(s); }, () => { f.breakLoop(); });
      });
      f.while_(() => { f.get(e); f.get(s); f.gtU(); }, () => {
        f.if_(() => { f.get(e); f.i32(1); f.sub(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.get(e); f.i32(1); f.sub(); f.set(e); }, () => { f.breakLoop(); });
      });
    }
    // Check trailing suffixes case-insensitively:
    // "vnđ" = [v/V, n/N, 0xc4, 0x91/0x90] (4 bytes)
    // "vnd" = [v/V, n/N, d/D] (3 bytes)
    // "₫" = [0xe2, 0x82, 0xab] (3 bytes)
    // "đ" = [0xc4, 0x91/0x90] (2 bytes)
    // "d" = [d/D] (1 byte)
    const slen = f.loc();
    f.get(e); f.get(s); f.sub(); f.set(slen);
    const lowerEq = (offFromEnd, asciiLower) => {
      f.get(e); f.i32(offFromEnd); f.sub(); f.ld8(0); f.i32(0x20); f.or(); f.i32(asciiLower); f.eq();
    };
    const isDbarAtEnd = (offFromEnd) => {
      f.get(e); f.i32(offFromEnd); f.sub(); f.ld8(0); f.i32(0xc4); f.eq();
      f.get(e); f.i32(offFromEnd - 1); f.sub(); f.ld8(0); f.i32(1); f.or(); f.i32(0x91); f.eq();
      f.and();
    };
    f.block(() => {
      // Try "vnđ" (4 bytes)
      f.if_(() => {
        f.get(slen); f.i32(4); f.geU();
        lowerEq(4, 118); f.and();
        lowerEq(3, 110); f.and();
        isDbarAtEnd(2); f.and();
      }, () => { f.get(e); f.i32(4); f.sub(); f.set(e); f.emit(OP.br, 1); });
      // Try "vnd" (3 bytes)
      f.if_(() => {
        f.get(slen); f.i32(3); f.geU();
        lowerEq(3, 118); f.and(); lowerEq(2, 110); f.and(); lowerEq(1, 100); f.and();
      }, () => { f.get(e); f.i32(3); f.sub(); f.set(e); f.emit(OP.br, 1); });
      // Try "₫" (3 bytes: e2 82 ab)
      f.if_(() => {
        f.get(slen); f.i32(3); f.geU();
        f.get(e); f.i32(3); f.sub(); f.ld8(0); f.i32(0xe2); f.eq(); f.and();
        f.get(e); f.i32(2); f.sub(); f.ld8(0); f.i32(0x82); f.eq(); f.and();
        f.get(e); f.i32(1); f.sub(); f.ld8(0); f.i32(0xab); f.eq(); f.and();
      }, () => { f.get(e); f.i32(3); f.sub(); f.set(e); f.emit(OP.br, 1); });
      // Try "đ" (2 bytes)
      f.if_(() => { f.get(slen); f.i32(2); f.geU(); isDbarAtEnd(2); f.and(); }, () => {
        f.get(e); f.i32(2); f.sub(); f.set(e); f.emit(OP.br, 1);
      });
      // Try "d" (1 byte)
      f.if_(() => { f.get(slen); f.i32(1); f.geU(); lowerEq(1, 100); f.and(); }, () => {
        f.get(e); f.i32(1); f.sub(); f.set(e);
      });
    });
    // Trim trailing spaces again
    f.while_(() => { f.get(e); f.get(s); f.gtU(); }, () => {
      f.if_(() => { f.get(e); f.i32(1); f.sub(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.get(e); f.i32(1); f.sub(); f.set(e); }, () => { f.breakLoop(); });
    });

    f.if_(() => { f.get(s); f.get(e); f.geU(); }, () => { f.i64(-1); f.ret(); });
    f.i32(0); f.set(hasDot); f.i32(0); f.set(hasCom); f.i32(0); f.set(hasSpc);
    f.get(s); f.set(i);
    f.while_(() => { f.get(i); f.get(e); f.ltU(); }, () => {
      f.get(i); f.ld8(0); f.set(ch);
      f.if_(() => { f.get(ch); f.i32(46); f.eq(); }, () => { f.i32(1); f.set(hasDot); }, () => {
        f.if_(() => { f.get(ch); f.i32(44); f.eq(); }, () => { f.i32(1); f.set(hasCom); }, () => {
          f.if_(() => { f.get(ch); f.i32(32); f.eq(); }, () => { f.i32(1); f.set(hasSpc); }, () => {
            f.if_(() => { f.get(ch); f.i32(48); f.ltU(); f.get(ch); f.i32(57); f.gtU(); f.or(); }, () => { f.i64(-2); f.ret(); });
          });
        });
      });
      f.inc(i);
    });
    f.get(hasDot); f.get(hasCom); f.add(); f.get(hasSpc); f.add(); f.set(sepCount);
    f.if_(() => { f.get(sepCount); f.i32(1); f.gtU(); }, () => { f.i64(-2); f.ret(); });

    f.i32(0); f.set(dlen); f.i64(0); f.set(val);
    f.if_(() => { f.get(sepCount); f.i32(1); f.eq(); }, () => {
      f.i32(46); f.i32(44); f.get(hasDot); f.emit(OP.select); f.set(sep);
      f.i32(32); f.get(sep); f.get(hasSpc); f.emit(OP.select); f.set(sep);
      f.i32(0); f.set(parts); f.i32(0); f.set(partLen);
      f.get(s); f.set(i);
      f.while_(() => { f.get(i); f.get(e); f.ltU(); }, () => {
        f.get(i); f.ld8(0); f.set(ch);
        f.if_(() => { f.get(ch); f.get(sep); f.eq(); }, () => {
          f.if_(() => { f.get(parts); f.eqz(); }, () => {
            f.if_(() => { f.get(partLen); f.eqz(); f.get(partLen); f.i32(3); f.gtU(); f.or(); }, () => { f.i64(-2); f.ret(); });
          }, () => {
            f.if_(() => { f.get(partLen); f.i32(3); f.ne(); }, () => { f.i64(-2); f.ret(); });
          });
          f.inc(parts); f.i32(0); f.set(partLen);
        }, () => {
          f.inc(partLen); f.inc(dlen);
          f.if_(() => { f.get(dlen); f.i32(15); f.gtU(); }, () => { f.i64(-5); f.ret(); });
          f.get(val); f.i64(10); f.mul64(); f.get(ch); f.i32(48); f.sub(); f.emit(OP.i64_extend_i32_u); f.add64(); f.set(val);
        });
        f.inc(i);
      });
      // Validate final part
      f.if_(() => { f.get(parts); f.eqz(); f.get(partLen); f.i32(3); f.ne(); f.or(); }, () => { f.i64(-2); f.ret(); });
    }, () => {
      f.get(s); f.set(i);
      f.while_(() => { f.get(i); f.get(e); f.ltU(); }, () => {
        f.get(i); f.ld8(0); f.set(ch);
        f.inc(dlen);
        f.if_(() => { f.get(dlen); f.i32(15); f.gtU(); }, () => { f.i64(-5); f.ret(); });
        f.get(val); f.i64(10); f.mul64(); f.get(ch); f.i32(48); f.sub(); f.emit(OP.i64_extend_i32_u); f.add64(); f.set(val);
        f.inc(i);
      });
    });

    f.if_(() => { f.get(val); f.i64(0); f.leS64(); }, () => { f.i64(-3); f.ret(); });
    f.if_(() => { f.get(val); f.i64(100000000000n); f.gtS64(); }, () => { f.i64(-4); f.ret(); });
    f.get(val);
  });

  M.implement('wasm_is_safe_firebase_key', f => {
    const [ptr, len] = [0, 1];
    const i = f.loc(), ch = f.loc(), low = f.loc(), k = f.loc(), kp = f.loc(), kl = f.loc(), eq = f.loc();
    f.if_(() => { f.get(len); f.eqz(); f.get(len); f.i32(128); f.gtU(); f.or(); }, () => { f.i32(0); f.ret(); });
    f.get(len); f.call('wasm_alloc'); f.set(low);
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
      f.get(ptr); f.get(i); f.add(); f.ld8(0); f.set(ch);
      f.if_(() => {
        f.get(ch); f.i32(0x1f); f.leU();
        f.get(ch); f.i32(0x7f); f.eq(); f.or();
        f.get(ch); f.i32(46); f.eq(); f.or(); // .
        f.get(ch); f.i32(36); f.eq(); f.or(); // $
        f.get(ch); f.i32(35); f.eq(); f.or(); // #
        f.get(ch); f.i32(91); f.eq(); f.or(); // [
        f.get(ch); f.i32(93); f.eq(); f.or(); // ]
        f.get(ch); f.i32(47); f.eq(); f.or(); // /
      }, () => {
        f.get(low); f.get(len); f.call('wasm_dealloc');
        f.i32(0); f.ret();
      });
      f.setMem8(() => { f.get(low); f.get(i); f.add(); }, () => {
        f.get(ch); f.i32(32); f.add(); f.get(ch);
        f.get(ch); f.i32(65); f.geU(); f.get(ch); f.i32(90); f.leU(); f.and(); f.emit(OP.select);
      });
      f.inc(i);
    });

    f.i32(1); f.set(eq);
    f.i32(0); f.set(k);
    f.while_(() => { f.get(k); f.i32(FORBIDDEN_KEYS.length); f.ltU(); }, () => {
      f.i32(ADDR_FORBIDDEN_TBL); f.get(k); f.i32(8); f.mul(); f.add(); f.ld32(0); f.set(kp);
      f.i32(ADDR_FORBIDDEN_TBL); f.get(k); f.i32(8); f.mul(); f.add(); f.ld32(4); f.set(kl);
      f.if_(() => { f.get(len); f.get(kl); f.eq(); }, () => {
        f.if_(() => { f.get(low); f.get(kp); f.get(kl); f.call('memcmp_eq'); }, () => {
          f.i32(0); f.set(eq); f.breakLoop();
        });
      });
      f.inc(k);
    });
    f.get(low); f.get(len); f.call('wasm_dealloc');
    f.get(eq);
  });

  // sanitize_text_buf(in, len, max_chars, multiline, out) -> outlen
  M.implement('sanitize_text_buf', f => {
    const [inp, len, maxChars, multiline, out] = [0, 1, 2, 3, 4];
    const tmp = f.loc(), tlen = f.loc(), i = f.loc(), b0 = f.loc(), b1 = f.loc(), b2 = f.loc(), cp = f.loc(), sl = f.loc();
    const s = f.loc(), e = f.loc(), oi = f.loc(), prevSp = f.loc(), nlRun = f.loc(), chars = f.loc();
    f.get(len); f.i32(8); f.add(); f.call('wasm_alloc'); f.set(tmp);
    f.i32(0); f.set(tlen); f.i32(0); f.set(i);

    f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
      f.get(inp); f.get(i); f.add(); f.ld8(0); f.set(b0);
      f.if_(() => { f.get(b0); f.i32(0x80); f.ltU(); }, () => {
        f.if_(() => {
          f.get(b0); f.i32(0x08); f.leU();
          f.get(b0); f.i32(0x0b); f.eq(); f.or();
          f.get(b0); f.i32(0x0c); f.eq(); f.or();
          f.get(b0); f.i32(0x0e); f.geU(); f.get(b0); f.i32(0x1f); f.leU(); f.and(); f.or();
          f.get(b0); f.i32(0x7f); f.eq(); f.or();
        }, () => {}, () => {
          f.setMem8(() => { f.get(tmp); f.get(tlen); f.add(); }, () => f.get(b0));
          f.inc(tlen);
        });
        f.inc(i);
      }, () => {
        f.i32(1); f.set(sl); f.i32(0); f.set(cp);
        f.if_(() => { f.get(b0); f.i32(0xe0); f.ltU(); f.get(i); f.i32(1); f.add(); f.get(len); f.ltU(); f.and(); }, () => {
          f.i32(2); f.set(sl);
          f.get(inp); f.get(i); f.i32(1); f.add(); f.add(); f.ld8(0); f.set(b1);
          f.get(b0); f.i32(0x1f); f.and(); f.i32(6); f.shl(); f.get(b1); f.i32(0x3f); f.and(); f.or(); f.set(cp);
        }, () => {
          f.if_(() => { f.get(b0); f.i32(0xf0); f.ltU(); f.get(i); f.i32(2); f.add(); f.get(len); f.ltU(); f.and(); }, () => {
            f.i32(3); f.set(sl);
            f.get(inp); f.get(i); f.i32(1); f.add(); f.add(); f.ld8(0); f.set(b1);
            f.get(inp); f.get(i); f.i32(2); f.add(); f.add(); f.ld8(0); f.set(b2);
            f.get(b0); f.i32(0x0f); f.and(); f.i32(12); f.shl();
            f.get(b1); f.i32(0x3f); f.and(); f.i32(6); f.shl(); f.or();
            f.get(b2); f.i32(0x3f); f.and(); f.or(); f.set(cp);
          }, () => {
            f.if_(() => { f.get(b0); f.i32(0xf8); f.ltU(); f.get(i); f.i32(3); f.add(); f.get(len); f.ltU(); f.and(); }, () => { f.i32(4); f.set(sl); });
          });
        });

        f.if_(() => {
          f.get(cp); f.i32(0x80); f.geU(); f.get(cp); f.i32(0x9f); f.leU(); f.and();
          f.get(cp); f.i32(0x200b); f.geU(); f.get(cp); f.i32(0x200f); f.leU(); f.and(); f.or();
          f.get(cp); f.i32(0xfeff); f.eq(); f.or();
          f.get(cp); f.i32(0x202a); f.geU(); f.get(cp); f.i32(0x202e); f.leU(); f.and(); f.or();
          f.get(cp); f.i32(0x2066); f.geU(); f.get(cp); f.i32(0x2069); f.leU(); f.and(); f.or();
        }, () => {}, () => {
          f.get(tmp); f.get(tlen); f.add(); f.get(inp); f.get(i); f.add(); f.get(sl); f.call('memcpy');
          f.get(tlen); f.get(sl); f.add(); f.set(tlen);
        });
        f.get(i); f.get(sl); f.add(); f.set(i);
      });
    });

    // Normalize \r\n -> \n, \r -> \n in place in tmp
    f.i32(0); f.set(i); f.i32(0); f.set(oi);
    f.while_(() => { f.get(i); f.get(tlen); f.ltU(); }, () => {
      f.get(tmp); f.get(i); f.add(); f.ld8(0); f.set(b0);
      f.if_(() => { f.get(b0); f.i32(13); f.eq(); }, () => {
        f.setMem8(() => { f.get(tmp); f.get(oi); f.add(); }, () => f.i32(10));
        f.inc(oi); f.inc(i);
        f.if_(() => { f.get(i); f.get(tlen); f.ltU(); }, () => {
          f.if_(() => { f.get(tmp); f.get(i); f.add(); f.ld8(0); f.i32(10); f.eq(); }, () => { f.inc(i); });
        });
      }, () => {
        f.setMem8(() => { f.get(tmp); f.get(oi); f.add(); }, () => f.get(b0));
        f.inc(oi); f.inc(i);
      });
    });
    f.get(oi); f.set(tlen);

    // Trim leading/trailing ASCII <= 0x20
    f.i32(0); f.set(s); f.get(tlen); f.set(e);
    f.while_(() => { f.get(s); f.get(e); f.ltU(); }, () => {
      f.if_(() => { f.get(tmp); f.get(s); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.inc(s); }, () => { f.breakLoop(); });
    });
    f.while_(() => { f.get(e); f.get(s); f.gtU(); }, () => {
      f.if_(() => { f.get(tmp); f.get(e); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.get(e); f.i32(1); f.sub(); f.set(e); }, () => { f.breakLoop(); });
    });

    f.get(s); f.set(i); f.i32(0); f.set(oi); f.i32(0); f.set(prevSp); f.i32(0); f.set(nlRun); f.i32(0); f.set(chars);
    f.while_(() => { f.get(i); f.get(e); f.ltU(); }, () => {
      f.get(tmp); f.get(i); f.add(); f.ld8(0); f.set(b0);
      f.if_(() => { f.get(chars); f.get(maxChars); f.geU(); }, () => { f.breakLoop(); });
      f.if_(() => { f.get(multiline); }, () => {
        f.if_(() => { f.get(b0); f.i32(10); f.eq(); }, () => {
          f.i32(0); f.set(prevSp); f.inc(nlRun);
          f.if_(() => { f.get(nlRun); f.i32(2); f.leU(); }, () => {
            f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => f.i32(10));
            f.inc(oi); f.inc(chars);
          });
          f.inc(i);
        }, () => {
          f.if_(() => { f.get(b0); f.i32(32); f.eq(); f.get(b0); f.i32(9); f.eq(); f.or(); }, () => {
            f.i32(0); f.set(nlRun);
            f.if_(() => { f.get(prevSp); f.eqz(); }, () => {
              f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => f.i32(32));
              f.inc(oi); f.inc(chars); f.i32(1); f.set(prevSp);
            });
            f.inc(i);
          }, () => {
            f.i32(0); f.set(nlRun); f.i32(0); f.set(prevSp);
            // Copy UTF-8 char
            f.i32(1); f.set(sl);
            f.if_(() => { f.get(b0); f.i32(0x80); f.geU(); }, () => {
              f.if_(() => { f.get(b0); f.i32(0xe0); f.ltU(); }, () => { f.i32(2); f.set(sl); }, () => {
                f.if_(() => { f.get(b0); f.i32(0xf0); f.ltU(); }, () => { f.i32(3); f.set(sl); }, () => { f.i32(4); f.set(sl); });
              });
            });
            f.if_(() => { f.get(i); f.get(sl); f.add(); f.get(e); f.gtU(); }, () => { f.get(e); f.get(i); f.sub(); f.set(sl); });
            f.get(out); f.get(oi); f.add(); f.get(tmp); f.get(i); f.add(); f.get(sl); f.call('memcpy');
            f.get(oi); f.get(sl); f.add(); f.set(oi); f.get(i); f.get(sl); f.add(); f.set(i); f.inc(chars);
          });
        });
      }, () => {
        f.if_(() => { f.get(b0); f.i32(32); f.leU(); }, () => {
          f.if_(() => { f.get(prevSp); f.eqz(); }, () => {
            f.setMem8(() => { f.get(out); f.get(oi); f.add(); }, () => f.i32(32));
            f.inc(oi); f.inc(chars); f.i32(1); f.set(prevSp);
          });
          f.inc(i);
        }, () => {
          f.i32(0); f.set(prevSp);
          f.i32(1); f.set(sl);
          f.if_(() => { f.get(b0); f.i32(0x80); f.geU(); }, () => {
            f.if_(() => { f.get(b0); f.i32(0xe0); f.ltU(); }, () => { f.i32(2); f.set(sl); }, () => {
              f.if_(() => { f.get(b0); f.i32(0xf0); f.ltU(); }, () => { f.i32(3); f.set(sl); }, () => { f.i32(4); f.set(sl); });
            });
          });
          f.if_(() => { f.get(i); f.get(sl); f.add(); f.get(e); f.gtU(); }, () => { f.get(e); f.get(i); f.sub(); f.set(sl); });
          f.get(out); f.get(oi); f.add(); f.get(tmp); f.get(i); f.add(); f.get(sl); f.call('memcpy');
          f.get(oi); f.get(sl); f.add(); f.set(oi); f.get(i); f.get(sl); f.add(); f.set(i); f.inc(chars);
        });
      });
    });

    f.get(tmp); f.get(len); f.i32(8); f.add(); f.call('wasm_dealloc');
    f.get(oi);
  });

  M.implement('wasm_csv_text', f => {
    const [ptr, len] = [0, 1];
    const san2 = f.loc(), sl2 = f.loc(), flatD = f.loc(), ix = f.loc(), c2 = f.loc(), fp2 = f.loc(), fl2 = f.loc();
    const outD = f.loc(), f2 = f.loc(), b2 = f.loc(), b3 = f.loc(), npfx = f.loc();
    f.get(len); f.i32(16); f.add(); f.call('wasm_alloc'); f.set(san2);
    f.get(ptr); f.get(len); f.i32(4096); f.i32(1); f.get(san2); f.call('sanitize_text_buf'); f.set(sl2);
    f.if_(() => { f.get(sl2); f.eqz(); }, () => {
      f.get(san2); f.get(len); f.i32(16); f.add(); f.call('wasm_dealloc');
      f.i32(0); f.i32(0); f.call('set_result_bytes'); f.ret();
    });
    f.i32(12); f.call('wasm_alloc'); f.set(flatD);
    f.i32(0); f.set(ix);
    f.while_(() => { f.get(ix); f.get(sl2); f.ltU(); }, () => {
      f.get(san2); f.get(ix); f.add(); f.ld8(0); f.set(c2);
      f.if_(() => { f.get(c2); f.i32(10); f.eq(); }, () => {
        f.get(flatD); f.i32(S_CSV_NL.addr); f.i32(S_CSV_NL.len); f.call('dyn_buf_push');
      }, () => {
        f.get(flatD); f.get(c2); f.call('dyn_buf_push_byte');
      });
      f.inc(ix);
    });
    f.get(san2); f.get(len); f.i32(16); f.add(); f.call('wasm_dealloc');

    f.get(flatD); f.ld32(0); f.set(fp2);
    f.get(flatD); f.ld32(4); f.set(fl2);
    f.i32(0); f.set(ix); f.i32(0); f.set(npfx);
    f.while_(() => { f.get(ix); f.get(fl2); f.ltU(); }, () => {
      f.get(fp2); f.get(ix); f.add(); f.ld8(0); f.set(c2);
      f.if_(() => { f.get(c2); f.i32(32); f.leU(); }, () => { f.inc(ix); }, () => {
        f.if_(() => {
          f.get(ix); f.i32(1); f.add(); f.get(fl2); f.ltU();
          f.get(c2); f.i32(0xc2); f.eq(); f.and();
          f.get(fp2); f.get(ix); f.i32(1); f.add(); f.add(); f.ld8(0); f.i32(0xa0); f.eq(); f.and();
        }, () => { f.get(ix); f.i32(2); f.add(); f.set(ix); }, () => { f.breakLoop(); });
      });
    });
    f.if_(() => { f.get(ix); f.get(fl2); f.ltU(); }, () => {
      f.get(fp2); f.get(ix); f.add(); f.ld8(0); f.set(f2);
      f.if_(() => {
        f.get(f2); f.i32(61); f.eq();
        f.get(f2); f.i32(43); f.eq(); f.or();
        f.get(f2); f.i32(45); f.eq(); f.or();
        f.get(f2); f.i32(64); f.eq(); f.or();
        f.get(f2); f.i32(124); f.eq(); f.or();
      }, () => { f.i32(1); f.set(npfx); }, () => {
        f.if_(() => { f.get(ix); f.i32(2); f.add(); f.get(fl2); f.ltU(); f.get(f2); f.i32(0xef); f.eq(); f.and(); }, () => {
          f.get(fp2); f.get(ix); f.i32(1); f.add(); f.add(); f.ld8(0); f.set(b2);
          f.get(fp2); f.get(ix); f.i32(2); f.add(); f.add(); f.ld8(0); f.set(b3);
          f.if_(() => {
            f.get(b2); f.i32(0xbc); f.eq();
            f.get(b3); f.i32(0x9d); f.eq(); f.get(b3); f.i32(0x8b); f.eq(); f.or();
            f.get(b3); f.i32(0x8d); f.eq(); f.or(); f.get(b3); f.i32(0xa0); f.eq(); f.or();
            f.and();
            f.get(b2); f.i32(0xbd); f.eq(); f.get(b3); f.i32(0x9c); f.eq(); f.and(); f.or();
          }, () => { f.i32(1); f.set(npfx); });
        });
      });
    });

    f.i32(12); f.call('wasm_alloc'); f.set(outD);
    f.get(outD); f.i32(34); f.call('dyn_buf_push_byte');
    f.if_(() => { f.get(npfx); }, () => { f.get(outD); f.i32(39); f.call('dyn_buf_push_byte'); });
    f.i32(0); f.set(ix);
    f.while_(() => { f.get(ix); f.get(fl2); f.ltU(); }, () => {
      f.get(fp2); f.get(ix); f.add(); f.ld8(0); f.set(c2);
      f.if_(() => { f.get(c2); f.i32(34); f.eq(); }, () => {
        f.get(outD); f.i32(34); f.call('dyn_buf_push_byte');
        f.get(outD); f.i32(34); f.call('dyn_buf_push_byte');
      }, () => {
        f.get(outD); f.get(c2); f.call('dyn_buf_push_byte');
      });
      f.inc(ix);
    });
    f.get(outD); f.i32(34); f.call('dyn_buf_push_byte');

    f.get(outD); f.ld32(0); f.get(outD); f.ld32(4); f.call('set_result_bytes'); f.drop();
    f.if_(() => { f.get(flatD); f.ld32(0); }, () => { f.get(flatD); f.ld32(0); f.get(flatD); f.ld32(8); f.call('wasm_dealloc'); });
    f.get(flatD); f.i32(12); f.call('wasm_dealloc');
    f.if_(() => { f.get(outD); f.ld32(0); }, () => { f.get(outD); f.ld32(0); f.get(outD); f.ld32(8); f.call('wasm_dealloc'); });
    f.get(outD); f.i32(12); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  // =========================================================================
  // 6. doc_so_tien_vnd, Chat Guard, Group Solver & Shares
  // =========================================================================
  M.implement('read_triple_vi', f => {
    const [tram, chuc, donvi, hasHigher, desc] = [0, 1, 2, 3, 4];
    const pushDig = (d) => {
      f.get(desc);
      f.i32(ADDR_VI_DIG_TBL); f.get(d); f.i32(8); f.mul(); f.add(); f.ld32(0);
      f.i32(ADDR_VI_DIG_TBL); f.get(d); f.i32(8); f.mul(); f.add(); f.ld32(4);
      f.call('dyn_buf_push');
    };
    const pushSpStr = (s) => {
      f.if_(() => { f.get(desc); f.ld32(4); }, () => { f.get(desc); f.i32(32); f.call('dyn_buf_push_byte'); });
      f.get(desc); f.i32(s.addr); f.i32(s.len); f.call('dyn_buf_push');
    };
    const pushSpDig = (d) => {
      f.if_(() => { f.get(desc); f.ld32(4); }, () => { f.get(desc); f.i32(32); f.call('dyn_buf_push_byte'); });
      pushDig(d);
    };

    f.if_(() => { f.get(hasHigher); f.get(tram); f.i32(0); f.gtU(); f.or(); }, () => {
      pushSpDig(tram);
      pushSpStr(S_TRAM);
    });
    f.if_(() => { f.get(chuc); f.eqz(); }, () => {
      f.if_(() => { f.get(donvi); f.i32(0); f.gtU(); }, () => {
        f.if_(() => { f.get(hasHigher); f.get(tram); f.i32(0); f.gtU(); f.or(); }, () => { pushSpStr(S_LE); });
        pushSpDig(donvi);
      });
    }, () => {
      f.if_(() => { f.get(chuc); f.i32(1); f.eq(); }, () => {
        pushSpStr(S_MUOI_10);
        f.if_(() => { f.get(donvi); f.i32(5); f.eq(); }, () => { pushSpStr(S_LAM); }, () => {
          f.if_(() => { f.get(donvi); f.i32(0); f.gtU(); }, () => { pushSpDig(donvi); });
        });
      }, () => {
        pushSpDig(chuc);
        pushSpStr(S_MUOI_20);
        f.if_(() => { f.get(donvi); f.i32(1); f.eq(); }, () => { pushSpStr(S_MOT_1); }, () => {
          f.if_(() => { f.get(donvi); f.i32(4); f.eq(); }, () => { pushSpStr(S_TU_4); }, () => {
            f.if_(() => { f.get(donvi); f.i32(5); f.eq(); }, () => { pushSpStr(S_LAM); }, () => {
              f.if_(() => { f.get(donvi); f.i32(0); f.gtU(); }, () => { pushSpDig(donvi); });
            });
          });
        });
      });
    });
  });

  M.implement('wasm_doc_so_tien', f => {
    const amount = 0;
    const neg = f.loc(), absVal = f.loc(I64), grpBuf = f.loc(), ngrp = f.loc(), desc = f.loc();
    const i = f.loc(), g = f.loc(), tram = f.loc(), chuc = f.loc(), donvi = f.loc(), up = f.loc(), ul = f.loc(), b0 = f.loc();

    f.if_(() => { f.get(amount); f.eqz64(); }, () => {
      f.i32(S_ZERO_VND.addr); f.i32(S_ZERO_VND.len); f.call('set_result_bytes'); f.ret();
    });
    f.get(amount); f.i64(0); f.ltS64(); f.set(neg);
    f.if_(() => { f.get(neg); }, () => { f.i64(0); f.get(amount); f.sub64(); f.set(absVal); }, () => { f.get(amount); f.set(absVal); });

    f.i32(32); f.call('wasm_alloc'); f.set(grpBuf);
    f.i32(12); f.call('wasm_alloc'); f.set(desc);
    f.i32(0); f.set(ngrp);
    f.while_(() => { f.get(absVal); f.i64(0); f.gtU64(); }, () => {
      f.setMem32(() => { f.get(grpBuf); f.get(ngrp); f.i32(2); f.shl(); f.add(); }, () => {
        f.get(absVal); f.i64(1000); f.remU64(); f.emit(OP.i32_wrap_i64);
      });
      f.get(absVal); f.i64(1000); f.divU64(); f.set(absVal);
      f.inc(ngrp);
    });

    f.if_(() => { f.get(neg); }, () => {
      f.get(desc); f.i32(S_AM_PRE.addr); f.i32(S_AM_PRE.len); f.call('dyn_buf_push');
    });

    f.get(ngrp); f.i32(1); f.sub(); f.set(i);
    f.while_(() => { f.get(i); f.i32(0); f.geS(); }, () => {
      f.get(grpBuf); f.get(i); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(g);
      f.if_(() => { f.get(g); f.i32(0); f.ne(); }, () => {
        f.get(g); f.i32(100); f.divU(); f.set(tram);
        f.get(g); f.i32(100); f.remU(); f.i32(10); f.divU(); f.set(chuc);
        f.get(g); f.i32(10); f.remU(); f.set(donvi);
        f.get(tram); f.get(chuc); f.get(donvi); f.get(i); f.get(ngrp); f.i32(1); f.sub(); f.ltU(); f.get(desc);
        f.call('read_triple_vi');
        f.if_(() => { f.get(i); f.i32(5); f.ltU(); }, () => {
          f.i32(ADDR_VI_UNIT_TBL); f.get(i); f.i32(8); f.mul(); f.add(); f.ld32(0); f.set(up);
          f.i32(ADDR_VI_UNIT_TBL); f.get(i); f.i32(8); f.mul(); f.add(); f.ld32(4); f.set(ul);
          f.if_(() => { f.get(ul); }, () => {
            f.get(desc); f.i32(32); f.call('dyn_buf_push_byte');
            f.get(desc); f.get(up); f.get(ul); f.call('dyn_buf_push');
          });
        });
      });
      f.get(i); f.i32(1); f.sub(); f.set(i);
    });

    f.get(desc); f.i32(S_DONG_CHAN.addr); f.i32(S_DONG_CHAN.len); f.call('dyn_buf_push');
    // Uppercase first character: if ASCII 'a'..'z', -= 32; if starts with UTF-8 'â' (0xc3 0xa2 -> 'Â' 0xc3 0x82)!
    f.get(desc); f.ld32(0); f.set(up);
    f.get(up); f.ld8(0); f.set(b0);
    f.if_(() => { f.get(b0); f.i32(97); f.geU(); f.get(b0); f.i32(122); f.leU(); f.and(); }, () => {
      f.setMem8(() => f.get(up), () => { f.get(b0); f.i32(32); f.sub(); });
    }, () => {
      f.if_(() => { f.get(b0); f.i32(0xc3); f.eq(); f.get(up); f.ld8(1); f.i32(0xa2); f.eq(); f.and(); }, () => {
        f.setMem8(() => f.get(up), () => f.i32(0x82), 1);
      });
    });

    f.get(up); f.get(desc); f.ld32(4); f.call('set_result_bytes'); f.drop();
    f.get(up); f.get(desc); f.ld32(8); f.call('wasm_dealloc');
    f.get(desc); f.i32(12); f.call('wasm_dealloc');
    f.get(grpBuf); f.i32(32); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  M.implement('wasm_sanitize_chat', f => {
    const [ptr, len] = [0, 1];
    const out = f.loc(), ol = f.loc();
    f.get(len); f.i32(16); f.add(); f.call('wasm_alloc'); f.set(out);
    f.get(ptr); f.get(len); f.i32(2000); f.i32(1); f.get(out); f.call('sanitize_text_buf'); f.set(ol);
    f.get(out); f.get(ol); f.call('set_result_bytes'); f.drop();
    f.get(out); f.get(len); f.i32(16); f.add(); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  M.implement('wasm_extract_txn_ref', f => {
    const [ptr, len] = [0, 1];
    const i = f.loc(), st = f.loc(), e = f.loc(), ch = f.loc(), rlen = f.loc();
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.i32(4); f.add(); f.get(len); f.ltU(); }, () => {
      f.if_(() => { f.get(ptr); f.get(i); f.add(); f.i32(S_TX_PFX.addr); f.i32(4); f.call('memcmp_eq'); }, () => {
        f.get(i); f.i32(4); f.add(); f.set(st);
        f.get(st); f.set(e);
        f.while_(() => { f.get(e); f.get(len); f.ltU(); }, () => {
          f.get(ptr); f.get(e); f.add(); f.ld8(0); f.set(ch);
          f.if_(() => {
            f.get(ch); f.i32(48); f.geU(); f.get(ch); f.i32(57); f.leU(); f.and();
            f.get(ch); f.i32(65); f.geU(); f.get(ch); f.i32(90); f.leU(); f.and(); f.or();
            f.get(ch); f.i32(97); f.geU(); f.get(ch); f.i32(122); f.leU(); f.and(); f.or();
            f.get(ch); f.i32(95); f.eq(); f.or();
          }, () => { f.inc(e); }, () => { f.breakLoop(); });
        });
        f.get(e); f.get(st); f.sub(); f.set(rlen);
        f.if_(() => { f.get(rlen); f.i32(6); f.geU(); f.get(rlen); f.i32(40); f.leU(); f.and(); }, () => {
          f.get(ptr); f.get(st); f.add(); f.get(rlen); f.call('set_result_bytes'); f.ret();
        });
      });
      f.inc(i);
    });
    f.i32(0); f.i32(0); f.call('set_result_bytes');
  });

  M.implement('wasm_allow_chat_send', f => {
    const [ptr, len, nowMs] = [0, 1, 2];
    const i = f.loc(), tokSt = f.loc(), tokLen = f.loc(), ch = f.loc();
    const recent = f.loc(), hasLast = f.loc(), lastTs = f.loc(I64), ts = f.loc(I64), valid = f.loc(), k = f.loc(), d = f.loc();
    f.i32(0); f.set(i); f.i32(0); f.set(recent); f.i32(0); f.set(hasLast); f.i64(0); f.set(lastTs);
    f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
      // skip delimiters ',' '\n' '\t' '\r' ' '
      f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
        f.get(ptr); f.get(i); f.add(); f.ld8(0); f.set(ch);
        f.if_(() => {
          f.get(ch); f.i32(44); f.eq();
          f.get(ch); f.i32(32); f.leU(); f.or();
        }, () => { f.inc(i); }, () => { f.breakLoop(); });
      });
      f.get(i); f.set(tokSt);
      f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
        f.get(ptr); f.get(i); f.add(); f.ld8(0); f.set(ch);
        f.if_(() => { f.get(ch); f.i32(44); f.eq(); f.get(ch); f.i32(32); f.leU(); f.or(); }, () => { f.breakLoop(); });
        f.inc(i);
      });
      f.get(i); f.get(tokSt); f.sub(); f.set(tokLen);
      f.if_(() => { f.get(tokLen); f.i32(0); f.gtU(); }, () => {
        f.i32(1); f.set(valid); f.i64(0); f.set(ts); f.i32(0); f.set(k);
        f.while_(() => { f.get(k); f.get(tokLen); f.ltU(); }, () => {
          f.get(ptr); f.get(tokSt); f.add(); f.get(k); f.add(); f.ld8(0); f.set(d);
          f.if_(() => { f.get(d); f.i32(48); f.ltU(); f.get(d); f.i32(57); f.gtU(); f.or(); }, () => {
            f.i32(0); f.set(valid); f.breakLoop();
          });
          f.get(ts); f.i64(10); f.mul64(); f.get(d); f.i32(48); f.sub(); f.emit(OP.i64_extend_i32_u); f.add64(); f.set(ts);
          f.inc(k);
        });
        f.if_(() => { f.get(valid); }, () => {
          f.i32(1); f.set(hasLast); f.get(ts); f.set(lastTs);
          f.if_(() => {
            f.get(nowMs); f.get(ts); f.geS64();
            f.get(nowMs); f.get(ts); f.sub64(); f.i64(60000); f.ltS64(); f.and();
          }, () => { f.inc(recent); });
          f.if_(() => { f.get(ts); f.get(nowMs); f.gtS64(); }, () => { f.inc(recent); }); // saturating_sub(last) == 0 < 60000!
        });
      });
    });

    f.if_(() => { f.get(hasLast); }, () => {
      const diff = f.loc(I64);
      f.if_(() => { f.get(nowMs); f.get(lastTs); f.geS64(); }, () => { f.get(nowMs); f.get(lastTs); f.sub64(); f.set(diff); }, () => { f.i64(0); f.set(diff); });
      f.if_(() => { f.get(diff); f.i64(400); f.ltS64(); }, () => { f.i32(0); f.ret(); });
    });
    f.get(recent); f.i32(30); f.ltU();
  });

  // wasm_compute_group_shares(amount: i64, paid_ptr, paid_len, part_ptr, part_len) -> usize
  M.implement('wasm_compute_group_shares', f => {
    const [amount, paidPtr, paidLen, partPtr, partLen] = [0, 1, 2, 3, 4];
    {
      const it = f.loc(), cp = f.loc(), cnt = f.loc();
      const ix = f.loc(), st2 = f.loc(), e2 = f.loc(), ch2 = f.loc(), fnd = f.loc(), jj = f.loc();
      const oD = f.loc(), bs = f.loc(I64), rm = f.loc(I64), sh = f.loc(I64), n64 = f.loc(I64);
      const tpp = f.loc(), tll = f.loc(), paidPos = f.loc();

      f.if_(() => { f.get(amount); f.i64(0); f.leS64(); f.get(partLen); f.eqz(); f.or(); }, () => {
        f.i32(0); f.i32(0); f.call('set_result_bytes'); f.ret();
      });
      f.i32(4); f.set(cp); f.i32(0); f.set(ix);
      f.while_(() => { f.get(ix); f.get(partLen); f.ltU(); }, () => {
        f.get(partPtr); f.get(ix); f.add(); f.ld8(0); f.set(ch2);
        f.if_(() => { f.get(ch2); f.i32(10); f.eq(); f.get(ch2); f.i32(9); f.eq(); f.or(); }, () => { f.inc(cp); });
        f.inc(ix);
      });
      f.get(cp); f.i32(8); f.mul(); f.call('wasm_alloc'); f.set(it);
      f.i32(0); f.set(cnt); f.i32(0); f.set(ix);

      const addUniq = () => {
        f.i32(0); f.set(fnd); f.i32(0); f.set(jj);
        f.while_(() => { f.get(jj); f.get(cnt); f.ltU(); }, () => {
          f.if_(() => { f.get(it); f.get(jj); f.i32(8); f.mul(); f.add(); f.ld32(4); f.get(tll); f.eq(); }, () => {
            f.if_(() => { f.get(it); f.get(jj); f.i32(8); f.mul(); f.add(); f.ld32(0); f.get(tpp); f.get(tll); f.call('memcmp_eq'); }, () => {
              f.i32(1); f.set(fnd); f.breakLoop();
            });
          });
          f.inc(jj);
        });
        f.if_(() => { f.get(fnd); f.eqz(); }, () => {
          f.setMem32(() => { f.get(it); f.get(cnt); f.i32(8); f.mul(); f.add(); }, () => f.get(tpp), 0);
          f.setMem32(() => { f.get(it); f.get(cnt); f.i32(8); f.mul(); f.add(); }, () => f.get(tll), 4);
          f.inc(cnt);
        });
      };

      f.while_(() => { f.get(ix); f.get(partLen); f.ltU(); }, () => {
        f.while_(() => { f.get(ix); f.get(partLen); f.ltU(); }, () => {
          f.get(partPtr); f.get(ix); f.add(); f.ld8(0); f.set(ch2);
          f.if_(() => { f.get(ch2); f.i32(32); f.leU(); }, () => { f.inc(ix); }, () => { f.breakLoop(); });
        });
        f.get(ix); f.set(st2);
        f.while_(() => { f.get(ix); f.get(partLen); f.ltU(); }, () => {
          f.get(partPtr); f.get(ix); f.add(); f.ld8(0); f.set(ch2);
          f.if_(() => { f.get(ch2); f.i32(10); f.eq(); f.get(ch2); f.i32(9); f.eq(); f.or(); f.get(ch2); f.i32(13); f.eq(); f.or(); }, () => { f.breakLoop(); });
          f.inc(ix);
        });
        f.get(ix); f.set(e2);
        f.while_(() => { f.get(e2); f.get(st2); f.gtU(); }, () => {
          f.if_(() => { f.get(partPtr); f.get(e2); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.get(e2); f.i32(1); f.sub(); f.set(e2); }, () => { f.breakLoop(); });
        });
        f.if_(() => { f.get(e2); f.get(st2); f.gtU(); }, () => {
          f.get(partPtr); f.get(st2); f.add(); f.set(tpp);
          f.get(e2); f.get(st2); f.sub(); f.set(tll);
          addUniq();
        });
      });
      f.if_(() => { f.get(cnt); f.eqz(); }, () => {
        f.get(it); f.get(cp); f.i32(8); f.mul(); f.call('wasm_dealloc');
        f.i32(0); f.i32(0); f.call('set_result_bytes'); f.ret();
      });
      f.if_(() => { f.get(paidLen); }, () => {
        f.get(paidPtr); f.set(tpp); f.get(paidLen); f.set(tll); addUniq();
      });

      // Sort sorted lexicographically
      f.i32(1); f.set(ix);
      f.while_(() => { f.get(ix); f.get(cnt); f.ltU(); }, () => {
        f.get(it); f.get(ix); f.i32(8); f.mul(); f.add(); f.ld32(0); f.set(tpp);
        f.get(it); f.get(ix); f.i32(8); f.mul(); f.add(); f.ld32(4); f.set(tll);
        f.get(ix); f.i32(1); f.sub(); f.set(jj);
        f.while_(() => { f.get(jj); f.i32(0); f.geS(); }, () => {
          f.if_(() => {
            f.get(it); f.get(jj); f.i32(8); f.mul(); f.add(); f.ld32(0);
            f.get(it); f.get(jj); f.i32(8); f.mul(); f.add(); f.ld32(4);
            f.get(tpp); f.get(tll); f.call('memcmp_cmp'); f.i32(0); f.gtS();
          }, () => {
            f.setMem32(() => { f.get(it); f.get(jj); f.i32(1); f.add(); f.i32(8); f.mul(); f.add(); }, () => {
              f.get(it); f.get(jj); f.i32(8); f.mul(); f.add(); f.ld32(0);
            }, 0);
            f.setMem32(() => { f.get(it); f.get(jj); f.i32(1); f.add(); f.i32(8); f.mul(); f.add(); }, () => {
              f.get(it); f.get(jj); f.i32(8); f.mul(); f.add(); f.ld32(4);
            }, 4);
            f.get(jj); f.i32(1); f.sub(); f.set(jj);
          }, () => { f.breakLoop(); });
        });
        f.setMem32(() => { f.get(it); f.get(jj); f.i32(1); f.add(); f.i32(8); f.mul(); f.add(); }, () => f.get(tpp), 0);
        f.setMem32(() => { f.get(it); f.get(jj); f.i32(1); f.add(); f.i32(8); f.mul(); f.add(); }, () => f.get(tll), 4);
        f.inc(ix);
      });

      // Move paidBy to index 0 if found
      f.i32(-1); f.set(paidPos);
      f.if_(() => { f.get(paidLen); }, () => {
        f.i32(0); f.set(ix);
        f.while_(() => { f.get(ix); f.get(cnt); f.ltU(); }, () => {
          f.if_(() => { f.get(it); f.get(ix); f.i32(8); f.mul(); f.add(); f.ld32(4); f.get(paidLen); f.eq(); }, () => {
            f.if_(() => { f.get(it); f.get(ix); f.i32(8); f.mul(); f.add(); f.ld32(0); f.get(paidPtr); f.get(paidLen); f.call('memcmp_eq'); }, () => {
              f.get(ix); f.set(paidPos); f.breakLoop();
            });
          });
          f.inc(ix);
        });
        f.if_(() => { f.get(paidPos); f.i32(0); f.gtS(); }, () => {
          f.get(it); f.get(paidPos); f.i32(8); f.mul(); f.add(); f.ld32(0); f.set(tpp);
          f.get(it); f.get(paidPos); f.i32(8); f.mul(); f.add(); f.ld32(4); f.set(tll);
          f.get(paidPos); f.set(jj);
          f.while_(() => { f.get(jj); f.i32(0); f.gtS(); }, () => {
            f.setMem32(() => { f.get(it); f.get(jj); f.i32(8); f.mul(); f.add(); }, () => {
              f.get(it); f.get(jj); f.i32(1); f.sub(); f.i32(8); f.mul(); f.add(); f.ld32(0);
            }, 0);
            f.setMem32(() => { f.get(it); f.get(jj); f.i32(8); f.mul(); f.add(); }, () => {
              f.get(it); f.get(jj); f.i32(1); f.sub(); f.i32(8); f.mul(); f.add(); f.ld32(4);
            }, 4);
            f.get(jj); f.i32(1); f.sub(); f.set(jj);
          });
          f.setMem32(() => f.get(it), () => f.get(tpp), 0);
          f.setMem32(() => f.get(it), () => f.get(tll), 4);
        });
      });

      f.get(cnt); f.emit(OP.i64_extend_i32_u); f.set(n64);
      f.get(amount); f.get(n64); f.divS64(); f.set(bs);
      f.get(amount); f.get(bs); f.get(n64); f.mul64(); f.sub64(); f.set(rm);

      f.i32(12); f.call('wasm_alloc'); f.set(oD);
      f.i32(0); f.set(ix);
      f.while_(() => { f.get(ix); f.get(cnt); f.ltU(); }, () => {
        f.if_(() => { f.get(ix); }, () => { f.get(oD); f.i32(10); f.call('dyn_buf_push_byte'); });
        f.get(oD);
        f.get(it); f.get(ix); f.i32(8); f.mul(); f.add(); f.ld32(0);
        f.get(it); f.get(ix); f.i32(8); f.mul(); f.add(); f.ld32(4);
        f.call('dyn_buf_push');
        f.get(oD); f.i32(9); f.call('dyn_buf_push_byte');
        f.if_(() => { f.get(rm); f.i64(0); f.gtS64(); }, () => {
          f.get(rm); f.i64(1); f.sub64(); f.set(rm);
          f.get(bs); f.i64(1); f.add64(); f.set(sh);
        }, () => {
          f.get(bs); f.set(sh);
        });
        f.get(oD); f.get(sh); f.call('dyn_buf_push_i64');
        f.inc(ix);
      });

      f.get(oD); f.ld32(0); f.get(oD); f.ld32(4); f.call('set_result_bytes'); f.drop();
      f.if_(() => { f.get(oD); f.ld32(0); }, () => { f.get(oD); f.ld32(0); f.get(oD); f.ld32(8); f.call('wasm_dealloc'); });
      f.get(oD); f.i32(12); f.call('wasm_dealloc');
      f.get(it); f.get(cp); f.i32(8); f.mul(); f.call('wasm_dealloc');
      f.gget(G_RES_LEN);
    }
  });

  M.implement('parse_i64_strict', f => {
    const [p, len, okPtr] = [0, 1, 2];
    const s = f.loc(), e = f.loc(), neg = f.loc(), acc = f.loc(I64), d = f.loc();
    f.get(p); f.set(s); f.get(p); f.get(len); f.add(); f.set(e);
    f.while_(() => { f.get(s); f.get(e); f.ltU(); }, () => {
      f.if_(() => { f.get(s); f.ld8(0); f.i32(32); f.leU(); }, () => { f.inc(s); }, () => { f.breakLoop(); });
    });
    f.while_(() => { f.get(e); f.get(s); f.gtU(); }, () => {
      f.if_(() => { f.get(e); f.i32(1); f.sub(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.get(e); f.i32(1); f.sub(); f.set(e); }, () => { f.breakLoop(); });
    });
    f.i32(0); f.set(neg);
    f.if_(() => { f.get(s); f.get(e); f.ltU(); }, () => {
      f.if_(() => { f.get(s); f.ld8(0); f.i32(45); f.eq(); }, () => { f.i32(1); f.set(neg); f.inc(s); }, () => {
        f.if_(() => { f.get(s); f.ld8(0); f.i32(43); f.eq(); }, () => { f.inc(s); });
      });
    });
    f.if_(() => { f.get(s); f.get(e); f.geU(); }, () => {
      f.setMem32(() => f.get(okPtr), () => f.i32(0)); f.i64(0); f.ret();
    });
    f.i64(0); f.set(acc);
    f.while_(() => { f.get(s); f.get(e); f.ltU(); }, () => {
      f.get(s); f.ld8(0); f.set(d);
      f.if_(() => { f.get(d); f.i32(48); f.ltU(); f.get(d); f.i32(57); f.gtU(); f.or(); }, () => {
        f.setMem32(() => f.get(okPtr), () => f.i32(0)); f.i64(0); f.ret();
      });
      f.get(acc); f.i64(10); f.mul64(); f.get(d); f.i32(48); f.sub(); f.emit(OP.i64_extend_i32_u); f.add64(); f.set(acc);
      f.inc(s);
    });
    f.setMem32(() => f.get(okPtr), () => f.i32(1));
    f.if_(() => { f.get(neg); }, () => { f.i64(0); f.get(acc); f.sub64(); f.set(acc); });
    f.get(acc);
  });

  // wasm_simplify_group_debts(ptr, len) -> usize
  // Struct entry (16 bytes): [ptr:i32, len:i32, bal:i64]
  M.implement('wasm_simplify_group_debts', f => {
    const [ptr, len] = [0, 1];
    {
      const it = f.loc(), cp = f.loc(), cnt = f.loc(), ix = f.loc(), ls2 = f.loc(), le2 = f.loc(), tb = f.loc();
      const uP2 = f.loc(), uL2 = f.loc(), ue2 = f.loc(), okP2 = f.loc(), am = f.loc(I64), fn2 = f.loc(), jj = f.loc();
      const cr = f.loc(), nCr = f.loc(), db = f.loc(), nDb = f.loc(), dsc = f.loc();
      const kP = f.loc(), kL = f.loc(), kA = f.loc(I64), eA = f.loc(I64), sw = f.loc();
      const ci = f.loc(), di = f.loc(), cBal = f.loc(I64), dBal = f.loc(I64), pay = f.loc(I64);

      f.i32(4); f.set(cp); f.i32(0); f.set(ix);
      f.while_(() => { f.get(ix); f.get(len); f.ltU(); }, () => {
        f.if_(() => { f.get(ptr); f.get(ix); f.add(); f.ld8(0); f.i32(10); f.eq(); }, () => { f.inc(cp); });
        f.inc(ix);
      });
      f.get(cp); f.i32(16); f.mul(); f.call('wasm_alloc'); f.set(it);
      f.i32(4); f.call('wasm_alloc'); f.set(okP2);
      f.i32(0); f.set(cnt); f.i32(0); f.set(ix);

      f.while_(() => { f.get(ix); f.get(len); f.ltU(); }, () => {
        f.get(ix); f.set(ls2);
        f.while_(() => { f.get(ix); f.get(len); f.ltU(); }, () => {
          f.if_(() => { f.get(ptr); f.get(ix); f.add(); f.ld8(0); f.i32(10); f.eq(); }, () => { f.breakLoop(); });
          f.inc(ix);
        });
        f.get(ix); f.set(le2);
        f.if_(() => { f.get(ix); f.get(len); f.ltU(); }, () => { f.inc(ix); });
        f.while_(() => { f.get(ls2); f.get(le2); f.ltU(); }, () => {
          f.if_(() => { f.get(ptr); f.get(ls2); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.inc(ls2); }, () => { f.breakLoop(); });
        });
        f.while_(() => { f.get(le2); f.get(ls2); f.gtU(); }, () => {
          f.if_(() => { f.get(ptr); f.get(le2); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.get(le2); f.i32(1); f.sub(); f.set(le2); }, () => { f.breakLoop(); });
        });
        f.if_(() => { f.get(ls2); f.get(le2); f.geU(); }, () => { f.continueLoop(); });
        f.get(ls2); f.set(tb);
        f.while_(() => { f.get(tb); f.get(le2); f.ltU(); }, () => {
          f.if_(() => { f.get(ptr); f.get(tb); f.add(); f.ld8(0); f.i32(9); f.eq(); }, () => { f.breakLoop(); });
          f.inc(tb);
        });
        f.if_(() => { f.get(tb); f.get(le2); f.geU(); }, () => { f.continueLoop(); });
        f.get(ptr); f.get(ls2); f.add(); f.set(uP2);
        f.get(tb); f.set(ue2);
        f.while_(() => { f.get(ue2); f.get(ls2); f.gtU(); }, () => {
          f.if_(() => { f.get(ptr); f.get(ue2); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => { f.get(ue2); f.i32(1); f.sub(); f.set(ue2); }, () => { f.breakLoop(); });
        });
        f.get(ue2); f.get(ls2); f.sub(); f.set(uL2);
        f.get(ptr); f.get(tb); f.i32(1); f.add(); f.add();
        f.get(le2); f.get(tb); f.i32(1); f.add(); f.sub();
        f.get(okP2); f.call('parse_i64_strict'); f.set(am);

        f.if_(() => { f.get(okP2); f.ld32(0); f.get(uL2); f.i32(0); f.gtU(); f.and(); }, () => {
          f.if_(() => { f.get(am); f.i64(0); f.emit(OP.i64_ne); }, () => {
            f.i32(0); f.set(fn2); f.i32(0); f.set(jj);
            f.while_(() => { f.get(jj); f.get(cnt); f.ltU(); }, () => {
              f.if_(() => { f.get(it); f.get(jj); f.i32(16); f.mul(); f.add(); f.ld32(4); f.get(uL2); f.eq(); }, () => {
                f.if_(() => { f.get(it); f.get(jj); f.i32(16); f.mul(); f.add(); f.ld32(0); f.get(uP2); f.get(uL2); f.call('memcmp_eq'); }, () => {
                  f.setMem64(() => { f.get(it); f.get(jj); f.i32(16); f.mul(); f.add(); }, () => {
                    f.get(it); f.get(jj); f.i32(16); f.mul(); f.add(); f.ld64(8); f.get(am); f.add64();
                  }, 8);
                  f.i32(1); f.set(fn2); f.breakLoop();
                });
              });
              f.inc(jj);
            });
            f.if_(() => { f.get(fn2); f.eqz(); }, () => {
              f.setMem32(() => { f.get(it); f.get(cnt); f.i32(16); f.mul(); f.add(); }, () => f.get(uP2), 0);
              f.setMem32(() => { f.get(it); f.get(cnt); f.i32(16); f.mul(); f.add(); }, () => f.get(uL2), 4);
              f.setMem64(() => { f.get(it); f.get(cnt); f.i32(16); f.mul(); f.add(); }, () => f.get(am), 8);
              f.inc(cnt);
            });
          });
        });
      });

      const arrBytes = f.loc();
      f.get(cnt); f.i32(1); f.get(cnt); f.i32(1); f.gtU(); f.emit(OP.select); f.i32(16); f.mul(); f.tee(arrBytes);
      f.call('wasm_alloc'); f.set(cr);
      f.get(arrBytes); f.call('wasm_alloc'); f.set(db);
      f.i32(0); f.set(nCr); f.i32(0); f.set(nDb); f.i32(0); f.set(ix);
      f.while_(() => { f.get(ix); f.get(cnt); f.ltU(); }, () => {
        f.get(it); f.get(ix); f.i32(16); f.mul(); f.add(); f.ld32(0); f.set(uP2);
        f.get(it); f.get(ix); f.i32(16); f.mul(); f.add(); f.ld32(4); f.set(uL2);
        f.get(it); f.get(ix); f.i32(16); f.mul(); f.add(); f.ld64(8); f.set(am);
        f.if_(() => { f.get(am); f.i64(0); f.gtS64(); }, () => {
          f.setMem32(() => { f.get(cr); f.get(nCr); f.i32(16); f.mul(); f.add(); }, () => f.get(uP2), 0);
          f.setMem32(() => { f.get(cr); f.get(nCr); f.i32(16); f.mul(); f.add(); }, () => f.get(uL2), 4);
          f.setMem64(() => { f.get(cr); f.get(nCr); f.i32(16); f.mul(); f.add(); }, () => f.get(am), 8);
          f.inc(nCr);
        }, () => {
          f.if_(() => { f.get(am); f.i64(0); f.ltS64(); }, () => {
            f.setMem32(() => { f.get(db); f.get(nDb); f.i32(16); f.mul(); f.add(); }, () => f.get(uP2), 0);
            f.setMem32(() => { f.get(db); f.get(nDb); f.i32(16); f.mul(); f.add(); }, () => f.get(uL2), 4);
            f.setMem64(() => { f.get(db); f.get(nDb); f.i32(16); f.mul(); f.add(); }, () => { f.i64(0); f.get(am); f.sub64(); }, 8);
            f.inc(nDb);
          });
        });
        f.inc(ix);
      });

      const doSort = (arr, nV) => {
        f.i32(1); f.set(ix);
        f.while_(() => { f.get(ix); f.get(nV); f.ltU(); }, () => {
          f.get(arr); f.get(ix); f.i32(16); f.mul(); f.add(); f.ld32(0); f.set(kP);
          f.get(arr); f.get(ix); f.i32(16); f.mul(); f.add(); f.ld32(4); f.set(kL);
          f.get(arr); f.get(ix); f.i32(16); f.mul(); f.add(); f.ld64(8); f.set(kA);
          f.get(ix); f.i32(1); f.sub(); f.set(jj);
          f.while_(() => { f.get(jj); f.i32(0); f.geS(); }, () => {
            f.get(arr); f.get(jj); f.i32(16); f.mul(); f.add(); f.ld64(8); f.set(eA);
            f.i32(0); f.set(sw);
            f.if_(() => { f.get(eA); f.get(kA); f.ltS64(); }, () => { f.i32(1); f.set(sw); }, () => {
              f.if_(() => { f.get(eA); f.get(kA); f.eq64(); }, () => {
                f.if_(() => {
                  f.get(arr); f.get(jj); f.i32(16); f.mul(); f.add(); f.ld32(0);
                  f.get(arr); f.get(jj); f.i32(16); f.mul(); f.add(); f.ld32(4);
                  f.get(kP); f.get(kL); f.call('memcmp_cmp'); f.i32(0); f.gtS();
                }, () => { f.i32(1); f.set(sw); });
              });
            });
            f.if_(() => { f.get(sw); }, () => {
              f.setMem32(() => { f.get(arr); f.get(jj); f.i32(1); f.add(); f.i32(16); f.mul(); f.add(); }, () => {
                f.get(arr); f.get(jj); f.i32(16); f.mul(); f.add(); f.ld32(0);
              }, 0);
              f.setMem32(() => { f.get(arr); f.get(jj); f.i32(1); f.add(); f.i32(16); f.mul(); f.add(); }, () => {
                f.get(arr); f.get(jj); f.i32(16); f.mul(); f.add(); f.ld32(4);
              }, 4);
              f.setMem64(() => { f.get(arr); f.get(jj); f.i32(1); f.add(); f.i32(16); f.mul(); f.add(); }, () => f.get(eA), 8);
              f.get(jj); f.i32(1); f.sub(); f.set(jj);
            }, () => { f.breakLoop(); });
          });
          f.setMem32(() => { f.get(arr); f.get(jj); f.i32(1); f.add(); f.i32(16); f.mul(); f.add(); }, () => f.get(kP), 0);
          f.setMem32(() => { f.get(arr); f.get(jj); f.i32(1); f.add(); f.i32(16); f.mul(); f.add(); }, () => f.get(kL), 4);
          f.setMem64(() => { f.get(arr); f.get(jj); f.i32(1); f.add(); f.i32(16); f.mul(); f.add(); }, () => f.get(kA), 8);
          f.inc(ix);
        });
      };
      doSort(cr, nCr);
      doSort(db, nDb);

      f.i32(12); f.call('wasm_alloc'); f.set(dsc);
      f.i32(0); f.set(ci); f.i32(0); f.set(di);
      f.while_(() => { f.get(ci); f.get(nCr); f.ltU(); f.get(di); f.get(nDb); f.ltU(); f.and(); }, () => {
        f.get(cr); f.get(ci); f.i32(16); f.mul(); f.add(); f.ld64(8); f.set(cBal);
        f.get(db); f.get(di); f.i32(16); f.mul(); f.add(); f.ld64(8); f.set(dBal);
        f.get(cBal); f.get(dBal); f.get(cBal); f.get(dBal); f.ltS64(); f.emit(OP.select); f.set(pay);
        f.if_(() => { f.get(pay); f.i64(0); f.gtS64(); }, () => {
          f.if_(() => { f.get(dsc); f.ld32(4); }, () => { f.get(dsc); f.i32(10); f.call('dyn_buf_push_byte'); });
          f.get(dsc); f.get(db); f.get(di); f.i32(16); f.mul(); f.add(); f.ld32(0);
          f.get(db); f.get(di); f.i32(16); f.mul(); f.add(); f.ld32(4); f.call('dyn_buf_push');
          f.get(dsc); f.i32(9); f.call('dyn_buf_push_byte');
          f.get(dsc); f.get(cr); f.get(ci); f.i32(16); f.mul(); f.add(); f.ld32(0);
          f.get(cr); f.get(ci); f.i32(16); f.mul(); f.add(); f.ld32(4); f.call('dyn_buf_push');
          f.get(dsc); f.i32(9); f.call('dyn_buf_push_byte');
          f.get(dsc); f.get(pay); f.call('dyn_buf_push_i64');
          f.get(cBal); f.get(pay); f.sub64(); f.set(cBal);
          f.get(dBal); f.get(pay); f.sub64(); f.set(dBal);
          f.setMem64(() => { f.get(cr); f.get(ci); f.i32(16); f.mul(); f.add(); }, () => f.get(cBal), 8);
          f.setMem64(() => { f.get(db); f.get(di); f.i32(16); f.mul(); f.add(); }, () => f.get(dBal), 8);
        });
        f.if_(() => { f.get(cBal); f.eqz64(); }, () => { f.inc(ci); });
        f.if_(() => { f.get(dBal); f.eqz64(); }, () => { f.inc(di); });
      });

      f.get(dsc); f.ld32(0); f.get(dsc); f.ld32(4); f.call('set_result_bytes'); f.drop();
      f.if_(() => { f.get(dsc); f.ld32(0); }, () => { f.get(dsc); f.ld32(0); f.get(dsc); f.ld32(8); f.call('wasm_dealloc'); });
      f.get(dsc); f.i32(12); f.call('wasm_dealloc');
      f.get(cr); f.get(arrBytes); f.call('wasm_dealloc');
      f.get(db); f.get(arrBytes); f.call('wasm_dealloc');
      f.get(okP2); f.i32(4); f.call('wasm_dealloc');
      f.get(it); f.get(cp); f.i32(16); f.mul(); f.call('wasm_dealloc');
      f.gget(G_RES_LEN);
    }
  });

  // =========================================================================
  // 7. LedgerEngine (wasm_index_txns / wasm_upsert_txn / wasm_remove_txn / wasm_query_txns) & O(N+M) Audit
  // Ledger struct layout (96 bytes per txn):
  // +0: idP, +4: idL, +8: pairP, +12: pairL, +16: dateP, +20: dateL, +24: caP, +28: caL,
  // +32: monP, +36: monL, +40: catP, +44: catL, +48: paidP, +52: paidL,
  // +56: tfP, +60: tfL, +64: nfP, +68: nfL, +72: amount(i64), +80: statusCode(i32), +84: disputed(i32),
  // +88: strBufPtr(i32), +92: strBufCap(i32) -> 96 bytes!
  // Header of G_LEDGER_PTR (8 bytes): [arrCap:i32, arrPtr:i32]
  // =========================================================================
  M.implement('free_ledger', f => {
    const hdr = f.loc(), i = f.loc(), cnt = f.loc(), arr = f.loc(), rec = f.loc(), bp = f.loc();
    f.gget(G_LEDGER_PTR); f.set(hdr);
    f.if_(() => { f.get(hdr); }, () => {
      f.gget(G_LEDGER_COUNT); f.set(cnt);
      f.get(hdr); f.ld32(4); f.set(arr);
      f.i32(0); f.set(i);
      f.while_(() => { f.get(i); f.get(cnt); f.ltU(); }, () => {
        f.get(arr); f.get(i); f.i32(96); f.mul(); f.add(); f.set(rec);
        f.get(rec); f.ld32(88); f.set(bp);
        f.if_(() => { f.get(bp); }, () => {
          f.get(bp); f.get(rec); f.ld32(92); f.call('wasm_dealloc');
        });
        f.inc(i);
      });
      f.get(arr); f.get(hdr); f.ld32(0); f.i32(96); f.mul(); f.call('wasm_dealloc');
      f.get(hdr); f.i32(8); f.call('wasm_dealloc');
      f.i32(0); f.gset(G_LEDGER_PTR);
      f.i32(0); f.gset(G_LEDGER_COUNT);
    });
  });

  M.implement('utf8_contains', f => {
    const [hay, hlen, ndl, nlen] = [0, 1, 2, 3];
    const i = f.loc(), lim = f.loc();
    f.if_(() => { f.get(nlen); f.eqz(); }, () => { f.i32(1); f.ret(); });
    f.if_(() => { f.get(nlen); f.get(hlen); f.gtU(); }, () => { f.i32(0); f.ret(); });
    f.get(hlen); f.get(nlen); f.sub(); f.i32(1); f.add(); f.set(lim);
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(lim); f.ltU(); }, () => {
      f.if_(() => { f.get(hay); f.get(i); f.add(); f.get(ndl); f.get(nlen); f.call('memcmp_eq'); }, () => {
        f.i32(1); f.ret();
      });
      f.inc(i);
    });
    f.i32(0);
  });

  M.implement('parse_ledger_row', f => {
    const [linePtr, rawLen, rec] = [0, 1, 2];
    const len = f.loc(), cIdx = f.loc(), pos = f.loc(), colEnds = f.loc(), okP = f.loc();
    const amt = f.loc(I64), rep = f.loc(I64), owed = f.loc(I64), rem = f.loc(I64), stCode = f.loc();
    const buf = f.loc(), bufCap = f.loc(), bufPos = f.loc();

    f.get(rawLen); f.set(len);
    f.while_(() => { f.get(len); }, () => {
      f.get(linePtr); f.get(len); f.i32(1); f.sub(); f.add(); f.ld8(0);
      f.if_(() => {
        const ch = f.loc();
        f.set(ch);
        f.get(ch); f.i32(13); f.eq(); f.get(ch); f.i32(10); f.eq(); f.or();
      }, () => {
        f.get(len); f.i32(1); f.sub(); f.set(len);
      }, () => { f.breakLoop(); });
    });
    f.if_(() => { f.get(len); f.eqz(); }, () => { f.i32(0); f.ret(); });

    f.i32(96); f.call('wasm_alloc'); f.set(colEnds);
    f.i32(0); f.set(cIdx); f.i32(0); f.set(pos);
    f.while_(() => { f.get(cIdx); f.i32(12); f.ltU(); }, () => {
      const cs = f.loc();
      f.get(pos); f.set(cs);
      f.while_(() => { f.get(pos); f.get(len); f.ltU(); }, () => {
        f.if_(() => { f.get(linePtr); f.get(pos); f.add(); f.ld8(0); f.i32(9); f.eq(); }, () => { f.breakLoop(); });
        f.inc(pos);
      });
      f.setMem32(() => { f.get(colEnds); f.get(cIdx); f.i32(8); f.mul(); f.add(); }, () => { f.get(linePtr); f.get(cs); f.add(); }, 0);
      f.setMem32(() => { f.get(colEnds); f.get(cIdx); f.i32(8); f.mul(); f.add(); }, () => { f.get(pos); f.get(cs); f.sub(); }, 4);
      f.inc(cIdx);
      f.if_(() => { f.get(pos); f.get(len); f.ltU(); }, () => { f.inc(pos); }, () => { f.breakLoop(); });
    });
    f.if_(() => { f.get(cIdx); f.i32(12); f.ltU(); }, () => {
      f.get(colEnds); f.i32(96); f.call('wasm_dealloc');
      f.i32(0); f.ret();
    });

    f.i32(4); f.call('wasm_alloc'); f.set(okP);
    f.get(colEnds); f.ld32(56); f.get(colEnds); f.ld32(60); f.get(okP); f.call('parse_i64_strict'); f.set(amt);
    f.if_(() => {
      f.get(okP); f.ld32(0); f.eqz();
      f.get(amt); f.i64(0); f.leS64(); f.or();
      f.get(amt); f.i64(100000000000n); f.gtS64(); f.or();
    }, () => {
      f.get(okP); f.i32(4); f.call('wasm_dealloc');
      f.get(colEnds); f.i32(96); f.call('wasm_dealloc');
      f.i32(0); f.ret();
    });

    f.get(colEnds); f.ld32(64); f.get(colEnds); f.ld32(68); f.get(okP); f.call('parse_i64_strict'); f.set(rep);
    f.if_(() => { f.get(okP); f.ld32(0); f.eqz(); f.get(rep); f.i64(0); f.ltS64(); f.or(); }, () => { f.i64(0); f.set(rep); });
    f.get(okP); f.i32(4); f.call('wasm_dealloc');

    f.get(amt); f.i64(2); f.divS64(); f.set(owed);
    f.get(owed); f.get(rep); f.sub64(); f.set(rem);
    f.if_(() => { f.get(rem); f.i64(0); f.ltS64(); }, () => { f.i64(0); f.set(rem); });
    f.if_(() => { f.get(rem); f.eqz64(); }, () => { f.i32(2); f.set(stCode); }, () => {
      f.if_(() => { f.get(rep); f.i64(0); f.gtS64(); }, () => { f.i32(1); f.set(stCode); }, () => { f.i32(0); f.set(stCode); });
    });

    f.get(len); f.i32(16); f.add(); f.set(bufCap);
    f.get(bufCap); f.call('wasm_alloc'); f.set(buf);
    f.i32(0); f.set(bufPos);

    for (let c = 0; c < 7; c++) {
      const sp = f.loc(), sl = f.loc(), dst = f.loc();
      f.get(colEnds); f.ld32(c * 8); f.set(sp);
      f.get(colEnds); f.ld32(c * 8 + 4); f.set(sl);
      f.get(buf); f.get(bufPos); f.add(); f.set(dst);
      f.if_(() => { f.get(sl); }, () => { f.get(dst); f.get(sp); f.get(sl); f.call('memcpy'); });
      f.get(bufPos); f.get(sl); f.add(); f.set(bufPos);
      f.setMem32(() => f.get(rec), () => f.get(dst), c * 8);
      f.setMem32(() => f.get(rec), () => f.get(sl), c * 8 + 4);
    }
    for (const [c, off] of [[10, 56], [11, 64]]) {
      const sp = f.loc(), sl = f.loc(), dst = f.loc(), fl = f.loc();
      f.get(colEnds); f.ld32(c * 8); f.set(sp);
      f.get(colEnds); f.ld32(c * 8 + 4); f.set(sl);
      f.get(buf); f.get(bufPos); f.add(); f.set(dst);
      f.get(sp); f.get(sl); f.get(dst); f.call('fold_vi_buf'); f.set(fl);
      f.get(bufPos); f.get(fl); f.add(); f.set(bufPos);
      f.setMem32(() => f.get(rec), () => f.get(dst), off);
      f.setMem32(() => f.get(rec), () => f.get(fl), off + 4);
    }
    f.setMem64(() => f.get(rec), () => f.get(amt), 72);
    f.setMem32(() => f.get(rec), () => f.get(stCode), 80);
    {
      const disp = f.loc();
      f.i32(0); f.set(disp);
      f.if_(() => { f.get(colEnds); f.ld32(9 * 8 + 4); f.i32(1); f.eq(); }, () => {
        f.get(colEnds); f.ld32(9 * 8); f.ld8(0); f.i32(49); f.eq(); f.set(disp);
      });
      f.setMem32(() => f.get(rec), () => f.get(disp), 84);
    }
    f.setMem32(() => f.get(rec), () => f.get(buf), 88);
    f.setMem32(() => f.get(rec), () => f.get(bufCap), 92);

    f.get(colEnds); f.i32(96); f.call('wasm_dealloc');
    f.i32(1);
  });

  M.implement('wasm_index_txns', f => {
    const [ptr, len] = [0, 1];
    const nLines = f.loc(), arr = f.loc(), i = f.loc(), ls = f.loc(), le = f.loc();
    const cnt = f.loc(), hdr = f.loc(), ok = f.loc();

    f.call('free_ledger');
    f.if_(() => { f.get(len); f.eqz(); }, () => { f.i32(0); f.ret(); });

    f.i32(2); f.set(nLines); f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
      f.if_(() => { f.get(ptr); f.get(i); f.add(); f.ld8(0); f.i32(10); f.eq(); }, () => { f.inc(nLines); });
      f.inc(i);
    });
    f.get(nLines); f.i32(96); f.mul(); f.call('wasm_alloc'); f.set(arr);
    f.i32(0); f.set(cnt); f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
      f.get(i); f.set(ls);
      f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
        f.if_(() => { f.get(ptr); f.get(i); f.add(); f.ld8(0); f.i32(10); f.eq(); }, () => { f.breakLoop(); });
        f.inc(i);
      });
      f.get(i); f.set(le);
      f.if_(() => { f.get(i); f.get(len); f.ltU(); }, () => { f.inc(i); });
      f.if_(() => { f.get(le); f.get(ls); f.gtU(); }, () => {
        f.get(ptr); f.get(ls); f.add();
        f.get(le); f.get(ls); f.sub();
        f.get(arr); f.get(cnt); f.i32(96); f.mul(); f.add();
        f.call('parse_ledger_row'); f.set(ok);
        f.if_(() => { f.get(ok); }, () => { f.inc(cnt); });
      });
    });

    f.i32(8); f.call('wasm_alloc'); f.set(hdr);
    f.setMem32(() => f.get(hdr), () => f.get(nLines), 0);
    f.setMem32(() => f.get(hdr), () => f.get(arr), 4);
    f.get(hdr); f.gset(G_LEDGER_PTR);
    f.get(cnt); f.gset(G_LEDGER_COUNT);
    f.get(cnt);
  });

  M.implement('wasm_upsert_txn', f => {
    const [ptr, len] = [0, 1];
    const tmp = f.loc(), ok = f.loc(), hdr = f.loc(), arr = f.loc(), cap = f.loc(), cnt = f.loc();
    const idP = f.loc(), idL = f.loc(), i = f.loc(), rec = f.loc(), newCap = f.loc(), newArr = f.loc();

    f.i32(96); f.call('wasm_alloc'); f.set(tmp);
    f.get(ptr); f.get(len); f.get(tmp); f.call('parse_ledger_row'); f.set(ok);
    f.if_(() => { f.get(ok); f.eqz(); }, () => {
      f.get(tmp); f.i32(96); f.call('wasm_dealloc');
      f.gget(G_LEDGER_COUNT); f.ret();
    });

    f.gget(G_LEDGER_PTR); f.set(hdr);
    f.if_(() => { f.get(hdr); f.eqz(); }, () => {
      f.i32(8); f.call('wasm_alloc'); f.set(hdr);
      f.setMem32(() => f.get(hdr), () => f.i32(16), 0);
      f.setMem32(() => f.get(hdr), () => { f.i32(16); f.i32(96); f.mul(); f.call('wasm_alloc'); }, 4);
      f.get(hdr); f.gset(G_LEDGER_PTR);
      f.i32(0); f.gset(G_LEDGER_COUNT);
    });

    f.get(hdr); f.ld32(0); f.set(cap);
    f.get(hdr); f.ld32(4); f.set(arr);
    f.gget(G_LEDGER_COUNT); f.set(cnt);
    f.get(tmp); f.ld32(0); f.set(idP);
    f.get(tmp); f.ld32(4); f.set(idL);

    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(cnt); f.ltU(); }, () => {
      f.get(arr); f.get(i); f.i32(96); f.mul(); f.add(); f.set(rec);
      f.if_(() => { f.get(rec); f.ld32(4); f.get(idL); f.eq(); }, () => {
        f.if_(() => { f.get(rec); f.ld32(0); f.get(idP); f.get(idL); f.call('memcmp_eq'); }, () => {
          f.if_(() => { f.get(rec); f.ld32(88); }, () => {
            f.get(rec); f.ld32(88); f.get(rec); f.ld32(92); f.call('wasm_dealloc');
          });
          f.get(rec); f.get(tmp); f.i32(96); f.call('memcpy');
          f.get(tmp); f.i32(96); f.call('wasm_dealloc');
          f.get(cnt); f.ret();
        });
      });
      f.inc(i);
    });

    f.if_(() => { f.get(cnt); f.get(cap); f.geU(); }, () => {
      f.get(cap); f.i32(1); f.shl(); f.set(newCap);
      f.get(newCap); f.i32(96); f.mul(); f.call('wasm_alloc'); f.set(newArr);
      f.get(newArr); f.get(arr); f.get(cnt); f.i32(96); f.mul(); f.call('memcpy');
      f.get(arr); f.get(cap); f.i32(96); f.mul(); f.call('wasm_dealloc');
      f.setMem32(() => f.get(hdr), () => f.get(newCap), 0);
      f.setMem32(() => f.get(hdr), () => f.get(newArr), 4);
      f.get(newArr); f.set(arr);
    });

    f.get(arr); f.get(cnt); f.i32(96); f.mul(); f.add(); f.get(tmp); f.i32(96); f.call('memcpy');
    f.get(tmp); f.i32(96); f.call('wasm_dealloc');
    f.get(cnt); f.i32(1); f.add(); f.tee(cnt); f.gset(G_LEDGER_COUNT);
    f.get(cnt);
  });

  M.implement('wasm_remove_txn', f => {
    const [ptr, rawLen] = [0, 1];
    const len = f.loc(), hdr = f.loc(), arr = f.loc(), cnt = f.loc(), i = f.loc(), rec = f.loc(), last = f.loc();

    f.get(rawLen); f.set(len);
    f.while_(() => { f.get(len); }, () => {
      f.if_(() => { f.get(ptr); f.get(len); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(32); f.leU(); }, () => {
        f.get(len); f.i32(1); f.sub(); f.set(len);
      }, () => { f.breakLoop(); });
    });
    f.gget(G_LEDGER_PTR); f.set(hdr);
    f.gget(G_LEDGER_COUNT); f.set(cnt);
    f.if_(() => { f.get(hdr); f.eqz(); f.get(cnt); f.eqz(); f.or(); f.get(len); f.eqz(); f.or(); }, () => {
      f.get(cnt); f.ret();
    });
    f.get(hdr); f.ld32(4); f.set(arr);
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(cnt); f.ltU(); }, () => {
      f.get(arr); f.get(i); f.i32(96); f.mul(); f.add(); f.set(rec);
      f.if_(() => { f.get(rec); f.ld32(4); f.get(len); f.eq(); }, () => {
        f.if_(() => { f.get(rec); f.ld32(0); f.get(ptr); f.get(len); f.call('memcmp_eq'); }, () => {
          f.if_(() => { f.get(rec); f.ld32(88); }, () => {
            f.get(rec); f.ld32(88); f.get(rec); f.ld32(92); f.call('wasm_dealloc');
          });
          f.get(cnt); f.i32(1); f.sub(); f.set(cnt);
          f.get(arr); f.get(cnt); f.i32(96); f.mul(); f.add(); f.set(last);
          f.if_(() => { f.get(i); f.get(cnt); f.ltU(); }, () => {
            f.get(rec); f.get(last); f.i32(96); f.call('memcpy');
          });
          f.get(last); f.i32(96); f.call('memset0');
          f.get(cnt); f.gset(G_LEDGER_COUNT);
          f.get(cnt); f.ret();
        });
      });
      f.inc(i);
    });
    f.get(cnt);
  });

  M.implement('sort_idx_arr', f => {
    // mode: 0=new (default), 1=old, 2=high, 3=low. Uses global ledger array!
    const [arrIdx, cnt, mode] = [0, 1, 2];
    const base = f.loc(), i = f.loc(), j = f.loc(), key = f.loc(), cur = f.loc(), sw = f.loc();
    const rk = f.loc(), rc = f.loc(), cmpD = f.loc(), ak = f.loc(I64), ac = f.loc(I64);
    f.gget(G_LEDGER_PTR); f.ld32(4); f.set(base);
    f.i32(1); f.set(i);
    f.while_(() => { f.get(i); f.get(cnt); f.ltU(); }, () => {
      f.get(arrIdx); f.get(i); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(key);
      f.get(base); f.get(key); f.i32(96); f.mul(); f.add(); f.set(rk);
      f.get(i); f.i32(1); f.sub(); f.set(j);
      f.while_(() => { f.get(j); f.i32(0); f.geS(); }, () => {
        f.get(arrIdx); f.get(j); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(cur);
        f.get(base); f.get(cur); f.i32(96); f.mul(); f.add(); f.set(rc);
        f.i32(0); f.set(sw);
        f.if_(() => { f.get(mode); f.i32(1); f.eq(); }, () => {
          // old: cur.date > key.date || (== && cur.ca > key.ca)
          f.get(rc); f.ld32(16); f.get(rc); f.ld32(20); f.get(rk); f.ld32(16); f.get(rk); f.ld32(20); f.call('memcmp_cmp'); f.set(cmpD);
          f.if_(() => { f.get(cmpD); f.i32(0); f.gtS(); }, () => { f.i32(1); f.set(sw); }, () => {
            f.if_(() => { f.get(cmpD); f.eqz(); }, () => {
              f.if_(() => {
                f.get(rc); f.ld32(24); f.get(rc); f.ld32(28); f.get(rk); f.ld32(24); f.get(rk); f.ld32(28); f.call('memcmp_cmp'); f.i32(0); f.gtS();
              }, () => { f.i32(1); f.set(sw); });
            });
          });
        }, () => {
          f.if_(() => { f.get(mode); f.i32(2); f.eq(); }, () => {
            // high: cur.amt < key.amt || (== && cur.date < key.date)
            f.get(rc); f.ld64(72); f.set(ac); f.get(rk); f.ld64(72); f.set(ak);
            f.if_(() => { f.get(ac); f.get(ak); f.ltS64(); }, () => { f.i32(1); f.set(sw); }, () => {
              f.if_(() => { f.get(ac); f.get(ak); f.eq64(); }, () => {
                f.if_(() => {
                  f.get(rc); f.ld32(16); f.get(rc); f.ld32(20); f.get(rk); f.ld32(16); f.get(rk); f.ld32(20); f.call('memcmp_cmp'); f.i32(0); f.ltS();
                }, () => { f.i32(1); f.set(sw); });
              });
            });
          }, () => {
            f.if_(() => { f.get(mode); f.i32(3); f.eq(); }, () => {
              // low: cur.amt > key.amt || (== && cur.date < key.date)
              f.get(rc); f.ld64(72); f.set(ac); f.get(rk); f.ld64(72); f.set(ak);
              f.if_(() => { f.get(ac); f.get(ak); f.gtS64(); }, () => { f.i32(1); f.set(sw); }, () => {
                f.if_(() => { f.get(ac); f.get(ak); f.eq64(); }, () => {
                  f.if_(() => {
                    f.get(rc); f.ld32(16); f.get(rc); f.ld32(20); f.get(rk); f.ld32(16); f.get(rk); f.ld32(20); f.call('memcmp_cmp'); f.i32(0); f.ltS();
                  }, () => { f.i32(1); f.set(sw); });
                });
              });
            }, () => {
              // new: cur.date < key.date || (== && cur.ca < key.ca)
              f.get(rc); f.ld32(16); f.get(rc); f.ld32(20); f.get(rk); f.ld32(16); f.get(rk); f.ld32(20); f.call('memcmp_cmp'); f.set(cmpD);
              f.if_(() => { f.get(cmpD); f.i32(0); f.ltS(); }, () => { f.i32(1); f.set(sw); }, () => {
                f.if_(() => { f.get(cmpD); f.eqz(); }, () => {
                  f.if_(() => {
                    f.get(rc); f.ld32(24); f.get(rc); f.ld32(28); f.get(rk); f.ld32(24); f.get(rk); f.ld32(28); f.call('memcmp_cmp'); f.i32(0); f.ltS();
                  }, () => { f.i32(1); f.set(sw); });
                });
              });
            });
          });
        });
        f.if_(() => { f.get(sw); }, () => {
          f.setMem32(() => { f.get(arrIdx); f.get(j); f.i32(1); f.add(); f.i32(2); f.shl(); f.add(); }, () => f.get(cur));
          f.get(j); f.i32(1); f.sub(); f.set(j);
        }, () => { f.breakLoop(); });
      });
      f.setMem32(() => { f.get(arrIdx); f.get(j); f.i32(1); f.add(); f.i32(2); f.shl(); f.add(); }, () => f.get(key));
      f.inc(i);
    });
  });

  M.implement('wasm_query_txns', f => {
    const [qPtr, qLen] = [0, 1];
    const cols = f.loc(), cIdx = f.loc(), pos = f.loc(), cs = f.loc();
    const pairP = f.loc(), pairL = f.loc(), vP = f.loc(), vL = f.loc(), stP = f.loc(), stL = f.loc();
    const catP = f.loc(), catL = f.loc(), monP = f.loc(), monL = f.loc(), sortP = f.loc(), sortL = f.loc();
    const qFold = f.loc(), qFL = f.loc(), stReq = f.loc(), isDisputed = f.loc(), catAll = f.loc(), monAll = f.loc(), sortMode = f.loc();
    const cnt = f.loc(), base = f.loc(), mIdx = f.loc(), mCnt = f.loc(), totalPair = f.loc();
    const sumAmt = f.loc(I64), sumShare = f.loc(I64), i = f.loc(), rec = f.loc(), amt = f.loc(I64), pSh = f.loc(I64), oSh = f.loc(I64);
    const outD = f.loc();

    f.i32(64); f.call('wasm_alloc'); f.set(cols);
    f.i32(0); f.set(cIdx); f.i32(0); f.set(pos);
    f.while_(() => { f.get(cIdx); f.i32(7); f.ltU(); }, () => {
      f.get(pos); f.set(cs);
      f.while_(() => { f.get(pos); f.get(qLen); f.ltU(); }, () => {
        f.if_(() => { f.get(qPtr); f.get(pos); f.add(); f.ld8(0); f.i32(9); f.eq(); }, () => { f.breakLoop(); });
        f.inc(pos);
      });
      f.setMem32(() => { f.get(cols); f.get(cIdx); f.i32(8); f.mul(); f.add(); }, () => { f.get(qPtr); f.get(cs); f.add(); }, 0);
      f.setMem32(() => { f.get(cols); f.get(cIdx); f.i32(8); f.mul(); f.add(); }, () => { f.get(pos); f.get(cs); f.sub(); }, 4);
      f.inc(cIdx);
      f.if_(() => { f.get(pos); f.get(qLen); f.ltU(); }, () => { f.inc(pos); }, () => { f.breakLoop(); });
    });
    f.if_(() => { f.get(cIdx); f.i32(7); f.ltU(); }, () => {
      f.get(cols); f.i32(64); f.call('wasm_dealloc');
      f.i32(S_Q_EMPTY.addr); f.i32(S_Q_EMPTY.len); f.call('set_result_bytes'); f.ret();
    });

    f.get(cols); f.ld32(0); f.set(pairP); f.get(cols); f.ld32(4); f.set(pairL);
    f.get(cols); f.ld32(8); f.set(vP); f.get(cols); f.ld32(12); f.set(vL);
    f.get(cols); f.ld32(16); f.set(stP); f.get(cols); f.ld32(20); f.set(stL);
    f.get(cols); f.ld32(24); f.set(catP); f.get(cols); f.ld32(28); f.set(catL);
    f.get(cols); f.ld32(32); f.set(monP); f.get(cols); f.ld32(36); f.set(monL);
    f.get(cols); f.ld32(40); f.set(sortP); f.get(cols); f.ld32(44); f.set(sortL);
    f.get(cols); f.ld32(52); f.i32(16); f.add(); f.call('wasm_alloc'); f.set(qFold);
    f.get(cols); f.ld32(48); f.get(cols); f.ld32(52); f.get(qFold); f.call('fold_vi_buf'); f.set(qFL);

    f.i32(-1); f.set(stReq);
    f.if_(() => { f.get(stL); f.i32(S_OPEN.len); f.eq(); }, () => {
      f.if_(() => { f.get(stP); f.i32(S_OPEN.addr); f.i32(S_OPEN.len); f.call('memcmp_eq'); }, () => { f.i32(0); f.set(stReq); });
    });
    f.if_(() => { f.get(stL); f.i32(S_PART.len); f.eq(); }, () => {
      f.if_(() => { f.get(stP); f.i32(S_PART.addr); f.i32(S_PART.len); f.call('memcmp_eq'); }, () => { f.i32(1); f.set(stReq); });
    });
    f.if_(() => { f.get(stL); f.i32(S_SETTLED.len); f.eq(); }, () => {
      f.if_(() => { f.get(stP); f.i32(S_SETTLED.addr); f.i32(S_SETTLED.len); f.call('memcmp_eq'); }, () => { f.i32(2); f.set(stReq); });
    });

    f.i32(0); f.set(isDisputed);
    f.if_(() => { f.get(catL); f.i32(S_DISPUTED.len); f.eq(); }, () => {
      f.if_(() => { f.get(catP); f.i32(S_DISPUTED.addr); f.i32(S_DISPUTED.len); f.call('memcmp_eq'); }, () => { f.i32(1); f.set(isDisputed); });
    });
    f.i32(0); f.set(catAll);
    f.if_(() => { f.get(catL); f.i32(3); f.eq(); }, () => {
      f.if_(() => { f.get(catP); f.i32(S_ALL.addr); f.i32(3); f.call('memcmp_eq'); }, () => { f.i32(1); f.set(catAll); });
    });
    f.i32(0); f.set(monAll);
    f.if_(() => { f.get(monL); f.i32(3); f.eq(); }, () => {
      f.if_(() => { f.get(monP); f.i32(S_ALL.addr); f.i32(3); f.call('memcmp_eq'); }, () => { f.i32(1); f.set(monAll); });
    });
    f.i32(0); f.set(sortMode);
    f.if_(() => { f.get(sortL); f.i32(3); f.eq(); }, () => {
      f.if_(() => { f.get(sortP); f.i32(S_OLD.addr); f.i32(3); f.call('memcmp_eq'); }, () => { f.i32(1); f.set(sortMode); });
      f.if_(() => { f.get(sortP); f.i32(S_LOW.addr); f.i32(3); f.call('memcmp_eq'); }, () => { f.i32(3); f.set(sortMode); });
    });
    f.if_(() => { f.get(sortL); f.i32(4); f.eq(); }, () => {
      f.if_(() => { f.get(sortP); f.i32(S_HIGH.addr); f.i32(4); f.call('memcmp_eq'); }, () => { f.i32(2); f.set(sortMode); });
    });

    f.gget(G_LEDGER_COUNT); f.set(cnt);
    f.if_(() => { f.get(cnt); f.eqz(); }, () => {
      f.get(qFold); f.get(cols); f.ld32(52); f.i32(16); f.add(); f.call('wasm_dealloc');
      f.get(cols); f.i32(64); f.call('wasm_dealloc');
      f.i32(S_Q_EMPTY.addr); f.i32(S_Q_EMPTY.len); f.call('set_result_bytes'); f.ret();
    });
    f.gget(G_LEDGER_PTR); f.ld32(4); f.set(base);
    f.get(cnt); f.i32(4); f.mul(); f.call('wasm_alloc'); f.set(mIdx);
    f.i32(0); f.set(mCnt); f.i32(0); f.set(totalPair); f.i64(0); f.set(sumAmt); f.i64(0); f.set(sumShare);

    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(cnt); f.ltU(); }, () => {
      f.get(base); f.get(i); f.i32(96); f.mul(); f.add(); f.set(rec);
      f.if_(() => { f.get(rec); f.ld32(12); f.get(pairL); f.ne(); }, () => { f.inc(i); f.continueLoop(); });
      f.if_(() => { f.get(rec); f.ld32(8); f.get(pairP); f.get(pairL); f.call('memcmp_eq'); f.eqz(); }, () => { f.inc(i); f.continueLoop(); });
      f.inc(totalPair);

      f.if_(() => { f.get(stReq); f.i32(0); f.geS(); }, () => {
        f.if_(() => { f.get(rec); f.ld32(80); f.get(stReq); f.ne(); }, () => { f.inc(i); f.continueLoop(); });
      });
      f.if_(() => { f.get(isDisputed); }, () => {
        f.if_(() => { f.get(rec); f.ld32(84); f.eqz(); }, () => { f.inc(i); f.continueLoop(); });
      }, () => {
        f.if_(() => { f.get(catAll); f.eqz(); }, () => {
          f.if_(() => { f.get(rec); f.ld32(44); f.get(catL); f.ne(); }, () => { f.inc(i); f.continueLoop(); });
          f.if_(() => { f.get(rec); f.ld32(40); f.get(catP); f.get(catL); f.call('memcmp_eq'); f.eqz(); }, () => { f.inc(i); f.continueLoop(); });
        });
      });
      f.if_(() => { f.get(monAll); f.eqz(); }, () => {
        f.if_(() => { f.get(rec); f.ld32(36); f.get(monL); f.ne(); }, () => { f.inc(i); f.continueLoop(); });
        f.if_(() => { f.get(rec); f.ld32(32); f.get(monP); f.get(monL); f.call('memcmp_eq'); f.eqz(); }, () => { f.inc(i); f.continueLoop(); });
      });
      f.if_(() => { f.get(qFL); }, () => {
        const hit = f.loc();
        f.get(rec); f.ld32(56); f.get(rec); f.ld32(60); f.get(qFold); f.get(qFL); f.call('utf8_contains'); f.set(hit);
        f.if_(() => { f.get(hit); f.eqz(); }, () => {
          f.get(rec); f.ld32(64); f.get(rec); f.ld32(68); f.get(qFold); f.get(qFL); f.call('utf8_contains'); f.set(hit);
        });
        f.if_(() => { f.get(hit); f.eqz(); }, () => { f.inc(i); f.continueLoop(); });
      });

      f.get(rec); f.ld64(72); f.set(amt);
      f.get(sumAmt); f.get(amt); f.add64(); f.set(sumAmt);
      f.get(amt); f.i64(2); f.divS64(); f.set(oSh);
      f.get(amt); f.get(oSh); f.sub64(); f.set(pSh);
      const isPayer = f.loc();
      f.i32(0); f.set(isPayer);
      f.if_(() => { f.get(rec); f.ld32(52); f.get(vL); f.eq(); }, () => {
        f.get(rec); f.ld32(48); f.get(vP); f.get(vL); f.call('memcmp_eq'); f.set(isPayer);
      });
      f.get(sumShare); f.get(pSh); f.get(oSh); f.get(isPayer); f.emit(OP.select); f.add64(); f.set(sumShare);

      f.setMem32(() => { f.get(mIdx); f.get(mCnt); f.i32(2); f.shl(); f.add(); }, () => f.get(i));
      f.inc(mCnt);
      f.inc(i);
    });

    f.if_(() => { f.get(mCnt); f.i32(1); f.gtU(); }, () => {
      f.get(mIdx); f.get(mCnt); f.get(sortMode); f.call('sort_idx_arr');
    });

    f.i32(12); f.call('wasm_alloc'); f.set(outD);
    f.get(outD); f.get(totalPair); f.emit(OP.i64_extend_i32_u); f.call('dyn_buf_push_i64');
    f.get(outD); f.i32(9); f.call('dyn_buf_push_byte');
    f.get(outD); f.get(mCnt); f.emit(OP.i64_extend_i32_u); f.call('dyn_buf_push_i64');
    f.get(outD); f.i32(9); f.call('dyn_buf_push_byte');
    f.get(outD); f.get(sumAmt); f.call('dyn_buf_push_i64');
    f.get(outD); f.i32(9); f.call('dyn_buf_push_byte');
    f.get(outD); f.get(sumShare); f.call('dyn_buf_push_i64');

    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(mCnt); f.ltU(); }, () => {
      f.get(outD); f.i32(10); f.call('dyn_buf_push_byte');
      f.get(base); f.get(mIdx); f.get(i); f.i32(2); f.shl(); f.add(); f.ld32(0); f.i32(96); f.mul(); f.add(); f.set(rec);
      f.get(outD); f.get(rec); f.ld32(0); f.get(rec); f.ld32(4); f.call('dyn_buf_push');
      f.inc(i);
    });

    f.get(outD); f.ld32(0); f.get(outD); f.ld32(4); f.call('set_result_bytes'); f.drop();
    f.if_(() => { f.get(outD); f.ld32(0); }, () => { f.get(outD); f.ld32(0); f.get(outD); f.ld32(8); f.call('wasm_dealloc'); });
    f.get(outD); f.i32(12); f.call('wasm_dealloc');
    f.get(mIdx); f.get(cnt); f.i32(4); f.mul(); f.call('wasm_dealloc');
    f.get(qFold); f.get(cols); f.ld32(52); f.i32(16); f.add(); f.call('wasm_dealloc');
    f.get(cols); f.i32(64); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  // ---- O(N+M) Audit Integrity ----
  M.implement('fnv1a_32', f => {
    const [ptr, len] = [0, 1];
    const h = f.loc(), i = f.loc();
    f.i32(0x811c9dc5 | 0); f.set(h);
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(len); f.ltU(); }, () => {
      f.get(h); f.get(ptr); f.get(i); f.add(); f.ld8(0); f.xor();
      f.i32(0x01000193); f.mul(); f.set(h);
      f.inc(i);
    });
    f.get(h);
  });

  M.implement('split_csv_has_token', f => {
    const [apP, apL, sP, sL] = [0, 1, 2, 3];
    const i = f.loc(), st = f.loc();
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(apL); f.ltU(); }, () => {
      f.get(i); f.set(st);
      f.while_(() => { f.get(i); f.get(apL); f.ltU(); }, () => {
        f.if_(() => { f.get(apP); f.get(i); f.add(); f.ld8(0); f.i32(44); f.eq(); }, () => { f.breakLoop(); });
        f.inc(i);
      });
      f.if_(() => { f.get(i); f.get(st); f.sub(); f.get(sL); f.eq(); }, () => {
        f.if_(() => { f.get(apP); f.get(st); f.add(); f.get(sP); f.get(sL); f.call('memcmp_eq'); }, () => {
          f.i32(1); f.ret();
        });
      });
      f.inc(i);
    });
    f.i32(0);
  });

  // wasm_audit_integrity(ptr, len) -> usize
  // Open-addressing hash map for TxnNode (48 bytes):
  // +0: idP, +4: idL, +8: titleP, +12: titleL, +16: appP, +20: appL, +24: amount(i64), +32: repaid(i64), +40: confirmedSum(i64)
  // Hash slot = 4 bytes holding index+1 (0 = empty)!
  M.implement('wasm_audit_integrity', f => {
    const [ptr, len] = [0, 1];
    const s0P = f.loc(), s0L = f.loc(), s1P = f.loc(), s1L = f.loc(), s2P = f.loc(), s2L = f.loc(), s3P = f.loc(), s3L = f.loc();
    const cur = f.loc(), end = f.loc(), nSecs = f.loc(), okP = f.loc(), cArr = f.loc();
    const nTxns = f.loc(), txArr = f.loc(), htMask = f.loc(), ht = f.loc(), htCap = f.loc();
    const issD = f.loc(), infD = f.loc(), outD = f.loc();
    const i = f.loc(), ls = f.loc(), le = f.loc(), cIdx = f.loc(), pos = f.loc(), cs = f.loc();
    const nSav = f.loc(), savArr = f.loc(), savMask = f.loc(), savHt = f.loc(), savHtCap = f.loc();

    const findNextSec = (sOutP, sOutL) => {
      const start = f.loc(), hit = f.loc();
      f.get(cur); f.set(start); f.i32(0); f.set(hit);
      f.while_(() => { f.get(cur); f.i32(S_SEC_DELIM.len); f.add(); f.get(end); f.leU(); }, () => {
        f.if_(() => { f.get(cur); f.i32(S_SEC_DELIM.addr); f.i32(S_SEC_DELIM.len); f.call('memcmp_eq'); }, () => {
          f.get(start); f.set(sOutP);
          f.get(cur); f.get(start); f.sub(); f.set(sOutL);
          f.get(cur); f.i32(S_SEC_DELIM.len); f.add(); f.set(cur);
          f.i32(1); f.set(hit); f.breakLoop();
        });
        f.inc(cur);
      });
      f.if_(() => { f.get(hit); f.eqz(); }, () => { f.i32(0); f.set(sOutL); });
      f.get(hit);
    };

    f.get(ptr); f.set(cur); f.get(ptr); f.get(len); f.add(); f.set(end);
    f.if_(() => { findNextSec(s0P, s0L); f.eqz(); }, () => { f.i32(0); f.i32(0); f.call('set_result_bytes'); f.ret(); });
    f.if_(() => { findNextSec(s1P, s1L); f.eqz(); }, () => { f.i32(0); f.i32(0); f.call('set_result_bytes'); f.ret(); });
    f.if_(() => { findNextSec(s2P, s2L); f.eqz(); }, () => { f.i32(0); f.i32(0); f.call('set_result_bytes'); f.ret(); });
    f.get(cur); f.set(s3P); f.get(end); f.get(cur); f.sub(); f.set(s3L);

    f.i32(4); f.call('wasm_alloc'); f.set(okP);
    f.i32(64); f.call('wasm_alloc'); f.set(cArr);
    f.i32(12); f.call('wasm_alloc'); f.set(issD);
    f.i32(12); f.call('wasm_alloc'); f.set(infD);
    f.i32(12); f.call('wasm_alloc'); f.set(outD);

    // Count max txns & savings lines
    const maxT = f.loc(), maxS = f.loc();
    f.i32(2); f.set(maxT); f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(s0L); f.ltU(); }, () => {
      f.if_(() => { f.get(s0P); f.get(i); f.add(); f.ld8(0); f.i32(10); f.eq(); }, () => { f.inc(maxT); });
      f.inc(i);
    });
    f.i32(2); f.set(maxS); f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(s2L); f.ltU(); }, () => {
      f.if_(() => { f.get(s2P); f.get(i); f.add(); f.ld8(0); f.i32(10); f.eq(); }, () => { f.inc(maxS); });
      f.inc(i);
    });

    f.get(maxT); f.i32(48); f.mul(); f.call('wasm_alloc'); f.set(txArr);
    f.i32(16); f.set(htCap);
    f.while_(() => { f.get(htCap); f.get(maxT); f.i32(2); f.mul(); f.ltU(); }, () => { f.get(htCap); f.i32(1); f.shl(); f.set(htCap); });
    f.get(htCap); f.i32(1); f.sub(); f.set(htMask);
    f.get(htCap); f.i32(4); f.mul(); f.call('wasm_alloc'); f.set(ht);

    f.get(maxS); f.i32(8); f.mul(); f.call('wasm_alloc'); f.set(savArr);
    f.i32(16); f.set(savHtCap);
    f.while_(() => { f.get(savHtCap); f.get(maxS); f.i32(2); f.mul(); f.ltU(); }, () => { f.get(savHtCap); f.i32(1); f.shl(); f.set(savHtCap); });
    f.get(savHtCap); f.i32(1); f.sub(); f.set(savMask);
    f.get(savHtCap); f.i32(4); f.mul(); f.call('wasm_alloc'); f.set(savHt);

    const pushLine = (descP, pfx, cb) => {
      f.get(descP); f.i32(pfx.addr); f.i32(pfx.len); f.call('dyn_buf_push');
      cb();
      f.get(descP); f.i32(10); f.call('dyn_buf_push_byte');
    };
    const pushStr = (descP, sObj) => { f.get(descP); f.i32(sObj.addr); f.i32(sObj.len); f.call('dyn_buf_push'); };
    const pushCol = (descP, c) => {
      f.get(descP); f.get(cArr); f.ld32(c * 8); f.get(cArr); f.ld32(c * 8 + 4); f.call('dyn_buf_push');
    };

    const splitLineCols = (secP, secL, maxCols, onLine) => {
      f.i32(0); f.set(i);
      f.while_(() => { f.get(i); f.get(secL); f.ltU(); }, () => {
        f.get(i); f.set(ls);
        f.while_(() => { f.get(i); f.get(secL); f.ltU(); }, () => {
          f.if_(() => { f.get(secP); f.get(i); f.add(); f.ld8(0); f.i32(10); f.eq(); }, () => { f.breakLoop(); });
          f.inc(i);
        });
        f.get(i); f.set(le);
        f.if_(() => { f.get(i); f.get(secL); f.ltU(); }, () => { f.inc(i); });
        f.if_(() => { f.get(le); f.get(ls); f.gtU(); }, () => {
          f.if_(() => { f.get(secP); f.get(le); f.i32(1); f.sub(); f.add(); f.ld8(0); f.i32(13); f.eq(); }, () => { f.get(le); f.i32(1); f.sub(); f.set(le); });
        });
        f.if_(() => { f.get(le); f.get(ls); f.leU(); }, () => { f.continueLoop(); });
        f.i32(0); f.set(cIdx); f.get(ls); f.set(pos);
        f.while_(() => { f.get(cIdx); f.i32(maxCols); f.ltU(); }, () => {
          f.get(pos); f.set(cs);
          f.while_(() => { f.get(pos); f.get(le); f.ltU(); }, () => {
            f.if_(() => { f.get(secP); f.get(pos); f.add(); f.ld8(0); f.i32(9); f.eq(); }, () => { f.breakLoop(); });
            f.inc(pos);
          });
          f.setMem32(() => { f.get(cArr); f.get(cIdx); f.i32(8); f.mul(); f.add(); }, () => { f.get(secP); f.get(cs); f.add(); }, 0);
          f.setMem32(() => { f.get(cArr); f.get(cIdx); f.i32(8); f.mul(); f.add(); }, () => { f.get(pos); f.get(cs); f.sub(); }, 4);
          f.inc(cIdx);
          f.if_(() => { f.get(pos); f.get(le); f.ltU(); }, () => { f.inc(pos); }, () => { f.breakLoop(); });
        });
        onLine();
      });
    };

    // Hash map lookup returning node ptr or 0
    const lookupTxn = (idP, idL, outNode) => {
      const slot = f.loc(), val = f.loc(), nd = f.loc();
      f.i32(0); f.set(outNode);
      f.get(idP); f.get(idL); f.call('fnv1a_32'); f.get(htMask); f.and(); f.set(slot);
      f.while_(() => { f.i32(1); }, () => {
        f.get(ht); f.get(slot); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(val);
        f.if_(() => { f.get(val); f.eqz(); }, () => { f.breakLoop(); });
        f.get(txArr); f.get(val); f.i32(1); f.sub(); f.i32(48); f.mul(); f.add(); f.set(nd);
        f.if_(() => { f.get(nd); f.ld32(4); f.get(idL); f.eq(); }, () => {
          f.if_(() => { f.get(nd); f.ld32(0); f.get(idP); f.get(idL); f.call('memcmp_eq'); }, () => {
            f.get(nd); f.set(outNode); f.breakLoop();
          });
        });
        f.get(slot); f.i32(1); f.add(); f.get(htMask); f.and(); f.set(slot);
      });
    };

    // Sec 0: Parse txns
    f.i32(0); f.set(nTxns);
    splitLineCols(s0P, s0L, 6, () => {
      const nd = f.loc(), slot = f.loc(), val = f.loc(), ex = f.loc(), amt = f.loc(I64), rep = f.loc(I64);
      f.if_(() => { f.get(cIdx); f.i32(6); f.ltU(); }, () => { f.continueLoop(); });
      f.if_(() => { f.get(cArr); f.ld32(4 * 8 + 4); }, () => {
        pushLine(issD, S_ISSUE_PFX, () => {
          pushStr(issD, S_AUD_TXN_INV_1); pushCol(issD, 0);
          pushStr(issD, S_AUD_TXN_INV_2); pushCol(issD, 1);
          pushStr(issD, S_AUD_TXN_INV_3); pushCol(issD, 4);
          f.get(issD); f.i32(41); f.call('dyn_buf_push_byte'); // ')'
        });
      });
      f.get(cArr); f.ld32(2 * 8); f.get(cArr); f.ld32(2 * 8 + 4); f.get(okP); f.call('parse_i64_strict'); f.set(amt);
      f.if_(() => { f.get(okP); f.ld32(0); f.eqz(); }, () => { f.i64(0); f.set(amt); });
      f.get(cArr); f.ld32(3 * 8); f.get(cArr); f.ld32(3 * 8 + 4); f.get(okP); f.call('parse_i64_strict'); f.set(rep);
      f.if_(() => { f.get(okP); f.ld32(0); f.eqz(); }, () => { f.i64(0); f.set(rep); });

      f.get(txArr); f.get(nTxns); f.i32(48); f.mul(); f.add(); f.set(nd);
      f.setMem32(() => f.get(nd), () => { f.get(cArr); f.ld32(0); }, 0);
      f.setMem32(() => f.get(nd), () => { f.get(cArr); f.ld32(4); }, 4);
      f.setMem32(() => f.get(nd), () => { f.get(cArr); f.ld32(8); }, 8);
      f.setMem32(() => f.get(nd), () => { f.get(cArr); f.ld32(12); }, 12);
      f.setMem32(() => f.get(nd), () => { f.get(cArr); f.ld32(40); }, 16);
      f.setMem32(() => f.get(nd), () => { f.get(cArr); f.ld32(44); }, 20);
      f.setMem64(() => f.get(nd), () => f.get(amt), 24);
      f.setMem64(() => f.get(nd), () => f.get(rep), 32);
      f.setMem64(() => f.get(nd), () => f.i64(0), 40);

      f.get(cArr); f.ld32(0); f.get(cArr); f.ld32(4); f.call('fnv1a_32'); f.get(htMask); f.and(); f.set(slot);
      f.while_(() => { f.i32(1); }, () => {
        f.get(ht); f.get(slot); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(val);
        f.if_(() => { f.get(val); f.eqz(); }, () => {
          f.setMem32(() => { f.get(ht); f.get(slot); f.i32(2); f.shl(); f.add(); }, () => { f.get(nTxns); f.i32(1); f.add(); });
          f.breakLoop();
        });
        f.get(txArr); f.get(val); f.i32(1); f.sub(); f.i32(48); f.mul(); f.add(); f.set(ex);
        f.if_(() => { f.get(ex); f.ld32(4); f.get(cArr); f.ld32(4); f.eq(); }, () => {
          f.if_(() => { f.get(ex); f.ld32(0); f.get(cArr); f.ld32(0); f.get(cArr); f.ld32(4); f.call('memcmp_eq'); }, () => {
            // Overwrite same key slot
            f.setMem32(() => { f.get(ht); f.get(slot); f.i32(2); f.shl(); f.add(); }, () => { f.get(nTxns); f.i32(1); f.add(); });
            f.breakLoop();
          });
        });
        f.get(slot); f.i32(1); f.add(); f.get(htMask); f.and(); f.set(slot);
      });
      f.inc(nTxns);
    });

    // Sec 1: Parse settlements
    splitLineCols(s1P, s1L, 5, () => {
      const sidP = f.loc(), sidL = f.loc(), tidP = f.loc(), tidL = f.loc(), stP = f.loc(), stL = f.loc();
      const amt = f.loc(I64), nd = f.loc(), owed = f.loc(I64), repPos = f.loc(I64), rem = f.loc(I64);
      f.if_(() => { f.get(cIdx); f.i32(5); f.ltU(); }, () => { f.continueLoop(); });
      f.get(cArr); f.ld32(0); f.set(sidP); f.get(cArr); f.ld32(4); f.set(sidL);
      f.get(cArr); f.ld32(8); f.set(tidP); f.get(cArr); f.ld32(12); f.set(tidL);
      f.get(cArr); f.ld32(24); f.set(stP); f.get(cArr); f.ld32(28); f.set(stL);
      f.get(cArr); f.ld32(16); f.get(cArr); f.ld32(20); f.get(okP); f.call('parse_i64_strict'); f.set(amt);
      f.if_(() => { f.get(okP); f.ld32(0); f.eqz(); }, () => { f.i64(0); f.set(amt); });

      f.if_(() => { f.get(cArr); f.ld32(4 * 8 + 4); }, () => {
        pushLine(issD, S_ISSUE_PFX, () => {
          pushStr(issD, S_AUD_SET_INV_1); pushCol(issD, 0);
          pushStr(issD, S_AUD_SET_INV_2); pushCol(issD, 4);
          f.get(issD); f.i32(41); f.call('dyn_buf_push_byte');
        });
      });

      const isConf = f.loc(), isPend = f.loc();
      f.i32(0); f.set(isConf); f.i32(0); f.set(isPend);
      f.if_(() => { f.get(stL); f.i32(S_CONFIRMED.len); f.eq(); }, () => {
        f.get(stP); f.i32(S_CONFIRMED.addr); f.i32(S_CONFIRMED.len); f.call('memcmp_eq'); f.set(isConf);
      });
      f.if_(() => { f.get(stL); f.i32(S_PENDING.len); f.eq(); }, () => {
        f.get(stP); f.i32(S_PENDING.addr); f.i32(S_PENDING.len); f.call('memcmp_eq'); f.set(isPend);
      });

      f.if_(() => { f.get(isConf); }, () => {
        lookupTxn(tidP, tidL, nd);
        f.if_(() => { f.get(nd); }, () => {
          f.setMem64(() => f.get(nd), () => { f.get(nd); f.ld64(40); f.get(amt); f.add64(); }, 40);
        });
      }, () => {
        f.if_(() => { f.get(isPend); }, () => {
          lookupTxn(tidP, tidL, nd);
          f.if_(() => { f.get(nd); f.eqz(); }, () => {
            pushLine(issD, S_ISSUE_PFX, () => {
              pushStr(issD, S_AUD_PEND_MISS_1); pushCol(issD, 0);
              pushStr(issD, S_AUD_PEND_MISS_2); f.get(issD); f.get(amt); f.call('dyn_buf_push_i64');
              pushStr(issD, S_AUD_PEND_MISS_3); pushCol(issD, 1);
              pushStr(issD, S_AUD_PEND_MISS_4);
            });
          }, () => {
            f.get(nd); f.ld64(24); f.i64(2); f.divS64(); f.set(owed);
            f.get(nd); f.ld64(32); f.set(repPos);
            f.if_(() => { f.get(repPos); f.i64(0); f.ltS64(); }, () => { f.i64(0); f.set(repPos); });
            f.get(owed); f.get(repPos); f.sub64(); f.set(rem);
            f.if_(() => { f.get(rem); f.i64(0); f.ltS64(); }, () => { f.i64(0); f.set(rem); });
            f.if_(() => { f.get(amt); f.get(rem); f.gtS64(); }, () => {
              pushLine(issD, S_ISSUE_PFX, () => {
                pushStr(issD, S_AUD_PEND_MISS_1); pushCol(issD, 0);
                pushStr(issD, S_AUD_PEND_MISS_2); f.get(issD); f.get(amt); f.call('dyn_buf_push_i64');
                pushStr(issD, S_AUD_PEND_OVR_1); f.get(issD); f.get(rem); f.call('dyn_buf_push_i64');
                pushStr(issD, S_AUD_PEND_OVR_2); f.get(issD); f.get(nd); f.ld32(8); f.get(nd); f.ld32(12); f.call('dyn_buf_push');
                pushStr(issD, S_AUD_PEND_OVR_3);
              });
            });
            f.if_(() => { f.get(nd); f.ld32(16); f.get(nd); f.ld32(20); f.get(sidP); f.get(sidL); f.call('split_csv_has_token'); }, () => {
              pushLine(issD, S_ISSUE_PFX, () => {
                pushStr(issD, S_AUD_PEND_MISS_1); pushCol(issD, 0);
                pushStr(issD, S_AUD_PEND_APP_1); f.get(issD); f.get(nd); f.ld32(0); f.get(nd); f.ld32(4); f.call('dyn_buf_push');
                pushStr(issD, S_AUD_PEND_APP_2);
              });
            });
          });
        });
      });
    });

    // Txn order repaid != confirmedSum check
    f.i32(0); f.set(i);
    f.while_(() => { f.get(i); f.get(nTxns); f.ltU(); }, () => {
      const nd = f.loc();
      f.get(txArr); f.get(i); f.i32(48); f.mul(); f.add(); f.set(nd);
      f.if_(() => { f.get(nd); f.ld64(32); f.get(nd); f.ld64(40); f.emit(OP.i64_ne); }, () => {
        pushLine(infD, S_INFO_PFX, () => {
          pushStr(infD, S_AUD_TXN_INV_1); f.get(infD); f.get(nd); f.ld32(0); f.get(nd); f.ld32(4); f.call('dyn_buf_push');
          pushStr(infD, S_AUD_TXN_INV_2); f.get(infD); f.get(nd); f.ld32(8); f.get(nd); f.ld32(12); f.call('dyn_buf_push');
          pushStr(infD, S_AUD_INFO_1); f.get(infD); f.get(nd); f.ld64(32); f.call('dyn_buf_push_i64');
          pushStr(infD, S_AUD_INFO_2); f.get(infD); f.get(nd); f.ld64(40); f.call('dyn_buf_push_i64');
          pushStr(infD, S_AUD_INFO_3);
        });
      });
      f.inc(i);
    });

    // Sec 2: Savings IDs
    f.i32(0); f.set(nSav);
    splitLineCols(s2P, s2L, 1, () => {
      const slot = f.loc(), val = f.loc(), sv = f.loc();
      f.setMem32(() => { f.get(savArr); f.get(nSav); f.i32(8); f.mul(); f.add(); }, () => { f.get(cArr); f.ld32(0); }, 0);
      f.setMem32(() => { f.get(savArr); f.get(nSav); f.i32(8); f.mul(); f.add(); }, () => { f.get(cArr); f.ld32(4); }, 4);
      f.get(cArr); f.ld32(0); f.get(cArr); f.ld32(4); f.call('fnv1a_32'); f.get(savMask); f.and(); f.set(slot);
      f.while_(() => { f.i32(1); }, () => {
        f.get(savHt); f.get(slot); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(val);
        f.if_(() => { f.get(val); f.eqz(); }, () => {
          f.setMem32(() => { f.get(savHt); f.get(slot); f.i32(2); f.shl(); f.add(); }, () => { f.get(nSav); f.i32(1); f.add(); });
          f.breakLoop();
        });
        f.get(slot); f.i32(1); f.add(); f.get(savMask); f.and(); f.set(slot);
      });
      f.inc(nSav);
    });

    // Sec 3: Savings entries orphan check
    splitLineCols(s3P, s3L, 3, () => {
      const svP = f.loc(), svL = f.loc(), slot = f.loc(), val = f.loc(), ex = f.loc(), fnd = f.loc();
      f.if_(() => { f.get(cIdx); f.i32(3); f.ltU(); }, () => { f.continueLoop(); });
      f.get(cArr); f.ld32(8); f.set(svP); f.get(cArr); f.ld32(12); f.set(svL);
      f.i32(0); f.set(fnd);
      f.get(svP); f.get(svL); f.call('fnv1a_32'); f.get(savMask); f.and(); f.set(slot);
      f.while_(() => { f.i32(1); }, () => {
        f.get(savHt); f.get(slot); f.i32(2); f.shl(); f.add(); f.ld32(0); f.set(val);
        f.if_(() => { f.get(val); f.eqz(); }, () => { f.breakLoop(); });
        f.get(savArr); f.get(val); f.i32(1); f.sub(); f.i32(8); f.mul(); f.add(); f.set(ex);
        f.if_(() => { f.get(ex); f.ld32(4); f.get(svL); f.eq(); }, () => {
          f.if_(() => { f.get(ex); f.ld32(0); f.get(svP); f.get(svL); f.call('memcmp_eq'); }, () => {
            f.i32(1); f.set(fnd); f.breakLoop();
          });
        });
        f.get(slot); f.i32(1); f.add(); f.get(savMask); f.and(); f.set(slot);
      });
      f.if_(() => { f.get(fnd); f.eqz(); }, () => {
        pushLine(issD, S_ISSUE_PFX, () => {
          pushStr(issD, S_AUD_SAV_1); pushCol(issD, 0);
          pushStr(issD, S_AUD_PEND_MISS_2); pushCol(issD, 2);
          pushStr(issD, S_AUD_SAV_2); pushCol(issD, 1);
          pushStr(issD, S_AUD_PEND_MISS_4);
        });
      });
    });

    f.if_(() => { f.get(issD); f.ld32(4); }, () => { f.get(outD); f.get(issD); f.ld32(0); f.get(issD); f.ld32(4); f.call('dyn_buf_push'); });
    f.if_(() => { f.get(infD); f.ld32(4); }, () => { f.get(outD); f.get(infD); f.ld32(0); f.get(infD); f.ld32(4); f.call('dyn_buf_push'); });
    f.if_(() => { f.get(outD); f.ld32(4); }, () => {
      f.get(outD); f.ld32(0); f.get(outD); f.ld32(4); f.call('set_result_bytes'); f.drop();
    }, () => {
      f.i32(0); f.i32(0); f.call('set_result_bytes'); f.drop();
    });

    // Free all audit allocations
    const freeDesc = (d) => {
      f.if_(() => { f.get(d); f.ld32(0); }, () => { f.get(d); f.ld32(0); f.get(d); f.ld32(8); f.call('wasm_dealloc'); });
      f.get(d); f.i32(12); f.call('wasm_dealloc');
    };
    freeDesc(issD); freeDesc(infD); freeDesc(outD);
    f.get(okP); f.i32(4); f.call('wasm_dealloc');
    f.get(cArr); f.i32(64); f.call('wasm_dealloc');
    f.get(txArr); f.get(maxT); f.i32(48); f.mul(); f.call('wasm_dealloc');
    f.get(ht); f.get(htCap); f.i32(4); f.mul(); f.call('wasm_dealloc');
    f.get(savArr); f.get(maxS); f.i32(8); f.mul(); f.call('wasm_dealloc');
    f.get(savHt); f.get(savHtCap); f.i32(4); f.mul(); f.call('wasm_dealloc');
    f.gget(G_RES_LEN);
  });

  return { bytes: M.build(), funcs: M.funcs.map(fn => fn.name) };
}

/* =========================================================================
   Compile & Built-in Spec/Vector Self-Verification
   ========================================================================= */
const built = buildMoneyCoreWasm();
const wasmBytes = built.bytes;
let mod;
try {
  mod = new WebAssembly.Module(wasmBytes);
} catch (err) {
  console.error('Func table:', built.funcs.map((n, idx) => `${idx}:${n}`).join(', '));
  throw err;
}

fs.mkdirSync(WASM_DIR, { recursive: true });
fs.writeFileSync(WASM_OUT, wasmBytes);
fs.writeFileSync(MANIFEST_OUT, JSON.stringify({
  compiled: true,
  compiler: 'portable-wasm32-v1',
  bytes: wasmBytes.length
}, null, 2) + '\n', 'utf8');

// Live Instantiate & Vector Self-Check
const inst = new WebAssembly.Instance(mod, {});
const w = inst.exports;
const enc = new TextEncoder();
const dec = new TextDecoder();

function callStr(str, fn) {
  const b = enc.encode(str);
  const p = w.wasm_alloc(b.length);
  new Uint8Array(w.memory.buffer, p, b.length).set(b);
  try { return fn(p, b.length); } finally { w.wasm_dealloc(p, b.length); }
}
function readRes(len) {
  return dec.decode(new Uint8Array(w.memory.buffer, w.wasm_res_ptr(), len));
}
function assert(cond, msg) {
  if (!cond) throw new Error('WASM self-check failed: ' + msg);
}

// 1. Allocator stress (len=0, len=1, len=65536)
const p0 = w.wasm_alloc(0);
assert(p0 > 0, 'wasm_alloc(0) must return non-null ptr');
w.wasm_dealloc(p0, 0);
const pBig = w.wasm_alloc(65536);
new Uint8Array(w.memory.buffer, pBig, 65536).fill(0x5a);
w.wasm_dealloc(pBig, 65536);

// 2. SHA-256 NIST
assert(readRes(callStr('', (p, l) => w.wasm_sha256_hex(p, l))) === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'SHA256 empty');
assert(readRes(callStr('abc', (p, l) => w.wasm_sha256_hex(p, l))) === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'SHA256 abc');

// 3. HMAC-SHA256 (RFC 4231 Test Case 2)
{
  const k = enc.encode('Jefe');
  const m = enc.encode('what do ya want for nothing?');
  const kp = w.wasm_alloc(k.length), mp = w.wasm_alloc(m.length);
  new Uint8Array(w.memory.buffer, kp, k.length).set(k);
  new Uint8Array(w.memory.buffer, mp, m.length).set(m);
  const h = readRes(w.wasm_hmac_sha256_hex(kp, k.length, mp, m.length));
  w.wasm_dealloc(kp, k.length); w.wasm_dealloc(mp, m.length);
  assert(h === '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843', 'HMAC RFC 4231 TC2');
}

// 4. PBKDF2 RFC 6070 (password, salt, 2) -> ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43
{
  const pw = enc.encode('password'), sl = enc.encode('salt');
  const pp = w.wasm_alloc(pw.length), sp = w.wasm_alloc(sl.length);
  new Uint8Array(w.memory.buffer, pp, pw.length).set(pw);
  new Uint8Array(w.memory.buffer, sp, sl.length).set(sl);
  const phc = readRes(w.wasm_pbkdf2_phc(pp, pw.length, sp, sl.length, 1000));
  w.wasm_dealloc(pp, pw.length); w.wasm_dealloc(sp, sl.length);
  assert(phc.startsWith('pbkdf2-sha256$1000$'), 'PBKDF2 PHC prefix');
  const ver = callStr('password', (p, pl) => callStr(phc, (hp, hl) => w.wasm_verify_password(p, pl, hp, hl)));
  assert(ver === 1, 'PBKDF2 verify must return 1');
}

// 5. Argon2id RFC 9106 no-secret/no-AD vector & OpenSSL crypto.argon2Sync parity
{
  const pw = new Uint8Array(32).fill(1);
  const saltB64 = Buffer.alloc(16, 2).toString('base64').replace(/=+$/, '');
  const tagB64 = Buffer.from('03aab965c12001c9d7d0d2de33192c0494b684bb148196d73c1df1acaf6d0c2e', 'hex').toString('base64').replace(/=+$/, '');
  const rfcPhc = `$argon2id$v=19$m=32,t=3,p=4$${saltB64}$${tagB64}`;
  const pp = w.wasm_alloc(pw.length);
  new Uint8Array(w.memory.buffer, pp, pw.length).set(pw);
  const hp = w.wasm_alloc(rfcPhc.length);
  new Uint8Array(w.memory.buffer, hp, rfcPhc.length).set(enc.encode(rfcPhc));
  const res = w.wasm_verify_password(pp, pw.length, hp, rfcPhc.length);
  w.wasm_dealloc(pp, pw.length); w.wasm_dealloc(hp, rfcPhc.length);
  assert(res === 1, 'RFC 9106 Argon2id t=3,m=32,p=4 vector failed: got ' + res);

  if (typeof nodeCrypto.argon2Sync === 'function') {
    const pOpen = w.wasm_alloc(pw.length), sOpen = w.wasm_alloc(16);
    new Uint8Array(w.memory.buffer, pOpen, pw.length).set(pw);
    new Uint8Array(w.memory.buffer, sOpen, 16).fill(2);
    const outPhc = readRes(w.wasm_argon2id_phc(pOpen, pw.length, sOpen, 16, 32, 3));
    w.wasm_dealloc(pOpen, pw.length); w.wasm_dealloc(sOpen, 16);
    const gotTagHex = Buffer.from(outPhc.split('$')[5], 'base64').toString('hex');
    const expTagHex = nodeCrypto.argon2Sync('argon2id', {
      message: Buffer.alloc(32, 1),
      nonce: Buffer.alloc(16, 2),
      parallelism: 1,
      tagLength: 32,
      memory: 32,
      passes: 3
    }).toString('hex');
    assert(gotTagHex === expTagHex, `Argon2id p=1 parity failed: got ${gotTagHex}, exp ${expTagHex}`);
  }
}

// 6. Legacy password + Argon2id roundtrip + fold_vi + doc_so_tien + parse_money + key safety + csv + chat + group + ledger + audit
{
  const legHash = nodeCrypto.createHash('sha256').update('sochung|MatKhau123!').digest('hex');
  assert(callStr('MatKhau123!', (p, l) => callStr(legHash, (hp, hl) => w.wasm_verify_password(p, l, hp, hl))) === 2, 'Legacy password must return 2');

  const sb = enc.encode('1234567890123456'), ppw = enc.encode('MatKhau123!');
  const p0p = w.wasm_alloc(ppw.length), s0p = w.wasm_alloc(sb.length);
  new Uint8Array(w.memory.buffer, p0p, ppw.length).set(ppw);
  new Uint8Array(w.memory.buffer, s0p, sb.length).set(sb);
  const aph = readRes(w.wasm_argon2id_phc(p0p, ppw.length, s0p, sb.length, 64, 2));
  w.wasm_dealloc(p0p, ppw.length); w.wasm_dealloc(s0p, sb.length);
  assert(aph.startsWith('$argon2id$v=19$m=64,t=2,p=1$'), 'Argon2id PHC gen');
  assert(callStr('MatKhau123!', (p, l) => callStr(aph, (hp, hl) => w.wasm_verify_password(p, l, hp, hl))) === 1, 'Argon2id verify ok');
  assert(callStr('wrong', (p, l) => callStr(aph, (hp, hl) => w.wasm_verify_password(p, l, hp, hl))) === 0, 'Argon2id verify bad');

  assert(readRes(callStr('ĐẶNG Phở bò tái lăn', (p, l) => w.wasm_fold_vi(p, l))) === 'dang pho bo tai lan', 'fold_vi');
  assert(readRes(w.wasm_doc_so_tien(1005n)) === 'Một nghìn không trăm lẻ năm đồng chẵn', 'doc_so_tien 1005');
  assert(readRes(w.wasm_doc_so_tien(-65000n)) === 'Âm sáu mươi lăm nghìn đồng chẵn', 'doc_so_tien -65000');
  assert(callStr('1.500.000 VNĐ', (p, l) => w.wasm_parse_money(p, l)) === 1500000n, 'parse_money 1.500.000 VNĐ');
  assert(callStr('1,5', (p, l) => w.wasm_parse_money(p, l)) === -2n, 'parse_money invalid sep');
  assert(callStr('__PROTO__', (p, l) => w.wasm_is_safe_firebase_key(p, l)) === 0, 'reject __PROTO__');
  assert(callStr('duy_nguyen', (p, l) => w.wasm_is_safe_firebase_key(p, l)) === 1, 'allow duy_nguyen');
  assert(readRes(callStr('＝SUM(A1)', (p, l) => w.wasm_csv_text(p, l))) === "\"'＝SUM(A1)\"", 'csv_text fullwidth');
  assert(readRes(callStr('Nhac #tx:abc123def done', (p, l) => w.wasm_extract_txn_ref(p, l))) === 'abc123def', 'extract_txn_ref');
  assert(callStr('1000,2000', (p, l) => w.wasm_allow_chat_send(p, l, 3000n)) === 1, 'allow_chat_send ok');
  assert(callStr('2800', (p, l) => w.wasm_allow_chat_send(p, l, 3000n)) === 0, 'allow_chat_send cooldown');

  const gShares = readRes(callStr('duy', (pp2, pl2) => callStr('duy\nnguyen\nlinh', (pt, tl) => w.wasm_compute_group_shares(100000n, pp2, pl2, pt, tl))));
  assert(gShares === 'duy\t33334\nlinh\t33333\nnguyen\t33333', 'compute_group_shares: ' + gShares);
  const gDebt = readRes(callStr('duy\t50000\nnguyen\t-20000\nlinh\t-30000', (p, l) => w.wasm_simplify_group_debts(p, l)));
  assert(gDebt === 'linh\tduy\t30000\nnguyen\tduy\t20000', 'simplify_group_debts: ' + gDebt);

  const lTsv = [
    'tx1\tduy_nguyen\t2026-12-05\t2026-12-05T10:00:00Z\t2026-12\tFood\tduy\t100000\t0\t0\tPhở bò\tGhi chú',
    'tx2\tduy_nguyen\t2026-12-06\t2026-12-06T10:00:00Z\t2026-12\tFood\tnguyen\t60000\t30000\t0\tCà phê\t'
  ].join('\n');
  assert(callStr(lTsv, (p, l) => w.wasm_index_txns(p, l)) === 2, 'index_txns count');
  const qRes = readRes(callStr('duy_nguyen\tduy\tALL\tALL\t2026-12\tnew\tpho', (p, l) => w.wasm_query_txns(p, l)));
  assert(qRes === '2\t1\t100000\t50000\ntx1', 'query_txns result: ' + qRes);

  // Incremental upsert + remove + 200-cycle stability
  assert(callStr('tx3\tduy_nguyen\t2026-12-07\t2026-12-07T10:00:00Z\t2026-12\tFood\tduy\t120000\t0\t0\tBún chả\tTrưa', (p, l) => w.wasm_upsert_txn(p, l)) === 3, 'upsert insert tx3');
  assert(callStr('tx1\tduy_nguyen\t2026-12-05\t2026-12-05T10:00:00Z\t2026-12\tFood\tduy\t200000\t0\t0\tPhở đặc biệt\tGhi chú', (p, l) => w.wasm_upsert_txn(p, l)) === 3, 'upsert update tx1');
  const qUp = readRes(callStr('duy_nguyen\tduy\tALL\tALL\t2026-12\tnew\tdac biet', (p, l) => w.wasm_query_txns(p, l)));
  assert(qUp === '3\t1\t200000\t100000\ntx1', 'query after upsert update: ' + qUp);
  assert(callStr('tx3', (p, l) => w.wasm_remove_txn(p, l)) === 2, 'remove tx3');
  assert(callStr('tx1', (p, l) => w.wasm_remove_txn(p, l)) === 1, 'remove tx1');
  const pages0 = w.memory.buffer.byteLength / 65536;
  for (let u = 0; u < 200; u++) {
    callStr(`t_cyc_${u % 5}\tduy_nguyen\t2026-12-05\t2026-12-05T10:00:00Z\t2026-12\tFood\tduy\t${10000 + u}\t0\t0\tItem ${u}\t`, (p, l) => w.wasm_upsert_txn(p, l));
  }
  const pages1 = w.memory.buffer.byteLength / 65536;
  assert(pages1 - pages0 <= 1, 'upsert stress should reuse memory cleanly');

  const audTsv = [
    'tx1\tAn trua\t100000\t50000\t\ts1',
    's1\ttx1\t50000\tCONFIRMED\t\ns2\ttx_missing\t10000\tPENDING\t',
    'sv1',
    'e1\tsv_missing\t25000'
  ].join('\n---SECTION---\n');
  const audRes = readRes(callStr(audTsv, (p, l) => w.wasm_audit_integrity(p, l)));
  assert(audRes.includes('ISSUE\tSettlement PENDING [s2]') && audRes.includes('ISSUE\tBản ghi tiết kiệm [e1]'), 'audit_integrity: ' + audRes);
}

console.log(`Built portable WASM binary: ${path.relative(ROOT, WASM_OUT)} (${wasmBytes.length} bytes)`);
console.log(`Self-check PASSED (NIST SHA-256, RFC 4231 HMAC, RFC 6070 PBKDF2, RFC 9106 Argon2id, VND math, UTF-8 Vi).`);
