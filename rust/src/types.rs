//! x402 wire types (v2 and v1) and the base64 header codec.
//!
//! Shapes follow the official x402 specification: `specs/x402-specification-v2.md`
//! §5, `specs/transports-v2/http.md` and `specs/transports-v1/http.md`.
//!
//! Server-provided objects that the client echoes back (`resource`, the chosen
//! `accepts` entry, `extensions`) are kept as raw JSON so they are returned
//! exactly as received.

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::amount::Amount;
use crate::network;

/// v2 response header carrying the base64 `PaymentRequired`.
pub const PAYMENT_REQUIRED_HEADER: &str = "PAYMENT-REQUIRED";
/// v2 request header carrying the base64 `PaymentPayload`.
pub const PAYMENT_SIGNATURE_HEADER: &str = "PAYMENT-SIGNATURE";
/// v2 response header carrying the base64 `SettleResponse`.
pub const PAYMENT_RESPONSE_HEADER: &str = "PAYMENT-RESPONSE";
/// v1 request header carrying the base64 payment payload.
pub const X_PAYMENT_HEADER: &str = "X-PAYMENT";
/// v1 response header carrying the base64 settlement response.
pub const X_PAYMENT_RESPONSE_HEADER: &str = "X-PAYMENT-RESPONSE";

/// `ResourceInfo` (v2 §5.1.2). Unknown fields are preserved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ResourceInfo {
    /// URL of the protected resource.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Human-readable description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// MIME type of the expected response.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    /// Any other fields (`serviceName`, `tags`, `iconUrl`, ...), kept verbatim.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

/// `PaymentRequired` (v2 §5.1), carried base64-encoded in `PAYMENT-REQUIRED`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequired {
    /// Protocol version (2).
    pub x402_version: u32,
    /// Why payment is required.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The protected resource.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<ResourceInfo>,
    /// Acceptable payment methods, raw. Parse one with [`PaymentRequirements::from_entry`].
    pub accepts: Vec<Value>,
    /// Protocol extensions the server declares; echoed in the payment payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Map<String, Value>>,
}

/// v1 `PaymentRequirementsResponse`, carried as the JSON body of a `402`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequiredV1 {
    /// Protocol version (1).
    pub x402_version: u32,
    /// Why payment is required.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Acceptable payment methods (v1 field names), raw.
    #[serde(default)]
    pub accepts: Vec<Value>,
}

/// v1 `PaymentRequirements` (v1 transport spec), for typed access to a raw entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequirementsV1 {
    /// Payment scheme (`exact`).
    pub scheme: String,
    /// v1 network name (`base-sepolia`, `solana-devnet`, ...).
    pub network: String,
    /// Amount in atomic units.
    pub max_amount_required: String,
    /// Token contract / mint.
    pub asset: String,
    /// Recipient.
    pub pay_to: String,
    /// Resource URL.
    #[serde(default)]
    pub resource: Option<String>,
    /// Description.
    #[serde(default)]
    pub description: Option<String>,
    /// MIME type.
    #[serde(default)]
    pub mime_type: Option<String>,
    /// Output schema.
    #[serde(default)]
    pub output_schema: Option<Value>,
    /// Maximum time for payment completion.
    #[serde(default)]
    pub max_timeout_seconds: Option<u64>,
    /// Scheme-specific data.
    #[serde(default)]
    pub extra: Option<Map<String, Value>>,
}

/// `PaymentPayload` (v2 §5.2), sent base64-encoded in `PAYMENT-SIGNATURE`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentPayload {
    /// Protocol version (2).
    pub x402_version: u32,
    /// The resource, echoed from `PaymentRequired.resource`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<ResourceInfo>,
    /// The chosen `accepts` entry, echoed exactly as received.
    pub accepted: Value,
    /// Scheme-specific payment data.
    pub payload: Value,
    /// Extensions, echoed from `PaymentRequired.extensions`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Map<String, Value>>,
}

/// v1 payment payload, sent base64-encoded in `X-PAYMENT`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentPayloadV1 {
    /// Protocol version (1).
    pub x402_version: u32,
    /// Payment scheme.
    pub scheme: String,
    /// v1 network name, as the server sent it.
    pub network: String,
    /// Scheme-specific payment data.
    pub payload: Value,
}

/// `SettleResponse` (v2 §5.3), carried base64-encoded in `PAYMENT-RESPONSE`
/// (`X-PAYMENT-RESPONSE` in v1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SettleResponse {
    /// Whether settlement succeeded.
    pub success: bool,
    /// Error code when settlement failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_reason: Option<String>,
    /// Human-readable explanation of `error_reason`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// Payer address.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payer: Option<String>,
    /// Transaction hash or signature (empty when none was broadcast).
    #[serde(default)]
    pub transaction: String,
    /// Network (CAIP-2 in v2, a name in v1).
    #[serde(default)]
    pub network: String,
    /// Amount actually settled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amount: Option<String>,
    /// Extensions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Map<String, Value>>,
}

/// Error from the base64 header codec.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodecError(pub String);

