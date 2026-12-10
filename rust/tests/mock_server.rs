//! End to end against an in-process mock x402 server (spec §5): `402` with the
//! challenge, verification of the paid request (EVM: the signature recovers to
//! the payer; Solana: the payer's signature verifies and the fee payer's slot is
//! empty), then `200` with the settlement response. v2 and v1, EVM and Solana.
#![cfg(all(feature = "reqwest", feature = "alloy", feature = "solana"))]

use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use alloy_primitives::{Address as EvmAddress, ChainId, Signature as EvmSignature, B256};
use alloy_signer_local::PrivateKeySigner;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use plug402::evm::{recover_payer, ExactEvmPayload};
use plug402::svm::{associated_token_address, MintInfo, StaticSvmRpc, TOKEN_PROGRAM};
use plug402::types::{decode_header, encode_header, PaymentPayload, PaymentPayloadV1};
use plug402::{
    ApprovalRequest, ApprovedBy, Error, JsonlLedger, Ledger, MemoryLedger, PaymentRequirements,
    Policy, Reason, Receipt, ReceiptDecision, ReceiptStatus, SettleResponse, X402Client,
    X402Middleware,
};
use reqwest_middleware::{ClientBuilder, ClientWithMiddleware};
use serde_json::{json, Value};
use solana_address::Address;
use solana_hash::Hash;
use solana_keypair::Keypair;
use solana_signature::Signature as SolSignature;
use solana_signer::{Signer as SolSigner, SignerError};
use solana_transaction::versioned::VersionedTransaction;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, Respond, ResponseTemplate};

const ANVIL_0: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const BASE_SEPOLIA_USDC: &str = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const DEVNET_USDC: &str = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const DEVNET: &str = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const EVM_TX: &str = "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";
const SOL_TX: &str =
    "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";

fn policy() -> Policy {
    Policy::from_value(json!({
        "version": 1,
        "networks": ["eip155:84532", DEVNET],
        "schemes": ["exact"],
        "payTo": null,
        "limits": [
            {"network": "eip155:84532", "asset": BASE_SEPOLIA_USDC, "maxPerRequest": "100000", "maxPerDay": "1000000", "askAbove": "50000"},
            {"network": "solana:*", "asset": DEVNET_USDC, "maxPerRequest": "200000"}
        ],
        "maxPaymentsPerMinute": 30
    }))
    .unwrap()
}

fn sol_key(seed: u8) -> Keypair {
    Keypair::new_from_array([seed; 32])
}

// ---------------------------------------------------------------- signers that count

struct CountingEvm {
    inner: PrivateKeySigner,
    calls: Arc<AtomicUsize>,
}

#[async_trait::async_trait]
impl alloy_signer::Signer for CountingEvm {
    async fn sign_hash(&self, hash: &B256) -> alloy_signer::Result<EvmSignature> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.inner.sign_hash(hash).await
    }

    fn address(&self) -> EvmAddress {
        self.inner.address()
    }

    fn chain_id(&self) -> Option<ChainId> {
        self.inner.chain_id()
    }

    fn set_chain_id(&mut self, chain_id: Option<ChainId>) {
        self.inner.set_chain_id(chain_id)
    }
}

struct CountingSol {
    inner: Keypair,
    calls: Arc<AtomicUsize>,
}

impl SolSigner for CountingSol {
    fn try_pubkey(&self) -> Result<Address, SignerError> {
        self.inner.try_pubkey()
    }

    fn try_sign_message(&self, message: &[u8]) -> Result<SolSignature, SignerError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.inner.try_sign_message(message)
    }

    fn is_interactive(&self) -> bool {
        false
    }
}

// ---------------------------------------------------------------- the mock server

#[derive(Clone, Copy, PartialEq)]
enum Behavior {
    /// Verify, then 200 with a successful settlement.
    Settle,
    /// Verify, then 402 again with a failed settlement.
    RequireAgain,
    /// Verify, then 200 with `success: false`.
    SettleFails,
}

#[derive(Clone)]
struct MockX402 {
    version: u32,
    accepts: Vec<Value>,
    behavior: Behavior,
    /// EVM checksummed address or Solana base58 of the expected payer.
    payer: String,
    errors: Arc<Mutex<Vec<String>>>,
    paid: Arc<AtomicUsize>,
}

