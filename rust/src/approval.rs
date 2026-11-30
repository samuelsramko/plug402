//! Human approval for payments above a rule's `askAbove` (spec §3.2, step 3).

use std::future::Future;
use std::pin::Pin;

/// A boxed, `Send` future.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// What a human is asked to approve. Read-only data; it never contains the full
/// URL, headers, body or payment payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalRequest {
    /// CAIP-2 network.
    pub network: String,
    /// Asset contract or mint.
    pub asset: String,
    /// Amount in atomic units.
    pub amount: String,
    /// Recipient.
    pub pay_to: String,
    /// Payment scheme.
    pub scheme: String,
    /// Scheme, host and port of the resource.
    pub origin: String,
}

/// Decides whether a payment that needs approval is paid.
///
/// Any `Fn(&ApprovalRequest) -> bool + Send + Sync` closure is an approver. For an
/// asynchronous decision (a prompt, a chat message, a hardware button), implement
/// the trait on your own type.
pub trait Approver: Send + Sync {
    /// `true` to pay, `false` to refuse.
    fn approve<'a>(&'a self, request: &'a ApprovalRequest) -> BoxFuture<'a, bool>;
}

impl<F> Approver for F
where
    F: Fn(&ApprovalRequest) -> bool + Send + Sync,
{
    fn approve<'a>(&'a self, request: &'a ApprovalRequest) -> BoxFuture<'a, bool> {
        let answer = self(request);
        Box::pin(async move { answer })
    }
}
