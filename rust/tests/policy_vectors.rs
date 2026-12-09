//! spec/vectors/policy.json: every decision case (spec §3.1).

mod common;

use plug402::policy::{Policy, State};
use plug402::Amount;

#[test]
fn policy_vectors() {
    let doc = common::load_vectors("policy.json").expect("policy.json is part of the spec");
    let cases = doc["cases"].as_array().expect("cases");
    assert!(!cases.is_empty());
    let mut failures = Vec::new();
    for case in cases {
        let name = case["name"].as_str().unwrap_or("?");
        let policy =
            Policy::from_value(case["policy"].clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
        let version = case["x402Version"].as_u64().unwrap_or(2) as u32;
        let state = State {
            spent_today: Amount::parse(case["state"]["spentToday"].as_str().unwrap_or("0"))
                .unwrap_or_else(|| panic!("{name}: bad spentToday")),
            payments_last_minute: case["state"]["paymentsLastMinute"].as_u64().unwrap_or(0),
        };
        let got = policy.decide_entry(&case["requirement"], version, &state);
        let want_decision = case["expected"]["decision"].as_str().unwrap();
        let want_reason = case["expected"]["reason"].as_str().unwrap();
        let want_rule = case["expected"]["rule"].as_str().map(str::to_owned);
        if got.decision.as_str() != want_decision
            || got.reason.as_str() != want_reason
            || got.rule_ref() != want_rule
        {
            failures.push(format!(
                "{name}: got {}/{}/{:?}, want {want_decision}/{want_reason}/{want_rule:?}",
                got.decision,
                got.reason,
                got.rule_ref()
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} cases failed:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n")
    );
    eprintln!("policy.json: {} cases passed", cases.len());
}
