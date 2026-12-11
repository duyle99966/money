//! Strict input validation, Vietnamese folding, CSV formula defense, and prototype-pollution guards.

#![forbid(unsafe_code)]

pub const MAX_AMOUNT: i64 = 100_000_000_000; // 100 tỷ ₫

const FORBIDDEN_PROTO_KEYS: &[&str] = &[
    "__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty",
];

/// Fast, zero-regex Vietnamese diacritic folding + ASCII lowercase.
pub fn fold_vietnamese(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.trim().chars() {
        let mapped = match ch {
            'a' | 'à' | 'á' | 'ả' | 'ã' | 'ạ'
            | 'ă' | 'ằ' | 'ắ' | 'ẳ' | 'ẵ' | 'ặ'
            | 'â' | 'ầ' | 'ấ' | 'ẩ' | 'ẫ' | 'ậ'
            | 'A' | 'À' | 'Á' | 'Ả' | 'Ã' | 'Ạ'
            | 'Ă' | 'Ằ' | 'Ắ' | 'Ẳ' | 'Ẵ' | 'Ặ'
            | 'Â' | 'Ầ' | 'Ấ' | 'Ẩ' | 'Ẫ' | 'Ậ' => 'a',
            'd' | 'đ' | 'D' | 'Đ' => 'd',
            'e' | 'è' | 'é' | 'ẻ' | 'ẽ' | 'ẹ'
            | 'ê' | 'ề' | 'ế' | 'ể' | 'ễ' | 'ệ'
            | 'E' | 'È' | 'É' | 'Ẻ' | 'Ẽ' | 'Ẹ'
            | 'Ê' | 'Ề' | 'Ế' | 'Ể' | 'Ễ' | 'Ệ' => 'e',
            'i' | 'ì' | 'í' | 'ỉ' | 'ĩ' | 'ị'
            | 'I' | 'Ì' | 'Í' | 'Ỉ' | 'Ĩ' | 'Ị' => 'i',
            'o' | 'ò' | 'ó' | 'ỏ' | 'õ' | 'ọ'
            | 'ô' | 'ồ' | 'ố' | 'ổ' | 'ỗ' | 'ộ'
            | 'ơ' | 'ờ' | 'ớ' | 'ở' | 'ỡ' | 'ợ'
            | 'O' | 'Ò' | 'Ó' | 'Ỏ' | 'Õ' | 'Ọ'
            | 'Ô' | 'Ồ' | 'Ố' | 'Ổ' | 'Ỗ' | 'Ộ'
            | 'Ơ' | 'Ờ' | 'Ớ' | 'Ở' | 'Ỡ' | 'Ợ' => 'o',
            'u' | 'ù' | 'ú' | 'ủ' | 'ũ' | 'ụ'
            | 'ư' | 'ừ' | 'ứ' | 'ử' | 'ữ' | 'ự'
            | 'U' | 'Ù' | 'Ú' | 'Ủ' | 'Ũ' | 'Ụ'
            | 'Ư' | 'Ừ' | 'Ứ' | 'Ử' | 'Ữ' | 'Ự' => 'u',
            'y' | 'ỳ' | 'ý' | 'ỷ' | 'ỹ' | 'ỵ'
            | 'Y' | 'Ỳ' | 'Ý' | 'Ỷ' | 'Ỹ' | 'Ỵ' => 'y',
            '\u{0300}'..='\u{036f}' => continue, // strip NFD combining marks
            c if c.is_ascii_uppercase() => c.to_ascii_lowercase(),
            c => c,
        };
        out.push(mapped);
    }
    out
}

