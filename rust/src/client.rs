//! The transport-agnostic payment engine: read a `402` challenge, apply the spend
//! policy, ask a human when needed, sign, and keep the receipt.
//!
//! [`X402Middleware`](crate::X402Middleware) drives this for reqwest; any other HTTP
//! client can call [`X402Client::prepare`] and [`X402Client::complete`] directly.

use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::approval::{ApprovalRequest, Approver};
use crate::error::{DeniedEntry, Error, PaymentDenied};
use crate::ledger::{
    format_timestamp, new_receipt_id, now_millis, state_for, ApprovedBy, Ledger, MemoryLedger,
    Receipt, ReceiptDecision, ReceiptStatus,
};
use crate::policy::{choose, Decision, EntryVerdict, Policy, PolicyError, Reason, Verdict};
use crate::scheme::SchemeClient;
use crate::types::{
    decode_header, encode_header, InvalidRequirement, PaymentPayload, PaymentPayloadV1,
    PaymentRequired, PaymentRequiredV1, PaymentRequirements, SettleResponse,
    PAYMENT_RESPONSE_HEADER, PAYMENT_SIGNATURE_HEADER, X_PAYMENT_HEADER, X_PAYMENT_RESPONSE_HEADER,
};

/// A `402 Payment Required` challenge.
#[derive(Debug, Clone, PartialEq)]
pub enum Challenge {
    /// x402 v2: the `PAYMENT-REQUIRED` header.
    V2(PaymentRequired),
    /// x402 v1: the JSON body.
    V1(PaymentRequiredV1),
}

impl Challenge {
    /// Reads a `402` response. The `PAYMENT-REQUIRED` header wins; without it, a
    /// JSON body with `x402Version: 1` is a v1 challenge.
    ///
    /// Returns `Ok(None)` when the response carries no x402 challenge at all, and an
    /// error when it carries one that cannot be read.
    pub fn from_response(
        payment_required_header: Option<&str>,
        body: &[u8],
    ) -> Result<Option<Self>, Error> {
        if let Some(header) = payment_required_header {
            let value: Value =
                decode_header(header).map_err(|e| Error::InvalidChallenge(e.to_string()))?;
            return Self::from_value(value).map(Some);
        }
        let Ok(value) = serde_json::from_slice::<Value>(body) else {
            return Ok(None);
        };
        if value.get("x402Version").and_then(Value::as_u64) == Some(1) {
            return Self::from_value(value).map(Some);
        }
        Ok(None)
    }

    /// Reads a decoded challenge object of either version.
    pub fn from_value(value: Value) -> Result<Self, Error> {
        match value.get("x402Version").and_then(Value::as_u64) {
            Some(2) => serde_json::from_value(value)
                .map(Challenge::V2)
                .map_err(|e| Error::InvalidChallenge(e.to_string())),
            Some(1) => serde_json::from_value(value)
                .map(Challenge::V1)
                .map_err(|e| Error::InvalidChallenge(e.to_string())),
            Some(v) => Err(Error::UnsupportedVersion(v as u32)),
            None => Err(Error::InvalidChallenge("missing x402Version".into())),
        }
    }

    /// The protocol version (1 or 2).
    pub fn x402_version(&self) -> u32 {
        match self {
            Challenge::V2(_) => 2,
            Challenge::V1(_) => 1,
        }
    }

    /// The raw `accepts` entries.
    pub fn accepts(&self) -> &[Value] {
        match self {
            Challenge::V2(p) => &p.accepts,
            Challenge::V1(p) => &p.accepts,
        }
    }
}

/// A signed payment, ready to attach to the retried request.
#[derive(Debug, Clone)]
pub struct PreparedPayment {
    /// Index of the paid entry in the server's `accepts`.
    pub index: usize,
    /// `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1).
    pub header_name: &'static str,
    /// The base64 payment payload.
    pub header_value: String,
    /// The receipt, already written to the ledger as `pending`.
    pub receipt: Receipt,
}

/// How the paid request ended.
#[derive(Debug, Clone, Copy)]
pub enum Outcome<'a> {
    /// A response arrived.
    Response {
        /// HTTP status.
        status: u16,
        /// The decoded `PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE`, if any.
        settle: Option<&'a SettleResponse>,
    },
    /// The request failed before any response.
    TransportError,
}

