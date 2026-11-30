//! Solana `exact` transaction building: splits, ATA creation, transaction
//! versions, Token-2022 and the refusals (scheme_exact_svm.md §1.5, §5).
#![cfg(feature = "solana")]

use std::str::FromStr;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use plug402::svm::{
    associated_token_address, build_payment_transaction, ExactSvm, MintInfo, StaticSvmRpc,
    ASSOCIATED_TOKEN_PROGRAM, MEMO_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM,
};
use plug402::{PaymentRequirements, SchemeClient};
use serde_json::{json, Value};
use solana_address::Address;
use solana_hash::Hash;
use solana_keypair::Keypair;
use solana_message::VersionedMessage;
use solana_signature::Signature;
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;

const MINT: &str = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const COMPUTE_BUDGET: &str = "ComputeBudget111111111111111111111111111111";

fn key(seed: u8) -> Keypair {
    Keypair::new_from_array([seed; 32])
}

fn rpc(program: Address) -> StaticSvmRpc {
    StaticSvmRpc::new(Hash::new_from_array([7; 32])).with_mint(
        Address::from_str(MINT).unwrap(),
        MintInfo {
            token_program: program,
            decimals: 6,
        },
    )
}

fn requirement(amount: &str, extra: Value) -> PaymentRequirements {
    let mut extra_obj = json!({ "feePayer": key(2).pubkey().to_string() });
    for (k, v) in extra.as_object().unwrap() {
        extra_obj[k] = v.clone();
    }
    PaymentRequirements::from_entry(
        &json!({
            "scheme": "exact", "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "amount": amount,
            "asset": MINT, "payTo": key(3).pubkey().to_string(), "maxTimeoutSeconds": 60, "extra": extra_obj
        }),
        2,
    )
    .unwrap()
}

struct Decoded {
    tx: VersionedTransaction,
    /// (program, accounts, data) per instruction.
    instructions: Vec<(Address, Vec<Address>, Vec<u8>)>,
}

fn decode(b64: &str) -> Decoded {
    let tx: VersionedTransaction = wincode::deserialize(&STANDARD.decode(b64).unwrap()).unwrap();
    let keys = tx.message.static_account_keys().to_vec();
    let instructions = tx
        .message
        .instructions()
        .iter()
        .map(|ix| {
            (
                keys[ix.program_id_index as usize],
                ix.accounts.iter().map(|a| keys[*a as usize]).collect(),
                ix.data.clone(),
            )
        })
        .collect();
    // The payer's signature verifies; the fee payer's slot is empty.
    let message = tx.message.serialize();
    assert_eq!(keys[0], key(2).pubkey());
    assert_eq!(tx.signatures[0], Signature::default());
    let slot = keys.iter().position(|k| *k == key(1).pubkey()).unwrap();
    assert!(tx.signatures[slot].verify(key(1).pubkey().as_ref(), &message));
    Decoded { tx, instructions }
}

fn transfer_amount(data: &[u8]) -> u64 {
    assert_eq!(data[0], 12, "TransferChecked");
    u64::from_le_bytes(data[1..9].try_into().unwrap())
}

async fn build(
    r: &PaymentRequirements,
    rpc: &StaticSvmRpc,
    versions: &[u8],
) -> Result<String, String> {
    build_payment_transaction(&key(1), rpc, r, versions, [0xab; 16]).await
}

#[tokio::test]
async fn single_transfer_layout() {
    let r = requirement("10000", json!({}));
    let d = decode(&build(&r, &rpc(TOKEN_PROGRAM), &[0, 1]).await.unwrap());
    assert!(
        matches!(d.tx.message, VersionedMessage::V0(_)),
        "no transactionVersions: version 0"
    );
    let programs: Vec<String> = d.instructions.iter().map(|i| i.0.to_string()).collect();
    assert_eq!(
        programs,
        [
            COMPUTE_BUDGET,
            COMPUTE_BUDGET,
            &TOKEN_PROGRAM.to_string(),
            &MEMO_PROGRAM.to_string()
        ]
    );
    assert_eq!(
        d.instructions[0].2,
        [2, 0x20, 0x4e, 0, 0],
        "SetComputeUnitLimit(20000)"
    );
    assert_eq!(
        d.instructions[1].2,
        [3, 1, 0, 0, 0, 0, 0, 0, 0],
        "SetComputeUnitPrice(1)"
    );
    assert_eq!(transfer_amount(&d.instructions[2].2), 10000);
    assert_eq!(d.instructions[2].2[9], 6, "decimals");
    let mint = Address::from_str(MINT).unwrap();
    let source = associated_token_address(&key(1).pubkey(), &mint, &TOKEN_PROGRAM);
    let dest = associated_token_address(&key(3).pubkey(), &mint, &TOKEN_PROGRAM);
    assert_eq!(
        d.instructions[2].1,
        vec![source, mint, dest, key(1).pubkey()]
    );
    assert_eq!(
        d.instructions[3].1,
        Vec::<Address>::new(),
        "memo has no signer accounts"
    );
    assert_eq!(d.instructions[3].2, b"abababababababababababababababab");
}

