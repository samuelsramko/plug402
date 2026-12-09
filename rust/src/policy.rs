//! The spend policy (spec §3): which payments the client may make, and when a human
//! must approve. Default deny: a payment that no limit rule covers is refused.

use std::fmt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::amount::Amount;
use crate::jcs;
use crate::network;
use crate::scheme;
use crate::types::PaymentRequirements;

/// A spend policy document (`spec/policy.schema.json`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Policy {
    /// Schema version; must be `1`.
    pub version: u32,
    /// CAIP-2 networks the client may pay on (exact match).
    pub networks: Vec<String>,
    /// Allowed schemes; absent means `["exact"]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schemes: Option<Vec<String>>,
    /// Recipient allowlist; `None` (null or absent) means any recipient.
    #[serde(default)]
    pub pay_to: Option<Vec<String>>,
    /// Limit rules, matched in order; the first whose network and asset match is used.
    pub limits: Vec<LimitRule>,
    /// Maximum payments in any 60 seconds, across all networks and assets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_payments_per_minute: Option<u64>,
    /// Allow paying for non-loopback `http:` origins (default `false`, spec §3.2 step 0).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_http: Option<bool>,
}

/// One limit rule.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LimitRule {
    /// Exact CAIP-2 id, a namespace wildcard (`eip155:*`) or `*`.
    pub network: String,
    /// Exact asset id (EVM case-insensitive, Solana exact) or `*`.
    pub asset: String,
    /// Largest single payment.
    pub max_per_request: Amount,
    /// Daily budget for this network and asset (UTC day).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_per_day: Option<Amount>,
    /// Payments above this need a human's approval.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_above: Option<Amount>,
}

/// The outcome of a decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    /// Pay.
    Allow,
    /// Pay only if a human approves.
    Ask,
    /// Refuse.
    Deny,
}

impl Decision {
    /// The spec's spelling (`allow`, `ask`, `deny`).
    pub fn as_str(self) -> &'static str {
        match self {
            Decision::Allow => "allow",
            Decision::Ask => "ask",
            Decision::Deny => "deny",
        }
    }
}

impl fmt::Display for Decision {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The reason code of a decision (spec §3.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum Reason {
    /// Step 0: the entry lacks a field or its amount is invalid.
    InvalidRequirement,
    /// Step 1: scheme not allowed.
    SchemeNotAllowed,
    /// Step 1a, and §3.2 step 1: the entry asks for something this client does not
    /// implement (a transfer method other than `eip3009`, an unknown payment flow,
    /// no signer for its chain family, an unsupported Solana transaction version).
    Unsupported,
    /// Step 2: network not allowed (or an unknown v1 name).
    NetworkNotAllowed,
    /// Step 3: recipient not in the allowlist.
    #[serde(rename = "payto-not-allowed")]
    PayToNotAllowed,
    /// Step 4: no limit rule covers this network and asset.
    NoLimit,
    /// Step 5: above `maxPerRequest`.
    OverPerRequest,
    /// Step 6: would exceed `maxPerDay`.
    OverDaily,
    /// Step 7: `maxPaymentsPerMinute` reached.
    RateLimited,
    /// Step 8: above `askAbove`.
    NeedsApproval,
    /// Step 9: allowed.
    WithinPolicy,
    /// §3.2 step 0: a non-loopback `http:` origin without `allowHttp: true`.
    InsecureOrigin,
}

impl Reason {
    /// The spec's kebab-case code (`over-daily`, `needs-approval`, ...).
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::InvalidRequirement => "invalid-requirement",
            Reason::SchemeNotAllowed => "scheme-not-allowed",
            Reason::NetworkNotAllowed => "network-not-allowed",
            Reason::PayToNotAllowed => "payto-not-allowed",
            Reason::NoLimit => "no-limit",
            Reason::OverPerRequest => "over-per-request",
            Reason::OverDaily => "over-daily",
            Reason::RateLimited => "rate-limited",
            Reason::NeedsApproval => "needs-approval",
            Reason::WithinPolicy => "within-policy",
            Reason::Unsupported => "unsupported",
            Reason::InsecureOrigin => "insecure-origin",
        }
    }
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A decision and its reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Verdict {
    /// Allow, ask or deny.
    pub decision: Decision,
    /// Why.
    pub reason: Reason,
    /// Index in [`Policy::limits`] of the limit rule steps 5 to 9 checked the
    /// payment against (the first rule matching its network and asset); `None`
    /// when the answer came before step 5. Receipts record it as `limits[i]`.
    pub rule: Option<usize>,
}

impl Verdict {
    /// A `deny` that no limit rule decided.
    pub fn deny(reason: Reason) -> Self {
        Verdict {
            decision: Decision::Deny,
            reason,
            rule: None,
        }
    }

