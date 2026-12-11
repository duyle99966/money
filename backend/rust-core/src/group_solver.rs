//! Group expense sharing & Minimum-Cash-Flow debt simplification (integer VND only).

#![forbid(unsafe_code)]

use std::collections::BTreeMap;

/// Compute equal integer shares for group members; payer receives remainder (+1 VND slices).
pub fn compute_group_shares(amount: i64, paid_by: &str, participants: &[&str]) -> Vec<(String, i64)> {
    if amount <= 0 || participants.is_empty() {
        return Vec::new();
    }
    let mut active: Vec<String> = participants.iter().map(|s| s.to_string()).collect();
    if !paid_by.is_empty() && !active.iter().any(|u| u == paid_by) {
        active.push(paid_by.to_string());
    }
    active.sort();
    active.dedup();

    let n = active.len() as i64;
    let base = amount / n;
    let mut rem = amount - base * n;

    let mut ordered = Vec::with_capacity(active.len());
    if !paid_by.is_empty() && active.iter().any(|u| u == paid_by) {
        ordered.push(paid_by.to_string());
        for u in active {
            if u != paid_by {
                ordered.push(u);
            }
        }
    } else {
        ordered = active;
    }

    let mut out = Vec::with_capacity(ordered.len());
    for u in ordered {
        let extra = if rem > 0 {
            rem -= 1;
            1
        } else {
            0
        };
        out.push((u, base + extra));
    }
    out
}

/// Compute equal integer shares from newline/tab-separated participant names and return `user\tshare` lines.
pub fn compute_group_shares_tsv(amount: i64, paid_by: &str, participants_nl: &str) -> String {
    let parts: Vec<&str> = participants_nl
        .split(|c| c == '\n' || c == '\t' || c == '\r')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    compute_group_shares(amount, paid_by, &parts)
        .into_iter()
        .map(|(u, share)| format!("{}\t{}", u, share))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Greedy Minimum-Cash-Flow debt simplification:
/// Given net balances per user (+ = owed money / creditor, - = owes money / debtor),
/// produces minimal (from, to, amount) transfer instructions preserving sum(net) == 0.
pub fn simplify_group_debts(net_balances: &[(String, i64)]) -> Vec<(String, String, i64)> {
    let mut creditors: Vec<(String, i64)> = Vec::new();
    let mut debtors: Vec<(String, i64)> = Vec::new();

    // Deterministic ordering by user id first
    let mut merged: BTreeMap<String, i64> = BTreeMap::new();
    for (u, bal) in net_balances {
        if *bal != 0 {
            let e = merged.entry(u.clone()).or_insert(0);
            *e = e.saturating_add(*bal);
        }
    }

    for (u, bal) in merged {
        if bal > 0 {
            creditors.push((u, bal));
        } else if bal < 0 {
            debtors.push((u, bal.saturating_neg()));
        }
    }

    // Sort descending by amount, then ascending by username for determinism
    creditors.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    debtors.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut transfers = Vec::new();
    let mut ci = 0usize;
    let mut di = 0usize;
    while ci < creditors.len() && di < debtors.len() {
        let pay = creditors[ci].1.min(debtors[di].1);
        if pay > 0 {
            transfers.push((debtors[di].0.clone(), creditors[ci].0.clone(), pay));
            creditors[ci].1 -= pay;
            debtors[di].1 -= pay;
        }
        if creditors[ci].1 == 0 {
            ci += 1;
        }
        if debtors[di].1 == 0 {
            di += 1;
        }
    }
    transfers
}

/// Parse TSV lines `user\tnet_amount` and emit `from\tto\tamount` lines.
pub fn simplify_group_debts_tsv(tsv: &str) -> String {
    let mut list: Vec<(String, i64)> = Vec::new();
    for line in tsv.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split('\t');
        let Some(u) = parts.next() else { continue; };
        let Some(amt_s) = parts.next() else { continue; };
        if let Ok(amt) = amt_s.trim().parse::<i64>() {
            list.push((u.trim().to_string(), amt));
        }
    }
    let transfers = simplify_group_debts(&list);
    transfers
        .into_iter()
        .map(|(f, t, a)| format!("{}\t{}\t{}", f, t, a))
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_group_shares() {
        let s = compute_group_shares(100, "duy", &["duy", "minh", "nguyen"]);
        assert_eq!(s[0], ("duy".to_string(), 34));
        assert_eq!(s[1], ("minh".to_string(), 33));
        assert_eq!(s[2], ("nguyen".to_string(), 33));
    }

    #[test]
    fn test_simplify_debts_zero_sum() {
        let nets = vec![
            ("duy".to_string(), 150_000),
            ("nguyen".to_string(), -50_000),
            ("minh".to_string(), -100_000),
        ];
        let res = simplify_group_debts(&nets);
        assert_eq!(res.len(), 2);
        let total: i64 = res.iter().map(|x| x.2).sum();
        assert_eq!(total, 150_000);
    }
}
