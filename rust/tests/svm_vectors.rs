//! spec/vectors/svm-exact.json: Solana signing vectors generated from the
//! official TypeScript SDK (`@x402/svm`) against a mock RPC.
//!
//! Compared by content (spec §5): header counts, the account set with its signer
//! and writable flags, every instruction (program, accounts, data), the blockhash,
//! the empty fee-payer slot, and the payer signature verified over the message we
//! built. Byte identity with the TypeScript transaction is reported too (plug402
//! orders accounts like @solana/kit, so it is expected), but not required.
#![cfg(feature = "solana")]

mod common;

use std::collections::BTreeMap;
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
use solana_message::VersionedMessage;
use solana_signature::Signature;
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;

fn hex_bytes(s: &str) -> Vec<u8> {
    let s = s.trim_start_matches("0x");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

/// The content of a compiled message, independent of account order.
#[derive(Debug, PartialEq)]
struct Content {
    version: u64,
    /// numSignerAccounts, numReadonlySignerAccounts, numReadonlyNonSignerAccounts.
    header: (u64, u64, u64),
    /// address -> (signer, writable)
    accounts: BTreeMap<String, (bool, bool)>,
    fee_payer: String,
    blockhash: String,
    /// (program, accounts, data)
    instructions: Vec<(String, Vec<String>, Vec<u8>)>,
}

fn flags(keys: &[String], header: (u64, u64, u64)) -> BTreeMap<String, (bool, bool)> {
    let (signers, ro_signers, ro_others) = header;
    let n = keys.len() as u64;
    keys.iter()
        .enumerate()
        .map(|(i, k)| {
            let i = i as u64;
            let signer = i < signers;
            let writable = if signer {
                i < signers - ro_signers
            } else {
                i < n - ro_others
            };
            (k.clone(), (signer, writable))
        })
        .collect()
}

fn theirs(message: &Value) -> Content {
    let h = &message["header"];
    let header = (
        h["numSignerAccounts"].as_u64().unwrap(),
        h["numReadonlySignerAccounts"].as_u64().unwrap(),
        h["numReadonlyNonSignerAccounts"].as_u64().unwrap(),
    );
    let keys: Vec<String> = message["staticAccounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| k.as_str().unwrap().to_owned())
        .collect();
    let instructions = message["instructions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|ix| {
            (
                ix["programAddress"].as_str().unwrap().to_owned(),
                ix["accounts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|a| a.as_str().unwrap().to_owned())
                    .collect(),
                hex_bytes(ix["data"].as_str().unwrap()),
            )
        })
        .collect();
    Content {
        version: message["version"].as_u64().unwrap(),
        header,
        accounts: flags(&keys, header),
        fee_payer: keys[0].clone(),
        blockhash: message["recentBlockhash"].as_str().unwrap().to_owned(),
        instructions,
    }
}

fn ours(tx: &VersionedTransaction) -> Content {
    let m = &tx.message;
    let h = m.header();
    let header = (
        u64::from(h.num_required_signatures),
        u64::from(h.num_readonly_signed_accounts),
        u64::from(h.num_readonly_unsigned_accounts),
    );
    let keys: Vec<String> = m
        .static_account_keys()
        .iter()
        .map(|k| k.to_string())
        .collect();
    let instructions = m
        .instructions()
        .iter()
        .map(|ix| {
            (
                keys[ix.program_id_index as usize].clone(),
                ix.accounts
                    .iter()
                    .map(|a| keys[*a as usize].clone())
                    .collect(),
                ix.data.clone(),
            )
        })
        .collect();
    Content {
        version: match m {
            VersionedMessage::Legacy(_) => 99,
            VersionedMessage::V0(_) => 0,
            VersionedMessage::V1(_) => 1,
        },
        header,
        accounts: flags(&keys, header),
        fee_payer: keys[0].clone(),
        blockhash: m.recent_blockhash().to_string(),
        instructions,
    }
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
        let bytes = STANDARD.decode(&transaction).unwrap();
        let tx: VersionedTransaction = wincode::deserialize(&bytes).unwrap();

        // The content of the message.
        assert_eq!(
            ours(&tx),
            theirs(&want["message"]),
            "{name}: message content"
        );
        assert_eq!(
            ours(&tx).fee_payer,
            want["feePayer"].as_str().unwrap(),
            "{name}: feePayer"
        );

        // The fee payer's slot is empty; the payer's signature verifies over our message.
        assert_eq!(
            tx.signatures[0],
            Signature::default(),
            "{name}: fee payer slot"
        );
        let keys = tx.message.static_account_keys();
        let slot = keys.iter().position(|k| *k == payer.pubkey()).unwrap();
        assert!(
            tx.signatures[slot].verify(payer.pubkey().as_ref(), &tx.message.serialize()),
            "{name}: payer signature"
        );

        // The payment payload around it, structurally (the transaction itself was
        // compared by content above).
        let payload = serde_json::json!({ "transaction": transaction });
        let (header_name, header) = encode_payment(&challenge, 0, payload).unwrap();
        assert_eq!(
            header_name,
            want["headerName"].as_str().unwrap(),
            "{name}: headerName"
        );
        let mut ours_payload: Value = decode_header(&header).unwrap();
        let mut theirs_payload = want["paymentPayload"].clone();
        ours_payload["payload"]["transaction"] = Value::Null;
        theirs_payload["payload"]["transaction"] = Value::Null;
        assert_eq!(ours_payload, theirs_payload, "{name}: paymentPayload");

        let identical = bytes
            == STANDARD
                .decode(want["transaction"].as_str().unwrap())
                .unwrap();
        eprintln!(
            "svm-exact.json: {name}: ok (transaction byte-identical to TypeScript: {identical})"
        );
    }
}
