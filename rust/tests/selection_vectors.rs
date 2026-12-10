//! spec/vectors/selection.json: choosing among `accepts` (spec §3.2), run through
//! the real client with a ledger seeded to each case's state, a request to the
//! case's `origin` (which drives `insecure-origin`), and one fake signer per chain
//! family in `signers` (absent: both), which drives `unsupported`.

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use plug402::approval::BoxFuture;
use plug402::ledger::{format_timestamp, now_millis};
use plug402::{
    ApprovalRequest, ApprovedBy, Challenge, Error, Ledger, MemoryLedger, PaymentRequirements,
    Policy, Receipt, ReceiptDecision, ReceiptStatus, SchemeClient, X402Client,
};
use serde_json::{json, Value};

/// A signer for one chain family (`eip155` or `solana`) that signs nothing and
/// counts how often it is asked to.
struct FakeScheme {
    family: String,
    signed: Arc<AtomicUsize>,
}

impl SchemeClient for FakeScheme {
    fn supports(&self, r: &PaymentRequirements) -> bool {
        plug402::network::namespace(&r.network) == Some(self.family.as_str())
    }

    fn create_payload<'a>(
        &'a self,
        _r: &'a PaymentRequirements,
    ) -> BoxFuture<'a, Result<Value, String>> {
        self.signed.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(json!({ "fake": true })) })
    }
}

/// The case's `signers` (chain families the client can sign for); absent means both.
fn signer_families(case: &Value) -> Vec<String> {
    match case.get("signers") {
        None | Some(Value::Null) => vec!["eip155".into(), "solana".into()],
        Some(Value::Array(families)) => families
            .iter()
            .map(|f| f.as_str().expect("signers entries are strings").to_owned())
            .collect(),
        Some(other) => panic!("signers must be an array, got {other}"),
    }
}

fn seed_receipt(id: String, ts: i64, network: &str, asset: &str, amount: &str) -> Receipt {
    Receipt {
        v: 1,
        id,
        ts: format_timestamp(ts),
        origin: "https://seed.example".into(),
        network: network.into(),
        asset: asset.into(),
        amount: amount.into(),
        pay_to: "seed".into(),
        scheme: "exact".into(),
        x402_version: 2,
        decision: ReceiptDecision::Allow,
        approved_by: ApprovedBy::Policy,
        status: ReceiptStatus::Settled,
        transaction: None,
        policy_hash: None,
        rule: None,
    }
}

/// A ledger whose state is `state`: spending earlier today (but not in the last
/// minute), and `paymentsLastMinute` zero-amount payments on an unrelated asset.
fn seeded_ledger(state: &Value) -> Arc<MemoryLedger> {
    const DAY: i64 = 86_400_000;
    let mut now = now_millis();
    if now % DAY < 65_000 {
        // Too close to midnight UTC to place "today, not this minute" receipts.
        std::thread::sleep(std::time::Duration::from_millis(
            (65_000 - now % DAY) as u64,
        ));
        now = now_millis();
    }
    let ledger = Arc::new(MemoryLedger::new());
    for (i, s) in state["spentToday"].as_array().unwrap().iter().enumerate() {
        ledger
            .record(&seed_receipt(
                format!("spent{i}"),
                now - 62_000,
                s["network"].as_str().unwrap(),
                s["asset"].as_str().unwrap(),
                s["amount"].as_str().unwrap(),
            ))
            .unwrap();
    }
    for i in 0..state["paymentsLastMinute"].as_u64().unwrap() {
        ledger
            .record(&seed_receipt(
                format!("minute{i}"),
                now - 1_000,
                "eip155:0",
                "0x0",
                "0",
            ))
            .unwrap();
    }
    ledger
}

