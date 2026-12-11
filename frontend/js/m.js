/* =========================================================================
   Sổ chung — ứng dụng chia đôi chi tiêu cho đúng hai người (mở rộng pairwise,
   nhóm, sổ tiết kiệm, ngân sách). Bản cập nhật v8 (APP_VERSION = 15).
   Mọi số tiền là số nguyên VND. Không dùng float cho tiền.
   Lưu trữ: capability `db` của artifact nếu có (môi trường Claude);
   nếu không thì dùng Firebase Realtime Database (window.FIREBASE_STORE,
   khởi tạo trong index.html); chỉ dùng localStorage khi URL có ?local=1.
   ========================================================================= */

(function(){
'use strict';

const _isLoopbackHost = typeof location === 'undefined'
  || !location.hostname
  || location.hostname === 'localhost'
  || location.hostname === '127.0.0.1'
  || location.hostname === '[::1]'
  || location.hostname === '::1';
const _isTestEnv = (typeof process !== 'undefined' && !!(process.versions && process.versions.node))
  || (typeof globalThis !== 'undefined' && globalThis.__SOCHUNG_PROD__ !== true
      && typeof location !== 'undefined' && _isLoopbackHost
      && new URLSearchParams(location.search).get('selftest') === '1');

const APP_VERSION = 15;
const MAX_AMOUNT = 100000000000; // 100 tỷ ₫ [D-01]
const MIN_PW_LEN = 8;            // [S-04]
const PBKDF2_ITER = 250000;      // [S-04, 8.3]
const WRITE_TIMEOUT_MS = 15000;  // [C-07, K9]

// PEOPLE: fallback cứng chỉ dùng khi chưa có dữ liệu `users` nào tải về
const PEOPLE = {
  duy:    { username:'duy',    name:'Duy',    role:'ADMIN' },
  nguyen: { username:'nguyen', name:'Nguyen', role:'USER'  },
};
const CATEGORIES = ['Food','Drinks','Transport','Entertainment','Shopping','Bills','Other'];
const CAT_VI = {Food:'Ăn uống',Drinks:'Đồ uống',Transport:'Di chuyển',Entertainment:'Giải trí',Shopping:'Mua sắm',Bills:'Hóa đơn',Other:'Khác'};
const CAT_IC = {Food:'ic-cat-food',Drinks:'ic-cat-drinks',Transport:'ic-cat-transport',Entertainment:'ic-cat-fun',Shopping:'ic-cat-shop',Bills:'ic-cat-bills',Other:'ic-cat-other'};

/* ===== V4 · [K8] Tiện ích định dạng tiền, thời gian địa phương, ID & chuỗi ===== */
const _vndFmt = new Intl.NumberFormat('vi-VN');
const vnd = n => {
  const num = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(num)) return '—';
  const r = Math.round(num);
  return _vndFmt.format(Object.is(r, -0) ? 0 : r) + ' ₫';
};
const fmtInputNum = n => {
  const num = Number(n);
  if (!Number.isSafeInteger(num) || num <= 0) return '';
  return String(num).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
};

// [K8, T-01] Ngày/tháng theo giờ địa phương (thay thế hoàn toàn todayISO UTC)
function localISODate(d = new Date()){
  const x = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(x.getTime())) return localISODate(new Date());
  const y = x.getFullYear();
  const m = String(x.getMonth() + 1).padStart(2, '0');
  const day = String(x.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function localMonthKey(d = new Date()){
  return localISODate(d).slice(0, 7);
}
function relativeISODate(offsetDays = 0, baseDate = new Date()){
  const d = baseDate instanceof Date ? new Date(baseDate.getTime()) : new Date(baseDate);
  d.setDate(d.getDate() + Math.trunc(Number(offsetDays) || 0));
  return localISODate(d);
}
// [T-02] Chuẩn hoá mọi chuỗi ngày ('YYYY-MM-DD' hoặc ISO UTC) về tháng địa phương 'YYYY-MM'
function monthKeyOf(isoOrDate){
  const s = String(isoOrDate || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.slice(0, 7);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 7);
  return localMonthKey(d);
}

// [K8, R-06] Lấy ký tự đầu an toàn với Unicode surrogate pairs / emoji
function initial(name){
  const s = String(name || '').trim();
  if (!s) return '?';
  const chars = Array.from(s);
  return chars[0] || '?';
}

// [K8, T-04] Thời gian ISO có cộng độ lệch đồng hồ server Firebase
const now = () => {
  const db = (typeof Store !== 'undefined' && Store) ? Store.db : null;
  const off = (db && typeof db.serverOffset === 'function')
    ? (db.serverOffset() || 0) : 0;
  return new Date(Date.now() + off).toISOString();
};

// [K8] Sinh ID ngẫu nhiên an toàn bằng crypto.getRandomValues, khớp ^[a-z0-9]{6,40}$
function rid(){
  const ts = Date.now().toString(36);
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues){
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 8; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let tail = '';
  for (let i = 0; i < bytes.length; i++) tail += alphabet[bytes[i] % 36];
  return ts + tail;
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const el = id => typeof document !== 'undefined' ? document.getElementById(id) : null;

const _viDateFmt = typeof Intl !== 'undefined' ? new Intl.DateTimeFormat('vi-VN', {day:'2-digit', month:'short', year:'numeric'}) : null;
const _viDtDateFmt = typeof Intl !== 'undefined' ? new Intl.DateTimeFormat('vi-VN', {day:'2-digit', month:'2-digit'}) : null;
const _viDtTimeFmt = typeof Intl !== 'undefined' ? new Intl.DateTimeFormat('vi-VN', {hour:'2-digit', minute:'2-digit'}) : null;

function fmtDate(d){
  if (!d) return '—';
  const s = String(d).trim();
  const x = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T00:00:00' : s);
  if (Number.isNaN(x.getTime())) return '—';
  return _viDateFmt ? _viDateFmt.format(x) : x.toLocaleDateString('vi-VN', {day:'2-digit', month:'short', year:'numeric'});
}
function fmtDT(d){
  if (!d) return '—';
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return '—';
  return (_viDtDateFmt ? _viDtDateFmt.format(x) : x.toLocaleDateString('vi-VN', {day:'2-digit', month:'2-digit'})) + ' ' +
         (_viDtTimeFmt ? _viDtTimeFmt.format(x) : x.toLocaleTimeString('vi-VN', {hour:'2-digit', minute:'2-digit'}));
}
/* ===== /V4 ===== */

/* ===== V4 · [K3] Mô-đun kiểm tra & làm sạch dữ liệu V ===== */
const RESERVED_USERNAMES = new Set([
  '__proto__','constructor','prototype','toString','valueOf','hasOwnProperty',
  'system','admin','root','null','undefined','nan','true','false','local','all'
]);

const V = {
  // [D-01, Phụ lục A.1] Phân tích số tiền nguyên VND nghiêm ngặt (ưu tiên Rust WASM bridge)
  money(input){
    if (typeof input !== 'number' && typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.parseMoneyVnd === 'function'){
      return globalThis.MONEY_RUST.parseMoneyVnd(input);
    }
    if (typeof input === 'number'){
      if (!Number.isSafeInteger(input)) return { ok:false, value:0, error:'Chỉ nhập số nguyên VND' };
      if (input <= 0) return { ok:false, value:0, error:'Số tiền phải lớn hơn 0' };
      if (input > MAX_AMOUNT) return { ok:false, value:0, error:'Số tiền vượt giới hạn (tối đa 100 tỷ ₫)' };
      return { ok:true, value:input, error:'' };
    }
    let s = String(input ?? '').trim();
    // Bỏ hậu tố tiền tệ (vnđ, vnd, ₫, đ, d) ở cuối chuỗi
    s = s.replace(/\s*(?:vnđ|vnd|₫|đ|d)\s*$/i, '').trim();
    if (!s) return { ok:false, value:0, error:'Hãy nhập số tiền' };
    // Chỉ cho phép chữ số ASCII 0-9, khoảng trắng, dấu chấm, dấu phẩy
    if (!/^[0-9., ]+$/.test(s)) return { ok:false, value:0, error:'Chỉ nhập số nguyên VND' };
    const hasDot = s.includes('.');
    const hasComma = s.includes(',');
    const hasSpace = s.includes(' ');
    const sepCount = (hasDot ? 1 : 0) + (hasComma ? 1 : 0) + (hasSpace ? 1 : 0);
    if (sepCount > 1) return { ok:false, value:0, error:'Chỉ nhập số nguyên VND' };
    let digits = s;
    if (sepCount === 1){
      const sep = hasDot ? '.' : (hasComma ? ',' : ' ');
      const parts = s.split(sep);
      if (parts.length < 2) return { ok:false, value:0, error:'Chỉ nhập số nguyên VND' };
      if (!/^\d{1,3}$/.test(parts[0])) return { ok:false, value:0, error:'Chỉ nhập số nguyên VND' };
      for (let i = 1; i < parts.length; i++){
        if (!/^\d{3}$/.test(parts[i])) return { ok:false, value:0, error:'Chỉ nhập số nguyên VND' };
      }
      digits = parts.join('');
    } else {
      if (!/^\d+$/.test(digits)) return { ok:false, value:0, error:'Chỉ nhập số nguyên VND' };
    }
    if (digits.length > 15) return { ok:false, value:0, error:'Số tiền vượt giới hạn' };
    const val = Number(digits);
    if (!Number.isSafeInteger(val)) return { ok:false, value:0, error:'Số tiền vượt giới hạn' };
    if (val <= 0) return { ok:false, value:0, error:'Số tiền phải lớn hơn 0' };
    if (val > MAX_AMOUNT) return { ok:false, value:0, error:'Số tiền vượt giới hạn (tối đa 100 tỷ ₫)' };
    return { ok:true, value:val, error:'' };
  },
  // [A-02] Cho phép rỗng hoặc "0" ở các trường hạn mức/mục tiêu tuỳ chọn
  moneyOptional(input){
    const s = String(input ?? '').trim();
    if (!s || s === '0') return { ok:true, value:0, error:'' };
    return V.money(s);
  },
  // [T-03] Kiểm tra ngày YYYY-MM-DD có thật trên lịch và nằm trong khoảng cho phép
  date(str, opts = {}){
    const s = String(str ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return { ok:false, value:'', error:'Ngày không hợp lệ (YYYY-MM-DD)' };
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() + 1 !== m || dt.getDate() !== d){
      return { ok:false, value:'', error:'Ngày không tồn tại trên lịch' };
    }
    const min = opts.min || '2000-01-01';
    const maxDate = new Date();
    maxDate.setDate(maxDate.getDate() + 366);
    const max = opts.max || localISODate(maxDate);
    if (s < min || s > max) return { ok:false, value:'', error:`Ngày phải nằm trong khoảng ${min} đến ${max}` };
    return { ok:true, value:s, error:'' };
  },
  month(str){
    const s = String(str ?? '').trim();
    if (!/^\d{4}-\d{2}$/.test(s)) return { ok:false, value:'', error:'Tháng không hợp lệ (YYYY-MM)' };
    const [y, m] = s.split('-').map(Number);
    if (y < 2000 || y > 2100 || m < 1 || m > 12) return { ok:false, value:'', error:'Tháng không hợp lệ' };
    return { ok:true, value:s, error:'' };
  },
  // [S-07] Chuẩn hoá NFC, lọc ký tự điều khiển / đảo chiều văn bản / zero-width
  text(str, { max = 80, multiline = false } = {}){
    let s = String(str ?? '');
    if (typeof s.normalize === 'function') s = s.normalize('NFC');
    // Bỏ ký tự điều khiển (trừ \n nếu multiline), ký tự bidi U+202A-202E, U+2066-2069, zero-width U+200B-200F, U+FEFF
    s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\uFEFF\u202A-\u202E\u2066-\u2069]/g, '');
    if (multiline){
      s = s.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    } else {
      s = s.replace(/\s+/g, ' ').trim();
    }
    if (s.length > max) s = Array.from(s).slice(0, max).join('');
    return s;
  },
  // [S-07, Phụ lục A.2] Quy tắc cho tài khoản MỚI (tài khoản cũ đã tồn tại vẫn cho đăng nhập)
  username(str){
    const s = String(str ?? '').trim().toLowerCase();
    if (!/^[a-z0-9]{2,20}$/.test(s)){
      return { ok:false, value:'', error:'Tên đăng nhập mới chỉ gồm chữ thường a-z và số 0-9 (2–20 ký tự, không có dấu gạch dưới).' };
    }
    if (RESERVED_USERNAMES.has(s)){
      return { ok:false, value:'', error:'Tên đăng nhập này thuộc danh sách hệ thống, vui lòng chọn tên khác.' };
    }
    return { ok:true, value:s, error:'' };
  },
  id(str){
    const s = String(str ?? '').trim();
    const ok = /^[a-z0-9_]{1,64}$/i.test(s) && !RESERVED_USERNAMES.has(s.toLowerCase());
    return { ok, value: ok ? s : '' };
  },
  enum(v, list){
    return list.includes(v);
  },
  // [F-09, R-02] Chuỗi không dấu phục vụ tìm kiếm tiếng Việt (ưu tiên Rust WASM)
  fold(str){
    if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && globalThis.MONEY_RUST.isWasmLoaded()){
      const w = globalThis.MONEY_RUST.foldVi(str);
      if (w !== null) return w;
    }
    let s = String(str ?? '');
    if (typeof s.normalize === 'function') s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return s.replace(/đ/g, 'd').replace(/Đ/g, 'd').toLowerCase().trim();
  }
};

// Lớp bọc tương thích ngược cho parseAmount [D-01]
function parseAmount(v){
  const r = V.money(v);
  return r.ok ? r.value : 0;
}
/* ===== /V4 ===== */
/* ===== V4 · [K4, D-09, D-10] Tiện ích cặp Pair, chia tiền & Chuẩn hoá bản ghi Norm ===== */
function makePairId(a, b){
  return [String(a || '').trim().toLowerCase(), String(b || '').trim().toLowerCase()].sort().join('_');
}

const Pair = {
  id(a, b){ return makePairId(a, b); },
  // [D-09] Một nguồn duy nhất để tách pair_id, chịu được username cũ có dấu '_'
  members(pid){
    const s = String(pid || 'duy_nguyen').trim();
    const known = u => !!(u && ((Data && Data.usersById && Object.prototype.hasOwnProperty.call(Data.usersById, u)) || Object.prototype.hasOwnProperty.call(PEOPLE, u)));
    const idxs = [];
    for (let i = 1; i < s.length - 1; i++){
      if (s[i] === '_') idxs.push(i);
    }
    if (!idxs.length) return ['duy', 'nguyen'];
    if (idxs.length === 1){
      return [s.slice(0, idxs[0]), s.slice(idxs[0] + 1)];
    }
    // Ưu tiên vị trí tách mà cả 2 vế đều là username đã biết và sắp xếp đúng thứ tự
    for (const pos of idxs){
      const left = s.slice(0, pos), right = s.slice(pos + 1);
      if (known(left) && known(right) && left <= right) return [left, right];
    }
    for (const pos of idxs){
      const left = s.slice(0, pos), right = s.slice(pos + 1);
      if (known(left) && known(right)) return [left, right];
    }
    for (const pos of idxs){
      const left = s.slice(0, pos), right = s.slice(pos + 1);
      if (known(left) || known(right)) return [left, right];
    }
    return [s.slice(0, idxs[0]), s.slice(idxs[0] + 1)];
  }
};

const other = u => {
  if (peer && (u === me?.username || u === peer)) return u === me.username ? peer : me.username;
  return u === 'duy' ? 'nguyen' : 'duy';
};
function otherOf(u, pairId){
  const [a, b] = Pair.members(pairId || 'duy_nguyen');
  return u === a ? b : a;
}
const nameOf = u => {
  if (!u) return '—';
  const rec = (Data && Data.usersById && Object.prototype.hasOwnProperty.call(Data.usersById, u)) ? Data.usersById[u] : null;
  const p = Object.prototype.hasOwnProperty.call(PEOPLE, u) ? PEOPLE[u] : null;
  return (rec && rec.name) || (p && p.name) || String(u);
};

// Quy tắc chia bất biến: người ứng tiền nhận phần lẻ (ceil), người còn lại floor.
function split(amount, paidBy, pairId){
  const raw = Number(amount);
  const a = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
  const payer = Math.ceil(a / 2), rest = a - payer;
  const partner = otherOf(paidBy, pairId);
  return { [paidBy]: payer, [partner]: rest };
}
const pairIdOf = t => (t && t.pair_id) ? t.pair_id : 'duy_nguyen';
const owedOf = t => {
  if (!t) return 0;
  const pid = pairIdOf(t);
  return split(t.amount, t.paid_by, pid)[otherOf(t.paid_by, pid)] || 0;
};
const remainOf = t => {
  if (!t) return 0;
  const rep = Number.isFinite(Number(t.repaid)) ? Math.max(0, Math.trunc(Number(t.repaid))) : 0;
  return Math.max(0, owedOf(t) - rep);
};
function statusOf(t){
  const r = remainOf(t);
  const rep = Number.isFinite(Number(t?.repaid)) ? Math.max(0, Math.trunc(Number(t.repaid))) : 0;
  if (r === 0) return 'SETTLED';
  if (rep > 0) return 'PARTIALLY_SETTLED';
  return 'OPEN';
}
const STATUS_VI = {OPEN:'Chưa trả',PARTIALLY_SETTLED:'Trả một phần',SETTLED:'Đã xong'};

// [K4, D-10] Chuẩn hoá bản ghi khi đọc từ DB (tuyệt đối KHÔNG ghi ngược bản ghi đã chuẩn hoá vào DB)
const ROLES = ['ADMIN','SSS_VIP','VIP','USER'];
const roleValid = r => ROLES.includes(r) ? r : 'USER';

const Norm = {
  user(row){
    if (!row || typeof row !== 'object') return null;
    const id = String(row.id || row.username || '').trim().toLowerCase();
    return {
      ...row,
      id,
      username: id,
      name: String(row.name || id),
      role: roleValid(row.role),
      must_change_pw: !!row.must_change_pw,
      group_quota_used: Number.isFinite(Number(row.group_quota_used)) ? Math.max(0, Math.trunc(Number(row.group_quota_used))) : 0
    };
  },
  txn(row){
    if (!row || typeof row !== 'object') return null;
    const reasons = [];
    const pid = String(row.pair_id || 'duy_nguyen').trim();
    const [pa, pb] = Pair.members(pid);
    const amt = Number(row.amount);
    if (!Number.isSafeInteger(amt) || amt <= 0 || amt > MAX_AMOUNT) reasons.push('amount_invalid');
    const paidBy = String(row.paid_by || '').trim();
    if (paidBy !== pa && paidBy !== pb) reasons.push('paid_by_outside_pair');
    const rawRepaid = row.repaid === undefined || row.repaid === null ? 0 : Number(row.repaid);
    const repaid = Number.isFinite(rawRepaid) ? Math.max(0, Math.trunc(rawRepaid)) : 0;
    if (!Number.isSafeInteger(rawRepaid) || rawRepaid < 0) reasons.push('repaid_invalid');
    const owed = (Number.isSafeInteger(amt) && amt > 0) ? Math.floor(amt / 2) : 0;
    if (owed > 0 && repaid > owed) reasons.push('repaid_exceeds_owed');
    const cat = CATEGORIES.includes(row.category) ? row.category : 'Other';
    return {
      ...row,
      title: String(row.title ?? '—'),
      category: cat,
      amount: Number.isSafeInteger(amt) && amt > 0 ? amt : 0,
      paid_by: paidBy,
      pair_id: pid,
      repaid,
      note: String(row.note ?? ''),
      date: String(row.date || (row.created_at ? String(row.created_at).slice(0, 10) : '')),
      applied_settlements: (row.applied_settlements && typeof row.applied_settlements === 'object') ? row.applied_settlements : {},
      pending_sid: row.pending_sid || null,
      _invalid: reasons.length ? reasons : null
    };
  },
  settlement(row){
    if (!row || typeof row !== 'object') return null;
    const reasons = [];
    const amt = Number(row.amount);
    if (!Number.isSafeInteger(amt) || amt <= 0 || amt > MAX_AMOUNT) reasons.push('amount_invalid');
    const st = row.status || 'CONFIRMED';
    if (!['PENDING','CONFIRMED','REJECTED'].includes(st)) reasons.push('status_invalid');
    return {
      ...row,
      pair_id: String(row.pair_id || 'duy_nguyen').trim(),
      amount: Number.isSafeInteger(amt) && amt > 0 ? amt : 0,
      status: ['PENDING','CONFIRMED','REJECTED'].includes(st) ? st : 'CONFIRMED',
      note: String(row.note ?? ''),
      _invalid: reasons.length ? reasons : null
    };
  },
  friendship(row){
    if (!row || typeof row !== 'object') return null;
    const ua = String(row.user_a || '').trim().toLowerCase();
    const ub = String(row.user_b || '').trim().toLowerCase();
    const expectedId = (ua && ub) ? Pair.id(ua, ub) : '';
    const reasons = [];
    if (!ua || !ub || ua === ub || (row.id && row.id !== expectedId)) reasons.push('friendship_id_mismatch');
    return {
      ...row,
      user_a: ua,
      user_b: ub,
      status: row.status === 'ACCEPTED' ? 'ACCEPTED' : 'PENDING',
      _invalid: reasons.length ? reasons : null
    };
  },
  group(row){
    if (!row || typeof row !== 'object') return null;
    return {
      ...row,
      name: String(row.name ?? 'Nhóm'),
      members: (row.members && typeof row.members === 'object') ? row.members : {}
    };
  },
  groupTxn(row){
    if (!row || typeof row !== 'object') return null;
    const reasons = [];
    const amt = Number(row.amount);
    if (!Number.isSafeInteger(amt) || amt <= 0 || amt > MAX_AMOUNT) reasons.push('amount_invalid');
    const shares = (row.shares && typeof row.shares === 'object') ? row.shares : {};
    const sumShares = Object.values(shares).reduce((s, v) => s + (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0), 0);
    if (Number.isSafeInteger(amt) && amt > 0 && sumShares !== amt) reasons.push('shares_sum_mismatch');
    return {
      ...row,
      title: String(row.title ?? '—'),
      amount: Number.isSafeInteger(amt) && amt > 0 ? amt : 0,
      category: CATEGORIES.includes(row.category) ? row.category : 'Other',
      participants: (row.participants && typeof row.participants === 'object') ? row.participants : {},
      shares,
      paid_status: (row.paid_status && typeof row.paid_status === 'object') ? row.paid_status : {},
      _invalid: reasons.length ? reasons : null
    };
  },
  saving(row){
    if (!row || typeof row !== 'object') return null;
    const t = Number(row.target_amount || 0);
    return {
      ...row,
      name: String(row.name ?? 'Mục tiêu'),
      target_amount: Number.isFinite(t) && t > 0 ? Math.trunc(t) : 0,
      note: String(row.note ?? ''),
      closed: !!row.closed
    };
  },
  entry(row){
    if (!row || typeof row !== 'object') return null;
    const amt = Number(row.amount);
    const type = row.type === 'WITHDRAW' ? 'WITHDRAW' : (row.type === 'DEPOSIT' ? 'DEPOSIT' : 'INVALID');
    const reasons = [];
    if (!Number.isSafeInteger(amt) || amt <= 0) reasons.push('amount_invalid');
    if (type === 'INVALID') reasons.push('type_invalid');
    return {
      ...row,
      amount: Number.isSafeInteger(amt) && amt > 0 ? amt : 0,
      type: type === 'INVALID' ? 'DEPOSIT' : type,
      note: String(row.note ?? ''),
      _invalid: reasons.length ? reasons : null
    };
  },
  budget(row){
    if (!row || typeof row !== 'object') return null;
    const lim = Number(row.limit_amount || 0);
    return {
      ...row,
      limit_amount: Number.isFinite(lim) && lim > 0 ? Math.trunc(lim) : 0
    };
  }
};
/* ===== /V4 ===== */

/* ===== V4 · [K2, K7, B-01, C-07] Lớp Store mở rộng, khoá once() & biên lỗi ===== */
const LS = 'sochung.v1';
const _diagErrors = [];
function recordDiagError(ctx, err){
  const msg = err && (err.message || err.code || String(err));
  _diagErrors.unshift({ at: now(), ctx: String(ctx || 'app'), msg: String(msg || 'Lỗi không xác định') });
  if (_diagErrors.length > 20) _diagErrors.length = 20;
}

function friendlyError(e){
  const code = String((e && (e.code || e.message)) || '').toLowerCase();
  if (code.includes('timeout')) return 'Chưa xác nhận được do mạng chậm, vui lòng kiểm tra lại sau.';
  if (code.includes('permission') || code.includes('denied')) return 'Bạn không có quyền thực hiện thao tác này.';
  if (code.includes('network') || code.includes('offline') || code.includes('unavailable')) return 'Mất kết nối mạng, vui lòng thử lại.';
  if (e && e.userMsg) return e.userMsg;
  return 'Có lỗi xảy ra, vui lòng thử lại.';
}

let _toastTimer = 0;
function toast(msg, explicitTone){
  const r = el('toastRoot');
  if (!r) return;
  if (_toastTimer) clearTimeout(_toastTimer);
  const s = String(msg ?? '');
  const low = s.toLowerCase();
  let tone = '';
  if (explicitTone === 'err' || explicitTone === 'ok'){
    tone = ' ' + explicitTone;
  } else if (explicitTone !== 'info'){
    const isErr = /(không|chưa thể|lỗi|mất kết nối|tạm khóa|vượt|hủy|từ chối)/.test(low) && !low.startsWith('đã ');
    const isOk = /^(đã |chào mừng)/.test(low) || low.includes('thành công');
    tone = isErr ? ' err' : (isOk ? ' ok' : '');
  }
  r.innerHTML = `<div class="toast${tone}"><i class="toast-dot" aria-hidden="true"></i><span>${esc(s)}</span></div>`;
  _toastTimer = setTimeout(() => { r.innerHTML = ''; _toastTimer = 0; }, 2900);
}

const _inflight = new Set();
async function once(key, fn, btn){
  if (_inflight.has(key)) return;
  _inflight.add(key);
  if (btn && typeof btn === 'object'){
    btn.disabled = true;
    if (btn.setAttribute) btn.setAttribute('aria-busy', 'true');
  }
  try {
    return await fn();
  } catch (e){
    if (isPermissionDeniedError(e) && isMissingFirebaseAuthSession()){
      promptFirebaseAuthResync();
      return;
    }
    console.error('[once]', key, e);
    recordDiagError(key, e);
    toast(friendlyError(e));
  } finally {
    _inflight.delete(key);
    if (btn && typeof btn === 'object'){
      btn.disabled = false;
      if (btn.removeAttribute) btn.removeAttribute('aria-busy');
    }
  }
}

if (typeof window !== 'undefined'){
  window.addEventListener('unhandledrejection', e => {
    console.error('Unhandled rejection:', e.reason);
    recordDiagError('unhandledrejection', e.reason);
  });
  window.addEventListener('error', e => {
    console.error('Global error:', e.error || e.message);
    recordDiagError('window.error', e.error || e.message);
  });
}

// Lọc bỏ undefined và từ chối NaN/Infinity trước khi ghi vào Firebase [3.5, K2]
function sanitizeForFirebase(val){
  if (val === undefined) return undefined;
  if (val === null || typeof val === 'boolean' || typeof val === 'string') return val;
  if (typeof val === 'number'){
    if (!Number.isFinite(val)) throw Object.assign(new Error('Invalid number'), { userMsg:'Dữ liệu số không hợp lệ.' });
    return Object.is(val, -0) ? 0 : val;
  }
  if (Array.isArray(val)){
    return val.map(v => sanitizeForFirebase(v)).filter(v => v !== undefined);
  }
  if (typeof val === 'object'){
    const out = {};
    for (const [k, v] of Object.entries(val)){
      if (v === undefined) continue;
      const kl = String(k).toLowerCase();
      if (kl === '__proto__' || kl === 'constructor' || kl === 'prototype' || kl === 'tostring' || kl === 'valueof' || kl === 'hasownproperty'){
        throw Object.assign(new Error('Forbidden key: ' + k), { userMsg:'Khoá dữ liệu không được phép.' });
      }
      if ((typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.isSafeFirebaseKey === 'function')
        ? !globalThis.MONEY_RUST.isSafeFirebaseKey(k)
        : (/[.$#[\]/]/.test(k) || !k || k.length > 128)){
        throw Object.assign(new Error('Invalid key: ' + k), { userMsg:'Khoá dữ liệu chứa ký tự không hợp lệ.' });
      }
      out[k] = sanitizeForFirebase(v);
    }
    return out;
  }
  return undefined;
}

function withWriteTimeout(promise){
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      reject(Object.assign(new Error('WRITE_TIMEOUT'), { code:'timeout', userMsg:'Chưa xác nhận được do mất mạng, hãy kiểm tra lại sau.' }));
    }, WRITE_TIMEOUT_MS);
    promise.then(
      res => { clearTimeout(t); resolve(res); },
      err => { clearTimeout(t); reject(err); }
    );
  });
}

function isLocalModeAllowed(){
  try {
    return typeof location !== 'undefined' && new URLSearchParams(location.search).get('local') === '1';
  } catch (_){ return false; }
}

const Store = {
  db: null,
  online: true,
  bootError: null,
  local: {
    txns:{}, settlements:{}, activity:{}, config:{}, users:{}, friendships:{}, messages:{},
    groups:{}, group_txns:{}, savings:{}, savings_entries:{}, budgets:{}, trash:{}
  },
  async init(){
    this.bootError = null;
    try { this.db = await claude.use('db'); } catch(_){ this.db = null; }
    if (!this.db && typeof window !== 'undefined'){
      if (window.FIREBASE_READY){
        try {
          await Promise.race([
            window.FIREBASE_READY,
            new Promise(r => setTimeout(() => r(false), 8000))
          ]);
        } catch(_){}
      }
      if (window.FIREBASE_STORE && !window.FIREBASE_ERROR){
        this.db = window.FIREBASE_STORE;
      }
    }
    if (this.db && !_isTestEnv && typeof window !== 'undefined'){
      try {
        delete window.FIREBASE_STORE;
        delete window.FIREBASE_READY;
        delete window.FIREBASE_ERROR;
      } catch (_){}
    }
    if (!this.db){
      if (isLocalModeAllowed()){
        try { this.local = JSON.parse(localStorage.getItem(LS)) || this.local; } catch(_){}
        return true;
      }
      this.bootError = (typeof window !== 'undefined' && window.FIREBASE_ERROR)
        ? window.FIREBASE_ERROR
        : new Error('Không thể kết nối tới cơ sở dữ liệu Firebase.');
      return false;
    }
    if (this.db && typeof this.db.waitAuthReady === 'function'){
      try { await this.db.waitAuthReady(); } catch (_){}
    }
    if (typeof this.db.onConnection === 'function'){
      this.db.onConnection(ok => {
        const changed = this.online !== ok;
        this.online = ok;
        if (changed) updateConnectionUI(ok);
      });
    }
    return true;
  },
  _flush(){
    if (!isLocalModeAllowed()) return;
    try { localStorage.setItem(LS, JSON.stringify(this.local)); } catch(_){}
  },
  _localGetPath(path){
    const parts = String(path).split('/').filter(Boolean);
    let cur = this.local;
    for (const p of parts){
      if (p === '__proto__' || p === 'constructor' || p === 'prototype') return undefined;
      if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
      cur = cur[p];
    }
    return cur === undefined ? null : JSON.parse(JSON.stringify(cur));
  },
  _localSetPath(path, val){
    const parts = String(path).split('/').filter(Boolean);
    if (parts.some(p => p === '__proto__' || p === 'constructor' || p === 'prototype')) return;
    let cur = this.local;
    for (let i = 0; i < parts.length - 1; i++){
      const p = parts[i];
      if (!Object.prototype.hasOwnProperty.call(cur, p) || !cur[p] || typeof cur[p] !== 'object') cur[p] = {};
      cur = cur[p];
    }
    const last = parts[parts.length - 1];
    if (!last) return;
    if (val === null || val === undefined) delete cur[last];
    else cur[last] = JSON.parse(JSON.stringify(val));
  },
  async get(path){
    if (this.db) return this.db.doc(path).get();
    const v = this._localGetPath(path);
    return { exists: v !== null && v !== undefined, data: v };
  },
  async set(col, id, data){
    const clean = sanitizeForFirebase(data);
    const path = id !== undefined ? `${col}/${id}` : col;
    if (this.db) return withWriteTimeout(this.db.doc(path).set(clean));
    this._localSetPath(path, clean);
    this._flush();
    Data.reload();
  },
  async update(path, part){
    const clean = {};
    for (const [k, v] of Object.entries(part || {})){
      if (v === undefined) continue;
      clean[k] = v === null ? null : sanitizeForFirebase(v);
    }
    if (this.db){
      if (typeof this.db.doc(path).update === 'function'){
        return withWriteTimeout(this.db.doc(path).update(clean));
      }
      const cur = await this.db.doc(path).get();
      const merged = { ...(cur.exists ? cur.data : {}) };
      for (const [k, v] of Object.entries(clean)){
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      return withWriteTimeout(this.db.doc(path).set(merged));
    }
    const existing = this._localGetPath(path) || {};
    for (const [k, v] of Object.entries(clean)){
      if (v === null) delete existing[k];
      else existing[k] = v;
    }
    this._localSetPath(path, existing);
    this._flush();
    Data.reload();
  },
  async del(col, id){
    const path = id !== undefined ? `${col}/${id}` : col;
    if (this.db) return withWriteTimeout(this.db.doc(path).delete());
    this._localSetPath(path, null);
    this._flush();
    Data.reload();
  },
  async tx(path, fn){
    if (this.db && typeof this.db.doc(path).transaction === 'function'){
      return withWriteTimeout(this.db.doc(path).transaction(cur => {
        const next = fn(cur);
        return next === undefined ? undefined : (next === null ? null : sanitizeForFirebase(next));
      }));
    }
    // Fallback cho mock/local mode hoặc adapter cũ
    const snap = await this.get(path);
    const cur = snap.exists ? snap.data : null;
    let next = fn(cur);
    // Theo luật Firebase 3.5: lần gọi đầu với null có thể trả về null để yêu cầu đọc giá trị thật
    if (cur === null && next === null && snap.exists){
      next = fn(snap.data);
    }
    if (next === undefined){
      return { committed: false, exists: snap.exists, data: cur };
    }
    const clean = next === null ? null : sanitizeForFirebase(next);
    if (this.db){
      if (clean === null) await withWriteTimeout(this.db.doc(path).delete());
      else await withWriteTimeout(this.db.doc(path).set(clean));
    } else {
      this._localSetPath(path, clean);
      this._flush();
      Data.reload();
    }
    return { committed: true, exists: clean !== null, data: clean };
  },
  async createIfAbsent(path, value){
    const clean = sanitizeForFirebase(value);
    if (this.db && typeof this.db.doc(path).transaction === 'function'){
      let seenExisting = false;
      const res = await withWriteTimeout(this.db.doc(path).transaction(cur => {
        if (cur !== null && cur !== undefined){
          seenExisting = true;
          return undefined;
        }
        return clean;
      }));
      return { created: !!(res.committed && !seenExisting), data: res.data };
    }
    const snap = await this.get(path);
    if (snap.exists && snap.data !== null) return { created: false, data: snap.data };
    if (this.db) await withWriteTimeout(this.db.doc(path).set(clean));
    else { this._localSetPath(path, clean); this._flush(); Data.reload(); }
    return { created: true, data: clean };
  },
  async multi(map){
    const cleanMap = {};
    for (const [p, v] of Object.entries(map || {})){
      if (v === undefined) continue;
      cleanMap[p] = v === null ? null : sanitizeForFirebase(v);
    }
    if (this.db && typeof this.db.multi === 'function'){
      return withWriteTimeout(this.db.multi(cleanMap));
    }
    for (const [p, v] of Object.entries(cleanMap)){
      this._localSetPath(p, v);
    }
    this._flush();
    Data.reload();
  },
  watch(col, cb){
    if (this.db){
      return this.db.collection(col).onSnapshot(
        s => cb(s.docs.map(d => ({ id:d.id, ...(d.data && typeof d.data === 'object' ? d.data : { _primitive: d.data }) }))),
        e => { handleStoreWatchError('watch', col, e); }
      );
    }
    cb(Object.entries(this.local[col] || {}).map(([id, v]) => ({ id, ...(v && typeof v === 'object' ? v : { _primitive: v }) })));
    return () => {};
  },
  watchDoc(path, cb){
    if (this.db && typeof this.db.watchDoc === 'function'){
      return this.db.watchDoc(
        path,
        val => cb(val),
        e => { recordDiagError('watchDoc:' + path, e); }
      );
    }
    const v = this._localGetPath(path);
    cb(v);
    return () => {};
  },
  watchQuery(col, opts, cb){
    const o = opts || {};
    if (this.db && typeof this.db.queryCollection === 'function'){
      return this.db.queryCollection(col, o).onSnapshot(
        s => cb(s.docs.map(d => ({ id:d.id, ...(d.data && typeof d.data === 'object' ? d.data : { _primitive: d.data }) }))),
        e => { handleStoreWatchError('watchQuery', col, e); }
      );
    }
    return this.watch(col, rows => {
      let list = Array.isArray(rows) ? rows.slice() : [];
      if (o.orderBy){
        if (o.equalTo !== undefined){
          list = list.filter(r => r && r[o.orderBy] === o.equalTo);
        }
        list.sort((a, b) => {
          const av = a && a[o.orderBy] !== undefined ? a[o.orderBy] : '';
          const bv = b && b[o.orderBy] !== undefined ? b[o.orderBy] : '';
          if (typeof av === 'number' && typeof bv === 'number') return av - bv;
          return String(av).localeCompare(String(bv));
        });
      }
      if (typeof o.limitToLast === 'number' && o.limitToLast > 0 && list.length > o.limitToLast){
        list = list.slice(list.length - o.limitToLast);
      }
      cb(list);
    });
  }
};
/* ===== /V4 ===== */
/* ===== V4 · [K10, R-08] Trạng thái Data, chỉ mục dẫn xuất Idx & quản lý vòng đời ===== */
const ESSENTIAL_COLS = ['users','friendships','txns','settlements'];
const ALL_WATCH_COLS = ['txns','settlements','activity','groups','group_txns','savings','savings_entries','budgets','users','friendships','messages','trash','config'];

const Data = {
  txns:[], settlements:[], activity:[], users:[], usersById:Object.create(null),
  friendships:[], messages:[], config:Object.create(null), ready:false,
  groups:[], group_txns:[], savings:[], savings_entries:[], budgets:[], trash:[],
  loaded:Object.create(null)
};

const Idx = {
  txnById: Object.create(null),
  settlementsByTxn: Object.create(null),
  pendingByTxn: Object.create(null),
  txnsByPair: Object.create(null),
  groupById: Object.create(null),
  usersById: Object.create(null),
  trashById: Object.create(null)
};

let me = null;
let mustChangePw = false;
let peer = null;
let chatOpen = false;
let chatThread = null;
let route = { path:'dashboard', param:null };
let uiFilter = { status:'ALL', q:'', sort:'new', month:'ALL', budgetMonth:'', cat:'ALL', txnMonth:'ALL', statsMonths:6, groupQ:'' };
let _unsubs = [];
const _dynUnsubs = new Map();
let _hygieneTimerId = 0;
let _backupDownloadedThisSession = false;
let _txnsRev = 1;

function _clearAllListeners(){
  for (const unsub of _unsubs){
    try { if (typeof unsub === 'function') unsub(); } catch (_){}
  }
  _unsubs = [];
  for (const unsub of _dynUnsubs.values()){
    try { if (typeof unsub === 'function') unsub(); } catch (_){}
  }
  _dynUnsubs.clear();
  if (_hygieneTimerId){
    clearTimeout(_hygieneTimerId);
    _hygieneTimerId = 0;
  }
}

function rebuildIdx(){
  const txnById = Object.create(null);
  const settlementsByTxn = Object.create(null);
  const pendingByTxn = Object.create(null);
  const txnsByPair = Object.create(null);
  const groupByIdMap = Object.create(null);
  const trashById = Object.create(null);

  for (const t of Data.txns){
    if (!t || !t.id) continue;
    txnById[t.id] = t;
    if (t._invalid) continue;
    const pid = pairIdOf(t);
    if (!txnsByPair[pid]) txnsByPair[pid] = [];
    txnsByPair[pid].push(t);
  }
  for (const s of Data.settlements){
    if (!s || !s.id || s._invalid) continue;
    const tid = s.transaction_id;
    if (tid){
      if (!settlementsByTxn[tid]) settlementsByTxn[tid] = [];
      settlementsByTxn[tid].push(s);
      if ((s.status || 'CONFIRMED') === 'PENDING' && !pendingByTxn[tid]){
        pendingByTxn[tid] = s;
      }
    }
  }
  for (const g of Data.groups){
    if (g && g.id) groupByIdMap[g.id] = g;
  }
  for (const tr of Data.trash){
    if (tr && tr.id) trashById[tr.id] = tr;
    if (tr && tr.original_id) trashById[tr.original_id] = tr;
  }
  Idx.txnById = txnById;
  Idx.settlementsByTxn = settlementsByTxn;
  Idx.pendingByTxn = pendingByTxn;
  Idx.txnsByPair = txnsByPair;
  Idx.groupById = groupByIdMap;
  Idx.usersById = Data.usersById;
  Idx.trashById = trashById;
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && globalThis.MONEY_RUST.isWasmLoaded()){
    globalThis.MONEY_RUST.indexTxns(Data.txns, pairIdOf, monthKeyOf, _txnsRev);
  }
}

let _changingOwnPw = false;
function applyUsers(rows){
  const normRows = (rows || []).map(r => Norm.user(r)).filter(Boolean);
  Data.users = normRows;
  const map = Object.create(null);
  for (const r of normRows){
    if (r.id) map[r.id] = r;
  }
  Data.usersById = map;
  Idx.usersById = map;
  if (me && map[me.username]){
    const fresh = map[me.username];
    // [S-03] Nếu mật khẩu vừa bị đổi trên thiết bị khác (pw_changed_at mới hơn phiên hiện tại) -> đăng xuất
    const sess = readSession();
    if (!_changingOwnPw && fresh.pw_changed_at && sess && sess.at && Date.parse(fresh.pw_changed_at) > sess.at + 2000){
      toast('Mật khẩu đã thay đổi, vui lòng đăng nhập lại.');
      logout();
      return;
    }
    me = { ...me, ...fresh };
  }
}

function applyCollection(col, rawRows){
  const rows = Array.isArray(rawRows) ? rawRows : [];
  if (col === 'users'){
    applyUsers(rows);
  } else if (col === 'txns'){
    Data.txns = rows.map(r => Norm.txn(r)).filter(Boolean);
    _txnsRev++;
  } else if (col === 'settlements'){
    Data.settlements = rows.map(r => Norm.settlement(r)).filter(Boolean);
  } else if (col === 'friendships'){
    Data.friendships = rows.map(r => Norm.friendship(r)).filter(Boolean);
  } else if (col === 'groups'){
    Data.groups = rows.map(r => Norm.group(r)).filter(Boolean);
  } else if (col === 'group_txns'){
    Data.group_txns = rows.map(r => Norm.groupTxn(r)).filter(Boolean);
  } else if (col === 'savings'){
    Data.savings = rows.map(r => Norm.saving(r)).filter(Boolean);
  } else if (col === 'savings_entries'){
    Data.savings_entries = rows.map(r => Norm.entry(r)).filter(Boolean);
  } else if (col === 'budgets'){
    Data.budgets = rows.map(r => Norm.budget(r)).filter(Boolean);
  } else if (col === 'config'){
    const cfg = Object.create(null);
    for (const r of rows){
      if (!r || !r.id) continue;
      const copy = { ...r }; delete copy.id;
      cfg[r.id] = copy;
    }
    Data.config = cfg;
    checkMinClientVersion();
  } else {
    Data[col] = rows;
  }
  Data.loaded[col] = true;
  if (!Data.ready && ESSENTIAL_COLS.every(c => Data.loaded[c])){
    Data.ready = true;
  }
  rebuildIdx();
}

function reload(){ Data.reload(); }
Data.reload = () => {
  if (!Store.db){
    ['txns','settlements','activity','groups','group_txns','savings','savings_entries','budgets','friendships','messages','trash','users','config'].forEach(c => {
      const list = Object.entries(Store.local[c] || {}).map(([id, v]) => ({ id, ...(v && typeof v === 'object' ? v : { _primitive: v }) }));
      applyCollection(c, list);
    });
  }
  scheduleRender();
};
/* ===== /V4 ===== */

/* ===== V4 · [K5, S-02] Cơ chế uỷ quyền sự kiện thay thế hoàn toàn on*="..." nội tuyến ===== */
const ACTIONS = Object.create(null);
function registerActions(map){
  Object.assign(ACTIONS, map);
}
const A = (name, ...args) =>
  `data-act="${esc(name)}" data-args="${esc(JSON.stringify(args))}"`;

/* ---------------- pairwise sổ chung ---------------- */
const currentPairId = () => peer ? makePairId(me.username, peer) : null;
const myTxns = () => {
  const p = currentPairId();
  if (!p) return [];
  if (Idx.txnsByPair && Idx.txnsByPair[p]) return Idx.txnsByPair[p];
  return Data.txns.filter(t => !t._invalid && pairIdOf(t) === p);
};
const mySettlements = () => {
  const p = currentPairId();
  return p ? Data.settlements.filter(s => !s._invalid && pairIdOf(s) === p) : [];
};
function acceptedFriends(){
  if (!me) return [];
  return Data.friendships.filter(f => !f._invalid && f.status === 'ACCEPTED' && !f.ended_at &&
    (f.user_a === me.username || f.user_b === me.username))
    .map(f => f.user_a === me.username ? f.user_b : f.user_a);
}
function isActiveFriend(u){
  if (!me || !u) return false;
  const id = makePairId(me.username, u);
  const f = Data.friendships.find(x => !x._invalid && x.id === id);
  return !!f && f.status === 'ACCEPTED' && !f.ended_at;
}
function endedFriends(){
  if (!me) return [];
  return Data.friendships.filter(f => !f._invalid && f.status === 'ACCEPTED' && f.ended_at &&
    (f.user_a === me.username || f.user_b === me.username))
    .map(f => f.user_a === me.username ? f.user_b : f.user_a);
}
function pendingIncoming(){
  if (!me) return [];
  return Data.friendships.filter(f => !f._invalid && f.status === 'PENDING' && f.requested_by !== me.username &&
    (f.user_a === me.username || f.user_b === me.username));
}
function pendingOutgoing(){
  if (!me) return [];
  return Data.friendships.filter(f => !f._invalid && f.status === 'PENDING' && f.requested_by === me.username);
}
function savePeer(u){ try{ localStorage.setItem('sochung.peer.' + me.username, u || ''); }catch(_){} }
function loadPeer(){ try{ return localStorage.getItem('sochung.peer.' + me.username) || null; }catch(_){ return null; } }
function switchPeer(u){
  if (!u || (!isActiveFriend(u) && !endedFriends().includes(u))) return;
  peer = u;
  savePeer(u);
  go('dashboard');
  route = { path:'dashboard', param:null };
  scheduleRender({ forceMain:true });
}
function maybeAutoSelectPeer(){
  if (!me) return;
  const fr = acceptedFriends();
  const ended = endedFriends();
  if (peer && !fr.includes(peer) && !ended.includes(peer)) peer = null;
  if (!peer){
    const stored = loadPeer();
    if (stored && fr.includes(stored)) peer = stored;
    else if (fr.length === 1) peer = fr[0];
  }
}

/* ---------------- nhắn tin (chỉ giữa bạn bè ACCEPTED) [L-05, U-18, K6] ---------------- */
let _lastChatMsgAt = 0;
let _chatMsgTimestamps = [];
let _lastRenderedChatKey = '';
let _lastChatMsgSig = '';

function threadMessages(u){
  const tid = makePairId(me.username, u);
  return Data.messages.filter(m => m && m.thread_id === tid)
    .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
}
function unreadCount(u){
  const tid = makePairId(me.username, u);
  return Data.messages.filter(m => m && m.thread_id === tid && m.to === me.username && !m.read).length;
}
function totalUnread(){ return acceptedFriends().reduce((a, u) => a + unreadCount(u), 0); }

// [C-01, L-05] Đánh dấu đã đọc 1 lần bằng Store.multi(), ngoài hàm vẽ và chỉ khi tab đang hiển thị
async function markThreadRead(u){
  if (!me || !u || !chatOpen || chatThread !== u) return;
  if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') return;
  const tid = makePairId(me.username, u);
  const unread = Data.messages.filter(m => m && m.id && m.thread_id === tid && m.to === me.username && !m.read);
  if (!unread.length) return;
  const map = {};
  for (const m of unread){
    map[`messages/${m.id}/read`] = true;
    m.read = true;
  }
  try { await Store.multi(map); } catch (e){ recordDiagError('markThreadRead', e); }
}

const CHAT_REACTIONS = ['👍', '❤️', '😂', '🎉', '✅'];
let _chatSearchQ = '';
let _chatReplyTo = null;
let _chatAttachTxn = null;
let _chatJustSentAt = 0;
let _chatShiftHeld = false;
let _lastChatFocusEl = null;

function openChat(){
  if (typeof document !== 'undefined') _lastChatFocusEl = document.activeElement;
  chatOpen = true;
  const fr = acceptedFriends();
  if (!chatThread && fr.length === 1) chatThread = fr[0];
  _lastRenderedChatKey = '';
  renderChat();
  if (chatThread) markThreadRead(chatThread);
  if (typeof document !== 'undefined'){
    setTimeout(() => {
      if (!chatOpen) return;
      const cr = el('chatRoot');
      const target = el('chatText') || el('chatSearchInput') || (cr && cr.querySelector && cr.querySelector('button:not(.x),a[href],[tabindex="0"]'));
      if (target && typeof target.focus === 'function'){
        try { target.focus(); } catch (_){}
      }
    }, 10);
  }
}
function closeChat(){
  chatOpen = false;
  chatThread = null;
  _lastRenderedChatKey = '';
  _chatSearchQ = '';
  _chatReplyTo = null;
  _chatAttachTxn = null;
  renderChat();
  const prev = _lastChatFocusEl;
  _lastChatFocusEl = null;
  if (prev && typeof prev.focus === 'function'){
    setTimeout(() => {
      if (chatOpen) return;
      try { prev.focus({ preventScroll:true }); } catch (_){}
    }, 40);
  }
}
function backToThreads(){
  chatThread = null;
  _lastRenderedChatKey = '';
  _chatSearchQ = '';
  _chatReplyTo = null;
  _chatAttachTxn = null;
  renderChat();
}
function openThread(u){
  chatThread = u;
  _lastRenderedChatKey = '';
  _chatSearchQ = '';
  _chatReplyTo = null;
  _chatAttachTxn = null;
  renderChat();
  markThreadRead(u);
}

function updateChatComposerMeta(){
  const box = el('chatComposeMeta');
  if (!box) return;
  const parts = [];
  if (_chatReplyTo){
    parts.push(`<div class="chat-meta-pill"><span>Trả lời <b>${esc(nameOf(_chatReplyTo.from))}</b>: “${esc(_chatReplyTo.text)}”</span>
      <button type="button" class="x" ${A('cancelChatReply')} aria-label="Bỏ trả lời">✕</button></div>`);
  }
  if (_chatAttachTxn){
    parts.push(`<div class="chat-meta-pill txn">${svgIc('ic-list', 13)}<span>Khoản: <b>${esc(_chatAttachTxn.title)}</b> (${vnd(_chatAttachTxn.amount)})</span>
      <button type="button" class="x" ${A('clearChatAttach')} aria-label="Bỏ đính kèm">✕</button></div>`);
  }
  box.innerHTML = parts.join('');
}

function startChatReply(mid){
  const m = Data.messages.find(x => x && x.id === mid);
  if (!m) return;
  _chatReplyTo = { id: m.id, from: m.from, text: String(m.text || '').slice(0, 120) };
  updateChatComposerMeta();
  const box = el('chatText');
  if (box) box.focus();
}

function cancelChatReply(){
  _chatReplyTo = null;
  updateChatComposerMeta();
}

function openChatTxnPicker(){
  const pop = el('chatTxnPicker');
  if (!pop) return;
  if (pop.innerHTML){ pop.innerHTML = ''; return; }
  const txns = sortedMyTxns().slice(0, 8);
  if (!txns.length){
    pop.innerHTML = `<div class="chat-txn-pop"><div class="meta">Chưa có giao dịch để đính kèm</div></div>`;
    return;
  }
  pop.innerHTML = `<div class="chat-txn-pop">
    <div class="chat-txn-pop-head"><span>Chọn giao dịch đính kèm</span>
      <button type="button" class="x" ${A('openChatTxnPicker')} aria-label="Đóng">✕</button></div>
    ${txns.map(t => `<button type="button" class="chat-txn-opt" ${A('pickChatTxn', t.id)}>
      <span>${esc(t.title)}</span><b class="num">${vnd(t.amount)}</b></button>`).join('')}
  </div>`;
}

function pickChatTxn(tid){
  const t = Data.txns.find(x => x && x.id === tid);
  if (!t) return;
  _chatAttachTxn = { id: t.id, title: String(t.title || '').slice(0, 80), amount: t.amount };
  const pop = el('chatTxnPicker');
  if (pop) pop.innerHTML = '';
  updateChatComposerMeta();
  const box = el('chatText');
  if (box) box.focus();
}

function clearChatAttach(){
  _chatAttachTxn = null;
  updateChatComposerMeta();
}

function openChatTxnRef(tid){
  closeChat();
  go('transactions', tid);
}

function onChatSearchInput(val){
  _chatSearchQ = String(val || '');
  renderChat();
}

function clearChatSearch(){
  _chatSearchQ = '';
  const inp = el('chatSearchInput');
  if (inp) inp.value = '';
  renderChat();
}

async function toggleChatReaction(mid, emoji, _ctx){
  if (!me || !mid || !CHAT_REACTIONS.includes(emoji)) return;
  const m = Data.messages.find(x => x && x.id === mid);
  if (!m) return;
  const curMap = (m.reactions && typeof m.reactions === 'object') ? m.reactions : {};
  const nextVal = curMap[me.username] === emoji ? null : emoji;
  if (!m.reactions || typeof m.reactions !== 'object') m.reactions = {};
  if (nextVal) m.reactions[me.username] = nextVal;
  else delete m.reactions[me.username];
  renderChat();
  try {
    await Store.update('messages/' + mid + '/reactions', { [me.username]: nextVal });
  } catch (e){
    recordDiagError('toggleChatReaction', e);
  }
}

// [L-05, V10 Chat v2] Gửi tin nhắn: Rust sanitize, giới hạn 2000 ký tự, reply quote & đính kèm khoản chi
const CHAT_RL_PREFIX = 'sochung.chat_rl.';
function readChatRlStorage(uname){
  const u = String(uname || '').trim().toLowerCase();
  if (!u) return [];
  try {
    const raw = localStorage.getItem(CHAT_RL_PREFIX + u);
    const parsed = raw ? ((globalThis.MONEY_SEC && globalThis.MONEY_SEC.safeJsonParse) ? globalThis.MONEY_SEC.safeJsonParse(raw) : JSON.parse(raw)) : [];
    return Array.isArray(parsed) ? parsed.map(x => Math.trunc(Number(x) || 0)).filter(x => x > 0) : [];
  } catch (_){ return []; }
}
async function collectPersistentChatTimestamps(uname, nowMs){
  const u = String(uname || '').trim().toLowerCase();
  const cutoff = nowMs - 60000;
  const merged = new Set();
  for (const t of _chatMsgTimestamps){
    const n = Math.trunc(Number(t) || 0);
    if (n > cutoff && n <= nowMs + 5000) merged.add(n);
  }
  if (_lastChatMsgAt > cutoff && _lastChatMsgAt <= nowMs + 5000) merged.add(_lastChatMsgAt);
  for (const t of readChatRlStorage(u)){
    if (t > cutoff && t <= nowMs + 5000) merged.add(t);
  }
  if (globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.loadGuardState === 'function'){
    try {
      const g = await globalThis.MONEY_SEC.loadGuardState('chat_' + u);
      if (g && Array.isArray(g.ts)){
        for (const t of g.ts){
          const n = Math.trunc(Number(t) || 0);
          if (n > cutoff && n <= nowMs + 5000) merged.add(n);
        }
      }
    } catch (_){}
  }
  for (const m of Data.messages){
    if (!m || m.from !== u) continue;
    const mt = Number.isFinite(Number(m.sent_at_ms)) ? Math.trunc(Number(m.sent_at_ms)) : Date.parse(m.created_at || '');
    if (Number.isFinite(mt) && mt > cutoff && mt <= nowMs + 5000) merged.add(mt);
  }
  return [...merged].sort((a, b) => a - b);
}
async function persistChatTimestamps(uname, arr){
  const u = String(uname || '').trim().toLowerCase();
  if (!u) return;
  const trimmed = (arr || []).slice(-35);
  try { localStorage.setItem(CHAT_RL_PREFIX + u, JSON.stringify(trimmed)); } catch (_){}
  if (globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.saveGuardState === 'function'){
    await globalThis.MONEY_SEC.saveGuardState('chat_' + u, { ts: trimmed }).catch(() => {});
  }
}

async function sendMessage(_arg, ctx){
  const btn = ctx && ctx.node ? ctx.node : null;
  return once('sendMessage', async () => {
    const box = el('chatText');
    if (!box || !chatThread) return;
    const cleaned = (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.sanitizeChatText === 'function')
      ? globalThis.MONEY_RUST.sanitizeChatText(box.value)
      : box.value;
    const text = V.text(cleaned, { max:2000, multiline:true });
    if (!text) return;
    if (!acceptedFriends().includes(chatThread)) return toast('Chỉ nhắn tin được với bạn bè đang hoạt động');
    const nowMs = Date.now();
    _chatMsgTimestamps = await collectPersistentChatTimestamps(me.username, nowMs);
    const lastSent = _chatMsgTimestamps.length ? _chatMsgTimestamps[_chatMsgTimestamps.length - 1] : _lastChatMsgAt;
    if (nowMs - lastSent < 400) return toast('Bạn thao tác quá nhanh, vui lòng chờ một chút.');
    if (_chatMsgTimestamps.length >= 30) return toast('Bạn đã gửi tối đa 30 tin nhắn trong 1 phút.');
    if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.allowChatSend === 'function'){
      if (!globalThis.MONEY_RUST.allowChatSend(_chatMsgTimestamps, nowMs)){
        return toast('Bạn thao tác quá nhanh hoặc vượt giới hạn tin nhắn.');
      }
    }
    const tid = makePairId(me.username, chatThread);
    const off = (Store.db && typeof Store.db.serverOffset === 'function') ? Store.db.serverOffset() : 0;
    const payload = {
      thread_id: tid, from: me.username, to: chatThread, text, created_at: now(), sent_at_ms: nowMs + off, read: false
    };
    if (_chatReplyTo){
      payload.reply_to = { id:_chatReplyTo.id, from:_chatReplyTo.from, text:String(_chatReplyTo.text || '').slice(0, 120) };
    }
    if (_chatAttachTxn){
      payload.txn_ref = { id:_chatAttachTxn.id, title:String(_chatAttachTxn.title || '').slice(0, 80), amount:Number(_chatAttachTxn.amount || 0) };
    } else if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.extractTxnRef === 'function'){
      const autoRefId = globalThis.MONEY_RUST.extractTxnRef(text);
      const refTxn = autoRefId && Idx.txnById && Idx.txnById[autoRefId];
      if (refTxn && !refTxn._invalid && pairIdOf(refTxn) === tid){
        payload.txn_ref = { id: refTxn.id, title: String(refTxn.title || '').slice(0, 80), amount: Number(refTxn.amount || 0) };
      }
    }
    _chatJustSentAt = Date.now();
    await Store.set('messages', rid(), payload);
    _lastChatMsgAt = Date.now();
    _chatJustSentAt = _lastChatMsgAt;
    _chatMsgTimestamps.push(_lastChatMsgAt);
    await persistChatTimestamps(me.username, _chatMsgTimestamps);
    _chatReplyTo = null;
    _chatAttachTxn = null;
    box.value = '';
    box.style.height = '';
    const cnt = el('chatCharCnt');
    if (cnt){ cnt.textContent = '0/2000'; cnt.classList.remove('warn'); }
    setTimeout(() => {
      const b = el('chatText');
      if (b && !b.value.trim()){
        b.value = '';
        b.style.height = '';
        const c = el('chatCharCnt');
        if (c){ c.textContent = '0/2000'; c.classList.remove('warn'); }
      }
    }, 0);
    const pop = el('chatTxnPicker');
    if (pop) pop.innerHTML = '';
    updateChatComposerMeta();
  }, btn);
}

// [U-18] Dựng danh sách bong bóng tin nhắn có phân cách ngày, nhóm tin liên tiếp & trạng thái Đã xem
function buildChatBubblesHTML(msgs){
  const qFold = V.fold(_chatSearchQ || '');
  const list = qFold
    ? msgs.filter(m => V.fold((m.text || '') + ' ' + ((m.txn_ref && m.txn_ref.title) || '') + ' ' + ((m.reply_to && m.reply_to.text) || '')).includes(qFold))
    : msgs;
  if (!list.length){
    return qFold
      ? `<div class="empty u-pad-empty-lg"><b>Không thấy tin nhắn khớp “${esc(_chatSearchQ)}”</b><button class="btn sm u-mt-8" type="button" ${A('clearChatSearch')}>Xóa bộ lọc</button></div>`
      : `<div class="empty u-pad-empty-lg"><b>Chưa có tin nhắn</b>Gửi lời chào đầu tiên.</div>`;
  }
  let lastMyIdx = -1;
  for (let i = list.length - 1; i >= 0; i--){
    if (list[i].from === me.username){ lastMyIdx = i; break; }
  }
  let html = '';
  let lastDay = '';
  let lastSender = '';
  for (let i = 0; i < list.length; i++){
    const m = list[i];
    const day = localISODate(m.created_at || new Date());
    if (day !== lastDay){
      html += `<div class="chat-day">${esc(fmtDate(day))}</div>`;
      lastDay = day;
      lastSender = '';
    }
    const isMe = m.from === me.username;
    const grouped = m.from === lastSender ? ' grouped-top' : '';
    lastSender = m.from;
    const replyHTML = (m.reply_to && m.reply_to.text)
      ? `<div class="b-reply"><b>${esc(nameOf(m.reply_to.from || ''))}</b><span>${esc(m.reply_to.text)}</span></div>`
      : '';
    const txnHTML = (m.txn_ref && m.txn_ref.id)
      ? `<button type="button" class="b-txn-ref" ${A('openChatTxnRef', m.txn_ref.id)}>${svgIc('ic-list', 13)}<span>${esc(m.txn_ref.title || 'Giao dịch')}</span><b class="num">${vnd(m.txn_ref.amount || 0)}</b></button>`
      : '';
    const reactCounts = Object.create(null);
    if (m.reactions && typeof m.reactions === 'object'){
      for (const em of Object.values(m.reactions)){
        if (CHAT_REACTIONS.includes(em)) reactCounts[em] = (reactCounts[em] || 0) + 1;
      }
    }
    const reactEntries = Object.entries(reactCounts);
    const reactsHTML = reactEntries.length
      ? `<div class="b-reacts">${reactEntries.map(([em, c]) => {
          const mine = m.reactions && m.reactions[me.username] === em;
          return `<button type="button" class="b-react-pill${mine ? ' mine' : ''}" ${A('toggleChatReaction', m.id, em)}>${em}${c > 1 ? ` <span>${c}</span>` : ''}</button>`;
        }).join('')}</div>`
      : '';
    const actionsHTML = m.id
      ? `<div class="b-actions"><button type="button" class="b-act-btn" ${A('startChatReply', m.id)} title="Trả lời">↩</button>${CHAT_REACTIONS.map(em =>
          `<button type="button" class="b-act-btn" ${A('toggleChatReaction', m.id, em)}>${em}</button>`).join('')}</div>`
      : '';
    const seenTag = (isMe && i === lastMyIdx)
      ? `<span class="b-seen">${m.read ? '✓✓ Đã xem' : '✓ Đã gửi'}</span>` : '';
    html += `<div class="bubble-row ${isMe ? 'me' : 'them'}"><div class="bubble ${isMe ? 'me' : 'them'}${grouped}" data-mid="${esc(m.id || '')}">${replyHTML}${txnHTML}<div class="b-body">${esc(m.text)}</div><span class="b-foot"><span class="b-time">${fmtDT(m.created_at)}</span>${seenTag}</span>${reactsHTML}</div>${actionsHTML}</div>`;
  }
  return html;
}

function onChatTextInput(val, node){
  if (!node) return;
  if (node.id === 'chatText' && Date.now() - _chatJustSentAt < 600 && /^[\r\n]+$/.test(node.value || '')){
    node.value = '';
    node.style.height = '';
    const c0 = el('chatCharCnt');
    if (c0){ c0.textContent = '0/2000'; c0.classList.remove('warn'); }
    return;
  }
  node.style.height = 'auto';
  node.style.height = Math.min(96, Math.max(38, node.scrollHeight)) + 'px';
  const cnt = el('chatCharCnt');
  if (cnt){
    const len = String(val !== undefined ? val : node.value || '').length;
    cnt.textContent = `${len}/2000`;
    cnt.classList.toggle('warn', len >= 1500);
  }
}

// [K6, R-02, U-18, V10] Dựng khung chat tăng dần: không thay lại textarea khi đang gõ
function renderChat(){
  const root = el('chatRoot');
  if (!root || !me) return;
  if (!chatOpen || _pinLocked){
    if (root.innerHTML) root.innerHTML = '';
    _lastRenderedChatKey = '';
    return;
  }
  const friends = acceptedFriends();
  if (chatThread && !friends.includes(chatThread)) chatThread = null;
  const modeKey = chatThread ? `thread:${chatThread}:${friends.length > 1 ? 1 : 0}` : (friends.length ? 'list' : 'empty');

  if (chatThread){
    const msgs = threadMessages(chatThread);
    const lastM = msgs.length ? msgs[msgs.length - 1] : null;
    const reactSig = msgs.slice(-20).map(m => m.id + ':' + (m.reactions ? Object.entries(m.reactions).map(([k, v]) => k + v).join(',') : '')).join(';');
    const chatSig = `${modeKey}|${msgs.length}|${lastM ? lastM.id : ''}|${lastM ? !!lastM.read : 0}|${_chatSearchQ}|${reactSig}`;
    if (_lastRenderedChatKey === modeKey && el('chatMsgs') && el('chatText')){
      if (_lastChatMsgSig === chatSig) return;
      _lastChatMsgSig = chatSig;
      const box = el('chatMsgs');
      const nearBottom = (box.scrollHeight - box.scrollTop - box.clientHeight) < 72;
      box.innerHTML = buildChatBubblesHTML(msgs);
      if (nearBottom) box.scrollTop = box.scrollHeight;
      if (msgs.some(m => m.to === me.username && !m.read)){
        setTimeout(() => markThreadRead(chatThread), 0);
      }
      return;
    }
    _lastRenderedChatKey = modeKey;
    _lastChatMsgSig = chatSig;
    const body = `
    <div class="chat-head">
      ${friends.length > 1 ? `<button class="chat-back" type="button" ${A('backToThreads')} aria-label="Quay lại">←</button>` : ''}
      <h3 id="chatDrawerTitle">${esc(nameOf(chatThread))}</h3>
      <button class="x" type="button" ${A('closeChat')} aria-label="Đóng">✕</button>
    </div>
    <div class="chat-subbar">
      <input class="input" id="chatSearchInput" placeholder="Tìm trong cuộc trò chuyện…" value="${esc(_chatSearchQ)}" data-on-input="onChatSearchInput">
      ${_chatSearchQ ? `<button type="button" class="btn sm" ${A('clearChatSearch')}>Xóa</button>` : ''}
    </div>
    <div class="chat-msgs" id="chatMsgs">${buildChatBubblesHTML(msgs)}</div>
    <div id="chatComposeMeta" class="chat-compose-meta"></div>
    <div id="chatTxnPicker"></div>
    <div class="chat-input-wrap">
      <div class="chat-input">
        <button class="icon-ghost" type="button" ${A('openChatTxnPicker')} title="Đính kèm khoản chi" aria-label="Đính kèm giao dịch">${svgIc('ic-list', 16)}</button>
        <textarea class="input" id="chatText" rows="1" maxlength="2000" placeholder="Nhắn tin…" data-on-input="onChatTextInput" data-on-enter="sendMessage"></textarea>
        <button class="btn primary sm" type="button" ${A('sendMessage')}>Gửi</button>
      </div>
      <div class="chat-input-foot"><span class="meta">Enter để gửi · Shift+Enter xuống dòng</span><span class="chat-char-cnt" id="chatCharCnt">0/2000</span></div>
    </div>`;
    root.innerHTML = `<div class="chat-scrim on" ${A('closeChat')}></div><div class="chat-drawer on" role="dialog" aria-modal="true" aria-labelledby="chatDrawerTitle" tabindex="-1">${body}</div>`;
    updateChatComposerMeta();
    const box = el('chatMsgs');
    if (box) box.scrollTop = box.scrollHeight;
    if (msgs.some(m => m.to === me.username && !m.read)){
      setTimeout(() => markThreadRead(chatThread), 0);
    }
    return;
  }

  _lastRenderedChatKey = modeKey;
  let body;
  if (!friends.length){
    body = `<div class="chat-head"><h3 id="chatDrawerTitle">Tin nhắn</h3><button class="x" type="button" ${A('closeChat')} aria-label="Đóng">✕</button></div>
    <div class="empty u-pad-empty-xl"><b>Chưa có bạn bè</b>Kết bạn để bắt đầu nhắn tin.
      <div class="u-mt-12"><a class="btn sm primary" href="#/friends" ${A('closeChat')}>Đi tới Kết bạn</a></div></div>`;
  } else {
    const sortedFriends = [...friends].sort((a, b) => {
      const ua = unreadCount(a) > 0 ? 1 : 0;
      const ub = unreadCount(b) > 0 ? 1 : 0;
      if (ua !== ub) return ub - ua;
      const ma = threadMessages(a).slice(-1)[0];
      const mb = threadMessages(b).slice(-1)[0];
      return String((mb && mb.created_at) || '').localeCompare(String((ma && ma.created_at) || ''));
    });
    body = `<div class="chat-head"><h3 id="chatDrawerTitle">Tin nhắn</h3><button class="x" type="button" ${A('closeChat')} aria-label="Đóng">✕</button></div>
    <div class="chat-threads">${sortedFriends.map(u => {
      const msgs = threadMessages(u);
      const last = msgs[msgs.length - 1];
      const unread = unreadCount(u);
      const preview = last ? (last.txn_ref ? `📎 ${last.txn_ref.title}: ${last.text}` : last.text) : 'Chưa có tin nhắn';
      const timeStr = last && last.created_at ? fmtDT(last.created_at).slice(11, 16) : '';
      return `<div class="chat-thread" tabindex="0" role="button" ${A('openThread', u)}>
        <span class="avatar">${esc(initial(nameOf(u)))}</span>
        <div class="u-flex-1-min0"><div class="t-top"><span class="t-name">${esc(nameOf(u))}</span>${timeStr ? `<span class="t-time">${esc(timeStr)}</span>` : ''}</div>
        <div class="t-prev">${esc(preview)}</div></div>
        ${unread ? `<span class="badge">${unread}</span>` : ''}
      </div>`;
    }).join('')}</div>`;
  }
  root.innerHTML = `<div class="chat-scrim on" ${A('closeChat')}></div><div class="chat-drawer on" role="dialog" aria-modal="true" aria-labelledby="chatDrawerTitle" tabindex="-1">${body}</div>`;
}
/* ---------------- derived ---------------- */
const sortedList = list => [...list].sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.created_at || '').localeCompare(a.created_at || ''));
const sortedTxns = () => sortedList(Data.txns.filter(t => !t._invalid));
const sortedMyTxns = () => sortedList(myTxns());

// Net balance trong sổ đang mở: dương = peer nợ tôi; âm = tôi nợ peer.
function netBalance(){
  if (!me || !peer) return 0;
  let net = 0;
  for (const t of myTxns()){
    if (t._invalid) continue;
    const r = remainOf(t);
    net += (t.paid_by === me.username) ? r : -r;
  }
  return net;
}
function balanceText(){
  const n = netBalance();
  if (n === 0 || !peer) return { debtor:null, creditor:null, amount:0, text:'Đã cân bằng' };
  const debtor = n > 0 ? peer : me.username;
  return {
    debtor,
    creditor: other(debtor),
    amount: Math.abs(n),
    text: `${nameOf(debtor)} nợ ${nameOf(other(debtor))}`
  };
}
function myStats(){
  let paid = 0, share = 0, total = 0, iOwe = 0, owedMe = 0;
  const list = myTxns().filter(t => !t._invalid);
  for (const t of list){
    total += t.amount;
    const s = split(t.amount, t.paid_by, pairIdOf(t));
    share += (s[me.username] || 0);
    if (t.paid_by === me.username){ paid += t.amount; owedMe += remainOf(t); }
    else iOwe += remainOf(t);
  }
  return { count:list.length, total, paid, share, iOwe, owedMe };
}

/* ---------------- permissions ---------------- */
const isAdmin = () => !!(me && roleValid(me.role) === 'ADMIN');

const ROLE_VI = { ADMIN:'Quản trị viên', SSS_VIP:'SSS VIP', VIP:'VIP', USER:'Thường' };
const ROLE_DESC = {
  ADMIN:   'Toàn quyền, kể cả nâng/hạ cấp và tạo tài khoản mọi cấp.',
  SSS_VIP: 'Toàn quyền dùng, tạo được tài khoản VIP/Thường, nâng/hạ cấp VIP/Thường.',
  VIP:     'Toàn quyền dùng mọi tính năng, tạo nhóm không giới hạn.',
  USER:    'Sổ chung, kết bạn, nhắn tin; tối đa 2 nhóm; chưa dùng được Thống kê, Sổ tiết kiệm, Ngân sách.',
};
const ROLE_GROUP_LIMIT = { USER: 2 };
const PREMIUM_PAGES = ['stats','savings','budget'];
const myRole = () => me ? roleValid(me.role) : 'USER';
const hasPremium = () => myRole() !== 'USER';
const lockedPage = p => PREMIUM_PAGES.includes(p) && !hasPremium();
const canManageUsers = () => myRole() === 'ADMIN' || myRole() === 'SSS_VIP';
const assignableRoles = () => myRole() === 'ADMIN' ? [...ROLES] : (myRole() === 'SSS_VIP' ? ['VIP','USER'] : []);

function canChangeRoleOf(target){
  if (!target) return false;
  const r = myRole(), tr = roleValid(target.role);
  if (r === 'ADMIN') return true;
  if (r === 'SSS_VIP') return tr === 'VIP' || tr === 'USER';
  return false;
}
// [F-02] Quyền đặt lại mật khẩu: ADMIN cho mọi tài khoản, SSS_VIP cho tài khoản VIP/USER
function canResetPwOf(target){
  return canChangeRoleOf(target);
}
const groupLimit = () => ROLE_GROUP_LIMIT[myRole()];
const groupQuotaUsed = () => Math.max((me && me.group_quota_used) || 0,
  me ? Data.groups.filter(g => g.created_by === me.username).length : 0);
const groupQuotaExhausted = () => { const l = groupLimit(); return l !== undefined && groupQuotaUsed() >= l; };

const canEdit = t => !!(t && me && (isAdmin() || t.created_by === me.username));
// [D-05] Khi đã có tiền hoàn trả (repaid > 0) hoặc có settlement CONFIRMED, chỉ ADMIN được xoá
function hasConfirmedSettlementFor(t){
  if (!t) return false;
  const list = (Idx.settlementsByTxn && Idx.settlementsByTxn[t.id]) || Data.settlements.filter(s => s.transaction_id === t.id);
  return list.some(s => settlementStatus(s) === 'CONFIRMED');
}
const canDelete = t => {
  if (!t || !me) return false;
  if (pendingOutgoingFor(t)) return false;
  if ((t.repaid || 0) > 0 || hasConfirmedSettlementFor(t)) return isAdmin();
  return isAdmin() || t.created_by === me.username;
};
const canMarkPaid = t => !!(t && me && remainOf(t) > 0 && (isAdmin() || otherOf(t.paid_by, pairIdOf(t)) === me.username));

const settlementStatus = s => (s && s.status) ? s.status : 'CONFIRMED';
const canConfirmSettlement = s => !!(s && me && settlementStatus(s) === 'PENDING' && (isAdmin() || s.to_user === me.username));
const canCancelSettlement = s => !!(s && me && settlementStatus(s) === 'PENDING' && (isAdmin() || s.from_user === me.username));
function pendingOutgoingFor(t){
  if (!t) return null;
  if (t.pending_sid){
    const bySid = Data.settlements.find(s => s.id === t.pending_sid && settlementStatus(s) === 'PENDING');
    if (bySid) return bySid;
  }
  if (Idx.pendingByTxn && Idx.pendingByTxn[t.id]) return Idx.pendingByTxn[t.id];
  return Data.settlements.find(s => s.transaction_id === t.id && settlementStatus(s) === 'PENDING') || null;
}
function myPendingIncomingSettlements(){
  if (!me) return [];
  return Data.settlements.filter(s => !s._invalid && settlementStatus(s) === 'PENDING' && s.to_user === me.username);
}

/* ---------------- activity [C-06, S-09, B4 Decoupled Pruning] ---------------- */
const ACTIVITY_CAP = 300;
const ACTIVITY_PRUNE_THRESHOLD = 320;
const ACTIVITY_RETENTION_MS = 30 * 24 * 3600 * 1000;

async function pruneExcessActivity(){
  if (!me || Data.activity.length <= ACTIVITY_PRUNE_THRESHOLD) return 0;
  const off = (Store.db && typeof Store.db.serverOffset === 'function') ? (Store.db.serverOffset() || 0) : 0;
  const nowServerMs = Date.now() + off;
  const overflow = [...Data.activity]
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
    .slice(ACTIVITY_CAP);
  const candidates = isAdmin()
    ? overflow.filter(old => old && old.id)
    : overflow.filter(old => old && old.id && typeof old.prune_after_ms === 'number' && old.prune_after_ms <= nowServerMs);
  if (!candidates.length) return 0;
  const delMap = {};
  for (const old of candidates) delMap[`activity/${old.id}`] = null;
  await Store.multi(delMap);
  return candidates.length;
}

async function log(action, entity_type, entity_id, metadata){
  if (!me) return;
  try {
    const meta = { ...(metadata || {}) };
    const off = (Store.db && typeof Store.db.serverOffset === 'function') ? (Store.db.serverOffset() || 0) : 0;
    await Store.set('activity', rid(), {
      user_id: me.username,
      action,
      entity_type,
      entity_id,
      metadata: meta,
      created_at: now(),
      prune_after_ms: Date.now() + off + ACTIVITY_RETENTION_MS
    });
    // [C-06 + B4] Admin dọn bản ghi vượt ngưỡng 320; USER/VIP dọn được bản ghi quá hạn (prune_after_ms <= now)
    await pruneExcessActivity();
  } catch (e){
    recordDiagError('log:' + action, e);
  }
}

/* ===== V4 · [S-03, S-04, S-05, C-04, 8.3] Xác thực, băm mật khẩu (SHA-256 + PBKDF2) & Phiên ===== */
async function sha(s){
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('sochung|' + s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const DEFAULT_PW = '1';
const WEAK_PWS = new Set(['12345678','123456789','87654321','password','matkhau1','11111111','00000000','qwertyui','abcd1234']);

function bytesToB64(bytes){
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
}
function b64ToBytes(b64){
  const bin = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
// So sánh chuỗi theo thời gian cố định [8.3]
function timingSafeEqualStr(a, b){
  const sa = String(a || ''), sb = String(b || '');
  const len = Math.max(sa.length, sb.length);
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < len; i++){
    diff |= (sa.charCodeAt(i % (sa.length || 1)) ^ sb.charCodeAt(i % (sb.length || 1)));
  }
  return diff === 0 && sa.length > 0;
}

async function pbkdf2Hash(password, saltBytes, iterations = PBKDF2_ITER){
  const enc = new TextEncoder();
  const keyMat = await crypto.subtle.importKey('raw', enc.encode(String(password ?? '')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name:'PBKDF2', hash:'SHA-256', salt:saltBytes, iterations },
    keyMat,
    256
  );
  const hashB64 = bytesToB64(new Uint8Array(bits));
  const saltB64 = bytesToB64(saltBytes);
  return `pbkdf2-sha256$${iterations}$${saltB64}$${hashB64}`;
}

function isPwUpgradeEnabled(){
  return !(Data.config && Data.config.flags && Data.config.flags.pw_upgrade === false);
}
function isArgon2UpgradeEnabled(){
  return !!(Data.config && Data.config.flags && Data.config.flags.pw_upgrade_argon2 === true);
}

async function makePasswordHash(password){
  if (isArgon2UpgradeEnabled() && typeof globalThis !== 'undefined' && globalThis.MONEY_RUST){
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    const wRes = await globalThis.MONEY_RUST.hashArgon2idAsync(password, salt, 19456, 2);
    if (wRes && wRes.hash) return wRes.hash;
  }
  if (isPwUpgradeEnabled()){
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST){
      const wRes = await globalThis.MONEY_RUST.hashPbkdf2Async(password, salt, PBKDF2_ITER);
      if (wRes && wRes.hash) return wRes.hash;
    }
    return pbkdf2Hash(password, salt, PBKDF2_ITER);
  }
  return sha(password);
}

async function verifyPasswordHash(password, storedHash){
  if (!storedHash || typeof storedHash !== 'string') return { ok:false, isLegacy:false };
  // Đẩy kiểm tra cả 3 định dạng hash (Argon2id, PBKDF2, Legacy SHA-256) sang Web Worker + Rust WASM để giữ 60fps
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST
    && (storedHash.startsWith('$argon2id$') || storedHash.startsWith('pbkdf2-sha256$') || /^[0-9a-f]{64}$/i.test(storedHash))){
    const wRes = await globalThis.MONEY_RUST.verifyPasswordAsync(password || '', storedHash);
    if (wRes && typeof wRes.ok === 'boolean') return { ok:wRes.ok, isLegacy:!!wRes.isLegacy };
  }
  if (/^[0-9a-f]{64}$/i.test(storedHash)){
    const h = await sha(password || '');
    return { ok: timingSafeEqualStr(h.toLowerCase(), storedHash.toLowerCase()), isLegacy: true };
  }
  if (storedHash.startsWith('pbkdf2-sha256$')){
    const parts = storedHash.split('$');
    if (parts.length !== 4) return { ok:false, isLegacy:false };
    const iter = parseInt(parts[1], 10);
    if (!Number.isSafeInteger(iter) || iter < 1000 || iter > 2000000) return { ok:false, isLegacy:false };
    try {
      const salt = b64ToBytes(parts[2]);
      const computed = await pbkdf2Hash(password || '', salt, iter);
      return { ok: timingSafeEqualStr(computed, storedHash), isLegacy: false };
    } catch (_){
      return { ok:false, isLegacy:false };
    }
  }
  return { ok:false, isLegacy:false };
}

function validateNewPassword(pw, username){
  const s = String(pw ?? '');
  if (s.length < MIN_PW_LEN) return `Mật khẩu mới phải có ít nhất ${MIN_PW_LEN} ký tự.`;
  if (s.length > 128) return 'Mật khẩu mới quá dài (tối đa 128 ký tự).';
  if (username && s.trim().toLowerCase() === String(username).trim().toLowerCase()){
    return 'Mật khẩu mới không được trùng với tên đăng nhập.';
  }
  if (WEAK_PWS.has(s.toLowerCase())){
    return 'Mật khẩu này quá phổ biến, vui lòng chọn mật khẩu khó đoán hơn.';
  }
  return '';
}

function generateTempPassword(len = 10){
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
}

async function getUserDoc(username){
  const u = String(username || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toLowerCase();
  if (!u || RESERVED_USERNAMES.has(u)) return null;
  const d = await Store.get('users/' + u);
  return d.exists && d.data ? Norm.user({ id:u, ...d.data }) : null;
}

// [V10 T27] Đối chiếu lại quyền trực tiếp từ DB trước mọi tác vụ đặc quyền
async function assertFreshRole(allowedRoles){
  if (!me || !me.username) return false;
  const fresh = await getUserDoc(me.username);
  if (!fresh){
    logout();
    toast('Phiên đăng nhập không còn hợp lệ.');
    return false;
  }
  const freshRole = roleValid(fresh.role);
  me.role = freshRole;
  const idx = Data.users.findIndex(u => u && u.id === me.username);
  if (idx >= 0) Data.users[idx] = { ...Data.users[idx], role: freshRole };
  if (Data.usersById && Data.usersById[me.username]) Data.usersById[me.username].role = freshRole;
  if (!Array.isArray(allowedRoles) || !allowedRoles.includes(freshRole)){
    toast('Bạn không còn đủ quyền thực hiện thao tác này.');
    scheduleRender({ forceMain:true });
    return false;
  }
  return true;
}

/* [V10 T28] Khóa nhanh PIN & tự động khóa khi không tương tác */
const PIN_STORAGE_PREFIX = 'sochung.pin.';
const PIN_LOCKED_PREFIX = 'sochung.pin_locked.';
let _pinLocked = false;
let _pinConfigCache = null;
let _pinLoadedFor = '';
let _idleLastAct = Date.now();
let _idleTimerId = 0;

function pinKeyFor(u){ return PIN_STORAGE_PREFIX + String(u || '').toLowerCase(); }
function pinLockedKeyFor(u){ return PIN_LOCKED_PREFIX + String(u || '').toLowerCase(); }
function setPinLockedPersist(u, locked){
  if (!u) return;
  try {
    if (locked) localStorage.setItem(pinLockedKeyFor(u), '1');
    else localStorage.removeItem(pinLockedKeyFor(u));
  } catch (_){}
}
function isPinLockedPersist(u){
  if (!u) return false;
  try { return localStorage.getItem(pinLockedKeyFor(u)) === '1'; } catch (_){ return false; }
}

function readRawPinRecord(u){
  if (!u) return null;
  try {
    const raw = localStorage.getItem(pinKeyFor(u));
    if (!raw) return null;
    if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.safeJsonParse === 'function'){
      return globalThis.MONEY_SEC.safeJsonParse(raw);
    }
    return JSON.parse(raw);
  } catch (_){ return null; }
}

async function loadPinConfig(u){
  const uname = String(u || '').trim().toLowerCase();
  if (!uname) return null;
  const rec = readRawPinRecord(uname);
  if (!rec || (rec.v !== 1 && rec.v !== 2) || !rec.hash){
    _pinLoadedFor = uname;
    _pinConfigCache = null;
    return null;
  }
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.verifyPinRecordIntegrity === 'function'){
    const ok = await globalThis.MONEY_SEC.verifyPinRecordIntegrity(uname, rec);
    if (!ok){
      _pinLoadedFor = uname;
      _pinConfigCache = null;
      return null;
    }
  }
  _pinLoadedFor = uname;
  _pinConfigCache = rec;
  return rec;
}

const PIN_GUARD_PREFIX = 'sochung.pin_guard.';
function getPinGuardRaw(u){
  const uname = String(u || '').trim().toLowerCase();
  if (!uname) return { fails:0, until:0 };
  try {
    const raw = localStorage.getItem(PIN_GUARD_PREFIX + uname);
    const parsed = raw ? ((globalThis.MONEY_SEC && globalThis.MONEY_SEC.safeJsonParse) ? globalThis.MONEY_SEC.safeJsonParse(raw) : JSON.parse(raw)) : null;
    return parsed || { fails:0, until:0 };
  } catch (_){ return { fails:0, until:0 }; }
}
async function getPinGuardVerified(u){
  const uname = String(u || '').trim().toLowerCase();
  if (!uname) return { fails:0, until:0 };
  let rawStr = null;
  try { rawStr = localStorage.getItem(PIN_GUARD_PREFIX + uname); } catch (_){}
  let g = getPinGuardRaw(uname);
  const mirrored = (globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.loadGuardState === 'function')
    ? await globalThis.MONEY_SEC.loadGuardState('pin_' + uname)
    : null;
  if (!rawStr && mirrored && (mirrored.fails > 0 || mirrored.until > Date.now())){
    g = { ...mirrored };
    try { localStorage.setItem(PIN_GUARD_PREFIX + uname, JSON.stringify(g)); } catch (_){}
  }
  if (globalThis.MONEY_SEC && (g.fails > 0 || g.until > 0)){
    const hasKey = (typeof globalThis.MONEY_SEC.getDeviceHmacKey === 'function') ? await globalThis.MONEY_SEC.getDeviceHmacKey() : null;
    if (hasKey){
      const ok = g.sig && await globalThis.MONEY_SEC.verifyPayload(`pinguard|${uname}|${g.fails}|${g.until}`, g.sig);
      if (!ok) return { fails: 8, until: Date.now() + 120000, tampered: true };
    } else if (g.sig){
      const ok = await globalThis.MONEY_SEC.verifyPayload(`pinguard|${uname}|${g.fails}|${g.until}`, g.sig);
      if (!ok) return { fails: 8, until: Date.now() + 120000, tampered: true };
    }
  }
  return g;
}
async function recordPinFailure(u){
  const uname = String(u || '').trim().toLowerCase();
  const g = await getPinGuardVerified(uname);
  const fails = (Number(g.fails) || 0) + 1;
  let until = 0;
  if (fails >= 5){
    const step = Math.min(fails - 5, 4);
    until = Date.now() + (30 * Math.pow(2, step)) * 1000;
  }
  const rec = { fails, until };
  if (globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.signPayload === 'function'){
    const sig = await globalThis.MONEY_SEC.signPayload(`pinguard|${uname}|${fails}|${until}`);
    if (sig) rec.sig = sig;
  }
  try { localStorage.setItem(PIN_GUARD_PREFIX + uname, JSON.stringify(rec)); } catch (_){}
  if (globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.saveGuardState === 'function'){
    await globalThis.MONEY_SEC.saveGuardState('pin_' + uname, rec);
  }
  return rec;
}
async function clearPinFailures(u){
  const uname = String(u || '').trim().toLowerCase();
  if (!uname) return;
  try { localStorage.removeItem(PIN_GUARD_PREFIX + uname); } catch (_){}
  if (globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.clearGuardState === 'function'){
    await globalThis.MONEY_SEC.clearGuardState('pin_' + uname);
  }
}

function renderPinLockOverlay(){
  const root = el('pinLockRoot');
  if (!root) return;
  const appV = el('appView');
  if (!_pinLocked || !me){
    if (root.innerHTML) root.innerHTML = '';
    if (typeof document !== 'undefined' && document.body) document.body.classList.remove('pin-locked');
    if (appV && typeof appV.removeAttribute === 'function'){
      appV.removeAttribute('inert');
      appV.removeAttribute('aria-hidden');
    }
    return;
  }
  if (typeof document !== 'undefined' && document.body) document.body.classList.add('pin-locked');
  // Gỡ DOM nhạy cảm khỏi #main, #modalRoot và #chatRoot khi đang khóa PIN (chống đọc lén qua DevTools)
  const mainEl = el('main');
  if (mainEl && mainEl.innerHTML) mainEl.innerHTML = '';
  const mr = el('modalRoot');
  if (mr && mr.innerHTML) mr.innerHTML = '';
  const cr = el('chatRoot');
  if (cr && cr.innerHTML){ cr.innerHTML = ''; _lastRenderedChatKey = ''; }
  if (appV && typeof appV.setAttribute === 'function'){
    appV.setAttribute('inert', '');
    appV.setAttribute('aria-hidden', 'true');
  }
  root.innerHTML = `<div class="pin-lock-overlay" role="dialog" aria-modal="true" aria-labelledby="pinLockTitle">
    <div class="pin-lock-card">
      <div class="pin-lock-av">${esc(initial(nameOf(me.username)))}</div>
      <h3 id="pinLockTitle">${esc(nameOf(me.username))}</h3>
      <p class="hint u-m-pin-hint">Màn hình đang khóa — nhập mã PIN 4–6 số để tiếp tục</p>
      <div class="field u-text-left">
        <label for="pin_unlock_in">Mã PIN</label>
        <input class="input pin-input" id="pin_unlock_in" type="password" inputmode="numeric" maxlength="6" autocomplete="off" placeholder="••••" data-on-enter="unlockWithPin">
      </div>
      <div id="pin_unlock_err"></div>
      <div class="u-flex-g8-mt12">
        <button class="btn primary u-flex-1" type="button" ${A('unlockWithPin')}>Mở khóa</button>
        <button class="btn" type="button" ${A('logout')}>Đăng xuất</button>
      </div>
    </div>
  </div>`;
  const inp = el('pin_unlock_in');
  if (inp) setTimeout(() => { try { inp.focus(); } catch (_){} }, 30);
}

async function lockScreenNow(_arg, _ctx){
  if (!me || mustChangePw) return;
  const rec = await loadPinConfig(me.username);
  if (!rec){
    toast('Chưa thiết lập mã PIN — hãy cài trong Cài đặt → Khóa nhanh PIN.');
    go('settings');
    return;
  }
  _pinLocked = true;
  setPinLockedPersist(me.username, true);
  renderPinLockOverlay();
}

async function unlockWithPin(_arg, _ctx){
  if (!me) return;
  const inp = el('pin_unlock_in');
  const errEl = el('pin_unlock_err');
  const guard = await getPinGuardVerified(me.username);
  if (guard.until && Date.now() < guard.until){
    const waitSec = Math.ceil((guard.until - Date.now()) / 1000);
    if (inp){ inp.classList.add('is-invalid'); inp.value = ''; }
    if (errEl) errEl.innerHTML = `<div class="err">Nhập sai PIN quá nhiều lần. Vui lòng thử lại sau ${waitSec} giây.</div>`;
    return;
  }
  const raw = inp ? String(inp.value || '').trim() : '';
  if (!/^\d{4,6}$/.test(raw)){
    if (inp) inp.classList.add('is-invalid');
    if (errEl) errEl.innerHTML = '<div class="err">Mã PIN gồm 4 đến 6 chữ số.</div>';
    return;
  }
  const rec = await loadPinConfig(me.username);
  if (!rec){
    setPinLockedPersist(me.username, false);
    logout();
    return toast('Cấu hình PIN không hợp lệ — vui lòng đăng nhập lại bằng mật khẩu.');
  }
  let ok = false;
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.verifyPinCode === 'function'){
    ok = await globalThis.MONEY_SEC.verifyPinCode(me.username, raw, rec);
  }
  if (!ok){
    const nextPg = await recordPinFailure(me.username);
    if (nextPg.fails >= 10){
      await clearPinFailures(me.username);
      setPinLockedPersist(me.username, false);
      logout();
      return toast('Nhập sai mã PIN quá 10 lần — đã đăng xuất để bảo vệ tài khoản.');
    }
    if (inp){ inp.classList.add('is-invalid'); inp.value = ''; inp.focus(); }
    const lockNote = (nextPg.until && nextPg.until > Date.now())
      ? ` Tạm khóa ${Math.ceil((nextPg.until - Date.now()) / 1000)} giây.`
      : '';
    if (errEl) errEl.innerHTML = `<div class="err">Mã PIN chưa đúng.${esc(lockNote)}</div>`;
    return;
  }
  await clearPinFailures(me.username);
  // Nâng cấp trong suốt PIN v1 (SHA-256 1 vòng) -> v2 (PBKDF2-SHA256 120.000 vòng)
  if (rec.v === 1 && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.createPinRecord === 'function'){
    try {
      const upgraded = await globalThis.MONEY_SEC.createPinRecord(me.username, raw, rec.idleMin || 0);
      if (upgraded){
        localStorage.setItem(pinKeyFor(me.username), JSON.stringify(upgraded));
        _pinConfigCache = upgraded;
      }
    } catch (_){}
  }
  setPinLockedPersist(me.username, false);
  _pinLocked = false;
  _idleLastAct = Date.now();
  renderPinLockOverlay();
  scheduleRender({ forceMain: true });
  toast('Đã mở khóa màn hình');
}

async function savePinConfig(_arg, _ctx){
  if (!me) return;
  const inp = el('pin_new_in');
  const sel = el('pin_idle_sel');
  const errEl = el('pin_cfg_err');
  const pin = inp ? String(inp.value || '').trim() : '';
  const idleMin = sel ? Number(sel.value || 0) : 0;
  if (!/^\d{4,6}$/.test(pin)){
    if (inp) inp.classList.add('is-invalid');
    if (errEl) errEl.innerHTML = '<div class="err">Mã PIN phải gồm 4–6 chữ số (0-9).</div>';
    return;
  }
  if (!globalThis.MONEY_SEC || typeof globalThis.MONEY_SEC.createPinRecord !== 'function'){
    if (errEl) errEl.innerHTML = '<div class="err">Thiếu module bảo mật cục bộ.</div>';
    return;
  }
  const rec = await globalThis.MONEY_SEC.createPinRecord(me.username, pin, idleMin);
  if (!rec){
    if (errEl) errEl.innerHTML = '<div class="err">Không thể tạo mã PIN.</div>';
    return;
  }
  try { localStorage.setItem(pinKeyFor(me.username), JSON.stringify(rec)); } catch (_){}
  _pinConfigCache = rec;
  _pinLoadedFor = me.username;
  _idleLastAct = Date.now();
  toast('Đã lưu mã PIN khóa nhanh');
  scheduleRender({ forceMain:true });
}

function disablePinLock(){
  if (!me || _pinLocked) return;
  try { localStorage.removeItem(pinKeyFor(me.username)); } catch (_){}
  setPinLockedPersist(me.username, false);
  _pinConfigCache = null;
  _pinLoadedFor = me.username;
  _pinLocked = false;
  renderPinLockOverlay();
  toast('Đã tắt khóa nhanh PIN');
  scheduleRender({ forceMain:true });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && !_idleTimerId){
  const touchIdle = () => { _idleLastAct = Date.now(); };
  ['pointerdown','keydown','scroll'].forEach(ev => document.addEventListener(ev, touchIdle, { passive:true, capture:true }));
  _idleTimerId = setInterval(() => {
    if (!me || mustChangePw || _pinLocked || !_pinConfigCache) return;
    const mins = Number(_pinConfigCache.idleMin || 0);
    if (mins > 0 && Date.now() - _idleLastAct >= mins * 60000){
      _pinLocked = true;
      setPinLockedPersist(me.username, true);
      renderPinLockOverlay();
    }
  }, 15000);
}

async function getFriendshipDoc(id){
  const d = await Store.get('friendships/' + id);
  return d.exists && d.data ? Norm.friendship({ id, ...d.data }) : null;
}

// [S-08, C-05] Chỉ tạo dữ liệu khởi tạo legacy bằng createIfAbsent khi hệ thống trống hoặc do ADMIN chạy
async function ensureLegacyUsers(){
  const legacy = [
    { username:'duy',    name:'Duy',    role:'ADMIN' },
    { username:'nguyen', name:'Nguyen', role:'USER'  },
  ];
  for (const u of legacy){
    await Store.createIfAbsent('users/' + u.username, {
      username: u.username, name: u.name, role: u.role,
      created_by: 'system', created_at: now(), must_change_pw: false
    });
  }
}
async function ensureLegacyFriendship(){
  const id = makePairId('duy', 'nguyen');
  await Store.createIfAbsent('friendships/' + id, {
    user_a: 'duy', user_b: 'nguyen', status: 'ACCEPTED', requested_by: 'system', created_at: now()
  });
}

async function credsDoc(){
  try {
    const d = await Store.get('config/auth');
    return d.exists ? d.data : null;
  } catch (_){
    return null;
  }
}
async function userCredHash(username){
  const d = await Store.get('config/auth/' + username);
  if (d.exists && typeof d.data === 'string') return d.data;
  const all = await credsDoc();
  return (all && typeof all === 'object') ? (all[username] || null) : null;
}
// [C-04] Ghi mật khẩu trực tiếp theo khoá config/auth/{username}, KHÔNG ghi đè cả object config/auth
async function saveUserCred(username, hash){
  await Store.set('config/auth', username, hash);
}
// Giữ saveCreds như lớp bọc tương thích nếu có code gọi nhưng dùng update từng phần tử
async function saveCreds(obj){
  if (!obj || typeof obj !== 'object') return;
  await Store.update('config/auth', obj);
}

// [S-04 + Firebase Auth] Kiểm tra đăng nhập an toàn (chống squatter + backward compatible)
async function checkLogin(username, password){
  const u = String(username || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toLowerCase();
  if (!u || RESERVED_USERNAMES.has(u)) return null;

  let fbAuthRes = null;
  if (Store.db && typeof Store.db.authenticateOrProvision === 'function'){
    fbAuthRes = await Store.db.authenticateOrProvision(u, password || '');
  }

  let user = null;
  let storedHash = null;
  try {
    user = await getUserDoc(u);
    storedHash = await userCredHash(u);
  } catch (_){}

  // Chỉ tự khởi tạo duy/nguyen khi CẢ users lẫn config/auth đều hoàn toàn trống (DB mới tinh)
  if (!user && !storedHash && (u === 'duy' || u === 'nguyen')){
    try {
      const allUsersSnap = await Store.get('users');
      const allCreds = await credsDoc();
      const dbIsBrandNew = (!allUsersSnap.exists || !allUsersSnap.data || !Object.keys(allUsersSnap.data).length) && (!allCreds || !Object.keys(allCreds).length);
      if (dbIsBrandNew){
        await ensureLegacyUsers();
        await ensureLegacyFriendship();
        const dHash = await sha(DEFAULT_PW);
        await saveUserCred('duy', dHash);
        await saveUserCred('nguyen', dHash);
        user = await getUserDoc(u);
        storedHash = dHash;
      }
    } catch (_){}
  }
  if (!user || !storedHash){
    if (fbAuthRes && fbAuthRes.provisioned && Store.db && typeof Store.db.rollbackProvisionedAuth === 'function'){
      await Store.db.rollbackProvisionedAuth().catch(() => {});
    }
    if (fbAuthRes && !fbAuthRes.ok){
      const authCode = String(fbAuthRes.code || '');
      if (authCode === 'auth/too-many-requests'){
        throw Object.assign(new Error(authCode), {
          userMsg: 'Tài khoản tạm thời bị giới hạn đăng nhập trên Firebase do thử nhiều lần. Vui lòng đợi vài phút rồi thử lại.'
        });
      }
      if (authCode === 'auth/network-request-failed'){
        throw Object.assign(new Error(authCode), {
          userMsg: 'Không kết nối được máy chủ xác thực Firebase. Vui lòng kiểm tra mạng và bấm tải lại.'
        });
      }
      if (authCode === 'auth/unauthorized-domain'){
        throw Object.assign(new Error(authCode), {
          userMsg: 'Tên miền hiện tại chưa được cấp quyền xác thực trên Firebase.'
        });
      }
      if (fbAuthRes.fallback || authCode === 'auth/internal-error' || authCode === 'auth/operation-not-allowed' || authCode === 'auth/configuration-not-found'){
        throw Object.assign(new Error(authCode || 'AUTH_INIT_ERR'), {
          userMsg: 'Lỗi bộ nhớ xác thực trên ứng dụng màn hình chính (' + (authCode || 'auth') + '). Vui lòng bấm nút Tải lại ở góc trên rồi đăng nhập lại.'
        });
      }
    }
    if (!user) return null;
    throw Object.assign(new Error('NO_PASSWORD_HASH'), {
      userMsg: 'Tài khoản chưa có mật khẩu, vui lòng liên hệ quản trị viên.'
    });
  }

  const ver = await verifyPasswordHash(password || '', storedHash);
  if (!ver.ok){
    if (fbAuthRes && fbAuthRes.provisioned && Store.db && typeof Store.db.rollbackProvisionedAuth === 'function'){
      await Store.db.rollbackProvisionedAuth().catch(() => {});
    }
    return null;
  }

  if (fbAuthRes && fbAuthRes.ok && Store.db && typeof Store.db.bindAuthUid === 'function'){
    await Store.db.bindAuthUid(u).catch(() => {});
  }

  // Nếu đăng nhập bằng mật khẩu mặc định '1' -> buộc đổi mật khẩu ngay [S-04]
  if (String(password || '') === DEFAULT_PW && !user.must_change_pw){
    await Store.update('users/' + u, { must_change_pw: true });
    user.must_change_pw = true;
  }
  // Nếu cờ pw_upgrade đang bật và hash còn ở dạng SHA-256 cũ -> nâng cấp lên PBKDF2/Argon2id ngay lúc đăng nhập
  if (ver.isLegacy && isPwUpgradeEnabled() && String(password || '') !== DEFAULT_PW){
    try {
      const upgraded = await makePasswordHash(password);
      await saveUserCred(u, upgraded);
    } catch (_){}
  }
  return user;
}

// [S-05 + V9 + V12] Giới hạn thử sai đăng nhập: await HMAC trước khi ghi + sao lưu IndexedDB chống xóa localStorage
const LOGIN_GUARD_KEY = 'sochung.login_guard';
function getLoginGuard(){
  try {
    return JSON.parse(localStorage.getItem(LOGIN_GUARD_KEY) || '{"fails":0,"until":0}') || { fails:0, until:0 };
  } catch (_){ return { fails:0, until:0 }; }
}
async function getLoginGuardVerified(){
  let rawStr = null;
  try { rawStr = localStorage.getItem(LOGIN_GUARD_KEY); } catch (_){}
  let g = getLoginGuard();
  const mirrored = (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.loadGuardState === 'function')
    ? await globalThis.MONEY_SEC.loadGuardState('login')
    : null;
  if (!rawStr && mirrored && (mirrored.fails > 0 || mirrored.until > Date.now())){
    g = { ...mirrored };
    try { localStorage.setItem(LOGIN_GUARD_KEY, JSON.stringify(g)); } catch (_){}
  }
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && (g.fails > 0 || g.until > 0)){
    const hasKey = (typeof globalThis.MONEY_SEC.getDeviceHmacKey === 'function') ? await globalThis.MONEY_SEC.getDeviceHmacKey() : null;
    if (hasKey){
      const ok = g.sig && await globalThis.MONEY_SEC.verifyPayload(`${g.fails}|${g.until}`, g.sig);
      if (!ok) return { fails: 7, until: Date.now() + 120000, tampered: true };
    } else if (g.sig){
      const ok = await globalThis.MONEY_SEC.verifyPayload(`${g.fails}|${g.until}`, g.sig);
      if (!ok) return { fails: 7, until: Date.now() + 120000, tampered: true };
    }
  }
  return g;
}
async function recordLoginFailure(){
  const g = await getLoginGuardVerified();
  const fails = (g.fails || 0) + 1;
  let until = 0;
  if (fails >= 5){
    const step = Math.min(fails - 5, 5); // 30s, 60s, 120s, 240s, 480s, 900s (tối đa 15 phút)
    const sec = step === 5 ? 900 : (30 * Math.pow(2, step));
    until = Date.now() + sec * 1000;
  }
  const rec = { fails, until };
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.signPayload === 'function'){
    const sig = await globalThis.MONEY_SEC.signPayload(`${fails}|${until}`);
    if (sig) rec.sig = sig;
  }
  try { localStorage.setItem(LOGIN_GUARD_KEY, JSON.stringify(rec)); } catch (_){}
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.saveGuardState === 'function'){
    await globalThis.MONEY_SEC.saveGuardState('login', rec);
  }
  return rec;
}
async function clearLoginFailures(){
  try { localStorage.removeItem(LOGIN_GUARD_KEY); } catch (_){}
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.clearGuardState === 'function'){
    await globalThis.MONEY_SEC.clearGuardState('login');
  }
}

/* ---------------- session [S-03, R-08, V9 HMAC, V12 Sync-Sign] ---------------- */
const SESS = 'sochung.session';
async function saveSession(u){
  const at = Date.now();
  let payload = { v:2, u, at };
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.signPayload === 'function'){
    try {
      const sig = await globalThis.MONEY_SEC.signPayload(`v3|${u}|${at}`);
      if (sig) payload = { v:3, u, at, sig };
    } catch (_){}
  }
  try {
    localStorage.setItem(SESS, JSON.stringify(payload));
  } catch (_){}
  return payload;
}
function readSession(){
  try {
    const s = JSON.parse(localStorage.getItem(SESS) || 'null');
    if (!s || (s.v !== 2 && s.v !== 3) || !s.u || typeof s.at !== 'number') return null;
    if (Date.now() - s.at > 1000 * 60 * 60 * 24 * 14) return null;
    return s;
  } catch (_){ return null; }
}
async function verifySessionSignature(s){
  if (!s) return false;
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC){
    const hmacKey = await globalThis.MONEY_SEC.getDeviceHmacKey();
    if (hmacKey){
      // Chặn tấn công hạ cấp từ v3 (có HMAC) xuống v2 (không chữ ký)
      if (s.v !== 3 || !s.sig) return false;
      return await globalThis.MONEY_SEC.verifyPayload(`v3|${s.u}|${s.at}`, s.sig);
    }
  }
  return s.v === 2;
}
function isSessionValidForUser(sess, userDoc){
  if (!sess || !userDoc) return false;
  if (userDoc.pw_changed_at){
    const changedMs = Date.parse(userDoc.pw_changed_at);
    if (Number.isFinite(changedMs) && sess.at < changedMs - 1000) return false;
  }
  return true;
}

function logout(){
  if (me) log('LOGOUT', 'session', me.username, {}).catch(() => {});
  // [R-08] Huỷ toàn bộ listener đang lắng nghe (cả chính lẫn listener theo cặp/nhóm/sổ tiết kiệm)
  _clearAllListeners();
  if (Store.db && typeof Store.db.signOutAuth === 'function'){
    Store.db.signOutAuth().catch(() => {});
  }
  try { localStorage.removeItem(SESS); } catch (_){}
  const prevUser = me ? me.username : '';
  me = null;
  if (prevUser) setPinLockedPersist(prevUser, false);
  _pinLocked = false;
  _pinConfigCache = null;
  _pinLoadedFor = '';
  renderPinLockOverlay();
  applyTheme(getSavedThemePref(''), { persist:false, silent:true });
  mustChangePw = false;
  peer = null;
  chatOpen = false;
  chatThread = null;
  _lastRenderedChatKey = '';
  _lastNavHTML = '';
  _lastMnavHTML = '';
  _lastMtopHTML = '';
  _chatSearchQ = '';
  _chatReplyTo = null;
  _chatAttachTxn = null;
  route = { path:'dashboard', param:null };
  uiFilter = { status:'ALL', q:'', sort:'new', month:'ALL', budgetMonth:'', cat:'ALL', txnMonth:'ALL', statsMonths:6, groupQ:'' };
  ALL_WATCH_COLS.forEach(c => {
    if (c === 'config') Data.config = Object.create(null);
    else Data[c] = [];
    delete Data.loaded[c];
  });
  Data.usersById = Object.create(null);
  Data.ready = false;
  _txnsRev++;
  rebuildIdx();
  closeModal();
  const appV = el('appView');
  if (appV){
    appV.classList.remove('on');
    if (typeof appV.removeAttribute === 'function'){
      appV.removeAttribute('inert');
      appV.removeAttribute('aria-hidden');
    }
  }
  if (typeof document !== 'undefined' && 'title' in document){
    document.title = 'Sổ chung — Quản lý chi tiêu & cân nợ';
  }
  setVisible(el('loginView'), true);
  const cr = el('chatRoot'); if (cr) cr.innerHTML = '';
  const mainEl = el('main'); if (mainEl) mainEl.innerHTML = '';
  const uIn = el('u'), pIn = el('p'), errEl = el('loginErr');
  if (uIn) uIn.value = '';
  if (pIn) { pIn.value = ''; pIn.type = 'password'; }
  if (errEl) errEl.innerHTML = '';
}
let _lastResyncPromptAt = 0;
function isPermissionDeniedError(err){
  const code = String((err && (err.code || err.message)) || '').toLowerCase();
  return code.includes('permission') || code.includes('denied');
}
function isMissingFirebaseAuthSession(){
  return !!(Store.db && typeof Store.db.authCurrentUser === 'function' && !Store.db.authCurrentUser());
}
function promptFirebaseAuthResync(prefillUser){
  const ts = Date.now();
  if (ts - _lastResyncPromptAt < 1500) return;
  _lastResyncPromptAt = ts;
  const fallbackUser = prefillUser || (me && me.username) || (readSession() && readSession().u) || '';
  logout();
  const uIn = el('u'), pIn = el('p'), errEl = el('loginErr');
  if (uIn && fallbackUser) uIn.value = String(fallbackUser);
  if (errEl) errEl.innerHTML = '<div class="notice"><span>Bảo mật Firebase Auth vừa được bật — vui lòng nhập mật khẩu đăng nhập lại 1 lần để đồng bộ phiên.</span></div>';
  if (pIn && typeof pIn.focus === 'function') pIn.focus();
  toast('Vui lòng đăng nhập lại 1 lần để kích hoạt phiên bảo mật mới.');
}
let _essentialBindRetryAt = 0;
function handleStoreWatchError(ctxLabel, col, e){
  if (isPermissionDeniedError(e)){
    if (isMissingFirebaseAuthSession()){
      promptFirebaseAuthResync();
      return;
    }
    if (ESSENTIAL_COLS.includes(col)){
      if (me && Store.db && typeof Store.db.ensureAuthUidBound === 'function' && Date.now() - _essentialBindRetryAt > 10000){
        _essentialBindRetryAt = Date.now();
        const u = me.username;
        Store.db.ensureAuthUidBound(u).then(res => {
          if (res && res.ok && me && me.username === u) startApp(me).catch(() => {});
          else promptFirebaseAuthResync(u);
        }).catch(() => promptFirebaseAuthResync(u));
        return;
      }
      promptFirebaseAuthResync(me && me.username);
      return;
    }
  }
  recordDiagError(ctxLabel + ':' + col, e);
  toast('Lỗi tải dữ liệu: ' + ((e && e.code) || 'mạng'));
}
/* ===== /V4 ===== */
/* ===== V4 · [K6, K9, U-01, U-07..U-16, U-22, U-24] Điều hướng, Bộ lập lịch Render & Thống kê ===== */
const NAV = [
  {p:'dashboard',   t:'Tổng quan',     m:'Tổng quan', ic:'ic-home',      grp:'Sổ chung'},
  {p:'transactions',t:'Giao dịch',     m:'Giao dịch', ic:'ic-list',      grp:'Sổ chung'},
  {p:'new',         t:'Tạo giao dịch', m:null,        ic:'ic-plus',      grp:'Sổ chung'},
  {p:'settlements', t:'Cân nợ',        m:'Cân nợ',    ic:'ic-scale',     grp:'Sổ chung'},
  {p:'history',     t:'Lịch sử trả',   m:null,        ic:'ic-clock',     grp:'Sổ chung'},
  {p:'friends',     t:'Kết bạn',       m:null,        ic:'ic-user-plus', grp:'Sổ chung'},
  {p:'groups',      t:'Nhóm',          m:'Nhóm',      ic:'ic-users',     grp:'Nhóm & Cá nhân'},
  {p:'stats',       t:'Thống kê',      m:null,        ic:'ic-chart',     grp:'Nhóm & Cá nhân'},
  {p:'savings',     t:'Sổ tiết kiệm',  m:null,        ic:'ic-piggy',     grp:'Nhóm & Cá nhân'},
  {p:'budget',      t:'Ngân sách',     m:null,        ic:'ic-wallet',    grp:'Nhóm & Cá nhân'},
  {p:'activity',    t:'Nhật ký',       m:null,        ic:'ic-activity',  grp:'Hệ thống'},
  {p:'settings',    t:'Cài đặt',       m:null,        ic:'ic-settings',  grp:'Hệ thống'},
  {p:'admin',       t:'Quản trị',      m:null,        ic:'ic-shield',    grp:'Hệ thống', admin:true},
];

const navCls = n => (route.path === n.p ? 'active' : '') + (lockedPage(n.p) ? ' locked' : '');
const svgIc = (id, sz = 17) => `<svg class="ic" width="${sz}" height="${sz}" aria-hidden="true"><use href="#${esc(id)}"/></svg>`;

function vLocked(path){
  const n = NAV.find(x => x.p === path);
  return `
  <div class="page-head"><div><h2>${esc(n ? n.t : 'Tính năng')}</h2></div></div>
  <div class="panel"><div class="empty">
    <div class="empty-ic">${svgIc('ic-shield', 18)}</div>
    <b>Tính năng dành cho tài khoản VIP</b>
    Tài khoản gói Thường chưa dùng được trang này. Liên hệ quản trị viên để nâng cấp lên VIP.
    <div class="u-mt-12"><a class="btn primary" href="#/dashboard">Về Tổng quan</a></div>
  </div></div>`;
}

function vSkeleton(title){
  return `
  <div class="page-head"><div><h2>${esc(title || 'Đang tải…')}</h2><p>Đang đồng bộ dữ liệu sổ chung…</p></div></div>
  <div class="grid cards u-mb-16">
    <div class="skel skel-card"></div><div class="skel skel-card"></div><div class="skel skel-card"></div>
  </div>
  <div class="panel"><div class="body">
    <div class="skel skel-row"></div><div class="skel skel-row"></div><div class="skel skel-row"></div>
  </div></div>`;
}

function setVisible(node, show){
  if (!node) return;
  if (node.classList){
    if (show){ if (node.classList.remove) node.classList.remove('u-hide'); }
    else { if (node.classList.add) node.classList.add('u-hide'); }
  }
  if (node.style) node.style.display = show ? '' : 'none';
}
function applyDynamicWidths(scope){
  if (!scope || typeof scope.querySelectorAll !== 'function') return;
  scope.querySelectorAll('[data-pct]').forEach(node => {
    const pct = Math.max(0, Math.min(100, Number(node.getAttribute('data-pct')) || 0));
    if (node.style) node.style.width = pct + '%';
  });
}

function updateConnectionUI(online){
  const dot = el('connDot');
  if (dot){
    dot.className = 'conn-dot ' + (online ? 'on' : 'off');
    dot.title = online ? 'Đã kết nối máy chủ' : 'Mất kết nối — thay đổi sẽ gửi khi có mạng';
  }
  setVisible(el('netBanner'), !online);
}

function checkMinClientVersion(){
  const minV = Data.config && Data.config.client && Number(Data.config.client.min_version);
  if (Number.isFinite(minV) && minV > APP_VERSION){
    const m = el('main');
    if (m){
      m.innerHTML = `<div class="panel"><div class="empty">
        <div class="empty-ic">${svgIc('ic-alert', 18)}</div>
        <b>Đã có phiên bản mới (v${esc(minV)})</b>
        Phiên bản hiện tại trên trình duyệt (v${APP_VERSION}) đã cũ. Vui lòng tải lại trang để cập nhật và bảo vệ dữ liệu.
        <div class="u-mt-12"><button class="btn primary" type="button" ${A('reloadPage')}>Tải lại trang ngay</button></div>
      </div></div>`;
    }
    return true;
  }
  return false;
}

function openMoreSheet(){
  const friendReq = pendingIncoming().length;
  const moreItems = NAV.filter(n => !n.m && (!n.admin || canManageUsers()));
  const friends = acceptedFriends();
  const peersHtml = friends.length > 1 ? `<div class="more-peers">
    <div class="meta u-mb-6">Đổi sổ chung nhanh</div>
    <div class="chips">${friends.map(u =>
      `<button type="button" class="chip ${u === peer ? 'on' : ''}" ${A('switchPeerFromSheet', u)}>${esc(nameOf(u))}</button>`).join('')}</div>
  </div>` : '';
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Menu mở rộng</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <div class="more-me-card">
      <div class="who">
        <div class="avatar">${esc(initial(nameOf(me.username)))}</div>
        <div><b>${esc(nameOf(me.username))}</b><small>${esc(ROLE_VI[myRole()])}</small></div>
      </div>
      <span class="meta"><span class="conn-dot ${Store.online ? 'on' : 'off'}"></span>${Store.online ? 'Trực tuyến' : 'Ngoại tuyến'}</span>
    </div>
    ${peersHtml}
    <div class="more-grid">
      <button type="button" class="more-item" ${A('openThemeFromSheet')}>
        <span class="u-iflex-g8">${svgIc('ic-palette', 17)}Giao diện màu</span>
        <span class="tag">${esc(getThemeMeta(resolveEffectiveTheme(getSavedThemePref())).scheme === 'light' ? 'Sáng' : 'Tối')}</span>
      </button>
      ${moreItems.map(n => {
        const badge = (n.p === 'friends' && friendReq) ? `<span class="badge">${friendReq}</span>` : '';
        return `<a href="#/${n.p}" class="more-item ${lockedPage(n.p) ? 'locked' : ''}" ${A('closeModal')}>
          <span class="u-iflex-g8">${svgIc(n.ic, 17)}${esc(n.t)}</span>
          ${badge}
        </a>`;
      }).join('')}
    </div>
  </div>
  <footer class="u-jc-between">
    <button class="btn danger sm" type="button" ${A('logout')}>${svgIc('ic-logout', 15)} Đăng xuất</button>
    <button class="btn" type="button" ${A('closeModal')}>Đóng</button>
  </footer>`);
}
function switchPeerFromSheet(u){
  closeModal();
  switchPeer(u);
}
function openThemeFromSheet(){
  closeModal();
  openThemeModal();
}

let _isComposing = false;
let _formDirty = false;
let _mainStale = false;
let _renderTimer = 0;
let _pressHoldBusy = false;
let _pressPending = false;
let _enterTimer = 0;

function triggerMainEnter(){
  const mainEl = el('main');
  if (!mainEl) return;
  mainEl.classList.remove('enter');
  if (_enterTimer) clearTimeout(_enterTimer);
  // V9: Dùng double-RAF thay cho forced reflow offsetWidth để không rớt khung hình 60fps
  if (typeof requestAnimationFrame === 'function'){
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        mainEl.classList.add('enter');
        _enterTimer = setTimeout(() => mainEl.classList.remove('enter'), 620);
      });
    });
  } else {
    mainEl.classList.add('enter');
    _enterTimer = setTimeout(() => mainEl.classList.remove('enter'), 620);
  }
}

function clearFieldErrors(node){
  if (!node || !node.classList) return;
  node.classList.remove('is-invalid');
  node.removeAttribute('aria-invalid');
  const scope = node.closest ? node.closest('.modal, .panel, form, #pinLockRoot') : null;
  if (!scope || !scope.querySelectorAll) return;
  scope.querySelectorAll('[id$="_err"]').forEach(errBox => {
    if (errBox.innerHTML) errBox.innerHTML = '';
  });
}

if (typeof document !== 'undefined'){
  document.addEventListener('compositionstart', () => { _isComposing = true; }, true);
  document.addEventListener('compositionend', e => {
    _isComposing = false;
    const t = (e && e.target) || document.activeElement;
    if (t && t.tagName === 'INPUT'){
      if (t.classList && t.classList.contains('num') && t.type !== 'month' && t.type !== 'date'){
        formatMoneyInputLive(t);
      }
      if (t.id === 'f_title' || t.id === 'q_title' || t.id === 'gt_title'){
        maybeAutoPickCategory(t);
      }
    }
    if (_mainStale) scheduleRender();
  }, true);
  document.addEventListener('paste', e => {
    const t = e.target;
    if (!t || t.tagName !== 'INPUT' || !t.classList || !t.classList.contains('num') || t.type === 'month' || t.type === 'date') return;
    const clip = (e.clipboardData || window.clipboardData);
    if (!clip) return;
    const raw = clip.getData('text');
    if (!raw || !/\d/.test(raw)) return;
    e.preventDefault();
    const cleaned = raw.replace(/\s*(?:vnđ|vnd|₫|đ|d)\s*$/i, '').replace(/[^\d]/g, '').replace(/^0+(?=\d)/, '');
    if (!cleaned) return;
    const start = typeof t.selectionStart === 'number' ? t.selectionStart : t.value.length;
    const end = typeof t.selectionEnd === 'number' ? t.selectionEnd : t.value.length;
    const merged = (t.value.slice(0, start) + cleaned + t.value.slice(end)).replace(/[^\d]/g, '');
    t.value = merged;
    clearFieldErrors(t);
    formatMoneyInputLive(t);
    try { t.dispatchEvent(new Event('input', { bubbles:true })); } catch (_){}
  }, true);
  document.addEventListener('input', e => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')){
      clearFieldErrors(t);
    }
    if (t && t.closest && t.closest('#main') && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')){
      if (t.id !== 'txnSearchInput' && t.id !== 'grpTxnSearch' && !t.hasAttribute('data-filter-ctrl')) _formDirty = true;
    }
    if (t && t.classList && t.classList.contains('num') && t.tagName === 'INPUT' && t.type !== 'month' && t.type !== 'date'){
      formatMoneyInputLive(t);
    }
    if (t && t.id === 'pw2'){
      updatePwStrengthUI(t.value);
    }
    if (t && (t.id === 'f_title' || t.id === 'q_title' || t.id === 'gt_title')){
      maybeAutoPickCategory(t);
    }
  }, true);
  document.addEventListener('change', e => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')){
      clearFieldErrors(t);
    }
  }, true);
  document.addEventListener('focusout', e => {
    const t = e.target;
    if (t && t.closest && t.closest('#main') && _mainStale && route.path !== 'new'){
      setTimeout(() => {
        const act = document.activeElement;
        if (!act || !act.closest || !act.closest('#main') || !['INPUT','TEXTAREA','SELECT'].includes(act.tagName)){
          _formDirty = false;
          if (_mainStale) scheduleRender({ forceMain:true });
        }
      }, 80);
    }
  }, true);
}

// [V5] Tính danh sách chip gợi ý mệnh giá nhanh cho ô tiền VND
function quickAmountSuggestions(rawDigits, maxCap = MAX_AMOUNT){
  const cap = Number.isSafeInteger(maxCap) && maxCap > 0 ? Math.min(maxCap, MAX_AMOUNT) : MAX_AMOUNT;
  const d = String(rawDigits || '').replace(/^0+/, '').replace(/[^\d]/g, '');
  if (!d){
    if (cap < MAX_AMOUNT){
      // Gợi ý theo tỷ lệ nợ còn lại (25%, 50%, 100%) cho modal trả một phần / cân nợ
      const ratios = [0.25, 0.5, 1];
      const out = [];
      for (const r of ratios){
        const v = r === 1 ? cap : Math.max(1000, Math.round((cap * r) / 1000) * 1000);
        if (v > 0 && v <= cap && !out.some(x => x.val === v)){
          out.push({ val: v, label: r === 1 ? `Trả hết (${shortVnd(v)})` : `${Math.round(r * 100)}% (${shortVnd(v)})` });
        }
      }
      return out;
    }
    return [50000, 100000, 200000, 500000]
      .filter(v => v <= cap)
      .map(v => ({ val: v, label: '+' + shortVnd(v) }));
  }
  if (d.length > 5) return [];
  const base = Number(d);
  if (!Number.isSafeInteger(base) || base <= 0) return [];
  const mults = [1000, 10000, 100000, 1000000];
  const out = [];
  for (const m of mults){
    const v = base * m;
    if (v > 0 && v <= cap && v !== base && out.length < 3){
      out.push({ val: v, label: _vndFmt.format(v) + ' ₫' });
    }
  }
  return out;
}

function renderMoneyChips(input){
  if (!input || !input.parentElement || input.hasAttribute('data-no-chips')) return;
  let wrap = input.parentElement.querySelector('.amt-chips');
  if (!wrap){
    wrap = document.createElement('div');
    wrap.className = 'amt-chips';
    input.parentElement.appendChild(wrap);
  }
  const maxAttr = Number(input.getAttribute('data-max-amt') || 0);
  const cleanDigits = String(input.value || '').replace(/[^\d]/g, '');
  // Với ô đã điền sẵn giá trị khớp maxAttr, vẫn hiện gợi ý tỷ lệ nếu có data-max-amt
  const seed = (maxAttr > 0 && Number(cleanDigits) === maxAttr) ? '' : cleanDigits;
  const list = quickAmountSuggestions(seed, maxAttr > 0 ? maxAttr : MAX_AMOUNT);
  if (!list.length){
    wrap.innerHTML = '';
    setVisible(wrap, false);
    return;
  }
  setVisible(wrap, true);
  const targetId = input.id || '';
  if (!targetId) return;
  wrap.innerHTML = list.map(item =>
    `<button type="button" class="amt-chip" ${A('pickQuickAmount', targetId, item.val)}>${esc(item.label)}</button>`
  ).join('');
}

function pickQuickAmount(inputId, val){
  const input = el(inputId);
  if (!input) return;
  const num = Math.trunc(Number(val));
  if (!Number.isSafeInteger(num) || num <= 0) return;
  input.value = fmtInputNum(num);
  formatMoneyInputLive(input);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}

function enhanceMoneyInputs(container){
  if (!container || !container.querySelectorAll) return;
  const inputs = container.querySelectorAll('input.num:not([type="month"]):not([type="date"])');
  for (const inp of inputs){
    const check = V.money(inp.value);
    updateMoneyHint(inp, check.ok ? check.value : 0, '');
    if (inp.id) renderMoneyChips(inp);
  }
  enhanceDateInputs(container);
}

// [V6] Nhãn biểu tượng danh mục, Bộ chọn danh mục 1 chạm & Đoán danh mục thông minh
function catBadge(cat){
  const c = CATEGORIES.includes(cat) ? cat : 'Other';
  return `<span class="cat-badge" data-cat="${esc(c)}">${svgIc(CAT_IC[c] || 'ic-cat-other', 13)}<span>${esc(CAT_VI[c] || c)}</span></span>`;
}

const AUTO_CAT_RULES = [
  ['Drinks', ['tra sua','ca phe','cafe','coffee','highlands','phuc long','katinat','starbucks','nuoc ep','sinh to','matcha','tra dao','nuoc ngot','bia','cocktail']],
  ['Entertainment', ['xem phim','cgv','lotte cinema','galaxy','netflix','spotify','youtube','karaoke','bida','bowling','game','concert','ve tham quan','khu vui choi']],
  ['Transport', ['grab','xanh sm','taxi','xang','gui xe','do xang','ve xe','ve may bay','tau hoa','xe buyt','bus','uber','thu phi']],
  ['Bills', ['tien dien','tien nuoc','wifi','internet','tien nha','tien phong','chung cu','dien thoai','cuoc 4g','cuoc 5g','tien rac','hoa don']],
  ['Shopping', ['shopee','lazada','tiki','tiktok','sieu thi','bach hoa','winmart','coopmart','aeon','quan ao','giay dep','my pham','mua sam']],
  ['Food', ['an sang','an trua','an toi','an dem','an vat','pho','bun','com','lau','nuong','banh mi','banh cuon','pizza','sushi','chao','hu tieu','mi cay','buffet','nhau','do an','ga ran','kfc','jollibee']]
];

function guessCategoryFromTitle(rawTitle){
  const clean = V.fold(rawTitle || '').replace(/[^a-z0-9]+/g, ' ').trim();
  if (clean.length < 2) return null;
  const padded = ' ' + clean + ' ';
  for (const [cat, words] of AUTO_CAT_RULES){
    for (const w of words){
      if (padded.includes(' ' + w + ' ')) return cat;
    }
  }
  return null;
}

function renderCatPicker(inputId, selectedCat, manualLocked = false){
  const sel = CATEGORIES.includes(selectedCat) ? selectedCat : 'Other';
  return `<div class="cat-picker" id="${esc(inputId)}_picker" data-manual="${manualLocked ? '1' : '0'}">
    <select id="${esc(inputId)}" class="u-hide" aria-hidden="true">${CATEGORIES.map(c =>
      `<option value="${c}" ${c === sel ? 'selected' : ''}>${esc(CAT_VI[c])}</option>`).join('')}</select>
    ${CATEGORIES.map(c => `<button type="button" class="cat-opt ${c === sel ? 'on' : ''}" data-cat="${c}" ${A('selectCategoryPill', inputId, c)}>
      ${svgIc(CAT_IC[c], 15)}<span>${esc(CAT_VI[c])}</span>
    </button>`).join('')}
  </div>`;
}

function selectCategoryPill(inputId, cat, ctx){
  if (!CATEGORIES.includes(cat)) return;
  const selEl = el(inputId);
  if (selEl) selEl.value = cat;
  const picker = el(inputId + '_picker');
  if (picker){
    if (ctx && ctx.node) picker.setAttribute('data-manual', '1');
    picker.querySelectorAll('.cat-opt').forEach(btn => {
      const match = btn.getAttribute('data-cat') === cat;
      btn.classList.toggle('on', match);
      if (match && !(ctx && ctx.node)){
        btn.classList.remove('auto-flash');
        if (typeof requestAnimationFrame === 'function'){
          requestAnimationFrame(() => btn.classList.add('auto-flash'));
        } else {
          btn.classList.add('auto-flash');
        }
      }
    });
  }
  const autoTag = el(inputId + '_autotag');
  if (autoTag) autoTag.textContent = (ctx && ctx.node) ? '' : '· Đã gợi ý tự động';
}

function maybeAutoPickCategory(titleInput){
  const map = { f_title:'f_cat', q_title:'q_cat', gt_title:'gt_cat' };
  const catId = map[titleInput.id];
  if (!catId) return;
  const picker = el(catId + '_picker');
  if (picker && picker.getAttribute('data-manual') === '1') return;
  const guessed = guessCategoryFromTitle(titleInput.value);
  if (guessed && el(catId) && el(catId).value !== guessed){
    selectCategoryPill(catId, guessed, null);
  }
}

// [V6] Chip chọn nhanh Ngày (Hôm nay / Hôm qua / Hôm kia)
function enhanceDateInputs(container){
  if (!container || !container.querySelectorAll) return;
  const dateInputs = container.querySelectorAll('input[type="date"]');
  const d0 = relativeISODate(0), d1 = relativeISODate(-1), d2 = relativeISODate(-2);
  const presets = [
    { iso: d0, lbl: 'Hôm nay' },
    { iso: d1, lbl: 'Hôm qua' },
    { iso: d2, lbl: 'Hôm kia' }
  ];
  for (const inp of dateInputs){
    if (!inp.id || !inp.parentElement || inp.hasAttribute('data-no-chips')) continue;
    let wrap = inp.parentElement.querySelector('.date-chips');
    if (!wrap){
      wrap = document.createElement('div');
      wrap.className = 'date-chips';
      inp.parentElement.appendChild(wrap);
      inp.addEventListener('change', () => enhanceDateInputs(inp.parentElement));
    }
    const cur = inp.value;
    wrap.innerHTML = presets.map(p =>
      `<button type="button" class="date-chip ${cur === p.iso ? 'on' : ''}" ${A('pickQuickDate', inp.id, p.iso)}>${esc(p.lbl)}</button>`
    ).join('');
  }
}

function pickQuickDate(inputId, iso){
  const inp = el(inputId);
  if (!inp || !V.date(iso).ok) return;
  inp.value = iso;
  if (inp.parentElement) enhanceDateInputs(inp.parentElement);
  inp.dispatchEvent(new Event('change', { bubbles: true }));
}

// [V6] Chế độ ẩn số dư riêng tư (Privacy Mask) lưu trên thiết bị
const PRIV_KEY = 'sochung.privacy';
let _privacyOn = false;
try { _privacyOn = localStorage.getItem(PRIV_KEY) === '1'; } catch (_){}

function applyPrivacyUI(){
  if (typeof document === 'undefined' || !document.body) return;
  if (_privacyOn) document.body.classList.add('privacy-on');
  else document.body.classList.remove('privacy-on');
  [el('privBtn'), el('mPrivBtn')].forEach(btn => {
    if (!btn) return;
    if (btn.classList){
      if (_privacyOn) btn.classList.add('active-priv');
      else btn.classList.remove('active-priv');
    }
    btn.setAttribute('aria-label', _privacyOn ? 'Hiện số tiền' : 'Ẩn số tiền');
    btn.setAttribute('title', _privacyOn ? 'Đang ẩn số tiền (bấm để hiện)' : 'Ẩn số tiền nơi đông người');
    btn.innerHTML = `<svg class="ic" width="16" height="16"><use href="#${_privacyOn ? 'ic-eye-off' : 'ic-eye'}"/></svg>`;
  });
}

function togglePrivacyMode(){
  _privacyOn = !_privacyOn;
  try { localStorage.setItem(PRIV_KEY, _privacyOn ? '1' : '0'); } catch (_){}
  applyPrivacyUI();
  toast(_privacyOn ? 'Đã bật chế độ ẩn số dư riêng tư' : 'Đã hiện lại số dư');
}

/* ===== V8 · HỆ THỐNG TÙY CHỈNH GIAO DIỆN MÀU SẮC CÁ NHÂN (MULTI-THEME STUDIO) ===== */
const THEME_KEY = 'sochung.theme';
const THEMES = [
  {
    id: 'obsidian',
    name: 'Nguyên bản Private Bank',
    sub: 'Đen Graphite & Vàng kim (Gốc)',
    scheme: 'dark',
    themeColor: '#0C0E12',
    swBg: '#0C0E12', swCard: '#191C21', swText: '#F2EFE8', swAccent: '#C9A15F', swCredit: '#3FAF7D', swDebit: '#C96F4B'
  },
  {
    id: 'ivory',
    name: 'Kem Ngà Sổ Giấy',
    sub: 'Sáng dịu mắt · Giấy Vellum & Đồng cổ',
    scheme: 'light',
    themeColor: '#F2EFE9',
    swBg: '#F2EFE9', swCard: '#FAF8F4', swText: '#221E1A', swAccent: '#85643A', swCredit: '#236E51', swDebit: '#A34E32'
  },
  {
    id: 'nordic',
    name: 'Trắng Sứ Bắc Âu',
    sub: 'Sáng tối giản · Xanh đá Fjord trầm',
    scheme: 'light',
    themeColor: '#EFF2F5',
    swBg: '#EFF2F5', swCard: '#F9FAFB', swText: '#18222F', swAccent: '#36587A', swCredit: '#1F6F61', swDebit: '#A65233'
  },
  {
    id: 'matcha',
    name: 'Xanh Trà Matcha',
    sub: 'Sáng tĩnh tại · Giấy Washi & Men ngọc',
    scheme: 'light',
    themeColor: '#EFF2EE',
    swBg: '#EFF2EE', swCard: '#F8FAF7', swText: '#1B261F', swAccent: '#3D6652', swCredit: '#256E4F', swDebit: '#A45338'
  },
  {
    id: 'sakura',
    name: 'Hồng Phấn Rose-Gold',
    sub: 'Sáng sang trọng · Lụa Champagne trầm',
    scheme: 'light',
    themeColor: '#F4EFEF',
    swBg: '#F4EFEF', swCard: '#FAF7F7', swText: '#251C1F', swAccent: '#8C5260', swCredit: '#266E55', swDebit: '#A6503A'
  },
  {
    id: 'ocean',
    name: 'Xanh Đại Dương Đêm',
    sub: 'Tối trầm tĩnh · Đá biển sâu & Bạc lam',
    scheme: 'dark',
    themeColor: '#0B1017',
    swBg: '#0B1017', swCard: '#111822', swText: '#E6ECF2', swAccent: '#6896BE', swCredit: '#42AD86', swDebit: '#CC795A'
  }
];
const THEME_IDS = new Set(THEMES.map(t => t.id));
let _activeThemePref = null;

function getSavedThemePref(forUser){
  if (forUser === undefined && _activeThemePref){
    return _activeThemePref;
  }
  const u = String(forUser !== undefined ? forUser : (me && me.username ? me.username : '')).trim().toLowerCase();
  try {
    const userPref = u ? localStorage.getItem(`${THEME_KEY}.${u}`) : null;
    if (userPref && (userPref === 'auto' || THEME_IDS.has(userPref))) return userPref;
    const devPref = localStorage.getItem(THEME_KEY);
    if (devPref && (devPref === 'auto' || THEME_IDS.has(devPref))) return devPref;
  } catch (_){}
  return _activeThemePref || 'obsidian';
}

function resolveEffectiveTheme(pref){
  const p = (pref === 'auto' || THEME_IDS.has(pref)) ? pref : 'obsidian';
  if (p === 'auto'){
    const isLightOS = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    return isLightOS ? 'ivory' : 'obsidian';
  }
  return p;
}

function getThemeMeta(themeId){
  return THEMES.find(t => t.id === themeId) || THEMES[0];
}

function applyTheme(pref, opts = {}){
  const validPref = (pref === 'auto' || THEME_IDS.has(pref)) ? pref : 'obsidian';
  _activeThemePref = validPref;
  const effId = resolveEffectiveTheme(validPref);
  const meta = getThemeMeta(effId);

  if (opts.persist !== false){
    try {
      localStorage.setItem(THEME_KEY, validPref);
      if (me && me.username){
        localStorage.setItem(`${THEME_KEY}.${me.username}`, validPref);
      }
    } catch (_){}
  }

  if (typeof document !== 'undefined' && document.documentElement){
    const root = document.documentElement;
    // Bảo toàn 100% giao diện gốc: khi effId === 'obsidian', gỡ sạch data-theme & data-scheme
    if (effId === 'obsidian'){
      root.removeAttribute('data-theme');
      root.removeAttribute('data-scheme');
    } else {
      root.setAttribute('data-theme', effId);
      root.setAttribute('data-scheme', meta.scheme);
    }
    if (document.querySelector){
      const tc = document.querySelector('meta[name="theme-color"]');
      const cs = document.querySelector('meta[name="color-scheme"]');
      if (tc) tc.setAttribute('content', meta.themeColor);
      if (cs) cs.setAttribute('content', meta.scheme);
    }
  }

  if (!opts.silent){
    const label = validPref === 'auto' ? `Tự động (${meta.name})` : meta.name;
    toast(`Đã chuyển giao diện: ${label}`);
  }
  return { pref: validPref, effective: effId, meta };
}

function renderThemeCardsHTML(curPref){
  const pref = curPref || getSavedThemePref();
  const eff = resolveEffectiveTheme(pref);
  const effMeta = getThemeMeta(eff);
  const autoOn = pref === 'auto';

  const autoBar = `<div class="theme-auto-bar">
    <div class="theme-auto-info">
      <b>Tự động Sáng / Tối theo thiết bị</b>
      <span>${autoOn ? `Đang bật · Hiện dùng “${esc(effMeta.name)}” theo cài đặt máy` : 'Ban ngày dùng Kem Ngà Sổ Giấy, ban đêm về Nguyên bản Private Bank'}</span>
    </div>
    <button type="button" class="btn sm ${autoOn ? 'primary' : ''}" ${A('selectTheme', autoOn ? eff : 'auto')}>
      ${autoOn ? svgIc('ic-check', 14) + 'Đang tự động' : 'Bật tự động'}
    </button>
  </div>`;

  const grid = `<div class="theme-grid" role="radiogroup" aria-label="Chọn bảng màu giao diện">
    ${THEMES.map(t => {
      const isSelected = pref === t.id || (autoOn && eff === t.id);
      const tagCls = t.scheme === 'light' ? 'is-light' : 'is-dark';
      return `<button type="button" class="theme-card ${isSelected ? 'on' : ''}" data-sw="${esc(t.id)}" role="radio" aria-checked="${isSelected ? 'true' : 'false'}" ${A('selectTheme', t.id)}>
        <div class="theme-swatch-stage">
          <span class="theme-mode-tag ${tagCls}">${t.scheme === 'light' ? 'Sáng' : 'Tối'}</span>
          <div class="theme-sw-top u-pr-40">
            <div class="theme-sw-card">
              <span>125.000 ₫</span>
            </div>
          </div>
          <div class="theme-sw-pills">
            <span class="theme-sw-dot"></span>
            <span class="theme-sw-pill is-credit"></span>
            <span class="theme-sw-pill is-debit"></span>
          </div>
        </div>
        <div class="theme-meta">
          <div class="u-minw-0">
            <b>${esc(t.name)}</b>
            <small>${esc(t.sub)}</small>
          </div>
          <span class="theme-check" aria-hidden="true">✓</span>
        </div>
      </button>`;
    }).join('')}
  </div>`;

  return autoBar + grid;
}

function openThemeModal(){
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header>
    <div>
      <h3 id="modalTitle">${svgIc('ic-palette', 17)} Tùy chỉnh Giao diện Màu sắc</h3>
      <p class="stmt-subhead">Chọn phong cách màu hợp mắt bạn nhất · Giao diện gốc luôn giữ nguyên mặc định</p>
    </div>
    <button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button>
  </header>
  <div class="body" id="themeModalBody">${renderThemeCardsHTML()}</div>
  <footer>
    <button class="btn" type="button" ${A('selectTheme', 'obsidian')}>Về mặc định gốc</button>
    <button class="btn primary" type="button" ${A('closeModal')}>Hoàn tất</button>
  </footer>`, 'theme-modal');
}

function selectTheme(pref){
  applyTheme(pref);
  const modalBox = el('themeModalBody');
  if (modalBox) modalBox.innerHTML = renderThemeCardsHTML(pref);
  const settingsBox = el('settingsThemeBody');
  if (settingsBox) settingsBox.innerHTML = renderThemeCardsHTML(pref);
}

if (typeof window !== 'undefined' && window.matchMedia){
  try {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onSchemeChange = () => {
      if (getSavedThemePref() === 'auto'){
        applyTheme('auto', { persist:false, silent:true });
      }
    };
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onSchemeChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onSchemeChange);
  } catch (_){}
}
// Đồng bộ chủ đề ngay khi nạp script
applyTheme(getSavedThemePref(), { persist:false, silent:true });
/* ===== /V8 ===== */

function formatMoneyInputLive(input){
  if (_isComposing) return;
  const raw = input.value;
  const selStart = typeof input.selectionStart === 'number' ? input.selectionStart : raw.length;
  const digitsBeforeCursor = raw.slice(0, selStart).replace(/[^\d]/g, '').length;
  const cleanDigits = raw.replace(/[^\d]/g, '');
  if (!cleanDigits){
    updateMoneyHint(input, 0);
    renderMoneyChips(input);
    return;
  }
  if (/^[0-9. ]+$/.test(raw) && cleanDigits.length <= 15){
    const formatted = cleanDigits.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    if (formatted !== raw){
      input.value = formatted;
      let newPos = 0, seen = 0;
      for (let i = 0; i < formatted.length; i++){
        if (seen >= digitsBeforeCursor) break;
        if (/\d/.test(formatted[i])) seen++;
        newPos = i + 1;
      }
      try { input.setSelectionRange(newPos, newPos); } catch (_){}
    }
  }
  const check = V.money(input.value);
  updateMoneyHint(input, check.ok ? check.value : 0, check.ok ? '' : check.error);
  renderMoneyChips(input);
}

function humanMoneyHint(val){
  if (!val || val <= 0) return '';
  if (val >= 1e9) return `≈ ${(val / 1e9).toLocaleString('vi-VN', { maximumFractionDigits:2 })} tỷ ₫`;
  if (val >= 1e6) return `≈ ${(val / 1e6).toLocaleString('vi-VN', { maximumFractionDigits:2 })} triệu ₫`;
  if (val >= 1e3) return `≈ ${Math.round(val / 1e3).toLocaleString('vi-VN')} nghìn ₫`;
  return `${val} ₫`;
}

function updateMoneyHint(input, val, errMsg){
  if (!input || !input.parentElement) return;
  let hint = input.parentElement.querySelector('.amt-hint');
  if (!hint){
    hint = document.createElement('div');
    hint.className = 'amt-hint';
    const chips = input.parentElement.querySelector('.amt-chips');
    if (chips) input.parentElement.insertBefore(hint, chips);
    else input.parentElement.appendChild(hint);
  }
  if (errMsg && input.value.trim()){
    hint.textContent = errMsg;
    hint.style.color = 'var(--danger)';
  } else {
    hint.textContent = humanMoneyHint(val);
    hint.style.color = 'var(--gold-2)';
  }
}

function isUserEditingMain(){
  if (!me || typeof document === 'undefined') return false;
  if (_isComposing) return true;
  if (route.path === 'new' && _formDirty) return true;
  const act = document.activeElement;
  if (act && act.closest && act.closest('#main') && ['INPUT','TEXTAREA','SELECT'].includes(act.tagName)){
    if (act.hasAttribute('data-filter-ctrl')) return false;
    return true;
  }
  return false;
}

let _lastNavHTML = '';
let _lastMnavHTML = '';
let _lastMtopHTML = '';

function renderChrome(){
  if (!me) return;
  if (!_pinLocked && isPinLockedPersist(me.username)){
    _pinLocked = true;
    renderPinLockOverlay();
  }
  if (_pinLoadedFor !== me.username && !_pinConfigCache){
    const targetUser = me.username;
    loadPinConfig(targetUser).then(rec => {
      if (_pinLocked && !rec){
        setPinLockedPersist(targetUser, false);
        logout();
        toast('Cấu hình PIN bị thay đổi — vui lòng đăng nhập lại.');
        return;
      }
      setVisible(el('lockBtn'), !!rec);
    }).catch(() => {});
  }
  setVisible(el('lockBtn'), !!(_pinConfigCache || readRawPinRecord(me.username)));
  const b = peer ? balanceText() : null;
  const sb = el('sideBal');
  if (sb){
    sb.textContent = !peer ? 'Chưa có sổ chung'
      : (b.amount ? b.text + ' ' + vnd(b.amount) : 'Đã cân bằng');
  }
  updateConnectionUI(Store.online);
  const av = el('meAv'), nm = el('meName'), rl = el('meRole');
  if (av) av.textContent = initial(nameOf(me.username));
  if (nm) nm.textContent = nameOf(me.username);
  if (rl) rl.textContent = myRole() === 'USER' ? 'Thành viên' : ROLE_VI[myRole()];
  if (typeof document !== 'undefined' && 'title' in document){
    document.title = peer ? `Sổ chung — ${nameOf(me.username)} & ${nameOf(peer)}` : `Sổ chung — ${nameOf(me.username)}`;
  }

  const unpaid = myTxns().filter(t => t.paid_by !== me.username && remainOf(t) > 0).length;
  const disputedN = myTxns().filter(t => !!t.disputed_by).length;
  const friendReq = pendingIncoming().length;
  const confirmReq = myPendingIncomingSettlements().length;
  const groupReq = myGroupPendingConfirms();

  const navEl = el('nav');
  if (navEl){
    const allowed = NAV.filter(n => !n.admin || canManageUsers());
    let html = '';
    let lastGrp = '';
    for (const n of allowed){
      if (n.grp !== lastGrp){
        html += `<div class="nav-group-title">${esc(n.grp)}</div>`;
        lastGrp = n.grp;
      }
      const badge = (n.p === 'transactions' && (unpaid + disputedN)) ? `<span class="badge">${unpaid + disputedN}</span>`
        : (n.p === 'friends' && friendReq) ? `<span class="badge">${friendReq}</span>`
        : (n.p === 'settlements' && confirmReq) ? `<span class="badge">${confirmReq}</span>`
        : (n.p === 'groups' && groupReq) ? `<span class="badge">${groupReq}</span>` : '';
      html += `<a href="#/${n.p}" class="${navCls(n)}"><span class="nav-lbl">${svgIc(n.ic, 16)}<span>${esc(n.t)}</span></span>${badge}</a>`;
    }
    if (html !== _lastNavHTML){
      _lastNavHTML = html;
      navEl.innerHTML = html;
    }
  }

  const mnavEl = el('mnav');
  if (mnavEl){
    const primaryMobile = NAV.filter(n => n.m);
    const isMoreActive = !primaryMobile.some(n => n.p === route.path);
    const moreBadge = friendReq;
    const itemsHTML = primaryMobile.map(n => {
      const badge = (n.p === 'transactions' && (unpaid + disputedN)) ? `<span class="badge">${unpaid + disputedN}</span>`
        : (n.p === 'settlements' && confirmReq) ? `<span class="badge">${confirmReq}</span>`
        : (n.p === 'groups' && groupReq) ? `<span class="badge">${groupReq}</span>` : '';
      return `<a href="#/${n.p}" class="${navCls(n)}">${svgIc(n.ic, 18)}<span>${esc(n.m)}</span>${badge}</a>`;
    }).join('');
    const nextMnavHTML = itemsHTML + `<button type="button" class="mnav-btn ${isMoreActive ? 'active' : ''}" ${A('openMoreSheet')}>
      ${svgIc('ic-more', 18)}<span>Thêm</span>${moreBadge ? `<span class="badge">${moreBadge}</span>` : ''}
    </button>`;
    if (nextMnavHTML !== _lastMnavHTML){
      _lastMnavHTML = nextMnavHTML;
      mnavEl.innerHTML = nextMnavHTML;
    }
  }

  const qFab = el('quickAddFab');
  if (qFab){
    const showQ = !!(peer && isActiveFriend(peer) && route.path !== 'new' && !mustChangePw);
    setVisible(qFab, showQ);
    if (qFab.classList){
      if (showQ) qFab.classList.add('on');
      else qFab.classList.remove('on');
    }
  }

  const mTop = el('mobileTop');
  if (mTop){
    const friends = acceptedFriends();
    const peerAct = !peer ? A('go', 'friends') : (friends.length > 1 ? A('openMoreSheet') : A('go', 'dashboard'));
    const nextMtopHTML = `
      <div class="mtop-left">
        <a href="#/dashboard" class="mtop-brand"><span class="mark"><span></span></span><span>Sổ chung</span></a>
        <span class="conn-dot ${Store.online ? 'on' : 'off'}" title="${Store.online ? 'Đã kết nối' : 'Mất kết nối'}"></span>
        <button type="button" class="mtop-peer" ${peerAct}>
          <span class="mini-av">${esc(peer ? initial(nameOf(peer)) : '+')}</span>
          <span class="p-txt">${esc(peer ? nameOf(peer) : 'Kết bạn')}</span>
        </button>
      </div>
      <div class="mtop-actions">
        <button class="icon-ghost" id="mThemeBtn" type="button" ${A('openThemeModal')} title="Đổi giao diện màu" aria-label="Đổi giao diện màu sắc">
          <svg class="ic" width="16" height="16"><use href="#ic-palette"/></svg>
        </button>
        <button class="icon-ghost ${_privacyOn ? 'active-priv' : ''}" id="mPrivBtn" type="button" ${A('togglePrivacyMode')} aria-label="Ẩn hoặc hiện số tiền">
          <svg class="ic" width="16" height="16"><use href="#${_privacyOn ? 'ic-eye-off' : 'ic-eye'}"/></svg>
        </button>
        <button class="icon-ghost" id="mCmdBtn" type="button" ${A('openCommandPalette')} aria-label="Tìm kiếm và đi nhanh">
          <svg class="ic" width="16" height="16"><use href="#ic-search"/></svg>
        </button>
      </div>`;
    if (nextMtopHTML !== _lastMtopHTML){
      _lastMtopHTML = nextMtopHTML;
      mTop.innerHTML = nextMtopHTML;
    }
  }
  applyPrivacyUI();

  const chatUnread = totalUnread();
  [el('chatBadge'), el('chatBadgeFab')].forEach(bEl => {
    if (!bEl) return;
    setVisible(bEl, !!chatUnread);
    bEl.textContent = chatUnread;
  });
  renderChat();
}

const VIEW_MAP = Object.create(null);

function renderMain(){
  if (!me || _pinLocked) return;
  const mainEl = el('main');
  if (!mainEl) return;
  if (typeof _txnChunkGen === 'number') _txnChunkGen++;
  if (checkMinClientVersion()) return;

  const prevScrollY = typeof window !== 'undefined' ? window.scrollY : 0;

  if (mustChangePw){
    mainEl.innerHTML = vForceChangePw();
    return;
  }
  if (lockedPage(route.path)){
    mainEl.innerHTML = vLocked(route.path);
    return;
  }
  if (!Data.ready && Store.db){
    mainEl.innerHTML = vSkeleton('Đang tải dữ liệu…');
    return;
  }

  const netNotice = !Store.online
    ? `<div class="notice" id="netBanner"><span>Mất kết nối — các thay đổi sẽ được gửi khi có mạng trở lại.</span></div>`
    : `<div class="notice u-hide" id="netBanner"><span>Mất kết nối — các thay đổi sẽ được gửi khi có mạng trở lại.</span></div>`;

  const hasRoute = Object.prototype.hasOwnProperty.call(VIEW_MAP, route.path);
  const fn = hasRoute ? VIEW_MAP[route.path] : vDashboard;
  mainEl.innerHTML = netNotice + fn();
  _mainStale = false;
  if (route.path === 'new') bindForm();
  applyDynamicWidths(mainEl);
  enhanceMoneyInputs(mainEl);

  if (typeof window !== 'undefined' && prevScrollY > 0 && !mainEl.classList.contains('enter')){
    window.scrollTo(0, prevScrollY);
  }
}

let _dirtyCols = new Set();
let _wasReadyBefore = false;

function _colAffectsCurrentRoute(col){
  if (!col || col === 'ALL') return true;
  if (!_wasReadyBefore && Data.ready){ _wasReadyBefore = true; return true; }
  if (col === 'messages') return false; // messages chỉ cập nhật badge + chat drawer
  if (col === 'activity') return route.path === 'activity' || route.path === 'admin';
  if (col === 'savings' || col === 'savings_entries') return route.path === 'savings' || route.path === 'admin';
  if (col === 'budgets') return route.path === 'budget' || route.path === 'admin';
  if (col === 'groups' || col === 'group_txns') return route.path === 'groups' || route.path === 'friends' || route.path === 'dashboard' || route.path === 'admin';
  if (col === 'trash') return route.path === 'history' || route.path === 'admin';
  return true;
}

function renderNow(opts = {}){
  if (!me) return;
  // [FIX-01] Không khoá render khi người dùng chủ động điều hướng hoặc đổi bộ lọc (opts.forceMain)
  if (_pressHoldBusy && !opts.bypassPress && !opts.forceMain){
    _pressPending = true;
    return;
  }
  const cols = [..._dirtyCols];
  _dirtyCols.clear();
  renderChrome();
  if (!opts.forceMain && cols.length > 0 && !cols.some(_colAffectsCurrentRoute)){
    return;
  }
  if (!opts.forceMain && isUserEditingMain()){
    _mainStale = true;
    return;
  }
  renderMain();
}

function scheduleRender(opts = {}){
  if (!me) return;
  if (opts.col) _dirtyCols.add(opts.col);
  else if (opts.forceMain) _dirtyCols.add('ALL');
  if (opts.forceMain){
    if (_renderTimer) { clearTimeout(_renderTimer); _renderTimer = 0; }
    renderNow(opts);
    return;
  }
  if (_renderTimer) return;
  _renderTimer = setTimeout(() => {
    _renderTimer = 0;
    if (typeof requestAnimationFrame === 'function'){
      requestAnimationFrame(() => renderNow(opts));
    } else {
      renderNow(opts);
    }
  }, 45);
}

function render(){
  scheduleRender({ forceMain: !isUserEditingMain() });
}

function peerBar(){
  const friends = acceptedFriends();
  if (friends.length <= 1) return '';
  return `<div class="toolbar u-mb-14">
    <span class="meta">Sổ đang mở</span>
    <div class="chips">${friends.map(u =>
      `<button type="button" class="peer-pill ${u === peer ? 'on' : ''}" ${A('switchPeer', u)}>
        <span class="pp-av">${esc(initial(nameOf(u)))}</span>
        <span>${esc(nameOf(u))}</span>
      </button>`).join('')}</div>
  </div>`;
}
function pairBridgeHTML(b){
  if (!me || !peer) return '';
  const arrow = !b || b.amount === 0 ? '⇄' : (b.debtor === me.username ? '→' : '←');
  return `<div class="pair-bridge">
    <span class="pb-av">${esc(initial(nameOf(me.username)))}</span>
    <span>${esc(nameOf(me.username))}</span>
    <span class="pb-arrow">${arrow}</span>
    <span class="pb-av">${esc(initial(nameOf(peer)))}</span>
    <span>${esc(nameOf(peer))}</span>
  </div>`;
}
function noPeerView(title, desc){
  if (!Data.ready && Store.db) return vSkeleton(title);
  return `
  <div class="page-head"><div><h2>${esc(title)}</h2></div></div>
  <div class="panel"><div class="empty">
    <div class="empty-ic">${svgIc('ic-user-plus', 18)}</div>
    <b>Chưa có sổ chung nào</b>${esc(desc || 'Kết bạn với ai đó để bắt đầu ghi chi tiêu chung.')}
    <div class="u-mt-12"><a class="btn primary" href="#/friends">Đi tới Kết bạn</a></div>
  </div></div>`;
}

function vDashboard(){
  if (!peer) return noPeerView('Tổng quan');
  const b = balanceText(), s = myStats();
  const meOwes = b.debtor === me.username;
  const cls = b.amount === 0 ? '' : (meOwes ? 'debit' : 'credit');
  const sign = b.amount === 0 ? '' : (meOwes ? '−' : '+');
  const tagDir = b.amount === 0 ? 'Cân bằng' : (meOwes ? 'Phải trả' : 'Được nhận');
  const line = b.amount === 0 ? 'Hai bên không nợ nhau'
    : meOwes ? `Bạn đang nợ ${nameOf(b.creditor)}` : `${nameOf(b.debtor)} đang nợ bạn`;
  const recent = sortedMyTxns().slice(0, 5);
  const unpaid = myTxns().filter(t => t.paid_by !== me.username && remainOf(t) > 0);
  const disputed = myTxns().filter(t => !!t.disputed_by);
  const friendReqs = pendingIncoming();
  const confirmReqs = myPendingIncomingSettlements();
  const groupReqs = myGroupPendingConfirms();

  const todos = [];
  if (friendReqs.length){
    todos.push(`<div class="todo-item"><span>Bạn có <b>${friendReqs.length}</b> lời mời kết bạn đang chờ phản hồi.</span><a class="btn sm" href="#/friends">Xem lời mời</a></div>`);
  }
  if (confirmReqs.length){
    todos.push(`<div class="todo-item"><span>Có <b>${confirmReqs.length}</b> khoản thanh toán đang chờ bạn xác nhận đã nhận tiền.</span><a class="btn sm primary" href="#/settlements">Xác nhận ngay</a></div>`);
  }
  if (disputed.length){
    todos.push(`<div class="todo-item"><span>Có <b>${disputed.length}</b> giao dịch đang gắn nhãn <b>Báo sai</b> cần hai bên kiểm tra lại.</span><a class="btn sm" href="#/transactions/${encodeURIComponent(disputed[0].id)}">Kiểm tra</a></div>`);
  }
  if (groupReqs > 0){
    todos.push(`<div class="todo-item"><span>Có <b>${groupReqs}</b> khoản chi tiêu nhóm đang chờ bạn xác nhận nhận tiền.</span><a class="btn sm" href="#/groups">Mở Nhóm</a></div>`);
  }
  if (unpaid.length){
    todos.push(`<div class="todo-item"><span>Bạn có <b>${unpaid.length}</b> khoản chưa trả (<b class="priv-num">${vnd(unpaid.reduce((a, t) => a + remainOf(t), 0))}</b>).</span><a class="btn sm" href="#/settlements">Cân nợ ngay</a></div>`);
  }

  return `
  <div class="page-head"><div><h2>Xin chào, ${esc(nameOf(me.username))}</h2>
    <p>Sổ chung với ${esc(nameOf(peer))}. Mọi giao dịch được chia đôi tự động.</p></div>
    <div class="actions">
      ${isActiveFriend(peer) ? `
      <button class="btn" type="button" ${A('openQuickAdd')}>${svgIc('ic-bolt', 15)}Ghi nhanh</button>
      <a class="btn primary" href="#/new">${svgIc('ic-plus', 15)}Giao dịch mới</a>` : `<span class="tag">Đã hủy kết bạn · chỉ xem lại</span>`}
    </div>
  </div>
  ${peerBar()}

  ${todos.length ? `<div class="todo-strip" role="region" aria-label="Việc cần làm">${todos.join('')}</div>` : ''}

  <section class="hero ${b.amount === 0 ? 'tone-even' : (meOwes ? 'tone-debit' : 'tone-credit')}">
    <div>${pairBridgeHTML(b)}</div>
    <p class="who-line">${esc(line)} · <span class="tag">${esc(tagDir)}</span></p>
    <p class="amount ${cls}">${sign}${vnd(b.amount)}</p>
    <p class="sub">${s.count} giao dịch · tổng chi <b class="priv-num">${vnd(s.total)}</b> · quy tắc chia 50/50</p>
    <div class="hero-actions">
      <a class="btn" href="#/transactions">${svgIc('ic-list', 15)}Xem giao dịch</a>
      ${b.amount ? `<a class="btn primary" href="#/settlements">${svgIc('ic-scale', 15)}Cân nợ ngay</a>` : ''}
    </div>
  </section>

  <div class="grid cards">
    ${stat('Số giao dịch', s.count, false)}
    ${stat('Tổng đã chi', vnd(s.total))}
    ${stat('Bạn đã ứng trước', vnd(s.paid))}
    ${stat('Phần của bạn', vnd(s.share))}
    ${stat('Bạn còn nợ (phải trả)', (s.iOwe ? '−' : '') + vnd(s.iOwe), 'debit')}
    ${stat('Người khác nợ bạn (được nhận)', (s.owedMe ? '+' : '') + vnd(s.owedMe), 'credit')}
  </div>

  <section class="section panel">
    <div class="panel-head">
      <h3>Chi tiêu 6 tháng gần nhất</h3>
      <a class="btn sm" href="#/stats">Xem thống kê</a>
    </div>
    <div class="body">${svgBars(statsMonthly(lastMonths(6)))}</div>
  </section>

  <section class="section panel">
    <h3>Giao dịch gần đây</h3>
    ${recent.length ? `<div class="tbl-wrap">${txnTable(recent)}</div>`
      : `<div class="empty"><div class="empty-ic">${svgIc('ic-list', 18)}</div><b>Chưa có giao dịch nào</b>Ghi khoản đầu tiên để bắt đầu theo dõi.
      ${isActiveFriend(peer) ? `<div class="u-mt-12"><a class="btn sm primary" href="#/new">+ Giao dịch mới</a></div>` : ''}</div>`}
  </section>`;
}
const stat = (k, v, cls) => {
  const isMoney = typeof v === 'string' && v.includes('₫');
  const vCls = [cls || '', isMoney ? 'priv-num' : ''].filter(Boolean).join(' ');
  return `<div class="stat"><div class="k">${esc(k)}</div>
  <div class="v${vCls ? ' ' + vCls : ''}">${typeof v === 'number' ? v : v}</div></div>`;
};

function shortVnd(n){
  const num = Number(n);
  if (!Number.isFinite(num)) return '0';
  const sign = num < 0 ? '−' : '';
  const a = Math.round(Math.abs(num));
  if (a >= 999500000){
    const ty = Math.round(a / 1e8) / 10;
    return sign + (ty >= 10 || ty % 1 === 0 ? Math.round(ty) : String(ty).replace('.', ',')) + ' tỷ';
  }
  if (a >= 999500){
    const tr = Math.round(a / 1e5) / 10;
    return sign + (tr >= 10 || tr % 1 === 0 ? Math.round(tr) : String(tr).replace('.', ',')) + ' tr';
  }
  if (a >= 1000){
    return sign + Math.round(a / 1e3) + 'k';
  }
  return sign + String(a);
}

function lastMonths(n, refDate = new Date()){
  const out = [], d = refDate instanceof Date ? refDate : new Date(refDate);
  for (let i = n - 1; i >= 0; i--){
    const x = new Date(d.getFullYear(), d.getMonth() - i, 1);
    out.push(x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0'));
  }
  return out;
}
const mLabel = m => 'T' + parseInt(String(m).slice(5), 10);

function statsMonthly(months){
  const list = myTxns();
  return months.map(m => ({
    month: m,
    label: mLabel(m),
    value: list.filter(t => monthKeyOf(t.date || t.created_at) === m).reduce((a, t) => a + t.amount, 0)
  }));
}
function statsByCat(){
  const sum = Object.create(null);
  for (const t of myTxns()){
    const c = CATEGORIES.includes(t.category) ? t.category : 'Other';
    sum[c] = (sum[c] || 0) + t.amount;
  }
  return CATEGORIES
    .map((c, i) => ({ label: CAT_VI[c], value: sum[c] || 0, i: i + 1 }))
    .filter(s => s.value > 0);
}

function netSeries(months){
  const ev = [];
  for (const t of myTxns()){
    const m = monthKeyOf(t.date || t.created_at);
    if (!m) continue;
    ev.push({ m, v: (t.paid_by === me.username ? 1 : -1) * owedOf(t) });
  }
  for (const s of mySettlements()){
    if (settlementStatus(s) !== 'CONFIRMED') continue;
    const m = monthKeyOf(s.confirmed_at || s.created_at);
    if (!m) continue;
    ev.push({ m, v: (s.to_user === me.username ? -1 : 1) * s.amount });
  }
  return months.map(m => {
    let sum = 0;
    for (const e of ev) if (e.m && e.m <= m) sum += e.v;
    return { month: m, label: mLabel(m), value: sum };
  });
}

function chartLogicalWidth(){
  if (typeof window !== 'undefined' && window.innerWidth && window.innerWidth < 640) return 360;
  return 640;
}

function chartDataDetails(title, rows, fmtVal = vnd){
  return `<details class="chart-details"><summary>Bảng số liệu: ${esc(title)}</summary>
    <div class="tbl-wrap u-mt-6"><table><thead><tr><th>Mục</th><th class="num">Giá trị</th></tr></thead>
    <tbody>${rows.map(r => `<tr><td>${esc(r.label)}</td><td class="num">${fmtVal(r.value)}</td></tr>`).join('')}</tbody></table></div>
  </details>`;
}

function svgBars(rows){
  if (!rows.some(r => r.value)) return `<div class="empty">Chưa có chi tiêu nào trong khoảng thời gian này.</div>`;
  const W = chartLogicalWidth(), isDense = rows.length > 8;
  const padL = W < 480 ? 38 : 46, padR = W < 480 ? 12 : 16, padT = 34, padB = 30, H = 228, base = H - padB;
  const max = Math.max(1, ...rows.map(r => r.value));
  const iw = (W - padL - padR) / rows.length, bw = Math.min(W < 400 ? 26 : 48, iw * 0.54);
  const grid = [0, 0.5, 1].map(f => {
    const yNum = padT + (1 - f) * (base - padT);
    const y = yNum.toFixed(1);
    const tickVal = f > 0 ? shortVnd(Math.round(max * f)) : '0';
    return `<line x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}" class="c-grid"/>` +
      `<text x="${(padL - 6).toFixed(1)}" y="${(yNum + 3.5).toFixed(1)}" class="c-axis">${esc(tickVal)}</text>`;
  }).join('');
  const latest = [...rows].reverse().find(r => r.value > 0) || rows[rows.length - 1];
  const latestIdx = rows.lastIndexOf(latest);
  let maxIdx = 0;
  for (let i = 1; i < rows.length; i++) if (rows[i].value > rows[maxIdx].value) maxIdx = i;

  // Chọn nhãn không chồng lấn theo thứ tự ưu tiên (cột cao nhất -> gần nhất -> giá trị lớn), thay cho i % 2 === 1
  const charW = isDense ? (W < 480 ? 5.4 : 6.1) : 6.7;
  const showIdx = new Set();
  const placedRanges = [];
  const labelCenterX = i => padL + i * iw + iw / 2;
  const labelText = i => shortVnd(rows[i].value);
  const order = rows
    .map((r, i) => ({ i, v: r.value || 0, prio: i === maxIdx ? 2 : (i === latestIdx ? 1 : 0) }))
    .filter(x => x.v > 0)
    .sort((a, b) => (b.prio - a.prio) || (b.v - a.v) || (b.i - a.i));
  for (const item of order){
    const txt = labelText(item.i);
    const cxNum = labelCenterX(item.i);
    const hw = (txt.length * charW) / 2 + 2.5;
    const x1 = cxNum - hw, x2 = cxNum + hw;
    if (!placedRanges.some(([a, b]) => !(x2 < a || x1 > b))){
      showIdx.add(item.i);
      placedRanges.push([x1, x2]);
    }
  }

  const bars = rows.map((r, i) => {
    const h = r.value ? Math.max(4, (r.value / max) * (base - padT)) : 0;
    const x = padL + i * iw + (iw - bw) / 2, y = base - h;
    const cxNum = x + bw / 2;
    const cx = cxNum.toFixed(1);
    const lbl = shortVnd(r.value);
    const hw = (lbl.length * charW) / 2;
    const anchor = cxNum - hw < padL - 6 ? 'start' : (cxNum + hw > W - 4 ? 'end' : 'middle');
    const anchorCls = anchor === 'start' ? ' c-val-start' : (anchor === 'end' ? ' c-val-end' : '');
    const tx = anchor === 'start' ? Math.max(padL, x).toFixed(1) : (anchor === 'end' ? Math.min(W - 4, x + bw).toFixed(1) : cx);
    return `<g tabindex="0" data-tip-l="${esc('Tháng ' + (r.month || r.label))}" data-tip-v="${esc(vnd(r.value))}">
      <title>${esc(r.label)}: ${esc(vnd(r.value))}</title>
      <rect x="${(padL + i * iw).toFixed(1)}" y="${padT}" width="${iw.toFixed(1)}" height="${(base - padT).toFixed(1)}" fill="transparent" class="c-hit"/>
      <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="5" class="c-bar"/>
      ${r.value && showIdx.has(i) ? `<text x="${tx}" y="${(y - 8).toFixed(1)}" class="c-val${anchorCls}">${esc(lbl)}</text>` : ''}
      <text x="${cx}" y="${base + 18}" class="c-lab">${esc(r.label)}</text></g>`;
  }).join('');
  return `<div class="chart-wrap"><svg class="chart${isDense ? ' is-dense' : ''}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Tổng chi theo tháng">
    <title>Tổng chi theo tháng</title><desc>Biểu đồ cột chi tiêu theo tháng</desc>
    ${grid}${bars}</svg>
    <div class="chart-tip"><span>Chạm hoặc rê chuột vào cột để xem chi tiết · Gần nhất (${esc(latest.label)}):</span><b>${vnd(latest.value)}</b></div>
  </div>${chartDataDetails('Chi theo tháng', rows)}`;
}

function svgDonut(slices){
  if (!slices.length) return `<div class="empty">Chưa có dữ liệu danh mục.</div>`;
  const W = 260, H = 260, cx = 130, cy = 130, r = 92, sw = 30;
  const total = slices.reduce((a, s) => a + s.value, 0) || 1;
  const C = 2 * Math.PI * r;
  let off = 0;
  const topSlice = [...slices].sort((a, b) => b.value - a.value)[0];
  const arcs = slices.map(s => {
    const pct = Math.round((s.value / total) * 100);
    const raw = C * (s.value / total);
    const len = Math.max(1, raw - (slices.length > 1 ? 2 : 0));
    const seg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke-width="${sw}" tabindex="0"
      class="c-s${s.i} c-slice" data-tip-l="${esc(s.label)} (${pct}%)" data-tip-v="${esc(vnd(s.value))}"
      stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}"
      stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})">
      <title>${esc(s.label)}: ${esc(vnd(s.value))} (${pct}%)</title></circle>`;
    off += raw;
    return seg;
  }).join('');
  return `<div class="chart-wrap"><svg class="chart donut" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Tỉ lệ chi theo danh mục">
    <title>Tỉ lệ chi theo danh mục</title><desc>Tổng chi ${esc(vnd(total))}</desc>
    ${arcs}
    <text x="${cx}" y="${cy - 2}" class="c-center">${esc(shortVnd(total))}</text>
    <text x="${cx}" y="${cy + 18}" class="c-lab">tổng chi</text></svg>
    <div class="chart-tip"><span>Lớn nhất: ${esc(topSlice.label)} (${Math.round(topSlice.value / total * 100)}%)</span><b>${vnd(topSlice.value)}</b></div>
  </div>${chartDataDetails('Tỉ lệ chi theo danh mục', slices)}`;
}

let _lineGradSeq = 0;
function svgLine(rows){
  if (!rows.length) return `<div class="empty">Chưa có dữ liệu.</div>`;
  const W = chartLogicalWidth(), H = 236, isDense = rows.length > 8;
  const padL = W < 480 ? 38 : 44, padR = W < 480 ? 18 : 24, padT = 34, padB = 30;
  const vals = rows.map(r => r.value);
  let min = Math.min(0, ...vals), max = Math.max(0, ...vals);
  if (min === max) max = min + 1;
  const pad = (max - min) * 0.14;
  min -= pad; max += pad;
  const X = i => padL + i * (W - padL - padR) / Math.max(1, rows.length - 1);
  const Y = v => padT + (1 - (v - min) / (max - min)) * (H - padT - padB);
  const pts = rows.map((r, i) => `${X(i).toFixed(1)},${Y(r.value).toFixed(1)}`).join(' ');
  const zeroNum = Y(0);
  const zero = zeroNum.toFixed(1);
  // [FIX-06] Tách màu chính xác tại vạch 0 ₫ bằng SVG linearGradient không gian thực
  const zeroPct = Math.max(0, Math.min(100, ((zeroNum - padT) / (H - padT - padB)) * 100)).toFixed(2);
  const gid = 'lgLine' + (++_lineGradSeq);
  const gidArea = 'lgArea' + _lineGradSeq;
  const lastRow = rows[rows.length - 1];
  const fmtSigned = v => (v > 0 ? '+' : v < 0 ? '−' : '') + vnd(Math.abs(v));

  // Chọn điểm hiển thị nhãn: cuối kỳ, điểm cao nhất, điểm thấp nhất, đầu kỳ (chống chồng lấn & không tràn mép)
  let maxI = 0, minI = 0;
  for (let i = 1; i < rows.length; i++){
    if (rows[i].value > rows[maxI].value) maxI = i;
    if (rows[i].value < rows[minI].value) minI = i;
  }
  const candOrder = [...new Set([rows.length - 1, maxI, minI, 0])].filter(i => rows[i] && rows[i].value !== 0);
  const showLineIdx = new Set();
  const lineRanges = [];
  const lineCharW = isDense ? 5.8 : 6.4;
  for (const idx of candOrder){
    const cxNum = X(idx);
    const lbl = shortVnd(rows[idx].value);
    const lw = lbl.length * lineCharW + 6;
    const x1 = idx === 0 ? cxNum : (idx === rows.length - 1 ? cxNum - lw : cxNum - lw / 2);
    const x2 = x1 + lw;
    if (!lineRanges.some(([a, b]) => !(x2 < a || x1 > b))){
      showLineIdx.add(idx);
      lineRanges.push([x1, x2]);
    }
  }

  const dots = rows.map((r, i) => {
    const cxNum = X(i), cyNum = Y(r.value);
    const cx = cxNum.toFixed(1), cy = cyNum.toFixed(1);
    const lbl = shortVnd(r.value);
    const hw = (lbl.length * lineCharW) / 2;
    const anchor = cxNum - hw < padL - 6 ? 'start' : (cxNum + hw > W - 4 ? 'end' : 'middle');
    const anchorCls = anchor === 'start' ? ' c-val-start' : (anchor === 'end' ? ' c-val-end' : '');
    const showVal = showLineIdx.has(i);
    return `<g class="pt" tabindex="0" data-tip-l="${esc('Cuối ' + (r.month || r.label))}" data-tip-v="${esc(fmtSigned(r.value))}">
      <title>${esc(r.label)}: ${esc(fmtSigned(r.value))}</title>
      <circle cx="${cx}" cy="${cy}" r="14" class="c-dot-hit"/>
      <circle cx="${cx}" cy="${cy}" r="3.5" class="c-dot ${r.value >= 0 ? 'is-pos' : 'is-neg'}"/>
      ${showVal ? `<text x="${cx}" y="${(cyNum - 9).toFixed(1)}" class="c-val${anchorCls}">${esc(lbl)}</text>` : ''}
      <text x="${cx}" y="${H - 10}" class="c-lab">${esc(r.label)}</text></g>`;
  }).join('');
  return `<div class="chart-wrap"><svg class="chart${isDense ? ' is-dense' : ''}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Số dư ròng theo thời gian">
    <title>Số dư ròng theo thời gian</title><desc>Trên vạch 0 là được nhận, dưới vạch 0 là phải trả</desc>
    <defs>
      <linearGradient id="${gid}" gradientUnits="userSpaceOnUse" x1="0" y1="${padT}" x2="0" y2="${H - padB}">
        <stop offset="0%" stop-color="var(--credit)"/>
        <stop offset="${zeroPct}%" stop-color="var(--credit)"/>
        <stop offset="${zeroPct}%" stop-color="var(--debit)"/>
        <stop offset="100%" stop-color="var(--debit)"/>
      </linearGradient>
      <linearGradient id="${gidArea}" gradientUnits="userSpaceOnUse" x1="0" y1="${padT}" x2="0" y2="${H - padB}">
        <stop offset="0%" stop-color="var(--credit)" stop-opacity="0.22"/>
        <stop offset="${zeroPct}%" stop-color="var(--credit)" stop-opacity="0.03"/>
        <stop offset="${zeroPct}%" stop-color="var(--debit)" stop-opacity="0.03"/>
        <stop offset="100%" stop-color="var(--debit)" stop-opacity="0.22"/>
      </linearGradient>
    </defs>
    <line x1="${padL}" x2="${W - padR}" y1="${zero}" y2="${zero}" class="c-zero"/>
    <text x="${(padL - 6).toFixed(1)}" y="${(zeroNum + 3.5).toFixed(1)}" class="c-axis">0 ₫</text>
    <polygon points="${padL},${zero} ${pts} ${W - padR},${zero}" fill="url(#${gidArea})"/>
    <polyline points="${pts}" fill="none" stroke="url(#${gid})" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
    ${dots}
  </svg>
  <div class="chart-tip"><span>Số dư cuối kỳ (${esc(lastRow.label)}):</span><b>${fmtSigned(lastRow.value)}</b></div>
  </div>${chartDataDetails('Số dư ròng theo tháng', rows, fmtSigned)}`;
}

function setStatsRange(n){
  uiFilter.statsMonths = n === 12 ? 12 : 6;
  scheduleRender({ forceMain:true });
}

function vStats(){
  if (!peer) return noPeerView('Thống kê');
  const rangeN = uiFilter.statsMonths === 12 ? 12 : 6;
  const months = lastMonths(rangeN);
  const bars = statsMonthly(months);
  const cats = statsByCat();
  const net  = netSeries(months);
  const sumN = bars.reduce((a, r) => a + r.value, 0);
  const best = [...cats].sort((a, b) => b.value - a.value)[0];
  const s = myStats();
  const nb = netBalance();
  const peerPaid = Math.max(0, s.total - s.paid);
  const mePct = s.total > 0 ? Math.round((s.paid / s.total) * 100) : 50;
  const peerPct = s.total > 0 ? (100 - mePct) : 50;

  return `
  <div class="page-head"><div><h2>Thống kê</h2>
    <p>Sổ chung với ${esc(nameOf(peer))} · ${months[0]} → ${months[months.length - 1]}</p></div>
    <div class="actions">
      <div class="chips">
        <button type="button" class="chip ${rangeN === 6 ? 'on' : ''}" ${A('setStatsRange', 6)}>6 tháng</button>
        <button type="button" class="chip ${rangeN === 12 ? 'on' : ''}" ${A('setStatsRange', 12)}>12 tháng</button>
      </div>
      <a class="btn" href="#/transactions">Xem giao dịch</a>
    </div></div>
  ${peerBar()}

  <div class="grid cards">
    ${stat(`Chi ${rangeN} tháng`, vnd(sumN))}
    ${stat('Trung bình / tháng', vnd(Math.round(sumN / rangeN)))}
    ${stat('Danh mục lớn nhất', best ? best.label : '—')}
    ${stat('Số dư hiện tại', (nb === 0 ? '' : (nb > 0 ? '+' : '−')) + vnd(Math.abs(nb)), nb === 0 ? '' : (nb > 0 ? 'credit' : 'debit'))}
  </div>

  ${s.total > 0 ? `<section class="section panel">
    <h3>Đối sánh ứng trước (Toàn kỳ)</h3>
    <div class="body">
      <div class="contrib-legend">
        <span><b class="u-c-credit">${esc(nameOf(me.username))}</b> đã ứng: <b class="num">${vnd(s.paid)}</b> (${mePct}%)</span>
        <span><b class="u-c-gold2">${esc(nameOf(peer))}</b> đã ứng: <b class="num">${vnd(peerPaid)}</b> (${peerPct}%)</span>
      </div>
      <div class="contrib-track" role="img" aria-label="Tỷ lệ ứng tiền giữa hai người">
        <div class="contrib-seg-me" data-pct="${mePct}"></div>
        <div class="contrib-seg-peer" data-pct="${peerPct}"></div>
      </div>
    </div>
  </section>` : ''}

  <section class="section panel">
    <h3>Tổng chi theo tháng (${rangeN} tháng)</h3>
    <div class="body">${svgBars(bars)}</div>
  </section>

  <div class="section chart-grid">
    <section class="panel">
      <h3>Tỉ lệ chi theo danh mục</h3>
      <div class="body">
        ${svgDonut(cats)}
        ${cats.length ? `<div class="legend">${cats.map(c =>
          `<span><i class="lg lg-${c.i}"></i>${esc(c.label)} · <b class="num">${vnd(c.value)}</b></span>`).join('')}</div>` : ''}
      </div>
    </section>
    <section class="panel">
      <h3>Số dư ròng theo thời gian</h3>
      <div class="body">
        ${svgLine(net)}
        <p class="hint u-mt-10">Trên vạch 0 nghĩa là ${esc(nameOf(peer))} đang nợ bạn (được nhận, màu xanh);
        dưới vạch 0 là bạn đang nợ (phải trả, màu cam đất). Phần của bạn tới nay: <b class="num">${vnd(s.share)}</b>.</p>
      </div>
    </section>
  </div>`;
}
/* ===== /V4 ===== */

/* ===== V4 · [D-01..D-11, C-03, T-01..T-03, R-02, U-06, F-09, F-10] Giao dịch, Cân nợ, Lịch sử & Cài đặt ===== */

// [D-07, U-06, U-15] Bảng giao dịch chuẩn responsive (thẻ trên mobile <= 640px, căn phải cột số, không NaN ₫)
function _txnRowHTML(t){
  const pid = pairIdOf(t);
  const [pa, pb] = Pair.members(pid);
  const s = split(t.amount, t.paid_by, pid), st = statusOf(t), rem = remainOf(t);
  const isMemberOfPair = me && (me.username === pa || me.username === pb);
  const myShareVal = isMemberOfPair ? s[me.username] : owedOf(t);
  const shareLabel = isMemberOfPair ? vnd(myShareVal) : `${vnd(myShareVal)} (${nameOf(otherOf(t.paid_by, pid))})`;
  const dir = t.paid_by === me.username ? 'credit' : 'debit';
  const rowDir = rem ? dir : 'done';
  const sign = rem ? (isMemberOfPair ? (t.paid_by === me.username ? '+' : '−') : '') : '';
  const pend = pendingOutgoingFor(t);
  return `<tr class="row" data-dir="${rowDir}" tabindex="0" role="link" ${A('go', 'transactions/' + t.id)}>
    <td class="meta num" data-label="Ngày">${fmtDate(t.date)}</td>
    <td class="cell-main" data-label="Nội dung"><div class="title">${esc(t.title)}</div>
        <div class="meta u-mt-3">${catBadge(t.category)} · ${esc(nameOf(t.created_by))} tạo
        ${t.disputed_by ? ` · <span class="tag dispute">Đang tranh chấp</span>` : ''}</div></td>
    <td class="num" data-label="Tổng">${vnd(t.amount)}</td>
    <td data-label="Người trả">${esc(nameOf(t.paid_by))}</td>
    <td class="num" data-label="${isMemberOfPair ? 'Phần bạn' : 'Phần nợ'}">${esc(shareLabel)}</td>
    <td class="num u-c-${rem ? dir : 'dim'}" data-label="Còn lại">${rem ? sign + vnd(rem) : '—'}</td>
    <td data-label="Trạng thái"><span class="status"><i class="dot ${st === 'SETTLED' ? 'done' : st === 'OPEN' ? 'open' : 'part'}"></i>${STATUS_VI[st]}</span>
      ${pend ? `<span class="tag u-ml-6">Chờ xác nhận</span>` : ''}</td>
    <td data-act="noop">${pend
      ? (canConfirmSettlement(pend) ? `<button class="btn sm primary" type="button" ${A('confirmSettlement', pend.id)}>${svgIc('ic-check', 14)}Xác nhận nhận</button>` : '')
      : (canMarkPaid(t) ? `<button class="btn sm" type="button" ${A('markPaid', t.id)}>${svgIc('ic-check', 14)}Xác nhận trả</button>` : '')}</td>
  </tr>`;
}

let _txnChunkGen = 0;
function txnTable(list){
  const CHUNK_INIT = 60;
  if (list.length <= 80 || typeof requestAnimationFrame !== 'function' || typeof document === 'undefined'){
    return `<table class="resp-tbl">
    <thead><tr><th>Ngày</th><th>Nội dung</th><th class="num">Tổng</th><th>Người trả</th>
    <th class="num">Phần chia</th><th class="num">Còn lại</th><th>Trạng thái</th><th></th></tr></thead>
    <tbody>${list.map(_txnRowHTML).join('')}</tbody></table>`;
  }
  const gen = ++_txnChunkGen;
  const tbodyId = 'txnBody_' + gen;
  const head = list.slice(0, CHUNK_INIT).map(_txnRowHTML).join('');
  let offset = CHUNK_INIT;
  function pump(){
    if (gen !== _txnChunkGen) return;
    const tb = el(tbodyId);
    if (!tb || offset >= list.length) return;
    const end = Math.min(list.length, offset + 80);
    const tpl = document.createElement('template');
    let chunkHtml = '';
    for (let i = offset; i < end; i++) chunkHtml += _txnRowHTML(list[i]);
    tpl.innerHTML = chunkHtml;
    tb.appendChild(tpl.content);
    offset = end;
    if (offset < list.length) requestAnimationFrame(pump);
  }
  requestAnimationFrame(pump);
  return `<table class="resp-tbl">
  <thead><tr><th>Ngày</th><th>Nội dung</th><th class="num">Tổng</th><th>Người trả</th>
  <th class="num">Phần chia</th><th class="num">Còn lại</th><th>Trạng thái</th><th></th></tr></thead>
  <tbody id="${tbodyId}">${head}</tbody></table>`;
}

function getFilteredMyTxns(){
  const pid = currentPairId();
  if (pid && me && typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && globalThis.MONEY_RUST.isWasmLoaded()){
    const wRes = globalThis.MONEY_RUST.queryTxns(pid, me.username, uiFilter, Idx.txnById);
    if (wRes && Array.isArray(wRes.list)) return wRes.list;
  }
  let list = sortedMyTxns();
  if (uiFilter.status !== 'ALL') list = list.filter(t => statusOf(t) === uiFilter.status);
  if (uiFilter.cat && uiFilter.cat !== 'ALL'){
    if (uiFilter.cat === 'DISPUTED') list = list.filter(t => !!t.disputed_by);
    else list = list.filter(t => (CATEGORIES.includes(t.category) ? t.category : 'Other') === uiFilter.cat);
  }
  if (uiFilter.txnMonth && uiFilter.txnMonth !== 'ALL'){
    list = list.filter(t => monthKeyOf(t.date || t.created_at) === uiFilter.txnMonth);
  }
  if (uiFilter.q){
    const q = V.fold(uiFilter.q);
    if (q){
      list = list.filter(t => V.fold(t.title || '').includes(q) || V.fold(t.note || '').includes(q));
    }
  }
  if (uiFilter.sort === 'old') list = [...list].reverse();
  if (uiFilter.sort === 'high') list = [...list].sort((a, b) => b.amount - a.amount);
  if (uiFilter.sort === 'low')  list = [...list].sort((a, b) => a.amount - b.amount);
  return list;
}

function isTxnFilterActive(){
  return !!(uiFilter.q.trim() || uiFilter.status !== 'ALL' || (uiFilter.cat && uiFilter.cat !== 'ALL') || (uiFilter.txnMonth && uiFilter.txnMonth !== 'ALL'));
}

function renderTxnFilterSummary(list){
  const totalAll = myTxns().length;
  if (!totalAll) return '';
  let sumAmt = 0, sumShare = 0;
  for (const t of list){
    sumAmt += t.amount;
    sumShare += (split(t.amount, t.paid_by, pairIdOf(t))[me.username] || 0);
  }
  return `<div class="filter-summary">
    <span>Hiển thị <b>${list.length}</b>/${totalAll} khoản · Tổng chi: <b class="priv-num">${vnd(sumAmt)}</b> · Phần bạn: <b class="priv-num">${vnd(sumShare)}</b></span>
    <span class="fs-actions">
      ${isTxnFilterActive() ? `<button type="button" class="btn sm" ${A('resetTxnFilters')}>Xóa bộ lọc</button>` : ''}
      ${totalAll ? `<button type="button" class="btn sm" ${A('openStatementModal', isTxnFilterActive() ? 'FILTERED_EXPENSES' : 'BANK_LEDGER')}>${svgIc('ic-file-sheet', 14)} Sao kê CSV</button>` : ''}
    </span>
  </div>`;
}

function renderTxnListBody(){
  const list = getFilteredMyTxns();
  return renderTxnFilterSummary(list) + `<div class="panel">${list.length
    ? `<div class="tbl-wrap">${txnTable(list)}</div>`
    : `<div class="empty"><div class="empty-ic">${svgIc('ic-list', 18)}</div><b>Không có giao dịch phù hợp</b>Thử đổi bộ lọc hoặc ghi một khoản mới.</div>`}</div>`;
}

function csvCell(val){
  let s = String(val ?? '').replace(/\r?\n/g, ' ');
  // Chống CSV Formula Injection khi mở bằng Excel/Google Sheets
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

/* ===== V7 · BỘ MÁY SAO KÊ TÀI KHOẢN CHUẨN NGÂN HÀNG (BANK-GRADE STATEMENT CSV) ===== */

// Băm SHA-256 thuần đồng bộ chuẩn FIPS 180-4 (hoạt động mọi môi trường HTTPS/HTTP/Node)
const _SHA256_K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
]);

function sha256Sync(str){
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.sha256HexSync === 'function'){
    const hex = globalThis.MONEY_RUST.sha256HexSync(str);
    if (hex && hex.length === 64) return hex;
  }
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_CRYPTO_FALLBACK && typeof globalThis.MONEY_CRYPTO_FALLBACK.sha256HexJs === 'function'){
    return globalThis.MONEY_CRYPTO_FALLBACK.sha256HexJs(String(str ?? ''));
  }
  const bytes = new TextEncoder().encode(String(str ?? ''));
  const bitLen = bytes.length * 8;
  const totalLen = (((bytes.length + 9 + 63) >> 6) << 6);
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < totalLen; off += 64){
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++){
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++){
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + _SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0,h1,h2,h3,h4,h5,h6,h7].map(x => x.toString(16).padStart(8, '0')).join('');
}

// Ô số nguyên chuẩn kế toán CSV: không ngoặc kép, không ký hiệu ₫, giữ nguyên dấu âm (-) cho số âm
function csvNum(val){
  if (val === null || val === undefined || val === '') return '';
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return '';
  const r = Math.trunc(n);
  return String(Object.is(r, -0) ? 0 : r);
}

// Ô chuỗi an toàn chuẩn RFC 4180 + chống CSV Formula Injection (kể cả khoảng trắng dẫn đầu)
function csvText(val){
  if (val === null || val === undefined || val === '') return '';
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.csvText === 'function'){
    return globalThis.MONEY_RUST.csvText(val);
  }
  let s = String(val);
  if (typeof s.normalize === 'function') s = s.normalize('NFC');
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\uFEFF\u202A-\u202E\u2066-\u2069]/g, '');
  s = s.replace(/\r\n?|\n/g, ' · ').replace(/\t+/g, ' ').trim();
  if (!s) return '';
  if (/^[\s\u00A0]*[=+\-@|\uFF1D\uFF0B\uFF0D\uFF20\uFF5C]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

// Đọc số tiền VND bằng chữ tiếng Việt chuẩn tài chính - ngân hàng
const _VI_DIGITS = ['không','một','hai','ba','bốn','năm','sáu','bảy','tám','chín'];
const _VI_UNITS = ['', 'nghìn', 'triệu', 'tỷ', 'nghìn tỷ'];

function _readTripleVI(tram, chuc, donvi, hasHigher){
  const parts = [];
  if (hasHigher || tram > 0){
    parts.push(_VI_DIGITS[tram], 'trăm');
  }
  if (chuc === 0){
    if (donvi > 0){
      if (hasHigher || tram > 0) parts.push('lẻ');
      parts.push(_VI_DIGITS[donvi]);
    }
  } else if (chuc === 1){
    parts.push('mười');
    if (donvi === 5) parts.push('lăm');
    else if (donvi > 0) parts.push(_VI_DIGITS[donvi]);
  } else {
    parts.push(_VI_DIGITS[chuc], 'mươi');
    if (donvi === 1) parts.push('mốt');
    else if (donvi === 4) parts.push('tư');
    else if (donvi === 5) parts.push('lăm');
    else if (donvi > 0) parts.push(_VI_DIGITS[donvi]);
  }
  return parts.join(' ');
}

function docSoTienVND(amount){
  const num = Number(amount);
  if (!Number.isFinite(num)) return 'Không xác định';
  const r = Math.trunc(num);
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && globalThis.MONEY_RUST.isWasmLoaded() && Number.isSafeInteger(r)){
    const wWords = globalThis.MONEY_RUST.docSoTienVnd(r);
    if (wWords) return wWords;
  }
  if (r === 0) return 'Không đồng chẵn';
  const neg = r < 0;
  let abs = Math.abs(r);
  const groups = [];
  while (abs > 0){
    groups.push(abs % 1000);
    abs = Math.floor(abs / 1000);
  }
  const chunks = [];
  for (let i = groups.length - 1; i >= 0; i--){
    const g = groups[i];
    if (g === 0) continue;
    const tram = Math.floor(g / 100);
    const chuc = Math.floor((g % 100) / 10);
    const donvi = g % 10;
    const hasHigher = i < groups.length - 1;
    const words = _readTripleVI(tram, chuc, donvi, hasHigher);
    const unit = _VI_UNITS[i] || '';
    chunks.push(unit ? `${words} ${unit}` : words);
  }
  let sentence = chunks.join(' ').replace(/\s+/g, ' ').trim() + ' đồng chẵn';
  if (neg) sentence = 'âm ' + sentence;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

function formatStatementBalanceWords(closingBalance, holderName, peerName){
  const r = Math.trunc(Number(closingBalance) || 0);
  if (r === 0) return 'Không đồng chẵn — Hai bên đã cân bằng hoàn toàn';
  const words = docSoTienVND(Math.abs(r));
  if (r > 0) return `Phải thu (+): ${words} (${peerName} còn nợ ${holderName})`;
  return `Phải trả (−): ${words} (${holderName} còn nợ ${peerName})`;
}

function extractStmtDate(rawDate, fallbackTs){
  const s = String(rawDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (s){
    const d1 = new Date(s);
    if (!Number.isNaN(d1.getTime())) return localISODate(d1);
  }
  const f = String(fallbackTs || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(f)) return f;
  if (f){
    const d2 = new Date(f);
    if (!Number.isNaN(d2.getTime())) return localISODate(d2);
  }
  return '2000-01-01';
}

function fmtBankDateVN(isoDate){
  const s = String(isoDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)){
    const [y, m, d] = s.split('-');
    return `${d}/${m}/${y}`;
  }
  return s || '—';
}

function fmtBankTimeVN(isoTs){
  const s = String(isoTs || '').trim();
  if (!s || /^\d{4}-\d{2}-\d{2}$/.test(s)) return '—';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '—';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function fmtBankDateTimeVN(isoTs){
  const d = isoTs ? new Date(isoTs) : new Date();
  if (Number.isNaN(d.getTime())) return '—';
  return `${fmtBankDateVN(localISODate(d))} ${fmtBankTimeVN(d.toISOString())}`;
}

function makeBankRefCode(prefix, dateStr, rawId, tag = ''){
  const dt = String(dateStr || '').replace(/[^0-9]/g, '').slice(0, 8) || '00000000';
  const cleanTag = String(tag || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const cleanId = String(rawId || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const maxTail = Math.max(4, 8 - cleanTag.length);
  const tail = (cleanId.slice(-maxTail) || '0000').padStart(Math.min(6, maxTail), '0');
  return `${prefix}-${dt}-${cleanTag}${tail}`;
}

function getStatementPresetDates(preset, baseDate = new Date()){
  const ref = baseDate instanceof Date ? new Date(baseDate.getTime()) : new Date(baseDate);
  const y = ref.getFullYear(), m = ref.getMonth();
  const today = localISODate(ref);
  if (preset === 'THIS_MONTH'){
    const first = localISODate(new Date(y, m, 1));
    const last = localISODate(new Date(y, m + 1, 0));
    return { fromDate: first, toDate: last, label: `Tháng này (${fmtBankDateVN(first)} – ${fmtBankDateVN(last)})` };
  }
  if (preset === 'LAST_MONTH'){
    const first = localISODate(new Date(y, m - 1, 1));
    const last = localISODate(new Date(y, m, 0));
    return { fromDate: first, toDate: last, label: `Tháng trước (${fmtBankDateVN(first)} – ${fmtBankDateVN(last)})` };
  }
  if (preset === 'LAST_3M'){
    const first = localISODate(new Date(y, m - 2, 1));
    return { fromDate: first, toDate: today, label: `3 tháng gần nhất (${fmtBankDateVN(first)} – ${fmtBankDateVN(today)})` };
  }
  if (preset === 'THIS_YEAR'){
    const first = `${y}-01-01`;
    const last = `${y}-12-31`;
    return { fromDate: first, toDate: last, label: `Năm ${y} (${fmtBankDateVN(first)} – ${fmtBankDateVN(last)})` };
  }
  return { fromDate: '', toDate: '', label: 'Toàn bộ lịch sử giao dịch' };
}

// Dựng toàn bộ dữ liệu Sao kê Ngân hàng (thuần chỉ đọc, đảm bảo bất biến kế toán Đầu kỳ + Có - Nợ === Cuối kỳ)
function buildBankStatementData(opts = {}){
  const holder = String(opts.holder || (me && me.username) || 'duy').trim().toLowerCase();
  const pid = opts.pairId || makePairId(holder, String(opts.peerUser || peer || 'nguyen').trim().toLowerCase());
  const peerUser = String(opts.peerUser || otherOf(holder, pid)).trim().toLowerCase();
  const mode = opts.mode === 'FILTERED_EXPENSES' ? 'FILTERED_EXPENSES' : 'BANK_LEDGER';
  const order = opts.order === 'DESC' ? 'DESC' : 'ASC';
  const fromDate = opts.fromDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.fromDate) ? opts.fromDate : '';
  const toDate = opts.toDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.toDate) ? opts.toDate : '';
  const exportedAt = opts.exportedAt || now();
  const holderName = nameOf(holder);
  const peerName = nameOf(peerUser);

  const allPairTxns = Data.txns.filter(t => t && !t._invalid && pairIdOf(t) === pid);
  const allPairStls = Data.settlements.filter(s => s && !s._invalid && pairIdOf(s) === pid);
  const stlsByTxn = Object.create(null);
  for (const s of allPairStls){
    if (!s.transaction_id) continue;
    if (!stlsByTxn[s.transaction_id]) stlsByTxn[s.transaction_id] = [];
    stlsByTxn[s.transaction_id].push(s);
  }

  // Chế độ 2: Bảng kê chi tiết các khoản chi theo bộ lọc hiện tại
  if (mode === 'FILTERED_EXPENSES'){
    const baseList = Array.isArray(opts.filteredList) ? opts.filteredList : getFilteredMyTxns();
    const validFiltered = baseList.filter(t => {
      if (!t || t._invalid || pairIdOf(t) !== pid) return false;
      const d = extractStmtDate(t.date, t.created_at);
      if (fromDate && d < fromDate) return false;
      if (toDate && d > toDate) return false;
      return true;
    });
    const ordered = [...validFiltered].sort((a, b) => {
      const da = extractStmtDate(a.date, a.created_at);
      const db = extractStmtDate(b.date, b.created_at);
      const cmp = da.localeCompare(db) || String(a.created_at || '').localeCompare(String(b.created_at || '')) || String(a.id || '').localeCompare(String(b.id || ''));
      return order === 'DESC' ? -cmp : cmp;
    });

    let sumGross = 0, sumHolderShare = 0, sumPeerShare = 0, sumRepaid = 0, sumRemain = 0, netRemain = 0;
    let holderFronted = 0, peerFronted = 0;
    const rows = ordered.map((t, idx) => {
      const d = extractStmtDate(t.date, t.created_at);
      const sp = split(t.amount, t.paid_by, pid);
      const hShare = sp[holder] || 0;
      const pShare = sp[peerUser] || 0;
      const owed = owedOf(t);
      const rep = Math.min(owed, Math.max(0, Math.trunc(Number(t.repaid) || 0)));
      const rem = remainOf(t);
      sumGross += t.amount;
      sumHolderShare += hShare;
      sumPeerShare += pShare;
      sumRepaid += rep;
      sumRemain += rem;
      if (t.paid_by === holder){ holderFronted += t.amount; netRemain += rem; }
      else { peerFronted += t.amount; netRemain -= rem; }
      const stLabel = STATUS_VI[statusOf(t)] || statusOf(t);
      const noteParts = [];
      if (stLabel) noteParts.push(stLabel);
      if (t.disputed_by) noteParts.push('Đang báo sai');
      if (t.note) noteParts.push(t.note);
      return {
        stt: idx + 1,
        date: d,
        time: fmtBankTimeVN(t.created_at),
        refCode: makeBankRefCode('EXP', d, t.id),
        kind: 'EXP',
        typeLabel: 'Chi tiêu chung',
        categoryLabel: CAT_VI[t.category] || t.category || 'Khác',
        description: t.title || '—',
        actorName: nameOf(t.paid_by),
        grossAmount: t.amount,
        holderShare: hShare,
        peerShare: pShare,
        repaidAmount: rep,
        remainAmount: rem,
        debit: t.paid_by === holder ? 0 : rem,
        credit: t.paid_by === holder ? rem : 0,
        runningBalance: netRemain,
        noteStatus: noteParts.join(' · ')
      };
    });

    const minD = rows.length ? rows.reduce((m, r) => r.date < m ? r.date : m, rows[0].date) : '';
    const maxD = rows.length ? rows.reduce((m, r) => r.date > m ? r.date : m, rows[0].date) : '';
    const periodLabel = (fromDate || toDate)
      ? `${fromDate ? fmtBankDateVN(fromDate) : 'Đầu sổ'} – ${toDate ? fmtBankDateVN(toDate) : 'Hiện tại'}`
      : (rows.length ? `Theo bộ lọc (${fmtBankDateVN(minD)} – ${fmtBankDateVN(maxD)})` : 'Theo bộ lọc hiện tại');

    const canonical = JSON.stringify({
      v: APP_VERSION, mode, pid, holder, peerUser, fromDate, toDate,
      sumGross, sumHolderShare, sumPeerShare, sumRepaid, sumRemain, netRemain,
      refs: rows.map(r => [r.refCode, r.grossAmount, r.remainAmount])
    });
    const checksum = sha256Sync(canonical);
    const expDay = localISODate(new Date(exportedAt)).replace(/-/g, '');
    const stmtRef = `EXP-${expDay}-${holder.slice(0, 6).toUpperCase()}-${peerUser.slice(0, 6).toUpperCase()}-${checksum.slice(0, 6).toUpperCase()}`;

    return {
      mode, order, pairId: pid, holder, peerUser, holderName, peerName,
      fromDate, toDate, periodLabel, exportedAt, stmtRef, checksum,
      openingBalance: 0,
      totalCredit: rows.reduce((s, r) => s + r.credit, 0),
      totalDebit: rows.reduce((s, r) => s + r.debit, 0),
      closingBalance: netRemain,
      closingWords: formatStatementBalanceWords(netRemain, holderName, peerName),
      totalGrossWords: docSoTienVND(sumGross),
      grossSpend: sumGross,
      expenseCount: rows.length,
      settlementCount: 0,
      holderFronted,
      peerFronted,
      holderShare: sumHolderShare,
      peerShare: sumPeerShare,
      sumRepaid,
      sumRemain,
      rows,
      pendingHolds: []
    };
  }

  // Chế độ 1 (Mặc định): Sổ cái Ngân hàng đối soát toàn diện (Opening + Credit - Debit === Closing)
  const events = [];
  for (const t of allPairTxns){
    const expDate = extractStmtDate(t.date, t.created_at);
    const expSortTs = String(t.created_at || (expDate + 'T00:00:00.000Z'));
    const sp = split(t.amount, t.paid_by, pid);
    const owed = owedOf(t);
    const paidByHolder = t.paid_by === holder;
    const stVi = STATUS_VI[statusOf(t)] || statusOf(t);
    const expNotes = [`Trạng thái gốc: ${stVi}`];
    if (t.disputed_by) expNotes.push(`Đang báo sai (${nameOf(t.disputed_by)})`);
    if (t.note) expNotes.push(t.note);

    events.push({
      id: 'exp_' + String(t.id || ''),
      rawId: String(t.id || ''),
      kind: 'EXP',
      kindOrder: 1,
      date: expDate,
      sortTs: expSortTs,
      time: fmtBankTimeVN(t.created_at),
      refCode: makeBankRefCode('EXP', expDate, t.id),
      typeLabel: 'Chi tiêu chung',
      categoryLabel: CAT_VI[t.category] || t.category || 'Khác',
      description: `${t.title || '—'} (${nameOf(t.paid_by)} ứng chia đôi)`,
      actorName: nameOf(t.paid_by),
      paidBy: t.paid_by,
      grossAmount: t.amount,
      holderShareAmt: sp[holder] || 0,
      peerShareAmt: sp[peerUser] || 0,
      debit: paidByHolder ? 0 : owed,
      credit: paidByHolder ? owed : 0,
      noteStatus: expNotes.join(' · ')
    });

    // Đối soát toàn bộ tiền đã hoàn trả (t.repaid) của khoản chi này
    let repLeft = Math.min(owed, Math.max(0, Math.trunc(Number(t.repaid) || 0)));
    const linkedStls = (stlsByTxn[t.id] || [])
      .filter(s => settlementStatus(s) === 'CONFIRMED' || (t.applied_settlements && t.applied_settlements[s.id]))
      .sort((a, b) => String(a.confirmed_at || a.created_at || '').localeCompare(String(b.confirmed_at || b.created_at || ''))
        || String(a.id || '').localeCompare(String(b.id || '')));

    for (const s of linkedStls){
      if (repLeft <= 0) break;
      const effAmt = Math.min(repLeft, Math.max(0, Math.trunc(Number(s.amount) || 0)));
      if (effAmt <= 0) continue;
      repLeft -= effAmt;
      const stlTs = s.confirmed_at || s.created_at || t.updated_at || t.created_at || expDate;
      const stlDate = extractStmtDate('', stlTs);
      const fromName = nameOf(s.from_user || otherOf(t.paid_by, pid));
      const toName = nameOf(s.to_user || t.paid_by);
      const stlNotes = ['Đã xác nhận đối soát'];
      if (s.note) stlNotes.push(s.note);

      events.push({
        id: 'stl_' + String(s.id || ''),
        rawId: String(s.id || ''),
        kind: 'STL',
        kindOrder: 2,
        date: stlDate,
        sortTs: String(stlTs || (stlDate + 'T23:59:59.000Z')),
        time: fmtBankTimeVN(s.confirmed_at || s.created_at),
        refCode: makeBankRefCode('STL', stlDate, s.id),
        typeLabel: 'Hoàn trả / Cân nợ',
        categoryLabel: 'Thanh toán nợ',
        description: `Thanh toán cho "${t.title || '—'}" (${fromName} → ${toName})`,
        actorName: fromName,
        paidBy: s.from_user || otherOf(t.paid_by, pid),
        grossAmount: effAmt,
        holderShareAmt: 0,
        peerShareAmt: 0,
        debit: paidByHolder ? effAmt : 0,
        credit: paidByHolder ? 0 : effAmt,
        noteStatus: stlNotes.join(' · ')
      });
    }

    // Bảo toàn 100% lịch sử cũ v1/v2: nếu repaid > tổng settlement rời, sinh bút toán đối chiếu phần chênh lệch
    if (repLeft > 0){
      const lgcTs = t.updated_at || t.created_at || expDate;
      const lgcDate = extractStmtDate(t.updated_at ? '' : expDate, lgcTs);
      const payerDebt = otherOf(t.paid_by, pid);
      events.push({
        id: 'lgc_' + String(t.id || ''),
        rawId: 'LGC' + String(t.id || ''),
        kind: 'STL',
        kindOrder: 2,
        date: lgcDate,
        sortTs: String(lgcTs || (lgcDate + 'T23:59:59.000Z')),
        time: fmtBankTimeVN(t.updated_at),
        refCode: makeBankRefCode('STL', lgcDate, t.id, 'LGC'),
        typeLabel: 'Hoàn trả / Cân nợ',
        categoryLabel: 'Thanh toán nợ',
        description: `Hoàn trả ghi nhận trực tiếp cho "${t.title || '—'}" (${nameOf(payerDebt)} → ${nameOf(t.paid_by)})`,
        actorName: nameOf(payerDebt),
        paidBy: payerDebt,
        grossAmount: repLeft,
        holderShareAmt: 0,
        peerShareAmt: 0,
        debit: paidByHolder ? repLeft : 0,
        credit: paidByHolder ? 0 : repLeft,
        noteStatus: 'Đối soát lịch sử gốc · Đã xác nhận'
      });
    }
  }

  // Sắp xếp sổ cái tăng dần nghiêm ngặt theo thời gian thực để tính Số dư lũy kế (Running Balance)
  events.sort((a, b) =>
    a.date.localeCompare(b.date) ||
    a.sortTs.localeCompare(b.sortTs) ||
    (a.kindOrder - b.kindOrder) ||
    a.id.localeCompare(b.id)
  );

  let running = 0;
  let openingBalance = 0;
  let totalCredit = 0;
  let totalDebit = 0;
  let grossSpend = 0;
  let holderFronted = 0;
  let peerFronted = 0;
  let holderShare = 0;
  let peerShare = 0;
  let expenseCount = 0;
  let settlementCount = 0;
  const inPeriodChrono = [];

  for (const ev of events){
    if (fromDate && ev.date < fromDate){
      running += (ev.credit - ev.debit);
      openingBalance = running;
      continue;
    }
    if (toDate && ev.date > toDate){
      continue;
    }
    running += (ev.credit - ev.debit);
    totalCredit += ev.credit;
    totalDebit += ev.debit;
    if (ev.kind === 'EXP'){
      expenseCount++;
      grossSpend += ev.grossAmount;
      if (ev.paidBy === holder) holderFronted += ev.grossAmount;
      else peerFronted += ev.grossAmount;
      holderShare += ev.holderShareAmt;
      peerShare += ev.peerShareAmt;
    } else {
      settlementCount++;
    }
    inPeriodChrono.push({
      ...ev,
      runningBalance: running
    });
  }

  const closingBalance = openingBalance + totalCredit - totalDebit;
  const displayEvents = order === 'DESC' ? [...inPeriodChrono].reverse() : inPeriodChrono;
  const rows = displayEvents.map((r, idx) => ({ ...r, stt: idx + 1 }));

  // Phụ lục các khoản thanh toán đang chờ xác nhận 2 chiều (chưa hạch toán vào số dư sổ cái)
  const txnMap = Object.create(null);
  for (const t of allPairTxns) txnMap[t.id] = t;
  const pendingHolds = allPairStls
    .filter(s => {
      if (settlementStatus(s) !== 'PENDING') return false;
      const t = txnMap[s.transaction_id];
      if (t && t.applied_settlements && t.applied_settlements[s.id]) return false;
      const d = extractStmtDate('', s.created_at);
      if (fromDate && d < fromDate) return false;
      if (toDate && d > toDate) return false;
      return true;
    })
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
    .map((s, idx) => {
      const t = txnMap[s.transaction_id];
      const d = extractStmtDate('', s.created_at);
      return {
        stt: idx + 1,
        date: d,
        time: fmtBankTimeVN(s.created_at),
        refCode: makeBankRefCode('HLD', d, s.id),
        fromName: nameOf(s.from_user),
        toName: nameOf(s.to_user),
        amount: s.amount,
        txnTitle: t ? t.title : '(Giao dịch không còn hiển thị)',
        note: s.note || 'Chờ người nhận xác nhận'
      };
    });

  const minDateAll = events.length ? events[0].date : '';
  const maxDateAll = events.length ? events[events.length - 1].date : '';
  const periodLabel = (fromDate || toDate)
    ? `${fromDate ? fmtBankDateVN(fromDate) : (minDateAll ? fmtBankDateVN(minDateAll) : 'Đầu kỳ')} – ${toDate ? fmtBankDateVN(toDate) : (maxDateAll ? fmtBankDateVN(maxDateAll) : 'Hiện tại')}`
    : (events.length ? `Toàn bộ lịch sử (${fmtBankDateVN(minDateAll)} – ${fmtBankDateVN(maxDateAll)})` : 'Toàn bộ lịch sử (Chưa có phát sinh)');

  const canonical = JSON.stringify({
    v: APP_VERSION, mode, pid, holder, peerUser, fromDate, toDate,
    openingBalance, totalCredit, totalDebit, closingBalance, grossSpend,
    refs: inPeriodChrono.map(r => [r.refCode, r.debit, r.credit, r.runningBalance])
  });
  const checksum = sha256Sync(canonical);
  const expDay = localISODate(new Date(exportedAt)).replace(/-/g, '');
  const stmtRef = `STM-${expDay}-${holder.slice(0, 6).toUpperCase()}-${peerUser.slice(0, 6).toUpperCase()}-${checksum.slice(0, 6).toUpperCase()}`;

  return {
    mode, order, pairId: pid, holder, peerUser, holderName, peerName,
    fromDate, toDate, periodLabel, exportedAt, stmtRef, checksum,
    openingBalance,
    totalCredit,
    totalDebit,
    closingBalance,
    closingWords: formatStatementBalanceWords(closingBalance, holderName, peerName),
    totalGrossWords: docSoTienVND(grossSpend),
    grossSpend,
    expenseCount,
    settlementCount,
    holderFronted,
    peerFronted,
    holderShare,
    peerShare,
    sumRepaid: 0,
    sumRemain: 0,
    rows,
    pendingHolds
  };
}

// Kết xuất dữ liệu Sao kê ra chuỗi CSV chuẩn RFC 4180 đồng nhất 13 cột + UTF-8 BOM
function serializeBankStatementCSV(stmt, opts = {}){
  const format = opts.format || 'EXCEL_VN'; // 'EXCEL_VN' | 'STANDARD_CSV' | 'SEMICOLON_CSV'
  const delim = opts.delimiter || (format === 'SEMICOLON_CSV' ? ';' : ',');
  const includeSepHint = opts.excelSepHint !== undefined ? !!opts.excelSepHint : (format === 'EXCEL_VN');
  const COLS = 13;

  const row13 = cells => {
    const out = new Array(COLS).fill('');
    for (let i = 0; i < Math.min(cells.length, COLS); i++){
      out[i] = cells[i] === undefined || cells[i] === null ? '' : String(cells[i]);
    }
    return out.join(delim);
  };
  const blankRow = () => row13([]);
  const lines = [];
  if (includeSepHint) lines.push(`sep=${delim}`);

  const balMeaning = n => {
    if (n > 0) return `Phải thu ròng (+): ${stmt.peerName} nợ ${stmt.holderName}`;
    if (n < 0) return `Phải trả ròng (-): ${stmt.holderName} nợ ${stmt.peerName}`;
    return 'Đã cân bằng (0 VND)';
  };

  if (stmt.mode === 'FILTERED_EXPENSES'){
    lines.push(row13([csvText('SỔ CHUNG PRIVATE LEDGER — BẢNG KÊ CHI TIẾT KHOẢN CHI CHUNG (EXPENSE STATEMENT)')]));
    lines.push(row13([
      csvText('Hệ thống phát hành:'), csvText(`moneysmart.io.vn (Sổ chung v${APP_VERSION})`), '',
      csvText('Mã bảng kê:'), csvText(stmt.stmtRef), '',
      csvText('Loại tiền tệ:'), csvText('VND (Đồng Việt Nam)')
    ]));
    lines.push(row13([
      csvText('Chủ tài khoản tra cứu:'), csvText(`${stmt.holderName} (@${stmt.holder})`), '',
      csvText('Đối tác sổ chung:'), csvText(`${stmt.peerName} (@${stmt.peerUser})`), '',
      csvText('Thời điểm trích xuất:'), csvText(fmtBankDateTimeVN(stmt.exportedAt))
    ]));
    lines.push(row13([
      csvText('Phạm vi dữ liệu:'), csvText(stmt.periodLabel), '',
      csvText('Số khoản chi:'), csvNum(stmt.expenseCount), '',
      csvText('Thứ tự sắp xếp:'), csvText(stmt.order === 'DESC' ? 'Mới → Cũ' : 'Cũ → Mới')
    ]));
    lines.push(blankRow());

    lines.push(row13([csvText('I. TỔNG HỢP CHI TIÊU & NGHĨA VỤ CÒN LẠI THEO BẢNG KÊ')]));
    lines.push(row13([
      csvText('Chỉ tiêu tổng hợp'), csvText('Số tiền (VND)'), csvText('Diễn giải'), '',
      csvText('Phân bổ ứng trước & chia phần'), csvText('Số tiền (VND)'), csvText('Ghi chú')
    ]));
    lines.push(row13([
      csvText('1. Tổng chi tiêu chung'), csvNum(stmt.grossSpend), csvText(`${stmt.expenseCount} khoản chi trong danh sách`), '',
      csvText(`${stmt.holderName} đã ứng trước`), csvNum(stmt.holderFronted), csvText('Tổng tiền bạn trực tiếp trả hóa đơn')
    ]));
    lines.push(row13([
      csvText(`2. Phần chi thực chịu của ${stmt.holderName}`), csvNum(stmt.holderShare), csvText('Chia đôi 50/50 theo quy tắc sổ chung'), '',
      csvText(`${stmt.peerName} đã ứng trước`), csvNum(stmt.peerFronted), csvText('Tổng tiền đối tác trực tiếp trả hóa đơn')
    ]));
    lines.push(row13([
      csvText(`3. Phần chi thực chịu của ${stmt.peerName}`), csvNum(stmt.peerShare), csvText('Chia đôi 50/50 theo quy tắc sổ chung'), '',
      csvText('Số dư nợ ròng còn lại của danh sách'), csvNum(stmt.closingBalance), csvText(balMeaning(stmt.closingBalance))
    ]));
    lines.push(row13([csvText('Tổng chi tiêu bằng chữ:'), csvText(stmt.totalGrossWords), csvText('Số dư còn lại bằng chữ:'), csvText(stmt.closingWords)]));
    lines.push(blankRow());

    lines.push(row13([csvText('II. DANH MỤC CHI TIẾT CÁC KHOẢN CHI TIÊU CHUNG')]));
    lines.push(row13([
      csvText('STT'),
      csvText('Ngày GD'),
      csvText('Giờ ghi sổ'),
      csvText('Mã tham chiếu (Ref No.)'),
      csvText('Loại nghiệp vụ'),
      csvText('Danh mục'),
      csvText('Nội dung khoản chi'),
      csvText('Người ứng tiền'),
      csvText('Tổng chi gốc (VND)'),
      csvText(`Phần ${stmt.holderName} chịu (VND)`),
      csvText(`Phần ${stmt.peerName} chịu (VND)`),
      csvText('Còn nợ chưa tất toán (VND)'),
      csvText('Trạng thái & Ghi chú')
    ]));

    if (!stmt.rows.length){
      lines.push(row13([csvText('—'), csvText('Không có khoản chi nào khớp điều kiện lọc hiện tại.')]));
    } else {
      for (const r of stmt.rows){
        lines.push(row13([
          csvNum(r.stt),
          csvText(r.date),
          csvText(r.time),
          csvText(r.refCode),
          csvText(r.typeLabel),
          csvText(r.categoryLabel),
          csvText(r.description),
          csvText(r.actorName),
          csvNum(r.grossAmount),
          csvNum(r.holderShare),
          csvNum(r.peerShare),
          csvNum(r.remainAmount),
          csvText(r.noteStatus)
        ]));
      }
    }

    lines.push(row13([
      '', '', '', '', '', '',
      csvText('TỔNG CỘNG BẢNG KÊ'),
      '',
      csvNum(stmt.grossSpend),
      csvNum(stmt.holderShare),
      csvNum(stmt.peerShare),
      csvNum(stmt.sumRemain),
      csvText(`Số dư ròng: ${csvNum(stmt.closingBalance)} VND`)
    ]));
  } else {
    // SỔ CÁI NGÂN HÀNG CHUẨN (BANK ACCOUNT LEDGER STATEMENT)
    lines.push(row13([csvText('SỔ CHUNG PRIVATE LEDGER — BẢNG SAO KÊ ĐỐI SOÁT TÀI KHOẢN (ACCOUNT STATEMENT)')]));
    lines.push(row13([
      csvText('Hệ thống phát hành:'), csvText(`moneysmart.io.vn (Sổ chung v${APP_VERSION})`), '',
      csvText('Mã tham chiếu sao kê:'), csvText(stmt.stmtRef), '',
      csvText('Loại tiền tệ:'), csvText('VND (Đồng Việt Nam)')
    ]));
    lines.push(row13([
      csvText('Chủ tài khoản sao kê:'), csvText(`${stmt.holderName} (@${stmt.holder})`), '',
      csvText('Đối tác sổ chung:'), csvText(`${stmt.peerName} (@${stmt.peerUser})`), '',
      csvText('Thời điểm kết xuất:'), csvText(fmtBankDateTimeVN(stmt.exportedAt))
    ]));
    lines.push(row13([
      csvText('Kỳ sao kê đối soát:'), csvText(stmt.periodLabel), '',
      csvText('Tổng số bút toán:'), csvNum(stmt.rows.length), '',
      csvText('Thứ tự trình bày:'), csvText(stmt.order === 'DESC' ? 'Mới → Cũ (Giao dịch gần nhất trên đầu)' : 'Cũ → Mới (Chuẩn sổ cái ngân hàng)')
    ]));
    lines.push(blankRow());

    lines.push(row13([csvText('I. TỔNG HỢP SỐ DƯ & ĐỐI SOÁT KỲ SAO KÊ (BALANCE SUMMARY)')]));
    lines.push(row13([
      csvText('Chỉ tiêu đối soát công nợ'), csvText('Số tiền (VND)'), csvText('Diễn giải hạch toán'), '',
      csvText('Thống kê chi tiêu phát sinh trong kỳ'), csvText('Số tiền (VND)'), csvText('Chi tiết')
    ]));
    lines.push(row13([
      csvText('1. Số dư ròng đầu kỳ (Opening Balance)'), csvNum(stmt.openingBalance), csvText(balMeaning(stmt.openingBalance)), '',
      csvText('Tổng chi tiêu chung 2 bên'), csvNum(stmt.grossSpend), csvText(`${stmt.expenseCount} khoản chi · ${stmt.settlementCount} lần hoàn trả`)
    ]));
    lines.push(row13([
      csvText('2. Tổng phát sinh Ghi Có (+ Credit)'), csvNum(stmt.totalCredit), csvText(`${stmt.peerName} nợ thêm hoặc ${stmt.holderName} đã trả nợ`), '',
      csvText(`${stmt.holderName} đã ứng trước`), csvNum(stmt.holderFronted), csvText('Tổng hóa đơn bạn đã chi trả trực tiếp')
    ]));
    lines.push(row13([
      csvText('3. Tổng phát sinh Ghi Nợ (- Debit)'), csvNum(stmt.totalDebit), csvText(`${stmt.holderName} nợ thêm hoặc ${stmt.peerName} đã hoàn trả`), '',
      csvText(`${stmt.peerName} đã ứng trước`), csvNum(stmt.peerFronted), csvText('Tổng hóa đơn đối tác đã chi trả trực tiếp')
    ]));
    lines.push(row13([
      csvText('4. Số dư ròng cuối kỳ (Closing Balance)'), csvNum(stmt.closingBalance), csvText(balMeaning(stmt.closingBalance)), '',
      csvText(`Phần chi thực chịu của ${stmt.holderName} (50%)`), csvNum(stmt.holderShare), csvText(`Phần của ${stmt.peerName}: ${csvNum(stmt.peerShare)} VND`)
    ]));
    lines.push(row13([
      csvText('Số dư cuối kỳ viết bằng chữ:'), csvText(stmt.closingWords), '',
      csvText('Đẳng thức kiểm toán:'), csvText('Đầu kỳ + Tổng Ghi Có - Tổng Ghi Nợ = Cuối kỳ (Khớp 100%)')
    ]));
    lines.push(blankRow());

    lines.push(row13([csvText('II. SỔ CÁI CHI TIẾT BÚT TOÁN & SỐ DƯ LŨY KẾ (CHRONOLOGICAL RUNNING-BALANCE LEDGER)')]));
    lines.push(row13([
      csvText('STT'),
      csvText('Ngày GD'),
      csvText('Giờ ghi sổ'),
      csvText('Mã tham chiếu (Ref No.)'),
      csvText('Loại nghiệp vụ'),
      csvText('Danh mục'),
      csvText('Diễn giải chi tiết bút toán'),
      csvText('Người ứng / Người chuyển'),
      csvText('Giá trị GD gốc (VND)'),
      csvText('Ghi Nợ / Phải trả (- VND)'),
      csvText('Ghi Có / Phải thu (+ VND)'),
      csvText('Số dư lũy kế (VND)'),
      csvText('Trạng thái & Ghi chú đối soát')
    ]));

    if (!stmt.rows.length){
      lines.push(row13([
        csvText('—'), csvText('—'), csvText('—'), csvText('—'),
        csvText('Không phát sinh'), csvText('—'),
        csvText('Không có giao dịch phát sinh trong kỳ sao kê đã chọn'),
        csvText('—'), csvNum(0), csvNum(0), csvNum(0), csvNum(stmt.closingBalance),
        csvText('Số dư giữ nguyên từ đầu kỳ')
      ]));
    } else {
      for (const r of stmt.rows){
        lines.push(row13([
          csvNum(r.stt),
          csvText(r.date),
          csvText(r.time),
          csvText(r.refCode),
          csvText(r.typeLabel),
          csvText(r.categoryLabel),
          csvText(r.description),
          csvText(r.actorName),
          csvNum(r.grossAmount),
          csvNum(r.debit),
          csvNum(r.credit),
          csvNum(r.runningBalance),
          csvText(r.noteStatus)
        ]));
      }
    }

    const totalGrossAll = stmt.rows.reduce((s, r) => s + r.grossAmount, 0);
    lines.push(row13([
      '', '', '', '', '', '',
      csvText('CỘNG PHÁT SINH TRONG KỲ & SỐ DƯ CUỐI KỲ'),
      '',
      csvNum(totalGrossAll),
      csvNum(stmt.totalDebit),
      csvNum(stmt.totalCredit),
      csvNum(stmt.closingBalance),
      csvText(balMeaning(stmt.closingBalance))
    ]));

    if (stmt.pendingHolds.length){
      const sumPending = stmt.pendingHolds.reduce((s, h) => s + h.amount, 0);
      lines.push(blankRow());
      lines.push(row13([csvText('III. PHỤ LỤC GIAO DỊCH CHỜ XÁC NHẬN 2 CHIỀU (PENDING HOLDS — CHƯA HẠCH TOÁN VÀO SỐ DƯ)')]));
      lines.push(row13([
        csvText('STT'),
        csvText('Ngày tạo'),
        csvText('Giờ tạo'),
        csvText('Mã tạm giữ (Hold Ref)'),
        csvText('Loại yêu cầu'),
        csvText('Người báo trả'),
        csvText('Khoản chi liên quan'),
        csvText('Người chờ xác nhận'),
        csvText('Số tiền chờ duyệt (VND)'),
        csvText('Ghi Nợ (- VND)'),
        csvText('Ghi Có (+ VND)'),
        csvText('Tác động số dư (VND)'),
        csvText('Trạng thái & Ghi chú')
      ]));
      for (const h of stmt.pendingHolds){
        lines.push(row13([
          csvNum(h.stt),
          csvText(h.date),
          csvText(h.time),
          csvText(h.refCode),
          csvText('Chờ xác nhận trả nợ'),
          csvText(h.fromName),
          csvText(h.txnTitle),
          csvText(h.toName),
          csvNum(h.amount),
          csvNum(0),
          csvNum(0),
          csvNum(0),
          csvText(`CHỜ XÁC NHẬN · ${h.note}`)
        ]));
      }
      lines.push(row13([
        '', '', '', '', '', '',
        csvText('TỔNG TIỀN ĐANG CHỜ XÁC NHẬN (CHƯA TRỪ VÀO NỢ GỐC)'),
        '',
        csvNum(sumPending),
        csvNum(0),
        csvNum(0),
        csvNum(0),
        csvText('Chỉ hạch toán sau khi người nhận xác nhận')
      ]));
    }
  }

  lines.push(blankRow());
  lines.push(row13([
    csvText('XÁC THỰC CHỨNG TỪ ĐIỆN TỬ (AUDIT TRAIL)'),
    csvText('SHA-256 Checksum:'),
    csvText(stmt.checksum),
    csvText('Mã sao kê:'),
    csvText(stmt.stmtRef),
    csvText('Trạng thái kiểm toán:'),
    csvText('ĐỐI SOÁT KHỚP ĐÚNG 100%')
  ]));
  lines.push(row13([
    csvText('Chứng từ điện tử trích xuất tự động từ Sổ Chung Private Ledger (moneysmart.io.vn). Quy ước: Số dư dương (+) là khoản phải thu từ đối tác; Số dư âm (-) là khoản phải trả cho đối tác.')
  ]));

  return '\uFEFF' + lines.join('\r\n');
}

// Trạng thái cấu hình tạm cho hộp thoại Trung Tâm Sao Kê Ngân Hàng
const _stmtUI = {
  mode: 'BANK_LEDGER',
  preset: 'ALL',
  fromDate: '',
  toDate: '',
  order: 'ASC',
  format: 'EXCEL_VN'
};

function _currentStmtDateRange(){
  if (_stmtUI.preset === 'CUSTOM'){
    return { fromDate: _stmtUI.fromDate || '', toDate: _stmtUI.toDate || '' };
  }
  const p = getStatementPresetDates(_stmtUI.preset, new Date());
  return { fromDate: p.fromDate, toDate: p.toDate };
}

function _validateStmtRange(){
  const { fromDate, toDate } = _currentStmtDateRange();
  if (fromDate && !/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) return 'Ngày bắt đầu không hợp lệ.';
  if (toDate && !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) return 'Ngày kết thúc không hợp lệ.';
  if (fromDate && toDate && fromDate > toDate) return 'Ngày bắt đầu không được lớn hơn ngày kết thúc.';
  return '';
}

function renderStatementModalBodyHTML(){
  const rangeErr = _validateStmtRange();
  const { fromDate, toDate } = _currentStmtDateRange();
  const stmt = buildBankStatementData({
    mode: _stmtUI.mode,
    order: _stmtUI.order,
    fromDate: rangeErr ? '' : fromDate,
    toDate: rangeErr ? '' : toDate
  });

  const presets = [
    ['ALL', 'Toàn kỳ'],
    ['THIS_MONTH', 'Tháng này'],
    ['LAST_MONTH', 'Tháng trước'],
    ['LAST_3M', '3 tháng gần nhất'],
    ['THIS_YEAR', 'Năm nay'],
    ['CUSTOM', 'Tùy chọn ngày']
  ];

  const closeTone = stmt.closingBalance > 0 ? 'credit' : (stmt.closingBalance < 0 ? 'debit' : 'gold');
  const openSign = stmt.openingBalance > 0 ? '+' : (stmt.openingBalance < 0 ? '−' : '');
  const closeSign = stmt.closingBalance > 0 ? '+' : (stmt.closingBalance < 0 ? '−' : '');
  const previewRows = stmt.rows.slice(0, 4);
  const remainRowsCount = Math.max(0, stmt.rows.length - previewRows.length);

  return `
    <div class="stmt-mode-tabs" role="tablist" aria-label="Chế độ sao kê">
      <button type="button" role="tab" aria-selected="${_stmtUI.mode === 'BANK_LEDGER' ? 'true' : 'false'}" class="stmt-mode-btn ${_stmtUI.mode === 'BANK_LEDGER' ? 'on' : ''}" ${A('setStmtMode', 'BANK_LEDGER')}>
        ${svgIc('ic-scale', 15)}Sổ cái Ngân hàng (Nợ / Có / Lũy kế)
      </button>
      <button type="button" role="tab" aria-selected="${_stmtUI.mode === 'FILTERED_EXPENSES' ? 'true' : 'false'}" class="stmt-mode-btn ${_stmtUI.mode === 'FILTERED_EXPENSES' ? 'on' : ''}" ${A('setStmtMode', 'FILTERED_EXPENSES')}>
        ${svgIc('ic-list', 15)}Bảng kê Khoản chi${isTxnFilterActive() ? ' (Đang lọc)' : ''}
      </button>
    </div>

    <div class="stmt-period-bar">
      <span class="stmt-period-lbl">Kỳ sao kê đối soát</span>
      <div class="chips">
        ${presets.map(([k, lbl]) => `<button type="button" class="chip ${_stmtUI.preset === k ? 'on' : ''}" ${A('setStmtPreset', k)}>${esc(lbl)}</button>`).join('')}
      </div>
      ${_stmtUI.preset === 'CUSTOM' ? `
      <div class="stmt-date-row">
        <div class="field">
          <label for="stmtFromDate">Từ ngày</label>
          <input class="input" type="date" id="stmtFromDate" data-no-chips="1" value="${esc(_stmtUI.fromDate)}" data-on-change="onStmtFromDateChange">
        </div>
        <div class="field">
          <label for="stmtToDate">Đến ngày</label>
          <input class="input" type="date" id="stmtToDate" data-no-chips="1" value="${esc(_stmtUI.toDate)}" data-on-change="onStmtToDateChange">
        </div>
      </div>` : ''}
      ${rangeErr ? `<div class="err u-mt-8">${esc(rangeErr)}</div>` : ''}
    </div>

    <div class="stmt-cfg-grid">
      <div class="field">
        <label for="stmtOrderSel">Thứ tự trình bày bút toán</label>
        <select class="input" id="stmtOrderSel" data-on-change="onStmtOrderChange">
          <option value="ASC" ${_stmtUI.order === 'ASC' ? 'selected' : ''}>Cũ → Mới (Chuẩn kế toán ngân hàng)</option>
          <option value="DESC" ${_stmtUI.order === 'DESC' ? 'selected' : ''}>Mới → Cũ (Giao dịch mới nhất trên đầu)</option>
        </select>
      </div>
      <div class="field">
        <label for="stmtFormatSel">Định dạng mở bảng tính</label>
        <select class="input" id="stmtFormatSel" data-on-change="onStmtFormatChange">
          <option value="EXCEL_VN" ${_stmtUI.format === 'EXCEL_VN' ? 'selected' : ''}>Microsoft Excel (Tự động chia cột chuẩn)</option>
          <option value="STANDARD_CSV" ${_stmtUI.format === 'STANDARD_CSV' ? 'selected' : ''}>Google Sheets / Quốc tế (Chuẩn CSV dấu ,)</option>
          <option value="SEMICOLON_CSV" ${_stmtUI.format === 'SEMICOLON_CSV' ? 'selected' : ''}>Excel vùng Việt Nam (Dấu chấm phẩy ;)</option>
        </select>
      </div>
    </div>

    <div class="stmt-preview-card">
      <div class="stmt-head-band">
        <div>
          <div class="stmt-bank-badge">SỔ CHUNG PRIVATE LEDGER · XEM TRƯỚC SAO KÊ</div>
          <div class="stmt-head-title">${esc(stmt.holderName)} ↔ ${esc(stmt.peerName)}</div>
          <div class="meta u-mt-2">Kỳ: ${esc(stmt.periodLabel)}</div>
        </div>
        <div class="stmt-ref-box">
          <b>${esc(stmt.stmtRef)}</b>
          <span>${stmt.rows.length} bút toán · VND</span>
        </div>
      </div>

      ${stmt.mode === 'BANK_LEDGER' ? `
      <div class="stmt-kpi-grid">
        <div class="stmt-kpi">
          <div class="k-lbl">Số dư đầu kỳ</div>
          <div class="k-val">${openSign}${vnd(Math.abs(stmt.openingBalance))}</div>
        </div>
        <div class="stmt-kpi">
          <div class="k-lbl">Tổng Ghi Có (+)</div>
          <div class="k-val credit">+${vnd(stmt.totalCredit)}</div>
        </div>
        <div class="stmt-kpi">
          <div class="k-lbl">Tổng Ghi Nợ (−)</div>
          <div class="k-val debit">−${vnd(stmt.totalDebit)}</div>
        </div>
        <div class="stmt-kpi">
          <div class="k-lbl">Số dư cuối kỳ</div>
          <div class="k-val ${closeTone}">${closeSign}${vnd(Math.abs(stmt.closingBalance))}</div>
        </div>
      </div>` : `
      <div class="stmt-kpi-grid">
        <div class="stmt-kpi">
          <div class="k-lbl">Tổng chi tiêu</div>
          <div class="k-val gold">${vnd(stmt.grossSpend)}</div>
        </div>
        <div class="stmt-kpi">
          <div class="k-lbl">Phần ${esc(stmt.holderName)}</div>
          <div class="k-val">${vnd(stmt.holderShare)}</div>
        </div>
        <div class="stmt-kpi">
          <div class="k-lbl">Phần ${esc(stmt.peerName)}</div>
          <div class="k-val">${vnd(stmt.peerShare)}</div>
        </div>
        <div class="stmt-kpi">
          <div class="k-lbl">Số dư nợ còn lại</div>
          <div class="k-val ${closeTone}">${closeSign}${vnd(Math.abs(stmt.closingBalance))}</div>
        </div>
      </div>`}

      <div class="stmt-words">
        <b>Số dư bằng chữ:</b> <i class="priv-words u-fs-normal">${esc(stmt.closingWords)}</i>
      </div>

      <div class="stmt-mini-wrap">
        ${previewRows.length ? `
        <table class="stmt-mini-tbl">
          <thead>
            <tr>
              <th>Ngày · Mã GD</th>
              <th>Diễn giải</th>
              ${stmt.mode === 'BANK_LEDGER'
                ? `<th class="num">Nợ (−)</th><th class="num">Có (+)</th><th class="num">Lũy kế</th>`
                : `<th class="num">Tổng chi</th><th class="num">Phần bạn</th><th class="num">Còn lại</th>`}
            </tr>
          </thead>
          <tbody>
            ${previewRows.map(r => stmt.mode === 'BANK_LEDGER' ? `
              <tr>
                <td class="ref-cell"><b>${esc(fmtBankDateVN(r.date))}</b><small>${esc(r.refCode)}</small></td>
                <td class="desc-cell" title="${esc(r.description)}">${esc(r.description)}</td>
                <td class="num u-c-${r.debit ? 'debit' : 'dim'}">${r.debit ? '−' + vnd(r.debit) : '—'}</td>
                <td class="num u-c-${r.credit ? 'credit' : 'dim'}">${r.credit ? '+' + vnd(r.credit) : '—'}</td>
                <td class="num u-c-${r.runningBalance > 0 ? 'credit' : (r.runningBalance < 0 ? 'debit' : 'muted')}">${r.runningBalance > 0 ? '+' : (r.runningBalance < 0 ? '−' : '')}${vnd(Math.abs(r.runningBalance))}</td>
              </tr>` : `
              <tr>
                <td class="ref-cell"><b>${esc(fmtBankDateVN(r.date))}</b><small>${esc(r.refCode)}</small></td>
                <td class="desc-cell" title="${esc(r.description)}">${esc(r.description)}</td>
                <td class="num">${vnd(r.grossAmount)}</td>
                <td class="num">${vnd(r.holderShare)}</td>
                <td class="num u-c-${r.remainAmount ? (r.credit ? 'credit' : 'debit') : 'dim'}">${r.remainAmount ? vnd(r.remainAmount) : 'Đã xong'}</td>
              </tr>`).join('')}
          </tbody>
        </table>` : `<div class="empty u-pad-empty-sm"><b>Không có bút toán phát sinh trong kỳ này</b>File sao kê vẫn xuất đầy đủ số dư đầu kỳ và cuối kỳ chuẩn kế toán.</div>`}
      </div>

      ${(remainRowsCount > 0 || stmt.pendingHolds.length > 0) ? `
      <div class="stmt-more-note">
        <span>${remainRowsCount > 0 ? `… và <b>${remainRowsCount}</b> bút toán khác sẽ xuất đầy đủ trong file .csv` : 'Hiển thị toàn bộ bút toán trong kỳ'}</span>
        ${stmt.pendingHolds.length ? `<span class="tag">+ ${stmt.pendingHolds.length} khoản chờ xác nhận ở phụ lục riêng</span>` : ''}
      </div>` : ''}

      <div class="stmt-audit-bar">
        <span>Chuẩn 13 cột · UTF-8 BOM · Chống CSV Injection</span>
        <span>SHA-256: <code>${esc(stmt.checksum.slice(0, 16))}…</code></span>
      </div>
    </div>`;
}

function _refreshStmtModal(){
  const bodyBox = el('stmtModalBody');
  if (bodyBox) bodyBox.innerHTML = renderStatementModalBodyHTML();
  const dlBtn = el('stmtDownloadBtn');
  if (dlBtn) dlBtn.disabled = !!_validateStmtRange();
}

function openStatementModal(initialMode){
  if (!peer) return toast('Chưa chọn sổ chung để xuất sao kê');
  if (initialMode === 'FILTERED_EXPENSES' || initialMode === 'BANK_LEDGER'){
    _stmtUI.mode = initialMode;
  } else {
    _stmtUI.mode = 'BANK_LEDGER';
  }
  if (!_stmtUI.fromDate || !_stmtUI.toDate){
    const m = getStatementPresetDates('THIS_MONTH', new Date());
    _stmtUI.fromDate = m.fromDate;
    _stmtUI.toDate = m.toDate;
  }
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header>
    <div>
      <h3 id="modalTitle">Sao kê Tài khoản Đối soát</h3>
      <p class="stmt-subhead">Xuất chứng từ CSV chuẩn ngân hàng · Sổ chung với ${esc(nameOf(peer))}</p>
    </div>
    <button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button>
  </header>
  <div class="body" id="stmtModalBody">${renderStatementModalBodyHTML()}</div>
  <footer>
    <button class="btn" type="button" ${A('copyStatementSummary')}>Sao chép tóm tắt</button>
    <button class="btn primary" id="stmtDownloadBtn" type="button" ${A('downloadBankStatementCSV')}>${svgIc('ic-download', 15)}Tải Sao kê (.csv)</button>
  </footer>`, 'stmt-modal');
}

function setStmtMode(mode){
  if (mode === 'BANK_LEDGER' || mode === 'FILTERED_EXPENSES'){
    _stmtUI.mode = mode;
    _refreshStmtModal();
  }
}
function setStmtPreset(preset){
  if (['ALL','THIS_MONTH','LAST_MONTH','LAST_3M','THIS_YEAR','CUSTOM'].includes(preset)){
    _stmtUI.preset = preset;
    _refreshStmtModal();
  }
}
function onStmtFromDateChange(val){
  _stmtUI.fromDate = String(val || '').trim();
  _refreshStmtModal();
}
function onStmtToDateChange(val){
  _stmtUI.toDate = String(val || '').trim();
  _refreshStmtModal();
}
function onStmtOrderChange(val){
  if (val === 'ASC' || val === 'DESC') _stmtUI.order = val;
  _refreshStmtModal();
}
function onStmtFormatChange(val){
  if (['EXCEL_VN','STANDARD_CSV','SEMICOLON_CSV'].includes(val)) _stmtUI.format = val;
  _refreshStmtModal();
}

async function copyStatementSummary(){
  if (!peer) return;
  const err = _validateStmtRange();
  if (err) return toast(err);
  const { fromDate, toDate } = _currentStmtDateRange();
  const stmt = buildBankStatementData({ mode: _stmtUI.mode, order: _stmtUI.order, fromDate, toDate });
  const lines = [
    `[SAO KÊ SỔ CHUNG · ${stmt.holderName.toUpperCase()} ↔ ${stmt.peerName.toUpperCase()}]`,
    `• Mã tham chiếu: ${stmt.stmtRef}`,
    `• Kỳ sao kê: ${stmt.periodLabel}`,
    stmt.mode === 'BANK_LEDGER'
      ? `• Đầu kỳ: ${vnd(stmt.openingBalance)} | Ghi Có (+): ${vnd(stmt.totalCredit)} | Ghi Nợ (-): ${vnd(stmt.totalDebit)}`
      : `• Tổng chi: ${vnd(stmt.grossSpend)} (${stmt.expenseCount} khoản) | Phần ${stmt.holderName}: ${vnd(stmt.holderShare)}`,
    `• Số dư cuối kỳ: ${stmt.closingBalance > 0 ? '+' : ''}${vnd(stmt.closingBalance)}`,
    `• Bằng chữ: ${stmt.closingWords}`
  ].join('\n');
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText){
      await navigator.clipboard.writeText(lines);
      toast('Đã sao chép tóm tắt sao kê vào bộ nhớ tạm');
    } else {
      toast('Trình duyệt không hỗ trợ sao chép tự động');
    }
  } catch (_){
    toast('Không thể sao chép vào bộ nhớ tạm');
  }
}

function _triggerCSVDownload(csvContent, filename){
  if (typeof document === 'undefined') return;
  const blob = new Blob([csvContent], { type:'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2500);
}

function downloadBankStatementCSV(){
  if (!peer) return toast('Chưa chọn sổ chung');
  const err = _validateStmtRange();
  if (err) return toast(err);
  const { fromDate, toDate } = _currentStmtDateRange();
  const stmt = buildBankStatementData({
    mode: _stmtUI.mode,
    order: _stmtUI.order,
    fromDate,
    toDate
  });
  const csv = serializeBankStatementCSV(stmt, { format: _stmtUI.format });
  const prefix = stmt.mode === 'FILTERED_EXPENSES' ? 'bang-ke-chi-tieu' : 'sao-ke-so-chung';
  const periodSlug = (fromDate || toDate) ? `${fromDate || 'dau'}_${toDate || 'nay'}` : 'toan-ky';
  const fname = `${prefix}-${stmt.holder}-${stmt.peerUser}-${periodSlug}-${localISODate()}.csv`;
  _triggerCSVDownload(csv, fname);
  closeModal();
  toast(`Đã tải sao kê ngân hàng (${stmt.rows.length} bút toán)`);
}

// Giữ tương thích ngược cho exportTxnsCSV(), nâng cấp lên chuẩn CSV ngân hàng
function exportTxnsCSV(){
  if (!peer) return toast('Chưa chọn sổ chung');
  const mode = isTxnFilterActive() ? 'FILTERED_EXPENSES' : 'BANK_LEDGER';
  const stmt = buildBankStatementData({ mode, order: 'ASC' });
  const csv = serializeBankStatementCSV(stmt, { format: 'EXCEL_VN' });
  const fname = `sao-ke-so-chung-${stmt.holder}-${stmt.peerUser}-${localISODate()}.csv`;
  _triggerCSVDownload(csv, fname);
  toast(`Đã xuất sao kê chuẩn ngân hàng (${stmt.rows.length} bút toán)`);
}
/* ===== /V7 ===== */

let _searchDebounceTimer = 0;
function onTxnSearchInput(val){
  uiFilter.q = String(val ?? '');
  setVisible(el('txnSearchClear'), !!uiFilter.q);
  if (_isComposing) return;
  if (_searchDebounceTimer) clearTimeout(_searchDebounceTimer);
  _searchDebounceTimer = setTimeout(() => {
    _searchDebounceTimer = 0;
    const box = el('txnListWrap');
    if (box) box.innerHTML = renderTxnListBody();
    else scheduleRender({ forceMain:true });
  }, 140);
}
function clearTxnSearch(){
  uiFilter.q = '';
  const inp = el('txnSearchInput');
  if (inp){ inp.value = ''; inp.focus(); }
  setVisible(el('txnSearchClear'), false);
  const box = el('txnListWrap');
  if (box) box.innerHTML = renderTxnListBody();
  else scheduleRender({ forceMain:true });
}
function onTxnSortChange(val){
  if (['new','old','high','low'].includes(val)) uiFilter.sort = val;
  const box = el('txnListWrap');
  if (box) box.innerHTML = renderTxnListBody();
  else scheduleRender({ forceMain:true });
}
function onTxnCatChange(val){
  if (val === 'ALL' || val === 'DISPUTED' || CATEGORIES.includes(val)) uiFilter.cat = val;
  const box = el('txnListWrap');
  if (box) box.innerHTML = renderTxnListBody();
  else scheduleRender({ forceMain:true });
}
function onTxnMonthChange(val){
  uiFilter.txnMonth = val || 'ALL';
  const box = el('txnListWrap');
  if (box) box.innerHTML = renderTxnListBody();
  else scheduleRender({ forceMain:true });
}
function resetTxnFilters(){
  uiFilter.q = '';
  uiFilter.status = 'ALL';
  uiFilter.cat = 'ALL';
  uiFilter.txnMonth = 'ALL';
  uiFilter.sort = 'new';
  scheduleRender({ forceMain:true });
}
function setTxnStatusFilter(st){
  if (['ALL','OPEN','PARTIALLY_SETTLED','SETTLED'].includes(st)) uiFilter.status = st;
  scheduleRender({ forceMain:true });
}

function vTransactions(){
  if (!peer) return noPeerView('Giao dịch');
  const chips = [['ALL','Tất cả'],['OPEN','Chưa trả'],['PARTIALLY_SETTLED','Trả một phần'],['SETTLED','Đã xong']];
  const months = [...new Set(myTxns().map(t => monthKeyOf(t.date || t.created_at)).filter(Boolean))].sort().reverse();
  if (uiFilter.txnMonth !== 'ALL' && !months.includes(uiFilter.txnMonth)) uiFilter.txnMonth = 'ALL';

  return `
  <div class="page-head">
    <div><h2>Giao dịch</h2><p>Sổ với ${esc(nameOf(peer))} · ${myTxns().length} khoản đã ghi</p></div>
    <div class="actions">
      <button class="btn" type="button" ${A('openStatementModal', 'BANK_LEDGER')}>${svgIc('ic-file-sheet', 15)}Sao kê CSV</button>
      ${isActiveFriend(peer) ? `
      <button class="btn" type="button" ${A('openQuickAdd')}>${svgIc('ic-bolt', 15)}Ghi nhanh</button>
      <a class="btn primary" href="#/new">${svgIc('ic-plus', 15)}Giao dịch mới</a>` : `<span class="tag">Đã hủy kết bạn · chỉ xem lại</span>`}
    </div>
  </div>
  ${peerBar()}
  <div class="toolbar">
    <div class="search-wrap">
      <span class="s-ic">${svgIc('ic-search', 15)}</span>
      <input class="input" id="txnSearchInput" data-filter-ctrl="1" placeholder="Tìm theo nội dung hoặc ghi chú (có hoặc không dấu)…" value="${esc(uiFilter.q)}"
        data-on-input="onTxnSearchInput">
      <button type="button" class="search-clear${uiFilter.q ? '' : ' u-hide'}" id="txnSearchClear" ${A('clearTxnSearch')} aria-label="Xóa tìm kiếm">✕</button>
    </div>
    <select class="input u-w-auto" data-filter-ctrl="1" data-on-change="onTxnCatChange" aria-label="Lọc theo danh mục">
      <option value="ALL" ${uiFilter.cat === 'ALL' ? 'selected' : ''}>Mọi danh mục</option>
      ${CATEGORIES.map(c => `<option value="${c}" ${uiFilter.cat === c ? 'selected' : ''}>${esc(CAT_VI[c])}</option>`).join('')}
      <option value="DISPUTED" ${uiFilter.cat === 'DISPUTED' ? 'selected' : ''}>Đang báo sai</option>
    </select>
    ${months.length ? `<select class="input u-w-auto" data-filter-ctrl="1" data-on-change="onTxnMonthChange" aria-label="Lọc theo tháng">
      <option value="ALL" ${uiFilter.txnMonth === 'ALL' ? 'selected' : ''}>Mọi tháng</option>
      ${months.map(m => `<option value="${esc(m)}" ${uiFilter.txnMonth === m ? 'selected' : ''}>Tháng ${esc(m)}</option>`).join('')}
    </select>` : ''}
    <select class="input u-w-auto" data-filter-ctrl="1" data-on-change="onTxnSortChange" aria-label="Sắp xếp giao dịch">
      ${[['new','Mới nhất'],['old','Cũ nhất'],['high','Tiền nhiều nhất'],['low','Tiền ít nhất']]
        .map(([v, t]) => `<option value="${v}" ${uiFilter.sort === v ? 'selected' : ''}>${t}</option>`).join('')}
    </select>
    <div class="chips">${chips.map(([v, t]) =>
      `<button type="button" class="chip ${uiFilter.status === v ? 'on' : ''}" ${A('setTxnStatusFilter', v)}>${t}</button>`).join('')}</div>
  </div>
  <div id="txnListWrap">${renderTxnListBody()}</div>`;
}

/* ---- detail [D-09, U-11, F-10] ---- */
async function copyTransferNote(title, amount){
  const cleanTitle = String(title || '').trim().slice(0, 60);
  const note = `Sochung ${cleanTitle} ${Math.trunc(Number(amount || 0))}`;
  let copied = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText){
      await navigator.clipboard.writeText(note);
      copied = true;
    }
  } catch (_){}
  if (!copied && typeof document !== 'undefined'){
    try {
      const ta = document.createElement('textarea');
      ta.value = note;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      copied = document.execCommand('copy');
      ta.remove();
    } catch (_){}
  }
  toast(copied ? `Đã chép nội dung CK: ${note}` : `Nội dung CK: ${note}`);
}

function vDetail(){
  const t = (Idx.txnById && Idx.txnById[route.param]) || Data.txns.find(x => x.id === route.param);
  if (!t || (!isAdmin() && pairIdOf(t) !== currentPairId()))
    return `<div class="panel"><div class="empty"><div class="empty-ic">${svgIc('ic-alert', 18)}</div><b>Không tìm thấy giao dịch</b>
    <div class="u-mt-12"><a class="btn sm" href="#/transactions">Quay lại danh sách</a></div></div></div>`;
  const pid = pairIdOf(t);
  const [pa, pb] = Pair.members(pid);
  const s = split(t.amount, t.paid_by, pid), st = statusOf(t), rem = remainOf(t);
  const debtor = otherOf(t.paid_by, pid);
  const paidAmt = u => u === t.paid_by ? t.amount : (t.repaid || 0);
  const card = u => {
    const diff = paidAmt(u) - (s[u] || 0);
    return `<div class="person">
      <h4><span class="avatar">${esc(initial(nameOf(u)))}</span>${esc(nameOf(u))}${u === t.paid_by ? ' · người ứng tiền' : ''}</h4>
      <div class="kv"><span>Đã trả ngoài đời</span><b>${vnd(paidAmt(u))}</b></div>
      <div class="kv"><span>Phần phải chịu</span><b>${vnd(s[u] || 0)}</b></div>
      <div class="kv"><span>Chênh lệch</span><b class="u-c-${diff >= 0 ? 'credit' : 'debit'}">${
        (diff > 0 ? '+' : diff < 0 ? '−' : '') + vnd(Math.abs(diff))}</b></div>
    </div>`;
  };

  const canDispute = me && (me.username === pa || me.username === pb) && t.created_by !== me.username && !t.disputed_by;
  const canClearDispute = me && t.disputed_by && (isAdmin() || me.username === t.disputed_by || me.username === t.created_by);

  return `
  <div class="page-head">
    <div><p class="u-mb-4-m0"><a href="#/transactions" class="u-back-link">← Giao dịch</a></p>
      <h2>${esc(t.title)}</h2>
      <p>${catBadge(t.category)} · ${fmtDate(t.date)} · ${esc(nameOf(t.created_by))} tạo
      ${t.edited_at ? ` · sửa lần cuối ${fmtDT(t.edited_at)} bởi ${esc(nameOf(t.edited_by))}` : ''}
      ${t.disputed_by ? ` · <span class="tag dispute">Đang tranh chấp (${esc(nameOf(t.disputed_by))})</span>` : ''}</p></div>
    <div class="actions">
      ${(!pendingOutgoingFor(t) && canMarkPaid(t)) ? `<button class="btn primary" type="button" ${A('markPaid', t.id)}>${svgIc('ic-check', 15)}Xác nhận đã trả</button>` : ''}
      ${canDispute ? `<button class="btn" type="button" ${A('openDisputeModal', t.id)}>${svgIc('ic-alert', 15)}Báo sai</button>` : ''}
      ${canClearDispute ? `<button class="btn" type="button" ${A('clearDispute', t.id)}>Gỡ báo sai</button>` : ''}
      ${canEdit(t) ? `<button class="btn" type="button" ${A('go', 'new', t.id)}>${svgIc('ic-edit', 15)}Sửa</button>` : ''}
      ${canDelete(t) ? `<button class="btn danger" type="button" ${A('confirmDelete', t.id)}>${svgIc('ic-trash', 15)}Xóa</button>` : ''}
    </div>
  </div>

  ${t.disputed_by ? `<div class="notice"><span><b>Đang tranh chấp:</b> ${esc(nameOf(t.disputed_by))} báo sai lúc ${fmtDT(t.disputed_at)}${t.dispute_note ? ` — “${esc(t.dispute_note)}”` : ''}.</span></div>` : ''}

  <section class="hero u-pad-hero-md">
    <p class="who-line">Tổng giao dịch · ${esc(nameOf(t.paid_by))} đã ứng trước toàn bộ</p>
    <p class="amount">${vnd(t.amount)}</p>
  </section>

  <div class="split u-mt-12">${card(pa)}${card(pb)}</div>

  <div class="verdict">
    <div class="l">${rem ? `${esc(nameOf(debtor))} cần trả ${esc(nameOf(t.paid_by))}` : 'Khoản này đã xong'}</div>
    <div class="a u-c-${rem ? (debtor === me.username ? 'debit' : 'credit') : 'credit'}">${
      rem ? (debtor === me.username ? '−' : '+') + vnd(rem) : vnd(0)}</div>
    <div class="l u-mt-8">
      Nợ gốc ${vnd(owedOf(t))} · đã hoàn ${vnd(t.repaid || 0)} ·
      trạng thái <b>${st}</b> (${STATUS_VI[st]})</div>
    ${(() => {
      const pend = pendingOutgoingFor(t);
      if (pend) return `<div class="preview u-mt-12">
        <div class="row"><span>Yêu cầu trả ${vnd(pend.amount)} đang chờ ${esc(nameOf(pend.to_user))} xác nhận</span>
        <span class="u-flex-g6">
          ${canConfirmSettlement(pend) ? `<button class="btn sm primary" type="button" ${A('confirmSettlement', pend.id)}>Xác nhận nhận</button>
            <button class="btn sm" type="button" ${A('rejectSettlement', pend.id, false)}>Từ chối</button>` : ''}
          ${canCancelSettlement(pend) && !canConfirmSettlement(pend) ? `<button class="btn sm" type="button" ${A('rejectSettlement', pend.id, true)}>Hủy yêu cầu</button>` : ''}
        </span></div></div>`;
      if (rem && canMarkPaid(t)) return `<div class="u-flex-wrap-g8-mt12">
        <button class="btn primary sm" type="button" ${A('markPaid', t.id)}>Trả hết ${vnd(rem)}</button>
        <button class="btn sm" type="button" ${A('openPartial', t.id)}>Trả một phần</button>
        <button class="btn sm" type="button" ${A('copyTransferNote', t.title, rem)}>Sao chép nội dung CK</button></div>`;
      return '';
    })()}
  </div>

  ${(() => {
    const hist = Data.settlements
      .filter(s => !s._invalid && s.transaction_id === t.id)
      .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
    if (!hist.length) return '';
    return `<section class="section panel"><h3>Dòng thời gian thanh toán (${hist.length})</h3><div class="body"><div class="timeline-list">
      ${hist.map(s => {
        const st = settlementStatus(s);
        const stVi = st === 'CONFIRMED' ? 'Đã xác nhận' : (st === 'REJECTED' ? 'Đã từ chối' : 'Đang chờ');
        return `<div class="kv"><span>${esc(nameOf(s.from_user))} → ${esc(nameOf(s.to_user))} · <b class="num">${vnd(s.amount)}</b></span>
          <span class="meta">${fmtDT(s.created_at)} · <span class="tag">${stVi}</span></span></div>`;
      }).join('')}
    </div></div></section>`;
  })()}

  ${t.note ? `<section class="section panel"><h3>Ghi chú</h3><div class="body">${esc(t.note)}</div></section>` : ''}`;
}

// [F-10] Báo sai / gỡ báo sai giao dịch (không làm đổi số dư)
function openDisputeModal(id){
  const t = Data.txns.find(x => x.id === id); if (!t) return;
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Báo sai giao dịch</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <p class="u-c-muted-mt0">Gắn nhãn “Đang tranh chấp” cho khoản <b>${esc(t.title)}</b> (${vnd(t.amount)}) để người tạo kiểm tra lại.</p>
    <div class="field"><label for="dp_note">Lý do cần xem lại</label>
      <input class="input" id="dp_note" maxlength="200" placeholder="Ví dụ: Số tiền thực tế là 150.000 ₫" data-on-enter="submitDispute" data-args="${esc(JSON.stringify([id]))}"></div>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('submitDispute', id)}>Gửi báo sai</button></footer>`);
}
async function submitDispute(id, _ctx){
  return once('dispute:' + id, async () => {
    const t = Data.txns.find(x => x.id === id); if (!t) return;
    const note = V.text(el('dp_note') ? el('dp_note').value : '', { max:200 });
    await Store.update('txns/' + id, {
      disputed_by: me.username,
      disputed_at: now(),
      dispute_note: note
    });
    await log('EDIT', 'transaction', id, { title: 'Báo sai: ' + t.title });
    closeModal();
    toast('Đã gắn nhãn tranh chấp cho giao dịch');
  }, _ctx && _ctx.node);
}
async function clearDispute(id, _ctx){
  return once('clearDispute:' + id, async () => {
    const t = Data.txns.find(x => x.id === id); if (!t) return;
    await Store.update('txns/' + id, {
      disputed_by: null,
      disputed_at: null,
      dispute_note: null
    });
    await log('EDIT', 'transaction', id, { title: 'Gỡ báo sai: ' + t.title });
    toast('Đã gỡ nhãn tranh chấp');
  }, _ctx && _ctx.node);
}

/* ---- create / edit [D-01, D-02, D-03, T-01, T-03, S-02] ---- */
function vNew(){
  const t = route.param ? Data.txns.find(x => x.id === route.param) : null;
  if (route.param && !t) return `<div class="panel"><div class="empty"><b>Không tìm thấy giao dịch</b></div></div>`;
  if (t && !canEdit(t)) return `<div class="panel"><div class="empty"><b>Bạn không được sửa giao dịch này</b>
    Chỉ người tạo hoặc quản trị viên mới sửa được.</div></div>`;
  if (t && !isAdmin() && pairIdOf(t) !== currentPairId())
    return `<div class="panel"><div class="empty"><b>Giao dịch này không thuộc sổ đang mở</b></div></div>`;
  if (!t && !peer) return noPeerView('Giao dịch mới');
  if (!t && !isActiveFriend(peer)) return `<div class="panel"><div class="empty"><b>Đã hủy kết bạn với ${esc(nameOf(peer))}</b>
    Không thể tạo giao dịch mới với người đã hủy kết bạn. Vẫn xem lại được lịch sử ở trang Giao dịch.</div></div>`;
  const pid = t ? pairIdOf(t) : currentPairId();
  const [pa, pb] = Pair.members(pid);
  const lockPayer = !!(t && ((t.repaid || 0) > 0 || hasConfirmedSettlementFor(t) || pendingOutgoingFor(t)));
  const maxDate = new Date(); maxDate.setDate(maxDate.getDate() + 366);
  return `
  <div class="page-head"><div>
    <h2>${t ? 'Sửa giao dịch' : 'Giao dịch mới'}</h2>
    <p>Nhập số tiền, chọn người đã trả — phần chia được tính ngay bên dưới.</p></div></div>
  <div class="split u-items-start">
    <div class="panel"><div class="body">
      <input type="hidden" id="f_pair" value="${esc(pid)}">
      <div class="field"><label for="f_title">Nội dung</label>
        <input class="input" id="f_title" maxlength="80" placeholder="Ăn tối, Trà sữa, Grab…" value="${esc(t ? t.title : '')}" data-on-enter="submitTxn" data-args="${esc(JSON.stringify([t ? t.id : null]))}"></div>
      <div class="field"><label>Danh mục <span class="auto-cat-tag" id="f_cat_autotag"></span></label>
        ${renderCatPicker('f_cat', t ? t.category : 'Food', !!t)}
      </div>
      <div class="two">
        <div class="field"><label for="f_amount">Số tiền (VND)</label>
          <input class="input num" id="f_amount" inputmode="numeric" placeholder="200.000" value="${t ? fmtInputNum(t.amount) : ''}" data-on-enter="submitTxn" data-args="${esc(JSON.stringify([t ? t.id : null]))}"></div>
        <div class="field"><label for="f_paid">Ai đã trả</label>
          <select class="input" id="f_paid" ${lockPayer ? 'disabled' : ''}>${[pa, pb].map(u =>
            `<option value="${esc(u)}" ${(t ? t.paid_by : me.username) === u ? 'selected' : ''}>${esc(nameOf(u))}</option>`).join('')}</select>
          ${lockPayer ? `<div class="meta u-mt-4">Đã có lịch sử thanh toán nên không thể đổi người ứng tiền.</div>` : ''}</div>
      </div>
      <div class="field"><label for="f_date">Ngày</label>
        <input class="input" id="f_date" type="date" min="2000-01-01" max="${localISODate(maxDate)}" value="${esc(t ? t.date : localISODate())}" data-on-enter="submitTxn" data-args="${esc(JSON.stringify([t ? t.id : null]))}"></div>
      <div class="field"><label for="f_note">Ghi chú (tùy chọn · Ctrl+Enter để lưu)</label>
        <textarea class="input" id="f_note" rows="2" maxlength="500" placeholder="Mua đồ ăn sau khi học" data-txn-id="${esc(t ? t.id : '')}">${esc(t ? t.note || '' : '')}</textarea></div>
      <div id="f_err"></div>
      <div class="u-flex-g8">
        <button class="btn primary" type="button" ${A('submitTxn', t ? t.id : null)}>${svgIc('ic-check', 15)}${t ? 'Lưu thay đổi' : 'Thêm giao dịch'}</button>
        <a class="btn" href="#/${t ? 'transactions/' + encodeURIComponent(t.id) : 'transactions'}">Hủy</a>
      </div>
    </div></div>
    <div class="panel"><h3>Xem trước</h3><div class="body"><div id="preview"></div></div></div>
  </div>`;
}
function bindForm(){
  ['f_amount','f_paid'].forEach(id => {
    const n = el(id);
    if (n) n.addEventListener('input', drawPreview);
  });
  const p = el('f_paid');
  if (p) p.addEventListener('change', drawPreview);
  drawPreview();
}
function drawPreview(){
  const amtEl = el('f_amount'), paidEl = el('f_paid'), pairEl = el('f_pair'), box = el('preview');
  if (!amtEl || !paidEl || !pairEl || !box) return;
  const check = V.money(amtEl.value);
  const amt = check.ok ? check.value : 0;
  const paid = paidEl.value;
  const pid = pairEl.value;
  if (!amt){
    box.innerHTML = `<div class="preview"><div class="row"><span>${check.error && amtEl.value.trim() ? esc(check.error) : 'Nhập số tiền để xem phần chia'}</span></div></div>`;
    return;
  }
  const s = split(amt, paid, pid);
  const [pa, pb] = Pair.members(pid);
  const viewer = (me && (me.username === pa || me.username === pb)) ? me.username : pa;
  const partner = otherOf(viewer, pid);
  const mine = s[viewer] || 0, theirs = s[partner] || 0;
  const iPaid = paid === viewer;
  const line = iPaid ? `${nameOf(partner)} sẽ nợ ${nameOf(viewer)}` : `${nameOf(viewer)} sẽ nợ ${nameOf(paid)}`;
  const amtOwed = iPaid ? theirs : mine;
  box.innerHTML = `<div class="preview">
    <div class="row"><span>Tổng</span><b>${vnd(amt)}</b></div>
    <div class="row"><span>Phần của ${esc(nameOf(viewer))}</span><b>${vnd(mine)}</b></div>
    <div class="row"><span>Phần của ${esc(nameOf(partner))}</span><b>${vnd(theirs)}</b></div>
    <div class="row"><span>Người ứng tiền</span><b>${esc(nameOf(paid))}</b></div>
    <div class="out"><div class="row"><span>${esc(line)}</span>
      <b class="u-c-${iPaid ? 'credit' : 'debit'}">${(iPaid ? '+' : '−') + vnd(amtOwed)}</b></div></div>
  </div>`;
}

// [D-01, D-02, D-03, C-01, C-02, S-09] Lưu giao dịch mới hoặc sửa giao dịch bằng transaction an toàn
async function submitTxn(id, _ctx){
  return once('submitTxn:' + (id || 'new'), async () => {
    const title = V.text(el('f_title') ? el('f_title').value : '', { max:80 });
    const moneyRes = V.money(el('f_amount') ? el('f_amount').value : '');
    const rawDate = (el('f_date') && el('f_date').value) ? el('f_date').value : localISODate();
    const dateRes = V.date(rawDate);
    const cat = (el('f_cat') && V.enum(el('f_cat').value, CATEGORIES)) ? el('f_cat').value : 'Other';
    const note = V.text(el('f_note') ? el('f_note').value : '', { max:500, multiline:true });

    const existing = id ? Data.txns.find(x => x.id === id) : null;
    if (id && (!existing || !canEdit(existing))) return toast('Bạn không có quyền sửa giao dịch này');

    // [D-03] Khi tạo mới luôn lấy currentPairId() và bắt buộc bạn bè đang hoạt động; khi sửa lấy từ bản ghi gốc
    const pid = existing ? pairIdOf(existing) : currentPairId();
    if (!existing && (!peer || !isActiveFriend(peer) || !pid)){
      return toast('Chỉ tạo được giao dịch trong sổ chung với bạn bè đang hoạt động');
    }
    const [pa, pb] = Pair.members(pid);
    const paid_by = el('f_paid') ? el('f_paid').value : me.username;

    const errs = [];
    if (!title) errs.push('Cần nhập nội dung giao dịch.');
    if (!moneyRes.ok) errs.push(moneyRes.error + '.');
    if (!dateRes.ok) errs.push(dateRes.error + '.');
    if (paid_by !== pa && paid_by !== pb) errs.push('Người trả không thuộc sổ chung này.');
    if (errs.length){
      if (el('f_err')) el('f_err').innerHTML = `<div class="err">${esc(errs.join(' '))}</div>`;
      return;
    }
    const amount = moneyRes.value;
    const date = dateRes.value;

    if (id){
      if (pendingOutgoingFor(existing)){
        if (el('f_err')) el('f_err').innerHTML = `<div class="err">Giao dịch đang có yêu cầu thanh toán chờ xác nhận. Hãy xác nhận hoặc hủy yêu cầu trước khi sửa.</div>`;
        return;
      }
      let abortReason = '';
      const txRes = await Store.tx('txns/' + id, cur => {
        if (cur === null) return null;
        const curRepaid = Number(cur.repaid || 0);
        const hasHistory = curRepaid > 0 || hasConfirmedSettlementFor(existing) || (cur.applied_settlements && Object.keys(cur.applied_settlements).length > 0);
        if (cur.pending_sid){
          abortReason = 'Giao dịch đang có yêu cầu chờ xác nhận, không thể sửa lúc này.';
          return undefined;
        }
        if (hasHistory && paid_by !== cur.paid_by){
          abortReason = 'Không thể đổi người ứng tiền sau khi đã có lịch sử thanh toán.';
          return undefined;
        }
        const finalPaidBy = hasHistory ? cur.paid_by : paid_by;
        const newOwed = split(amount, finalPaidBy, cur.pair_id || pid)[otherOf(finalPaidBy, cur.pair_id || pid)];
        if (newOwed < curRepaid){
          abortReason = `Phần nợ mới (${vnd(newOwed)}) nhỏ hơn số tiền đã trả (${vnd(curRepaid)}). Vui lòng nhập số tiền lớn hơn.`;
          return undefined;
        }
        const ts = now();
        return {
          ...cur,
          title,
          category: cat,
          amount,
          paid_by: finalPaidBy,
          date,
          note,
          updated_at: ts,
          edited_at: ts,
          edited_by: me.username
        };
      });
      if (!txRes.committed){
        const msg = abortReason || 'Không thể lưu thay đổi do dữ liệu vừa thay đổi.';
        if (el('f_err')) el('f_err').innerHTML = `<div class="err">${esc(msg)}</div>`;
        else toast(msg);
        return;
      }
      const meta = { title, from: existing.amount, to: amount };
      if (isAdmin() && existing.created_by !== me.username){
        meta.acted_as_admin = true;
        meta.on_behalf_of = existing.created_by;
      }
      await log('EDIT', 'transaction', id, meta);
      _formDirty = false;
      toast('Đã lưu thay đổi');
      go('transactions/' + id);
    } else {
      const nid = rid();
      const ts = now();
      await Store.set('txns', nid, {
        title,
        category: cat,
        amount,
        paid_by,
        pair_id: pid,
        created_by: me.username,
        date,
        note,
        repaid: 0,
        created_at: ts,
        updated_at: ts
      });
      await log('CREATE', 'transaction', nid, { title, amount });
      _formDirty = false;
      toast('Đã thêm giao dịch');
      go('transactions/' + nid);
    }
  }, _ctx && _ctx.node);
}

/* ---- quick add [D-01, D-03, A-03, S-02] ---- */
function openQuickAdd(){
  if (!peer) return toast('Kết bạn để bắt đầu ghi chi tiêu chung');
  if (!isActiveFriend(peer)) return toast(`Đã hủy kết bạn với ${nameOf(peer)}, không thể ghi giao dịch mới`);
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">${svgIc('ic-bolt', 16)} Ghi nhanh</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <div class="field"><label for="q_title">Chi gì?</label>
      <input class="input" id="q_title" maxlength="80" placeholder="Ăn sáng, Trà sữa, Grab…" data-on-enter="quickSubmit"></div>
    <div class="field"><label>Danh mục <span class="auto-cat-tag" id="q_cat_autotag"></span></label>
      ${renderCatPicker('q_cat', 'Food', false)}
    </div>
    <div class="two">
      <div class="field"><label for="q_amount">Bao nhiêu?</label>
        <input class="input num" id="q_amount" inputmode="numeric" placeholder="50.000" data-on-enter="quickSubmit"></div>
      <div class="field"><label for="q_paid">Ai trả?</label>
        <select class="input" id="q_paid">${[me.username, peer].map(u =>
          `<option value="${esc(u)}" ${me.username === u ? 'selected' : ''}>${esc(nameOf(u))}</option>`).join('')}</select></div>
    </div>
    <div id="q_prev"></div><div id="q_err"></div>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('quickSubmit')}>${svgIc('ic-check', 15)}Thêm giao dịch</button></footer>`);
  const upd = () => {
    const mRes = V.money(el('q_amount') ? el('q_amount').value : '');
    const a = mRes.ok ? mRes.value : 0;
    const p = el('q_paid') ? el('q_paid').value : me.username;
    const pid = currentPairId();
    if (el('q_prev')){
      el('q_prev').innerHTML = a && pid ? `<div class="preview"><div class="row"><span>Mỗi người</span>
        <b>${vnd(split(a, p, pid)[me.username])}</b></div><div class="row"><span>${
        p === me.username ? esc(nameOf(other(me.username))) + ' nợ bạn' : 'Bạn nợ ' + esc(nameOf(p))}</span>
        <b>${vnd(split(a, p, pid)[other(p)])}</b></div></div>` : '';
    }
  };
  if (el('q_amount')) el('q_amount').addEventListener('input', upd);
  if (el('q_paid')) el('q_paid').addEventListener('change', upd);
  if (el('q_title')) el('q_title').focus();
}

async function quickSubmit(_arg, _ctx){
  return once('quickSubmit', async () => {
    if (!peer || !isActiveFriend(peer)) return toast('Bạn bè không còn hoạt động, không thể ghi giao dịch mới');
    const title = V.text(el('q_title') ? el('q_title').value : '', { max:80 });
    const moneyRes = V.money(el('q_amount') ? el('q_amount').value : '');
    const paid_by = el('q_paid') ? el('q_paid').value : '';
    const cat = (el('q_cat') && V.enum(el('q_cat').value, CATEGORIES)) ? el('q_cat').value : (guessCategoryFromTitle(title) || 'Other');
    if (!title || !moneyRes.ok || (paid_by !== me.username && paid_by !== peer)){
      const msg = !title ? 'Cần nhập nội dung.' : (!moneyRes.ok ? moneyRes.error : 'Người trả không hợp lệ.');
      if (el('q_err')) el('q_err').innerHTML = `<div class="err">${esc(msg)}</div>`;
      return;
    }
    const amount = moneyRes.value;
    const pid = currentPairId();
    const nid = rid();
    const ts = now();
    await Store.set('txns', nid, {
      title, category:cat, amount, paid_by, pair_id:pid,
      created_by:me.username, date:localISODate(), note:'', repaid:0, created_at:ts, updated_at:ts
    });
    await log('CREATE', 'transaction', nid, { title, amount });
    closeModal();
    toast(`Đã thêm · ${vnd(split(amount, paid_by, pid)[other(paid_by)])} còn nợ`);
  }, _ctx && _ctx.node);
}

/* ---- pay / settle [D-04, D-11, C-03, S-09] ---- */
// [C-03] Cấp phát khoá mềm pending_sid bằng transaction trên txns/{id} trước khi tạo settlement
async function payTxn(t, amount, note){
  if (!t || !t.id) return 0;
  if (pendingOutgoingFor(t)){
    toast('Khoản này đang có yêu cầu chờ xác nhận, đợi hoặc hủy yêu cầu cũ trước đã');
    return 0;
  }
  const sid = rid();
  let pay = 0;
  let conflict = false;
  const lockRes = await Store.tx('txns/' + t.id, cur => {
    if (cur === null) return null;
    if (cur.pending_sid){
      conflict = true;
      return undefined;
    }
    const curPid = cur.pair_id || 'duy_nguyen';
    const curOwed = split(cur.amount, cur.paid_by, curPid)[otherOf(cur.paid_by, curPid)];
    const curRem = Math.max(0, curOwed - (Number(cur.repaid) || 0));
    pay = Math.min(Math.trunc(amount), curRem);
    if (pay <= 0) return undefined;
    return { ...cur, pending_sid: sid };
  });
  if (!lockRes.committed || pay <= 0){
    if (conflict) toast('Khoản này đang có yêu cầu chờ xác nhận, đợi hoặc hủy yêu cầu cũ trước đã');
    return 0;
  }
  const pid = pairIdOf(t);
  try {
    await Store.set('settlements', sid, {
      from_user: otherOf(t.paid_by, pid),
      to_user: t.paid_by,
      pair_id: pid,
      amount: pay,
      transaction_id: t.id,
      note: V.text(note || '', { max:200 }),
      created_at: now(),
      created_by: me.username,
      status: 'PENDING'
    });
  } catch (e){
    // Hoàn lại khoá mềm nếu ghi settlement lỗi
    await Store.update('txns/' + t.id, { pending_sid: null }).catch(() => {});
    throw e;
  }
  return pay;
}

async function markPaid(id, _ctx){
  return once('markPaid:' + id, async () => {
    const t = Data.txns.find(x => x.id === id);
    if (!t || !canMarkPaid(t)) return toast('Bạn không có quyền xác nhận khoản này');
    const paid = await payTxn(t, remainOf(t), 'Trả đủ');
    if (!paid) return;
    const debtor = otherOf(t.paid_by, pairIdOf(t));
    const meta = { title: t.title, amount: paid };
    if (isAdmin() && me.username !== debtor){
      meta.acted_as_admin = true;
      meta.on_behalf_of = debtor;
    }
    await log('MARK_PAID', 'transaction', id, meta);
    toast(`Đã gửi yêu cầu · chờ ${nameOf(t.paid_by)} xác nhận ${vnd(paid)}`);
  }, _ctx && _ctx.node);
}

// [D-04, C-01, S-09, B2] Xác nhận thanh toán nguyên tử đa nhánh (CAS claim + Store.multi commit)
async function confirmSettlement(id, _ctx){
  return once('confirmSettlement:' + id, async () => {
    const s = Data.settlements.find(x => x.id === id);
    if (!s || !canConfirmSettlement(s)) return toast('Bạn không có quyền xác nhận khoản này');
    const tid = s.transaction_id;
    if (!tid) return toast('Yêu cầu thanh toán không hợp lệ');

    const claimToken = rid();
    const claimNow = Date.now();
    let errReason = '';
    let txnTitle = '';
    let alreadyApplied = false;
    let targetRepaid = 0;
    let clearPendingSid = false;

    // Pha 1: Khóa cạnh tranh (CAS non-financial lock) trên txns/{tid} — KHÔNG sửa repaid hay applied_settlements
    const txClaim = await Store.tx('txns/' + tid, cur => {
      if (cur === null) return null;
      errReason = '';
      alreadyApplied = false;
      clearPendingSid = false;
      txnTitle = cur.title || '';
      const applied = (cur.applied_settlements && typeof cur.applied_settlements === 'object')
        ? cur.applied_settlements : {};
      if (applied[id]){
        alreadyApplied = true;
        targetRepaid = Number(cur.repaid || 0);
        clearPendingSid = (cur.pending_sid === id);
        return cur;
      }
      if (cur.confirming_lock && cur.confirming_lock.sid === id && cur.confirming_lock.token !== claimToken
          && (claimNow - Number(cur.confirming_lock.at || 0)) < 20000){
        errReason = 'Khoản thanh toán đang được xác nhận ở phiên khác, vui lòng thử lại sau giây lát.';
        return undefined;
      }
      const curPid = cur.pair_id || 'duy_nguyen';
      const owed = split(cur.amount, cur.paid_by, curPid)[otherOf(cur.paid_by, curPid)];
      const curRepaid = Number(cur.repaid || 0);
      if (curRepaid + s.amount > owed){
        errReason = 'Số tiền vượt phần còn nợ của giao dịch, hãy từ chối yêu cầu này và tạo lại.';
        return undefined;
      }
      targetRepaid = curRepaid + s.amount;
      clearPendingSid = (cur.pending_sid === id);
      return {
        ...cur,
        confirming_lock: { sid: id, token: claimToken, by: me.username, at: claimNow }
      };
    });

    if (!txClaim.exists){
      return toast('Giao dịch gốc đã bị xóa, không thể xác nhận. Bạn có thể từ chối/hủy yêu cầu này.');
    }
    if (!txClaim.committed){
      return toast(errReason || 'Không thể xác nhận khoản thanh toán lúc này.');
    }

    const sSnap = await Store.get('settlements/' + id);
    if (!sSnap.exists || (!alreadyApplied && (sSnap.data.status || 'CONFIRMED') !== 'PENDING')){
      await Store.update('txns/' + tid, { confirming_lock: null }).catch(() => {});
      return toast('Yêu cầu thanh toán này đã được xử lý trước đó.');
    }

    // Pha 2: Chốt nguyên tử CẢ txns/{tid} LẪN settlements/{id} trong 1 Store.multi() duy nhất
    const ts = now();
    const commitMap = {
      [`txns/${tid}/confirming_lock`]: null,
      [`txns/${tid}/updated_at`]: ts,
      [`settlements/${id}/status`]: 'CONFIRMED',
      [`settlements/${id}/confirmed_by`]: me.username,
      [`settlements/${id}/confirmed_at`]: ts
    };
    if (!alreadyApplied){
      commitMap[`txns/${tid}/repaid`] = targetRepaid;
      commitMap[`txns/${tid}/applied_settlements/${id}`] = true;
    }
    if (clearPendingSid){
      commitMap[`txns/${tid}/pending_sid`] = null;
    }

    try {
      await Store.multi(commitMap);
    } catch (err){
      await Store.update('txns/' + tid, { confirming_lock: null }).catch(() => {});
      throw err;
    }

    const meta = { title: txnTitle, amount: s.amount };
    if (isAdmin() && s.to_user !== me.username){
      meta.acted_as_admin = true;
      meta.on_behalf_of = s.to_user;
    }
    await log('SETTLEMENT', 'settlement', id, meta);
    toast(`Đã xác nhận nhận ${vnd(s.amount)}`);
  }, _ctx && _ctx.node);
}

// [B2 Self-Healer] Tự đồng bộ nếu phát hiện dữ liệu legacy bị kẹt trạng thái PENDING dù đã có applied_settlements
async function reconcileHalfConfirmedSettlements(){
  if (!me || !Data.settlements.length) return 0;
  const ts = now();
  const map = {};
  let healed = 0;
  for (const s of Data.settlements){
    if (!s || s._invalid || settlementStatus(s) !== 'PENDING') continue;
    if (!canConfirmSettlement(s)) continue;
    const t = Idx.txnById && Idx.txnById[s.transaction_id];
    if (t && t.applied_settlements && t.applied_settlements[s.id]){
      map[`settlements/${s.id}/status`] = 'CONFIRMED';
      map[`settlements/${s.id}/confirmed_by`] = me.username;
      map[`settlements/${s.id}/confirmed_at`] = ts;
      if (t.pending_sid === s.id) map[`txns/${t.id}/pending_sid`] = null;
      healed++;
    }
  }
  if (healed > 0) await Store.multi(map);
  return healed;
}

// [D-04, C-03, S-09] Từ chối hoặc hủy yêu cầu thanh toán (chặn nếu đã có dấu applied)
async function rejectSettlement(id, byRequester, _ctx){
  return once('rejectSettlement:' + id, async () => {
    const s = Data.settlements.find(x => x.id === id);
    if (!s) return;
    if (byRequester ? !canCancelSettlement(s) : !canConfirmSettlement(s)){
      return toast('Bạn không có quyền thao tác khoản này');
    }
    const t = Data.txns.find(x => x.id === s.transaction_id);
    if (t && t.applied_settlements && t.applied_settlements[id]){
      // Nếu bước 1 đã cộng tiền vào giao dịch rồi thì chỉ cho phép hoàn tất xác nhận
      return confirmSettlement(id, _ctx);
    }

    const ts = now();
    const res = await Store.tx('settlements/' + id, cur => {
      if (cur === null) return null;
      if ((cur.status || 'CONFIRMED') !== 'PENDING') return undefined;
      return {
        ...cur,
        status: 'REJECTED',
        confirmed_by: me.username,
        confirmed_at: ts
      };
    });
    if (!res.committed) return toast('Yêu cầu này đã được xử lý trước đó');

    // Giải phóng khoá mềm pending_sid trên giao dịch gốc nếu đang giữ
    if (s.transaction_id){
      await Store.tx('txns/' + s.transaction_id, cur => {
        if (cur === null) return null;
        if (cur.pending_sid !== id) return cur;
        const next = { ...cur };
        delete next.pending_sid;
        return next;
      }).catch(() => {});
    }

    const meta = {
      title: byRequester ? 'Hủy yêu cầu thanh toán' : 'Từ chối xác nhận',
      amount: s.amount
    };
    const expectedActor = byRequester ? s.from_user : s.to_user;
    if (isAdmin() && me.username !== expectedActor){
      meta.acted_as_admin = true;
      meta.on_behalf_of = expectedActor;
    }
    await log('EDIT', 'settlement', id, meta);
    toast(byRequester ? 'Đã hủy yêu cầu thanh toán' : 'Đã từ chối xác nhận');
  }, _ctx && _ctx.node);
}

function openPartial(id){
  const t = Data.txns.find(x => x.id === id);
  if (!t || !canMarkPaid(t)) return toast('Bạn không có quyền thao tác khoản này');
  if (pendingOutgoingFor(t)) return toast('Khoản này đang có yêu cầu chờ xác nhận');
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Trả một phần</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body"><p class="u-c-muted-mt0">Còn lại ${vnd(remainOf(t))} cho “${esc(t.title)}”.</p>
  <div class="field"><label for="pp">Số tiền trả</label>
    <input class="input num" id="pp" inputmode="numeric" data-max-amt="${remainOf(t)}" value="${fmtInputNum(remainOf(t))}" data-on-enter="doPartial" data-args="${esc(JSON.stringify([id]))}"></div>
  <div id="pp_err"></div></div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('doPartial', id)}>Ghi nhận</button></footer>`);
}
async function doPartial(id, _ctx){
  return once('doPartial:' + id, async () => {
    const t = Data.txns.find(x => x.id === id);
    if (!t || !canMarkPaid(t)) return toast('Không có quyền');
    const mRes = V.money(el('pp') ? el('pp').value : '');
    if (!mRes.ok){
      if (el('pp_err')) el('pp_err').innerHTML = `<div class="err">${esc(mRes.error)}</div>`;
      else toast(mRes.error);
      return;
    }
    const paid = await payTxn(t, mRes.value, 'Trả một phần');
    if (!paid){ closeModal(); return; }
    const debtor = otherOf(t.paid_by, pairIdOf(t));
    const meta = { title: t.title, amount: paid };
    if (isAdmin() && me.username !== debtor){
      meta.acted_as_admin = true;
      meta.on_behalf_of = debtor;
    }
    await log('MARK_PAID', 'transaction', id, meta);
    closeModal();
    toast(`Đã gửi yêu cầu · chờ ${nameOf(t.paid_by)} xác nhận ${vnd(paid)}`);
  }, _ctx && _ctx.node);
}

function vSettlements(){
  if (!peer) return noPeerView('Cân nợ');
  const b = balanceText();
  const open = sortedMyTxns().filter(t => remainOf(t) > 0);
  const pid = currentPairId();
  const incoming = Data.settlements.filter(s => !s._invalid && pairIdOf(s) === pid && settlementStatus(s) === 'PENDING' && s.to_user === me.username);
  const outgoing = Data.settlements.filter(s => !s._invalid && pairIdOf(s) === pid && settlementStatus(s) === 'PENDING' && s.from_user === me.username);
  const canSettleNow = b.amount > 0 && (isAdmin() || b.debtor === me.username);
  return `
  <div class="page-head"><div><h2>Cân nợ</h2>
    <p>Trả một lần cho toàn bộ số dư giữa bạn và ${esc(nameOf(peer))}.</p></div></div>
  ${peerBar()}
  ${incoming.length ? `<section class="section panel"><h3>Chờ bạn xác nhận (${incoming.length})</h3><div class="body">
    ${incoming.map(s => {
      const t = (Idx.txnById && Idx.txnById[s.transaction_id]) || Data.txns.find(x => x.id === s.transaction_id);
      return `<div class="kv"><span>${esc(nameOf(s.from_user))} báo đã trả ${vnd(s.amount)}${t ? ` · “${esc(t.title)}”` : ' · (Giao dịch đã xóa)'}</span>
      <span class="u-flex-wrap-g6">
        ${t ? `<button class="btn sm primary" type="button" ${A('confirmSettlement', s.id)}>Xác nhận nhận</button>` : ''}
        <button class="btn sm" type="button" ${A('rejectSettlement', s.id, false)}>Từ chối</button></span></div>`;
    }).join('')}
  </div></section>` : ''}
  ${outgoing.length ? `<section class="section panel"><h3>Đang chờ xác nhận (${outgoing.length})</h3><div class="body">
    ${outgoing.map(s => {
      const t = (Idx.txnById && Idx.txnById[s.transaction_id]) || Data.txns.find(x => x.id === s.transaction_id);
      return `<div class="kv"><span>Chờ ${esc(nameOf(s.to_user))} xác nhận ${vnd(s.amount)}${t ? ` · “${esc(t.title)}”` : ' · (Giao dịch đã xóa)'}</span>
      <button class="btn sm" type="button" ${A('rejectSettlement', s.id, true)}>Hủy yêu cầu</button></div>`;
    }).join('')}
  </div></section>` : ''}
  <section class="hero ${b.amount ? (b.debtor === me.username ? 'tone-debit' : 'tone-credit') : 'tone-even'}">
    <div>${pairBridgeHTML(b)}</div>
    <p class="who-line">${esc(nameOf(me.username))} ↔ ${esc(nameOf(peer))}</p>
    <p class="amount ${b.amount ? (b.debtor === me.username ? 'debit' : 'credit') : ''}">${
      b.amount ? (b.debtor === me.username ? '−' : '+') + vnd(b.amount) : vnd(0)}</p>
    <p class="sub">${b.amount ? esc(b.text) : (open.length ? 'Số dư ròng đã cân bằng (còn các khoản ngược chiều nhau bên dưới).' : 'Không ai nợ ai. Ghi thêm giao dịch khi có khoản chi mới.')}</p>
    <div class="hero-actions">
      ${canSettleNow ? `<button class="btn primary" type="button" ${A('openSettle')}>${svgIc('ic-check', 15)}Thanh toán ${vnd(b.amount)}</button>` : ''}
      ${b.amount > 0 ? `<button class="btn" type="button" ${A('copyTransferNote', 'Can no ' + nameOf(b.creditor), b.amount)}>Sao chép nội dung CK</button>` : ''}
      <a class="btn" href="#/history">${svgIc('ic-clock', 15)}Lịch sử trả</a>
      <button class="btn" type="button" ${A('openStatementModal', 'BANK_LEDGER')}>${svgIc('ic-file-sheet', 15)}Sao kê CSV</button>
    </div>
  </section>
  <section class="section panel"><h3>Các khoản còn dang dở (${open.length})</h3>
  ${open.length ? `<div class="tbl-wrap">${txnTable(open)}</div>`
    : `<div class="empty"><div class="empty-ic">${svgIc('ic-scale', 18)}</div><b>Sạch nợ</b>Tất cả giao dịch đã được hoàn tất.</div>`}</section>`;
}

function openSettle(){
  const b = balanceText();
  if (!b.amount) return;
  if (!isAdmin() && b.debtor !== me.username) return toast('Chỉ người đang nợ mới tạo được yêu cầu thanh toán');
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Xác nhận thanh toán</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <div class="verdict u-m-0">
      <div class="l">${esc(nameOf(b.debtor))} → ${esc(nameOf(b.creditor))}</div>
      <div class="a">${vnd(b.amount)}</div>
      <div class="l u-mt-8">Số tiền sẽ được phân bổ vào các giao dịch còn nợ (khoản cũ trước) trong một thao tác nguyên tử.</div>
    </div>
    <div class="field u-mt-14"><label for="s_amt">Số tiền thanh toán</label>
      <input class="input num" id="s_amt" inputmode="numeric" data-max-amt="${b.amount}" value="${fmtInputNum(b.amount)}" data-on-enter="doSettle"></div>
    <div id="s_err"></div>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('doSettle')}>Xác nhận</button></footer>`);
}

// [D-11, A-05] Hàm thuần tính kế hoạch phân bổ tiền cân nợ (dễ kiểm thử độc lập)
function planSettle(txnsList, debtor, maxAmount){
  const targets = (txnsList || [])
    .filter(t => !t._invalid && remainOf(t) > 0 && otherOf(t.paid_by, pairIdOf(t)) === debtor)
    .sort((x, y) => (x.date || '').localeCompare(y.date || '')
      || (x.created_at || '').localeCompare(y.created_at || '')
      || String(x.id || '').localeCompare(String(y.id || '')));
  let left = Math.max(0, Math.trunc(maxAmount));
  const allocations = [];
  const blocked = [];
  for (const t of targets){
    if (left <= 0) break;
    if (pendingOutgoingFor(t)){
      blocked.push(t);
      continue;
    }
    const pay = Math.min(left, remainOf(t));
    if (pay > 0){
      allocations.push({ txn: t, amount: pay });
      left -= pay;
    }
  }
  return { allocations, totalAllocated: maxAmount - left, blocked };
}

// [D-11] Ghi tất cả settlement cân nợ + khoá mềm pending_sid bằng MỘT lệnh Store.multi() nguyên tử
async function doSettle(_arg, _ctx){
  return once('doSettle', async () => {
    const b = balanceText();
    if (!b.amount) return;
    if (!isAdmin() && b.debtor !== me.username) return toast('Chỉ người đang nợ mới xác nhận trả');
    const mRes = V.money(el('s_amt') ? el('s_amt').value : '');
    if (!mRes.ok){
      if (el('s_err')) el('s_err').innerHTML = `<div class="err">${esc(mRes.error)}</div>`;
      return;
    }
    const amt = Math.min(mRes.value, b.amount);
    const plan = planSettle(myTxns(), b.debtor, amt);
    if (plan.blocked.length){
      const msg = `Có ${plan.blocked.length} giao dịch đang chờ xác nhận trước đó. Hãy hoàn tất hoặc hủy yêu cầu cũ trước khi cân nợ.`;
      if (el('s_err')) el('s_err').innerHTML = `<div class="err">${esc(msg)}</div>`;
      else toast(msg);
      return;
    }
    if (!plan.allocations.length){
      closeModal();
      return toast('Không có khoản nào phù hợp để gửi yêu cầu');
    }
    const ts = now();
    const map = {};
    for (const item of plan.allocations){
      const t = item.txn;
      const pid = pairIdOf(t);
      const sid = rid();
      map[`txns/${t.id}/pending_sid`] = sid;
      map[`settlements/${sid}`] = {
        from_user: otherOf(t.paid_by, pid),
        to_user: t.paid_by,
        pair_id: pid,
        amount: item.amount,
        transaction_id: t.id,
        note: 'Cân nợ',
        created_at: ts,
        created_by: me.username,
        status: 'PENDING'
      };
    }
    await Store.multi(map);
    const meta = { from: b.debtor, to: b.creditor, amount: plan.totalAllocated };
    if (isAdmin() && me.username !== b.debtor){
      meta.acted_as_admin = true;
      meta.on_behalf_of = b.debtor;
    }
    await log('SETTLEMENT', 'settlement', rid(), meta);
    closeModal();
    toast(`Đã gửi yêu cầu cân nợ ${vnd(plan.totalAllocated)} · chờ ${nameOf(b.creditor)} xác nhận`);
  }, _ctx && _ctx.node);
}

/* ---- history [T-02, D-05, U-06] ---- */
const SETTLE_STATUS_VI = {CONFIRMED:'Đã xác nhận', PENDING:'Chờ xác nhận', REJECTED:'Đã từ chối/hủy'};
function setHistoryMonth(m){
  uiFilter.month = m || 'ALL';
  scheduleRender({ forceMain:true });
}
function vHistory(){
  if (!peer) return noPeerView('Lịch sử trả');
  const list = [...mySettlements()].sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  const months = [...new Set(list.map(s => monthKeyOf(s.confirmed_at || s.created_at)).filter(Boolean))];
  const m = uiFilter.month && months.includes(uiFilter.month) ? uiFilter.month : 'ALL';
  const shown = m === 'ALL' ? list : list.filter(s => monthKeyOf(s.confirmed_at || s.created_at) === m);
  const total = shown.filter(s => settlementStatus(s) === 'CONFIRMED').reduce((a, s) => a + s.amount, 0);
  return `
  <div class="page-head">
    <div><h2>Lịch sử trả</h2><p>${shown.length} lần thanh toán · tổng đã xác nhận ${vnd(total)}. Lịch sử không bị xóa.</p></div>
    <div class="actions">
      <button class="btn" type="button" ${A('openStatementModal', 'BANK_LEDGER')}>${svgIc('ic-file-sheet', 15)}Sao kê CSV</button>
    </div>
  </div>
  ${peerBar()}
  <div class="toolbar"><div class="chips">
    <button type="button" class="chip ${m === 'ALL' ? 'on' : ''}" ${A('setHistoryMonth', 'ALL')}>Tất cả</button>
    ${months.map(x => `<button type="button" class="chip ${m === x ? 'on' : ''}" ${A('setHistoryMonth', x)}>${esc(x)}</button>`).join('')}
  </div></div>
  <div class="panel">${shown.length ? `<div class="tbl-wrap"><table class="resp-tbl">
    <thead><tr><th>Thời gian</th><th>Từ</th><th>Đến</th><th class="num">Số tiền</th><th>Cho giao dịch</th><th>Trạng thái</th></tr></thead>
    <tbody>${shown.map(s => {
      const t = (Idx.txnById && Idx.txnById[s.transaction_id]) || Data.txns.find(x => x.id === s.transaction_id);
      const tr = !t && Idx.trashById ? Idx.trashById[s.transaction_id] : null;
      const txnTitle = t ? t.title : (tr && tr.data && tr.data.title ? `${tr.data.title} (đã xóa)` : '—');
      const st = settlementStatus(s);
      return `<tr><td class="meta num" data-label="Thời gian">${fmtDT(s.created_at)}</td>
      <td data-label="Từ">${esc(nameOf(s.from_user))}</td>
      <td data-label="Đến">${esc(nameOf(s.to_user))}</td>
      <td class="num" data-label="Số tiền">${vnd(s.amount)}</td>
      <td class="meta" data-label="Cho giao dịch">${esc(txnTitle)}${s.note ? ` · ${esc(s.note)}` : ''}</td>
      <td data-label="Trạng thái"><span class="status"><i class="dot ${st === 'CONFIRMED' ? 'done' : st === 'PENDING' ? 'open' : 'part'}"></i>${SETTLE_STATUS_VI[st]}</span></td></tr>`;
    }).join('')}
    </tbody></table></div>`
    : `<div class="empty"><div class="empty-ic">${svgIc('ic-clock', 18)}</div><b>Chưa có lần thanh toán nào</b>Khi ai đó trả nợ, nó sẽ được ghi lại ở đây.</div>`}</div>`;
}

/* ---- activity [D-12, S-09] ---- */
const ACT_VI = {
  CREATE:'tạo', EDIT:'sửa', DELETE:'xóa', MARK_PAID:'xác nhận trả',
  SETTLEMENT:'cân nợ', LOGIN:'đăng nhập', LOGOUT:'đăng xuất',
  DEPOSIT:'nạp tiết kiệm', WITHDRAW:'rút tiết kiệm', RESTORE:'khôi phục'
};
function vActivity(){
  let list = [...Data.activity].sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  if (!isAdmin()) list = list.filter(a => a && a.user_id === me.username);
  return `
  <div class="page-head"><div><h2>Nhật ký hoạt động</h2>
    <p>${isAdmin() ? 'Toàn bộ hoạt động trên hệ thống.' : 'Hoạt động của bạn.'}</p></div></div>
  <div class="panel"><div class="body">${list.length ? list.slice(0, 200).map(a => `
    <div class="log"><time>${fmtDT(a.created_at)}</time>
    <div><b>${esc(nameOf(a.user_id))}</b> ${ACT_VI[a.action] || esc(a.action)}
    ${a.metadata && a.metadata.title ? ` “${esc(a.metadata.title)}”` : ''}
    ${a.metadata && a.metadata.amount ? ` · ${vnd(a.metadata.amount)}` : ''}
    ${a.metadata && a.metadata.acted_as_admin && a.metadata.on_behalf_of
      ? ` <span class="tag">Thay mặt ${esc(nameOf(a.metadata.on_behalf_of))}</span>` : ''}</div></div>`).join('')
    : `<div class="empty"><div class="empty-ic">${svgIc('ic-activity', 18)}</div><b>Chưa có hoạt động</b>Mọi thao tác quan trọng sẽ xuất hiện ở đây.</div>`}</div></div>`;
}

/* ---- settings [K9, S-03, S-04, C-04, U-17] ---- */
function vSettings(){
  return `
  <div class="page-head"><div><h2>Cài đặt</h2><p>Tài khoản, bảo mật và phiên đăng nhập.</p></div></div>
  <div class="split u-items-start">
    <div class="panel"><h3>Tài khoản</h3><div class="body">
      <div class="kv"><span>Tên đăng nhập</span><b>${esc(me.username)}</b></div>
      <div class="kv"><span>Tên hiển thị</span><b>${esc(nameOf(me.username))}</b></div>
      <div class="kv"><span>Vai trò</span><b>${esc(ROLE_VI[myRole()])}</b></div>
      ${groupLimit() !== undefined ? `<div class="kv"><span>Lượt tạo nhóm</span><b class="num">${Math.min(groupQuotaUsed(), groupLimit())}/${groupLimit()}</b></div>` : ''}
      <p class="hint">Tên đăng nhập và vai trò do quản trị viên cấp phát.</p>
    </div></div>
    <div class="panel"><h3>Bảo mật</h3><div class="body">
      <div class="field"><label for="pw1">Mật khẩu hiện tại</label>
        <div class="pw-wrap">
          <input class="input" id="pw1" type="password" autocomplete="current-password" data-on-enter="changePw">
          <button class="pw-toggle" type="button" ${A('togglePwField', 'pw1')} aria-label="Hiện mật khẩu">
            <svg class="ic" width="18" height="18"><use href="#ic-eye"/></svg>
          </button>
        </div>
      </div>
      <div class="field"><label for="pw2">Mật khẩu mới (tối thiểu ${MIN_PW_LEN} ký tự)</label>
        <div class="pw-wrap">
          <input class="input" id="pw2" type="password" autocomplete="new-password" data-on-enter="changePw">
          <button class="pw-toggle" type="button" ${A('togglePwField', 'pw2')} aria-label="Hiện mật khẩu">
            <svg class="ic" width="18" height="18"><use href="#ic-eye"/></svg>
          </button>
        </div>
        <div class="pw-meter" id="pwStrength" data-lv="0">
          <div class="pw-meter-bars"><span class="pw-meter-seg"></span><span class="pw-meter-seg"></span><span class="pw-meter-seg"></span><span class="pw-meter-seg"></span></div>
          <div class="pw-meter-lbl" id="pwStrengthLbl">Nhập mật khẩu mới để kiểm tra độ mạnh</div>
        </div>
      </div>
      <div id="pw_err"></div>
      <button class="btn primary" type="button" ${A('changePw')}>Đổi mật khẩu</button>
      <p class="hint">Mật khẩu được lưu dưới dạng mã băm một chiều trên cơ sở dữ liệu Firebase Realtime Database. Khi bạn đổi mật khẩu, các phiên đăng nhập cũ trên thiết bị khác sẽ tự động hết hiệu lực.</p>
    </div></div>
  </div>
  <section class="section panel">
    <h3>Khóa nhanh PIN &amp; Tự khóa khi rảnh</h3>
    <div class="body">
      <p class="hint u-mt-0">Đặt mã PIN 4–6 số trên trình duyệt này để khóa màn hình tức thì (phím <kbd class="key">L</kbd>) hoặc tự khóa khi không thao tác.</p>
      <div class="two">
        <div class="field"><label for="pin_new_in">Mã PIN (4–6 số)</label>
          <input class="input pin-input" id="pin_new_in" type="password" inputmode="numeric" maxlength="6" autocomplete="off" placeholder="${_pinConfigCache ? '•••• (đã cài)' : 'Ví dụ: 2468'}" data-on-enter="savePinConfig"></div>
        <div class="field"><label for="pin_idle_sel">Tự khóa sau khi không tương tác</label>
          <select class="input" id="pin_idle_sel">
            ${[0, 5, 15, 30].map(m => `<option value="${m}" ${Number(_pinConfigCache ? _pinConfigCache.idleMin : 0) === m ? 'selected' : ''}>${m ? m + ' phút' : 'Tắt tự khóa'}</option>`).join('')}
          </select></div>
      </div>
      <div id="pin_cfg_err"></div>
      <div class="actions">
        <button class="btn primary sm" type="button" ${A('savePinConfig')}>${_pinConfigCache ? 'Cập nhật PIN' : 'Bật khóa PIN'}</button>
        ${_pinConfigCache ? `<button class="btn sm" type="button" ${A('lockScreenNow')}>${svgIc('ic-lock', 14)} Khóa ngay (L)</button>
        <button class="btn sm" type="button" ${A('disablePinLock')}>Tắt khóa PIN</button>` : ''}
      </div>
    </div>
  </section>
  <section class="section panel">
    <h3>Giao diện &amp; Bảng màu cá nhân</h3>
    <div class="body">
      <p class="hint u-mt0-mb12">Lựa chọn màu yêu thích của riêng bạn trên thiết bị này. Bản gốc <b>Nguyên bản Private Bank</b> luôn được giữ làm mặc định.</p>
      <div id="settingsThemeBody">${renderThemeCardsHTML()}</div>
    </div>
  </section>
  <section class="section panel"><h3>Đi nhanh tới các trang</h3><div class="body">
    <p class="hint u-mt-0">Truy cập nhanh các công cụ cá nhân, nhóm và nhật ký hệ thống.</p>
    <div class="actions">
      <a class="btn" href="#/groups">Nhóm</a>
      <a class="btn" href="#/savings">Sổ tiết kiệm</a>
      <a class="btn" href="#/budget">Ngân sách</a>
      <a class="btn" href="#/history">Lịch sử trả</a>
      <a class="btn" href="#/activity">Nhật ký</a>
      ${canManageUsers() ? `<a class="btn" href="#/admin">Quản trị</a>` : ''}
      <button class="btn" type="button" ${A('openShortcutsModal')}>${svgIc('ic-kbd', 15)} Phím tắt</button>
    </div>
  </div></section>
  <section class="section panel"><h3>Phiên &amp; Phiên bản</h3><div class="body">
    <div class="kv"><span>Phiên bản ứng dụng</span><b class="num">v${APP_VERSION} (Sổ chung v8)</b></div>
    <div class="kv"><span>Trạng thái kết nối</span><b>${Store.online ? 'Đang trực tuyến' : 'Mất kết nối mạng'}</b></div>
    <div class="u-mt-12"><button class="btn danger" type="button" ${A('logout')}>Đăng xuất</button></div>
  </div></section>`;
}

function vForceChangePw(){
  return `
  <div class="page-head"><div><h2>Đổi mật khẩu bắt buộc</h2>
    <p>Tài khoản của bạn đang dùng mật khẩu tạm hoặc mật khẩu mặc định — vui lòng đặt mật khẩu mới (ít nhất ${MIN_PW_LEN} ký tự) để tiếp tục.</p></div></div>
  <div class="panel"><div class="body">
    <div class="field"><label for="pw1">Mật khẩu hiện tại</label>
      <div class="pw-wrap">
        <input class="input" id="pw1" type="password" autocomplete="current-password" data-on-enter="changePw">
        <button class="pw-toggle" type="button" ${A('togglePwField', 'pw1')} aria-label="Hiện mật khẩu">
          <svg class="ic" width="18" height="18"><use href="#ic-eye"/></svg>
        </button>
      </div>
    </div>
    <div class="field"><label for="pw2">Mật khẩu mới (tối thiểu ${MIN_PW_LEN} ký tự)</label>
      <div class="pw-wrap">
        <input class="input" id="pw2" type="password" autocomplete="new-password" data-on-enter="changePw">
        <button class="pw-toggle" type="button" ${A('togglePwField', 'pw2')} aria-label="Hiện mật khẩu">
          <svg class="ic" width="18" height="18"><use href="#ic-eye"/></svg>
        </button>
      </div>
      <div class="pw-meter" id="pwStrength" data-lv="0">
        <div class="pw-meter-bars"><span class="pw-meter-seg"></span><span class="pw-meter-seg"></span><span class="pw-meter-seg"></span><span class="pw-meter-seg"></span></div>
        <div class="pw-meter-lbl" id="pwStrengthLbl">Nhập mật khẩu mới để kiểm tra độ mạnh</div>
      </div>
    </div>
    <div id="pw_err"></div>
    <button class="btn primary" type="button" ${A('changePw')}>Lưu mật khẩu mới</button>
  </div></div>`;
}

function evalPasswordStrength(pw, username){
  const s = String(pw ?? '');
  if (!s) return { level:0, label:'Nhập mật khẩu mới để kiểm tra độ mạnh' };
  const err = validateNewPassword(s, username);
  if (err) return { level:1, label:err };
  let score = 2;
  const variety = [/[a-z]/.test(s), /[A-Z]/.test(s), /\d/.test(s), /[^A-Za-z0-9]/.test(s)].filter(Boolean).length;
  if (s.length >= 10 && variety >= 2) score = 3;
  if (s.length >= 12 && variety >= 3) score = 4;
  const labels = {
    2: 'Đạt chuẩn cơ bản (gợi ý thêm chữ hoa/số để mạnh hơn)',
    3: 'Mật khẩu khá mạnh',
    4: 'Mật khẩu rất mạnh'
  };
  return { level:score, label:labels[score] };
}

function updatePwStrengthUI(val){
  const meter = el('pwStrength'), lbl = el('pwStrengthLbl');
  if (!meter || !lbl) return;
  const res = evalPasswordStrength(val, me ? me.username : '');
  meter.setAttribute('data-lv', String(res.level));
  lbl.textContent = res.label;
}

async function changePw(_arg, _ctx){
  return once('changePw', async () => {
    const cur = el('pw1') ? el('pw1').value : '';
    const next = el('pw2') ? el('pw2').value : '';
    const pwErr = validateNewPassword(next, me.username);
    if (pwErr){
      if (el('pw_err')) el('pw_err').innerHTML = `<div class="err">${esc(pwErr)}</div>`;
      return;
    }
    const storedHash = await userCredHash(me.username);
    const ver = await verifyPasswordHash(cur, storedHash);
    if (!ver.ok){
      if (el('pw_err')) el('pw_err').innerHTML = `<div class="err">Mật khẩu hiện tại không đúng.</div>`;
      return;
    }
    const newHash = await makePasswordHash(next);
    const ts = now();
    const uname = me.username;
    // [C-04, S-03] Cập nhật phiên trước và đánh dấu _changingOwnPw để không tự đăng xuất chính mình khi Store.update kích hoạt reload
    _changingOwnPw = true;
    try {
      await saveSession(uname);
      await saveUserCred(uname, newHash);
      await Store.update('users/' + uname, { must_change_pw: false, pw_changed_at: ts });
      if (Store.db && typeof Store.db.syncAuthPassword === 'function'){
        await Store.db.syncAuthPassword(uname, next, cur).catch(() => {});
      }
      await saveSession(uname);
    } finally {
      _changingOwnPw = false;
    }
    if (!me) return;
    me.must_change_pw = false;
    me.pw_changed_at = ts;
    Data.usersById[uname] = me;
    if (mustChangePw){
      mustChangePw = false;
      toast('Đã đổi mật khẩu. Chào mừng bạn!');
      route = { path:'dashboard', param:null };
      location.hash = '#/dashboard';
      scheduleRender({ forceMain:true });
    } else {
      if (el('pw_err')) el('pw_err').innerHTML = '';
      if (el('pw1')) el('pw1').value = '';
      if (el('pw2')) el('pw2').value = '';
      updatePwStrengthUI('');
      toast('Đã đổi mật khẩu thành công');
    }
  }, _ctx && _ctx.node);
}
/* ===== /V4 ===== */
/* ===== V4 · [S-01, L-01..L-03, D-12, D-13, C-01, F-01, F-05] Bạn bè, Nhóm, Sổ tiết kiệm & Ngân sách ===== */

/* ---- friends [S-01, L-01, C-05, F-01] ---- */
function vFriends(){
  const friends = acceptedFriends();
  const incoming = pendingIncoming();
  const outgoing = pendingOutgoing();
  return `
  <div class="page-head"><div><h2>Kết bạn</h2>
    <p>Kết bạn với ai đó để tạo một sổ chung riêng, chỉ hai người thấy được.</p></div></div>

  <div class="panel"><div class="body">
    <div class="field u-mb-0"><label for="fr_q">Tìm theo tên đăng nhập</label>
      <div class="friend-invite-row">
        <input class="input" id="fr_q" maxlength="20" placeholder="Nhập username (vd: nguyen)" autocapitalize="none" spellcheck="false"
          data-on-enter="sendFriendRequest">
        <button class="btn primary" type="button" ${A('sendFriendRequest')}>Gửi lời mời</button>
      </div></div>
    <div id="fr_err"></div>
  </div></div>

  ${incoming.length ? `<section class="section panel"><h3>Lời mời đang chờ bạn (${incoming.length})</h3><div class="body">
    ${incoming.map(f => `<div class="friend-row">
      <div class="friend-meta">
        <span class="avatar">${esc(initial(nameOf(f.requested_by)))}</span>
        <div class="friend-txt"><b>${esc(nameOf(f.requested_by))}</b><small>@${esc(f.requested_by)} · muốn kết bạn</small></div>
      </div>
      <div class="friend-acts">
        <button class="btn sm primary" type="button" ${A('respondFriend', f.id, true)}>Chấp nhận</button>
        <button class="btn sm" type="button" ${A('respondFriend', f.id, false)}>Từ chối</button>
      </div>
    </div>`).join('')}
  </div></section>` : ''}

  ${outgoing.length ? `<section class="section panel"><h3>Lời mời đã gửi (${outgoing.length})</h3><div class="body">
    ${outgoing.map(f => {
      const to = f.user_a === me.username ? f.user_b : f.user_a;
      return `<div class="friend-row">
        <div class="friend-meta">
          <span class="avatar">${esc(initial(nameOf(to)))}</span>
          <div class="friend-txt"><b>${esc(nameOf(to))}</b><small>@${esc(to)} · đang chờ phản hồi</small></div>
        </div>
        <div class="friend-acts">
          <button class="btn sm" type="button" ${A('cancelFriendRequest', f.id)}>Hủy lời mời</button>
        </div>
      </div>`;
    }).join('')}
  </div></section>` : ''}

  <section class="section panel"><h3>Bạn bè (${friends.length})</h3><div class="body">
    ${friends.length ? friends.map(u => `
      <div class="friend-row">
        <div class="friend-meta">
          <span class="avatar">${esc(initial(nameOf(u)))}</span>
          <div class="friend-txt"><b>${esc(nameOf(u))}</b><small>@${esc(u)}</small></div>
        </div>
        <div class="friend-acts">
          ${u === peer ? `<span class="tag active-pill"><span class="dot done"></span>Sổ đang mở</span>`
            : `<button class="btn sm" type="button" ${A('switchPeer', u)}>Mở sổ chung</button>`}
          <button class="btn sm" type="button" ${A('confirmUnfriend', u)}>Hủy kết bạn</button>
        </div>
      </div>`).join('')
      : `<div class="empty"><div class="empty-ic">${svgIc('ic-user-plus', 18)}</div><b>Chưa có bạn bè</b>Gửi lời mời kết bạn ở trên để bắt đầu tạo sổ chung.</div>`}
  </div></section>

  ${endedFriends().length ? `<section class="section panel"><h3>Đã hủy kết bạn (${endedFriends().length})</h3>
  <div class="body"><p class="hint u-mt-0">Chỉ xem lại được lịch sử — không tạo giao dịch hay nhắn tin mới.</p>
    ${endedFriends().map(u => `<div class="friend-row">
      <div class="friend-meta">
        <span class="avatar">${esc(initial(nameOf(u)))}</span>
        <div class="friend-txt"><b>${esc(nameOf(u))}</b><small>@${esc(u)} · đã hủy kết bạn</small></div>
      </div>
      <div class="friend-acts">
        ${u === peer ? `<span class="tag active-pill"><span class="dot done"></span>Đang xem</span>`
          : `<button class="btn sm" type="button" ${A('switchPeer', u)}>Xem lại lịch sử</button>`}
      </div>
    </div>`).join('')}
  </div></section>` : ''}`;
}

async function sendFriendRequest(_arg, _ctx){
  return once('sendFriendRequest', async () => {
    const uname = (el('fr_q') ? el('fr_q').value : '').trim().toLowerCase();
    if (!uname) return;
    if (uname === me.username){
      if (el('fr_err')) el('fr_err').innerHTML = `<div class="err">Không thể tự kết bạn với chính mình.</div>`;
      return;
    }
    if (pendingOutgoing().length >= 20){
      if (el('fr_err')) el('fr_err').innerHTML = `<div class="err">Bạn đang có tối đa 20 lời mời chờ phản hồi. Hãy hủy bớt trước khi gửi thêm.</div>`;
      return;
    }
    const target = await getUserDoc(uname);
    if (!target){
      if (el('fr_err')) el('fr_err').innerHTML = `<div class="err">Không tìm thấy tài khoản "${esc(uname)}".</div>`;
      return;
    }
    const id = makePairId(me.username, uname);
    const [ua, ub] = [me.username, uname].sort();
    let conflictMsg = '';
    const txRes = await Store.tx('friendships/' + id, cur => {
      if (cur !== null && cur !== undefined && !cur.ended_at){
        conflictMsg = cur.status === 'ACCEPTED'
          ? 'Hai người đã là bạn bè.'
          : 'Đã có lời mời đang chờ giữa hai người.';
        return undefined;
      }
      // [L-01] Nếu kết bạn lại sau khi đã hủy (cur.ended_at có giá trị), ghi bản ghi mới không còn ended_at/ended_by
      return {
        user_a: ua,
        user_b: ub,
        status: 'PENDING',
        requested_by: me.username,
        created_at: now()
      };
    });
    if (!txRes.committed){
      if (el('fr_err')) el('fr_err').innerHTML = `<div class="err">${esc(conflictMsg || 'Không thể gửi lời mời lúc này.')}</div>`;
      return;
    }
    await log('CREATE', 'friendship', id, { title: nameOf(uname) });
    if (el('fr_q')) el('fr_q').value = '';
    if (el('fr_err')) el('fr_err').innerHTML = '';
    toast('Đã gửi lời mời kết bạn');
  }, _ctx && _ctx.node);
}

// [F-01, S-01] Người gửi tự thu hồi lời mời kết bạn đang chờ
async function cancelFriendRequest(id, _ctx){
  return once('cancelFriendRequest:' + id, async () => {
    const f = Data.friendships.find(x => x.id === id);
    if (!f || f.status !== 'PENDING' || f.requested_by !== me.username){
      return toast('Không thể hủy lời mời này');
    }
    await Store.del('friendships', id);
    await log('DELETE', 'friendship', id, { title: 'Thu hồi lời mời kết bạn' });
    toast('Đã hủy lời mời kết bạn');
  }, _ctx && _ctx.node);
}

function hasOpenGroupTies(u1, u2){
  for (const gt of Data.group_txns){
    if (gt._invalid) continue;
    const g = groupById(gt.group_id); if (!g) continue;
    if (!isGroupMember(g, u1) || !isGroupMember(g, u2)) continue;
    const payer = gt.paid_by;
    const debtor = payer === u1 ? u2 : (payer === u2 ? u1 : null);
    if (!debtor) continue;
    if (groupOwedTo(gt, debtor) > 0) return true;
  }
  return false;
}
function canUnfriend(pairId){
  const [u1, u2] = Pair.members(pairId);
  const openTxns = Data.txns.filter(t => !t._invalid && pairIdOf(t) === pairId && remainOf(t) > 0).length;
  const pendingSettle = Data.settlements.filter(s => !s._invalid && pairIdOf(s) === pairId && settlementStatus(s) === 'PENDING').length;
  const groupTies = hasOpenGroupTies(u1, u2);
  return { ok: openTxns === 0 && pendingSettle === 0 && !groupTies, openTxns, pendingSettle, groupTies };
}
function confirmUnfriend(u){
  const check = canUnfriend(makePairId(me.username, u));
  if (!check.ok){
    const parts = [];
    if (check.openTxns) parts.push(`${check.openTxns} giao dịch chưa xong`);
    if (check.pendingSettle) parts.push(`${check.pendingSettle} khoản chờ xác nhận`);
    if (check.groupTies) parts.push(`khoản chia nhóm chưa xong`);
    return toast(`Chưa thể hủy kết bạn: còn ${parts.join(', ')}. Cân nợ xong đã nhé.`);
  }
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Hủy kết bạn với ${esc(nameOf(u))}?</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body"><p class="u-c-muted-m0">Sổ chung và lịch sử trò chuyện được giữ lại để xem sau,
  nhưng hai người sẽ không thể tạo giao dịch hay nhắn tin mới với nhau nữa.</p></div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Đóng</button>
  <button class="btn danger" type="button" ${A('unfriend', u)}>Hủy kết bạn</button></footer>`);
}
async function unfriend(u, _ctx){
  return once('unfriend:' + u, async () => {
    const id = makePairId(me.username, u);
    const check = canUnfriend(id);
    if (!check.ok) return toast('Chưa thể hủy kết bạn: sổ chung chưa sạch nợ.');
    const f = Data.friendships.find(x => x.id === id);
    if (!f) return;
    await Store.update('friendships/' + id, { ended_at: now(), ended_by: me.username });
    await log('DELETE', 'friendship', id, { title: `Hủy kết bạn với ${nameOf(u)}` });
    if (peer === u){ peer = null; savePeer(''); }
    closeModal();
    // [A-06] Không gọi esc() bên trong tham số của toast() vì toast() đã tự esc()
    toast(`Đã hủy kết bạn với ${nameOf(u)}`);
    go('friends');
  }, _ctx && _ctx.node);
}

// [S-01, C-01] Chấp nhận/từ chối lời mời kết bạn: bắt buộc status === 'PENDING' và requested_by !== me.username
async function respondFriend(id, accept, _ctx){
  return once('respondFriend:' + id, async () => {
    const f = Data.friendships.find(x => x.id === id);
    if (!f || f._invalid) return toast('Lời mời không hợp lệ');
    if (f.user_a !== me.username && f.user_b !== me.username) return toast('Không có quyền');
    if (f.requested_by === me.username) return toast('Người gửi lời mời không thể tự chấp nhận');

    if (accept){
      const res = await Store.tx('friendships/' + id, cur => {
        if (cur === null) return null;
        if (cur.status !== 'PENDING' || cur.requested_by === me.username) return undefined;
        if (cur.user_a !== me.username && cur.user_b !== me.username) return undefined;
        const next = { ...cur, status: 'ACCEPTED' };
        delete next.ended_at;
        delete next.ended_by;
        return next;
      });
      if (!res.committed) return toast('Lời mời không còn hợp lệ');
      await log('EDIT', 'friendship', id, { title: 'Chấp nhận kết bạn' });
      toast('Đã chấp nhận kết bạn');
    } else {
      const res = await Store.tx('friendships/' + id, cur => {
        if (cur === null) return null;
        if (cur.status !== 'PENDING' || cur.requested_by === me.username) return undefined;
        return null;
      });
      if (!res.committed) return toast('Lời mời không còn hợp lệ');
      await log('DELETE', 'friendship', id, {});
      toast('Đã từ chối lời mời');
    }
  }, _ctx && _ctx.node);
}

/* =========================================================================
   V3 MỤC 3 & V4 [D-13, C-01, L-02, A-01, F-05] — Nhóm chi tiêu
   ========================================================================= */
function myGroups(){
  if (!me) return [];
  return Data.groups.filter(g => g.members && g.members[me.username] && g.members[me.username].status === 'ACTIVE');
}
const groupById = id => (Idx.groupById && Idx.groupById[id]) || Data.groups.find(g => g.id === id);
const isGroupMember = (g, u) => !!(g && u && g.members && g.members[u] && g.members[u].status === 'ACTIVE');
function activeGroupMembers(g){ return Object.keys((g && g.members) || {}).filter(u => g.members[u].status === 'ACTIVE'); }
function groupTxnsOf(gid){
  return [...Data.group_txns].filter(x => !x._invalid && x.group_id === gid)
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.created_at || '').localeCompare(a.created_at || ''));
}

// [D-13, A-01] Chia đều số tiền cho các thành viên tham gia; người ứng nhận phần dư
function computeGroupShares(amount, paidBy, participants){
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.computeGroupShares === 'function'){
    return globalThis.MONEY_RUST.computeGroupShares(amount, paidBy, participants);
  }
  const a = Number.isSafeInteger(Number(amount)) && Number(amount) > 0 ? Math.trunc(Number(amount)) : 0;
  const part = { ...(participants || {}) };
  if (paidBy) part[paidBy] = true; // Người ứng tiền luôn tham gia
  const trueUsers = Object.keys(part).filter(u => part[u]).sort();
  const n = trueUsers.length || 1;
  const base = Math.floor(a / n);
  let rem = a - base * n;
  const shares = {};
  const order = trueUsers.includes(paidBy) ? [paidBy, ...trueUsers.filter(u => u !== paidBy)] : trueUsers;
  for (const u of order){
    shares[u] = base + (rem > 0 ? 1 : 0);
    if (rem > 0) rem--;
  }
  for (const u of Object.keys(part)) if (!part[u]) shares[u] = 0;
  return shares;
}

// [D-13] Kiểm tra bất biến chia tiền nhóm trước mọi thao tác ghi
function assertShares(amount, shares, participants){
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) return false;
  if (!shares || typeof shares !== 'object') return false;
  let sum = 0;
  for (const [u, val] of Object.entries(shares)){
    if (!Number.isSafeInteger(val) || val < 0) return false;
    if (participants && !participants[u] && val !== 0) return false;
    sum += val;
  }
  return sum === amount;
}

function groupOwedTo(gt, u){
  if (!gt || u === gt.paid_by) return 0;
  if (!gt.participants || !gt.participants[u]) return 0;
  const p = (gt.paid_status || {})[u];
  if (p && p.confirmed) return 0;
  return gt.shares ? (gt.shares[u] || 0) : 0;
}
function myGroupBalance(gid){
  let net = 0;
  for (const gt of groupTxnsOf(gid)){
    if (gt.paid_by === me.username){
      for (const u of Object.keys(gt.participants || {})) net += groupOwedTo(gt, u);
    } else {
      net -= groupOwedTo(gt, me.username);
    }
  }
  return net;
}
function canToggleGroupParticipant(gt){
  return !Object.values((gt && gt.paid_status) || {}).some(p => p && (p.paid || p.confirmed));
}
function myGroupPendingConfirms(){
  if (!me) return 0;
  let n = 0;
  for (const gt of Data.group_txns){
    if (gt._invalid || gt.paid_by !== me.username) continue;
    for (const u in (gt.paid_status || {})){
      const p = gt.paid_status[u];
      if (p && p.paid && !p.confirmed) n++;
    }
  }
  return n;
}

function groupQuotaHint(){
  const l = groupLimit();
  return l === undefined ? '' : ` Đã dùng ${Math.min(groupQuotaUsed(), l)}/${l} lượt tạo nhóm.`;
}
function openGroupQuotaModal(){
  const l = groupLimit();
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Hết lượt tạo nhóm</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body"><div class="empty"><b>Bạn đã dùng hết ${Math.min(groupQuotaUsed(), l)}/${l} lượt tạo nhóm ở gói Thường</b>
    Liên hệ quản trị viên để nâng cấp lên VIP và tạo nhóm không giới hạn.</div></div>
  <footer><button class="btn primary" type="button" ${A('closeModal')}>Đã hiểu</button></footer>`);
}
function openCreateGroup(){
  if (groupQuotaExhausted()) return openGroupQuotaModal();
  const friends = acceptedFriends();
  if (!friends.length) return toast('Cần có ít nhất 1 bạn bè để tạo nhóm — kết bạn ở trang Kết bạn trước đã');
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Tạo nhóm mới</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <div class="field"><label for="g_name">Tên nhóm</label>
      <input class="input" id="g_name" maxlength="50" placeholder="Du lịch Đà Lạt" data-on-enter="doCreateGroup"></div>
    <div class="field"><label>Thêm thành viên (chỉ chọn được từ danh sách bạn bè)</label>
      <div class="check-list">${friends.map(u => `
        <label class="check-item"><input type="checkbox" class="g-mem" value="${esc(u)}"> ${esc(nameOf(u))}</label>`).join('')}</div>
    </div>
    <div id="g_err"></div>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('doCreateGroup')}>Tạo nhóm</button></footer>`);
  if (el('g_name')) el('g_name').focus();
}

// [L-02, C-01] Tăng group_quota_used bằng transaction TRƯỚC khi tạo nhóm (lỗi thì hoàn lại)
async function doCreateGroup(_arg, _ctx){
  return once('doCreateGroup', async () => {
    const name = V.text(el('g_name') ? el('g_name').value : '', { max:50 });
    if (!name){
      if (el('g_err')) el('g_err').innerHTML = `<div class="err">Cần nhập tên nhóm.</div>`;
      return;
    }
    const existingGroupCount = Data.groups.filter(g => g.created_by === me.username).length;
    let quotaExceeded = false;
    const quotaTx = await Store.tx('users/' + me.username, cur => {
      if (cur === null) return null;
      const role = roleValid(cur.role);
      const lim = ROLE_GROUP_LIMIT[role];
      const used = Math.max(Number(cur.group_quota_used || 0), existingGroupCount);
      if (lim !== undefined && used >= lim){
        quotaExceeded = true;
        return undefined;
      }
      return { ...cur, group_quota_used: used + 1 };
    });
    if (!quotaTx.committed){
      if (quotaExceeded){ closeModal(); return openGroupQuotaModal(); }
      return toast('Không thể kiểm tra hạn mức nhóm lúc này');
    }

    const friends = acceptedFriends();
    const checked = typeof document !== 'undefined'
      ? [...document.querySelectorAll('.g-mem:checked')].map(c => c.value).filter(u => friends.includes(u))
      : [];
    const ts = now();
    const members = { [me.username]: { role:'OWNER', joined_at:ts, status:'ACTIVE' } };
    for (const u of checked) members[u] = { role:'MEMBER', joined_at:ts, status:'ACTIVE' };
    const gid = rid();
    try {
      await Store.set('groups', gid, { name, created_by:me.username, created_at:ts, members });
    } catch (e){
      // Hoàn lại bộ đếm nếu tạo nhóm thất bại
      await Store.tx('users/' + me.username, cur => {
        if (!cur) return cur;
        return { ...cur, group_quota_used: Math.max(0, Number(cur.group_quota_used || 1) - 1) };
      }).catch(() => {});
      throw e;
    }
    await log('CREATE', 'group', gid, { title: name });
    closeModal();
    toast('Đã tạo nhóm');
    go('groups', gid);
  }, _ctx && _ctx.node);
}

function openGroupTxn(gid){
  const g = groupById(gid);
  if (!g || !isGroupMember(g, me.username)) return toast('Bạn không phải thành viên nhóm này');
  const mem = activeGroupMembers(g);
  const maxDate = new Date(); maxDate.setDate(maxDate.getDate() + 366);
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Ghi chi tiêu nhóm</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <div class="field"><label for="gt_title">Nội dung</label>
      <input class="input" id="gt_title" maxlength="80" placeholder="Ăn tối cả nhóm, Taxi…" data-on-enter="submitGroupTxn" data-args="${esc(JSON.stringify([gid]))}"></div>
    <div class="field"><label>Danh mục <span class="auto-cat-tag" id="gt_cat_autotag"></span></label>
      ${renderCatPicker('gt_cat', 'Food', false)}
    </div>
    <div class="two">
      <div class="field"><label for="gt_amount">Số tiền (VND)</label>
        <input class="input num" id="gt_amount" inputmode="numeric" placeholder="500.000" data-on-enter="submitGroupTxn" data-args="${esc(JSON.stringify([gid]))}"></div>
      <div class="field"><label for="gt_paid">Ai đã ứng tiền</label>
        <select class="input" id="gt_paid">${mem.map(u =>
          `<option value="${esc(u)}" ${u === me.username ? 'selected' : ''}>${esc(nameOf(u))}</option>`).join('')}</select></div>
    </div>
    <div class="field"><label for="gt_date">Ngày</label>
      <input class="input" id="gt_date" type="date" min="2000-01-01" max="${localISODate(maxDate)}" value="${localISODate()}" data-on-enter="submitGroupTxn" data-args="${esc(JSON.stringify([gid]))}"></div>
    <div class="field"><label>Thành viên chia chung</label>
      <div class="check-list" id="gt_mems">${mem.map(u => `
        <label class="check-item"><input type="checkbox" class="gt-mem" value="${esc(u)}" checked> ${esc(nameOf(u))}${u === me.username ? ' (bạn)' : ''}</label>`).join('')}</div>
    </div>
    <div id="gt_prev"></div>
    <div id="gt_err"></div>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('submitGroupTxn', gid)}>Thêm khoản chi</button></footer>`);
  const updGroupPrev = () => {
    const paidBy = el('gt_paid') ? el('gt_paid').value : me.username;
    const boxes = typeof document !== 'undefined' ? [...document.querySelectorAll('#gt_mems .gt-mem')] : [];
    const parts = {};
    boxes.forEach(cb => {
      if (cb.value === paidBy){ cb.checked = true; cb.disabled = true; parts[cb.value] = true; }
      else { cb.disabled = false; parts[cb.value] = !!cb.checked; }
    });
    if (!boxes.length) mem.forEach(u => { parts[u] = true; });
    const mRes = V.money(el('gt_amount') ? el('gt_amount').value : '');
    const amt = mRes.ok ? mRes.value : 0;
    const prevEl = el('gt_prev');
    if (!prevEl) return;
    if (!amt){ prevEl.innerHTML = ''; return; }
    const shares = computeGroupShares(amt, paidBy, parts);
    const activeList = Object.keys(parts).filter(u => parts[u]);
    prevEl.innerHTML = `<div class="preview">${activeList.map(u => `
      <div class="row"><span>${esc(nameOf(u))}${u === paidBy ? ' (ứng tiền)' : ''}</span><b class="num">${vnd(shares[u] || 0)}</b></div>`).join('')}</div>`;
  };
  if (el('gt_amount')) el('gt_amount').addEventListener('input', updGroupPrev);
  if (el('gt_paid')) el('gt_paid').addEventListener('change', updGroupPrev);
  if (el('gt_mems')) el('gt_mems').addEventListener('change', updGroupPrev);
  updGroupPrev();
  if (el('gt_title')) el('gt_title').focus();
}

async function submitGroupTxn(gid, _ctx){
  return once('submitGroupTxn:' + gid, async () => {
    const g = groupById(gid);
    if (!g || !isGroupMember(g, me.username)) return toast('Chỉ thành viên đang hoạt động mới ghi được chi tiêu nhóm');
    const title = V.text(el('gt_title') ? el('gt_title').value : '', { max:80 });
    const moneyRes = V.money(el('gt_amount') ? el('gt_amount').value : '');
    const cat = (el('gt_cat') && V.enum(el('gt_cat').value, CATEGORIES)) ? el('gt_cat').value : 'Other';
    const paid_by = el('gt_paid') ? el('gt_paid').value : '';
    const rawDate = (el('gt_date') && el('gt_date').value) ? el('gt_date').value : localISODate();
    const dateRes = V.date(rawDate);

    const errs = [];
    if (!title){ errs.push('Cần nhập nội dung.'); if (el('gt_title')) el('gt_title').classList.add('is-invalid'); }
    if (!moneyRes.ok){ errs.push(moneyRes.error + '.'); if (el('gt_amount')) el('gt_amount').classList.add('is-invalid'); }
    if (!dateRes.ok){ errs.push(dateRes.error + '.'); if (el('gt_date')) el('gt_date').classList.add('is-invalid'); }
    if (!isGroupMember(g, paid_by)) errs.push('Người ứng tiền phải là thành viên đang hoạt động trong nhóm.');
    if (errs.length){
      if (el('gt_err')) el('gt_err').innerHTML = `<div class="err">${esc(errs.join(' '))}</div>`;
      return;
    }

    const amount = moneyRes.value;
    const activeMembers = activeGroupMembers(g);
    const domBoxes = (typeof document !== 'undefined') ? [...document.querySelectorAll('#gt_mems .gt-mem')] : [];
    const participants = {};
    if (domBoxes.length){
      for (const u of activeMembers){
        const cb = domBoxes.find(b => b.value === u);
        participants[u] = (u === paid_by) ? true : !!(cb && cb.checked);
      }
    } else {
      for (const u of activeMembers) participants[u] = true;
    }
    const shares = computeGroupShares(amount, paid_by, participants);
    if (!assertShares(amount, shares, participants)){
      if (el('gt_err')) el('gt_err').innerHTML = `<div class="err">Lỗi chia phần tiền không khớp tổng số tiền.</div>`;
      return;
    }
    const paid_status = {};
    for (const u of activeMembers) if (u !== paid_by) paid_status[u] = { paid:false, confirmed:false };
    const tid = rid();
    await Store.set('group_txns', tid, {
      group_id: gid, title, amount, category: cat, paid_by, date: dateRes.value,
      created_by: me.username, created_at: now(), participants, shares, paid_status
    });
    await log('CREATE', 'group_txn', tid, { title, amount });
    closeModal();
    toast('Đã ghi chi tiêu nhóm');
  }, _ctx && _ctx.node);
}

// [C-01, L-02, D-13, A-01] Đổi trạng thái tham gia khoản chi nhóm qua transaction
async function toggleGroupParticipant(gtId, user, _ctx){
  return once('toggleGroupParticipant:' + gtId + ':' + user, async () => {
    const gt = Data.group_txns.find(x => x.id === gtId); if (!gt) return;
    const g = groupById(gt.group_id);
    if (!g || !isGroupMember(g, user)) return toast('Người này không phải thành viên nhóm');
    if (!(isAdmin() || me.username === user)) return toast('Không có quyền');
    if (user === gt.paid_by) return toast('Người ứng tiền luôn tham gia khoản này');

    let errReason = '';
    let finalIn = false;
    const res = await Store.tx('group_txns/' + gtId, cur => {
      if (cur === null) return null;
      if (!canToggleGroupParticipant(cur)){
        errReason = 'Đã có người báo hoặc xác nhận trả, không đổi được nữa';
        return undefined;
      }
      if (user === cur.paid_by) return undefined;
      const curPart = { ...(cur.participants || {}) };
      curPart[cur.paid_by] = true;
      finalIn = !curPart[user];
      curPart[user] = finalIn;
      const activeCount = Object.values(curPart).filter(Boolean).length;
      if (activeCount < 1){
        errReason = 'Phải có ít nhất 1 người tham gia khoản chi';
        return undefined;
      }
      const shares = computeGroupShares(cur.amount, cur.paid_by, curPart);
      if (!assertShares(cur.amount, shares, curPart)){
        errReason = 'Tổng phần chia không khớp';
        return undefined;
      }
      const paid_status = { ...(cur.paid_status || {}) };
      if (!finalIn) delete paid_status[user];
      else paid_status[user] = paid_status[user] || { paid:false, confirmed:false };
      return { ...cur, participants: curPart, shares, paid_status };
    });
    if (!res.committed) return toast(errReason || 'Không thể đổi trạng thái tham gia');

    const meta = { title: gt.title };
    if (isAdmin() && me.username !== user){
      meta.acted_as_admin = true;
      meta.on_behalf_of = user;
    }
    await log('EDIT', 'group_txn', gtId, meta);
    toast(finalIn ? 'Đã tham gia lại khoản này' : 'Đã đánh dấu không tham gia khoản này');
  }, _ctx && _ctx.node);
}

// [C-01, Phụ lục A.4] Máy trạng thái giao dịch nhóm trên đường dẫn hẹp group_txns/{id}/paid_status/{u}
function canMarkGroupPaid(gt, u){
  const p = (gt && gt.paid_status || {})[u];
  return !!(p && !p.paid && !p.confirmed && (isAdmin() || me.username === u));
}
async function markGroupPaid(gtId, u, _ctx){
  return once('markGroupPaid:' + gtId + ':' + u, async () => {
    const gt = Data.group_txns.find(x => x.id === gtId);
    if (!gt || !canMarkGroupPaid(gt, u)) return toast('Không có quyền');
    const res = await Store.tx(`group_txns/${gtId}/paid_status/${u}`, cur => {
      if (cur === null) return null;
      if (cur.confirmed || cur.paid) return undefined;
      return { ...cur, paid: true, confirmed: false };
    });
    if (!res.committed) return toast('Khoản này đã được cập nhật trước đó');
    const meta = { title: gt.title, amount: (gt.shares || {})[u] || 0 };
    if (isAdmin() && me.username !== u){
      meta.acted_as_admin = true;
      meta.on_behalf_of = u;
    }
    await log('MARK_PAID', 'group_txn', gtId, meta);
    toast(`Đã báo đã trả · chờ ${nameOf(gt.paid_by)} xác nhận`);
  }, _ctx && _ctx.node);
}

function canConfirmGroupPaid(gt, u){
  const p = (gt && gt.paid_status || {})[u];
  return !!(p && p.paid && !p.confirmed && (isAdmin() || me.username === gt.paid_by));
}
async function confirmGroupPaid(gtId, u, _ctx){
  return once('confirmGroupPaid:' + gtId + ':' + u, async () => {
    const gt = Data.group_txns.find(x => x.id === gtId);
    if (!gt || !canConfirmGroupPaid(gt, u)) return toast('Không có quyền');
    const ts = now();
    const res = await Store.tx(`group_txns/${gtId}/paid_status/${u}`, cur => {
      if (cur === null) return null;
      if (!cur.paid || cur.confirmed) return undefined;
      return { ...cur, paid: true, confirmed: true, confirmed_by: me.username, confirmed_at: ts };
    });
    if (!res.committed) return toast('Trạng thái đã thay đổi trước đó');
    const meta = { title: gt.title, amount: (gt.shares || {})[u] || 0 };
    if (isAdmin() && me.username !== gt.paid_by){
      meta.acted_as_admin = true;
      meta.on_behalf_of = gt.paid_by;
    }
    await log('SETTLEMENT', 'group_txn', gtId, meta);
    toast(`Đã xác nhận nhận từ ${nameOf(u)}`);
  }, _ctx && _ctx.node);
}

async function rejectGroupPaid(gtId, u, _ctx){
  return once('rejectGroupPaid:' + gtId + ':' + u, async () => {
    const gt = Data.group_txns.find(x => x.id === gtId); if (!gt) return;
    if (!(isAdmin() || me.username === gt.paid_by)) return toast('Không có quyền');
    // [C-01, Phụ lục A.4] Tuyệt đối KHÔNG cho từ chối khi đã confirmed === true
    const res = await Store.tx(`group_txns/${gtId}/paid_status/${u}`, cur => {
      if (cur === null) return null;
      if (cur.confirmed || !cur.paid) return undefined;
      return { paid: false, confirmed: false };
    });
    if (!res.committed) return toast('Khoản này đã được xác nhận hoặc chưa báo trả, không thể từ chối');
    const meta = { title: 'Từ chối xác nhận trả nhóm: ' + gt.title };
    if (isAdmin() && me.username !== gt.paid_by){
      meta.acted_as_admin = true;
      meta.on_behalf_of = gt.paid_by;
    }
    await log('EDIT', 'group_txn', gtId, meta);
    toast('Đã từ chối, người trả sẽ thấy để báo lại');
  }, _ctx && _ctx.node);
}

// [L-02, F-05] Xoá khoản chi nhóm khi chưa ai báo trả (lưu vào trash trước)
function canDeleteGroupTxn(gt){
  if (!gt || !me) return false;
  if (!canToggleGroupParticipant(gt)) return false;
  return isAdmin() || gt.created_by === me.username;
}
function confirmDeleteGroupTxn(gtId){
  const gt = Data.group_txns.find(x => x.id === gtId);
  if (!gt || !canDeleteGroupTxn(gt)) return toast('Không thể xóa khoản chi nhóm này');
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Xóa khoản chi nhóm?</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body"><p class="u-mt-0"><b>${esc(gt.title)}</b> · <span class="num">${vnd(gt.amount)}</span></p>
  <p class="u-c-muted">Khoản này chưa có ai báo trả và sẽ được lưu dự phòng vào thùng rác quản trị trước khi xóa.</p></div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn danger" type="button" ${A('doDeleteGroupTxn', gtId)}>Xóa khoản chi</button></footer>`);
}
async function doDeleteGroupTxn(gtId, _ctx){
  return once('doDeleteGroupTxn:' + gtId, async () => {
    const gt = Data.group_txns.find(x => x.id === gtId);
    if (!gt || !canDeleteGroupTxn(gt)) return toast('Không thể xóa khoản chi này');
    if (gt.created_by !== me.username){
      if (!await assertFreshRole(['ADMIN'])){ closeModal(); return; }
    }
    const snap = await Store.get('group_txns/' + gtId);
    if (!snap.exists || !canToggleGroupParticipant(snap.data)){
      closeModal();
      return toast('Đã có thành viên báo trả, không thể xóa khoản chi này nữa');
    }
    await Store.set('trash', gtId, {
      kind: 'group_txn',
      original_id: gtId,
      data: snap.data,
      deleted_by: me.username,
      deleted_at: now()
    });
    await Store.del('group_txns', gtId);
    const meta = { title: gt.title, amount: gt.amount };
    if (isAdmin() && gt.created_by !== me.username){
      meta.acted_as_admin = true;
      meta.on_behalf_of = gt.created_by;
    }
    await log('DELETE', 'group_txn', gtId, meta);
    closeModal();
    toast('Đã xóa khoản chi nhóm');
  }, _ctx && _ctx.node);
}

function vGroups(){
  if (route.param) return vGroupDetail(route.param);
  const groups = myGroups();
  return `
  <div class="page-head"><div><h2>Nhóm</h2><p>Chi tiêu chung nhiều người, tách riêng khỏi sổ chung 2 người.${esc(groupQuotaHint())}</p></div>
    <div class="actions"><button class="btn primary" type="button" ${A('openCreateGroup')}>+ Tạo nhóm</button></div></div>
  ${groups.length ? `<div class="grid cards">${groups.map(g => {
    const bal = myGroupBalance(g.id);
    const cls = bal === 0 ? '' : (bal > 0 ? 'credit' : 'debit');
    const sign = bal === 0 ? '' : (bal > 0 ? '+' : '−');
    return `<div class="panel card-link" tabindex="0" role="link" ${A('go', 'groups', g.id)}><div class="body">
      <div class="kv"><span class="u-c-text-semi">${esc(g.name)}</span>
      <span class="tag">${activeGroupMembers(g).length} thành viên</span></div>
      <div class="kv"><span>Số dư của bạn</span><b class="num priv-num ${cls}">${bal === 0 ? 'Đã cân bằng' : sign + vnd(Math.abs(bal))}</b></div>
    </div></div>`;
  }).join('')}</div>`
    : `<div class="panel"><div class="empty"><div class="empty-ic">${svgIc('ic-users', 18)}</div><b>Chưa có nhóm nào</b>Tạo nhóm để chia chi tiêu với nhiều bạn bè cùng lúc.</div></div>`}`;
}

function groupNetBalances(gid){
  const g = groupById(gid);
  const nets = Object.create(null);
  if (g){
    for (const u of activeGroupMembers(g)) nets[u] = 0;
  }
  for (const gt of groupTxnsOf(gid)){
    const parts = gt.participants || {};
    const ps = gt.paid_status || {};
    const shares = gt.shares || {};
    if (!(gt.paid_by in nets)) nets[gt.paid_by] = 0;
    for (const u of Object.keys(parts)){
      if (!parts[u] || u === gt.paid_by) continue;
      const st = ps[u];
      if (st && st.confirmed) continue;
      const sh = Number(shares[u] || 0);
      if (sh > 0){
        if (!(u in nets)) nets[u] = 0;
        nets[gt.paid_by] += sh;
        nets[u] -= sh;
      }
    }
  }
  return nets;
}

function onGrpTxnSearchInput(val){
  uiFilter.groupQ = String(val || '');
  const listEl = el('grpTxnListWrap');
  if (listEl && route.path === 'groups' && route.param){
    listEl.innerHTML = renderGroupTxnListHTML(route.param);
  }
}

function clearGrpTxnSearch(){
  uiFilter.groupQ = '';
  const inp = el('grpTxnSearch');
  if (inp) inp.value = '';
  const listEl = el('grpTxnListWrap');
  if (listEl && route.path === 'groups' && route.param){
    listEl.innerHTML = renderGroupTxnListHTML(route.param);
  }
}

function renderGroupTxnListHTML(gid){
  const all = groupTxnsOf(gid);
  const q = V.fold(uiFilter.groupQ || '');
  const filtered = q
    ? all.filter(gt => V.fold(gt.title + ' ' + nameOf(gt.paid_by) + ' ' + (CAT_VI[gt.category] || gt.category)).includes(q))
    : all;
  if (!filtered.length){
    return q
      ? `<div class="empty"><b>Không tìm thấy khoản chi khớp “${esc(uiFilter.groupQ)}”</b><button class="btn sm u-mt-8" type="button" ${A('clearGrpTxnSearch')}>Xóa bộ lọc</button></div>`
      : `<div class="empty"><div class="empty-ic">${svgIc('ic-list', 18)}</div><b>Chưa có khoản chi nào</b>Ghi khoản đầu tiên cho nhóm này.</div>`;
  }
  return filtered.map(gt => groupTxnCard(gt)).join('');
}

function vGroupDetail(gid){
  const g = groupById(gid);
  if (!g || (!isAdmin() && !isGroupMember(g, me.username)))
    return `<div class="panel"><div class="empty"><div class="empty-ic">${svgIc('ic-alert', 18)}</div><b>Không tìm thấy nhóm</b>
    <div class="u-mt-12"><a class="btn sm" href="#/groups">Quay lại danh sách nhóm</a></div></div></div>`;
  const txns = groupTxnsOf(gid);
  const bal = myGroupBalance(gid);
  const members = activeGroupMembers(g);
  const nets = groupNetBalances(gid);
  const plan = (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.simplifyGroupDebts === 'function')
    ? globalThis.MONEY_RUST.simplifyGroupDebts(nets)
    : [];
  return `
  <div class="page-head">
    <div><p class="u-mb-4-m0"><a href="#/groups" class="u-back-link">← Nhóm</a></p>
      <h2>${esc(g.name)}</h2><p>${members.length} thành viên · tạo bởi ${esc(nameOf(g.created_by))}</p></div>
    <div class="actions">${isGroupMember(g, me.username) ? `<button class="btn primary" type="button" ${A('openGroupTxn', gid)}>+ Ghi chi tiêu nhóm</button>` : ''}</div>
  </div>
  <section class="hero">
    <p class="who-line">Số dư của bạn trong nhóm</p>
    <p class="amount ${bal === 0 ? '' : (bal > 0 ? 'credit' : 'debit')}">${bal === 0 ? vnd(0) : (bal > 0 ? '+' : '−') + vnd(Math.abs(bal))}</p>
    <p class="sub">${bal === 0 ? 'Bạn không nợ ai và không ai nợ bạn trong nhóm này.'
      : (bal > 0 ? 'Các thành viên khác đang nợ bạn tổng cộng (được nhận).' : 'Bạn đang nợ các thành viên khác tổng cộng (phải trả).')}</p>
  </section>
  <section class="section panel"><h3>Đề xuất thanh toán tối giản (${plan.length})</h3><div class="body">
    ${plan.length ? plan.map(tr => `<div class="debt-plan-row">
      <span><b>${esc(nameOf(tr.from))}</b> → <b>${esc(nameOf(tr.to))}</b></span>
      <span class="u-iflex-g8"><b class="num">${vnd(tr.amount)}</b>
      <button class="btn sm" type="button" ${A('copyTransferNote', 'Nhom ' + g.name, tr.amount)}>Chép CK</button></span></div>`).join('')
      : `<p class="hint u-m-0">Mọi khoản trong nhóm đã cân bằng, không cần chuyển thêm.</p>`}
  </div></section>
  <section class="section panel"><h3>Thành viên</h3><div class="body">
    ${members.map(u => `<div class="kv"><span>${esc(nameOf(u))}${g.members[u].role === 'OWNER' ? ' · chủ nhóm' : ''}${u === me.username ? ' · bạn' : ''}</span><b class="num priv-num ${(nets[u] || 0) === 0 ? '' : (nets[u] > 0 ? 'credit' : 'debit')}">${(nets[u] || 0) === 0 ? '0 ₫' : (nets[u] > 0 ? '+' : '−') + vnd(Math.abs(nets[u]))}</b></div>`).join('')}
  </div></section>
  <section class="section panel">
    <div class="panel-head">
      <h3>Chi tiêu nhóm (${txns.length})</h3>
      ${txns.length ? `<div class="search-wrap u-maxw-260">
        <span class="s-ic">${svgIc('ic-search', 14)}</span>
        <input class="input" id="grpTxnSearch" data-filter-ctrl="1" placeholder="Tìm khoản chi nhóm…" value="${esc(uiFilter.groupQ || '')}" data-on-input="onGrpTxnSearchInput">
      </div>` : ''}
    </div>
    <div class="body" id="grpTxnListWrap">${renderGroupTxnListHTML(gid)}</div>
  </section>`;
}

function groupTxnCard(gt){
  const g = groupById(gt.group_id);
  const others = (g ? activeGroupMembers(g) : Object.keys(gt.participants || {})).filter(u => u !== gt.paid_by);
  return `<div class="preview u-mb-10">
    <div class="row"><span><b class="u-c-text">${esc(gt.title)}</b> · ${esc(nameOf(gt.paid_by))} ứng ${vnd(gt.amount)}</span>
    <span class="meta">${fmtDate(gt.date)} · ${esc(CAT_VI[gt.category] || gt.category)} · Ghi bởi ${esc(nameOf(gt.created_by))}
      ${canDeleteGroupTxn(gt) ? ` · <button class="btn sm danger u-btn-xs" type="button" ${A('confirmDeleteGroupTxn', gt.id)}>Xóa</button>` : ''}
    </span></div>
    ${others.map(u => {
      const isIn = !!(gt.participants && gt.participants[u]);
      const p = (gt.paid_status || {})[u] || {};
      const share = gt.shares ? (gt.shares[u] || 0) : 0;
      const st = !isIn ? 'Không tham gia' : p.confirmed ? 'Đã xong' : p.paid ? 'Chờ xác nhận' : 'Chưa trả';
      const canTogg = canToggleGroupParticipant(gt) && (isAdmin() || me.username === u);
      return `<div class="row"><span>${esc(nameOf(u))}${isIn ? ` · phần ${vnd(share)}` : ''}</span>
      <span class="u-flex-wrap-g6">
        <span class="tag">${st}</span>
        ${canTogg ? `<button class="btn sm" type="button" ${A('toggleGroupParticipant', gt.id, u)}>${isIn ? 'Không tham gia' : 'Tham gia lại'}</button>` : ''}
        ${isIn && !p.confirmed && !p.paid && canMarkGroupPaid(gt, u) ? `<button class="btn sm primary" type="button" ${A('markGroupPaid', gt.id, u)}>Đã trả</button>` : ''}
        ${isIn && p.paid && !p.confirmed && canConfirmGroupPaid(gt, u) ? `<button class="btn sm primary" type="button" ${A('confirmGroupPaid', gt.id, u)}>Xác nhận nhận</button>
          <button class="btn sm" type="button" ${A('rejectGroupPaid', gt.id, u)}>Từ chối</button>` : ''}
      </span></div>`;
    }).join('')}
  </div>`;
}

/* =========================================================================
   V3 MỤC 4a & V4 [D-12, C-01, A-02, U-15] — Sổ tiết kiệm cá nhân
   ========================================================================= */
function mySavings(){ return me ? Data.savings.filter(s => s.username === me.username) : []; }
function savingsEntriesOf(sid){
  return [...Data.savings_entries].filter(e => !e._invalid && e.savings_id === sid)
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.created_at || '').localeCompare(a.created_at || ''));
}
function savingsBalance(sid){
  return Data.savings_entries.filter(e => !e._invalid && e.savings_id === sid)
    .reduce((sum, e) => sum + (e.type === 'DEPOSIT' ? e.amount : (e.type === 'WITHDRAW' ? -e.amount : 0)), 0);
}
function openNewSaving(){
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Mục tiêu tiết kiệm mới</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <div class="field"><label for="sv_name">Tên mục tiêu</label>
      <input class="input" id="sv_name" maxlength="60" placeholder="Mua xe máy" data-on-enter="doCreateSaving"></div>
    <div class="field"><label for="sv_target">Số tiền mục tiêu (VND, tùy chọn)</label>
      <input class="input num" id="sv_target" inputmode="numeric" placeholder="20.000.000" data-on-enter="doCreateSaving"></div>
    <div class="field"><label for="sv_note">Ghi chú (tùy chọn)</label>
      <input class="input" id="sv_note" maxlength="500" placeholder="" data-on-enter="doCreateSaving"></div>
    <div id="sv_err"></div>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('doCreateSaving')}>Tạo mục tiêu</button></footer>`);
  if (el('sv_name')) el('sv_name').focus();
}
async function doCreateSaving(_arg, _ctx){
  return once('doCreateSaving', async () => {
    const name = V.text(el('sv_name') ? el('sv_name').value : '', { max:60 });
    const tRes = V.moneyOptional(el('sv_target') ? el('sv_target').value : '');
    const note = V.text(el('sv_note') ? el('sv_note').value : '', { max:500 });
    if (!name){
      if (el('sv_err')) el('sv_err').innerHTML = `<div class="err">Cần nhập tên mục tiêu.</div>`;
      return;
    }
    if (!tRes.ok){
      if (el('sv_err')) el('sv_err').innerHTML = `<div class="err">${esc(tRes.error)}</div>`;
      return;
    }
    const sid = rid();
    await Store.set('savings', sid, {
      username: me.username, name, target_amount: tRes.value,
      note, created_at: now(), closed: false
    });
    await log('CREATE', 'saving', sid, { title: name });
    closeModal();
    toast('Đã tạo mục tiêu tiết kiệm');
  }, _ctx && _ctx.node);
}
function openSavingEntry(sid, type){
  const s = Data.savings.find(x => x.id === sid);
  if (!s || s.username !== me.username) return;
  if (s.closed) return toast('Mục tiêu này đã đóng. Hãy mở lại trước khi nạp hoặc rút.');
  if (!V.enum(type, ['DEPOSIT','WITHDRAW'])) return toast('Loại giao dịch không hợp lệ');
  const label = type === 'DEPOSIT' ? 'Nạp tiền' : 'Rút tiền';
  const maxDate = new Date(); maxDate.setDate(maxDate.getDate() + 366);
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">${label} · ${esc(s.name)}</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <div class="field"><label for="se_amt">Số tiền</label>
      <input class="input num" id="se_amt" inputmode="numeric" placeholder="500.000" data-on-enter="doSavingEntry" data-args="${esc(JSON.stringify([sid, type]))}"></div>
    <div class="field"><label for="se_date">Ngày</label>
      <input class="input" id="se_date" type="date" min="2000-01-01" max="${localISODate(maxDate)}" value="${localISODate()}" data-on-enter="doSavingEntry" data-args="${esc(JSON.stringify([sid, type]))}"></div>
    <div class="field"><label for="se_note">Ghi chú (tùy chọn)</label>
      <input class="input" id="se_note" maxlength="500" placeholder="" data-on-enter="doSavingEntry" data-args="${esc(JSON.stringify([sid, type]))}"></div>
    <div id="se_err"></div>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('doSavingEntry', sid, type)}>${label}</button></footer>`);
  if (el('se_amt')) el('se_amt').focus();
}
// [D-12] Kiểm tra chặt loại DEPOSIT/WITHDRAW, chặn khi mục tiêu đã đóng, ghi nhật ký DEPOSIT/WITHDRAW
async function doSavingEntry(sid, type, _ctx){
  return once('doSavingEntry:' + sid, async () => {
    if (!V.enum(type, ['DEPOSIT','WITHDRAW'])) return toast('Loại giao dịch không hợp lệ');
    const s = Data.savings.find(x => x.id === sid);
    if (!s || s.username !== me.username) return toast('Không có quyền');
    const freshGoal = await Store.get('savings/' + sid);
    if (!freshGoal.exists || freshGoal.data.closed){
      if (el('se_err')) el('se_err').innerHTML = `<div class="err">Mục tiêu này đã đóng, không thể nạp hoặc rút.</div>`;
      return;
    }
    const mRes = V.money(el('se_amt') ? el('se_amt').value : '');
    const rawDate = (el('se_date') && el('se_date').value) ? el('se_date').value : localISODate();
    const dateRes = V.date(rawDate);
    if (!mRes.ok || !dateRes.ok){
      const msg = !mRes.ok ? mRes.error : dateRes.error;
      if (el('se_err')) el('se_err').innerHTML = `<div class="err">${esc(msg)}</div>`;
      return;
    }
    const amount = mRes.value;
    if (type === 'WITHDRAW' && amount > savingsBalance(sid)){
      if (el('se_err')) el('se_err').innerHTML = `<div class="err">Không đủ số dư để rút (hiện có ${vnd(savingsBalance(sid))}).</div>`;
      return;
    }
    const eid = rid();
    await Store.set('savings_entries', eid, {
      savings_id: sid, username: me.username, amount, type,
      date: dateRes.value, note: V.text(el('se_note') ? el('se_note').value : '', { max:500 }), created_at: now()
    });
    await log(type, 'saving_entry', eid, { title: s.name, amount });
    closeModal();
    toast(type === 'DEPOSIT' ? 'Đã nạp tiền' : 'Đã rút tiền');
  }, _ctx && _ctx.node);
}
async function closeSaving(sid, targetClosed, _ctx){
  return once('closeSaving:' + sid, async () => {
    const s = Data.savings.find(x => x.id === sid);
    if (!s || s.username !== me.username) return;
    const nextState = typeof targetClosed === 'boolean' ? targetClosed : !s.closed;
    await Store.update('savings/' + sid, { closed: nextState });
    toast(nextState ? 'Đã đóng mục tiêu' : 'Đã mở lại mục tiêu');
  }, _ctx && _ctx.node);
}
function vSavings(){
  const list = mySavings();
  const totalSaved = list.reduce((sum, s) => sum + savingsBalance(s.id), 0);
  const openGoals = list.filter(s => !s.closed);
  const totalTarget = openGoals.reduce((sum, s) => sum + (s.target_amount || 0), 0);
  const overallPct = totalTarget > 0 ? Math.min(100, Math.max(0, Math.round(totalSaved / totalTarget * 100))) : 0;
  return `
  <div class="page-head"><div><h2>Sổ tiết kiệm</h2><p>Mục tiêu tiết kiệm của riêng bạn, không liên quan tới sổ chung.</p></div>
    <div class="actions"><button class="btn primary" type="button" ${A('openNewSaving')}>+ Mục tiêu mới</button></div></div>
  ${list.length ? `<div class="grid cards u-mb-14">
    ${stat('Tổng đã tích lũy', vnd(totalSaved), 'credit')}
    ${stat('Tổng mục tiêu đang mở', totalTarget ? vnd(totalTarget) : 'Không giới hạn')}
    ${stat('Hoàn thành chung', totalTarget ? `${overallPct}% (${openGoals.length} mục tiêu mở)` : `${openGoals.length} mục tiêu mở`)}
  </div>` : ''}
  ${list.length ? `<div class="grid cards">${list.map(s => {
    const bal = savingsBalance(s.id);
    const pct = s.target_amount ? Math.min(100, Math.max(0, Math.round(bal / s.target_amount * 100))) : 0;
    const entries = savingsEntriesOf(s.id);
    return `<div class="panel"><div class="body">
      <div class="kv"><span class="u-c-text-semi">${esc(s.name)}${s.closed ? ' <span class="tag">Đã đóng</span>' : ''}</span></div>
      <div class="kv"><span>Tiến độ</span><b class="num priv-num">${vnd(bal)}${s.target_amount ? ' / ' + vnd(s.target_amount) : ''}</b></div>
      ${s.target_amount ? `<div class="progress" role="progressbar" aria-label="Tiến độ ${esc(s.name)}" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar" data-pct="${pct}"></div></div>` : ''}
      ${s.note ? `<p class="hint u-mt-10">${esc(s.note)}</p>` : ''}
      <div class="actions u-mt-12">
        ${!s.closed ? `<button class="btn sm" type="button" ${A('openSavingEntry', s.id, 'DEPOSIT')}>Nạp</button>
        <button class="btn sm" type="button" ${A('openSavingEntry', s.id, 'WITHDRAW')}>Rút</button>` : ''}
        <button class="btn sm" type="button" ${A('closeSaving', s.id, !s.closed)}>${s.closed ? 'Mở lại' : 'Đóng'}</button>
      </div>
      ${entries.length ? `<div class="tbl-wrap u-mt-12"><table class="resp-tbl"><thead><tr><th>Ngày</th><th>Loại</th><th class="num">Số tiền</th></tr></thead>
        <tbody>${entries.slice(0, 6).map(e => `<tr><td class="meta num" data-label="Ngày">${fmtDate(e.date)}</td>
        <td data-label="Loại">${e.type === 'DEPOSIT' ? 'Nạp' : 'Rút'}</td><td class="num" data-label="Số tiền">${vnd(e.amount)}</td></tr>`).join('')}</tbody></table></div>` : ''}
    </div></div>`;
  }).join('')}</div>`
    : `<div class="panel"><div class="empty"><div class="empty-ic">${svgIc('ic-piggy', 18)}</div><b>Chưa có mục tiêu nào</b>Tạo mục tiêu đầu tiên để bắt đầu tiết kiệm.</div></div>`}`;
}

/* =========================================================================
   V3 MỤC 4b & V4 [D-09, L-03, A-02, T-01, U-15] — Ngân sách chi tiêu cá nhân
   ========================================================================= */
function myTxnsAllPairs(){
  if (!me) return [];
  return Data.txns.filter(t => {
    if (t._invalid) return false;
    const [a, b] = Pair.members(pairIdOf(t));
    return a === me.username || b === me.username;
  });
}
function budgetSpent(month, category){
  return myTxnsAllPairs()
    .filter(t => monthKeyOf(t.date || t.created_at) === month && (CATEGORIES.includes(t.category) ? t.category : 'Other') === category)
    .reduce((sum, t) => sum + (split(t.amount, t.paid_by, pairIdOf(t))[me.username] || 0), 0);
}
function budgetOf(month, category){
  return Data.budgets.find(b => b.username === me.username && b.month === month && b.category === category);
}
function onBudgetMonthChange(val){
  const mRes = V.month(val);
  if (!mRes.ok) return toast(mRes.error);
  uiFilter.budgetMonth = mRes.value;
  scheduleRender({ forceMain:true });
}
async function saveBudget(category, val){
  return once('saveBudget:' + category, async () => {
    if (!V.enum(category, CATEGORIES)) return toast('Danh mục không hợp lệ');
    const rawMonth = uiFilter.budgetMonth || localMonthKey();
    const mRes = V.month(rawMonth);
    if (!mRes.ok) return toast(mRes.error);
    const aRes = V.moneyOptional(val);
    if (!aRes.ok) return toast(aRes.error);
    const month = mRes.value;
    const id = `${me.username}_${month}_${category}`;
    await Store.set('budgets', id, {
      username: me.username, month, category, limit_amount: aRes.value, created_at: now()
    });
    _formDirty = false;
    scheduleRender({ forceMain:true });
    toast(aRes.value > 0 ? 'Đã lưu hạn mức' : 'Đã xóa hạn mức');
  });
}
async function saveBudgetInput(_arg, ctx){
  if (!ctx || !ctx.node) return;
  const cat = ctx.node.getAttribute('data-cat');
  const val = ctx.node.value;
  try { ctx.node.blur(); } catch (_){}
  await saveBudget(cat, val);
}

function vBudget(){
  const rawMonth = uiFilter.budgetMonth || localMonthKey();
  const month = V.month(rawMonth).ok ? rawMonth : localMonthKey();
  // V9: Tính chi tiêu cả 7 danh mục chỉ trong 1 lượt duyệt (single-pass O(N))
  const spentByCat = Object.create(null);
  for (const t of myTxnsAllPairs()){
    if (monthKeyOf(t.date || t.created_at) !== month) continue;
    const c = CATEGORIES.includes(t.category) ? t.category : 'Other';
    spentByCat[c] = (spentByCat[c] || 0) + (split(t.amount, t.paid_by, pairIdOf(t))[me.username] || 0);
  }
  const rows = CATEGORIES.map(c => {
    const b = budgetOf(month, c);
    const limit = b ? b.limit_amount : 0;
    const spent = spentByCat[c] || 0;
    const pct = limit ? Math.min(100, Math.max(0, Math.round(spent / limit * 100))) : 0;
    return { c, limit, spent, pct, over: limit > 0 && spent > limit, near: limit > 0 && spent <= limit && pct >= 80 };
  });
  const totalSpent = rows.reduce((s, r) => s + r.spent, 0);
  const totalLimit = rows.reduce((s, r) => s + r.limit, 0);
  const warnCount = rows.filter(r => r.over || r.near).length;
  return `
  <div class="page-head"><div><h2>Ngân sách</h2>
    <p>Hạn mức chi tiêu theo danh mục. Ngân sách tính trên các sổ chung 2 người, chưa gồm chi tiêu nhóm.</p></div>
    <div class="actions"><input class="input u-w-auto" type="month" value="${esc(month)}"
      data-on-change="onBudgetMonthChange" aria-label="Chọn tháng ngân sách"></div></div>
  <div class="grid cards u-mb-14">
    ${stat('Tổng chi tháng ' + month, vnd(totalSpent))}
    ${stat('Tổng hạn mức đã đặt', totalLimit ? vnd(totalLimit) : 'Chưa đặt')}
    ${stat('Danh mục cần lưu ý', warnCount ? `${warnCount} mục >=80%` : 'Trong tầm kiểm soát', warnCount ? 'debit' : 'credit')}
  </div>
  <div class="grid cards">
  ${rows.map(r => `
    <div class="panel"><div class="body">
      <div class="kv"><span>${catBadge(r.c)} ${r.over ? '<span class="tag dispute">Vượt hạn mức</span>' : (r.near ? '<span class="tag warn">Sắp chạm mức</span>' : '')}</span>
      <b class="num priv-num u-c-${r.over ? 'debit' : 'text'}">${vnd(r.spent)}${r.limit ? ' / ' + vnd(r.limit) : ''}</b></div>
      <div class="progress" role="progressbar" aria-label="Ngân sách ${esc(CAT_VI[r.c])}" aria-valuenow="${r.pct}" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar ${r.over ? 'over' : ''}" data-pct="${r.pct}"></div></div>
      <div class="field u-mt12-mb0"><label>Hạn mức tháng này (Enter để lưu)</label>
        <input class="input num" inputmode="numeric" data-no-chips="1" placeholder="Chưa đặt" value="${r.limit ? fmtInputNum(r.limit) : ''}"
          data-on-change="saveBudget" data-on-enter="saveBudgetInput" data-cat="${esc(r.c)}"></div>
    </div></div>`).join('')}
  </div>`;
}
/* ===== /V4 ===== */
/* ===== V4 · [L-04, L-06, L-07, D-05, F-02, F-03, F-07, F-08, F-11] Quản trị, Toàn vẹn, Backup v2 & Khởi động ===== */

async function readConfigDoc(id){
  try {
    const d = await Store.get('config/' + id);
    return d.exists ? d.data : null;
  } catch (_){ return null; }
}

// [L-07, C-01] Migration pair_id: chỉ cập nhật đúng trường {pair_id:'duy_nguyen'}, chỉ chạy thủ công bởi ADMIN
async function runPairIdBackfill(){
  const map = {};
  let n = 0;
  const collectRaw = (rawObj, col) => {
    if (!rawObj || typeof rawObj !== 'object') return 0;
    let count = 0;
    for (const [id, row] of Object.entries(rawObj)){
      if (!id || !row || typeof row !== 'object' || row.pair_id) continue;
      map[`${col}/${id}/pair_id`] = 'duy_nguyen';
      count++;
    }
    return count;
  };
  const [rawTxnsSnap, rawStlSnap] = await Promise.all([
    Store.get('txns').catch(() => ({ exists: false, data: null })),
    Store.get('settlements').catch(() => ({ exists: false, data: null }))
  ]);
  const hasRawT = !!(rawTxnsSnap && rawTxnsSnap.exists && rawTxnsSnap.data && typeof rawTxnsSnap.data === 'object');
  const hasRawS = !!(rawStlSnap && rawStlSnap.exists && rawStlSnap.data && typeof rawStlSnap.data === 'object');
  if (hasRawT || hasRawS){
    if (hasRawT) n += collectRaw(rawTxnsSnap.data, 'txns');
    if (hasRawS) n += collectRaw(rawStlSnap.data, 'settlements');
  } else {
    for (const t of Data.txns){
      if (!t || !t.id || t.pair_id) continue;
      map[`txns/${t.id}/pair_id`] = 'duy_nguyen';
      n++;
    }
    for (const s of Data.settlements){
      if (!s || !s.id || s.pair_id) continue;
      map[`settlements/${s.id}/pair_id`] = 'duy_nguyen';
      n++;
    }
  }
  if (n > 0){
    try {
      await Store.multi(map);
    } catch (_){
      let okCount = 0;
      for (const [path, val] of Object.entries(map)){
        const slash = path.indexOf('/');
        if (slash <= 0) continue;
        try {
          await Store.set(path.slice(0, slash), path.slice(slash + 1), val);
          okCount++;
        } catch (_2){}
      }
      return okCount;
    }
  }
  return n;
}

async function forceMigrate(_arg, _ctx){
  return once('forceMigrate', async () => {
    if (!await assertFreshRole(['ADMIN'])) return;
    if (!Data.ready) return toast('Dữ liệu đang tải, vui lòng thử lại sau vài giây');
    if (!_backupDownloadedThisSession){
      return toast('Vui lòng bấm “Tải backup JSON” trong phiên này trước khi chạy migration');
    }
    const n = await runPairIdBackfill();
    await Store.update('config/migration', { pair_id_v1:true, at:now(), by:me.username, patched:n });
    toast(n ? `Đã gán pair_id cho ${n} bản ghi` : 'Mọi bản ghi đã có pair_id');
    scheduleRender({ forceMain:true });
  }, _ctx && _ctx.node);
}

async function computeBackupKeyedHmac(secretStr, checksumHex){
  const keyStr = 'sochung-backup-hmac-v2|' + String(secretStr || '');
  const msgStr = 'backup-v2|' + String(checksumHex || '').toLowerCase();
  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.hmacSha256HexSync === 'function'){
    const h = globalThis.MONEY_RUST.hmacSha256HexSync(keyStr, msgStr);
    if (h && /^[0-9a-f]{64}$/i.test(h)) return 'hmac-sha256:' + h.toLowerCase();
  }
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(msgStr));
  const hex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  return 'hmac-sha256:' + hex;
}

// [F-08, 8.2, V12] Backup v2: có schema_version, app_version, counts, checksum SHA-256 + keyed HMAC-SHA256, tuyệt đối KHÔNG chứa config/auth
async function exportBackup(_arg, _ctx){
  return once('exportBackup', async () => {
    if (!await assertFreshRole(['ADMIN'])) return;
    const cleanRows = rows => (rows || []).map(r => {
      const c = { ...r };
      delete c._invalid;
      return c;
    });
    let allActivity = Data.activity;
    if (Store.db){
      try {
        const fullAct = await Store.get('activity');
        if (fullAct.exists && fullAct.data && typeof fullAct.data === 'object'){
          allActivity = Object.entries(fullAct.data).map(([id, v]) => ({ id, ...(v && typeof v === 'object' ? v : {}) }));
        }
      } catch (_){}
    }
    const payload = {
      users: cleanRows(Data.users),
      friendships: cleanRows(Data.friendships),
      txns: cleanRows(Data.txns),
      settlements: cleanRows(Data.settlements),
      messages: cleanRows(Data.messages),
      activity: cleanRows(allActivity),
      groups: cleanRows(Data.groups),
      group_txns: cleanRows(Data.group_txns),
      savings: cleanRows(Data.savings),
      savings_entries: cleanRows(Data.savings_entries),
      budgets: cleanRows(Data.budgets),
      trash: cleanRows(Data.trash)
    };
    const counts = {};
    for (const [k, arr] of Object.entries(payload)) counts[k] = arr.length;
    const rawPayloadStr = JSON.stringify(payload);
    const checksum = await sha(rawPayloadStr);
    let deviceHmac = null;
    if (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC && typeof globalThis.MONEY_SEC.signPayload === 'function'){
      try { deviceHmac = await globalThis.MONEY_SEC.signPayload('backup-v2|' + checksum); } catch (_){}
    }
    let authHmac = null;
    try {
      const adminSecret = me ? await userCredHash(me.username) : null;
      if (adminSecret) authHmac = await computeBackupKeyedHmac(adminSecret, checksum);
    } catch (_){}
    const dump = {
      schema_version: 2,
      app_version: APP_VERSION,
      exported_at: now(),
      exported_by: me ? me.username : null,
      counts,
      checksum,
      ...(authHmac || deviceHmac ? { hmac_alg: 'HMAC-SHA256' } : {}),
      ...(deviceHmac ? { device_hmac: deviceHmac } : {}),
      ...(authHmac ? { auth_hmac: authHmac } : {}),
      ...payload
    };
    if (typeof document !== 'undefined' && typeof document.createElement === 'function' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'){
      const blob = new Blob([JSON.stringify(dump, null, 2)], { type:'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `sochung-backup-${localISODate()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }
    _backupDownloadedThisSession = true;
    toast('Đã tải file backup JSON (v2)');
    return dump;
  }, _ctx && _ctx.node);
}

// [F-08] Nhập backup ở chế độ CHỈ THÊM BẢN GHI CHƯA CÓ (additive-only), xem trước & xác nhận 2 lần
let _pendingImportMap = null;
let _pendingImportSummary = null;

function openImportBackupModal(){
  if (!isAdmin()) return toast('Chỉ quản trị viên');
  _pendingImportMap = null;
  _pendingImportSummary = null;
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Nhập backup JSON (Chỉ thêm mới)</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <p class="hint u-mt-0">Chế độ an toàn: chỉ thêm các bản ghi có ID <b>chưa tồn tại</b> trên hệ thống, tuyệt đối không ghi đè hay xóa bản ghi đang có.</p>
    <div class="field"><label for="imp_file">Chọn file backup (.json)</label>
      <input class="input" id="imp_file" type="file" accept="application/json,.json" data-on-change="onImportFileSelected"></div>
    <div id="imp_preview"></div>
    <div id="imp_err"></div>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Đóng</button></footer>`);
}

async function onImportFileSelected(_val, ctx){
  const input = (ctx && ctx.node) || el('imp_file');
  if (!input || !input.files || !input.files[0]) return;
  try {
    const text = await input.files[0].text();
    const json = (typeof globalThis !== 'undefined' && globalThis.MONEY_SEC)
      ? globalThis.MONEY_SEC.safeJsonParse(text)
      : JSON.parse(text);
    const cols = ['users','friendships','txns','settlements','messages','activity','groups','group_txns','savings','savings_entries','budgets','trash'];

    // V9 + V12: Xác thực checksum SHA-256 và chữ ký keyed HMAC-SHA256 cho file backup v2
    if (json && json.schema_version >= 2 && typeof json.checksum === 'string'){
      const payloadForCheck = {};
      for (const c of cols) payloadForCheck[c] = Array.isArray(json[c]) ? json[c] : [];
      const expectedCheck = await sha(JSON.stringify(payloadForCheck));
      if (!timingSafeEqualStr(expectedCheck.toLowerCase(), json.checksum.toLowerCase())){
        if (el('imp_err')) el('imp_err').innerHTML = `<div class="err">Cảnh báo: Mã kiểm tra toàn vẹn (checksum) của file backup không khớp — file có thể đã bị chỉnh sửa hoặc hỏng.</div>`;
        _pendingImportMap = null;
        _pendingImportSummary = null;
        return;
      }
      if (typeof json.auth_hmac === 'string' && json.auth_hmac.trim()){
        const exporterName = String(json.exported_by || (me && me.username) || '').trim().toLowerCase();
        const exporterSecret = exporterName ? await userCredHash(exporterName) : null;
        const exporterDoc = exporterName ? await getUserDoc(exporterName) : null;
        if (exporterSecret){
          const expectedHmac = await computeBackupKeyedHmac(exporterSecret, expectedCheck);
          const hmacOk = timingSafeEqualStr(expectedHmac.toLowerCase(), String(json.auth_hmac).toLowerCase());
          const pwRotatedAfter = !!(exporterDoc && exporterDoc.pw_changed_at && json.exported_at
            && Date.parse(exporterDoc.pw_changed_at) > Date.parse(json.exported_at));
          if (!hmacOk && !pwRotatedAfter){
            if (el('imp_err')) el('imp_err').innerHTML = `<div class="err">Chữ ký bảo mật HMAC của file backup không hợp lệ — từ chối nhập để chống file giả mạo.</div>`;
            _pendingImportMap = null;
            _pendingImportSummary = null;
            return;
          }
        }
      }
    }

    const normMap = {
      users: Norm.user, friendships: Norm.friendship, txns: Norm.txn, settlements: Norm.settlement,
      groups: Norm.group, group_txns: Norm.groupTxn, savings: Norm.saving,
      savings_entries: Norm.entry, budgets: Norm.budget
    };
    const map = {};
    const summary = [];
    let totalNew = 0;
    let skippedInvalid = 0;
    for (const c of cols){
      const arr = Array.isArray(json[c]) ? json[c] : [];
      const existingIds = new Set((Data[c] || []).map(x => x.id || x.username));
      let added = 0;
      for (const item of arr){
        if (!item || typeof item !== 'object') continue;
        const id = String(item.id || item.username || '').trim();
        const keyOk = (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && typeof globalThis.MONEY_RUST.isSafeFirebaseKey === 'function')
          ? globalThis.MONEY_RUST.isSafeFirebaseKey(id) && !RESERVED_USERNAMES.has(id.toLowerCase())
          : (!!id && !RESERVED_USERNAMES.has(id.toLowerCase()) && !/[.$#[\]/]/.test(id));
        if (!keyOk) { skippedInvalid++; continue; }
        if (existingIds.has(id)) continue;
        if (normMap[c]){
          const checked = normMap[c]({ ...item, id });
          if (!checked || checked._invalid){ skippedInvalid++; continue; }
        }
        const copy = { ...item };
        delete copy.id;
        delete copy._invalid;
        map[`${c}/${id}`] = sanitizeForFirebase(copy);
        existingIds.add(id);
        added++;
        totalNew++;
      }
      if (added > 0) summary.push(`${c}: +${added}`);
    }
    if (el('imp_err')) el('imp_err').innerHTML = skippedInvalid ? `<div class="notice">Đã bỏ qua ${skippedInvalid} bản ghi không đạt chuẩn toàn vẹn.</div>` : '';
    _pendingImportMap = map;
    _pendingImportSummary = { totalNew, details: summary };
    const box = el('imp_preview');
    if (box){
      if (!totalNew){
        box.innerHTML = `<div class="preview"><div class="row"><span>Không có bản ghi mới nào cần thêm (tất cả ID đã tồn tại).</span></div></div>`;
      } else {
        box.innerHTML = `<div class="preview">
          <div class="row"><span>Tổng bản ghi mới sẽ thêm</span><b class="num">${totalNew}</b></div>
          <div class="row"><span>Chi tiết</span><span>${esc(summary.join(', '))}</span></div>
          <div class="u-mt-10">
            <label class="check-item"><input type="checkbox" id="imp_confirm1"> Tôi đã kiểm tra số lượng bản ghi mới ở trên</label>
            <label class="check-item u-mt-6"><input type="checkbox" id="imp_confirm2"> Tôi xác nhận lần 2 muốn thêm các bản ghi này</label>
          </div>
          <div class="u-mt-12"><button class="btn primary wide" type="button" ${A('executeImportBackup')}>Thực hiện nhập ${totalNew} bản ghi</button></div>
        </div>`;
      }
    }
  } catch (e){
    if (el('imp_err')) el('imp_err').innerHTML = `<div class="err">File JSON không hợp lệ: ${esc(e.message || '')}</div>`;
  }
}

async function executeImportBackup(_arg, _ctx){
  return once('executeImportBackup', async () => {
    if (!await assertFreshRole(['ADMIN']) || !_pendingImportMap || !_pendingImportSummary) return;
    const c1 = el('imp_confirm1') && el('imp_confirm1').checked;
    const c2 = el('imp_confirm2') && el('imp_confirm2').checked;
    if (!c1 || !c2){
      if (el('imp_err')) el('imp_err').innerHTML = `<div class="err">Vui lòng tích đủ cả 2 ô xác nhận trước khi nhập.</div>`;
      return;
    }
    await Store.multi(_pendingImportMap);
    await log('CREATE', 'backup_import', rid(), { title: `Nhập +${_pendingImportSummary.totalNew} bản ghi từ backup` });
    const count = _pendingImportSummary.totalNew;
    _pendingImportMap = null;
    _pendingImportSummary = null;
    closeModal();
    toast(`Đã thêm ${count} bản ghi mới từ backup`);
  }, _ctx && _ctx.node);
}

// [F-07] Khôi phục bản ghi từ trash (chỉ tạo lại nếu ID gốc chưa tồn tại)
async function restoreTrashItem(trashId, _ctx){
  return once('restoreTrash:' + trashId, async () => {
    if (!await assertFreshRole(['ADMIN'])) return;
    const tr = Data.trash.find(x => x.id === trashId);
    if (!tr || !tr.data) return toast('Không tìm thấy dữ liệu trong thùng rác');
    const col = tr.kind === 'group_txn' ? 'group_txns' : 'txns';
    const origId = tr.original_id || tr.id;
    const res = await Store.createIfAbsent(`${col}/${origId}`, tr.data);
    if (!res.created) return toast('ID gốc đã tồn tại, không ghi đè');
    await Store.del('trash', trashId);
    await log('RESTORE', tr.kind || 'transaction', origId, { title: tr.data.title || origId });
    toast('Đã khôi phục bản ghi thành công');
  }, _ctx && _ctx.node);
}

// [F-03 + V9] Kiểm tra toàn vẹn dữ liệu toàn hệ thống O(N + M) (Rust WASM hoặc Hash Join)
function runDataIntegrityAudit(){
  let issues = [];
  let infoNotes = [];

  if (typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && globalThis.MONEY_RUST.isWasmLoaded()){
    const wAudit = globalThis.MONEY_RUST.auditIntegrity(Data.txns, Data.settlements, Data.savings, Data.savings_entries);
    if (wAudit){
      issues = wAudit.issues;
      infoNotes = wAudit.infoNotes;
    }
  } else {
    for (const t of Data.txns){
      if (t._invalid && t._invalid.length){
        issues.push(`Giao dịch [${t.id}] “${t.title}”: lỗi định dạng (${t._invalid.join(', ')})`);
      }
      const linkedStls = (Idx.settlementsByTxn && Idx.settlementsByTxn[t.id]) || [];
      let confirmedSum = 0;
      for (const s of linkedStls){
        if (!s._invalid && settlementStatus(s) === 'CONFIRMED') confirmedSum += s.amount;
      }
      if ((t.repaid || 0) !== confirmedSum){
        infoNotes.push(`Giao dịch [${t.id}] “${t.title}”: repaid (${vnd(t.repaid || 0)}) khác tổng settlement CONFIRMED (${vnd(confirmedSum)}) — thông tin tham khảo.`);
      }
    }
    for (const s of Data.settlements){
      if (s._invalid && s._invalid.length){
        issues.push(`Settlement [${s.id}]: lỗi định dạng (${s._invalid.join(', ')})`);
      }
      const t = (Idx.txnById && Idx.txnById[s.transaction_id]) || null;
      const st = settlementStatus(s);
      if (st === 'PENDING' && !t){
        issues.push(`Settlement PENDING [${s.id}] (${vnd(s.amount)}) trỏ tới giao dịch không còn tồn tại [${s.transaction_id}].`);
      }
      if (st === 'PENDING' && t && s.amount > remainOf(t)){
        issues.push(`Settlement PENDING [${s.id}] (${vnd(s.amount)}) vượt phần còn nợ (${vnd(remainOf(t))}) của giao dịch “${t.title}”.`);
      }
      if (st === 'PENDING' && t && t.applied_settlements && t.applied_settlements[s.id]){
        issues.push(`Settlement PENDING [${s.id}] đã có dấu applied trên giao dịch [${t.id}] (cần bấm xác nhận lại để đồng bộ).`);
      }
    }
    const savingIds = new Set(Data.savings.map(s => s.id));
    for (const e of Data.savings_entries){
      if (!savingIds.has(e.savings_id)){
        issues.push(`Bản ghi tiết kiệm [${e.id}] (${vnd(e.amount)}) mồ côi (không tìm thấy mục tiêu [${e.savings_id}]).`);
      }
    }
  }
  for (const f of Data.friendships){
    if (f._invalid && f._invalid.length){
      issues.push(`Friendship [${f.id}]: sai định dạng ID cặp (${f.user_a}, ${f.user_b}).`);
    }
  }
  for (const gt of Data.group_txns){
    if (gt._invalid && gt._invalid.length){
      issues.push(`Khoản chi nhóm [${gt.id}] “${gt.title}”: ${gt._invalid.join(', ')}.`);
    }
  }
  // Kiểm tra điểm cuối của netSeries so với netBalance() trên sổ đang mở [D-06]
  if (peer){
    const ns = netSeries(lastMonths(6));
    const endVal = ns.length ? ns[ns.length - 1].value : 0;
    const nb = netBalance();
    if (endVal !== nb){
      infoNotes.push(`Sổ đang mở (${me.username} ↔ ${peer}): điểm cuối biểu đồ 6 tháng (${vnd(endVal)}) khác số dư hiện tại (${vnd(nb)}) — có thể do giao dịch có ngày trong tương lai hoặc settlement cũ.`);
    }
  }
  return { issues, infoNotes };
}

// Hiển thị mật khẩu tạm 1 lần trong hộp thoại có nút Sao chép [S-04, F-02]
let _lastTempPw = '';
function showTempPasswordModal(title, username, tempPw){
  _lastTempPw = tempPw;
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">${esc(title)}</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <p class="u-c-muted-mt0">Mật khẩu tạm cho tài khoản <b>${esc(username)}</b> chỉ hiển thị <b>đúng một lần này</b>. Hãy sao chép và gửi cho người dùng (họ sẽ được yêu cầu đổi mật khẩu ngay khi đăng nhập):</p>
    <div class="preview u-flex-between-g12">
      <b class="num u-temp-pw">${esc(tempPw)}</b>
      <button class="btn sm primary" type="button" ${A('copyTempPw')}>Sao chép</button>
    </div>
  </div>
  <footer><button class="btn primary" type="button" ${A('closeModal')}>Đã lưu lại</button></footer>`);
}
async function copyTempPw(){
  if (!_lastTempPw) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText){
      await navigator.clipboard.writeText(_lastTempPw);
      toast('Đã sao chép mật khẩu tạm');
    } else {
      toast('Hãy bôi đen và sao chép mật khẩu trên màn hình');
    }
  } catch (_){
    toast('Hãy bôi đen và sao chép mật khẩu trên màn hình');
  }
}

// [F-02, S-04] Đặt lại mật khẩu cho tài khoản quên mật khẩu
function openResetPw(uname){
  const u = Data.usersById[uname];
  if (!u || !canResetPwOf(u)) return toast('Bạn không có quyền đặt lại mật khẩu cho tài khoản này');
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Đặt lại mật khẩu · ${esc(nameOf(uname))}</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <p class="u-c-muted-mt0">Hệ thống sẽ sinh một mật khẩu tạm ngẫu nhiên 10 ký tự cho tài khoản <b>${esc(uname)}</b>, đăng xuất các phiên cũ và yêu cầu người dùng đổi mật khẩu ở lần đăng nhập kế tiếp.</p>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('doResetPw', uname)}>Sinh mật khẩu tạm mới</button></footer>`);
}

async function doResetPw(uname, _ctx){
  return once('doResetPw:' + uname, async () => {
    if (!await assertFreshRole(['ADMIN', 'SSS_VIP'])) return;
    const fresh = await getUserDoc(uname);
    if (!fresh || !canResetPwOf(fresh)) return toast('Không có quyền đặt lại mật khẩu tài khoản này');
    const tempPw = generateTempPassword(10);
    const hash = await makePasswordHash(tempPw);
    const ts = now();
    await Store.tx('config/auth_epochs/' + uname, cur => {
      const n = Math.trunc(Number(cur) || 0);
      return Math.min(1000000, n + 1);
    });
    await saveUserCred(uname, hash);
    await Store.update('users/' + uname, { must_change_pw: true, pw_changed_at: ts });
    await log('EDIT', 'user', uname, { title: `Đặt lại mật khẩu tạm cho ${uname}`, acted_as_admin: true, on_behalf_of: uname });
    showTempPasswordModal('Mật khẩu tạm mới', uname, tempPw);
  }, _ctx && _ctx.node);
}

// [S-04, 8.3, V11] Bật/tắt cờ nâng cấp băm mật khẩu PBKDF2-SHA256 & Argon2id
async function togglePwUpgradeFlag(_arg, _ctx){
  return once('togglePwUpgradeFlag', async () => {
    if (!await assertFreshRole(['ADMIN'])) return;
    const cur = isPwUpgradeEnabled();
    const next = !cur;
    await Store.update('config/flags', { pw_upgrade: next, updated_at: now(), updated_by: me.username });
    if (!Data.config.flags) Data.config.flags = {};
    Data.config.flags.pw_upgrade = next;
    toast(next ? 'Đã bật nâng cấp băm PBKDF2-SHA256' : 'Đã tắt cờ nâng cấp PBKDF2 (giữ SHA-256 tương thích ngược)');
    scheduleRender({ forceMain:true });
  }, _ctx && _ctx.node);
}
async function toggleArgon2UpgradeFlag(_arg, _ctx){
  return once('toggleArgon2UpgradeFlag', async () => {
    if (!await assertFreshRole(['ADMIN'])) return;
    const cur = isArgon2UpgradeEnabled();
    const next = !cur;
    await Store.update('config/flags', { pw_upgrade_argon2: next, updated_at: now(), updated_by: me.username });
    if (!Data.config.flags) Data.config.flags = {};
    Data.config.flags.pw_upgrade_argon2 = next;
    toast(next ? 'Đã bật nâng cấp băm Argon2id (RFC 9106 · Rust WASM)' : 'Đã tắt cờ Argon2id (dùng PBKDF2-SHA256)');
    scheduleRender({ forceMain:true });
  }, _ctx && _ctx.node);
}

function vAccountsSection(){
  const rows = [...Data.users].sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
  return `<section class="section panel">
    <div class="panel-head">
      <h3>Tài khoản (${rows.length})</h3>
      <button class="btn sm primary" type="button" ${A('openCreateUser')}>+ Tạo tài khoản</button>
    </div>
    <div class="body">${rows.length ? `<div class="tbl-wrap"><table class="resp-tbl">
      <thead><tr><th>Username</th><th>Tên hiển thị</th><th>Cấp</th><th>Người tạo</th><th>Ngày tạo</th><th>Trạng thái</th><th></th></tr></thead>
      <tbody>${rows.map(u => `
        <tr><td data-label="Username">${esc(u.id)}</td>
        <td data-label="Tên hiển thị">${esc(u.name)}</td>
        <td data-label="Cấp"><span class="tag">${esc(ROLE_VI[roleValid(u.role)])}</span></td>
        <td class="meta" data-label="Người tạo">${esc(u.created_by || '—')}</td>
        <td class="meta num" data-label="Ngày tạo">${u.created_at ? fmtDate(String(u.created_at).slice(0, 10)) : '—'}</td>
        <td data-label="Trạng thái">${u.must_change_pw ? '<span class="tag">Chờ đổi mật khẩu</span>' : '<span class="tag">Hoạt động</span>'}</td>
        <td data-act="noop">
          <span class="u-iflex-wrap-g6">
            ${canChangeRoleOf(u) ? `<button class="btn sm" type="button" ${A('openChangeRole', u.id)}>Nâng/Hạ cấp</button>` : ''}
            ${canResetPwOf(u) ? `<button class="btn sm" type="button" ${A('openResetPw', u.id)}>Đặt lại MK</button>` : ''}
          </span>
        </td></tr>`).join('')}
      </tbody></table></div>`
      : `<div class="empty">Chưa tải được danh sách tài khoản.</div>`}</div>
  </section>`;
}

function vAdmin(){
  if (!canManageUsers()) return `<div class="panel"><div class="empty"><b>Trang chỉ dành cho quản trị viên</b>
    Tài khoản của bạn không có quyền truy cập.</div></div>`;
  if (!isAdmin()) return `
  <div class="page-head"><div><h2>Quản trị</h2><p>Tạo tài khoản VIP/Thường, đặt lại mật khẩu và nâng/hạ cấp giữa hai cấp này.</p></div></div>
  ${vAccountsSection()}`;

  const b = balanceText();
  const validTxns = Data.txns.filter(t => !t._invalid);
  const openN = validTxns.filter(t => statusOf(t) === 'OPEN').length;
  const partN = validTxns.filter(t => statusOf(t) === 'PARTIALLY_SETTLED').length;
  const doneN = validTxns.filter(t => statusOf(t) === 'SETTLED').length;
  const vol = validTxns.reduce((a, t) => a + t.amount, 0);
  const recent = [...Data.activity].sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '')).slice(0, 10);
  const audit = runDataIntegrityAudit();
  const pwUp = isPwUpgradeEnabled();
  const argonUp = isArgon2UpgradeEnabled();

  return `
  <div class="page-head"><div><h2>Quản trị</h2><p>Toàn cảnh dữ liệu hệ thống · Phiên bản v${APP_VERSION}.</p></div></div>
  <div class="grid cards">
    ${stat('Tổng giao dịch', validTxns.length)}
    ${stat('Tổng giá trị', vnd(vol))}
    ${stat('Chưa trả', openN, 'debit')}
    ${stat('Trả một phần', partN)}
    ${stat('Đã xong', doneN, 'credit')}
    ${stat('Số dư ròng (sổ đang mở)', vnd(b.amount))}
  </div>
  <section class="section panel"><h3>Số dư hiện tại (sổ đang mở)</h3><div class="body">
    ${!peer ? 'Chưa chọn sổ chung đang mở.' : (b.amount ? `${esc(b.text)} <b class="num">${vnd(b.amount)}</b>` : 'Hai bên đã cân bằng.')}</div></section>
  <section class="section panel"><h3>Hoạt động gần đây</h3><div class="body">
    ${recent.map(a => `<div class="log"><time>${fmtDT(a.created_at)}</time>
      <div><b>${esc(nameOf(a.user_id))}</b> ${ACT_VI[a.action] || esc(a.action)}
      ${a.metadata && a.metadata.title ? ` “${esc(a.metadata.title)}”` : ''}
      ${a.metadata && a.metadata.acted_as_admin && a.metadata.on_behalf_of ? ` <span class="tag">Thay mặt ${esc(nameOf(a.metadata.on_behalf_of))}</span>` : ''}</div></div>`).join('')
      || `<div class="empty">Chưa có hoạt động.</div>`}</div></section>
  <section class="section panel"><h3>Tất cả giao dịch</h3>
    ${validTxns.length ? `<div class="tbl-wrap">${txnTable(sortedTxns())}</div>` : `<div class="empty">Chưa có dữ liệu.</div>`}</section>
  ${vAccountsSection()}

  <!-- [F-03] Kiểm tra toàn vẹn dữ liệu (chỉ đọc) -->
  <section class="section panel">
    <h3>Kiểm tra toàn vẹn dữ liệu (Chỉ đọc)</h3>
    <div class="body">
      ${audit.issues.length ? `<div class="err u-mb-10"><b>Phát hiện ${audit.issues.length} bản ghi cần xem lại:</b>
        <ul class="u-list-audit">${audit.issues.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>`
        : `<p class="u-mb-8-credit">✓ Không phát hiện bản ghi hỏng hay lệch bất biến tiền tệ.</p>`}
      ${audit.infoNotes.length ? `<div class="preview"><div class="u-note-head">Ghi chú đối chiếu (mức thông tin):</div>
        <ul class="u-list-notes">${audit.infoNotes.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
    </div>
  </section>

  <!-- [F-07] Thùng rác (Trash) -->
  ${Data.trash.length ? `<section class="section panel"><h3>Thùng rác (${Data.trash.length})</h3><div class="body">
    ${Data.trash.slice(0, 20).map(tr => `<div class="kv">
      <span>[${esc(tr.kind || 'txn')}] <b>${esc((tr.data && tr.data.title) || tr.original_id || tr.id)}</b> · ${tr.data && tr.data.amount ? vnd(tr.data.amount) : ''} · xóa bởi ${esc(nameOf(tr.deleted_by))} (${fmtDT(tr.deleted_at)})</span>
      <button class="btn sm" type="button" ${A('restoreTrashItem', tr.id)}>Khôi phục</button>
    </div>`).join('')}
  </div></section>` : ''}

  <!-- [S-04, 8.3, V11] Cờ bảo mật nâng cấp băm mật khẩu (PBKDF2 & Argon2id) -->
  <section class="section panel">
    <h3>Bảo mật mật khẩu (PBKDF2-SHA256 &amp; Argon2id)</h3>
    <div class="body">
      <div class="kv"><span>Trạng thái nâng cấp PBKDF2 (` + '`config/flags.pw_upgrade`' + `)</span>
        <b>${pwUp ? 'Đang BẬT (PBKDF2-SHA256 · 250.000 vòng)' : 'Đang TẮT (SHA-256 tương thích bản cũ)'}</b></div>
      <div class="kv"><span>Trạng thái băm Argon2id v1.3 (` + '`config/flags.pw_upgrade_argon2`' + `)</span>
        <b>${argonUp ? 'Đang BẬT (Argon2id 19 MiB · Rust WASM / Worker)' : 'Đang TẮT'}</b></div>
      <p class="hint">Khi bật PBKDF2 hoặc Argon2id, các tài khoản đăng nhập / tạo mới / đặt lại mật khẩu sẽ tự động nâng cấp sang KDF chống brute-force trong Worker 60fps.</p>
      <div class="actions u-mt-10">
        <button class="btn sm" type="button" ${A('togglePwUpgradeFlag')}>${pwUp ? 'Tắt cờ PBKDF2' : 'Bật nâng cấp PBKDF2-SHA256'}</button>
        <button class="btn sm ${argonUp ? '' : 'primary'}" type="button" ${A('toggleArgon2UpgradeFlag')}>${argonUp ? 'Tắt cờ Argon2id' : 'Bật băm Argon2id (Mạnh nhất)'}</button>
      </div>
    </div>
  </section>

  <section class="section panel">
    <h3>Dữ liệu, Backup v2 &amp; Bảo trì</h3>
    <div class="body">
      <p class="hint u-mt-0">Bắt buộc tải backup JSON trước khi chạy migration. Migration chỉ
      <b>cập nhật thêm</b> trường <span class="tag">pair_id</span> cho giao dịch/thanh toán cũ chưa có (mặc định
      <span class="tag">duy_nguyen</span>) — không xóa, không ghi đè các trường khác.</p>
      <div class="actions u-mt-12">
        <button class="btn primary" type="button" ${A('exportBackup')}>Tải backup JSON (v2)</button>
        <button class="btn" type="button" ${A('openImportBackupModal')}>Nhập backup (Chỉ thêm mới)</button>
        <button class="btn" type="button" ${A('forceMigrate')}>Chạy migration pair_id</button>
      </div>
      <div class="preview u-mt-14">
        <div class="row"><span>Giao dịch thiếu pair_id</span><b class="num">${Data.txns.filter(t => !t.pair_id).length}</b></div>
        <div class="row"><span>Thanh toán thiếu pair_id</span><b class="num">${Data.settlements.filter(s => !s.pair_id).length}</b></div>
        <div class="row"><span>Tài khoản</span><b class="num">${Data.users.length}</b></div>
        <div class="row"><span>Quan hệ bạn bè</span><b class="num">${Data.friendships.length}</b></div>
      </div>
    </div>
  </section>

  <!-- [F-11] Khung chẩn đoán hệ thống -->
  <section class="section panel">
    <h3>Chẩn đoán hệ thống</h3>
    <div class="body">
      <div class="kv"><span>Phiên bản client</span><b class="num">v${APP_VERSION}</b></div>
      <div class="kv"><span>Lõi tính toán &amp; bảo mật</span><b class="num">${(typeof globalThis !== 'undefined' && globalThis.MONEY_RUST && globalThis.MONEY_RUST.isWasmLoaded()) ? 'Rust WebAssembly (money_core.wasm)' : 'WebCrypto Worker + JS Fallback'}</b></div>
      <div class="kv"><span>Trạng thái mạng</span><b>${Store.online ? 'Trực tuyến (Online)' : 'Mất kết nối (Offline)'}</b></div>
      <div class="kv"><span>Độ lệch đồng hồ server</span><b class="num">${(Store.db && typeof Store.db.serverOffset === 'function') ? Store.db.serverOffset() + ' ms' : '0 ms'}</b></div>
      ${_diagErrors.length ? `<div class="u-mt-10"><div class="meta u-mb-4">Lỗi ghi nhận gần đây trong phiên (${_diagErrors.length}):</div>
        ${_diagErrors.slice(0, 5).map(e => `<div class="meta num">${esc(fmtDT(e.at))} · [${esc(e.ctx)}] ${esc(e.msg)}</div>`).join('')}</div>`
        : `<p class="hint u-mb-0">Không có lỗi nào được ghi nhận trong phiên làm việc hiện tại.</p>`}
    </div>
  </section>`;
}

function openCreateUser(){
  if (!canManageUsers()) return toast('Không có quyền');
  const roleOpts = assignableRoles();
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Tạo tài khoản mới</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <div class="field"><label for="nu_user">Tên đăng nhập (chữ thường a-z, số 0-9, 2–20 ký tự)</label>
      <input class="input" id="nu_user" maxlength="20" autocapitalize="none" spellcheck="false" placeholder="vd: minh" data-on-enter="doCreateUser"></div>
    <div class="field"><label for="nu_name">Tên hiển thị</label>
      <input class="input" id="nu_name" maxlength="40" placeholder="vd: Minh" data-on-enter="doCreateUser"></div>
    <div class="field"><label for="nu_role">Cấp tài khoản</label>
      <select class="input" id="nu_role">${roleOpts.map(r =>
        `<option value="${r}" ${r === 'USER' ? 'selected' : ''}>${esc(ROLE_VI[r])}</option>`).join('')}</select></div>
    ${!isAdmin() ? `<p class="hint u-mt-0">Bạn chỉ tạo được tài khoản cấp VIP hoặc Thường.</p>` : ''}
    <div id="nu_err"></div>
    <p class="hint">Hệ thống sẽ sinh một mật khẩu tạm ngẫu nhiên 10 ký tự và hiển thị một lần sau khi tạo. Người dùng sẽ phải đổi mật khẩu ở lần đăng nhập đầu tiên.</p>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('doCreateUser')}>Tạo tài khoản</button></footer>`);
  if (el('nu_user')) el('nu_user').focus();
}

// [S-04, S-07, C-04, C-05] Tạo tài khoản bằng createIfAbsent + mật khẩu tạm ngẫu nhiên 10 ký tự
async function doCreateUser(_arg, _ctx){
  return once('doCreateUser', async () => {
    if (!await assertFreshRole(['ADMIN', 'SSS_VIP'])) return;
    if (!canManageUsers()) return toast('Không có quyền');
    const uRes = V.username(el('nu_user') ? el('nu_user').value : '');
    const name = V.text(el('nu_name') ? el('nu_name').value : '', { max:40 });
    const role = el('nu_role') ? el('nu_role').value : 'USER';
    const errs = [];
    if (!assignableRoles().includes(role)) errs.push('Bạn không có quyền tạo tài khoản ở cấp này.');
    if (!uRes.ok) errs.push(uRes.error);
    if (!name) errs.push('Cần nhập tên hiển thị.');
    if (errs.length){
      if (el('nu_err')) el('nu_err').innerHTML = `<div class="err">${esc(errs.join(' '))}</div>`;
      return;
    }
    const uname = uRes.value;
    const ts = now();
    const createRes = await Store.createIfAbsent('users/' + uname, {
      username: uname, name, role,
      created_by: me.username, created_at: ts, must_change_pw: true, group_quota_used: 0, pw_changed_at: ts
    });
    if (!createRes.created){
      if (el('nu_err')) el('nu_err').innerHTML = `<div class="err">Tên đăng nhập "${esc(uname)}" đã tồn tại.</div>`;
      return;
    }
    const tempPw = generateTempPassword(10);
    const hash = await makePasswordHash(tempPw);
    await saveUserCred(uname, hash);
    await log('CREATE', 'user', uname, { title: `${name} (${ROLE_VI[role]})` });
    showTempPasswordModal('Đã tạo tài khoản mới', uname, tempPw);
  }, _ctx && _ctx.node);
}

/* ---- v3 mục 5 & V4 [L-06, C-01]: nâng/hạ cấp tài khoản bằng transaction ---- */
function openChangeRole(uname){
  const u = Data.usersById[uname]; if (!u) return;
  if (!canChangeRoleOf(u)) return toast('Không có quyền đổi cấp tài khoản này');
  const cur = roleValid(u.role), opts = assignableRoles();
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Nâng/Hạ cấp · ${esc(nameOf(uname))}</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <div class="kv"><span>Cấp hiện tại</span><b>${esc(ROLE_VI[cur])}</b></div>
    <div class="field"><label for="cr_role">Cấp mới</label>
      <select class="input" id="cr_role">${opts.map(r =>
        `<option value="${r}" ${r === cur ? 'selected' : ''}>${esc(ROLE_VI[r])}</option>`).join('')}</select></div>
    <div id="cr_err"></div>
    <p class="hint">${opts.map(r => `<b>${esc(ROLE_VI[r])}</b>: ${esc(ROLE_DESC[r])}`).join('<br>')}</p>
  </div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn primary" type="button" ${A('doChangeRole', uname)}>Lưu cấp mới</button></footer>`);
}

async function doChangeRole(uname, _ctx){
  return once('doChangeRole:' + uname, async () => {
    if (!await assertFreshRole(['ADMIN', 'SSS_VIP'])) return;
    const newRole = el('cr_role') ? el('cr_role').value : '';
    if (!assignableRoles().includes(newRole)) return toast('Không có quyền đổi sang cấp này');
    // Đọc danh sách users mới nhất từ DB để đếm số lượng ADMIN chính xác [L-06]
    const allUsersSnap = await Store.get('users');
    const allUsersObj = (allUsersSnap.exists && allUsersSnap.data) ? allUsersSnap.data : Data.usersById;
    const adminCount = Object.values(allUsersObj).filter(u => u && roleValid(u.role) === 'ADMIN').length;

    let abortMsg = '';
    let oldRole = 'USER';
    const txRes = await Store.tx('users/' + uname, cur => {
      if (cur === null) return null;
      if (!canChangeRoleOf(cur)){
        abortMsg = 'Không có quyền đổi cấp tài khoản này.';
        return undefined;
      }
      oldRole = roleValid(cur.role);
      if (oldRole === newRole){
        abortMsg = 'SAME_ROLE';
        return undefined;
      }
      if (oldRole === 'ADMIN' && newRole !== 'ADMIN' && adminCount <= 1){
        abortMsg = 'Đây là quản trị viên cuối cùng — không thể hạ cấp.';
        return undefined;
      }
      return {
        ...cur,
        role: newRole,
        upgraded_by: me.username,
        upgraded_at: now()
      };
    });

    if (!txRes.committed){
      if (abortMsg === 'SAME_ROLE'){ closeModal(); return toast('Cấp không thay đổi'); }
      if (el('cr_err')) el('cr_err').innerHTML = `<div class="err">${esc(abortMsg || 'Không thể đổi cấp lúc này.')}</div>`;
      else toast(abortMsg || 'Không thể đổi cấp');
      return;
    }
    await log('EDIT', 'user', uname, { title: `${uname}: ${ROLE_VI[oldRole]} → ${ROLE_VI[newRole]}`, acted_as_admin: true, on_behalf_of: uname });
    closeModal();
    toast(`Đã đổi ${uname} sang cấp ${ROLE_VI[newRole]}`);
  }, _ctx && _ctx.node);
}

/* ---- delete [D-05, F-07, S-09] ---- */
function confirmDelete(id){
  const t = Data.txns.find(x => x.id === id); if (!t) return;
  if (pendingOutgoingFor(t)){
    return toast('Giao dịch đang có yêu cầu thanh toán chờ xác nhận. Hãy xử lý yêu cầu trước khi xóa.');
  }
  if (!canDelete(t)){
    return toast((t.repaid || 0) > 0 || hasConfirmedSettlementFor(t)
      ? 'Giao dịch đã có lịch sử trả tiền — chỉ quản trị viên mới được xóa'
      : 'Bạn không được xóa giao dịch của người khác');
  }
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Xóa giao dịch?</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body"><p class="u-mt-0"><b>${esc(t.title)}</b><br>
  <span class="num u-fs-20">${vnd(t.amount)}</span></p>
  <p class="u-c-muted">Bản sao của giao dịch sẽ được lưu vào thùng rác quản trị trước khi xóa. Các khoản đã hoàn trả vẫn được giữ trong lịch sử.</p></div>
  <footer><button class="btn" type="button" ${A('closeModal')}>Hủy</button>
  <button class="btn danger" type="button" ${A('doDelete', id)}>Xóa</button></footer>`);
}

async function doDelete(id, _ctx){
  return once('doDelete:' + id, async () => {
    const t = Data.txns.find(x => x.id === id);
    if (!t) return;
    if (pendingOutgoingFor(t)) return toast('Không thể xóa khi đang có yêu cầu thanh toán chờ xác nhận');
    if (!canDelete(t)) return toast('Bạn không có quyền xóa giao dịch này');

    const freshSnap = await Store.get('txns/' + id);
    if (!freshSnap.exists) { closeModal(); return toast('Giao dịch không còn tồn tại'); }
    const freshData = freshSnap.data;
    if (freshData.pending_sid){
      closeModal();
      return toast('Giao dịch vừa có yêu cầu chờ xác nhận, không thể xóa');
    }
    if (((freshData.repaid || 0) > 0 || hasConfirmedSettlementFor(t)) || freshData.created_by !== me.username){
      if (!await assertFreshRole(['ADMIN'])){
        closeModal();
        return;
      }
    }

    // [D-05, F-07] Lưu vào trash/{id} trước khi xoá
    await Store.set('trash', id, {
      kind: 'transaction',
      original_id: id,
      data: freshData,
      deleted_by: me.username,
      deleted_at: now()
    });
    await Store.del('txns', id);
    const meta = { title: t.title, amount: t.amount };
    if (isAdmin() && t.created_by !== me.username){
      meta.acted_as_admin = true;
      meta.on_behalf_of = t.created_by;
    }
    await log('DELETE', 'transaction', id, meta);
    closeModal();
    toast('Đã xóa giao dịch');
    go('transactions');
  }, _ctx && _ctx.node);
}

/* ---- modal [R-05, U-12, U-15] ---- */
let _lastFocusEl = null;
let _suppressSynthClickUntil = 0;
function modal(html, extraCls = ''){
  if (typeof document !== 'undefined') _lastFocusEl = document.activeElement;
  const root = el('modalRoot');
  if (!root) return;
  const cls = extraCls ? `modal ${esc(extraCls)}` : 'modal';
  root.innerHTML = `<div class="scrim" data-act="scrimClose">
    <div class="${cls}" role="dialog" aria-modal="true" aria-labelledby="modalTitle" tabindex="-1">${html}</div></div>`;
  applyDynamicWidths(root);
  enhanceMoneyInputs(root);
  if (typeof document !== 'undefined'){
    document.body.classList.add('modal-open');
    const firstInput = root.querySelector('input:not([type="hidden"]),select,textarea,button:not(.x):not(.amt-chip)');
    if (firstInput && typeof firstInput.focus === 'function'){
      setTimeout(() => firstInput.focus(), 10);
    }
  }
}
function closeModal(){
  const root = el('modalRoot');
  if (root) root.innerHTML = '';
  if (typeof document !== 'undefined'){
    document.body.classList.remove('modal-open');
    const prev = _lastFocusEl;
    _lastFocusEl = null;
    if (prev && typeof prev.focus === 'function'){
      setTimeout(() => {
        if (el('modalRoot') && el('modalRoot').innerHTML) return;
        try { prev.focus({ preventScroll:true }); } catch (_){}
      }, 60);
    }
  }
}
function scrimClose(_arg, ctx){
  if (ctx && ctx.event && ctx.node && ctx.event.target === ctx.node) closeModal();
}

if (typeof document !== 'undefined'){
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape'){
      if (el('modalRoot') && el('modalRoot').innerHTML){ closeModal(); return; }
      if (chatOpen){ closeChat(); return; }
    }
    // [R-05, U-15, V13] Bẫy phím Tab bên trong modal hoặc chat drawer khi đang mở
    if (e.key === 'Tab'){
      const modalBox = el('modalRoot') && el('modalRoot').innerHTML ? el('modalRoot').querySelector('.modal') : null;
      const chatBox = (!modalBox && chatOpen && el('chatRoot') && el('chatRoot').innerHTML) ? el('chatRoot').querySelector('.chat-drawer') : null;
      const trapRoot = modalBox || chatBox;
      if (trapRoot){
        const focusables = [...trapRoot.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')];
        if (!focusables.length) return;
        const first = focusables[0], last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first){
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && document.activeElement === last){
          e.preventDefault(); first.focus();
        }
      }
    }
  });
}

/* ---- routing [S-06, U-01] ---- */
Object.assign(VIEW_MAP, {
  dashboard: vDashboard,
  stats: vStats,
  friends: vFriends,
  transactions: vTransactions,
  detail: vDetail,
  new: vNew,
  settlements: vSettlements,
  history: vHistory,
  activity: vActivity,
  groups: vGroups,
  savings: vSavings,
  budget: vBudget,
  settings: vSettings,
  admin: vAdmin
});

function go(path, param){
  if (!path) return;
  location.hash = '#/' + path + (param ? '/' + encodeURIComponent(param) : '');
}
function parseHash(){
  const raw = (typeof location !== 'undefined' ? location.hash : '').replace(/^#\/?/, '');
  const parts = raw.split('/').filter(Boolean).map(p => {
    try { return decodeURIComponent(p); } catch (_){ return p; }
  });
  if (!parts.length) return { path:'dashboard', param:null };
  const p0 = parts[0];
  const rawParam = parts[1] || null;
  const validParam = rawParam && V.id(rawParam).ok ? V.id(rawParam).value : null;
  if (p0 === 'transactions' && rawParam) return { path:'detail', param:validParam || '__invalid__' };
  if (p0 === 'new') return { path:'new', param:rawParam ? (validParam || '__invalid__') : null };
  if (!Object.prototype.hasOwnProperty.call(VIEW_MAP, p0)) return { path:'dashboard', param:null };
  return { path:p0, param:validParam };
}

if (typeof window !== 'undefined'){
  window.addEventListener('hashchange', () => {
    if (!me || _pinLocked) return;
    _formDirty = false;
    route = parseHash();
    closeModal();
    window.scrollTo(0, 0);
    triggerMainEnter();
    scheduleRender({ forceMain:true });
  });
  // [U-22] Vẽ lại biểu đồ khi xoay màn hình / đổi kích thước
  let _resizeTimer = 0;
  window.addEventListener('resize', () => {
    if (!me || (route.path !== 'dashboard' && route.path !== 'stats')) return;
    if (_resizeTimer) clearTimeout(_resizeTimer);
    _resizeTimer = setTimeout(() => scheduleRender({ forceMain:true }), 180);
  });
}

/* ---- [U-14, S-05] Hiện/ẩn mật khẩu & Phím tắt bàn phím ---- */
function toggleLoginPw(){
  togglePwField('p', null);
}
function togglePwField(inputId, ctx){
  const p = el(inputId);
  const btn = (ctx && ctx.node) || (inputId === 'p' ? el('pwToggleBtn') : (p && p.parentElement ? p.parentElement.querySelector('.pw-toggle') : null));
  if (!p || !btn) return;
  const show = p.type === 'password';
  p.type = show ? 'text' : 'password';
  btn.setAttribute('aria-label', show ? 'Ẩn mật khẩu' : 'Hiện mật khẩu');
  btn.innerHTML = `<svg class="ic" width="18" height="18"><use href="#${show ? 'ic-eye-off' : 'ic-eye'}"/></svg>`;
}
function openShortcutsModal(){
  const items = [
    ['Ctrl + K', 'Hộp lệnh Tìm & Đi nhanh'],
    ['T', 'Đổi giao diện màu sắc (Sáng / Tối / Pastel)'],
    ['H', 'Về trang Tổng quan'],
    ['Q', 'Mở hộp thoại Ghi nhanh'],
    ['N', 'Tạo giao dịch mới'],
    ['/', 'Tìm kiếm giao dịch'],
    ['M', 'Bật / tắt khung Tin nhắn'],
    ['L', 'Khóa màn hình nhanh (khi đã bật PIN)'],
    ['Esc', 'Đóng hộp thoại / khung chat'],
    ['?', 'Mở bảng phím tắt này']
  ];
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Phím tắt bàn phím</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body">
    <p class="hint u-mt-0">Hoạt động trên máy tính khi con trỏ không nằm trong ô nhập liệu.</p>
    <div class="kbd-grid">
      ${items.map(([k, desc]) => `<div class="kbd-row"><span>${esc(desc)}</span><kbd class="key">${esc(k)}</kbd></div>`).join('')}
    </div>
  </div>
  <footer><button class="btn primary" type="button" ${A('closeModal')}>Đã hiểu</button></footer>`);
}

// [V6] Hộp lệnh Tìm & Đi nhanh (Command Palette · Ctrl+K / ⌘K)
function buildCommandItems(queryStr){
  const q = V.fold(queryStr || '');
  const list = [];

  // 1. Thao tác nhanh
  const quickActs = [];
  if (peer && isActiveFriend(peer)){
    quickActs.push({ grp:'Thao tác nhanh', ic:'ic-bolt', title:'Ghi nhanh giao dịch', sub:'Mở hộp thoại ghi chi tiêu 5 giây', act:'cmdQuickAdd', arg:'' });
    quickActs.push({ grp:'Thao tác nhanh', ic:'ic-plus', title:'Tạo giao dịch đầy đủ', sub:'Chọn ngày, ghi chú, xem trước chia đôi', act:'cmdNav', arg:'new' });
  }
  if (peer){
    quickActs.push({ grp:'Thao tác nhanh', ic:'ic-file-sheet', title:'Xuất Sao kê Ngân hàng (CSV)', sub:'Sổ cái đối soát Nợ / Có / Số dư lũy kế chuẩn kế toán', act:'cmdStatement', arg:'' });
  }
  quickActs.push({ grp:'Thao tác nhanh', ic:'ic-palette', title:'Đổi giao diện màu sắc', sub:'Chọn nền Sáng, Kem ngà, Matcha, Hồng phấn, Đại dương hoặc Mặc định gốc', act:'cmdTheme', arg:'' });
  quickActs.push({ grp:'Thao tác nhanh', ic:_privacyOn ? 'ic-eye' : 'ic-eye-off', title:_privacyOn ? 'Hiện lại số dư tiền' : 'Ẩn số dư riêng tư', sub:'Che mờ số tiền nơi đông người', act:'cmdTogglePriv', arg:'' });
  quickActs.push({ grp:'Thao tác nhanh', ic:'ic-chat', title:'Mở khung Tin nhắn', sub:'Trò chuyện với bạn bè', act:'cmdChat', arg:'' });
  quickActs.push({ grp:'Thao tác nhanh', ic:'ic-lock', title:'Khóa màn hình nhanh (PIN)', sub:'Che toàn bộ ứng dụng bằng mã PIN cá nhân', act:'cmdLock', arg:'' });
  for (const it of quickActs){
    if (!q || V.fold(it.title + ' ' + it.sub).includes(q)) list.push(it);
  }

  // 2. Bạn bè / Đổi sổ chung
  for (const u of acceptedFriends()){
    const title = `Mở sổ chung với ${nameOf(u)}`;
    const sub = u === peer ? 'Đang mở' : `@${u}`;
    if (!q || V.fold(title + ' ' + u).includes(q)){
      list.push({ grp:'Sổ bạn bè', ic:'ic-users', title, sub, act:'cmdPeer', arg:u });
    }
  }

  // 3. Điều hướng các trang
  for (const n of NAV){
    if (n.admin && !canManageUsers()) continue;
    if (lockedPage(n.p)) continue;
    if (!q || V.fold(n.t + ' ' + n.grp).includes(q)){
      list.push({ grp:'Đi tới trang', ic:n.ic, title:n.t, sub:n.grp, act:'cmdNav', arg:n.p });
    }
  }

  // 4. Giao dịch trong sổ đang mở (hiện khi có từ khoá hoặc top 4 gần nhất)
  const txns = sortedMyTxns();
  const matchedTxns = q
    ? txns.filter(t => V.fold(t.title + ' ' + (CAT_VI[t.category] || '') + ' ' + (t.note || '')).includes(q)).slice(0, 6)
    : txns.slice(0, 3);
  for (const t of matchedTxns){
    list.push({
      grp:'Giao dịch gần đây',
      ic: CAT_IC[t.category] || 'ic-list',
      title: t.title,
      sub: `${vnd(t.amount)} · ${fmtDate(t.date)}`,
      act: 'cmdTxn',
      arg: t.id
    });
  }
  return list;
}

let _cmdActiveIdx = 0;

function renderCommandListHTML(queryStr){
  const items = buildCommandItems(queryStr);
  if (!items.length){
    return `<div class="empty u-pad-empty-md"><b>Không tìm thấy kết quả</b>Thử gõ tên trang, tên bạn bè hoặc tên món chi tiêu.</div>`;
  }
  const activeIdx = Math.max(0, Math.min(_cmdActiveIdx, items.length - 1));
  let html = '', lastGrp = '', flatIdx = 0;
  for (const it of items){
    if (it.grp !== lastGrp){
      html += `<div class="cmd-group-lbl">${esc(it.grp)}</div>`;
      lastGrp = it.grp;
    }
    const isAct = flatIdx === activeIdx;
    html += `<button type="button" class="cmd-item${isAct ? ' is-active' : ''}" data-cmd-idx="${flatIdx}" ${A('runCmdItem', it.act, it.arg)}>
      <span class="ci-left"><span class="ci-ic">${svgIc(it.ic, 15)}</span><span>${esc(it.title)}</span></span>
      <span class="ci-sub">${esc(it.sub)}</span>
    </button>`;
    flatIdx++;
  }
  return html;
}

function openCommandPalette(){
  if (!me || mustChangePw || _pinLocked) return;
  _cmdActiveIdx = 0;
  modal(`<div class="sheet-grab" aria-hidden="true"></div>
  <header><h3 id="modalTitle">Tìm &amp; Đi nhanh</h3><button class="x" type="button" ${A('closeModal')} aria-label="Đóng">✕</button></header>
  <div class="body u-pt-14">
    <div class="cmd-search-box">
      ${svgIc('ic-search', 17)}
      <input class="input" id="cmdQueryInput" placeholder="Gõ tên trang, giao dịch, bạn bè hoặc thao tác…" autocomplete="off" data-on-input="onCmdQueryInput">
    </div>
    <div class="cmd-list" id="cmdListBox">${renderCommandListHTML('')}</div>
  </div>`);
  if (el('cmdQueryInput')) el('cmdQueryInput').focus();
}

function onCmdQueryInput(val){
  _cmdActiveIdx = 0;
  const box = el('cmdListBox');
  if (box) box.innerHTML = renderCommandListHTML(val);
}

function runCmdItem(kind, arg){
  closeModal();
  if (kind === 'cmdQuickAdd') openQuickAdd();
  else if (kind === 'cmdStatement') openStatementModal('BANK_LEDGER');
  else if (kind === 'cmdTheme') openThemeModal();
  else if (kind === 'cmdTogglePriv') togglePrivacyMode();
  else if (kind === 'cmdChat') openChat();
  else if (kind === 'cmdLock') lockScreenNow();
  else if (kind === 'cmdPeer') switchPeer(arg);
  else if (kind === 'cmdNav') go(arg);
  else if (kind === 'cmdTxn') go('transactions/' + arg);
}
function reloadPage(){
  if (typeof location === 'undefined') return;
  const btn = el('loginReloadBtn');
  if (btn && btn.classList) btn.classList.add('is-spinning');
  const goReload = () => {
    try {
      const u = new URL(location.href);
      u.searchParams.set('_r', String(Date.now()));
      location.replace(u.toString());
      return;
    } catch (_){}
    location.reload();
  };
  if (btn && typeof setTimeout === 'function'){
    setTimeout(goReload, 140);
    return;
  }
  goReload();
}

/* ---- Đăng ký toàn bộ hàm vào bảng uỷ quyền sự kiện ACTIONS [K5] ---- */
registerActions({
  noop: () => {},
  go,
  switchPeer,
  switchPeerFromSheet,
  openThemeFromSheet,
  openThemeModal,
  selectTheme,
  openChat,
  closeChat,
  backToThreads,
  openThread,
  sendMessage,
  startChatReply,
  cancelChatReply,
  openChatTxnPicker,
  pickChatTxn,
  clearChatAttach,
  openChatTxnRef,
  clearChatSearch,
  toggleChatReaction,
  copyTransferNote,
  clearGrpTxnSearch,
  lockScreenNow,
  unlockWithPin,
  savePinConfig,
  disablePinLock,
  saveBudgetInput,
  openMoreSheet,
  openQuickAdd,
  quickSubmit,
  pickQuickAmount,
  pickQuickDate,
  selectCategoryPill,
  submitTxn,
  markPaid,
  confirmSettlement,
  rejectSettlement,
  openPartial,
  doPartial,
  openSettle,
  doSettle,
  setTxnStatusFilter,
  clearTxnSearch,
  resetTxnFilters,
  exportTxnsCSV,
  openStatementModal,
  setStmtMode,
  setStmtPreset,
  copyStatementSummary,
  downloadBankStatementCSV,
  setStatsRange,
  setHistoryMonth,
  changePw,
  logout,
  sendFriendRequest,
  cancelFriendRequest,
  confirmUnfriend,
  unfriend,
  respondFriend,
  openCreateGroup,
  doCreateGroup,
  openGroupTxn,
  submitGroupTxn,
  toggleGroupParticipant,
  markGroupPaid,
  confirmGroupPaid,
  rejectGroupPaid,
  confirmDeleteGroupTxn,
  doDeleteGroupTxn,
  openNewSaving,
  doCreateSaving,
  openSavingEntry,
  doSavingEntry,
  closeSaving,
  saveBudget,
  exportBackup,
  openImportBackupModal,
  onImportFileSelected,
  executeImportBackup,
  forceMigrate,
  restoreTrashItem,
  openCreateUser,
  doCreateUser,
  openResetPw,
  doResetPw,
  copyTempPw,
  togglePwUpgradeFlag,
  toggleArgon2UpgradeFlag,
  openChangeRole,
  doChangeRole,
  confirmDelete,
  doDelete,
  openDisputeModal,
  submitDispute,
  clearDispute,
  closeModal,
  scrimClose,
  toggleLoginPw,
  togglePwField,
  togglePrivacyMode,
  openCommandPalette,
  runCmdItem,
  openShortcutsModal,
  reloadPage
});

const INPUT_HANDLERS = {
  onTxnSearchInput,
  onChatTextInput,
  onChatSearchInput,
  onGrpTxnSearchInput,
  onCmdQueryInput
};
const CHANGE_HANDLERS = {
  onTxnSortChange,
  onTxnCatChange,
  onTxnMonthChange,
  onStmtFromDateChange,
  onStmtToDateChange,
  onStmtOrderChange,
  onStmtFormatChange,
  onBudgetMonthChange,
  saveBudget: (val, node) => saveBudget(node.getAttribute('data-cat'), val),
  onImportFileSelected: (val, node, ev) => onImportFileSelected(val, { node, event:ev })
};

if (typeof document !== 'undefined'){
  document.addEventListener('click', e => {
    if (e.detail === 0 && Date.now() < _suppressSynthClickUntil){
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const n = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!n) return;
    const act = n.getAttribute('data-act');
    if (act === 'noop'){
      e.stopPropagation();
      return;
    }
    const fn = Object.prototype.hasOwnProperty.call(ACTIONS, act) ? ACTIONS[act] : null;
    if (typeof fn !== 'function') return;
    let args = [];
    try { args = JSON.parse(n.getAttribute('data-args') || '[]'); } catch (_){ args = []; }
    if (!Array.isArray(args)) args = [];
    fn(...args, { node:n, event:e });
  });

  document.addEventListener('keydown', e => {
    const t = e.target;
    _chatShiftHeld = !!e.shiftKey;
    if (!t) return;
    if (_pinLocked){
      if (e.key === 'F5' || e.key === 'F12') return;
      const root = el('pinLockRoot');
      const focusables = root ? [...root.querySelectorAll('input:not([disabled]),button:not([disabled])')] : [];
      if (e.key === 'Tab' && focusables.length){
        e.preventDefault();
        const idx = focusables.indexOf(document.activeElement);
        const nextIdx = e.shiftKey
          ? (idx <= 0 ? focusables.length - 1 : idx - 1)
          : (idx >= focusables.length - 1 ? 0 : idx + 1);
        try { focusables[nextIdx].focus(); } catch (_){}
        return;
      }
      if (e.key === 'Enter' && t.id === 'pin_unlock_in' && !_isComposing){
        e.preventDefault();
        unlockWithPin(undefined, { node:t, event:e });
        return;
      }
      if (t.closest && !t.closest('#pinLockRoot')){
        e.preventDefault();
        if (focusables[0]) try { focusables[0].focus(); } catch (_){}
        return;
      }
      if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K'))){
        e.preventDefault();
      }
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && t.id === 'f_note' && !_isComposing){
      e.preventDefault();
      const tidAttr = t.getAttribute('data-txn-id');
      submitTxn(tidAttr ? tidAttr : null, { node:t, event:e });
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && t.getAttribute && t.getAttribute('data-on-enter')){
      if (_isComposing) return;
      const act = t.getAttribute('data-on-enter');
      const fn = Object.prototype.hasOwnProperty.call(ACTIONS, act) ? ACTIONS[act] : null;
      if (typeof fn === 'function'){
        e.preventDefault();
        e.stopPropagation();
        _suppressSynthClickUntil = Date.now() + 140;
        if (t.id === 'chatText') _chatJustSentAt = Date.now();
        if (t.hasAttribute('data-args')){
          let args = [];
          try { args = JSON.parse(t.getAttribute('data-args') || '[]'); } catch (_){ args = []; }
          fn(...(Array.isArray(args) ? args : []), { node:t, event:e });
        } else {
          fn(undefined, { node:t, event:e });
        }
        return;
      }
    }
    if (e.key === 'Enter' && t.getAttribute && t.getAttribute('data-act') && t.tagName !== 'BUTTON' && t.tagName !== 'A'){
      const act = t.getAttribute('data-act');
      const fn = Object.prototype.hasOwnProperty.call(ACTIONS, act) ? ACTIONS[act] : null;
      if (typeof fn === 'function'){
        e.preventDefault();
        let args = [];
        try { args = JSON.parse(t.getAttribute('data-args') || '[]'); } catch (_){}
        fn(...(Array.isArray(args) ? args : []), { node:t, event:e });
      }
    }
    // [V6] Tổ hợp Ctrl+K / Cmd+K mở Hộp lệnh Tìm & Đi nhanh từ bất kỳ đâu
    if (me && !mustChangePw && (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'k' || e.key === 'K')){
      e.preventDefault();
      openCommandPalette();
      return;
    }
    // [V10] Điều hướng mũi tên Lên/Xuống trong Hộp lệnh & Enter kích hoạt mục đang chọn
    if (t.id === 'cmdQueryInput' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')){
      const box = el('cmdListBox');
      const btns = box ? [...box.querySelectorAll('.cmd-item')] : [];
      if (btns.length){
        e.preventDefault();
        _cmdActiveIdx = e.key === 'ArrowDown'
          ? (_cmdActiveIdx + 1) % btns.length
          : (_cmdActiveIdx - 1 + btns.length) % btns.length;
        btns.forEach((b, i) => b.classList.toggle('is-active', i === _cmdActiveIdx));
        try { btns[_cmdActiveIdx].scrollIntoView({ block:'nearest' }); } catch (_){}
        return;
      }
    }
    if (e.key === 'Enter' && t.id === 'cmdQueryInput' && !_isComposing){
      const box = el('cmdListBox');
      const targetBtn = box && (box.querySelector('.cmd-item.is-active') || box.querySelector('.cmd-item'));
      if (targetBtn){
        e.preventDefault();
        targetBtn.click();
        return;
      }
    }
    // [V5] Phím tắt nhanh trên máy tính khi không gõ trong ô nhập liệu
    if (me && !mustChangePw && !e.ctrlKey && !e.metaKey && !e.altKey && !_isComposing){
      const tag = t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable) return;
      if (el('modalRoot') && el('modalRoot').innerHTML) return;
      if (e.key === '?'){
        e.preventDefault();
        openShortcutsModal();
      } else if (e.key === 'q' || e.key === 'Q'){
        e.preventDefault();
        openQuickAdd();
      } else if (e.key === 'n' || e.key === 'N'){
        e.preventDefault();
        go('new');
      } else if (e.key === 'h' || e.key === 'H'){
        e.preventDefault();
        go('dashboard');
      } else if (e.key === 't' || e.key === 'T'){
        e.preventDefault();
        openThemeModal();
      } else if (e.key === 'm' || e.key === 'M'){
        e.preventDefault();
        if (chatOpen) closeChat(); else openChat();
      } else if (e.key === 'l' || e.key === 'L'){
        e.preventDefault();
        lockScreenNow();
      } else if (e.key === '/'){
        e.preventDefault();
        if (route.path !== 'transactions') go('transactions');
        setTimeout(() => { const s = el('txnSearchInput'); if (s) s.focus(); }, 40);
      }
    }
  });

  document.addEventListener('keyup', e => {
    _chatShiftHeld = !!e.shiftKey;
  }, true);

  document.addEventListener('keypress', e => {
    const t = e.target;
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && t && t.getAttribute && t.getAttribute('data-on-enter')){
      if (_isComposing) return;
      e.preventDefault();
    }
  }, true);

  document.addEventListener('beforeinput', e => {
    const t = e.target;
    if (t && t.id === 'chatText' && !_isComposing && !_chatShiftHeld){
      if (e.inputType === 'insertLineBreak' || (Date.now() - _chatJustSentAt < 600 && (e.data === '\n' || e.data === '\r'))){
        e.preventDefault();
      }
    }
  }, true);

  // [V5] Tương tác chạm / rê chuột cho biểu đồ SVG (.chart-tip)
  function handleChartTipEvent(e){
    const g = e.target && e.target.closest ? e.target.closest('[data-tip-l]') : null;
    if (!g) return;
    const wrap = g.closest('.chart-wrap');
    if (!wrap) return;
    const tip = wrap.querySelector('.chart-tip');
    if (!tip) return;
    wrap.querySelectorAll('.is-hot').forEach(n => n.classList.remove('is-hot'));
    const barOrSlice = g.classList.contains('c-slice') || g.classList.contains('pt') ? g : g.querySelector('.c-bar');
    if (barOrSlice) barOrSlice.classList.add('is-hot');
    tip.classList.add('active');
    tip.innerHTML = `<span>${esc(g.getAttribute('data-tip-l') || '')}</span><b>${esc(g.getAttribute('data-tip-v') || '')}</b>`;
  }
  document.addEventListener('pointerover', handleChartTipEvent);
  document.addEventListener('pointerdown', handleChartTipEvent);
  document.addEventListener('focusin', handleChartTipEvent);

  document.addEventListener('input', e => {
    const t = e.target;
    if (!t || !t.getAttribute) return;
    const h = t.getAttribute('data-on-input');
    if (h && Object.prototype.hasOwnProperty.call(INPUT_HANDLERS, h)){
      INPUT_HANDLERS[h](t.value, t, e);
    }
  });

  document.addEventListener('change', e => {
    const t = e.target;
    if (!t || !t.getAttribute) return;
    const h = t.getAttribute('data-on-change');
    if (h && Object.prototype.hasOwnProperty.call(CHANGE_HANDLERS, h)){
      CHANGE_HANDLERS[h](t.value, t, e);
    }
  });
}

/* ---- boot [B-01, B-02, S-05, S-08, R-08] ---- */
function showBootErrorScreen(msg){
  const lv = el('loginView');
  if (!lv) return;
  setVisible(lv, true);
  lv.innerHTML = `<div class="login">
    <div class="brand">
      <div class="mark"><span></span></div>
      <h1>Sổ chung<small>Chia tiêu &amp; cân nợ minh bạch</small></h1>
    </div>
    <div class="err"><b>Không thể kết nối cơ sở dữ liệu</b><br>${esc(msg || 'Vui lòng kiểm tra kết nối mạng hoặc trình chặn quảng cáo và thử lại.')}</div>
    <button class="btn primary wide" type="button" ${A('reloadPage')}>Thử lại</button>
    <p class="hint">Để bảo vệ dữ liệu thật, ứng dụng không tự động chuyển sang lưu tạm trên máy khi mất kết nối tới Firebase.</p>
  </div>`;
}

async function startApp(user){
  const nextMe = Norm.user(user);
  if (!nextMe || !nextMe.username) return;
  if (Store.db && !_isTestEnv && typeof Store.db.ensureAuthUidBound === 'function'){
    const bindRes = await Store.db.ensureAuthUidBound(nextMe.username);
    if (!bindRes || !bindRes.ok){
      promptFirebaseAuthResync(nextMe.username);
      return;
    }
  }
  // Huỷ các listener cũ nếu có [R-08]
  _clearAllListeners();

  me = nextMe;
  mustChangePw = !!me.must_change_pw;
  Data.usersById[me.username] = me;
  Idx.usersById = Data.usersById;
  await saveSession(me.username);
  applyTheme(getSavedThemePref(me.username), { persist:false, silent:true });

  const lv = el('loginView'), av = el('appView');
  setVisible(lv, false);
  if (av) av.classList.add('on');
  route = parseHash();
  triggerMainEnter();
  scheduleRender({ forceMain:true });

  if (Store.db && !_isTestEnv){
    const watchConfigKey = subKey => {
      const u = Store.watchDoc('config/' + subKey, val => {
        if (!Data.config) Data.config = Object.create(null);
        if (val && typeof val === 'object') Data.config[subKey] = val;
        else delete Data.config[subKey];
        Data.loaded.config = true;
        checkMinClientVersion();
        scheduleRender({ col: 'config' });
      });
      if (typeof u === 'function') _unsubs.push(u);
    };

    if (isAdmin()){
      // ADMIN cần dữ liệu đầy đủ cho Quản trị, Sao lưu JSON v2 & Đối soát toàn hệ thống
      Store.createIfAbsent('config/client/auth_salt', rid() + rid()).catch(() => {});
      ['users','friendships','txns','settlements','groups','group_txns','savings','savings_entries','budgets','messages','trash'].forEach(col => {
        const unsub = Store.watch(col, rows => {
          applyCollection(col, rows);
          if (col === 'friendships') maybeAutoSelectPeer();
          scheduleRender({ col });
        });
        if (typeof unsub === 'function') _unsubs.push(unsub);
      });
      const unsubAct = Store.watchQuery('activity', { orderBy:'created_at', limitToLast:320 }, rows => {
        applyCollection('activity', rows);
        scheduleRender({ col: 'activity' });
      });
      if (typeof unsubAct === 'function') _unsubs.push(unsubAct);
      ['flags','client','migration'].forEach(watchConfigKey);
    } else {
      // [B1 Scoped Multi-Tenant Queries] USER/VIP/SSS_VIP chỉ đọc tập dữ liệu thuộc phạm vi quyền hạn
      ['flags','client'].forEach(watchConfigKey);
      Data.trash = [];
      Data.loaded.trash = true;

      const uUsers = Store.watch('users', rows => {
        applyCollection('users', rows);
        scheduleRender({ col: 'users' });
      });
      if (typeof uUsers === 'function') _unsubs.push(uUsers);

      const uAct = Store.watchQuery('activity', { orderBy:'created_at', limitToLast:300 }, rows => {
        applyCollection('activity', rows);
        scheduleRender({ col: 'activity' });
      });
      if (typeof uAct === 'function') _unsubs.push(uAct);

      const uBud = Store.watchQuery('budgets', { orderBy:'username', equalTo:me.username }, rows => {
        applyCollection('budgets', rows);
        scheduleRender({ col: 'budgets' });
      });
      if (typeof uBud === 'function') _unsubs.push(uBud);

      const sliceStore = {
        friendships_a: [], friendships_b: [],
        txns: Object.create(null),
        settlements: Object.create(null),
        messages: Object.create(null),
        group_txns: Object.create(null),
        savings_entries: Object.create(null)
      };
      const flushMerged = (col, mapOfArrays) => {
        const byId = Object.create(null);
        for (const arr of Object.values(mapOfArrays)){
          for (const item of arr){
            if (item && item.id) byId[item.id] = item;
          }
        }
        applyCollection(col, Object.values(byId));
        scheduleRender({ col });
      };
      const syncSliceListeners = (prefix, keys, subscribeFn, col, mapOfArrays) => {
        const wanted = new Set(keys);
        for (const [k, unsub] of _dynUnsubs.entries()){
          if (k.startsWith(prefix)){
            const id = k.slice(prefix.length);
            if (!wanted.has(id)){
              try { if (typeof unsub === 'function') unsub(); } catch (_){}
              _dynUnsubs.delete(k);
              delete mapOfArrays[id];
            }
          }
        }
        for (const id of wanted){
          const fullKey = prefix + id;
          if (!_dynUnsubs.has(fullKey)){
            const unsub = subscribeFn(id, rows => {
              mapOfArrays[id] = rows;
              flushMerged(col, mapOfArrays);
            });
            if (typeof unsub === 'function') _dynUnsubs.set(fullKey, unsub);
          }
        }
        if (keys.length === 0) flushMerged(col, mapOfArrays);
      };

      const mergeFriendships = () => {
        const combined = Object.create(null);
        for (const r of sliceStore.friendships_a) if (r && r.id) combined[r.id] = r;
        for (const r of sliceStore.friendships_b) if (r && r.id) combined[r.id] = r;
        const rows = Object.values(combined);
        applyCollection('friendships', rows);
        maybeAutoSelectPeer();
        scheduleRender({ col: 'friendships' });
        const pids = rows.map(f => f && f.id).filter(Boolean);
        syncSliceListeners('txns:', pids, (pid, cb) => Store.watchQuery('txns', { orderBy:'pair_id', equalTo:pid }, cb), 'txns', sliceStore.txns);
        syncSliceListeners('stl:', pids, (pid, cb) => Store.watchQuery('settlements', { orderBy:'pair_id', equalTo:pid }, cb), 'settlements', sliceStore.settlements);
        syncSliceListeners('msg:', pids, (pid, cb) => Store.watchQuery('messages', { orderBy:'thread_id', equalTo:pid, limitToLast:500 }, cb), 'messages', sliceStore.messages);
      };
      const uFa = Store.watchQuery('friendships', { orderBy:'user_a', equalTo:me.username }, rows => { sliceStore.friendships_a = rows; mergeFriendships(); });
      const uFb = Store.watchQuery('friendships', { orderBy:'user_b', equalTo:me.username }, rows => { sliceStore.friendships_b = rows; mergeFriendships(); });
      if (typeof uFa === 'function') _unsubs.push(uFa);
      if (typeof uFb === 'function') _unsubs.push(uFb);

      const uSav = Store.watchQuery('savings', { orderBy:'username', equalTo:me.username }, rows => {
        applyCollection('savings', rows);
        scheduleRender({ col: 'savings' });
        const sids = rows.map(s => s && s.id).filter(Boolean);
        syncSliceListeners('sav:', sids, (sid, cb) => Store.watchQuery('savings_entries', { orderBy:'savings_id', equalTo:sid }, cb), 'savings_entries', sliceStore.savings_entries);
      });
      if (typeof uSav === 'function') _unsubs.push(uSav);

      const uGrp = Store.watch('groups', rows => {
        applyCollection('groups', rows);
        scheduleRender({ col: 'groups' });
        const gids = rows.filter(g => g && g.members && g.members[me.username] && g.members[me.username].status === 'ACTIVE').map(g => g.id);
        syncSliceListeners('grp:', gids, (gid, cb) => Store.watchQuery('group_txns', { orderBy:'group_id', equalTo:gid }, cb), 'group_txns', sliceStore.group_txns);
      });
      if (typeof uGrp === 'function') _unsubs.push(uGrp);
    }
  } else {
    ALL_WATCH_COLS.forEach(col => {
      const unsub = Store.watch(col, rows => {
        applyCollection(col, rows);
        if (col === 'friendships') maybeAutoSelectPeer();
        scheduleRender({ col });
      });
      if (typeof unsub === 'function') _unsubs.push(unsub);
    });
  }

  _hygieneTimerId = setTimeout(() => {
    if (!me) return;
    if (Data.ready){
      reconcileHalfConfirmedSettlements().catch(() => {});
      pruneExcessActivity().catch(() => {});
      if (isAdmin() && Store.db && !_isTestEnv && !(Data.config && Data.config.migration && Data.config.migration.pair_id_v1)){
        runPairIdBackfill().then(n => Store.update('config/migration', { pair_id_v1:true, at:now(), by:me.username, patched:n })).catch(() => {});
      }
    }
  }, 1500);

  // [S-08] Chỉ ADMIN mới tự động kiểm tra bổ sung tài khoản gốc duy/nguyen bằng createIfAbsent sau khi đăng nhập
  if (isAdmin()){
    ensureLegacyUsers().catch(() => {});
    ensureLegacyFriendship().catch(() => {});
  }
}

if (typeof document !== 'undefined'){
  const pInput = el('p');
  if (pInput){
    ['keydown','keyup'].forEach(ev => pInput.addEventListener(ev, e => {
      const warn = el('capsWarn');
      if (warn && typeof e.getModifierState === 'function'){
        setVisible(warn, e.getModifierState('CapsLock'));
      }
    }));
  }

  const lf = el('loginForm');
  if (lf){
    lf.addEventListener('submit', async e => {
      e.preventDefault();
      const guard = await getLoginGuardVerified();
      if (guard.until && Date.now() < guard.until){
        const waitSec = Math.ceil((guard.until - Date.now()) / 1000);
        if (el('loginErr')) el('loginErr').innerHTML = `<div class="err">Bạn đã nhập sai nhiều lần. Vui lòng thử lại sau ${waitSec} giây.</div>`;
        return;
      }
      const btn = el('loginBtn');
      if (btn){ btn.disabled = true; btn.textContent = 'Đang kiểm tra…'; }
      if (el('loginErr')) el('loginErr').innerHTML = '';
      try {
        const user = await checkLogin(el('u') ? el('u').value : '', el('p') ? el('p').value : '');
        if (!user){
          const g = await recordLoginFailure();
          const lockNote = g.until > Date.now() ? ` Tạm khóa ${Math.ceil((g.until - Date.now()) / 1000)} giây.` : '';
          if (el('loginErr')) el('loginErr').innerHTML = `<div class="err">Tên đăng nhập hoặc mật khẩu không đúng.${esc(lockNote)}</div>`;
          return;
        }
        await clearLoginFailures();
        await startApp(user);
        log('LOGIN', 'session', user.username, {}).catch(() => {});
      } catch (err){
        recordDiagError('login', err);
        if (el('loginErr')) el('loginErr').innerHTML = `<div class="err">${esc(friendlyError(err))}</div>`;
      } finally {
        if (btn){ btn.disabled = false; btn.textContent = 'Đăng nhập'; }
      }
    });
  }
}

// Khởi động ứng dụng (chỉ tự chạy khi có môi trường DOM thật, không chạy khi nạp trong Node test)
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__SOCHUNG_NO_AUTOBOOT__){
  (async () => {
    const ok = await Store.init();
    if (!ok){
      showBootErrorScreen(Store.bootError && Store.bootError.message);
      return;
    }
    if (!Store.db) Data.reload();
    if (Store.db && typeof Store.db.waitAuthReady === 'function'){
      try {
        await Promise.race([
          Store.db.waitAuthReady(),
          new Promise(r => setTimeout(r, 3000))
        ]);
      } catch (_){}
    }
    const s = readSession();
    if (s){
      try {
        if (isMissingFirebaseAuthSession()){
          promptFirebaseAuthResync(s.u);
          return;
        }
        if (Store.db && typeof Store.db.ensureAuthUidBound === 'function'){
          const bindRes = await Store.db.ensureAuthUidBound(s.u);
          if (!bindRes || !bindRes.ok){
            promptFirebaseAuthResync(s.u);
            return;
          }
        }
        const sigOk = await verifySessionSignature(s);
        const user = sigOk ? await getUserDoc(s.u) : null;
        if (user && isSessionValidForUser(s, user)){
          await startApp(user);
        } else {
          localStorage.removeItem(SESS);
        }
      } catch (e){
        if (isPermissionDeniedError(e)){
          promptFirebaseAuthResync(s.u);
          return;
        }
        recordDiagError('bootSession', e);
      }
    }
  })();
}

/* =========================================================================
   MỤC 4 & V5 — Tactile Luxe Press v2 (Đàn hồi vật lý + Ánh sáng điểm chạm + Sóng Ripple + Vi xúc giác)
   ========================================================================= */
if (typeof document !== 'undefined'){
  (function pressFX(){
    const SEL = '.btn,.chip,.amt-chip,.date-chip,.cat-opt,.stmt-mode-btn,.theme-card,.peer-pill,.mtop-peer,.cmd-trigger,.cmd-item,.chat-btn,.chat-fab,.quick-fab,.chat-thread,.nav a,.mobile-nav a,.mnav-btn,.more-item,.card-link,.pw-toggle,.icon-ghost,.x,.chat-back,tr.row';
    const RIPPLE_SEL = '.btn,.chip,.amt-chip,.date-chip,.cat-opt,.stmt-mode-btn,.theme-card,.peer-pill,.cmd-item,.more-item,.card-link,.nav a,.mnav-btn';
    const SPOT_SEL = '.btn,.chip,.more-item,.card-link,.stat,.cat-opt';
    const HOLD = 110;
    const reduceMotion = () => typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let cur = null, timer = 0, rafSpot = 0, lastMoveEv = null;

    function flush(){
      _pressHoldBusy = false;
      if (_pressPending){
        _pressPending = false;
        renderNow({ bypassPress:true });
      }
    }
    function spawnRipple(node, ev){
      if (reduceMotion() || !node.matches || !node.matches(RIPPLE_SEL)) return;
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;
      const size = Math.max(rect.width, rect.height) * 1.15;
      const wave = document.createElement('span');
      wave.className = 'press-wave';
      wave.setAttribute('aria-hidden', 'true');
      wave.style.setProperty('--rx', x.toFixed(1) + 'px');
      wave.style.setProperty('--ry', y.toFixed(1) + 'px');
      wave.style.setProperty('--rw', Math.min(260, Math.max(64, size)).toFixed(1) + 'px');
      node.appendChild(wave);
      const clean = () => { if (wave.parentNode) wave.parentNode.removeChild(wave); };
      wave.addEventListener('animationend', clean, { once:true });
      setTimeout(clean, 600);
    }
    function maybeHaptic(node, ev){
      if (ev.pointerType !== 'touch' || reduceMotion()) return;
      if (node.classList && (node.classList.contains('primary') || node.classList.contains('danger') || node.classList.contains('quick-fab'))){
        try { if (navigator.vibrate) navigator.vibrate(8); } catch (_){}
      }
    }
    function down(node, ev){
      if (cur) cur.classList.remove('is-press');
      cur = node;
      _pressHoldBusy = true;
      clearTimeout(timer);
      node.classList.add('is-press');
      spawnRipple(node, ev);
      maybeHaptic(node, ev);
    }
    function up(){
      if (!cur && !_pressHoldBusy) return;
      if (cur) cur.classList.remove('is-press');
      cur = null;
      clearTimeout(timer);
      timer = setTimeout(flush, HOLD);
    }

    document.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const start = e.target && e.target.nodeType === 1 ? e.target : (e.target && e.target.parentElement);
      if (!start || !start.closest) return;
      const node = start.closest(SEL);
      if (!node) return;
      // Không kích hoạt nháy hàng tr.row khi bấm vào ô hành động trống [data-act="noop"]
      if (node.tagName === 'TR' && start.closest('[data-act="noop"]')) return;
      if (node.disabled || node.getAttribute('aria-disabled') === 'true') return;
      down(node, e);
    }, true);

    document.addEventListener('pointermove', e => {
      if (e.pointerType !== 'mouse') return;
      lastMoveEv = e;
      if (rafSpot) return;
      rafSpot = requestAnimationFrame(() => {
        rafSpot = 0;
        const ev = lastMoveEv;
        if (!ev || !ev.target || !ev.target.closest) return;
        const hero = ev.target.closest('.hero');
        if (hero){
          const hr = hero.getBoundingClientRect();
          if (hr.width && hr.height){
            hero.style.setProperty('--hx', (((ev.clientX - hr.left) / hr.width) * 100).toFixed(1) + '%');
            hero.style.setProperty('--hy', (((ev.clientY - hr.top) / hr.height) * 100).toFixed(1) + '%');
          }
        }
        const spot = ev.target.closest(SPOT_SEL);
        if (!spot) return;
        const r = spot.getBoundingClientRect();
        if (!r.width || !r.height) return;
        spot.style.setProperty('--px', (ev.clientX - r.left).toFixed(1) + 'px');
        spot.style.setProperty('--py', (ev.clientY - r.top).toFixed(1) + 'px');
      });
    }, { passive:true });

    ['pointerup','pointercancel'].forEach(ev => document.addEventListener(ev, up, true));
    window.addEventListener('scroll', () => { if (cur) up(); }, true);
    window.addEventListener('blur', up);
  })();
}

// Xuất móc kiểm thử cho selftest.js (chỉ dùng khi chạy Node hoặc ?selftest=1)
if (_isTestEnv && typeof globalThis !== 'undefined'){
  globalThis.__SOCHUNG_V4__ = {
    APP_VERSION, MAX_AMOUNT, MIN_PW_LEN, CATEGORIES, CAT_IC, ROLES,
    V, Norm, Pair, Store, Data, Idx, ACTIONS, A,
    vnd, fmtInputNum, shortVnd, localISODate, relativeISODate, localMonthKey, monthKeyOf, initial, esc, csvCell, csvNum, csvText,
    sha256Sync, docSoTienVND, formatStatementBalanceWords, getStatementPresetDates,
    buildBankStatementData, serializeBankStatementCSV, renderStatementModalBodyHTML, openStatementModal,
    THEMES, getSavedThemePref, resolveEffectiveTheme, getThemeMeta, applyTheme, renderThemeCardsHTML, openThemeModal, selectTheme,
    split, owedOf, remainOf, statusOf, parseAmount,
    computeGroupShares, assertShares, planSettle, netBalance, balanceText, myStats, netSeries, svgLine,
    groupNetBalances, buildChatBubblesHTML,
    quickAmountSuggestions, evalPasswordStrength, guessCategoryFromTitle, renderCommandListHTML,
    getFilteredMyTxns, resetTxnFilters,
    sanitizeForFirebase, runDataIntegrityAudit, assertFreshRole,
    loadPinConfig, savePinConfig, lockScreenNow, unlockWithPin, disablePinLock,
    setPinLockedPersist, isPinLockedPersist,
    saveSession, getLoginGuardVerified, recordLoginFailure, clearLoginFailures,
    getPinGuardVerified, recordPinFailure, clearPinFailures,
    computeBackupKeyedHmac, exportBackup, onImportFileSelected, makePasswordHash,
    applyCollection, rebuildIdx, parseHash, once,
    sendMessage, checkLogin, reconcileHalfConfirmedSettlements, pruneExcessActivity,
    setTestContext(ctx){
      if ('me' in ctx) me = ctx.me;
      if ('peer' in ctx) peer = ctx.peer;
      if ('route' in ctx) route = ctx.route;
      if ('uiFilter' in ctx) Object.assign(uiFilter, ctx.uiFilter);
    },
    getTestContext(){ return { me, peer, route, uiFilter }; },
    stat, svgBars, svgDonut, vAdmin, renderChat, openChat, closeChat,
    handlers: {
      payTxn, markPaid, confirmSettlement, rejectSettlement, submitTxn, doDelete,
      markGroupPaid, confirmGroupPaid, rejectGroupPaid, toggleGroupParticipant,
      respondFriend, sendFriendRequest, cancelFriendRequest, saveUserCred, changePw,
      doResetPw, toggleArgon2UpgradeFlag
    }
  };
  globalThis.__SOCHUNG_V5__ = globalThis.__SOCHUNG_V4__;
  globalThis.__SOCHUNG_V6__ = globalThis.__SOCHUNG_V4__;
  globalThis.__SOCHUNG_V7__ = globalThis.__SOCHUNG_V4__;
  globalThis.__SOCHUNG_V8__ = globalThis.__SOCHUNG_V4__;
}
/* ===== /V4 ===== */
})();