#[tokio::test]
async fn splits_pay_the_remainder_then_each_split() {
    let split = key(4).pubkey().to_string();
    let r = requirement(
        "1050000",
        json!({ "splits": [{ "payTo": split, "amount": "50000", "memo": "platform fee" }] }),
    );
    let d = decode(&build(&r, &rpc(TOKEN_PROGRAM), &[0]).await.unwrap());
    let mint = Address::from_str(MINT).unwrap();
    let transfers: Vec<(u64, Address)> = d
        .instructions
        .iter()
        .filter(|i| i.0 == TOKEN_PROGRAM)
        .map(|i| (transfer_amount(&i.2), i.1[2]))
        .collect();
    assert_eq!(
        transfers,
        vec![
            (
                1_000_000,
                associated_token_address(&key(3).pubkey(), &mint, &TOKEN_PROGRAM)
            ),
            (
                50_000,
                associated_token_address(&key(4).pubkey(), &mint, &TOKEN_PROGRAM)
            ),
        ]
    );
    assert_eq!(
        d.instructions[0].2,
        [2, 0xb8, 0x88, 0, 0],
        "20000 + 15000 compute units"
    );
}

#[tokio::test]
async fn ata_creation_only_when_marked_and_missing() {
    let mint = Address::from_str(MINT).unwrap();
    let r = requirement("10000", json!({ "ataCreationRequired": true }));
    let d = decode(&build(&r, &rpc(TOKEN_PROGRAM), &[0]).await.unwrap());
    let create = d
        .instructions
        .iter()
        .find(|i| i.0 == ASSOCIATED_TOKEN_PROGRAM)
        .expect("CreateIdempotent");
    assert_eq!(create.2, [1], "CreateIdempotent, not Create");
    let dest = associated_token_address(&key(3).pubkey(), &mint, &TOKEN_PROGRAM);
    assert_eq!(
        create.1[..4],
        [key(2).pubkey(), dest, key(3).pubkey(), mint],
        "fee payer funds it"
    );
    let create_pos = d
        .instructions
        .iter()
        .position(|i| i.0 == ASSOCIATED_TOKEN_PROGRAM)
        .unwrap();
    let transfer_pos = d
        .instructions
        .iter()
        .position(|i| i.0 == TOKEN_PROGRAM)
        .unwrap();
    assert!(create_pos < transfer_pos);
    assert_eq!(
        d.instructions[0].2,
        [2, 0x60, 0xea, 0, 0],
        "20000 + 40000 compute units"
    );

    // The account already exists: no creation.
    let existing = rpc(TOKEN_PROGRAM).with_account(dest);
    let d = decode(&build(&r, &existing, &[0]).await.unwrap());
    assert!(d
        .instructions
        .iter()
        .all(|i| i.0 != ASSOCIATED_TOKEN_PROGRAM));
}

#[tokio::test]
async fn version_one_when_advertised() {
    let r = requirement("10000", json!({ "transactionVersions": [0, 1] }));
    let b64 = build(&r, &rpc(TOKEN_PROGRAM), &[0, 1]).await.unwrap();
    assert_eq!(
        STANDARD.decode(&b64).unwrap()[0],
        0x81,
        "a v1 transaction starts with its message"
    );
    let d = decode(&b64);
    let VersionedMessage::V1(message) = &d.tx.message else {
        panic!("expected a version-1 message");
    };
    assert_eq!(message.config.compute_unit_limit, Some(20_000));
    assert_eq!(
        message.config.loaded_accounts_data_size_limit,
        Some(4_194_304)
    );
    assert_eq!(message.config.priority_fee, Some(1));
    assert_eq!(message.config.heap_size, None);
    assert!(
        d.instructions
            .iter()
            .all(|i| i.0.to_string() != COMPUTE_BUDGET),
        "no Compute Budget instructions in version 1"
    );

    // A signer limited to version 0 builds version 0.
    let d = decode(&build(&r, &rpc(TOKEN_PROGRAM), &[0]).await.unwrap());
    assert!(matches!(d.tx.message, VersionedMessage::V0(_)));
    // Only version 1 advertised, only version 0 possible: refuse.
    let only_v1 = requirement("10000", json!({ "transactionVersions": [1] }));
    let err = build(&only_v1, &rpc(TOKEN_PROGRAM), &[0])
        .await
        .unwrap_err();
    assert!(err.starts_with("unsupported_transaction_version"), "{err}");
}

#[tokio::test]
async fn token_2022_mints() {
    let r = requirement("10000", json!({}));
    let d = decode(&build(&r, &rpc(TOKEN_2022_PROGRAM), &[0]).await.unwrap());
    let transfer = d
        .instructions
        .iter()
        .find(|i| i.0 == TOKEN_2022_PROGRAM)
        .expect("Token-2022 transfer");
    let mint = Address::from_str(MINT).unwrap();
    assert_eq!(
        transfer.1[2],
        associated_token_address(&key(3).pubkey(), &mint, &TOKEN_2022_PROGRAM)
    );
}

