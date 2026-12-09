//! Client-level rules around the policy (spec §3.2 steps 0 and 1).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use plug402::ledger::{format_timestamp, now_millis};
use plug402::{
    ApprovalRequest, ApprovedBy, BoxFuture, Challenge, Error, Ledger, MemoryLedger,
    PaymentRequirements, Policy, Reason, Receipt, ReceiptDecision, ReceiptStatus, SchemeClient,
    X402Client,
};
use serde_json::{json, Value};

/// Pays EVM `exact` entries only, without signing anything real.
struct FakeEvm(Arc<AtomicUsize>);

impl SchemeClient for FakeEvm {
    fn supports(&self, r: &PaymentRequirements) -> bool {
        r.scheme == "exact" && r.network.starts_with("eip155:")
    }

    fn create_payload<'a>(
        &'a self,
        _r: &'a PaymentRequirements,
    ) -> BoxFuture<'a, Result<Value, String>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(json!({ "fake": true })) })
    }
}

fn policy(allow_http: Option<bool>) -> Policy {
    let mut p = json!({
        "version": 1,
        "networks": ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
        "limits": [{"network": "*", "asset": "*", "maxPerRequest": "100000"}]
    });
    if let Some(v) = allow_http {
        p["allowHttp"] = json!(v);
    }
    Policy::from_value(p).unwrap()
}

fn challenge(entries: Vec<Value>) -> Challenge {
    Challenge::from_value(json!({
        "x402Version": 2,
        "resource": {"url": "http://api.example.com/data"},
        "accepts": entries
    }))
    .unwrap()
}

fn evm_entry(extra: Value) -> Value {
    json!({
        "scheme": "exact", "network": "eip155:84532", "amount": "10000",
        "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        "payTo": "0x1111111111111111111111111111111111111111", "maxTimeoutSeconds": 60,
        "extra": extra
    })
}

fn solana_entry() -> Value {
    json!({
        "scheme": "exact", "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "amount": "10000",
        "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
        "payTo": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "maxTimeoutSeconds": 60,
        "extra": {"feePayer": "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4"}
    })
}

fn client(allow_http: Option<bool>) -> (X402Client, Arc<AtomicUsize>) {
    let signed = Arc::new(AtomicUsize::new(0));
    let client = X402Client::builder(policy(allow_http))
        .scheme(FakeEvm(signed.clone()))
        .build();
    (client, signed)
}