impl std::fmt::Display for CodecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "invalid x402 header: {}", self.0)
    }
}

impl std::error::Error for CodecError {}

/// Encodes a value as base64 (standard alphabet, padded) of its JSON.
pub fn encode_header<T: Serialize>(value: &T) -> Result<String, CodecError> {
    let json = serde_json::to_vec(value).map_err(|e| CodecError(e.to_string()))?;
    Ok(STANDARD.encode(json))
}

/// Decodes a base64 header into a JSON object of type `T`.
///
/// Surrounding whitespace is ignored; the value must decode to a JSON object.
pub fn decode_header<T: DeserializeOwned>(value: &str) -> Result<T, CodecError> {
    let bytes = STANDARD
        .decode(value.trim())
        .map_err(|e| CodecError(format!("base64: {e}")))?;
    let json: Value =
        serde_json::from_slice(&bytes).map_err(|e| CodecError(format!("json: {e}")))?;
    if !json.is_object() {
        return Err(CodecError("header must decode to a JSON object".into()));
    }
    serde_json::from_value(json).map_err(|e| CodecError(format!("shape: {e}")))
}

/// Why an `accepts` entry could not be read (spec §3.1, step 0).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidRequirement(pub &'static str);

impl std::fmt::Display for InvalidRequirement {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "invalid payment requirement: {}", self.0)
    }
}

impl std::error::Error for InvalidRequirement {}

/// One `accepts` entry, normalised to v2 field names.
///
/// For v1 entries, `maxAmountRequired` becomes [`amount`](Self::amount) and the
/// network name is mapped to its CAIP-2 id ([`wire_network`](Self::wire_network)
/// keeps the name as sent).
#[derive(Debug, Clone, PartialEq)]
pub struct PaymentRequirements {
    /// Protocol version of the challenge this entry came from (1 or 2).
    pub x402_version: u32,
    /// Payment scheme (`exact`).
    pub scheme: String,
    /// CAIP-2 network id. For an unknown v1 name, the name itself.
    pub network: String,
    /// The network exactly as the server sent it.
    pub wire_network: String,
    /// Amount in atomic units (`amount` in v2, `maxAmountRequired` in v1).
    pub amount: Amount,
    /// Token contract address or mint.
    pub asset: String,
    /// Recipient.
    pub pay_to: String,
    /// Maximum time allowed for payment completion (a positive integer).
    pub max_timeout_seconds: u64,
    /// Scheme-specific data (empty when absent).
    pub extra: Map<String, Value>,
}

