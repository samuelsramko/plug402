# Changelog

All four packages (npm `plug402`, PyPI `plug402`, crates.io `plug402`, Maven Central
`io.github.samuelsramko:plug402-*`) implement the same spec (`spec/`); entries name the language
when a change is specific to one.

## Unreleased

### Added

- **Receipts record which policy and which rule let a payment through** (spec §4, §4.1). Every
  receipt now carries:
  - `policyHash`: `"sha256:"` and the lowercase hex SHA-256 of the policy document's RFC 8785
    (JCS) canonical JSON, with `null` members dropped. It is computed once, when the policy is
    loaded, and the same document gives the same hash in all four languages. A policy built in
    code is hashed as its minimal document (defaults and unset members left out; spec §4.1).
  - `rule`: the limit rule that decided, `"limits[i]"` (zero-based index in the policy's
    `limits`). For `ask` it is the rule of the decision made again after the human approved.

  With both, any payment can be replayed to the rule that allowed it (or asked for it). The fields
  are additive: `v` stays `1`, and receipts written by 0.1 (without them) still load and still
  count toward the limits.
- `spec/vectors/policy-hash.json`: shared policy-hash vectors (the same policy spelled with other
  member order, whitespace, escapes and a `null` `payTo`; non-ASCII strings; rule order; RFC 8785
  examples; inputs that must be refused). `spec/vectors/policy.json` cases gain `expected.rule`;
  `spec/vectors/selection.json` `paid` gains `policyHash` and `rule`.
- APIs to read them:
  - TypeScript: `policyHash(policy)`, `canonicalJson`, `sha256Hex`, `findLimitIndex`,
    `pay.policyHash` on the wrapped fetch, `ruleIndex` on decision results, `Receipt.policyHash`
    and `Receipt.rule`.
  - Python: `Policy.policy_hash`, `plug402.canonical_json`, `Policy.find_rule_index`,
    `Decision.rule_index` and `Decision.rule_ref`, `Receipt.policy_hash` and `Receipt.rule`.
  - Rust: `Policy::policy_hash`, `Policy::limit_index_for`, `X402Client::policy_hash`, the `jcs`
    module, `Verdict::rule` and `Verdict::rule_ref`, `Receipt::policy_hash` and `Receipt::rule`,
    `Error::InvalidPolicy`.
  - Kotlin: `SpendPolicy.policyHash`, `SpendPolicy.toDocument()`, `SpendPolicy.ruleIndexFor`,
    `X402Client.policyHash`, `CanonicalJson`, `PolicyDecision.ruleIndex`/`ruleRef`,
    `EntryDecision.ruleIndex`, `Receipt.policyHash` and `Receipt.rule`.

### Changed

- `spec/policy.schema.json`: `maxPaymentsPerMinute` has a maximum of 2^53 − 1
  (9007199254740991), so every number in a valid policy is an integer that hashes the same in every
  language. A policy above it is now refused when it is loaded. (Kotlin already capped it at
  2^31 − 1, which its error message now says.)
- A policy with a string that is not well-formed Unicode (a lone surrogate, as a `\ud800`
  escape can produce) is now refused: RFC 8785 cannot canonicalise it. Python and Kotlin refuse it
  when loading; TypeScript in `wrapFetch` and `policyHash` (`parsePolicy` alone still accepts it).
  Rust's JSON parser already refused it.
- Rust: new dependency `sha2` (0.10, no default features), and `serde_json`'s `float_roundtrip`
  feature, so that JSON floats are read correctly rounded, as RFC 8785 assumes.

### Compatibility

- TypeScript and Python: additive only.
- Rust: `Receipt` gains the public fields `policy_hash` and `rule` (`Option<String>`) and
  `Verdict` gains `rule` (`Option<usize>`), so code that builds them with struct literals must set
  them. Release as 0.2.0.
- Kotlin: `Receipt`, `PolicyDecision` and `EntryDecision` gain trailing constructor parameters with
  defaults: source-compatible, but a binary change for already-compiled callers of their
  constructors and `copy`. Release as 0.2.0.

## 0.1.0 (2026-12-01)

First release on npm, PyPI, crates.io and Maven Central: x402 v2 and v1 `exact` payments on EVM and
Solana, the spend policy, receipts and ledgers.
