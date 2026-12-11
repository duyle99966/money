//! Integer-only VND financial math, Vietnamese amount-in-words,
//! high-speed in-memory transaction indexing/filtering, and O(N+M) integrity audit.

#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};
use crate::validate::{fold_vietnamese, MAX_AMOUNT};

/// Immutable split rule: payer receives ceil(amount/2), partner receives floor(amount/2).
#[inline]
pub fn split_pair(amount: i64) -> (i64, i64) {
    let a = if amount > 0 { amount } else { 0 };
    let partner = a / 2;
    let payer = a - partner;
    (payer, partner)
}

const VI_DIGITS: [&str; 10] = [
    "không", "một", "hai", "ba", "bốn", "năm", "sáu", "bảy", "tám", "chín",
];
const VI_UNITS: [&str; 5] = ["", "nghìn", "triệu", "tỷ", "nghìn tỷ"];

fn read_triple_vi(tram: usize, chuc: usize, donvi: usize, has_higher: bool) -> String {
    let mut parts: Vec<&'static str> = Vec::with_capacity(6);
    if has_higher || tram > 0 {
        parts.push(VI_DIGITS[tram]);
        parts.push("trăm");
    }
    if chuc == 0 {
        if donvi > 0 {
            if has_higher || tram > 0 {
                parts.push("lẻ");
            }
            parts.push(VI_DIGITS[donvi]);
        }
    } else if chuc == 1 {
        parts.push("mười");
        if donvi == 5 {
            parts.push("lăm");
        } else if donvi > 0 {
            parts.push(VI_DIGITS[donvi]);
        }
    } else {
        parts.push(VI_DIGITS[chuc]);
        parts.push("mươi");
        if donvi == 1 {
            parts.push("mốt");
        } else if donvi == 4 {
            parts.push("tư");
        } else if donvi == 5 {
            parts.push("lăm");
        } else if donvi > 0 {
            parts.push(VI_DIGITS[donvi]);
        }
    }
    parts.join(" ")
}

