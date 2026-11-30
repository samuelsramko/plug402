//! Pay an x402 resource on Base Sepolia with an alloy signer, through reqwest.
//!
//! ```sh
//! export PLUG402_E2E_EVM_PRIVATE_KEY=0x...   # a testnet key; never commit it
//! cargo run --example alloy_reqwest --features alloy,reqwest,rustls -- https://example.com/paid
//! ```
//!
//! Any `alloy_signer::Signer` works the same way: a Ledger (`alloy-signer-ledger`),
//! AWS KMS (`alloy-signer-aws`), GCP KMS, Turnkey, ...

use std::str::FromStr;

use alloy_signer_local::PrivateKeySigner;
use plug402::{ApprovalRequest, Error, JsonlLedger, Policy, Receipt, X402Client, X402Middleware};
use reqwest_middleware::ClientBuilder;

const POLICY: &str = r#"{
  "version": 1,
  "networks": ["eip155:84532"],
  "limits": [
    {
      "network": "eip155:84532",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "maxPerRequest": "100000",
      "maxPerDay": "1000000",
      "askAbove": "50000"
    }
  ],
  "maxPaymentsPerMinute": 30
}"#;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let url = std::env::args()
        .nth(1)
        .ok_or("usage: alloy_reqwest <url>")?;
    let signer = PrivateKeySigner::from_str(&std::env::var("PLUG402_E2E_EVM_PRIVATE_KEY")?)?;

    let x402 = X402Client::builder(Policy::from_json(POLICY)?)
        // Receipts survive restarts, so the daily budget does too.
        .ledger(JsonlLedger::open("plug402.receipts.jsonl")?)
        // Payments above askAbove (0.05 USDC) need a yes from a human.
        .approver(|req: &ApprovalRequest| {
            eprintln!(
                "approve {} atomic units of {} to {} for {}? (refusing in this example)",
                req.amount, req.asset, req.pay_to, req.origin
            );
            false
        })
        .evm(signer)
        .build();

    let http = ClientBuilder::new(reqwest::Client::new())
        .with(X402Middleware::new(x402))
        .build();

    match http.get(&url).send().await {
        Ok(response) => {
            if let Some(receipt) = response.extensions().get::<Receipt>() {
                println!(
                    "paid {} on {} ({:?}, transaction {:?})",
                    receipt.amount, receipt.network, receipt.status, receipt.transaction
                );
            }
            println!("{}", response.status());
            println!("{}", response.text().await?);
        }
        Err(reqwest_middleware::Error::Middleware(e)) => match e.downcast_ref::<Error>() {
            Some(Error::Denied(denied)) => println!("not paid: {denied}"),
            _ => return Err(e.into()),
        },
        Err(e) => return Err(e.into()),
    }
    Ok(())
}