#[tokio::test]
async fn refusals() {
    let ok_rpc = rpc(TOKEN_PROGRAM);
    let cases: Vec<(PaymentRequirements, &str)> = vec![
        (
            requirement(
                "1000",
                json!({ "splits": [{ "payTo": key(4).pubkey().to_string(), "amount": "1000" }] }),
            ),
            "split_remainder_not_positive",
        ),
        (
            requirement(
                "1000",
                json!({ "splits": [{ "payTo": "nope", "amount": "1" }] }),
            ),
            "invalid_exact_svm_splits_invalid",
        ),
        (
            requirement(
                "1000",
                json!({ "splits": [{ "payTo": key(3).pubkey().to_string(), "amount": "1" }] }),
            ),
            "duplicates",
        ),
        (
            requirement(
                "1000",
                json!({ "splits": [{ "payTo": key(4).pubkey().to_string(), "amount": "01" }] }),
            ),
            "positive integer",
        ),
        (
            requirement("1000", json!({ "splits": "x" })),
            "must be an array",
        ),
        (
            requirement("1000", json!({ "ataCreationRequired": "yes" })),
            "must be a boolean",
        ),
        (requirement("0", json!({})), "positive integer"),
        (
            requirement("18446744073709551616", json!({})),
            "exceeds u64",
        ),
        (
            requirement("1000", json!({ "memo": "x".repeat(257) })),
            "extra.memo exceeds",
        ),
        (
            requirement("1000", json!({ "transactionVersions": ["1"] })),
            "unsupported_transaction_version",
        ),
        (
            requirement("1000", json!({ "transactionVersions": 0 })),
            "unsupported_transaction_version",
        ),
        (
            requirement("1000", json!({ "feePayer": "" })),
            "feePayer is required",
        ),
        (
            requirement("1000", json!({ "feePayer": key(1).pubkey().to_string() })),
            "payer's own address",
        ),
    ];
    for (r, want) in cases {
        let err = build(&r, &ok_rpc, &[0, 1]).await.unwrap_err();
        assert!(err.contains(want), "want {want:?}, got {err:?}");
    }
    let nine: Vec<Value> = (10..19u8)
        .map(|s| json!({ "payTo": key(s).pubkey().to_string(), "amount": "1" }))
        .collect();
    let err = build(
        &requirement("1000", json!({ "splits": nine })),
        &ok_rpc,
        &[0],
    )
    .await
    .unwrap_err();
    assert!(err.contains("at most 8"), "{err}");

    let other_program = rpc(Address::new_from_array([5; 32]));
    let err = build(&requirement("1000", json!({})), &other_program, &[0])
        .await
        .unwrap_err();
    assert!(err.contains("known token program"), "{err}");
}

#[tokio::test]
async fn hint_is_used_only_when_valid() {
    let hinted = Hash::new_from_array([8; 32]);
    let r = requirement("1000", json!({ "recentBlockhash": hinted.to_string() }));
    let d = decode(&build(&r, &rpc(TOKEN_PROGRAM), &[0]).await.unwrap());
    assert_eq!(*d.tx.message.recent_blockhash(), hinted);
    let r = requirement("1000", json!({ "recentBlockhash": "not-a-hash" }));
    let d = decode(&build(&r, &rpc(TOKEN_PROGRAM), &[0]).await.unwrap());
    assert_eq!(
        *d.tx.message.recent_blockhash(),
        Hash::new_from_array([7; 32])
    );
}

#[tokio::test]
async fn scheme_client_supports_and_randomizes_the_memo() {
    let svm = ExactSvm::new(key(1), rpc(TOKEN_PROGRAM));
    let r = requirement("1000", json!({}));
    assert!(svm.supports(&r));
    let mut flow = r.clone();
    flow.extra.insert("paymentFlow".into(), json!("mystery"));
    assert!(!svm.supports(&flow), "unknown payment flows are not paid");
    let mut evm = r.clone();
    evm.network = "eip155:84532".into();
    assert!(!svm.supports(&evm));

    let a = svm.create_payload(&r).await.unwrap();
    let b = svm.create_payload(&r).await.unwrap();
    assert_ne!(a, b, "a fresh memo nonce per payment");
    assert!(ExactSvm::new(key(1), rpc(TOKEN_PROGRAM))
        .with_transaction_versions(&[2])
        .is_err());

    // A transaction version the client cannot build makes the entry unsupported
    // (spec §3.2 step 1), as do a transfer method or an invalid version list.
    let only_v1 = requirement("1000", json!({ "transactionVersions": [1] }));
    assert!(svm.supports(&only_v1));
    let v0_only = ExactSvm::new(key(1), rpc(TOKEN_PROGRAM))
        .with_transaction_versions(&[0])
        .unwrap();
    assert!(!v0_only.supports(&only_v1));
    assert!(!svm.supports(&requirement(
        "1000",
        json!({ "transactionVersions": ["1"] })
    )));
    assert!(!svm.supports(&requirement(
        "1000",
        json!({ "assetTransferMethod": "permit2" })
    )));
    assert!(svm.supports(&requirement("1000", json!({ "paymentFlow": null }))));
}
