//! Optional end-to-end payment against a real x402 resource on a **testnet**.
//!
//! Runs only with `PLUG402_E2E=1`. Reads a git-ignored `.env` (in `rust/` or the
//! repository root) with:
//!
//! * `PLUG402_E2E_URL`: an x402-protected URL that accepts Base Sepolia or Solana devnet;
//! * `PLUG402_EVM_PRIVATE_KEY` (0x-hex) and/or `PLUG402_SOLANA_SECRET_KEY` (base58,
//!   64-byte keypair): testnet keys only.
//!
//! The policy allows Base Sepolia and Solana devnet only, so a mainnet challenge
//! is denied before anything is signed. Secrets are never printed.
//!
//! `PLUG402_E2E=1 cargo test --all-features --test e2e -- --nocapture`

use std::collections::HashMap;
use std::str::FromStr;

use alloy_signer_local::PrivateKeySigner;
use plug402::svm::HttpSvmRpc;
use plug402::{Policy, Receipt, X402Client, X402Middleware};
use reqwest_middleware::ClientBuilder;
use serde_json::json;
use solana_keypair::Keypair;

fn dotenv() -> HashMap<String, String> {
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
                vars.insert(k.trim().to_owned(), v.trim().trim_matches('"').to_owned());
            }
        }
    }
    for (k, v) in std::env::vars() {
        if k.starts_with("PLUG402_") {
            vars.insert(k, v);
        }
    }
    vars
}

#[tokio::test]
async fn pays_a_testnet_resource() {
    if std::env::var("PLUG402_E2E").as_deref() != Ok("1") {
        eprintln!("SKIPPED: set PLUG402_E2E=1 (and a .env with testnet keys) to run");
        return;
    }
    let env = dotenv();
    let url = env.get("PLUG402_E2E_URL").expect("PLUG402_E2E_URL in .env");
    let policy = Policy::from_value(json!({
        "version": 1,
        "networks": ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
        "limits": [
            {"network": "eip155:84532", "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", "maxPerRequest": "100000", "maxPerDay": "1000000"},
            {"network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", "maxPerRequest": "100000", "maxPerDay": "1000000"}
        ],
        "maxPaymentsPerMinute": 5
    }))
    .unwrap();
    let mut builder = X402Client::builder(policy);
    if let Some(key) = env.get("PLUG402_EVM_PRIVATE_KEY") {
        builder = builder.evm(
            PrivateKeySigner::from_str(key).expect("PLUG402_EVM_PRIVATE_KEY is not a private key"),
        );
    }
    if let Some(key) = env.get("PLUG402_SOLANA_SECRET_KEY") {
        let keypair = Keypair::try_from_base58_string(key)
            .expect("PLUG402_SOLANA_SECRET_KEY is not a base58 keypair");
        let mut rpc = HttpSvmRpc::new();
        if let Some(rpc_url) = env.get("PLUG402_SOLANA_DEVNET_RPC") {
            rpc = rpc.endpoint("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", rpc_url);
        }
        builder = builder.solana(keypair, rpc);
    }
    let http = ClientBuilder::new(reqwest::Client::new())
        .with(X402Middleware::new(builder.build()))
        .build();
    let response = http.get(url).send().await.expect("paid request");
    let status = response.status();
    let receipt = response.extensions().get::<Receipt>().cloned();
    eprintln!("status {status}");
    if let Some(r) = &receipt {
        eprintln!(
            "receipt: {} {} {} -> {:?} ({:?})",
            r.network, r.amount, r.asset, r.status, r.transaction
        );
    }
    assert!(status.is_success(), "status {status}");
    assert!(receipt.is_some(), "the resource did not ask for payment");
}
