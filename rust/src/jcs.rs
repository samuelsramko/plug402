//! Canonical JSON (RFC 8785, the JSON Canonicalization Scheme) and the policy
//! hash it feeds (spec §4.1).
//!
//! Only the integers a valid policy can hold are supported as numbers: a number
//! whose value, read as an IEEE-754 double, is an integer of magnitude at most
//! 2^53 − 1 is written as plain digits (`1.0` becomes `1`); anything else is an
//! error, as is a value the parser could not read as such.

use std::fmt;
use std::fmt::Write as _;

use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

/// The largest integer every language reads exactly from JSON (2^53 − 1).
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// A value that cannot be canonicalised: a number that is not an integer of
/// magnitude at most 2^53 − 1.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalError(pub String);

impl fmt::Display for CanonicalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "cannot canonicalise: {}", self.0)
    }
}

impl std::error::Error for CanonicalError {}

/// The RFC 8785 form of `value`: no whitespace, object members sorted by the
/// UTF-16 code units of their names, strings escaping only `"`, `\` and U+0000
/// to U+001F, integers as plain digits.
pub fn canonical_json(value: &Value) -> Result<String, CanonicalError> {
    let mut out = String::new();
    write_value(&mut out, value)?;
    Ok(out)
}

/// `"sha256:"` and the lowercase hex SHA-256 of the canonical JSON of
/// `document` with every `null` object member dropped (spec §4.1).
pub fn document_hash(document: &Value) -> Result<String, CanonicalError> {
    let canonical = canonical_json(&drop_nulls(document))?;
    let digest = Sha256::digest(canonical.as_bytes());
    let mut out = String::with_capacity(7 + 64);
    out.push_str("sha256:");
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    Ok(out)
}

/// `value` without object members whose value is `null` (spec §4.1 step 2).
pub fn drop_nulls(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(_, v)| !v.is_null())
                .map(|(k, v)| (k.clone(), drop_nulls(v)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(drop_nulls).collect()),
        other => other.clone(),
    }
}

fn write_value(out: &mut String, value: &Value) -> Result<(), CanonicalError> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(n) => write_number(out, n)?,
        Value::String(s) => write_string(out, s),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(out, item)?;
            }
            out.push(']');
        }
        Value::Object(map) => write_object(out, map)?,
    }
    Ok(())
}

fn write_object(out: &mut String, map: &Map<String, Value>) -> Result<(), CanonicalError> {
    let mut members: Vec<(&String, &Value)> = map.iter().collect();
    // RFC 8785 §3.2.3: sort by UTF-16 code units, not by bytes or code points.
    members.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    out.push('{');
    for (i, (name, value)) in members.into_iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_string(out, name);
        out.push(':');
        write_value(out, value)?;
    }
    out.push('}');
    Ok(())
}

fn write_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_number(out: &mut String, n: &Number) -> Result<(), CanonicalError> {
    let safe = |magnitude: u64| magnitude <= MAX_SAFE_INTEGER;
    if let Some(u) = n.as_u64() {
        if safe(u) {
            let _ = write!(out, "{u}");
            return Ok(());
        }
    } else if let Some(i) = n.as_i64() {
        if safe(i.unsigned_abs()) {
            let _ = write!(out, "{i}");
            return Ok(());
        }
    } else if let Some(f) = n.as_f64() {
        if f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE_INTEGER as f64 {
            // `as` is exact here; -0.0 becomes 0.
            let _ = write!(out, "{}", f as i64);
            return Ok(());
        }
    }
    Err(CanonicalError(format!(
        "{n} is not an integer of magnitude at most 2^53 - 1"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn integers_and_literals() {
        let v: Value =
            serde_json::from_str("[1, 1.0, 1e0, -0, -0.0, 30, -30, true, null]").unwrap();
        assert_eq!(canonical_json(&v).unwrap(), "[1,1,1,0,0,30,-30,true,null]");
        for bad in [
            "1.5",
            "9007199254740992",
            "-9007199254740992",
            "18446744073709551615",
        ] {
            let v: Value = serde_json::from_str(bad).unwrap();
            assert!(canonical_json(&v).is_err(), "{bad}");
        }
    }

    #[test]
    fn sorting_and_escapes() {
        let v = json!({"b": "\u{1}\"\\/\u{7f}", "a": [], "\u{20ac}": {}, "\u{1f600}": 1, "\u{fb01}": 2});
        assert_eq!(
            canonical_json(&v).unwrap(),
            "{\"a\":[],\"b\":\"\\u0001\\\"\\\\/\u{7f}\",\"\u{20ac}\":{},\"\u{1f600}\":1,\"\u{fb01}\":2}"
        );
    }

    #[test]
    fn hash_drops_nulls() {
        let with = json!({"a": null, "b": [null, {"c": null}]});
        let without = json!({"b": [null, {}]});
        assert_eq!(
            document_hash(&with).unwrap(),
            document_hash(&without).unwrap()
        );
        assert_eq!(
            document_hash(&json!({})).unwrap(),
            "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
        );
    }
}
