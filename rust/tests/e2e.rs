//! Optional end-to-end payments against real x402 resources on **testnets**.
//!
//! Runs only with `PLUG402_E2E=1`. Variables (spec §5, the same in every
//! language) come from the environment or a git-ignored `.env` in `rust/` or the
//! repository root:
//!
//! * `PLUG402_E2E_EVM_PRIVATE_KEY` (0x-hex) and `PLUG402_E2E_EVM_URL`: a resource
//!   that accepts Base Sepolia;
//! * `PLUG402_E2E_SOLANA_SECRET_KEY` (64-byte keypair, base58 or a JSON byte array)
//!   and `PLUG402_E2E_SVM_URL`: a resource that accepts Solana devnet;
//!   `PLUG402_E2E_SOLANA_RPC_URL` optionally replaces the public devnet RPC.
//!
//! Each chain is skipped when its variables are missing. The policy allows Base
//! Sepolia and Solana devnet only, so a mainnet challenge is denied before
//! anything is signed. Secrets are never printed.
//!
//! `PLUG402_E2E=1 cargo test --all-features --test e2e -- --nocapture`

use std::collections::HashMap;
use std::str::FromStr;

use alloy_signer_local::PrivateKeySigner;
use plug402::network::SOLANA_DEVNET;
use plug402::svm::HttpSvmRpc;
use plug402::{Policy, Receipt, X402Client, X402ClientBuilder, X402Middleware};
use reqwest_middleware::ClientBuilder;
use serde_json::json;
use solana_keypair::Keypair;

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
                vars.insert(k.to_owned(), v.trim().trim_matches(['"', '\'']).to_owned());
            }
        }
    }
    vars.extend(std::env::vars().filter(|(k, _)| k.starts_with("PLUG402_E2E_")));
    Some(vars)
}

fn testnet_policy() -> Policy {
    Policy::from_value(json!({
        "version": 1,
        "networks": ["eip155:84532", SOLANA_DEVNET],
        "limits": [
            {"network": "eip155:84532", "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", "maxPerRequest": "100000", "maxPerDay": "1000000"},
            {"network": SOLANA_DEVNET, "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", "maxPerRequest": "100000", "maxPerDay": "1000000"}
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

async fn pay(builder: X402ClientBuilder, url: &str) {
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
    pay(X402Client::builder(testnet_policy()).evm(signer), url).await;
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
    let builder = X402Client::builder(testnet_policy()).solana(solana_keypair(secret), rpc);
    pay(builder, url).await;
}