impl PaymentRequirements {
    /// Reads one raw `accepts` entry of a challenge with protocol version `x402_version`.
    ///
    /// Fails (spec §3.1 step 0) when `scheme`, `network`, `asset` or `payTo` is
    /// missing or not a non-empty string, `maxTimeoutSeconds` is not a positive
    /// integer, or the amount is not a canonical amount string.
    pub fn from_entry(entry: &Value, x402_version: u32) -> Result<Self, InvalidRequirement> {
        let obj = entry
            .as_object()
            .ok_or(InvalidRequirement("entry is not an object"))?;
        let text = |key: &'static str| -> Result<String, InvalidRequirement> {
            match obj.get(key) {
                Some(Value::String(s)) if !s.is_empty() => Ok(s.clone()),
                _ => Err(InvalidRequirement(key)),
            }
        };
        let scheme = text("scheme")?;
        let wire_network = text("network")?;
        let asset = text("asset")?;
        let pay_to = text("payTo")?;
        let amount_key = if x402_version == 1 {
            "maxAmountRequired"
        } else {
            "amount"
        };
        let amount = match obj.get(amount_key) {
            Some(Value::String(s)) => Amount::parse(s).ok_or(InvalidRequirement(amount_key))?,
            _ => return Err(InvalidRequirement(amount_key)),
        };
        let network = if x402_version == 1 {
            network::v1_to_caip2(&wire_network)
                .map(str::to_owned)
                .unwrap_or_else(|| wire_network.clone())
        } else {
            wire_network.clone()
        };
        let max_timeout_seconds = obj
            .get("maxTimeoutSeconds")
            .and_then(Value::as_u64)
            .filter(|t| *t > 0)
            .ok_or(InvalidRequirement("maxTimeoutSeconds"))?;
        let extra = match obj.get("extra") {
            Some(Value::Object(m)) => m.clone(),
            _ => Map::new(),
        };
        Ok(PaymentRequirements {
            x402_version,
            scheme,
            network,
            wire_network,
            amount,
            asset,
            pay_to,
            max_timeout_seconds,
            extra,
        })
    }

    /// Whether the network is usable: always for v2, and for v1 only one of the
    /// four names in spec §2.
    pub fn network_known(&self) -> bool {
        self.x402_version != 1 || network::v1_to_caip2(&self.wire_network).is_some()
    }

    /// A string field of `extra`.
    pub fn extra_str(&self, key: &str) -> Option<&str> {
        self.extra.get(key).and_then(Value::as_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn spec_example_header_roundtrip() {
        // The PAYMENT-REQUIRED example from specs/transports-v2/http.md.
        let header = "eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJQQVlNRU5ULVNJR05BVFVSRSBoZWFkZXIgaXMgcmVxdWlyZWQiLCJyZXNvdXJjZSI6eyJ1cmwiOiJodHRwczovL2FwaS5leGFtcGxlLmNvbS9wcmVtaXVtLWRhdGEiLCJkZXNjcmlwdGlvbiI6IkFjY2VzcyB0byBwcmVtaXVtIG1hcmtldCBkYXRhIiwibWltZVR5cGUiOiJhcHBsaWNhdGlvbi9qc29uIn0sImFjY2VwdHMiOlt7InNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzMiIsImFtb3VudCI6IjEwMDAwIiwiYXNzZXQiOiIweDAzNkNiRDUzODQyYzU0MjY2MzRlNzkyOTU0MWVDMjMxOGYzZENGN2UiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsIm1heFRpbWVvdXRTZWNvbmRzIjo2MCwiZXh0cmEiOnsibmFtZSI6IlVTREMiLCJ2ZXJzaW9uIjoiMiJ9fV19";
        let pr: PaymentRequired = decode_header(header).unwrap();
        assert_eq!(pr.x402_version, 2);
        assert_eq!(
            pr.resource.as_ref().unwrap().url.as_deref(),
            Some("https://api.example.com/premium-data")
        );
        let req = PaymentRequirements::from_entry(&pr.accepts[0], 2).unwrap();
        assert_eq!(req.amount.as_str(), "10000");
        assert_eq!(req.max_timeout_seconds, 60);
        assert_eq!(req.extra_str("name"), Some("USDC"));
        let again: PaymentRequired = decode_header(&encode_header(&pr).unwrap()).unwrap();
        assert_eq!(again, pr);
    }

    #[test]
    fn settle_response_example() {
        // The PAYMENT-RESPONSE failure example from specs/transports-v2/http.md.
        let header = "eyJzdWNjZXNzIjpmYWxzZSwiZXJyb3JSZWFzb24iOiJpbnN1ZmZpY2llbnRfZnVuZHMiLCJ0cmFuc2FjdGlvbiI6IiIsIm5ldHdvcmsiOiJlaXAxNTU6ODQ1MzIiLCJwYXllciI6IjB4ODU3YjA2NTE5RTkxZTNBNTQ1Mzg3OTFiRGJiMEUyMjM3M2UzNmI2NiJ9";
        let s: SettleResponse = decode_header(header).unwrap();
        assert!(!s.success);
        assert_eq!(s.error_reason.as_deref(), Some("insufficient_funds"));
        assert_eq!(s.transaction, "");
    }

    #[test]
    fn decode_rejects_non_objects() {
        let arr = STANDARD.encode("[1,2]");
        assert!(decode_header::<Value>(&arr).is_err());
        assert!(decode_header::<Value>("not base64!").is_err());
    }

    #[test]
    fn v1_entry_maps_names() {
        let e = json!({"scheme":"exact","network":"base-sepolia","maxAmountRequired":"5","asset":"0xA","payTo":"0xB","maxTimeoutSeconds":60});
        let r = PaymentRequirements::from_entry(&e, 1).unwrap();
        assert_eq!(r.network, "eip155:84532");
        assert_eq!(r.wire_network, "base-sepolia");
        assert!(r.network_known());
        let e = json!({"scheme":"exact","network":"polygon-amoy","maxAmountRequired":"5","asset":"0xA","payTo":"0xB","maxTimeoutSeconds":60});
        assert!(!PaymentRequirements::from_entry(&e, 1)
            .unwrap()
            .network_known());
    }

    #[test]
    fn step_zero() {
        let base = json!({"scheme":"exact","network":"eip155:1","amount":"5","asset":"0xA","payTo":"0xB","maxTimeoutSeconds":60});
        assert!(PaymentRequirements::from_entry(&base, 2).is_ok());
        for key in [
            "scheme",
            "network",
            "asset",
            "payTo",
            "amount",
            "maxTimeoutSeconds",
        ] {
            let mut e = base.clone();
            e.as_object_mut().unwrap().remove(key);
            assert!(PaymentRequirements::from_entry(&e, 2).is_err(), "{key}");
            // Empty or wrongly typed counts as missing.
            e[key] = json!("");
            assert!(
                PaymentRequirements::from_entry(&e, 2).is_err(),
                "{key} empty"
            );
        }
        let invalid = [
            ("amount", json!(5)),
            ("amount", json!("05")),
            ("maxTimeoutSeconds", json!(0)),
            ("maxTimeoutSeconds", json!(-1)),
            ("maxTimeoutSeconds", json!(1.5)),
            ("maxTimeoutSeconds", json!("60")),
            ("payTo", json!(7)),
        ];
        for (key, value) in invalid {
            let mut e = base.clone();
            e[key] = value.clone();
            assert!(
                PaymentRequirements::from_entry(&e, 2).is_err(),
                "{key}={value}"
            );
        }
    }
}