    /// The limit rule as a receipt records it: `limits[i]` (spec §4).
    pub fn rule_ref(&self) -> Option<String> {
        self.rule.map(|i| format!("limits[{i}]"))
    }
}

/// The ledger state a decision depends on (spec §3.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct State {
    /// Sum of today's (UTC) non-failed payments for the entry's network and asset.
    pub spent_today: Amount,
    /// Non-failed payments in the last 60 seconds, across all networks and assets.
    pub payments_last_minute: u64,
}

impl Default for State {
    fn default() -> Self {
        State {
            spent_today: Amount::zero(),
            payments_last_minute: 0,
        }
    }
}

/// Error loading or validating a policy.
#[derive(Debug)]
pub struct PolicyError(pub String);

impl fmt::Display for PolicyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid spend policy: {}", self.0)
    }
}

impl std::error::Error for PolicyError {}

impl Policy {
    /// Parses and validates a policy from JSON text.
    pub fn from_json(text: &str) -> Result<Self, PolicyError> {
        let value: Value = serde_json::from_str(text).map_err(|e| PolicyError(e.to_string()))?;
        Self::from_value(value)
    }

    /// Parses and validates a policy from a JSON value.
    pub fn from_value(value: Value) -> Result<Self, PolicyError> {
        let policy: Policy =
            serde_json::from_value(value).map_err(|e| PolicyError(e.to_string()))?;
        policy.validate()?;
        Ok(policy)
    }

    /// Reads, parses and validates a policy file.
    pub fn from_file(path: impl AsRef<Path>) -> Result<Self, PolicyError> {
        let text = std::fs::read_to_string(path.as_ref())
            .map_err(|e| PolicyError(format!("{}: {e}", path.as_ref().display())))?;
        Self::from_json(&text)
    }

    /// Checks the constraints of `policy.schema.json` that the types do not.
    pub fn validate(&self) -> Result<(), PolicyError> {
        let err = |m: String| Err(PolicyError(m));
        if self.version != 1 {
            return err(format!("version must be 1, got {}", self.version));
        }
        for (i, n) in self.networks.iter().enumerate() {
            if n.chars().count() < 3 {
                return err(format!("networks[{i}] is shorter than 3 characters"));
            }
            if self.networks[..i].contains(n) {
                return err(format!("networks[{i}] is a duplicate"));
            }
        }
        if let Some(schemes) = &self.schemes {
            for (i, s) in schemes.iter().enumerate() {
                if schemes[..i].contains(s) {
                    return err(format!("schemes[{i}] is a duplicate"));
                }
            }
        }
        if let Some(pay_to) = &self.pay_to {
            if let Some(i) = pay_to.iter().position(String::is_empty) {
                return err(format!("payTo[{i}] is empty"));
            }
        }
        for (i, rule) in self.limits.iter().enumerate() {
            if !valid_rule_network(&rule.network) {
                return err(format!(
                    "limits[{i}].network {:?} is not `*`, `namespace:*` or a CAIP-2 id",
                    rule.network
                ));
            }
            if rule.asset.is_empty() {
                return err(format!("limits[{i}].asset is empty"));
            }
        }
        if let Some(n) = self.max_payments_per_minute {
            if !(1..=jcs::MAX_SAFE_INTEGER).contains(&n) {
                return err(
                    "maxPaymentsPerMinute must be an integer from 1 to 9007199254740991".into(),
                );
            }
        }
        Ok(())
    }

