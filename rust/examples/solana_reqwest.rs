//! Pay an x402 resource on Solana devnet with a Solana signer, through reqwest.
//!
//! ```sh
//! export PLUG402_E2E_SOLANA_SECRET_KEY=...   # base58 64-byte keypair, devnet only; never commit it
//! cargo run --example solana_reqwest --features solana-rpc,reqwest,rustls -- https://example.com/paid
//! ```
//!
//! Any `solana_signer::Signer` works. For the chain data the payment needs, this
//! uses the built-in `HttpSvmRpc` (feature `solana-rpc`); you can instead
//! implement `plug402::svm::SvmRpc` over the RPC client you already use.

use plug402::svm::HttpSvmRpc;
use plug402::{Policy, Receipt, X402Client, X402Middleware};
use reqwest_middleware::ClientBuilder;
use solana_keypair::Keypair;

const POLICY: &str = r#"{
  "version": 1,
  "networks": ["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
  "limits": [
    {
      "network": "solana:*",
      "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      "maxPerRequest": "100000",
      "maxPerDay": "1000000"
    }
  ]
}"#;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let url = std::env::args()
        .nth(1)
        .ok_or("usage: solana_reqwest <url>")?;
    let keypair =
        Keypair::try_from_base58_string(&std::env::var("PLUG402_E2E_SOLANA_SECRET_KEY")?)?;

    let rpc = HttpSvmRpc::new(); // public devnet endpoint; `.endpoint(network, url)` for your own
    let x402 = X402Client::builder(Policy::from_json(POLICY)?)
        .solana(keypair, rpc)
        .build();

    let http = ClientBuilder::new(reqwest::Client::new())
        .with(X402Middleware::new(x402))
        .build();
    let response = http.get(&url).send().await?;
    if let Some(receipt) = response.extensions().get::<Receipt>() {
        println!(
            "paid {} ({:?}, signature {:?})",
            receipt.amount, receipt.status, receipt.transaction
        );
    }
    println!("{}", response.status());
    Ok(())
}