/// The settlement response of a paid request: `PAYMENT-RESPONSE`, else
/// `X-PAYMENT-RESPONSE`. A header that does not decode is ignored.
pub fn settle_response(get_header: impl Fn(&str) -> Option<String>) -> Option<SettleResponse> {
    [PAYMENT_RESPONSE_HEADER, X_PAYMENT_RESPONSE_HEADER]
        .iter()
        .find_map(|name| get_header(name))
        .and_then(|v| decode_header(&v).ok())
}

/// Reduces a URL (or anything URL-like) to its origin: scheme, host and port, with
/// the default port dropped. Paths, queries, fragments and credentials never reach a
/// receipt.
pub fn origin_of(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else {
        return "null".to_owned();
    };
    let scheme = scheme.to_ascii_lowercase();
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host_port = host_port.to_ascii_lowercase();
    let default_port = match scheme.as_str() {
        "http" | "ws" => Some(":80"),
        "https" | "wss" => Some(":443"),
        _ => None,
    };
    let host_port = match default_port {
        Some(p) => host_port.strip_suffix(p).unwrap_or(&host_port).to_owned(),
        None => host_port,
    };
    format!("{scheme}://{host_port}")
}

/// Pays `402` challenges under a spend policy. Cheap to share behind an [`Arc`].
pub struct X402Client {
    policy: Policy,
    // Computed once, when the client is built (spec §4.1); an error when the
    // policy cannot be hashed, which refuses every payment.
    policy_hash: Result<String, String>,
    ledger: Arc<dyn Ledger>,
    approver: Option<Arc<dyn Approver>>,
    schemes: Vec<Arc<dyn SchemeClient>>,
    // Serialises "read state, decide, write pending receipt" so concurrent
    // requests cannot both spend the same budget. Never held across an await.
    decide_lock: Mutex<()>,
}

/// Builds an [`X402Client`].
pub struct X402ClientBuilder {
    policy: Policy,
    ledger: Option<Arc<dyn Ledger>>,
    approver: Option<Arc<dyn Approver>>,
    schemes: Vec<Arc<dyn SchemeClient>>,
}

impl X402ClientBuilder {
    /// The receipt ledger (default: an in-memory [`MemoryLedger`]).
    pub fn ledger(mut self, ledger: impl Ledger + 'static) -> Self {
        self.ledger = Some(Arc::new(ledger));
        self
    }

    /// A shared receipt ledger, for reading receipts while the client runs.
    pub fn shared_ledger(mut self, ledger: Arc<dyn Ledger>) -> Self {
        self.ledger = Some(ledger);
        self
    }

    /// The approval callback for payments above `askAbove`. Without one, such
    /// payments are refused.
    pub fn approver(mut self, approver: impl Approver + 'static) -> Self {
        self.approver = Some(Arc::new(approver));
        self
    }

    /// Adds a signer for one chain family and scheme.
    pub fn scheme(mut self, scheme: impl SchemeClient + 'static) -> Self {
        self.schemes.push(Arc::new(scheme));
        self
    }

    /// Adds EVM `exact` payments with an alloy signer.
    #[cfg(feature = "alloy")]
    pub fn evm<S>(self, signer: S) -> Self
    where
        S: alloy_signer::Signer + Send + Sync + 'static,
    {
        self.scheme(crate::evm::ExactEvm::new(signer))
    }

    /// Adds Solana `exact` payments with a Solana signer and an RPC source.
    #[cfg(feature = "solana")]
    pub fn solana<S, R>(self, signer: S, rpc: R) -> Self
    where
        S: solana_signer::Signer + Send + Sync + 'static,
        R: crate::svm::SvmRpc + 'static,
    {
        self.scheme(crate::svm::ExactSvm::new(signer, rpc))
    }

    /// Builds the client and computes the policy hash every receipt records.
    pub fn build(self) -> X402Client {
        X402Client {
            policy_hash: self.policy.policy_hash().map_err(|e| e.0),
            policy: self.policy,
            ledger: self.ledger.unwrap_or_else(|| Arc::new(MemoryLedger::new())),
            approver: self.approver,
            schemes: self.schemes,
            decide_lock: Mutex::new(()),
        }
    }
}

enum Chosen {
    Reserved(usize, Box<Receipt>),
    NeedsApproval(usize, Vec<EntryVerdict>),
}

