//! spec/vectors/svm-exact.json: Solana signing vectors generated from the
//! official TypeScript SDK (`@x402/svm`) against a mock RPC. The transaction must
//! match byte for byte.
#![cfg(feature = "solana")]

mod common;

use std::str::FromStr;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use plug402::svm::{associated_token_address, build_payment_transaction, MintInfo, StaticSvmRpc};
use plug402::types::decode_header;
use plug402::{encode_payment, Challenge, PaymentRequirements};
use serde_json::Value;
use solana_address::Address;
use solana_hash::Hash;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn hex_bytes(s: &str) -> Vec<u8> {
    let s = s.trim_start_matches("0x");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

#[tokio::test]
async fn svm_exact_vectors() {
    let Some(doc) = common::load_vectors("svm-exact.json") else {
        return;
    };
    let cases = doc["cases"].as_array().expect("cases");
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let inputs = &case["inputs"];
        let want = &case["expected"];

        let seed: [u8; 32] = hex_bytes(inputs["payerSeed"].as_str().unwrap())
            .try_into()
            .unwrap();
        let payer = Keypair::new_from_array(seed);
        assert_eq!(
            payer.pubkey().to_string(),
            want["payer"].as_str().unwrap(),
            "{name}: payer"
        );

        let account = &inputs["rpc"]["getAccountInfo"];
        let mint = Address::from_str(account["address"].as_str().unwrap()).unwrap();
        let info = MintInfo {
            token_program: Address::from_str(account["owner"].as_str().unwrap()).unwrap(),
            decimals: account["decimals"].as_u64().unwrap() as u8,
        };
        // When the server supplied the blockhash, the RPC must not be asked: give it
        // a different one so a wrong choice shows.
        let rpc_blockhash = match inputs["rpc"]["getLatestBlockhash"]["blockhash"].as_str() {
            Some(b) => Hash::from_str(b).unwrap(),
            None => Hash::new_from_array([9u8; 32]),
        };
        let rpc = StaticSvmRpc::new(rpc_blockhash).with_mint(mint, info);

        let memo_nonce: [u8; 16] = match inputs["memoNonce"].as_str() {
            Some(n) => hex_bytes(n).try_into().unwrap(),
            None => [0xee; 16],
        };

        let challenge = Challenge::from_value(inputs["paymentRequired"].clone()).unwrap();
        let r = PaymentRequirements::from_entry(&challenge.accepts()[0], challenge.x402_version())
            .unwrap();

        let source = associated_token_address(&payer.pubkey(), &mint, &info.token_program);
        assert_eq!(
            source.to_string(),
            want["sourceAta"].as_str().unwrap(),
            "{name}: sourceAta"
        );
        let destination = associated_token_address(
            &Address::from_str(&r.pay_to).unwrap(),
            &mint,
            &info.token_program,
        );
        assert_eq!(
            destination.to_string(),
            want["destinationAta"].as_str().unwrap(),
            "{name}: destinationAta"
        );

        let transaction = build_payment_transaction(&payer, &rpc, &r, &[0, 1], memo_nonce)
            .await
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        let ours = STANDARD.decode(&transaction).unwrap();
        let theirs = STANDARD
            .decode(want["transaction"].as_str().unwrap())
            .unwrap();
        if ours != theirs {
            // Point at the first differing part before failing.
            let message = STANDARD
                .decode(want["messageBase64"].as_str().unwrap())
                .unwrap();
            let our_message = &ours[1 + 64 * ours[0] as usize..];
            panic!(
                "{name}: transaction differs\n ours:   {transaction}\n theirs: {}\n message equal: {}",
                want["transaction"].as_str().unwrap(),
                our_message == message.as_slice()
            );
        }

        let payload = serde_json::json!({ "transaction": transaction });
        let (header_name, header) = encode_payment(&challenge, 0, payload).unwrap();
        assert_eq!(
            header_name,
            want["headerName"].as_str().unwrap(),
            "{name}: headerName"
        );
        let ours: Value = decode_header(&header).unwrap();
        assert_eq!(ours, want["paymentPayload"], "{name}: paymentPayload");
        let theirs: Value = decode_header(want["header"].as_str().unwrap()).unwrap();
        assert_eq!(ours, theirs, "{name}: header");
        eprintln!("svm-exact.json: {name}: ok (transaction byte-identical)");
    }
}