    /// The policy hash every receipt records (spec §4.1): `"sha256:"` and the hex
    /// SHA-256 of the RFC 8785 form of the policy document, `null` members
    /// dropped. The document is this policy as it serialises, which for a policy
    /// loaded with [`Policy::from_json`], [`Policy::from_value`] or
    /// [`Policy::from_file`] hashes the same as the document it was read from.
    /// [`X402Client`](crate::X402Client) computes it once, when it is built.
    pub fn policy_hash(&self) -> Result<String, PolicyError> {
        let document = serde_json::to_value(self).map_err(|e| PolicyError(e.to_string()))?;
        jcs::document_hash(&document).map_err(|e| PolicyError(e.to_string()))
    }

    /// The schemes allowed, defaulting to `["exact"]`.
    pub fn allowed_schemes(&self) -> Vec<&str> {
        match &self.schemes {
            Some(s) => s.iter().map(String::as_str).collect(),
            None => vec!["exact"],
        }
    }

    /// The first limit rule matching `network` and `asset`.
    pub fn limit_for(&self, network: &str, asset: &str) -> Option<&LimitRule> {
        self.limit_index_for(network, asset)
            .map(|i| &self.limits[i])
    }

    /// The index in [`Policy::limits`] of the first rule matching `network` and `asset`.
    pub fn limit_index_for(&self, network: &str, asset: &str) -> Option<usize> {
        self.limits.iter().position(|rule| {
            rule_network_matches(&rule.network, network)
                && rule_asset_matches(&rule.asset, network, asset)
        })
    }

    /// Whether a payment for a resource at `origin` may be made at all (spec §3.2
    /// step 0): an `http:` origin must be loopback (`localhost`, `127.0.0.1`,
    /// `::1`) unless `allowHttp` is `true`.
    pub fn origin_allowed(&self, origin: &str) -> bool {
        let Some(host_port) = origin.strip_prefix("http://") else {
            return true;
        };
        if self.allow_http == Some(true) {
            return true;
        }
        let host = if let Some(v6) = host_port.strip_prefix('[') {
            v6.split(']').next().unwrap_or("")
        } else {
            host_port.split(':').next().unwrap_or("")
        };
        matches!(host, "localhost" | "127.0.0.1" | "::1")
    }

    /// Decides one requirement (spec §3.1, steps 1 to 9).
    pub fn decide(&self, r: &PaymentRequirements, state: &State) -> Verdict {
        // 1. scheme
        if !self.allowed_schemes().contains(&r.scheme.as_str()) {
            return Verdict::deny(Reason::SchemeNotAllowed);
        }
        // 1a. transfer method and payment flow this client implements
        if unsupported_feature(r).is_some() {
            return Verdict::deny(Reason::Unsupported);
        }
        // 2. network (an unknown v1 name is never allowed)
        if !r.network_known() || !self.networks.iter().any(|n| n == &r.network) {
            return Verdict::deny(Reason::NetworkNotAllowed);
        }
        // 3. recipient allowlist, split recipients included
        if let Some(allow) = &self.pay_to {
            let allowed = |pay_to: &str| {
                allow
                    .iter()
                    .any(|p| network::same_address(&r.network, p, pay_to))
            };
            let splits_allowed = match r.extra.get("splits") {
                None | Some(Value::Null) => true,
                Some(Value::Array(splits)) => splits
                    .iter()
                    .all(|s| s.get("payTo").and_then(Value::as_str).is_some_and(allowed)),
                // Recipients that cannot be read cannot be shown to be allowed.
                Some(_) => false,
            };
            if !allowed(&r.pay_to) || !splits_allowed {
                return Verdict::deny(Reason::PayToNotAllowed);
            }
        }
        // 4. limit rule
        let Some(index) = self.limit_index_for(&r.network, &r.asset) else {
            return Verdict::deny(Reason::NoLimit);
        };
        let rule = &self.limits[index];
        let verdict = |decision, reason| Verdict {
            decision,
            reason,
            rule: Some(index),
        };
        // 5. per request
        if r.amount > rule.max_per_request {
            return verdict(Decision::Deny, Reason::OverPerRequest);
        }
        // 6. per day
        if let Some(max_per_day) = &rule.max_per_day {
            if state.spent_today.add(&r.amount) > *max_per_day {
                return verdict(Decision::Deny, Reason::OverDaily);
            }
        }
        // 7. rate
        if let Some(max) = self.max_payments_per_minute {
            if state.payments_last_minute >= max {
                return verdict(Decision::Deny, Reason::RateLimited);
            }
        }
        // 8. ask
        if let Some(ask_above) = &rule.ask_above {
            if r.amount > *ask_above {
                return verdict(Decision::Ask, Reason::NeedsApproval);
            }
        }
        // 9. allow
        verdict(Decision::Allow, Reason::WithinPolicy)
    }