pub fn doc_so_tien_vnd(amount: i64) -> String {
    if amount == 0 {
        return "Không đồng chẵn".to_string();
    }
    let neg = amount < 0;
    let mut abs = amount.unsigned_abs();
    let mut groups: Vec<u16> = Vec::with_capacity(6);
    while abs > 0 {
        groups.push((abs % 1000) as u16);
        abs /= 1000;
    }
    let mut chunks: Vec<String> = Vec::with_capacity(groups.len());
    for i in (0..groups.len()).rev() {
        let g = groups[i];
        if g == 0 {
            continue;
        }
        let tram = (g / 100) as usize;
        let chuc = ((g % 100) / 10) as usize;
        let donvi = (g % 10) as usize;
        let has_higher = i < groups.len() - 1;
        let words = read_triple_vi(tram, chuc, donvi, has_higher);
        let unit = VI_UNITS.get(i).copied().unwrap_or("");
        if unit.is_empty() {
            chunks.push(words);
        } else {
            chunks.push(format!("{} {}", words, unit));
        }
    }
    let mut sentence = format!("{} đồng chẵn", chunks.join(" "));
    if neg {
        sentence = format!("âm {}", sentence);
    }
    let mut chars = sentence.chars();
    match chars.next() {
        None => String::new(),
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

/// Compact transaction record stored in Rust memory for sub-millisecond search/sort/stats.
#[derive(Clone, Debug)]
pub struct IndexedTxn {
    pub id: String,
    pub pair_id: String,
    pub title_folded: String,
    pub note_folded: String,
    pub category: String,
    pub month: String,
    pub date: String,
    pub created_at: String,
    pub paid_by: String,
    pub amount: i64,
    pub repaid: i64,
    pub disputed: bool,
    pub status_code: u8, // 0=OPEN, 1=PARTIALLY_SETTLED, 2=SETTLED
}

#[derive(Default)]
pub struct LedgerEngine {
    pub txns: Vec<IndexedTxn>,
}

impl IndexedTxn {
    /// Parse a single 12-column TSV line into an IndexedTxn.
    pub fn from_tsv_line(line: &str) -> Option<Self> {
        if line.is_empty() {
            return None;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 12 {
            return None;
        }
        let amount: i64 = cols[7].parse().unwrap_or(0);
        let repaid: i64 = cols[8].parse().unwrap_or(0);
        if amount <= 0 || amount > MAX_AMOUNT {
            return None;
        }
        let owed = amount / 2;
        let rem = (owed - repaid.max(0)).max(0);
        let status_code = if rem == 0 {
            2
        } else if repaid > 0 {
            1
        } else {
            0
        };
        Some(IndexedTxn {
            id: cols[0].to_string(),
            pair_id: cols[1].to_string(),
            date: cols[2].to_string(),
            created_at: cols[3].to_string(),
            month: cols[4].to_string(),
            category: cols[5].to_string(),
            paid_by: cols[6].to_string(),
            amount,
            repaid: repaid.max(0),
            disputed: cols[9] == "1",
            title_folded: fold_vietnamese(cols[10]),
            note_folded: fold_vietnamese(cols[11]),
            status_code,
        })
    }
}

impl LedgerEngine {
    /// Load tab-separated compact lines exported from JS:
    /// id\tpair_id\tdate\tcreated_at\tmonth\tcategory\tpaid_by\tamount\trepaid\tdisputed\ttitle\tnote
    pub fn load_tsv(&mut self, tsv: &str) {
        self.txns.clear();
        for line in tsv.lines() {
            if let Some(rec) = IndexedTxn::from_tsv_line(line) {
                self.txns.push(rec);
            }
        }
    }

    /// Incrementally insert or update a single 12-column TSV row without reloading the entire table.
    pub fn upsert_tsv_line(&mut self, line: &str) -> usize {
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if let Some(rec) = IndexedTxn::from_tsv_line(trimmed) {
            if let Some(pos) = self.txns.iter().position(|t| t.id == rec.id) {
                self.txns[pos] = rec;
            } else {
                self.txns.push(rec);
            }
        }
        self.txns.len()
    }

    /// Incrementally remove a single transaction by ID without reloading the entire table.
    pub fn remove_by_id(&mut self, id: &str) -> usize {
        let clean = id.trim();
        if let Some(pos) = self.txns.iter().position(|t| t.id == clean) {
            self.txns.swap_remove(pos);
        }
        self.txns.len()
    }

    /// Filter + sort + aggregate in a single pass.
    /// Query format (tab-separated): pair_id\tviewer\tstatus\tcat\tmonth\tsort\tq
    /// Output format: total_in_pair\tmatched_count\tsum_amount\tsum_share\n<id1>\n<id2>...
    pub fn query(&self, q_tsv: &str) -> String {
        let cols: Vec<&str> = q_tsv.split('\t').collect();
        if cols.len() < 7 {
            return "0\t0\t0\t0".to_string();
        }
        let pair_id = cols[0];
        let viewer = cols[1];
        let status = cols[2];
        let cat = cols[3];
        let month = cols[4];
        let sort = cols[5];
        let q = fold_vietnamese(cols[6]);

        let mut total_in_pair: usize = 0;
        let mut matched: Vec<&IndexedTxn> = Vec::new();
        let mut sum_amt: i64 = 0;
        let mut sum_share: i64 = 0;

        for t in &self.txns {
            if t.pair_id != pair_id {
                continue;
            }
            total_in_pair += 1;

            match status {
                "OPEN" if t.status_code != 0 => continue,
                "PARTIALLY_SETTLED" if t.status_code != 1 => continue,
                "SETTLED" if t.status_code != 2 => continue,
                _ => {}
            }
            if cat == "DISPUTED" {
                if !t.disputed {
                    continue;
                }
            } else if cat != "ALL" && t.category != cat {
                continue;
            }
            if month != "ALL" && t.month != month {
                continue;
            }
            if !q.is_empty() && !t.title_folded.contains(&q) && !t.note_folded.contains(&q) {
                continue;
            }

            sum_amt = sum_amt.saturating_add(t.amount);
            let (payer_share, partner_share) = split_pair(t.amount);
            let my_share = if t.paid_by == viewer { payer_share } else { partner_share };
            sum_share = sum_share.saturating_add(my_share);
            matched.push(t);
        }

        match sort {
            "old" => matched.sort_by(|a, b| a.date.cmp(&b.date).then_with(|| a.created_at.cmp(&b.created_at))),
            "high" => matched.sort_by(|a, b| b.amount.cmp(&a.amount).then_with(|| b.date.cmp(&a.date))),
            "low" => matched.sort_by(|a, b| a.amount.cmp(&b.amount).then_with(|| b.date.cmp(&a.date))),
            _ => matched.sort_by(|a, b| b.date.cmp(&a.date).then_with(|| b.created_at.cmp(&a.created_at))),
        }

        let mut out = format!("{}\t{}\t{}\t{}", total_in_pair, matched.len(), sum_amt, sum_share);
        for t in matched {
            out.push('\n');
            out.push_str(&t.id);
        }
        out
    }
}

/// O(N + M) Data Integrity Audit replacing O(N * M) JS nested loop.
/// Input TSV sections separated by "\n---SECTION---\n":
/// Section 0 (txns): id\ttitle\tamount\trepaid\tinvalid_str\tapplied_sids_comma
/// Section 1 (settlements): id\ttxn_id\tamount\tstatus\tinvalid_str
/// Section 2 (savings): id
/// Section 3 (savings_entries): id\tsavings_id\tamount
pub fn audit_integrity_tsv(input: &str) -> String {
    let sections: Vec<&str> = input.split("\n---SECTION---\n").collect();
    if sections.len() < 4 {
        return String::new();
    }

    let mut issues: Vec<String> = Vec::new();
    let mut info_notes: Vec<String> = Vec::new();

    struct TxnRow<'a> {
        id: &'a str,
        title: &'a str,
        amount: i64,
        repaid: i64,
        applied: HashSet<&'a str>,
    }

    let mut txn_map: HashMap<&str, TxnRow<'_>> = HashMap::new();
    let mut txn_order: Vec<&str> = Vec::new();
    for line in sections[0].lines() {
        if line.is_empty() {
            continue;
        }
        let c: Vec<&str> = line.split('\t').collect();
        if c.len() < 6 {
            continue;
        }
        if !c[4].is_empty() {
            issues.push(format!("Giao dịch [{}] “{}”: lỗi định dạng ({})", c[0], c[1], c[4]));
        }
        let amount = c[2].parse::<i64>().unwrap_or(0);
        let repaid = c[3].parse::<i64>().unwrap_or(0);
        let applied: HashSet<&str> = c[5].split(',').filter(|x| !x.is_empty()).collect();
        txn_order.push(c[0]);
        txn_map.insert(
            c[0],
            TxnRow {
                id: c[0],
                title: c[1],
                amount,
                repaid,
                applied,
            },
        );
    }

    let mut confirmed_sum_by_txn: HashMap<&str, i64> = HashMap::new();
    for line in sections[1].lines() {
        if line.is_empty() {
            continue;
        }
        let c: Vec<&str> = line.split('\t').collect();
        if c.len() < 5 {
            continue;
        }
        let sid = c[0];
        let tid = c[1];
        let amt = c[2].parse::<i64>().unwrap_or(0);
        let st = c[3];
        if !c[4].is_empty() {
            issues.push(format!("Settlement [{}]: lỗi định dạng ({})", sid, c[4]));
        }
        if st == "CONFIRMED" {
            let entry = confirmed_sum_by_txn.entry(tid).or_insert(0);
            *entry = entry.saturating_add(amt);
        } else if st == "PENDING" {
            match txn_map.get(tid) {
                None => issues.push(format!(
                    "Settlement PENDING [{}] ({} ₫) trỏ tới giao dịch không còn tồn tại [{}].",
                    sid, amt, tid
                )),
                Some(t) => {
                    let owed = t.amount / 2;
                    let rem = (owed - t.repaid.max(0)).max(0);
                    if amt > rem {
                        issues.push(format!(
                            "Settlement PENDING [{}] ({} ₫) vượt phần còn nợ ({} ₫) của giao dịch “{}”.",
                            sid, amt, rem, t.title
                        ));
                    }
                    if t.applied.contains(sid) {
                        issues.push(format!(
                            "Settlement PENDING [{}] đã có dấu applied trên giao dịch [{}] (cần bấm xác nhận lại để đồng bộ).",
                            sid, t.id
                        ));
                    }
                }
            }
        }
    }

    for tid in txn_order {
        if let Some(t) = txn_map.get(tid) {
            let conf = confirmed_sum_by_txn.get(tid).copied().unwrap_or(0);
            if t.repaid != conf {
                info_notes.push(format!(
                    "Giao dịch [{}] “{}”: repaid ({} ₫) khác tổng settlement CONFIRMED ({} ₫) — thông tin tham khảo.",
                    t.id, t.title, t.repaid, conf
                ));
            }
        }
    }

    let saving_ids: HashSet<&str> = sections[2].lines().filter(|l| !l.is_empty()).collect();
    for line in sections[3].lines() {
        if line.is_empty() {
            continue;
        }
        let c: Vec<&str> = line.split('\t').collect();
        if c.len() >= 3 && !saving_ids.contains(c[1]) {
            issues.push(format!(
                "Bản ghi tiết kiệm [{}] ({} ₫) mồ côi (không tìm thấy mục tiêu [{}]).",
                c[0], c[2], c[1]
            ));
        }
    }

    let mut out = String::new();
    for iss in issues {
        out.push_str("ISSUE\t");
        out.push_str(&iss.replace('\n', " "));
        out.push('\n');
    }
    for note in info_notes {
        out.push_str("INFO\t");
        out.push_str(&note.replace('\n', " "));
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_split_pair_invariants() {
        assert_eq!(split_pair(1), (1, 0));
        assert_eq!(split_pair(2), (1, 1));
        assert_eq!(split_pair(3), (2, 1));
        assert_eq!(split_pair(200_001), (100_001, 100_000));
    }

    #[test]
    fn test_doc_so_tien_vnd() {
        assert_eq!(doc_so_tien_vnd(0), "Không đồng chẵn");
        assert_eq!(doc_so_tien_vnd(5), "Năm đồng chẵn");
        assert_eq!(doc_so_tien_vnd(15), "Mười lăm đồng chẵn");
        assert_eq!(doc_so_tien_vnd(21), "Hai mươi mốt đồng chẵn");
        assert_eq!(doc_so_tien_vnd(24), "Hai mươi tư đồng chẵn");
        assert_eq!(doc_so_tien_vnd(105), "Một trăm lẻ năm đồng chẵn");
        assert_eq!(doc_so_tien_vnd(1005), "Một nghìn không trăm lẻ năm đồng chẵn");
        assert_eq!(doc_so_tien_vnd(275_000), "Hai trăm bảy mươi lăm nghìn đồng chẵn");
        assert_eq!(doc_so_tien_vnd(-65_000), "Âm sáu mươi lăm nghìn đồng chẵn");
    }

    #[test]
    fn test_ledger_query() {
        let mut eng = LedgerEngine::default();
        eng.load_tsv("t1\tduy_nguyen\t2026-04-01\t2026-04-01T10:00:00Z\t2026-04\tFood\tduy\t200001\t0\t0\tPhở bò\tĂn sáng\nt2\tduy_nguyen\t2026-04-02\t2026-04-02T10:00:00Z\t2026-04\tDrinks\tnguyen\t60000\t30000\t0\tTrà sữa\tPhúc Long");
        let res = eng.query("duy_nguyen\tduy\tALL\tALL\tALL\tnew\tpho bo");
        let lines: Vec<&str> = res.lines().collect();
        assert_eq!(lines[0], "2\t1\t200001\t100001");
        assert_eq!(lines[1], "t1");

        // Incremental upsert + update + remove
        assert_eq!(eng.upsert_tsv_line("t3\tduy_nguyen\t2026-04-03\t2026-04-03T10:00:00Z\t2026-04\tFood\tduy\t120000\t0\t0\tBún chả\tTrưa"), 3);
        assert_eq!(eng.upsert_tsv_line("t1\tduy_nguyen\t2026-04-01\t2026-04-01T10:00:00Z\t2026-04\tFood\tduy\t300000\t0\t0\tPhở đặc biệt\tĂn sáng"), 3);
        let res2 = eng.query("duy_nguyen\tduy\tALL\tALL\tALL\tnew\tpho");
        assert!(res2.starts_with("3\t1\t300000\t150000\nt1"));
        assert_eq!(eng.remove_by_id("t1"), 2);
        let res3 = eng.query("duy_nguyen\tduy\tALL\tALL\tALL\tnew\tpho");
        assert_eq!(res3, "2\t0\t0\t0");
    }
}
