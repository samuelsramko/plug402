//! EVM `exact` payments: EIP-3009 `transferWithAuthorization`, signed as EIP-712
//! typed data (x402 `specs/schemes/exact/scheme_exact_evm.md`, asset transfer
//! method `eip3009`).
//!
//! Works with any [`alloy_signer::Signer`]: `PrivateKeySigner`, a Ledger or
//! Trezor, AWS KMS, GCP KMS, Turnkey, and so on. The signer is asked to sign the
//! typed data (`sign_typed_data`), so hardware wallets can show the transfer.

use std::borrow::Cow;
use std::str::FromStr;
use std::time::{SystemTime, UNIX_EPOCH};

use alloy_primitives::{Address, B256, U256};
use alloy_signer::Signer;
use alloy_sol_types::Eip712Domain;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::approval::BoxFuture;
use crate::network;
use crate::scheme::{payment_flow_recognized, SchemeClient};
use crate::types::PaymentRequirements;

#[allow(missing_docs)]
mod sol_types {
    alloy_sol_types::sol! {
        /// The EIP-3009 authorization a client signs.
        #[derive(Debug, PartialEq, Eq)]
        struct TransferWithAuthorization {
            address from;
            address to;
            uint256 value;
            uint256 validAfter;
            uint256 validBefore;
            bytes32 nonce;
        }
    }
}

pub use sol_types::TransferWithAuthorization;

/// The `payload` of an EVM `exact` payment (EIP-3009).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExactEvmPayload {
    /// The 65-byte signature, `0x`-hex (`r ‖ s ‖ v`, `v` in {27, 28}).
    pub signature: String,
    /// The signed authorization.
    pub authorization: Authorization,
}

/// EIP-3009 authorization parameters, as strings (x402 v2 §5.2.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Authorization {
    /// Payer (checksummed).
    pub from: String,
    /// Recipient, the requirement's `payTo` (checksummed).
    pub to: String,
    /// Amount in atomic units.
    pub value: String,
    /// Unix seconds after which the authorization is valid.
    pub valid_after: String,
    /// Unix seconds before which the authorization is valid.
    pub valid_before: String,
    /// 32-byte random nonce, `0x`-hex.
    pub nonce: String,
}

/// Pays `exact` requirements on `eip155:*` networks with an alloy signer.
pub struct ExactEvm<S> {
    signer: S,
}

impl<S> ExactEvm<S> {
    /// Wraps a signer.
    pub fn new(signer: S) -> Self {
        ExactEvm { signer }
    }

    /// The signer.
    pub fn signer(&self) -> &S {
        &self.signer
    }
}

/// Whether `extra.assetTransferMethod` is absent or `eip3009`, the only EVM
/// transfer method in plug402 v0.1.
fn eip3009(r: &PaymentRequirements) -> bool {
    match r.extra.get("assetTransferMethod") {
        None | Some(Value::Null) => true,
        Some(Value::String(m)) => m == "eip3009",
        Some(_) => false,
    }
}

impl<S> SchemeClient for ExactEvm<S>
where
    S: Signer + Send + Sync + 'static,
{
    fn supports(&self, r: &PaymentRequirements) -> bool {
        r.scheme == "exact"
            && network::evm_chain_id(&r.network).is_some()
            && eip3009(r)
            && payment_flow_recognized(r)
    }

    fn create_payload<'a>(
        &'a self,
        r: &'a PaymentRequirements,
    ) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_secs();
            let mut nonce = [0u8; 32];
            getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
            let payload = sign_authorization(&self.signer, r, now, B256::from(nonce)).await?;
            serde_json::to_value(payload).map_err(|e| e.to_string())
        })
    }
}

/// Parses an address the way viem's `getAddress` does: any case, no checksum check.
fn parse_address(field: &str, s: &str) -> Result<Address, String> {
    Address::from_str(s).map_err(|e| format!("{field} {s:?} is not an EVM address: {e}"))
}

