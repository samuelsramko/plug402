//! Receipts, ledgers and the state they give the policy (spec §3.3, §4).

use plug402::ledger::{format_timestamp, now_millis, state_for};
use plug402::{
    ApprovedBy, JsonlLedger, Ledger, MemoryLedger, Receipt, ReceiptDecision, ReceiptStatus,
};

const DAY: i64 = 86_400_000;

fn receipt(
    id: &str,
    ts_ms: i64,
    network: &str,
    asset: &str,
    amount: &str,
    status: ReceiptStatus,
) -> Receipt {
    Receipt {
        v: 1,
        id: id.to_owned(),
        ts: format_timestamp(ts_ms),
        origin: "https://api.example.com".to_owned(),
        network: network.to_owned(),
        asset: asset.to_owned(),
        amount: amount.to_owned(),
        pay_to: "0x1111111111111111111111111111111111111111".to_owned(),
        scheme: "exact".to_owned(),
        x402_version: 2,
        decision: ReceiptDecision::Allow,
        approved_by: ApprovedBy::Policy,
        status,
        transaction: None,
        policy_hash: None,
        rule: None,
    }
}

const NET: &str = "eip155:84532";
const USDC: &str = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

#[test]
fn spent_today_counts_only_today_same_asset_not_failed() {
    // Noon UTC, so "an hour ago" is still today.
    let now = (now_millis() / DAY) * DAY + DAY / 2;
    let receipts = vec![
        receipt(
            "a",
            now - 3_600_000,
            NET,
            USDC,
            "100",
            ReceiptStatus::Settled,
        ),
        // EVM assets compare case-insensitively.
        receipt(
            "b",
            now - 3_600_000,
            NET,
            &USDC.to_lowercase(),
            "20",
            ReceiptStatus::Pending,
        ),
        // Failed receipts never count.
        receipt(
            "c",
            now - 3_600_000,
            NET,
            USDC,
            "1000",
            ReceiptStatus::Failed,
        ),
        // Yesterday (UTC) does not count.
        receipt("d", now - DAY, NET, USDC, "5000", ReceiptStatus::Settled),
        // Another asset or network does not count.
        receipt(
            "e",
            now - 3_600_000,
            NET,
            "0x000000000000000000000000000000000000dEaD",
            "7",
            ReceiptStatus::Settled,
        ),
        receipt(
            "f",
            now - 3_600_000,
            "eip155:8453",
            USDC,
            "9",
            ReceiptStatus::Settled,
        ),
    ];
    let state = state_for(&receipts, NET, USDC, now);
    assert_eq!(state.spent_today.as_str(), "120");
}

#[test]
fn solana_assets_compare_exactly() {
    let now = (now_millis() / DAY) * DAY + DAY / 2;
    let net = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
    let mint = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
    let receipts = vec![
        receipt("a", now - 1000, net, mint, "5", ReceiptStatus::Settled),
        receipt(
            "b",
            now - 1000,
            net,
            &mint.to_lowercase(),
            "50",
            ReceiptStatus::Settled,
        ),
    ];
    assert_eq!(
        state_for(&receipts, net, mint, now).spent_today.as_str(),
        "5"
    );
}

#[test]
fn payments_last_minute_across_assets() {
    let now = now_millis();
    let receipts = vec![
        receipt("a", now - 1_000, NET, USDC, "1", ReceiptStatus::Settled),
        receipt(
            "b",
            now - 59_000,
            "solana:x",
            "mint",
            "1",
            ReceiptStatus::Pending,
        ),
        receipt("c", now - 61_000, NET, USDC, "1", ReceiptStatus::Settled),
        receipt("d", now - 1_000, NET, USDC, "1", ReceiptStatus::Failed),
    ];
    assert_eq!(state_for(&receipts, NET, USDC, now).payments_last_minute, 2);
}

#[test]
fn memory_ledger_updates_in_place() {
    let ledger = MemoryLedger::new();
    let mut r = receipt("a", now_millis(), NET, USDC, "1", ReceiptStatus::Pending);
    ledger.record(&r).unwrap();
    ledger
        .record(&receipt(
            "b",
            now_millis(),
            NET,
            USDC,
            "2",
            ReceiptStatus::Pending,
        ))
        .unwrap();
    r.status = ReceiptStatus::Settled;
    r.transaction = Some("0xabc".into());
    ledger.record(&r).unwrap();
    let all = ledger.receipts().unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0], r);
}

fn temp_path(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("plug402-test-{}-{}", std::process::id(), name));
    let _ = std::fs::remove_file(&dir);
    dir
}

