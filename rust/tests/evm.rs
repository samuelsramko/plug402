//! EVM `exact` (EIP-3009) signing details.
#![cfg(feature = "alloy")]

use std::str::FromStr;

use alloy_primitives::B256;
use alloy_signer_local::PrivateKeySigner;
use plug402::evm::{recover_payer, sign_authorization, ExactEvm};
use plug402::{PaymentRequirements, SchemeClient};
use serde_json::{json, Value};

const ANVIL_0: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

fn requirement(version: u32, extra: Value) -> PaymentRequirements {
    let amount_key = if version == 1 {
        "maxAmountRequired"
    } else {
        "amount"
    };
    let network = if version == 1 {
        "base-sepolia"
    } else {
        "eip155:84532"
    };
    PaymentRequirements::from_entry(
        &json!({
            "scheme": "exact", "network": network, amount_key: "10000",
            "asset": "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
            "payTo": "0x209693bc6afc0c5328ba36faf03c514ef312287c", "maxTimeoutSeconds": 60, "extra": extra
        }),
        version,
    )
    .unwrap()
}

#[tokio::test]
async fn signature_recovers_to_the_payer() {
    let signer = PrivateKeySigner::from_str(ANVIL_0).unwrap();
    for version in [1, 2] {
        let r = requirement(version, json!({"name": "USDC", "version": "2"}));
        let p = sign_authorization(&signer, &r, 1_800_000_000, B256::repeat_byte(7))
            .await
            .unwrap();
        assert_eq!(recover_payer(&r, &p).unwrap(), signer.address());
        assert_eq!(
            p.authorization.from,
            "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
        );
        assert_eq!(
            p.authorization.to, "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
            "checksummed"
        );
        assert_eq!(p.authorization.valid_before, "1800000060");
        let after = if version == 1 { "1799999400" } else { "0" };
        assert_eq!(p.authorization.valid_after, after);
        assert_eq!(p.signature.len(), 2 + 130);
        assert!(
            p.signature.ends_with("1b") || p.signature.ends_with("1c"),
            "v is 27 or 28"
        );
    }
}

#[tokio::test]
async fn refusals() {
    let signer = PrivateKeySigner::from_str(ANVIL_0).unwrap();
    let no_domain = requirement(2, json!({"name": "USDC"}));
    let err = sign_authorization(&signer, &no_domain, 0, B256::ZERO)
        .await
        .unwrap_err();
    assert!(err.contains("EIP-712 domain parameters"), "{err}");
    let mut no_timeout = requirement(2, json!({"name": "USDC", "version": "2"}));
    no_timeout.max_timeout_seconds = None;
    assert!(sign_authorization(&signer, &no_timeout, 0, B256::ZERO)
        .await
        .is_err());
    let mut bad_to = requirement(2, json!({"name": "USDC", "version": "2"}));
    bad_to.pay_to = "0x1234".into();
    assert!(sign_authorization(&signer, &bad_to, 0, B256::ZERO)
        .await
        .is_err());
}

#[tokio::test]
async fn supports_only_eip3009_on_evm() {
    let evm = ExactEvm::new(PrivateKeySigner::from_str(ANVIL_0).unwrap());
    assert!(evm.supports(&requirement(2, json!({"name": "USDC", "version": "2"}))));
    assert!(evm.supports(&requirement(2, json!({"assetTransferMethod": "eip3009"}))));
    assert!(!evm.supports(&requirement(2, json!({"assetTransferMethod": "permit2"}))));
    assert!(!evm.supports(&requirement(2, json!({"paymentFlow": "mystery"}))));
    assert!(evm.supports(&requirement(2, json!({"paymentFlow": "upfront"}))));
    let mut upto = requirement(2, json!({}));
    upto.scheme = "upto".into();
    assert!(!evm.supports(&upto));
    let mut solana = requirement(2, json!({}));
    solana.network = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1".into();
    assert!(!evm.supports(&solana));

    let r = requirement(2, json!({"name": "USDC", "version": "2"}));
    let a = evm.create_payload(&r).await.unwrap();
    let b = evm.create_payload(&r).await.unwrap();
    assert_ne!(
        a["authorization"]["nonce"], b["authorization"]["nonce"],
        "a fresh nonce per payment"
    );
}