#[tokio::test]
async fn selection_vectors() {
    let Some(doc) = common::load_vectors("selection.json") else {
        return;
    };
    let cases = doc["cases"].as_array().expect("cases");
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let want = &case["expected"];
        let policy = Policy::from_value(case["policy"].clone()).unwrap();
        let ledger = seeded_ledger(&case["state"]);
        let signed = Arc::new(AtomicUsize::new(0));
        let asked: Arc<Mutex<Option<ApprovalRequest>>> = Arc::new(Mutex::new(None));

        let mut builder = X402Client::builder(policy).shared_ledger(ledger.clone());
        for family in signer_families(case) {
            builder = builder.scheme(FakeScheme {
                family,
                signed: signed.clone(),
            });
        }
        let approve = match case["approval"].as_str().unwrap() {
            "absent" => None,
            "approve" => Some(true),
            "reject" => Some(false),
            other => panic!("{name}: approval {other}"),
        };
        if let Some(answer) = approve {
            let asked = asked.clone();
            builder = builder.approver(move |req: &ApprovalRequest| {
                *asked.lock().unwrap() = Some(req.clone());
                answer
            });
        }
        let client = builder.build();

        let version = case["x402Version"].as_u64().unwrap();
        let challenge = if version == 1 {
            Challenge::from_value(
                json!({ "x402Version": 1, "error": "", "accepts": case["accepts"] }),
            )
            .unwrap()
        } else {
            Challenge::from_value(json!({
                "x402Version": 2,
                "resource": { "url": format!("{}/data", case["origin"].as_str().unwrap()) },
                "accepts": case["accepts"],
            }))
            .unwrap()
        };

        // Every entry's decision and reason, in server order.
        let resource_url = format!("{}/data?secret=1", case["origin"].as_str().unwrap());
        let verdicts = client.evaluate(&resource_url, &challenge).unwrap();
        let got: Vec<Value> = verdicts
            .iter()
            .map(|v| json!({"index": v.index, "decision": v.verdict.decision.as_str(), "reason": v.verdict.reason.as_str()}))
            .collect();
        assert_eq!(Value::Array(got), want["entries"], "{name}: entries");

        let result = client.prepare(&resource_url, &challenge).await;

        // The approval callback saw exactly the read-only data expected, or was not called.
        let request = asked.lock().unwrap().clone().map(|r| {
            json!({"scheme": r.scheme, "network": r.network, "asset": r.asset, "amount": r.amount, "payTo": r.pay_to, "origin": r.origin})
        });
        assert_eq!(
            request.unwrap_or(Value::Null),
            want["approvalRequest"],
            "{name}: approvalRequest"
        );

        match want["outcome"].as_str().unwrap() {
            "pay" => {
                let prepared = result.unwrap_or_else(|e| panic!("{name}: expected pay, got {e}"));
                let paid = &want["paid"];
                assert_eq!(
                    prepared.index as u64,
                    paid["index"].as_u64().unwrap(),
                    "{name}: paid index"
                );
                let decision = serde_json::to_value(prepared.receipt.decision).unwrap();
                let approved_by = serde_json::to_value(prepared.receipt.approved_by).unwrap();
                assert_eq!(decision, paid["decision"], "{name}: decision");
                assert_eq!(approved_by, paid["approvedBy"], "{name}: approvedBy");
                assert_eq!(
                    prepared.receipt.policy_hash.as_deref(),
                    paid["policyHash"].as_str(),
                    "{name}: policyHash"
                );
                assert_eq!(client.policy_hash(), paid["policyHash"].as_str(), "{name}");
                assert_eq!(
                    prepared.receipt.rule.as_deref(),
                    paid["rule"].as_str(),
                    "{name}: rule"
                );
                assert_eq!(prepared.receipt.status, ReceiptStatus::Pending, "{name}");
                assert_eq!(
                    prepared.receipt.origin,
                    case["origin"].as_str().unwrap(),
                    "{name}: origin only"
                );
                assert_eq!(signed.load(Ordering::SeqCst), 1, "{name}: signed once");
            }
            "deny" => {
                match result {
                    Err(Error::Denied(denied)) => {
                        let got: Vec<Value> = denied
                            .entries
                            .iter()
                            .map(|e| json!({"index": e.index, "reason": e.reason.as_str()}))
                            .collect();
                        let expected: Vec<Value> = want["entries"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|e| json!({"index": e["index"], "reason": e["reason"]}))
                            .collect();
                        assert_eq!(got, expected, "{name}: PaymentDenied entries");
                    }
                    Err(e) => panic!("{name}: expected PaymentDenied, got {e}"),
                    Ok(p) => panic!("{name}: expected deny, paid entry {}", p.index),
                }
                assert_eq!(signed.load(Ordering::SeqCst), 0, "{name}: nothing signed");
                let pending = ledger
                    .receipts()
                    .unwrap()
                    .iter()
                    .filter(|r| r.origin != "https://seed.example")
                    .count();
                assert_eq!(pending, 0, "{name}: no receipt for a denied payment");
            }
            other => panic!("{name}: outcome {other}"),
        }
        eprintln!("selection.json: {name}: ok");
    }
}