#[test]
fn jsonl_roundtrip_last_line_wins() {
    let path = temp_path("roundtrip.receipts.jsonl");
    let mut r = receipt(
        "a",
        now_millis(),
        NET,
        USDC,
        "10000",
        ReceiptStatus::Pending,
    );
    {
        let ledger = JsonlLedger::open(&path).unwrap();
        ledger.record(&r).unwrap();
        ledger
            .record(&receipt(
                "b",
                now_millis(),
                NET,
                USDC,
                "1",
                ReceiptStatus::Pending,
            ))
            .unwrap();
        r.status = ReceiptStatus::Settled;
        r.transaction = Some("0x1234".into());
        ledger.record(&r).unwrap();
        assert_eq!(ledger.receipts().unwrap().len(), 2);
    }
    let text = std::fs::read_to_string(&path).unwrap();
    assert_eq!(text.lines().count(), 3, "status changes append");
    for line in text.lines() {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        let keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        for k in [
            "v",
            "id",
            "ts",
            "origin",
            "network",
            "asset",
            "amount",
            "payTo",
            "scheme",
            "x402Version",
            "decision",
            "approvedBy",
            "status",
            "transaction",
        ] {
            assert!(keys.contains(&k), "{k} missing in {line}");
        }
        assert_eq!(keys.len(), 14, "{line}");
    }
    let reopened = JsonlLedger::open(&path).unwrap();
    let all = reopened.receipts().unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0], r, "last line for an id wins");
    assert_eq!(all[1].transaction, None);
    assert!(text
        .lines()
        .nth(1)
        .unwrap()
        .contains("\"transaction\":null"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    std::fs::remove_file(&path).unwrap();
}

#[test]
fn jsonl_refuses_a_corrupt_ledger() {
    let path = temp_path("corrupt.receipts.jsonl");
    std::fs::write(&path, "{\"v\":1}\n").unwrap();
    assert!(JsonlLedger::open(&path).is_err());
    std::fs::remove_file(&path).unwrap();
}

#[test]
fn jsonl_reads_receipts_written_elsewhere() {
    // Another language may write `+00:00` offsets and microseconds.
    let path = temp_path("foreign.receipts.jsonl");
    let line = r#"{"v":1,"id":"00112233445566778899aabbccddeeff","ts":"2026-11-30T12:00:00.123456+00:00","origin":"https://api.example.com","network":"eip155:84532","asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","amount":"10000","payTo":"0x1111111111111111111111111111111111111111","scheme":"exact","x402Version":1,"decision":"ask","approvedBy":"human","status":"settled","transaction":"0xabc"}"#;
    std::fs::write(&path, format!("{line}\n\n")).unwrap();
    let ledger = JsonlLedger::open(&path).unwrap();
    let all = ledger.receipts().unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].approved_by, ApprovedBy::Human);
    assert_eq!(all[0].ts_millis().unwrap() % 1000, 123);
    // A receipt written by plug402 0.1 has no policyHash and no rule.
    assert_eq!(
        (all[0].policy_hash.as_deref(), all[0].rule.as_deref()),
        (None, None)
    );
    std::fs::remove_file(&path).unwrap();
}

#[test]
fn jsonl_round_trips_policy_hash_and_rule_next_to_0_1_receipts() {
    let path = temp_path("policy-hash.receipts.jsonl");
    let now = now_millis();
    let old = receipt("old", now, NET, USDC, "100", ReceiptStatus::Settled);
    let mut new = receipt("new", now, NET, USDC, "5", ReceiptStatus::Pending);
    new.policy_hash = Some(format!("sha256:{}", "ab".repeat(32)));
    new.rule = Some("limits[1]".into());
    {
        let ledger = JsonlLedger::open(&path).unwrap();
        ledger.record(&old).unwrap();
        ledger.record(&new).unwrap();
    }
    let text = std::fs::read_to_string(&path).unwrap();
    let lines: Vec<serde_json::Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(lines[0].get("policyHash").is_none() && lines[0].get("rule").is_none());
    let keys: Vec<&str> = lines[1]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert!(keys.contains(&"policyHash") && keys.contains(&"rule"));
    let all = JsonlLedger::open(&path).unwrap().receipts().unwrap();
    assert_eq!(all, vec![old, new]);
    let state = state_for(&all, NET, USDC, now);
    assert_eq!(state.spent_today.to_string(), "105");
    std::fs::remove_file(&path).unwrap();
}
