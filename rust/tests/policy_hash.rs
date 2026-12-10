//! spec/vectors/policy-hash.json: the policy hash (spec §4.1).

mod common;

use plug402::jcs::{canonical_json, document_hash, drop_nulls};
use plug402::policy::{LimitRule, Policy};
use plug402::Amount;
use serde_json::Value;

fn vectors() -> Value {
    common::load_vectors("policy-hash.json").expect("policy-hash.json is part of the spec")
}

#[test]
fn policy_vectors() {
    let doc = vectors();
    let cases = doc["policies"].as_array().expect("policies");
    assert!(cases.len() >= 8);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let text = case["json"].as_str().unwrap();
        let want = case["policyHash"].as_str().unwrap();
        let parsed: Value = serde_json::from_str(text).unwrap();
        assert_eq!(
            canonical_json(&drop_nulls(&parsed)).unwrap(),
            case["canonical"].as_str().unwrap(),
            "{name}: canonical"
        );
        assert_eq!(document_hash(&parsed).unwrap(), want, "{name}: document");
        // Through the policy loaders: JSON text, a parsed value, a file.
        let from_text = Policy::from_json(text).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(from_text.policy_hash().unwrap(), want, "{name}: from_json");
        let from_value = Policy::from_value(parsed).unwrap();
        assert_eq!(
            from_value.policy_hash().unwrap(),
            want,
            "{name}: from_value"
        );
        let path = std::env::temp_dir().join(format!(
            "plug402-policy-hash-{}-{}.json",
            std::process::id(),
            name.len()
        ));
        std::fs::write(&path, text).unwrap();
        let from_file = Policy::from_file(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!(from_file.policy_hash().unwrap(), want, "{name}: from_file");
    }
}

#[test]
fn jcs_vectors() {
    let doc = vectors();
    for case in doc["jcs"].as_array().expect("jcs") {
        let name = case["name"].as_str().unwrap();
        let parsed: Value = serde_json::from_str(case["json"].as_str().unwrap()).unwrap();
        assert_eq!(
            canonical_json(&parsed).unwrap(),
            case["canonical"].as_str().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn jcs_rejects() {
    let doc = vectors();
    for case in doc["jcsRejects"].as_array().expect("jcsRejects") {
        let name = case["name"].as_str().unwrap();
        // The parser refuses it (NaN, lone surrogates, 1e400), or the canonicalisation does.
        let refused = match serde_json::from_str::<Value>(case["json"].as_str().unwrap()) {
            Err(_) => true,
            Ok(v) => canonical_json(&v).is_err(),
        };
        assert!(refused, "{name}");
    }
}

#[test]
fn a_policy_built_in_code_is_hashed_as_it_serialises() {
    let doc = vectors();
    let section_3 = doc["policies"][0]["json"].as_str().unwrap();
    let loaded = Policy::from_json(section_3).unwrap();
    let built = Policy {
        version: 1,
        networks: loaded.networks.clone(),
        schemes: Some(vec!["exact".into()]),
        pay_to: None,
        limits: vec![LimitRule {
            network: "eip155:84532".into(),
            asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e".into(),
            max_per_request: Amount::parse("100000").unwrap(),
            max_per_day: Amount::parse("1000000").unwrap().into(),
            ask_above: Amount::parse("50000").unwrap().into(),
        }],
        max_payments_per_minute: Some(30),
        allow_http: None,
    };
    assert_eq!(built, loaded);
    // schemes given explicitly, as in the section 3 document: its hash.
    assert_eq!(
        built.policy_hash().unwrap(),
        doc["policies"][0]["policyHash"].as_str().unwrap()
    );
    // schemes left out: the minimal document, as the other languages hash a policy built in code.
    let minimal = Policy {
        schemes: None,
        ..built
    };
    let last = doc["policies"].as_array().unwrap().last().unwrap();
    assert_eq!(
        minimal.policy_hash().unwrap(),
        last["policyHash"].as_str().unwrap()
    );
}