/// Strict VND integer parser matching V.money rules with explicit error codes (-1..-5).
pub fn parse_money_vnd_code(input: &str) -> Result<i64, i64> {
    // Strip trailing currency suffix (vnđ, vnd, ₫, đ, d) case-insensitively
    let mut s = input.trim();
    let lower = s.to_lowercase();
    for suf in ["vnđ", "vnd", "₫", "đ", "d"] {
        if lower.ends_with(suf) && s.is_char_boundary(s.len() - suf.len()) {
            s = s[..s.len() - suf.len()].trim_end();
            break;
        }
    }
    if s.is_empty() {
        return Err(-1);
    }
    if !s.bytes().all(|b| b.is_ascii_digit() || b == b'.' || b == b',' || b == b' ') {
        return Err(-2);
    }
    let has_dot = s.contains('.');
    let has_comma = s.contains(',');
    let has_space = s.contains(' ');
    let sep_count = (has_dot as u8) + (has_comma as u8) + (has_space as u8);
    if sep_count > 1 {
        return Err(-2);
    }

    let mut digits = String::with_capacity(s.len());
    if sep_count == 1 {
        let sep = if has_dot { '.' } else if has_comma { ',' } else { ' ' };
        let mut parts = s.split(sep);
        let Some(first) = parts.next() else { return Err(-2); };
        if first.is_empty() || first.len() > 3 || !first.bytes().all(|b| b.is_ascii_digit()) {
            return Err(-2);
        }
        digits.push_str(first);
        let mut count = 1usize;
        for part in parts {
            count += 1;
            if part.len() != 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
                return Err(-2);
            }
            digits.push_str(part);
        }
        if count < 2 {
            return Err(-2);
        }
    } else {
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(-2);
        }
        digits.push_str(s);
    }

    if digits.len() > 15 {
        return Err(-5);
    }
    let val: i64 = digits.parse().map_err(|_| -5)?;
    if val <= 0 {
        return Err(-3);
    }
    if val > MAX_AMOUNT {
        return Err(-4);
    }
    Ok(val)
}

/// Strict VND integer parser matching V.money rules + overflow safety.
/// Returns negative error code in FFI, descriptive &'static str in Rust.
pub fn parse_money_vnd(input: &str) -> Result<i64, &'static str> {
    parse_money_vnd_code(input).map_err(|code| match code {
        -1 => "Hãy nhập số tiền",
        -2 => "Chỉ nhập số nguyên VND",
        -3 => "Số tiền phải lớn hơn 0",
        -4 => "Số tiền vượt giới hạn (tối đa 100 tỷ ₫)",
        _ => "Số tiền vượt giới hạn",
    })
}

pub fn is_safe_firebase_key(k: &str) -> bool {
    if k.is_empty() || k.len() > 128 {
        return false;
    }
    if FORBIDDEN_PROTO_KEYS.iter().any(|&r| r.eq_ignore_ascii_case(k)) {
        return false;
    }
    !k.bytes().any(|b| b <= 0x1F || b == 0x7F || matches!(b, b'.' | b'$' | b'#' | b'[' | b']' | b'/'))
}

pub fn sanitize_text(input: &str, max_chars: usize, multiline: bool) -> String {
    let mut cleaned = String::with_capacity(input.len());
    for ch in input.chars() {
        let cp = ch as u32;
        if cp <= 0x08 || cp == 0x0B || cp == 0x0C || (0x0E..=0x1F).contains(&cp)
            || (0x7F..=0x9F).contains(&cp)
            || (0x200B..=0x200F).contains(&cp)
            || cp == 0xFEFF
            || (0x202A..=0x202E).contains(&cp)
            || (0x2066..=0x2069).contains(&cp)
        {
            continue;
        }
        cleaned.push(ch);
    }
    let mut out = String::with_capacity(cleaned.len());
    if multiline {
        let normalized = cleaned.replace("\r\n", "\n").replace('\r', "\n");
        let mut prev_space = false;
        let mut nl_run = 0usize;
        for ch in normalized.trim().chars() {
            if ch == '\n' {
                prev_space = false;
                nl_run += 1;
                if nl_run <= 2 {
                    out.push('\n');
                }
            } else if ch == ' ' || ch == '\t' {
                nl_run = 0;
                if !prev_space {
                    out.push(' ');
                    prev_space = true;
                }
            } else {
                nl_run = 0;
                prev_space = false;
                out.push(ch);
            }
        }
    } else {
        let mut prev_space = false;
        for ch in cleaned.trim().chars() {
            if ch.is_whitespace() {
                if !prev_space {
                    out.push(' ');
                    prev_space = true;
                }
            } else {
                prev_space = false;
                out.push(ch);
            }
        }
    }
    if out.chars().count() > max_chars {
        out.chars().take(max_chars).collect()
    } else {
        out
    }
}