impl X402Client {
    /// Starts a client with a spend policy.
    pub fn builder(policy: Policy) -> X402ClientBuilder {
        X402ClientBuilder {
            policy,
            ledger: None,
            approver: None,
            schemes: Vec::new(),
        }
    }

    /// The spend policy.
    pub fn policy(&self) -> &Policy {
        &self.policy
    }

    /// The policy hash every receipt records (spec §4.1), computed when the client
    /// was built. `None` when the policy cannot be hashed (a number outside the
    /// schema); such a client refuses every payment with [`Error::InvalidPolicy`].
    pub fn policy_hash(&self) -> Option<&str> {
        self.policy_hash.as_deref().ok()
    }

    /// The receipt ledger.
    pub fn ledger(&self) -> &Arc<dyn Ledger> {
        &self.ledger
    }

    fn scheme_for(&self, r: &PaymentRequirements) -> Option<&Arc<dyn SchemeClient>> {
        self.schemes.iter().find(|s| s.supports(r))
    }

    /// Spec §3.2 steps 0 and 1 around the §3.1 policy decision.
    ///
    /// The capability check runs after the policy, only on entries it would allow
    /// or ask about: those no configured signer can pay become `unsupported`; an
    /// entry the policy denies keeps the policy's reason.
    fn verdicts(
        &self,
        origin: &str,
        parsed: &[Result<PaymentRequirements, InvalidRequirement>],
        receipts: &[Receipt],
        now_ms: i64,
    ) -> Vec<EntryVerdict> {
        let deny = Verdict::deny;
        if !self.policy.origin_allowed(origin) {
            let detail =
                format!("{origin} is plain http and not loopback; set allowHttp to pay it");
            return (0..parsed.len())
                .map(|index| EntryVerdict {
                    index,
                    verdict: deny(Reason::InsecureOrigin),
                    detail: Some(detail.clone()),
                })
                .collect();
        }
        parsed
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                let (verdict, detail) = match entry {
                    Err(e) => (deny(Reason::InvalidRequirement), Some(e.to_string())),
                    Ok(r) => {
                        let state = state_for(receipts, &r.network, &r.asset, now_ms);
                        let v = self.policy.decide(r, &state);
                        if v.reason == Reason::Unsupported {
                            (v, crate::policy::unsupported_feature(r))
                        } else if v.decision != Decision::Deny && self.scheme_for(r).is_none() {
                            let detail = format!(
                                "no configured signer pays scheme {} on {}",
                                r.scheme, r.network
                            );
                            (deny(Reason::Unsupported), Some(detail))
                        } else {
                            (v, None)
                        }
                    }
                };
                EntryVerdict {
                    index,
                    verdict,
                    detail,
                }
            })
            .collect()
    }

    /// Decides every entry of `challenge` for a resource at `resource_url` against
    /// the policy and the current ledger, without signing or recording anything (a
    /// dry run of spec §3.2).
    pub fn evaluate(
        &self,
        resource_url: &str,
        challenge: &Challenge,
    ) -> Result<Vec<EntryVerdict>, Error> {
        let parsed = parse_all(challenge);
        let receipts = self.ledger.receipts()?;
        Ok(self.verdicts(&origin_of(resource_url), &parsed, &receipts, now_millis()))
    }

    /// Handles a challenge: decides every entry, asks for approval when needed,
    /// writes a `pending` receipt and signs. Nothing is signed unless the policy
    /// (or a human, for `ask`) allowed it.
    ///
    /// `resource_url` is reduced to its origin for the receipt.
    pub async fn prepare(
        &self,
        resource_url: &str,
        challenge: &Challenge,
    ) -> Result<PreparedPayment, Error> {
        let origin = origin_of(resource_url);
        let parsed = parse_all(challenge);
        let policy_hash = self
            .policy_hash
            .clone()
            .map_err(|e| Error::InvalidPolicy(PolicyError(e)))?;

        let chosen = {
            let _guard = self.decide_lock.lock().unwrap_or_else(|e| e.into_inner());
            let receipts = self.ledger.receipts()?;
            let now = now_millis();
            let verdicts = self.verdicts(&origin, &parsed, &receipts, now);
            match choose(&verdicts).map(|pick| (pick.index, pick.verdict.decision)) {
                None => return Err(denied(&verdicts)),
                Some((index, Decision::Allow)) => {
                    let r = parsed[index].as_ref().expect("allowed entries parsed");
                    let receipt = new_receipt(
                        &origin,
                        r,
                        now,
                        (ReceiptDecision::Allow, ApprovedBy::Policy),
                        &policy_hash,
                        &verdicts[index].verdict,
                    );
                    self.ledger.record(&receipt)?;
                    Chosen::Reserved(index, Box::new(receipt))
                }
                Some((index, _)) => Chosen::NeedsApproval(index, verdicts),
            }
        };

        let (index, receipt) = match chosen {
            Chosen::Reserved(i, receipt) => (i, *receipt),
            Chosen::NeedsApproval(i, verdicts) => {
                let r = parsed[i].as_ref().expect("asked entries parsed");
                let request = ApprovalRequest {
                    network: r.network.clone(),
                    asset: r.asset.clone(),
                    amount: r.amount.to_string(),
                    pay_to: r.pay_to.clone(),
                    scheme: r.scheme.clone(),
                    origin: origin.clone(),
                };
                let approved = match &self.approver {
                    Some(approver) => approver.approve(&request).await,
                    None => false,
                };
                if !approved {
                    return Err(denied(&verdicts));
                }
                // The ledger may have moved while the human decided: decide again.
                let _guard = self.decide_lock.lock().unwrap_or_else(|e| e.into_inner());
                let receipts = self.ledger.receipts()?;
                let now = now_millis();
                let verdicts = self.verdicts(&origin, &parsed, &receipts, now);
                if verdicts[i].verdict.decision == Decision::Deny {
                    return Err(denied(&verdicts));
                }
                // The receipt records the rule of this second decision (spec §3.2 step 3).
                let receipt = new_receipt(
                    &origin,
                    r,
                    now,
                    (ReceiptDecision::Ask, ApprovedBy::Human),
                    &policy_hash,
                    &verdicts[i].verdict,
                );
                self.ledger.record(&receipt)?;
                (i, receipt)
            }
        };

        let r = parsed[index].as_ref().expect("chosen entry parsed");
        let scheme = self
            .scheme_for(r)
            .expect("chosen entry is supported")
            .clone();
        let payload = match scheme.create_payload(r).await {
            Ok(p) => p,
            Err(e) => {
                let mut failed = receipt;
                failed.status = ReceiptStatus::Failed;
                self.ledger.record(&failed)?;
                return Err(Error::Signing(e));
            }
        };

        match encode_payment(challenge, index, payload) {
            Ok((header_name, header_value)) => Ok(PreparedPayment {
                index,
                header_name,
                header_value,
                receipt,
            }),
            Err(e) => {
                let mut failed = receipt;
                failed.status = ReceiptStatus::Failed;
                self.ledger.record(&failed)?;
                Err(e)
            }
        }
    }

    /// Records how the paid request ended and returns the updated receipt (spec §3.3).
    ///
    /// * A settlement response with `success: true` settles the receipt, whatever
    ///   the status: the funds moved.
    /// * `success: false` with `errorReason: "settlement_pending"` keeps it
    ///   `pending` (the transaction may still land; x402 v2 §9).
    /// * Any other `success: false`, a non-2xx status, or a transport error fails it.
    /// * A 2xx without a settlement response leaves it `pending`.
    pub fn complete(
        &self,
        prepared: &PreparedPayment,
        outcome: Outcome<'_>,
    ) -> Result<Receipt, Error> {
        let mut receipt = prepared.receipt.clone();
        let tx = |s: &SettleResponse| (!s.transaction.is_empty()).then(|| s.transaction.clone());
        match outcome {
            Outcome::TransportError => receipt.status = ReceiptStatus::Failed,
            Outcome::Response { status, settle } => match settle {
                Some(s) if s.success => {
                    receipt.status = ReceiptStatus::Settled;
                    receipt.transaction = tx(s);
                }
                Some(s) if s.error_reason.as_deref() == Some("settlement_pending") => {
                    receipt.transaction = tx(s);
                }
                Some(s) => {
                    receipt.status = ReceiptStatus::Failed;
                    receipt.transaction = tx(s);
                }
                None if !(200..300).contains(&status) => receipt.status = ReceiptStatus::Failed,
                None => {}
            },
        }
        if receipt != prepared.receipt {
            self.ledger.record(&receipt)?;
        }
        Ok(receipt)
    }
}