impl MockX402 {
    fn challenge(&self) -> ResponseTemplate {
        if self.version == 2 {
            let pr = json!({
                "x402Version": 2,
                "error": "PAYMENT-SIGNATURE header is required",
                "resource": {"url": "https://api.example.com/premium-data", "description": "Premium data", "mimeType": "application/json"},
                "accepts": self.accepts,
                "extensions": {}
            });
            ResponseTemplate::new(402)
                .insert_header("PAYMENT-REQUIRED", encode_header(&pr).unwrap().as_str())
                .set_body_json(json!({}))
        } else {
            ResponseTemplate::new(402).set_body_json(json!({
                "x402Version": 1,
                "error": "X-PAYMENT header is required",
                "accepts": self.accepts
            }))
        }
    }

    /// Checks a paid request; returns the entry index it paid.
    fn verify(&self, header: &str) -> Result<usize, String> {
        let (entry_index, scheme_payload) = if self.version == 2 {
            let p: PaymentPayload = decode_header(header).map_err(|e| e.to_string())?;
            if p.x402_version != 2 {
                return Err("x402Version".into());
            }
            let i = self
                .accepts
                .iter()
                .position(|a| *a == p.accepted)
                .ok_or("accepted is not one of the offered entries")?;
            if p.resource.and_then(|r| r.url).as_deref()
                != Some("https://api.example.com/premium-data")
            {
                return Err("resource not echoed".into());
            }
            if p.extensions != Some(serde_json::Map::new()) {
                return Err("extensions not echoed".into());
            }
            (i, p.payload)
        } else {
            let p: PaymentPayloadV1 = decode_header(header).map_err(|e| e.to_string())?;
            let i = self
                .accepts
                .iter()
                .position(|a| a["scheme"] == p.scheme && a["network"] == p.network)
                .ok_or("scheme/network not offered")?;
            (i, p.payload)
        };
        let r = PaymentRequirements::from_entry(&self.accepts[entry_index], self.version).unwrap();
        if r.network.starts_with("eip155:") {
            let payload: ExactEvmPayload =
                serde_json::from_value(scheme_payload).map_err(|e| e.to_string())?;
            let recovered = recover_payer(&r, &payload)?;
            if recovered.to_checksum(None) != self.payer || payload.authorization.from != self.payer
            {
                return Err(format!("signature recovers to {recovered}, not the payer"));
            }
            if !payload.authorization.to.eq_ignore_ascii_case(&r.pay_to) {
                return Err("authorization.to is not payTo".into());
            }
            if payload.authorization.value != r.amount.as_str() {
                return Err("authorization.value is not the amount".into());
            }
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs();
            let before: u64 = payload.authorization.valid_before.parse().unwrap();
            let after: u64 = payload.authorization.valid_after.parse().unwrap();
            if before <= now || after > now {
                return Err("authorization is not valid now".into());
            }
        } else {
            let tx64 = scheme_payload["transaction"]
                .as_str()
                .ok_or("no transaction")?;
            let bytes = STANDARD.decode(tx64).map_err(|e| e.to_string())?;
            let tx: VersionedTransaction =
                wincode::deserialize(&bytes).map_err(|e| e.to_string())?;
            let keys = tx.message.static_account_keys();
            let fee_payer = Address::from_str(r.extra_str("feePayer").unwrap()).unwrap();
            if keys[0] != fee_payer {
                return Err("fee payer is not the first account".into());
            }
            if tx.signatures[0] != SolSignature::default() {
                return Err("the fee payer slot must be empty".into());
            }
            let payer = Address::from_str(&self.payer).unwrap();
            let slot = keys
                .iter()
                .position(|k| *k == payer)
                .ok_or("payer is not an account")?;
            let message = tx.message.serialize();
            if !tx.signatures[slot].verify(payer.as_ref(), &message) {
                return Err("payer signature does not verify".into());
            }
            let mint = Address::from_str(&r.asset).unwrap();
            let destination = associated_token_address(
                &Address::from_str(&r.pay_to).unwrap(),
                &mint,
                &TOKEN_PROGRAM,
            );
            let paid = tx.message.instructions().iter().any(|ix| {
                keys[ix.program_id_index as usize] == TOKEN_PROGRAM
                    && ix.data.first() == Some(&12)
                    && ix.data[1..9] == r.amount.to_u64().unwrap().to_le_bytes()
                    && keys[ix.accounts[2] as usize] == destination
            });
            if !paid {
                return Err("no TransferChecked of the amount to payTo's token account".into());
            }
        }
        Ok(entry_index)
    }
}