    /// Decides one raw `accepts` entry (spec §3.1, steps 0 to 9).
    pub fn decide_entry(&self, entry: &Value, x402_version: u32, state: &State) -> Verdict {
        match PaymentRequirements::from_entry(entry, x402_version) {
            Ok(r) => self.decide(&r, state),
            Err(_) => Verdict::deny(Reason::InvalidRequirement),
        }
    }
}

/// Why plug402 v0.1 cannot pay `r` whatever the signer (spec §3.1 step 1a): a
/// transfer method other than `eip3009`, or a payment flow other than
/// `authorization`, `upfront` or `escrow`. `None` when neither applies.
pub fn unsupported_feature(r: &PaymentRequirements) -> Option<String> {
    if !scheme::transfer_method_supported(r) {
        return Some(format!(
            "assetTransferMethod {} is not supported in v0.1",
            r.extra["assetTransferMethod"]
        ));
    }
    if !scheme::payment_flow_recognized(r) {
        return Some(format!(
            "paymentFlow {} is not recognized",
            r.extra["paymentFlow"]
        ));
    }
    None
}

fn valid_rule_network(s: &str) -> bool {
    // ^(\*|[-a-z0-9]{3,8}:(\*|[-_a-zA-Z0-9]{1,32}))$
    if s == "*" {
        return true;
    }
    let Some((ns, reference)) = s.split_once(':') else {
        return false;
    };
    let ns_ok = (3..=8).contains(&ns.len())
        && ns
            .bytes()
            .all(|b| b == b'-' || b.is_ascii_lowercase() || b.is_ascii_digit());
    let ref_ok = reference == "*"
        || ((1..=32).contains(&reference.len())
            && reference
                .bytes()
                .all(|b| b == b'-' || b == b'_' || b.is_ascii_alphanumeric()));
    ns_ok && ref_ok
}

fn rule_network_matches(rule: &str, network: &str) -> bool {
    if rule == "*" {
        return true;
    }
    if let Some(ns) = rule.strip_suffix(":*") {
        return network::namespace(network) == Some(ns);
    }
    rule == network
}

fn rule_asset_matches(rule: &str, network: &str, asset: &str) -> bool {
    rule == "*" || network::same_address(network, rule, asset)
}

/// One entry's verdict, by its index in `accepts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntryVerdict {
    /// Index in the server's `accepts` array.
    pub index: usize,
    /// Its decision and reason.
    pub verdict: Verdict,
    /// Free-text detail for `unsupported` and `insecure-origin`.
    pub detail: Option<String>,
}