/// CSV text sanitizer with RFC 4180 quoting and full formula-injection defense.
pub fn csv_text(val: &str) -> String {
    let s = sanitize_text(val, 4096, true).replace('\n', " · ");
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let first_non_ws = trimmed
        .chars()
        .find(|c| !c.is_whitespace() && *c != '\u{00A0}');
    let needs_prefix = matches!(
        first_non_ws,
        Some('=' | '+' | '-' | '@' | '|' | '\u{FF1D}' | '\u{FF0B}' | '\u{FF0D}' | '\u{FF20}' | '\u{FF5C}')
    );
    let mut inner = String::with_capacity(trimmed.len() + 4);
    if needs_prefix {
        inner.push('\'');
    }
    for ch in trimmed.chars() {
        if ch == '"' {
            inner.push_str("\"\"");
        } else {
            inner.push(ch);
        }
    }
    format!("\"{}\"", inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_money_vnd() {
        assert_eq!(parse_money_vnd("200000"), Ok(200_000));
        assert_eq!(parse_money_vnd("200.000"), Ok(200_000));
        assert_eq!(parse_money_vnd("1.500.000 ₫"), Ok(1_500_000));
        assert_eq!(parse_money_vnd("1.500.000 vnđ"), Ok(1_500_000));
        assert_eq!(parse_money_vnd("250.000 Vnđ"), Ok(250_000));
        assert_eq!(parse_money_vnd("99.000 VNĐ"), Ok(99_000));
        assert_eq!(parse_money_vnd("50 000"), Ok(50_000));
        assert_eq!(parse_money_vnd("1,500,000"), Ok(1_500_000));
        assert!(parse_money_vnd("1,5").is_err());
        assert!(parse_money_vnd("1.50").is_err());
        assert!(parse_money_vnd("-5000").is_err());
        assert!(parse_money_vnd("0").is_err());
        assert!(parse_money_vnd("99999999999999999999").is_err());
    }

    #[test]
    fn test_fold_vietnamese() {
        assert_eq!(fold_vietnamese("Phở bò tái lăn"), "pho bo tai lan");
        assert_eq!(fold_vietnamese("ĐẶNG DUY NGUYÊN"), "dang duy nguyen");
        assert_eq!(fold_vietnamese("Cà phê sữa đá"), "ca phe sua da");
    }

    #[test]
    fn test_csv_injection_guard() {
        assert_eq!(csv_text("=SUM(A1:A5)"), "\"'=SUM(A1:A5)\"");
        assert_eq!(csv_text("  +CMD"), "\"'+CMD\"");
        assert_eq!(csv_text("＝SUM(A1)"), "\"'＝SUM(A1)\"");
    }

    #[test]
    fn test_safe_firebase_key() {
        assert!(!is_safe_firebase_key("__proto__"));
        assert!(!is_safe_firebase_key("__PROTO__"));
        assert!(!is_safe_firebase_key("Constructor"));
        assert!(!is_safe_firebase_key("toString"));
        assert!(!is_safe_firebase_key("a/b"));
        assert!(!is_safe_firebase_key("a.b"));
        assert!(is_safe_firebase_key("duy_nguyen"));
        assert!(is_safe_firebase_key("title"));
        assert!(is_safe_firebase_key("paid_by"));
    }
}