impl Respond for MockX402 {
    fn respond(&self, request: &wiremock::Request) -> ResponseTemplate {
        let name = if self.version == 2 {
            "PAYMENT-SIGNATURE"
        } else {
            "X-PAYMENT"
        };
        let Some(header) = request.headers.get(name) else {
            return self.challenge();
        };
        let index = match self.verify(header.to_str().unwrap()) {
            Ok(i) => i,
            Err(e) => {
                self.errors.lock().unwrap().push(e.clone());
                return ResponseTemplate::new(400).set_body_string(e);
            }
        };
        self.paid.fetch_add(1, Ordering::SeqCst);
        let network = self.accepts[index]["network"].as_str().unwrap();
        let transaction = if network.contains("solana") {
            SOL_TX
        } else {
            EVM_TX
        };
        let settle = |success: bool| {
            let mut s = json!({"success": success, "transaction": if success { transaction } else { "" }, "network": network, "payer": self.payer});
            if !success {
                s["errorReason"] = json!("insufficient_funds");
            }
            encode_header(&s).unwrap()
        };
        let response_header = if self.version == 2 {
            "PAYMENT-RESPONSE"
        } else {
            "X-PAYMENT-RESPONSE"
        };
        match self.behavior {
            Behavior::Settle => ResponseTemplate::new(200)
                .insert_header(response_header, settle(true).as_str())
                .set_body_string("premium content"),
            Behavior::RequireAgain => self
                .challenge()
                .insert_header(response_header, settle(false).as_str()),
            Behavior::SettleFails => {
                ResponseTemplate::new(200).insert_header(response_header, settle(false).as_str())
            }
        }
    }
}

fn evm_entry(amount: &str) -> Value {
    json!({
        "scheme": "exact", "network": "eip155:84532", "amount": amount, "asset": BASE_SEPOLIA_USDC,
        "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C", "maxTimeoutSeconds": 60,
        "extra": {"name": "USDC", "version": "2"}
    })
}

fn evm_entry_v1(amount: &str) -> Value {
    json!({
        "scheme": "exact", "network": "base-sepolia", "maxAmountRequired": amount, "asset": BASE_SEPOLIA_USDC,
        "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C", "resource": "https://api.example.com/premium-data",
        "description": "", "mimeType": "application/json", "outputSchema": null, "maxTimeoutSeconds": 60,
        "extra": {"name": "USDC", "version": "2"}
    })
}

fn svm_entry(amount: &str, network: &str) -> Value {
    let amount_key = if network.contains(':') {
        "amount"
    } else {
        "maxAmountRequired"
    };
    json!({
        "scheme": "exact", "network": network, amount_key: amount, "asset": DEVNET_USDC,
        "payTo": sol_key(3).pubkey().to_string(), "maxTimeoutSeconds": 60,
        "extra": {"feePayer": sol_key(2).pubkey().to_string()}
    })
}

struct Harness {
    server: MockServer,
    mock: MockX402,
    http: ClientWithMiddleware,
    client: Arc<X402Client>,
    evm_calls: Arc<AtomicUsize>,
    sol_calls: Arc<AtomicUsize>,
}

impl Harness {
    async fn start(
        version: u32,
        accepts: Vec<Value>,
        behavior: Behavior,
        payer: String,
        build: impl FnOnce(plug402::X402ClientBuilder) -> plug402::X402ClientBuilder,
    ) -> Harness {
        let server = MockServer::start().await;
        let mock = MockX402 {
            version,
            accepts,
            behavior,
            payer,
            errors: Arc::default(),
            paid: Arc::default(),
        };
        Mock::given(method("GET"))
            .respond_with(mock.clone())
            .mount(&server)
            .await;
        let evm_calls = Arc::new(AtomicUsize::new(0));
        let sol_calls = Arc::new(AtomicUsize::new(0));
        let mint = Address::from_str(DEVNET_USDC).unwrap();
        let rpc = StaticSvmRpc::new(Hash::new_from_array([7; 32])).with_mint(
            mint,
            MintInfo {
                token_program: TOKEN_PROGRAM,
                decimals: 6,
            },
        );
        let builder = X402Client::builder(policy())
            .evm(CountingEvm {
                inner: PrivateKeySigner::from_str(ANVIL_0).unwrap(),
                calls: evm_calls.clone(),
            })
            .solana(
                CountingSol {
                    inner: sol_key(1),
                    calls: sol_calls.clone(),
                },
                rpc,
            );
        let client = Arc::new(build(builder).build());
        let http = ClientBuilder::new(reqwest::Client::new())
            .with(X402Middleware::from_shared(client.clone()))
            .build();
        Harness {
            server,
            mock,
            http,
            client,
            evm_calls,
            sol_calls,
        }
    }

