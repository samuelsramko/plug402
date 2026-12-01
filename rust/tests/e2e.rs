//! Optional end-to-end payments against real x402 resources on **testnets**.
//!
//! Runs only with `PLUG402_E2E=1`. Variables (spec §5, the same in every
//! language) come from the environment or a git-ignored `.env` in `rust/` or the
//! repository root (empty values count as unset):
//!
//! * `PLUG402_E2E_EVM_PRIVATE_KEY` (0x-hex) and `PLUG402_E2E_EVM_URL`: a resource
//!   that accepts Base Sepolia;
//! * `PLUG402_E2E_SOLANA_SECRET_KEY` (64-byte keypair, base58 or a JSON byte array)
//!   and `PLUG402_E2E_SVM_URL`: a resource that accepts Solana devnet;
//!   `PLUG402_E2E_SOLANA_RPC_URL` optionally replaces the public devnet RPC.
//!
//! A local resource server for the two URLs is in `e2e/server`. Each chain is
//! skipped when its variables are missing. The policy allows Base Sepolia and
//! Solana devnet only, at most 0.10 USDC a request, so a mainnet challenge is
//! denied before anything is signed. Secrets are never printed; the public
//! transaction id is.
//!
//! `PLUG402_E2E=1 cargo test --all-features --test e2e -- --nocapture --test-threads=1`

use std::collections::HashMap;
use std::str::FromStr;
use std::sync::{Arc, Mutex};

use alloy_signer_local::PrivateKeySigner;
use http::Extensions;
use plug402::network::SOLANA_DEVNET;
use plug402::svm::HttpSvmRpc;
use plug402::{
    Error, Policy, Reason, Receipt, ReceiptStatus, X402Client, X402ClientBuilder, X402Middleware,
};
use reqwest_middleware::{ClientBuilder, Middleware, Next};
use serde_json::json;
use solana_keypair::Keypair;

const BASE_SEPOLIA: &str = "eip155:84532";

/// The `PLUG402_E2E_*` variables, or `None` when the e2e tests are off.
fn e2e_env() -> Option<HashMap<String, String>> {
    if std::env::var("PLUG402_E2E").as_deref() != Ok("1") {
        eprintln!("SKIPPED: set PLUG402_E2E=1 (and testnet keys in a .env) to run");
        return None;
    }
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut vars = HashMap::new();
    for path in [root.join("..").join(".env"), root.join(".env")] {
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        for line in text.lines() {
            let line = line.trim();
            if line.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                let k = k.trim().trim_start_matches("export ").trim();
                let v = v.trim().trim_matches(['"', '\'']);
                if !v.is_empty() {
                    vars.insert(k.to_owned(), v.to_owned());
                }
            }
        }
    }
    vars.extend(std::env::vars().filter(|(k, v)| k.starts_with("PLUG402_E2E_") && !v.is_empty()));
    Some(vars)
}

/// Base Sepolia and Solana devnet USDC only.
fn testnet_policy(max_per_request: &str) -> Policy {
    Policy::from_value(json!({
        "version": 1,
        "networks": [BASE_SEPOLIA, SOLANA_DEVNET],
        "limits": [
            {"network": BASE_SEPOLIA, "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", "maxPerRequest": max_per_request, "maxPerDay": "1000000"},
            {"network": SOLANA_DEVNET, "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", "maxPerRequest": max_per_request, "maxPerDay": "1000000"}
        ],
        "maxPaymentsPerMinute": 5
    }))
    .unwrap()
}

fn solana_keypair(secret: &str) -> Keypair {
    let secret = secret.trim();
    if secret.starts_with('[') {
        let bytes: Vec<u8> = serde_json::from_str(secret)
            .expect("PLUG402_E2E_SOLANA_SECRET_KEY is not a JSON byte array");
        Keypair::try_from(bytes.as_slice())
            .expect("PLUG402_E2E_SOLANA_SECRET_KEY is not a 64-byte keypair")
    } else {
        Keypair::try_from_base58_string(secret)
            .expect("PLUG402_E2E_SOLANA_SECRET_KEY is not a base58 keypair")
    }
}

/// Records whether each request that reaches the network carries a payment
/// (header names only, never values).
#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Vec<bool>>>);

#[async_trait::async_trait]
impl Middleware for Recorder {
    async fn handle(
        &self,
        req: reqwest::Request,
        extensions: &mut Extensions,
        next: Next<'_>,
    ) -> reqwest_middleware::Result<reqwest::Response> {
        let paid = ["PAYMENT-SIGNATURE", "X-PAYMENT"]
            .iter()
            .any(|h| req.headers().contains_key(*h));
        self.0.lock().unwrap().push(paid);
        next.run(req, extensions).await
    }
}

fn http_client(
    client: Arc<X402Client>,
    recorder: &Recorder,
) -> reqwest_middleware::ClientWithMiddleware {
    ClientBuilder::new(reqwest::Client::new())
        .with(X402Middleware::from_shared(client))
        .with(recorder.clone())
        .build()
}

