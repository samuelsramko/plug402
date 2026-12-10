//! Errors.

use std::fmt;

use crate::ledger::LedgerError;
use crate::policy::{PolicyError, Reason};
use crate::types::SettleResponse;

/// A refused payment (spec §3.2, step 4): nothing was signed. Carries, for every
/// `accepts` entry, its index and reason code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaymentDenied {
    /// One entry per `accepts` entry, in the server's order.
    pub entries: Vec<DeniedEntry>,
}

/// Why one `accepts` entry was not paid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeniedEntry {
    /// Index in the server's `accepts` array.
    pub index: usize,
    /// The reason code (`no-limit`, `over-daily`, `needs-approval`, ...).
    pub reason: Reason,
    /// Free-text detail, for `invalid-requirement`, `unsupported` and
    /// `insecure-origin` (which field, what is missing).
    pub detail: Option<String>,
}

impl fmt::Display for PaymentDenied {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("payment denied by the spend policy")?;
        if self.entries.is_empty() {
            return f.write_str(": the server offered no payment options");
        }
        for (i, e) in self.entries.iter().enumerate() {
            let sep = if i == 0 { ": " } else { ", " };
            write!(f, "{sep}[{}] {}", e.index, e.reason)?;
            if let Some(detail) = &e.detail {
                write!(f, " ({detail})")?;
            }
        }
        Ok(())
    }
}

impl std::error::Error for PaymentDenied {}

/// Everything that can go wrong while paying.
#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
    /// The spend policy refused every option; nothing was signed.
    Denied(PaymentDenied),
    /// The server answered the paid request with `402` again. It is not paid twice.
    PaymentRejected {
        /// HTTP status of the paid request (402).
        status: u16,
        /// The settlement response, if the server sent one.
        settle: Option<Box<SettleResponse>>,
    },
    /// The `402` challenge could not be read.
    InvalidChallenge(String),
    /// The challenge uses an x402 version this crate does not speak.
    UnsupportedVersion(u32),
    /// Building or signing the payment failed.
    Signing(String),
    /// The request body is a stream and cannot be sent a second time with the payment.
    RequestNotCloneable,
    /// The receipt ledger failed. With an unreadable ledger the budget cannot be
    /// checked, so nothing is paid.
    Ledger(LedgerError),
    /// The spend policy cannot be hashed for the receipts (spec §4.1): it holds a
    /// number outside the schema. Nothing is paid.
    InvalidPolicy(PolicyError),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Denied(d) => d.fmt(f),
            Error::PaymentRejected { status, settle } => {
                write!(f, "the server answered the paid request with {status}")?;
                if let Some(reason) = settle.as_ref().and_then(|s| s.error_reason.as_deref()) {
                    write!(f, " ({reason})")?;
                }
                Ok(())
            }
            Error::InvalidChallenge(m) => write!(f, "invalid 402 challenge: {m}"),
            Error::UnsupportedVersion(v) => write!(f, "unsupported x402 version {v}"),
            Error::Signing(m) => write!(f, "could not create the payment: {m}"),
            Error::RequestNotCloneable => f.write_str(
                "the request body cannot be cloned, so it cannot be retried with a payment",
            ),
            Error::Ledger(e) => e.fmt(f),
            Error::InvalidPolicy(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Error::Denied(d) => Some(d),
            Error::Ledger(e) => Some(e),
            Error::InvalidPolicy(e) => Some(e),
            _ => None,
        }
    }
}

impl From<PaymentDenied> for Error {
    fn from(d: PaymentDenied) -> Self {
        Error::Denied(d)
    }
}

impl From<LedgerError> for Error {
    fn from(e: LedgerError) -> Self {
        Error::Ledger(e)
    }
}
