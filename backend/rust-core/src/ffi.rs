//! Minimal zero-dependency WASM FFI bridge over linear memory.

use std::cell::RefCell;
use std::slice;
use crate::chat_guard;
use crate::crypto;
use crate::group_solver;
use crate::ledger::{self, LedgerEngine};
use crate::validate;

thread_local! {
    static RESULT_BUF: RefCell<Vec<u8>> = RefCell::new(Vec::new());
    static LEDGER: RefCell<LedgerEngine> = RefCell::new(LedgerEngine::default());
}

fn set_result_bytes(bytes: &[u8]) -> usize {
    RESULT_BUF.with(|b| {
        let mut v = b.borrow_mut();
        v.clear();
        v.extend_from_slice(bytes);
        v.len()
    })
}

fn read_str<'a>(ptr: *const u8, len: usize) -> &'a str {
    if ptr.is_null() || len == 0 {
        return "";
    }
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(bytes).unwrap_or("")
}

fn read_bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if ptr.is_null() || len == 0 {
        return &[];
    }
    unsafe { slice::from_raw_parts(ptr, len) }
}

#[no_mangle]
pub extern "C" fn wasm_alloc(len: usize) -> *mut u8 {
    let size = len.max(1);
    let mut buf = vec![0u8; size].into_boxed_slice();
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

#[no_mangle]
pub extern "C" fn wasm_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let size = len.max(1);
    unsafe {
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, size)));
    }
}

#[no_mangle]
pub extern "C" fn wasm_res_ptr() -> *const u8 {
    RESULT_BUF.with(|b| b.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_res_len() -> usize {
    RESULT_BUF.with(|b| b.borrow().len())
}

#[no_mangle]
pub extern "C" fn wasm_sha256_hex(ptr: *const u8, len: usize) -> usize {
    let hex = crypto::sha256_hex(read_bytes(ptr, len));
    set_result_bytes(hex.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_hmac_sha256_hex(
    key_ptr: *const u8,
    key_len: usize,
    msg_ptr: *const u8,
    msg_len: usize,
) -> usize {
    let mac = crypto::hmac_sha256(read_bytes(key_ptr, key_len), read_bytes(msg_ptr, msg_len));
    set_result_bytes(crypto::to_hex(&mac).as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_pbkdf2_phc(
    pw_ptr: *const u8,
    pw_len: usize,
    salt_ptr: *const u8,
    salt_len: usize,
    iterations: u32,
) -> usize {
    let pw = read_str(pw_ptr, pw_len);
    let salt = read_bytes(salt_ptr, salt_len);
    let phc = crypto::make_pbkdf2_phc(pw, salt, iterations.clamp(1000, 2_000_000));
    set_result_bytes(phc.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_argon2id_phc(
    pw_ptr: *const u8,
    pw_len: usize,
    salt_ptr: *const u8,
    salt_len: usize,
    mem_kib: u32,
    time_cost: u32,
) -> usize {
    let pw = read_str(pw_ptr, pw_len);
    let salt = read_bytes(salt_ptr, salt_len);
    match crypto::make_argon2id_phc(pw, salt, mem_kib, time_cost) {
        Ok(phc) => set_result_bytes(phc.as_bytes()),
        Err(_) => set_result_bytes(b""),
    }
}

/// Returns: 0 = mismatch, 1 = verified (modern), 2 = verified (legacy sha256)
#[no_mangle]
pub extern "C" fn wasm_verify_password(
    pw_ptr: *const u8,
    pw_len: usize,
    hash_ptr: *const u8,
    hash_len: usize,
) -> i32 {
    let pw = read_str(pw_ptr, pw_len);
    let hash = read_str(hash_ptr, hash_len);
    let (ok, is_legacy) = crypto::verify_password_hash(pw, hash);
    if !ok {
        0
    } else if is_legacy {
        2
    } else {
        1
    }
}

#[no_mangle]
pub extern "C" fn wasm_fold_vi(ptr: *const u8, len: usize) -> usize {
    let folded = validate::fold_vietnamese(read_str(ptr, len));
    set_result_bytes(folded.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_parse_money(ptr: *const u8, len: usize) -> i64 {
    match validate::parse_money_vnd_code(read_str(ptr, len)) {
        Ok(v) => v,
        Err(code) => code,
    }
}

#[no_mangle]
pub extern "C" fn wasm_is_safe_firebase_key(ptr: *const u8, len: usize) -> i32 {
    if validate::is_safe_firebase_key(read_str(ptr, len)) { 1 } else { 0 }
}

#[no_mangle]
pub extern "C" fn wasm_csv_text(ptr: *const u8, len: usize) -> usize {
    let out = validate::csv_text(read_str(ptr, len));
    set_result_bytes(out.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_doc_so_tien(amount: i64) -> usize {
    let words = ledger::doc_so_tien_vnd(amount);
    set_result_bytes(words.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_index_txns(ptr: *const u8, len: usize) -> usize {
    let tsv = read_str(ptr, len);
    LEDGER.with(|eng| {
        let mut e = eng.borrow_mut();
        e.load_tsv(tsv);
        e.txns.len()
    })
}

#[no_mangle]
pub extern "C" fn wasm_upsert_txn(ptr: *const u8, len: usize) -> usize {
    let line = read_str(ptr, len);
    LEDGER.with(|eng| eng.borrow_mut().upsert_tsv_line(line))
}

#[no_mangle]
pub extern "C" fn wasm_remove_txn(ptr: *const u8, len: usize) -> usize {
    let id = read_str(ptr, len);
    LEDGER.with(|eng| eng.borrow_mut().remove_by_id(id))
}

#[no_mangle]
pub extern "C" fn wasm_query_txns(ptr: *const u8, len: usize) -> usize {
    let q = read_str(ptr, len);
    let out = LEDGER.with(|eng| eng.borrow().query(q));
    set_result_bytes(out.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_audit_integrity(ptr: *const u8, len: usize) -> usize {
    let res = ledger::audit_integrity_tsv(read_str(ptr, len));
    set_result_bytes(res.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_compute_group_shares(
    amount: i64,
    paid_ptr: *const u8,
    paid_len: usize,
    part_ptr: *const u8,
    part_len: usize,
) -> usize {
    let paid_by = read_str(paid_ptr, paid_len);
    let participants_nl = read_str(part_ptr, part_len);
    let res = group_solver::compute_group_shares_tsv(amount, paid_by, participants_nl);
    set_result_bytes(res.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_simplify_group_debts(ptr: *const u8, len: usize) -> usize {
    let res = group_solver::simplify_group_debts_tsv(read_str(ptr, len));
    set_result_bytes(res.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_sanitize_chat(ptr: *const u8, len: usize) -> usize {
    let clean = chat_guard::sanitize_chat_message(read_str(ptr, len));
    set_result_bytes(clean.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_extract_txn_ref(ptr: *const u8, len: usize) -> usize {
    let out = chat_guard::extract_txn_ref(read_str(ptr, len)).unwrap_or_default();
    set_result_bytes(out.as_bytes())
}

#[no_mangle]
pub extern "C" fn wasm_allow_chat_send(ptr: *const u8, len: usize, now_ms: u64) -> i32 {
    if chat_guard::allow_chat_send_csv(read_str(ptr, len), now_ms) { 1 } else { 0 }
}