    fn url(&self) -> String {
        format!("{}/premium-data?token=secret-query#frag", self.server.uri())
    }

    fn receipts(&self) -> Vec<Receipt> {
        self.client.ledger().receipts().unwrap()
    }

    async fn requests(&self) -> usize {
        self.server.received_requests().await.unwrap().len()
    }

    fn errors(&self) -> Vec<String> {
        self.mock.errors.lock().unwrap().clone()
    }
}

fn evm_payer() -> String {
    PrivateKeySigner::from_str(ANVIL_0)
        .unwrap()
        .address()
        .to_checksum(None)
}

fn plug402_error(e: reqwest_middleware::Error) -> Error {
    match e {
        reqwest_middleware::Error::Middleware(e) => e.downcast::<Error>().expect("a plug402 error"),
        other => panic!("not a plug402 error: {other}"),
    }
}

fn assert_minimal(receipt: &Receipt, harness: &Harness) {
    let json = serde_json::to_string(receipt).unwrap();
    assert_eq!(receipt.origin, harness.server.uri(), "origin only");
    for leak in [
        "premium-data",
        "secret-query",
        "token=",
        "frag",
        "PAYMENT",
        "signature",
        "authorization",
    ] {
        assert!(!json.contains(leak), "receipt leaks {leak:?}: {json}");
    }
}

// ---------------------------------------------------------------- tests

#[tokio::test]
async fn v2_evm_paid_retry() {
    let h = Harness::start(
        2,
        vec![evm_entry("10000")],
        Behavior::Settle,
        evm_payer(),
        |b| b,
    )
    .await;
    let response = h.http.get(h.url()).send().await.unwrap();
    assert_eq!(response.status(), 200, "{:?}", h.errors());
    let receipt = response
        .extensions()
        .get::<Receipt>()
        .cloned()
        .expect("receipt in extensions");
    assert_eq!(response.text().await.unwrap(), "premium content");
    assert_eq!(h.requests().await, 2);
    assert_eq!(h.mock.paid.load(Ordering::SeqCst), 1);
    assert_eq!(h.evm_calls.load(Ordering::SeqCst), 1);
    assert_eq!(h.sol_calls.load(Ordering::SeqCst), 0);

    assert_eq!(receipt.status, ReceiptStatus::Settled);
    assert_eq!(receipt.transaction.as_deref(), Some(EVM_TX));
    assert_eq!(receipt.decision, ReceiptDecision::Allow);
    assert_eq!(receipt.approved_by, ApprovedBy::Policy);
    assert_eq!(receipt.network, "eip155:84532");
    assert_eq!(receipt.amount, "10000");
    assert_eq!(receipt.x402_version, 2);
    assert_eq!(receipt.policy_hash, Some(policy().policy_hash().unwrap()));
    assert_eq!(receipt.rule.as_deref(), Some("limits[0]"));
    assert_minimal(&receipt, &h);
    assert_eq!(h.receipts(), vec![receipt]);
}

#[tokio::test]
async fn v1_evm_paid_retry() {
    let h = Harness::start(
        1,
        vec![evm_entry_v1("10000")],
        Behavior::Settle,
        evm_payer(),
        |b| b,
    )
    .await;
    let response = h.http.get(h.url()).send().await.unwrap();
    assert_eq!(response.status(), 200, "{:?}", h.errors());
    let receipt = response.extensions().get::<Receipt>().cloned().unwrap();
    assert_eq!(receipt.status, ReceiptStatus::Settled);
    assert_eq!(
        receipt.network, "eip155:84532",
        "v1 names are stored as CAIP-2"
    );
    assert_eq!(receipt.x402_version, 1);
    assert_eq!(receipt.transaction.as_deref(), Some(EVM_TX));
    assert_minimal(&receipt, &h);
}

