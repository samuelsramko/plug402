//! Client-level rules around the policy (spec §3.2 steps 0 and 1).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use plug402::{
    BoxFuture, Challenge, Error, PaymentRequirements, Policy, Reason, SchemeClient, X402Client,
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
