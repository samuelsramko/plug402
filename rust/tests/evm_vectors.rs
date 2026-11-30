//! spec/vectors/evm-exact.json: EIP-3009 signing vectors generated from the
//! official TypeScript SDK (`@x402/evm`). The interoperability check for our
//! hand-written EVM implementation.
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

        // EIP-712 domain and digest.
        let domain = token_domain(&r).unwrap();
        assert_eq!(
            domain.name.as_deref(),
            want["domain"]["name"].as_str(),
            "{name}: domain.name"
        );
        assert_eq!(
            domain.version.as_deref(),
            want["domain"]["version"].as_str(),
            "{name}: domain.version"
        );
        assert_eq!(
            domain.chain_id.map(|c| c.to::<u64>()),
            want["domain"]["chainId"].as_u64(),
            "{name}: domain.chainId"
        );
        assert_eq!(
            domain
                .verifying_contract
                .map(|a| a.to_checksum(None))
                .as_deref(),
            want["domain"]["verifyingContract"].as_str(),
            "{name}: domain.verifyingContract"
        );

        let payload = sign_authorization(&signer, &r, now, nonce).await.unwrap();
        let a = &payload.authorization;
        assert_eq!(a.from, want["payer"].as_str().unwrap(), "{name}: payer");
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
        let m = &want["message"];
        assert_eq!(a.from, m["from"].as_str().unwrap(), "{name}: message.from");
        assert_eq!(a.to, m["to"].as_str().unwrap(), "{name}: message.to");
        assert_eq!(
            a.value,
            m["value"].as_str().unwrap(),
            "{name}: message.value"
        );
        assert_eq!(
            a.nonce,
            m["nonce"].as_str().unwrap(),
            "{name}: message.nonce"
        );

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

        // The whole payment payload and header, compared structurally.
        let payload_json = serde_json::to_value(&payload).unwrap();
        let (header_name, header) = encode_payment(&challenge, 0, payload_json).unwrap();
        assert_eq!(
            header_name,
            want["headerName"].as_str().unwrap(),
            "{name}: headerName"
        );
        let ours: Value = decode_header(&header).unwrap();
        assert_eq!(ours, want["paymentPayload"], "{name}: paymentPayload");
        let theirs: Value = decode_header(want["header"].as_str().unwrap()).unwrap();
        assert_eq!(ours, theirs, "{name}: header");
        eprintln!("evm-exact.json: {name}: ok");
    }
}