#[tokio::test]
async fn v2_svm_paid_retry() {
    let payer = sol_key(1).pubkey().to_string();
    let h = Harness::start(
        2,
        vec![svm_entry("150000", DEVNET)],
        Behavior::Settle,
        payer,
        |b| b,
    )
    .await;
    let response = h.http.get(h.url()).send().await.unwrap();
    assert_eq!(response.status(), 200, "{:?}", h.errors());
    let receipt = response.extensions().get::<Receipt>().cloned().unwrap();
    assert_eq!(receipt.status, ReceiptStatus::Settled);
    assert_eq!(receipt.transaction.as_deref(), Some(SOL_TX));
    assert_eq!(receipt.network, DEVNET);
    assert_eq!(receipt.rule.as_deref(), Some("limits[1]"));
    assert_eq!(h.sol_calls.load(Ordering::SeqCst), 1);
    assert_eq!(h.evm_calls.load(Ordering::SeqCst), 0);
    assert_minimal(&receipt, &h);
}

#[tokio::test]
async fn v1_svm_paid_retry() {
    let payer = sol_key(1).pubkey().to_string();
    let h = Harness::start(
        1,
        vec![svm_entry("150000", "solana-devnet")],
        Behavior::Settle,
        payer,
        |b| b,
    )
    .await;
    let response = h.http.get(h.url()).send().await.unwrap();
    assert_eq!(response.status(), 200, "{:?}", h.errors());
    let receipt = response.extensions().get::<Receipt>().cloned().unwrap();
    assert_eq!(receipt.status, ReceiptStatus::Settled);
    assert_eq!(receipt.network, DEVNET);
    assert_eq!(receipt.x402_version, 1);
}

#[tokio::test]
async fn picks_the_first_allowed_entry_across_chains() {
    // The EVM entry is over the per-request limit; the Solana one is paid.
    let payer = sol_key(1).pubkey().to_string();
    let h = Harness::start(
        2,
        vec![evm_entry("100001"), svm_entry("1000", DEVNET)],
        Behavior::Settle,
        payer,
        |b| b,
    )
    .await;
    let response = h.http.get(h.url()).send().await.unwrap();
    assert_eq!(response.status(), 200, "{:?}", h.errors());
    assert_eq!(h.evm_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.sol_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn second_402_is_an_error_and_not_paid_again() {
    let h = Harness::start(
        2,
        vec![evm_entry("10000")],
        Behavior::RequireAgain,
        evm_payer(),
        |b| b,
    )
    .await;
    let err = plug402_error(h.http.get(h.url()).send().await.unwrap_err());
    match err {
        Error::PaymentRejected { status, settle } => {
            assert_eq!(status, 402);
            assert_eq!(
                settle.unwrap().error_reason.as_deref(),
                Some("insufficient_funds")
            );
        }
        other => panic!("expected PaymentRejected, got {other}"),
    }
    assert_eq!(h.requests().await, 2, "retried exactly once");
    assert_eq!(h.evm_calls.load(Ordering::SeqCst), 1, "signed exactly once");
    let receipts = h.receipts();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].status, ReceiptStatus::Failed);
}

#[tokio::test]
async fn failed_settlement_fails_the_receipt() {
    let h = Harness::start(
        2,
        vec![evm_entry("10000")],
        Behavior::SettleFails,
        evm_payer(),
        |b| b,
    )
    .await;
    let response = h.http.get(h.url()).send().await.unwrap();
    assert_eq!(response.status(), 200);
    let receipt = response.extensions().get::<Receipt>().cloned().unwrap();
    assert_eq!(receipt.status, ReceiptStatus::Failed);
    assert_eq!(receipt.transaction, None);
}

#[tokio::test]
async fn denial_never_calls_the_signer() {
    let h = Harness::start(
        2,
        vec![evm_entry("100001"), svm_entry("200001", DEVNET)],
        Behavior::Settle,
        evm_payer(),
        |b| b,
    )
    .await;
    let err = plug402_error(h.http.get(h.url()).send().await.unwrap_err());
    let Error::Denied(denied) = err else {
        panic!("expected PaymentDenied, got {err}");
    };
    let reasons: Vec<(usize, Reason)> =
        denied.entries.iter().map(|e| (e.index, e.reason)).collect();
    assert_eq!(
        reasons,
        vec![(0, Reason::OverPerRequest), (1, Reason::OverPerRequest)]
    );
    assert_eq!(h.evm_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.sol_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.requests().await, 1, "no paid request was sent");
    assert!(h.receipts().is_empty());
}