/// Wraps a scheme `payload` for `accepts[index]` of `challenge` and encodes the
/// header to send: `PAYMENT-SIGNATURE` with the v2 `PaymentPayload` (`resource`,
/// `accepted` and `extensions` echoed unchanged), or `X-PAYMENT` with the v1
/// `{ x402Version, scheme, network, payload }`.
pub fn encode_payment(
    challenge: &Challenge,
    index: usize,
    payload: Value,
) -> Result<(&'static str, String), Error> {
    let entry = challenge
        .accepts()
        .get(index)
        .ok_or_else(|| Error::InvalidChallenge(format!("no accepts entry {index}")))?;
    let encoded = match challenge {
        Challenge::V2(pr) => encode_header(&PaymentPayload {
            x402_version: pr.x402_version,
            resource: pr.resource.clone(),
            accepted: entry.clone(),
            payload,
            extensions: pr.extensions.clone(),
        })
        .map(|v| (PAYMENT_SIGNATURE_HEADER, v)),
        Challenge::V1(pr) => {
            let field = |k: &str| {
                entry
                    .get(k)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            };
            encode_header(&PaymentPayloadV1 {
                x402_version: pr.x402_version,
                scheme: field("scheme"),
                network: field("network"),
                payload,
            })
            .map(|v| (X_PAYMENT_HEADER, v))
        }
    };
    encoded.map_err(|e| Error::Signing(e.to_string()))
}