/// The EIP-712 domain of the token (`extra.name`, `extra.version`, chain id, asset).
pub fn token_domain(r: &PaymentRequirements) -> Result<Eip712Domain, String> {
    let chain_id = network::evm_chain_id(&r.network)
        .ok_or_else(|| format!("unsupported EVM network {:?}", r.network))?;
    let name = r.extra_str("name").filter(|s| !s.is_empty());
    let version = r.extra_str("version").filter(|s| !s.is_empty());
    let (Some(name), Some(version)) = (name, version) else {
        return Err(format!(
            "EIP-712 domain parameters (name, version) are required in payment requirements for asset {}",
            r.asset
        ));
    };
    Ok(Eip712Domain::new(
        Some(Cow::Owned(name.to_owned())),
        Some(Cow::Owned(version.to_owned())),
        Some(U256::from(chain_id)),
        Some(parse_address("asset", &r.asset)?),
        None,
    ))
}

/// Builds and signs the EIP-3009 authorization for `r` at time `now` (Unix
/// seconds) with `nonce`. Deterministic given its inputs.
///
/// As in the official TypeScript SDK: `validAfter` is `0` for x402 v2 and
/// `now - 600` for v1; `validBefore` is `now + maxTimeoutSeconds`.
pub async fn sign_authorization<S>(
    signer: &S,
    r: &PaymentRequirements,
    now: u64,
    nonce: B256,
) -> Result<ExactEvmPayload, String>
where
    S: Signer + Send + Sync,
{
    let domain = token_domain(r)?;
    let to = parse_address("payTo", &r.pay_to)?;
    let value = U256::from_str_radix(r.amount.as_str(), 10)
        .map_err(|_| format!("amount {} does not fit in uint256", r.amount))?;
    let timeout = r
        .max_timeout_seconds
        .ok_or("maxTimeoutSeconds is required for an EVM payment")?;
    let valid_after = if r.x402_version == 1 {
        now.saturating_sub(600)
    } else {
        0
    };
    let valid_before = now
        .checked_add(timeout)
        .ok_or("maxTimeoutSeconds is too large")?;
    let from = signer.address();

    let message = TransferWithAuthorization {
        from,
        to,
        value,
        validAfter: U256::from(valid_after),
        validBefore: U256::from(valid_before),
        nonce,
    };
    let signature = signer
        .sign_typed_data(&message, &domain)
        .await
        .map_err(|e| format!("signer: {e}"))?;

    Ok(ExactEvmPayload {
        signature: format!("0x{}", crate::ledger::hex(&signature.as_bytes())),
        authorization: Authorization {
            from: from.to_checksum(None),
            to: to.to_checksum(None),
            value: r.amount.to_string(),
            valid_after: valid_after.to_string(),
            valid_before: valid_before.to_string(),
            nonce: format!("0x{}", crate::ledger::hex(nonce.as_slice())),
        },
    })
}

/// Recovers the payer address from an [`ExactEvmPayload`] for `r` (what a
/// facilitator checks first). Useful in tests and mock servers.
pub fn recover_payer(
    r: &PaymentRequirements,
    payload: &ExactEvmPayload,
) -> Result<Address, String> {
    use alloy_sol_types::SolStruct;
    let a = &payload.authorization;
    let num = |field: &str, s: &str| {
        U256::from_str_radix(s, 10).map_err(|_| format!("{field} is not a number"))
    };
    let message = TransferWithAuthorization {
        from: parse_address("from", &a.from)?,
        to: parse_address("to", &a.to)?,
        value: num("value", &a.value)?,
        validAfter: num("validAfter", &a.valid_after)?,
        validBefore: num("validBefore", &a.valid_before)?,
        nonce: B256::from_str(&a.nonce).map_err(|e| format!("nonce: {e}"))?,
    };
    let hash = message.eip712_signing_hash(&token_domain(r)?);
    let bytes =
        alloy_primitives::hex::decode(&payload.signature).map_err(|e| format!("signature: {e}"))?;
    let signature =
        alloy_primitives::Signature::from_raw(&bytes).map_err(|e| format!("signature: {e}"))?;
    signature
        .recover_address_from_prehash(&hash)
        .map_err(|e| format!("recover: {e}"))
}