#[tokio::test]
async fn entries_without_a_signer_are_unsupported() {
    // A policy that allows the network, but no Solana signer is configured.
    let h = Harness::start(
        2,
        vec![svm_entry("1000", DEVNET)],
        Behavior::Settle,
        String::new(),
        |_| X402Client::builder(policy()).evm(PrivateKeySigner::from_str(ANVIL_0).unwrap()),
    )
    .await;
    let err = plug402_error(h.http.get(h.url()).send().await.unwrap_err());
    let Error::Denied(denied) = err else {
        panic!("expected PaymentDenied, got {err}");
    };
    assert_eq!(denied.entries[0].reason, Reason::Unsupported);
}

#[tokio::test]
async fn ask_calls_the_approval_callback() {
    let asked: Arc<Mutex<Vec<ApprovalRequest>>> = Arc::default();
    let seen = asked.clone();
    let h = Harness::start(
        2,
        vec![evm_entry("60000")],
        Behavior::Settle,
        evm_payer(),
        move |b| {
            b.approver(move |req: &ApprovalRequest| {
                seen.lock().unwrap().push(req.clone());
                true
            })
        },
    )
    .await;
    let response = h.http.get(h.url()).send().await.unwrap();
    assert_eq!(response.status(), 200, "{:?}", h.errors());
    let receipt = response.extensions().get::<Receipt>().cloned().unwrap();
    assert_eq!(receipt.decision, ReceiptDecision::Ask);
    assert_eq!(receipt.approved_by, ApprovedBy::Human);
    assert_eq!(receipt.policy_hash, Some(policy().policy_hash().unwrap()));
    assert_eq!(receipt.rule.as_deref(), Some("limits[0]"));
    let asked = asked.lock().unwrap().clone();
    assert_eq!(
        asked,
        vec![ApprovalRequest {
            network: "eip155:84532".into(),
            asset: BASE_SEPOLIA_USDC.into(),
            amount: "60000".into(),
            pay_to: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C".into(),
            scheme: "exact".into(),
            origin: h.server.uri(),
        }]
    );
}

#[tokio::test]
async fn ask_rejected_is_denied_and_unsigned() {
    let h = Harness::start(
        2,
        vec![evm_entry("60000")],
        Behavior::Settle,
        evm_payer(),
        |b| b.approver(|_: &ApprovalRequest| false),
    )
    .await;
    let err = plug402_error(h.http.get(h.url()).send().await.unwrap_err());
    let Error::Denied(denied) = err else {
        panic!("expected PaymentDenied, got {err}");
    };
    assert_eq!(denied.entries[0].reason, Reason::NeedsApproval);
    assert_eq!(h.evm_calls.load(Ordering::SeqCst), 0);
    assert_eq!(h.requests().await, 1);
}

#[tokio::test]
async fn daily_budget_holds_across_requests() {
    let tight = Policy::from_value(json!({
        "version": 1, "networks": ["eip155:84532"],
        "limits": [{"network": "eip155:*", "asset": BASE_SEPOLIA_USDC, "maxPerRequest": "10000", "maxPerDay": "25000"}]
    }))
    .unwrap();
    let h = Harness::start(
        2,
        vec![evm_entry("10000")],
        Behavior::Settle,
        evm_payer(),
        move |_| X402Client::builder(tight).evm(PrivateKeySigner::from_str(ANVIL_0).unwrap()),
    )
    .await;
    for _ in 0..2 {
        assert_eq!(h.http.get(h.url()).send().await.unwrap().status(), 200);
    }
    let err = plug402_error(h.http.get(h.url()).send().await.unwrap_err());
    let Error::Denied(denied) = err else {
        panic!("expected PaymentDenied, got {err}");
    };
    assert_eq!(denied.entries[0].reason, Reason::OverDaily);
    assert_eq!(h.receipts().len(), 2);
}

#[tokio::test]
async fn rate_limit_holds_across_requests() {
    let limited = Policy::from_value(json!({
        "version": 1, "networks": ["eip155:84532"],
        "limits": [{"network": "*", "asset": "*", "maxPerRequest": "10000"}],
        "maxPaymentsPerMinute": 2
    }))
    .unwrap();
    let h = Harness::start(
        2,
        vec![evm_entry("10")],
        Behavior::Settle,
        evm_payer(),
        move |_| X402Client::builder(limited).evm(PrivateKeySigner::from_str(ANVIL_0).unwrap()),
    )
    .await;
    for _ in 0..2 {
        assert_eq!(h.http.get(h.url()).send().await.unwrap().status(), 200);
    }
    let err = plug402_error(h.http.get(h.url()).send().await.unwrap_err());
    let Error::Denied(denied) = err else {
        panic!("expected PaymentDenied, got {err}");
    };
    assert_eq!(denied.entries[0].reason, Reason::RateLimited);
}