async fn pay(builder: X402ClientBuilder, url: &str, network: &str) {
    let client = Arc::new(builder.build());
    let recorder = Recorder::default();
    let response = http_client(client.clone(), &recorder)
        .get(url)
        .send()
        .await
        .expect("paid request");
    let status = response.status();
    assert!(status.is_success(), "status {status}");
    assert_eq!(
        *recorder.0.lock().unwrap(),
        [false, true],
        "one unpaid request, then one paid retry"
    );
    let settle = plug402::client::settle_response(|name| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    })
    .expect("PAYMENT-RESPONSE header");
    assert!(
        settle.success,
        "settlement failed: {:?}",
        settle.error_reason
    );
    assert_eq!(settle.network, network);
    let receipt = response
        .extensions()
        .get::<Receipt>()
        .cloned()
        .expect("a receipt");
    assert_eq!(
        client.ledger().receipts().unwrap(),
        std::slice::from_ref(&receipt),
        "one receipt"
    );
    assert_eq!(receipt.network, network, "testnet only");
    assert_eq!(receipt.status, ReceiptStatus::Settled);
    assert_eq!(
        receipt.transaction.as_deref(),
        Some(settle.transaction.as_str()),
        "receipt transaction = PAYMENT-RESPONSE transaction"
    );
    assert!(!settle.transaction.is_empty(), "settlement transaction id");
    println!(
        "e2e: settled {} on {}, transaction {}",
        receipt.amount, receipt.network, settle.transaction
    );
}

#[tokio::test]
async fn pays_on_base_sepolia() {
    let Some(env) = e2e_env() else {
        return;
    };
    let (Some(key), Some(url)) = (
        env.get("PLUG402_E2E_EVM_PRIVATE_KEY"),
        env.get("PLUG402_E2E_EVM_URL"),
    ) else {
        eprintln!("SKIPPED: PLUG402_E2E_EVM_PRIVATE_KEY / PLUG402_E2E_EVM_URL not set");
        return;
    };
    let signer =
        PrivateKeySigner::from_str(key).expect("PLUG402_E2E_EVM_PRIVATE_KEY is not a private key");
    pay(
        X402Client::builder(testnet_policy("100000")).evm(signer),
        url,
        BASE_SEPOLIA,
    )
    .await;
}

#[tokio::test]
async fn pays_on_solana_devnet() {
    let Some(env) = e2e_env() else {
        return;
    };
    let (Some(secret), Some(url)) = (
        env.get("PLUG402_E2E_SOLANA_SECRET_KEY"),
        env.get("PLUG402_E2E_SVM_URL"),
    ) else {
        eprintln!("SKIPPED: PLUG402_E2E_SOLANA_SECRET_KEY / PLUG402_E2E_SVM_URL not set");
        return;
    };
    let mut rpc = HttpSvmRpc::new();
    if let Some(rpc_url) = env.get("PLUG402_E2E_SOLANA_RPC_URL") {
        rpc = rpc.endpoint(SOLANA_DEVNET, rpc_url);
    }
    let builder = X402Client::builder(testnet_policy("100000")).solana(solana_keypair(secret), rpc);
    pay(builder, url, SOLANA_DEVNET).await;
}

#[tokio::test]
async fn over_per_request_is_denied_before_signing() {
    let Some(env) = e2e_env() else {
        return;
    };
    let (Some(key), Some(url)) = (
        env.get("PLUG402_E2E_EVM_PRIVATE_KEY"),
        env.get("PLUG402_E2E_EVM_URL"),
    ) else {
        eprintln!("SKIPPED: PLUG402_E2E_EVM_PRIVATE_KEY / PLUG402_E2E_EVM_URL not set");
        return;
    };
    let signer =
        PrivateKeySigner::from_str(key).expect("PLUG402_E2E_EVM_PRIVATE_KEY is not a private key");
    // The e2e server charges 1000 atomic units; allow at most 999.
    let client = Arc::new(
        X402Client::builder(testnet_policy("999"))
            .evm(signer)
            .build(),
    );
    let recorder = Recorder::default();
    let err = http_client(client.clone(), &recorder)
        .get(url)
        .send()
        .await
        .expect_err("the policy must refuse");
    let err = match err {
        reqwest_middleware::Error::Middleware(e) => e.downcast::<Error>().expect("a plug402 error"),
        other => panic!("not a plug402 error: {other}"),
    };
    let Error::Denied(denied) = err else {
        panic!("expected PaymentDenied, got {err}");
    };
    let reasons: Vec<Reason> = denied.entries.iter().map(|e| e.reason).collect();
    assert_eq!(reasons, [Reason::OverPerRequest]);
    assert_eq!(
        *recorder.0.lock().unwrap(),
        [false],
        "one unpaid request, no payment sent"
    );
    assert!(client.ledger().receipts().unwrap().is_empty(), "no receipt");
    println!("e2e: denied over-per-request, nothing signed");
}
