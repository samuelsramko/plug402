//! `X402Middleware` for `reqwest-middleware` (feature `reqwest`).

use std::sync::Arc;

use http::Extensions;
use reqwest::header::HeaderValue;
use reqwest::{Request, Response, ResponseBuilderExt, StatusCode};
use reqwest_middleware::{Middleware, Next};

use crate::client::{settle_response, Challenge, Outcome, X402Client};
use crate::error::Error;
use crate::types::PAYMENT_REQUIRED_HEADER;

/// Pays `402 Payment Required` responses under the client's spend policy.
///
/// ```no_run
/// # #[cfg(all(feature = "reqwest", feature = "alloy"))]
/// # async fn demo(signer: alloy_signer_local::PrivateKeySigner) -> Result<(), Box<dyn std::error::Error>> {
/// use plug402::{Policy, X402Client, X402Middleware};
/// use reqwest_middleware::ClientBuilder;
///
/// let policy = Policy::from_file("policy.json")?;
/// let x402 = X402Client::builder(policy).evm(signer).build();
/// let http = ClientBuilder::new(reqwest::Client::new())
///     .with(X402Middleware::new(x402))
///     .build();
/// let response = http.get("https://api.example.com/paid").send().await?;
/// // The receipt of a paid request rides along in the response extensions.
/// let receipt = response.extensions().get::<plug402::Receipt>();
/// # Ok(()) }
/// ```
///
/// On a `402`: the challenge is read (v2 `PAYMENT-REQUIRED` header, or a v1 JSON
/// body), the spend policy decides **before** anything is signed, the payment is
/// signed and the request is retried **once**. A second `402` is returned as
/// [`Error::PaymentRejected`], never paid again. Errors from plug402 arrive as
/// `reqwest_middleware::Error::Middleware` wrapping a [`plug402::Error`](Error);
/// downcast to read them (for example a [`PaymentDenied`](crate::PaymentDenied)).
///
/// A `402` without an x402 challenge is passed through unchanged.
#[derive(Clone)]
pub struct X402Middleware {
    client: Arc<X402Client>,
}

impl X402Middleware {
    /// Wraps a client.
    pub fn new(client: X402Client) -> Self {
        X402Middleware {
            client: Arc::new(client),
        }
    }

    /// Wraps a shared client (to read its ledger while it runs, for example).
    pub fn from_shared(client: Arc<X402Client>) -> Self {
        X402Middleware { client }
    }

    /// The client.
    pub fn client(&self) -> &Arc<X402Client> {
        &self.client
    }
}

fn plug402_error(e: Error) -> reqwest_middleware::Error {
    reqwest_middleware::Error::middleware(e)
}

#[async_trait::async_trait]
impl Middleware for X402Middleware {
    async fn handle(
        &self,
        req: Request,
        extensions: &mut Extensions,
        next: Next<'_>,
    ) -> reqwest_middleware::Result<Response> {
        let retry = req.try_clone();
        let resource_url = req.url().to_string();
        let response = next.clone().run(req, extensions).await?;
        if response.status() != StatusCode::PAYMENT_REQUIRED {
            return Ok(response);
        }

        let header = response
            .headers()
            .get(PAYMENT_REQUIRED_HEADER)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let (challenge, response) = match header {
            Some(header) => (Challenge::from_response(Some(&header), &[]), response),
            None => {
                // A v1 challenge lives in the body; keep a copy to pass the
                // response through when it is not x402.
                let status = response.status();
                let version = response.version();
                let url = response.url().clone();
                let headers = response.headers().clone();
                let body = response.bytes().await?;
                let challenge = Challenge::from_response(None, &body);
                let mut builder = http::Response::builder()
                    .status(status)
                    .version(version)
                    .url(url);
                if let Some(h) = builder.headers_mut() {
                    *h = headers;
                }
                let rebuilt = builder
                    .body(body)
                    .map_err(|e| plug402_error(Error::InvalidChallenge(e.to_string())))?;
                (challenge, Response::from(rebuilt))
            }
        };
        let Some(challenge) = challenge.map_err(plug402_error)? else {
            return Ok(response);
        };
        let Some(mut retry) = retry else {
            return Err(plug402_error(Error::RequestNotCloneable));
        };

        let prepared = self
            .client
            .prepare(&resource_url, &challenge)
            .await
            .map_err(plug402_error)?;
        let value = match HeaderValue::from_str(&prepared.header_value) {
            Ok(v) => v,
            Err(e) => {
                let _ = self.client.complete(&prepared, Outcome::TransportError);
                return Err(plug402_error(Error::Signing(e.to_string())));
            }
        };
        retry.headers_mut().insert(prepared.header_name, value);

        match next.run(retry, extensions).await {
            Err(e) => {
                // The payment may or may not have reached the server; the receipt
                // is marked failed (spec §3.3) and the transport error returned.
                let _ = self.client.complete(&prepared, Outcome::TransportError);
                Err(e)
            }
            Ok(mut response) => {
                let settle = settle_response(|name| {
                    response
                        .headers()
                        .get(name)
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned)
                });
                let status = response.status().as_u16();
                let outcome = Outcome::Response {
                    status,
                    settle: settle.as_ref(),
                };
                // If the ledger cannot record the outcome, the paid response is
                // still returned: the `pending` receipt keeps counting toward the
                // limits, and the next payment reports the ledger error.
                let receipt = self
                    .client
                    .complete(&prepared, outcome)
                    .unwrap_or_else(|_| prepared.receipt.clone());
                if status == StatusCode::PAYMENT_REQUIRED.as_u16() {
                    return Err(plug402_error(Error::PaymentRejected {
                        status,
                        settle: settle.map(Box::new),
                    }));
                }
                response.extensions_mut().insert(receipt);
                Ok(response)
            }
        }
    }
}