#[tokio::test]
async fn concurrent_requests_cannot_overspend() {
    let tight = Policy::from_value(json!({
        "version": 1, "networks": ["eip155:84532"],
        "limits": [{"network": "eip155:84532", "asset": "*", "maxPerRequest": "10000", "maxPerDay": "30000"}]
    }))
    .unwrap();
    let h = Harness::start(
        2,
        vec![evm_entry("10000")],
        Behavior::Settle,
        evm_payer(),
        move |_| X402Client::builder(tight).evm(PrivateKeySigner::from_str(ANVIL_0).unwrap()),
    )
    .await;
    let url = h.url();
    let results = futures_join_all((0..8).map(|_| h.http.get(&url).send())).await;
    let ok = results
        .iter()
        .filter(|r| r.as_ref().map(|r| r.status() == 200).unwrap_or(false))
        .count();
    assert_eq!(ok, 3, "the daily budget allows exactly three payments");
    assert_eq!(h.receipts().len(), 3);
}

/// A tiny join_all so the tests need no extra crate.
async fn futures_join_all<F: std::future::Future>(
    futures: impl Iterator<Item = F>,
) -> Vec<F::Output> {
    let handles: Vec<_> = futures.collect();
    let mut out = Vec::with_capacity(handles.len());
    let mut pinned: Vec<std::pin::Pin<Box<F>>> = handles.into_iter().map(Box::pin).collect();
    // Poll all of them concurrently.
    let mut done: Vec<Option<F::Output>> = (0..pinned.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (i, f) in pinned.iter_mut().enumerate() {
            if done[i].is_none() {
                match f.as_mut().poll(cx) {
                    std::task::Poll::Ready(v) => done[i] = Some(v),
                    std::task::Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            std::task::Poll::Pending
        } else {
            std::task::Poll::Ready(())
        }
    })
    .await;
    for d in done {
        out.push(d.unwrap());
    }
    out
}

#[tokio::test]
async fn jsonl_ledger_with_the_middleware() {
    let path =
        std::env::temp_dir().join(format!("plug402-mw-{}.receipts.jsonl", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let p = path.clone();
    let h = Harness::start(
        2,
        vec![evm_entry("10000")],
        Behavior::Settle,
        evm_payer(),
        move |b| b.ledger(JsonlLedger::open(&p).unwrap()),
    )
    .await;
    assert_eq!(h.http.get(h.url()).send().await.unwrap().status(), 200);
    let text = std::fs::read_to_string(&path).unwrap();
    let lines: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2, "pending, then settled");
    assert_eq!(lines[0]["status"], "pending");
    assert_eq!(lines[1]["status"], "settled");
    assert_eq!(lines[0]["id"], lines[1]["id"]);
    for leak in ["premium-data", "secret-query", "token="] {
        assert!(!text.contains(leak), "ledger leaks {leak:?}");
    }
    // The budget survives a restart.
    let reopened = JsonlLedger::open(&path).unwrap();
    assert_eq!(
        reopened.receipts().unwrap()[0].status,
        ReceiptStatus::Settled
    );
    std::fs::remove_file(&path).unwrap();
}

#[tokio::test]
async fn a_402_without_a_challenge_passes_through() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(402).set_body_string("pay me somehow"))
        .mount(&server)
        .await;
    let client = X402Client::builder(policy())
        .ledger(MemoryLedger::new())
        .build();
    let http = ClientBuilder::new(reqwest::Client::new())
        .with(X402Middleware::new(client))
        .build();
    let url = format!("{}/x", server.uri());
    let response = http.get(&url).send().await.unwrap();
    assert_eq!(response.status(), 402);
    assert_eq!(response.url().as_str(), url);
    assert_eq!(response.text().await.unwrap(), "pay me somehow");
}

#[tokio::test]
async fn settle_response_decodes() {
    let s = SettleResponse {
        success: true,
        transaction: EVM_TX.into(),
        network: "eip155:84532".into(),
        ..Default::default()
    };
    let back: SettleResponse = decode_header(&encode_header(&s).unwrap()).unwrap();
    assert_eq!(back, s);
}