#[tokio::test]
async fn plain_http_is_refused_unless_allowed() {
    let c = challenge(vec![evm_entry(json!({})), solana_entry()]);
    let (strict, signed) = client(None);
    let err = strict
        .prepare("http://api.example.com/data", &c)
        .await
        .unwrap_err();
    let Error::Denied(denied) = err else {
        panic!("expected PaymentDenied, got {err}");
    };
    assert_eq!(denied.entries.len(), 2, "every entry is denied");
    assert!(denied
        .entries
        .iter()
        .all(|e| e.reason == Reason::InsecureOrigin && e.detail.is_some()));
    assert_eq!(signed.load(Ordering::SeqCst), 0);
    assert!(strict.ledger().receipts().unwrap().is_empty());

    // Loopback and https are fine.
    for url in [
        "http://localhost:8080/x",
        "http://127.0.0.1/x",
        "http://[::1]:3000/x",
        "https://api.example.com/x",
    ] {
        let verdicts = strict.evaluate(url, &c).unwrap();
        assert_eq!(verdicts[0].verdict.reason, Reason::WithinPolicy, "{url}");
    }

    // allowHttp: true opts in.
    let (lax, signed) = client(Some(true));
    let prepared = lax
        .prepare("http://api.example.com/data", &c)
        .await
        .unwrap();
    assert_eq!(prepared.receipt.origin, "http://api.example.com");
    assert_eq!(signed.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn unsupported_entries_carry_a_detail() {
    let c = challenge(vec![
        solana_entry(),
        evm_entry(json!({"assetTransferMethod": "permit2"})),
        evm_entry(json!({"paymentFlow": "layaway"})),
        evm_entry(json!({"name": "USDC", "version": "2"})),
    ]);
    let (client, signed) = client(None);
    let verdicts = client.evaluate("https://api.example.com/data", &c).unwrap();
    let reasons: Vec<Reason> = verdicts.iter().map(|v| v.verdict.reason).collect();
    assert_eq!(
        reasons,
        [
            Reason::Unsupported,
            Reason::Unsupported,
            Reason::Unsupported,
            Reason::WithinPolicy
        ]
    );
    assert!(verdicts[0]
        .detail
        .as_deref()
        .unwrap()
        .contains("no configured signer"));
    assert!(verdicts[1].detail.as_deref().unwrap().contains("permit2"));
    assert!(verdicts[2].detail.as_deref().unwrap().contains("layaway"));
    let prepared = client
        .prepare("https://api.example.com/data", &c)
        .await
        .unwrap();
    assert_eq!(prepared.index, 3);
    assert_eq!(signed.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn invalid_entries_say_which_field() {
    let mut entry = evm_entry(json!({}));
    entry.as_object_mut().unwrap().remove("maxTimeoutSeconds");
    let (client, _) = client(None);
    let err = client
        .prepare("https://api.example.com/data", &challenge(vec![entry]))
        .await
        .unwrap_err();
    let Error::Denied(denied) = err else {
        panic!("expected PaymentDenied, got {err}");
    };
    assert_eq!(denied.entries[0].reason, Reason::InvalidRequirement);
    assert!(denied.entries[0]
        .detail
        .as_deref()
        .unwrap()
        .contains("maxTimeoutSeconds"));
    assert!(denied.to_string().contains("[0] invalid-requirement"));
}

/// Two rules: the first never covers this asset, the second asks above 50000
/// and caps the day at 100000.
fn second_rule_asks() -> Policy {
    Policy::from_value(json!({
        "version": 1,
        "networks": ["eip155:84532"],
        "limits": [
            {"network": "eip155:84532", "asset": "0x000000000000000000000000000000000000dEaD", "maxPerRequest": "1"},
            {"network": "eip155:*", "asset": "*", "maxPerRequest": "100000", "maxPerDay": "100000", "askAbove": "50000"}
        ]
    }))
    .unwrap()
}

fn evm_entry_amount(amount: &str) -> Value {
    let mut e = evm_entry(json!({"name": "USDC", "version": "2"}));
    e["amount"] = json!(amount);
    e
}

/// An approver that, while "the human decides", records another payment of
/// `amount` in the shared ledger.
fn client_with_concurrent_payment(amount: &'static str) -> (X402Client, Arc<MemoryLedger>) {
    let ledger = Arc::new(MemoryLedger::new());
    let shared = ledger.clone();
    let client = X402Client::builder(second_rule_asks())
        .shared_ledger(ledger.clone())
        .scheme(FakeEvm(Arc::new(AtomicUsize::new(0))))
        .approver(move |req: &ApprovalRequest| {
            let other = Receipt {
                v: 1,
                id: "concurrent".into(),
                ts: format_timestamp(now_millis()),
                origin: "https://other.example".into(),
                network: req.network.clone(),
                asset: req.asset.clone(),
                amount: amount.into(),
                pay_to: req.pay_to.clone(),
                scheme: "exact".into(),
                x402_version: 2,
                decision: ReceiptDecision::Allow,
                approved_by: ApprovedBy::Policy,
                status: ReceiptStatus::Pending,
                transaction: None,
                policy_hash: None,
                rule: None,
            };
            shared.record(&other).unwrap();
            true
        })
        .build();
    (client, ledger)
}

#[tokio::test]
async fn receipts_record_the_policy_hash_and_the_rule_of_the_decision_after_approval() {
    let (client, ledger) = client_with_concurrent_payment("30000");
    let prepared = client
        .prepare(
            "https://api.example.com/data",
            &challenge(vec![evm_entry_amount("60000")]),
        )
        .await
        .unwrap();
    let receipt = prepared.receipt;
    assert_eq!(receipt.decision, ReceiptDecision::Ask);
    assert_eq!(receipt.approved_by, ApprovedBy::Human);
    assert_eq!(receipt.rule.as_deref(), Some("limits[1]"));
    let hash = second_rule_asks().policy_hash().unwrap();
    assert_eq!(receipt.policy_hash.as_deref(), Some(hash.as_str()));
    assert_eq!(client.policy_hash(), Some(hash.as_str()));
    assert_eq!(ledger.receipts().unwrap().len(), 2);
}

#[tokio::test]
async fn an_approved_payment_over_the_limit_when_decided_again_is_refused() {
    // 50000 lands while the human decides: 50000 + 60000 > maxPerDay 100000.
    let (client, ledger) = client_with_concurrent_payment("50000");
    let err = client
        .prepare(
            "https://api.example.com/data",
            &challenge(vec![evm_entry_amount("60000")]),
        )
        .await
        .unwrap_err();
    let Error::Denied(denied) = err else {
        panic!("expected PaymentDenied, got {err}");
    };
    assert_eq!(denied.entries[0].reason, Reason::OverDaily);
    let ids: Vec<String> = ledger
        .receipts()
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(ids, vec!["concurrent".to_owned()]);
}

#[tokio::test]
async fn a_policy_that_cannot_be_hashed_pays_nothing() {
    // Built in code past validation: maxPaymentsPerMinute above 2^53 - 1.
    let mut policy = policy(None);
    policy.max_payments_per_minute = Some(1 << 60);
    assert!(policy.policy_hash().is_err());
    let signed = Arc::new(AtomicUsize::new(0));
    let client = X402Client::builder(policy)
        .scheme(FakeEvm(signed.clone()))
        .build();
    assert_eq!(client.policy_hash(), None);
    let err = client
        .prepare(
            "https://api.example.com/data",
            &challenge(vec![evm_entry(json!({}))]),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, Error::InvalidPolicy(_)), "{err}");
    assert_eq!(signed.load(Ordering::SeqCst), 0);
}
