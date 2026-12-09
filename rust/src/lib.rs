//! # plug402
//!
//! The client (paying) side of [x402](https://github.com/x402-foundation/x402) for
//! the Rust SDKs you already use. When an HTTP request comes back
//! `402 Payment Required`, plug402 reads the payment requirements, checks them
//! against your **spend policy**, signs with your existing signer, retries the
//! request once with the payment attached, and writes a **receipt**.
//!
//! * x402 **v2** and **v1**, scheme `exact`.
//! * EVM (`eip155:*`): EIP-3009 `transferWithAuthorization` signed with any
//!   `alloy_signer::Signer` (feature `alloy`).
//! * Solana (`solana:*`): a partially signed versioned transaction that the
//!   facilitator completes as fee payer, signed with any `solana_signer::Signer`
//!   (feature `solana`; `solana-rpc` adds a built-in JSON-RPC data source).
//! * `X402Middleware` for `reqwest-middleware` (feature `reqwest`).
//!
//! The core (types, policy, ledgers, [`X402Client`]) has no chain or HTTP
//! dependencies.
//!
//! **Default deny:** a payment that no policy limit covers is refused, and nothing
//! is signed before the policy allows it.
#![cfg_attr(docsrs, feature(doc_cfg))]
#![warn(missing_docs)]

pub mod amount;
pub mod approval;
pub mod client;
pub mod error;
pub mod jcs;
pub mod ledger;
pub mod network;
pub mod policy;
pub mod scheme;
pub mod types;

#[cfg(feature = "alloy")]
#[cfg_attr(docsrs, doc(cfg(feature = "alloy")))]
pub mod evm;

#[cfg(feature = "solana")]
#[cfg_attr(docsrs, doc(cfg(feature = "solana")))]
pub mod svm;

#[cfg(feature = "reqwest")]
mod middleware;

#[cfg(feature = "reqwest")]
#[cfg_attr(docsrs, doc(cfg(feature = "reqwest")))]
pub use middleware::X402Middleware;

pub use amount::Amount;
pub use approval::{ApprovalRequest, Approver, BoxFuture};
pub use client::{
    encode_payment, Challenge, Outcome, PreparedPayment, X402Client, X402ClientBuilder,
};
pub use error::{DeniedEntry, Error, PaymentDenied};
pub use ledger::{
    ApprovedBy, JsonlLedger, Ledger, MemoryLedger, Receipt, ReceiptDecision, ReceiptStatus,
};
pub use policy::{Decision, Policy, PolicyError, Reason, Verdict};
pub use scheme::SchemeClient;
pub use types::{
    PaymentPayload, PaymentPayloadV1, PaymentRequired, PaymentRequiredV1, PaymentRequirements,
    SettleResponse,
};
