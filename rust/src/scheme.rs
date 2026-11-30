//! The interface between the client and a chain-specific signer.

use serde_json::Value;

use crate::approval::BoxFuture;
use crate::types::PaymentRequirements;

/// Payment flows a client recognises (x402 v2 §6.1). A client must not build a
/// payment for any other flow.
pub const KNOWN_PAYMENT_FLOWS: [&str; 3] = ["authorization", "upfront", "escrow"];

/// Whether `extra.paymentFlow` is absent or one the client recognises.
pub fn payment_flow_recognized(r: &PaymentRequirements) -> bool {
    match r.extra.get("paymentFlow") {
        None | Some(Value::Null) => true,
        Some(Value::String(flow)) => KNOWN_PAYMENT_FLOWS.contains(&flow.as_str()),
        Some(_) => false,
    }
}

/// Whether `extra.assetTransferMethod` is absent or `eip3009`, the only transfer
/// method in plug402 v0.1 (Permit2 and ERC-7710 are not).
pub fn transfer_method_supported(r: &PaymentRequirements) -> bool {
    match r.extra.get("assetTransferMethod") {
        None | Some(Value::Null) => true,
        Some(Value::String(method)) => method == "eip3009",
        Some(_) => false,
    }
}

/// Builds the scheme-specific `payload` of a payment.
///
/// Implemented by [`ExactEvm`](crate::evm::ExactEvm) (feature `alloy`) and
/// [`ExactSvm`](crate::svm::ExactSvm) (feature `solana`). Called only after the
/// spend policy allowed the payment.
pub trait SchemeClient: Send + Sync {
    /// Whether this client can pay `requirements` at all (scheme, chain family,
    /// transfer method, payment flow). Must not sign or do I/O.
    fn supports(&self, requirements: &PaymentRequirements) -> bool;

    /// Builds and signs the `payload` object for `requirements`.
    fn create_payload<'a>(
        &'a self,
        requirements: &'a PaymentRequirements,
    ) -> BoxFuture<'a, Result<Value, String>>;
}
