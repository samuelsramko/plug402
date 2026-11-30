//! Arbitrary-precision, non-negative integer amounts in an asset's atomic units.
//!
//! The spec (§3) stores amounts as decimal strings and compares them as
//! arbitrary-precision integers: real cases exceed `u128`, so this type keeps
//! the canonical decimal string and does its arithmetic on digits.

use std::cmp::Ordering;
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// A non-negative integer amount in an asset's atomic units (for USDC, 6 decimals:
/// `"100000"` is 0.10 USDC).
///
/// Only canonical decimal strings are valid: digits only, and no leading zeros other
/// than `"0"` itself. Parsing anything else fails, which is how the spend policy
/// recognises an invalid requirement (§3.1, step 0).
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct Amount(String);

impl Amount {
    /// Zero.
    pub fn zero() -> Self {
        Amount("0".to_owned())
    }

    /// Parses a canonical decimal string (`^(0|[1-9][0-9]*)$`).
    pub fn parse(s: &str) -> Option<Self> {
        if is_canonical(s) {
            Some(Amount(s.to_owned()))
        } else {
            None
        }
    }

    /// The canonical decimal string.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Whether this amount is zero.
    pub fn is_zero(&self) -> bool {
        self.0 == "0"
    }

    /// The sum of two amounts. Never overflows.
    pub fn add(&self, other: &Amount) -> Amount {
        let a = self.0.as_bytes();
        let b = other.0.as_bytes();
        let mut out = Vec::with_capacity(a.len().max(b.len()) + 1);
        let mut carry = 0u8;
        let mut i = a.len();
        let mut j = b.len();
        while i > 0 || j > 0 || carry > 0 {
            let da = if i > 0 {
                i -= 1;
                a[i] - b'0'
            } else {
                0
            };
            let db = if j > 0 {
                j -= 1;
                b[j] - b'0'
            } else {
                0
            };
            let s = da + db + carry;
            out.push(b'0' + s % 10);
            carry = s / 10;
        }
        out.reverse();
        // Both inputs are canonical, so the sum has no leading zero unless it is "0".
        Amount(String::from_utf8(out).expect("ascii digits"))
    }

    /// The difference `self - other`, or `None` when `other > self`.
    pub fn checked_sub(&self, other: &Amount) -> Option<Amount> {
        if *other > *self {
            return None;
        }
        let a = self.0.as_bytes();
        let b = other.0.as_bytes();
        let mut out = Vec::with_capacity(a.len());
        let mut borrow = 0i8;
        let mut j = b.len();
        for i in (0..a.len()).rev() {
            let da = (a[i] - b'0') as i8;
            let db = if j > 0 {
                j -= 1;
                (b[j] - b'0') as i8
            } else {
                0
            };
            let mut d = da - db - borrow;
            if d < 0 {
                d += 10;
                borrow = 1;
            } else {
                borrow = 0;
            }
            out.push(b'0' + d as u8);
        }
        while out.len() > 1 && out.last() == Some(&b'0') {
            out.pop();
        }
        out.reverse();
        Some(Amount(String::from_utf8(out).expect("ascii digits")))
    }

    /// The amount as a `u64`, if it fits.
    pub fn to_u64(&self) -> Option<u64> {
        self.0.parse().ok()
    }

    /// The amount as a `u128`, if it fits.
    pub fn to_u128(&self) -> Option<u128> {
        self.0.parse().ok()
    }
}

fn is_canonical(s: &str) -> bool {
    let b = s.as_bytes();
    match b {
        [] => false,
        [b'0'] => true,
        [b'0', ..] => false,
        _ => b.iter().all(u8::is_ascii_digit),
    }
}

impl Ord for Amount {
    fn cmp(&self, other: &Self) -> Ordering {
        // Canonical strings: a longer string is a larger number.
        self.0
            .len()
            .cmp(&other.0.len())
            .then_with(|| self.0.cmp(&other.0))
    }
}

impl PartialOrd for Amount {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for Amount {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl fmt::Debug for Amount {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Amount({})", self.0)
    }
}

impl From<u64> for Amount {
    fn from(v: u64) -> Self {
        Amount(v.to_string())
    }
}

impl From<u128> for Amount {
    fn from(v: u128) -> Self {
        Amount(v.to_string())
    }
}

/// Error returned when a string is not a canonical amount.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidAmount;

impl fmt::Display for InvalidAmount {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("not a canonical non-negative decimal integer string")
    }
}

impl std::error::Error for InvalidAmount {}

impl FromStr for Amount {
    type Err = InvalidAmount;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Amount::parse(s).ok_or(InvalidAmount)
    }
}

impl Serialize for Amount {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Amount {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Amount::parse(&s).ok_or_else(|| {
            serde::de::Error::custom(format!(
                "invalid amount {s:?}: expected a decimal integer string without leading zeros"
            ))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a(s: &str) -> Amount {
        Amount::parse(s).unwrap()
    }

    #[test]
    fn canonical_only() {
        for ok in ["0", "1", "10", "340282366920938463463374607431768211456"] {
            assert!(Amount::parse(ok).is_some(), "{ok}");
        }
        for bad in [
            "", "00", "010000", "1e5", "-1", "+1", " 1", "1.0", "0x10", "１",
        ] {
            assert!(Amount::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn ordering_beyond_u128() {
        let max = a("340282366920938463463374607431768211455");
        let over = a("340282366920938463463374607431768211456");
        assert!(over > max);
        assert!(a("9") < a("10"));
        assert_eq!(a("0").cmp(&Amount::zero()), Ordering::Equal);
    }

    #[test]
    fn addition_and_subtraction() {
        assert_eq!(a("0").add(&a("0")).as_str(), "0");
        assert_eq!(a("999").add(&a("1")).as_str(), "1000");
        assert_eq!(
            a("340282366920938463463374607431768211455")
                .add(&a("1"))
                .as_str(),
            "340282366920938463463374607431768211456"
        );
        assert_eq!(a("1000").checked_sub(&a("1")).unwrap().as_str(), "999");
        assert_eq!(a("1000").checked_sub(&a("1000")).unwrap().as_str(), "0");
        assert!(a("1").checked_sub(&a("2")).is_none());
        for x in [0u64, 1, 9, 10, 99, 12345, u64::MAX / 3] {
            for y in [0u64, 1, 9, 10, 99, 54321, u64::MAX / 3] {
                let s = Amount::from(x).add(&Amount::from(y));
                assert_eq!(s.to_u128().unwrap(), x as u128 + y as u128);
                if x >= y {
                    assert_eq!(
                        Amount::from(x).checked_sub(&Amount::from(y)).unwrap(),
                        Amount::from(x - y)
                    );
                }
            }
        }
    }
}