/// Chooses among decided entries (spec §3.2): the first `allow`, otherwise the
/// first `ask`. `None` when nothing can be paid.
pub fn choose(verdicts: &[EntryVerdict]) -> Option<&EntryVerdict> {
    verdicts
        .iter()
        .find(|v| v.verdict.decision == Decision::Allow)
        .or_else(|| {
            verdicts
                .iter()
                .find(|v| v.verdict.decision == Decision::Ask)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rule_network_patterns() {
        for ok in [
            "*",
            "eip155:*",
            "eip155:84532",
            "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
        ] {
            assert!(valid_rule_network(ok), "{ok}");
        }
        for bad in [
            "",
            "eip155",
            "EIP155:1",
            "ab:1",
            "abcdefghi:1",
            "eip155:",
            "eip155:a.b",
            "**",
        ] {
            assert!(!valid_rule_network(bad), "{bad}");
        }
        assert!(rule_network_matches("eip155:*", "eip155:1"));
        assert!(!rule_network_matches("eip155:*", "solana:1"));
        assert!(!rule_network_matches("eip155:1", "eip155:10"));
    }

    #[test]
    fn schema_constraints() {
        let base = json!({"version":1,"networks":["eip155:84532"],"limits":[]});
        assert!(Policy::from_value(base.clone()).is_ok());
        let mut v = base.clone();
        v["version"] = json!(2);
        assert!(Policy::from_value(v).is_err());
        let mut v = base.clone();
        v["unknown"] = json!(1);
        assert!(Policy::from_value(v).is_err());
        let mut v = base.clone();
        v["maxPaymentsPerMinute"] = json!(0);
        assert!(Policy::from_value(v).is_err());
        let mut v = base.clone();
        v["maxPaymentsPerMinute"] = json!(9007199254740992u64);
        assert!(Policy::from_value(v).is_err());
        let mut v = base.clone();
        v["maxPaymentsPerMinute"] = json!(9007199254740991u64);
        assert!(Policy::from_value(v).is_ok());
        let mut v = base.clone();
        v["limits"] = json!([{"network":"*","asset":"*","maxPerRequest":"010"}]);
        assert!(Policy::from_value(v).is_err());
        let mut v = base.clone();
        v["limits"] = json!([{"network":"*","asset":"*","maxPerRequest":"10","extra":1}]);
        assert!(Policy::from_value(v).is_err());
        let mut v = base;
        v["networks"] = json!(["eip155:1", "eip155:1"]);
        assert!(Policy::from_value(v).is_err());
        assert!(Policy::from_value(json!({"version":1,"limits":[]})).is_err());
    }

    #[test]
    fn choose_prefers_allow_then_ask() {
        let v = |index, decision, reason| EntryVerdict {
            index,
            verdict: Verdict {
                decision,
                reason,
                rule: None,
            },
            detail: None,
        };
        let entries = [
            v(0, Decision::Deny, Reason::NoLimit),
            v(1, Decision::Ask, Reason::NeedsApproval),
            v(2, Decision::Allow, Reason::WithinPolicy),
        ];
        assert_eq!(choose(&entries).unwrap().index, 2);
        let entries = [
            v(0, Decision::Ask, Reason::NeedsApproval),
            v(1, Decision::Ask, Reason::NeedsApproval),
        ];
        assert_eq!(choose(&entries).unwrap().index, 0);
        assert!(choose(&[v(0, Decision::Deny, Reason::NoLimit)]).is_none());
    }

    #[test]
    fn insecure_origins() {
        let strict = Policy::from_value(json!({"version":1,"networks":[],"limits":[]})).unwrap();
        for ok in [
            "https://api.example.com",
            "http://localhost:3000",
            "http://127.0.0.1",
            "http://[::1]:8080",
        ] {
            assert!(strict.origin_allowed(ok), "{ok}");
        }
        for bad in [
            "http://api.example.com",
            "http://127.0.0.2",
            "http://localhost.example.com",
            "http://10.0.0.1:80",
        ] {
            assert!(!strict.origin_allowed(bad), "{bad}");
        }
        let lax =
            Policy::from_value(json!({"version":1,"networks":[],"limits":[],"allowHttp":true}))
                .unwrap();
        assert!(lax.origin_allowed("http://api.example.com"));
        assert!(Policy::from_value(
            json!({"version":1,"networks":[],"limits":[],"allowHttp":"yes"})
        )
        .is_err());
    }
}