fn parse_all(challenge: &Challenge) -> Vec<Result<PaymentRequirements, InvalidRequirement>> {
    let version = challenge.x402_version();
    challenge
        .accepts()
        .iter()
        .map(|e| PaymentRequirements::from_entry(e, version))
        .collect()
}

fn denied(verdicts: &[EntryVerdict]) -> Error {
    Error::Denied(PaymentDenied {
        entries: verdicts
            .iter()
            .map(|v| DeniedEntry {
                index: v.index,
                reason: v.verdict.reason,
                detail: v.detail.clone(),
            })
            .collect(),
    })
}

fn new_receipt(
    origin: &str,
    r: &PaymentRequirements,
    now_ms: i64,
    (decision, approved_by): (ReceiptDecision, ApprovedBy),
    policy_hash: &str,
    verdict: &Verdict,
) -> Receipt {
    Receipt {
        v: 1,
        id: new_receipt_id(),
        ts: format_timestamp(now_ms),
        origin: origin.to_owned(),
        network: r.network.clone(),
        asset: r.asset.clone(),
        amount: r.amount.to_string(),
        pay_to: r.pay_to.clone(),
        scheme: r.scheme.clone(),
        x402_version: r.x402_version,
        decision,
        approved_by,
        status: ReceiptStatus::Pending,
        transaction: None,
        policy_hash: Some(policy_hash.to_owned()),
        rule: verdict.rule_ref(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins() {
        assert_eq!(
            origin_of("https://api.example.com/data?x=1#f"),
            "https://api.example.com"
        );
        assert_eq!(
            origin_of("https://API.example.com:443/"),
            "https://api.example.com"
        );
        assert_eq!(
            origin_of("http://127.0.0.1:8080/p"),
            "http://127.0.0.1:8080"
        );
        assert_eq!(origin_of("http://user:secret@host:80/p"), "http://host");
        assert_eq!(origin_of("http://[::1]:3000?q"), "http://[::1]:3000");
        assert_eq!(origin_of("not a url"), "null");
    }

    #[test]
    fn challenge_detection() {
        assert!(Challenge::from_response(None, b"{}").unwrap().is_none());
        assert!(Challenge::from_response(None, b"not json")
            .unwrap()
            .is_none());
        let v1 = br#"{"x402Version":1,"accepts":[]}"#;
        assert!(matches!(
            Challenge::from_response(None, v1).unwrap(),
            Some(Challenge::V1(_))
        ));
        assert!(Challenge::from_response(Some("@@"), b"").is_err());
        let v3 = encode_header(&serde_json::json!({"x402Version":3,"accepts":[]})).unwrap();
        assert!(matches!(
            Challenge::from_response(Some(&v3), b""),
            Err(Error::UnsupportedVersion(3))
        ));
    }
}
