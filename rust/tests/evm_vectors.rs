//! spec/vectors/evm-exact.json: EIP-3009 signing vectors generated from the
//! official TypeScript SDK (`@x402/evm`). The interoperability check for our
//! hand-written EVM implementation.
//!
//! Compared by content (spec §5): EVM addresses case-insensitively, the EIP-712
//! digest and the signature exactly, the payment payload structurally.
#![cfg(feature = "alloy")]

mod common;

use std::str::FromStr;

use alloy_primitives::B256;
use alloy_signer_local::PrivateKeySigner;
use alloy_sol_types::SolStruct;
use plug402::evm::{sign_authorization, token_domain, TransferWithAuthorization};
use plug402::types::decode_header;
use plug402::{encode_payment, Challenge, PaymentRequirements};
use serde_json::Value;

fn is_evm_address(s: &str) -> bool {
    s.len() == 42 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// Lowercases every EVM address in a JSON value, so checksum casing does not count.
fn fold_addresses(v: &Value) -> Value {
    match v {
        Value::String(s) if is_evm_address(s) => Value::String(s.to_ascii_lowercase()),
        Value::Array(items) => Value::Array(items.iter().map(fold_addresses).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), fold_addresses(v)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn same_address(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

#[tokio::test]
async fn evm_exact_vectors() {
    let Some(doc) = common::load_vectors("evm-exact.json") else {
        return;
    };
    let cases = doc["cases"].as_array().expect("cases");
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let inputs = &case["inputs"];
        let want = &case["expected"];

        let signer = PrivateKeySigner::from_str(inputs["privateKey"].as_str().unwrap()).unwrap();
        let now = inputs["now"].as_u64().unwrap();
        let nonce = B256::from_str(inputs["nonce"].as_str().unwrap()).unwrap();
        let challenge = Challenge::from_value(inputs["paymentRequired"].clone()).unwrap();
        assert_eq!(
            challenge.x402_version() as u64,
            case["x402Version"].as_u64().unwrap(),
            "{name}"
        );
        let r = PaymentRequirements::from_entry(&challenge.accepts()[0], challenge.x402_version())
            .unwrap();

        // EIP-712 domain.
        let domain = token_domain(&r).unwrap();
        let wd = &want["domain"];
        assert_eq!(
            domain.name.as_deref(),
            wd["name"].as_str(),
            "{name}: domain.name"
        );
        assert_eq!(
            domain.version.as_deref(),
            wd["version"].as_str(),
            "{name}: domain.version"
        );
        assert_eq!(
            domain.chain_id.map(|c| c.to::<u64>()),
            wd["chainId"].as_u64(),
            "{name}: domain.chainId"
        );
        let contract = domain.verifying_contract.unwrap().to_string();
        assert!(
            same_address(&contract, wd["verifyingContract"].as_str().unwrap()),
            "{name}: domain.verifyingContract"
        );

        // The signed message.
        let payload = sign_authorization(&signer, &r, now, nonce).await.unwrap();
        let a = &payload.authorization;
        let m = &want["message"];
        assert!(
            same_address(&a.from, want["payer"].as_str().unwrap()),
            "{name}: payer"
        );
        assert!(
            same_address(&a.from, m["from"].as_str().unwrap()),
            "{name}: message.from"
        );
        assert!(
            same_address(&a.to, m["to"].as_str().unwrap()),
            "{name}: message.to"
        );
        assert_eq!(
            a.value,
            m["value"].as_str().unwrap(),
            "{name}: message.value"
        );
        assert_eq!(
            a.valid_after,
            want["validAfter"].as_str().unwrap(),
            "{name}: validAfter"
        );
        assert_eq!(
            a.valid_before,
            want["validBefore"].as_str().unwrap(),
            "{name}: validBefore"
        );
        assert_eq!(
            a.nonce,
            m["nonce"].as_str().unwrap(),
            "{name}: message.nonce"
        );

        // Digest and signature, exactly.
        let message = TransferWithAuthorization {
            from: a.from.parse().unwrap(),
            to: a.to.parse().unwrap(),
            value: a.value.parse().unwrap(),
            validAfter: a.valid_after.parse().unwrap(),
            validBefore: a.valid_before.parse().unwrap(),
            nonce,
        };
        let digest = message.eip712_signing_hash(&domain);
        assert_eq!(
            format!("{digest}"),
            want["digest"].as_str().unwrap(),
            "{name}: digest"
        );
        assert_eq!(
            payload.signature,
            want["signature"].as_str().unwrap(),
            "{name}: signature"
        );

        // The payment payload and header, structurally.
        let payload_json = serde_json::to_value(&payload).unwrap();
        let (header_name, header) = encode_payment(&challenge, 0, payload_json).unwrap();
        assert_eq!(
            header_name,
            want["headerName"].as_str().unwrap(),
            "{name}: headerName"
        );
        let ours: Value = decode_header(&header).unwrap();
        let theirs: Value = decode_header(want["header"].as_str().unwrap()).unwrap();
        assert_eq!(
            fold_addresses(&ours),
            fold_addresses(&want["paymentPayload"]),
            "{name}: paymentPayload"
        );
        assert_eq!(
            fold_addresses(&ours),
            fold_addresses(&theirs),
            "{name}: header"
        );
        let exact = ours == theirs;
        eprintln!(
            "evm-exact.json: {name}: ok (payload identical including address casing: {exact})"
        );
    }
}
