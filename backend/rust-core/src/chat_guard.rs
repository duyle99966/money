//! Chat sanitization, sliding-window rate guard, and safe #tx:<id> extraction.

#![forbid(unsafe_code)]

use crate::validate::sanitize_text;

pub const MAX_CHAT_LEN: usize = 2000;

/// Clean chat message (strips bidi/zero-width/control chars, preserves newlines up to 2000 chars).
pub fn sanitize_chat_message(raw: &str) -> String {
    sanitize_text(raw, MAX_CHAT_LEN, true)
}

/// Extract safe transaction reference id if text contains `#tx:<alnum_id>` (6..40 chars).
pub fn extract_txn_ref(msg: &str) -> Option<String> {
    let bytes = msg.as_bytes();
    let needle = b"#tx:";
    let mut i = 0usize;
    while i + needle.len() < bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let start = i + needle.len();
            let mut end = start;
            while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
                end += 1;
            }
            let len = end - start;
            if (6..=40).contains(&len) {
                return std::str::from_utf8(&bytes[start..end]).ok().map(|s| s.to_string());
            }
        }
        i += 1;
    }
    None
}

/// Sliding-window rate limit check: max 30 messages / 60s and >= 400ms cooldown.
pub fn allow_chat_send(timestamps_ms: &[u64], now_ms: u64) -> bool {
    if let Some(&last) = timestamps_ms.last() {
        if now_ms.saturating_sub(last) < 400 {
            return false;
        }
    }
    let recent = timestamps_ms
        .iter()
        .filter(|&&t| now_ms.saturating_sub(t) < 60_000)
        .count();
    recent < 30
}

/// Parse comma/newline-separated `u64` millisecond timestamps and validate rate limit.
pub fn allow_chat_send_csv(ts_csv: &str, now_ms: u64) -> bool {
    let stamps: Vec<u64> = ts_csv
        .split(|c| c == ',' || c == '\n' || c == '\t')
        .filter_map(|s| s.trim().parse::<u64>().ok())
        .collect();
    allow_chat_send(&stamps, now_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_and_ref() {
        let s = sanitize_chat_message("  Nhắc trả #tx:abc123def \u{202E}test\n\n\n\nhi ");
        assert!(!s.contains('\u{202E}'));
        assert_eq!(extract_txn_ref(&s).as_deref(), Some("abc123def"));
        assert!(allow_chat_send(&[1000, 2000], 3000));
        assert!(!allow_chat_send(&[2800], 3000));
    }
}
