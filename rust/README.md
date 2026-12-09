# plug402 (Rust)

**x402 payments for the Rust SDKs you already use.** When an HTTP request comes back `402 Payment Required`, plug402 reads the payment requirements, checks them against your **spend policy**, signs with the signer you already have (any `alloy` signer, any `solana-signer`), retries the request **once** with the payment attached, and writes a **receipt**.

> Status: **v0.1**, on [crates.io](https://crates.io/crates/plug402). Testnets only.

There is no official Rust x402 SDK yet, so this crate implements the x402 client itself, strictly following the official specification ([x402-foundation/x402](https://github.com/x402-foundation/x402) `specs/`). Its EVM and Solana output is checked byte for byte against vectors generated from the official TypeScript SDK (`spec/vectors/`).

- x402 **v2** and **v1**, scheme **`exact`**
- **EVM** (`eip155:*`): EIP-3009 `transferWithAuthorization`, signed as EIP-712 typed data
- **Solana** (`solana:*`): a partially signed versioned transaction (version 0 or 1) that the facilitator completes as fee payer, including multi-payee splits and fee-payer-funded token account creation
- **Default deny**: a payment no policy limit covers is refused, and nothing is signed before the policy allows it

## Features

| Feature | Adds | Dependencies |
|---|---|---|
| *(core, always on)* | types and base64 header codec, spend policy, ledgers (memory, JSONL), `X402Client`, `PaymentDenied`, approval callback | `serde`, `serde_json`, `base64`, `getrandom` |
| `alloy` | `evm::ExactEvm` over any `alloy_signer::Signer` (local key, Ledger, AWS/GCP KMS, Turnkey, ...) | `alloy-signer` (`eip712`), `alloy-primitives`, `alloy-sol-types` |
| `solana` | `svm::ExactSvm` over any `solana_signer::Signer`, the `SvmRpc` trait | `solana-transaction`, `solana-message`, `solana-signer`, `solana-address`, `solana-hash`, `solana-instruction`, `solana-signature`, `spl-token-interface`, `spl-associated-token-account-interface`, `spl-memo-interface`, `solana-compute-budget-interface`, `wincode` |
| `solana-rpc` | `svm::HttpSvmRpc`, a small JSON-RPC data source (implies `solana`) | `reqwest` |
| `reqwest` | `X402Middleware` for `reqwest-middleware` | `reqwest`, `reqwest-middleware`, `http`, `async-trait` |
| `rustls` | turns on reqwest's rustls TLS, for builds where nothing else does | |

Features are additive; `default = []` (core only). plug402 does not pick a TLS stack: it uses the reqwest features your application enables (reqwest's defaults include TLS), or `rustls`.

```toml
[dependencies]
plug402 = { version = "0.1", features = ["alloy", "reqwest"] }
```

## EVM with alloy and reqwest

```rust,ignore
use std::str::FromStr;
use alloy_signer_local::PrivateKeySigner;
use plug402::{JsonlLedger, Policy, Receipt, X402Client, X402Middleware};
use reqwest_middleware::ClientBuilder;

let signer = PrivateKeySigner::from_str(&std::env::var("PLUG402_E2E_EVM_PRIVATE_KEY")?)?;
let x402 = X402Client::builder(Policy::from_file("policy.json")?)
    .ledger(JsonlLedger::open("plug402.receipts.jsonl")?) // default: in memory
    .evm(signer)                                          // any alloy Signer
    .build();

let http = ClientBuilder::new(reqwest::Client::new())
    .with(X402Middleware::new(x402))
    .build();

let response = http.get("https://api.example.com/paid").send().await?;
if let Some(receipt) = response.extensions().get::<Receipt>() {
    println!("paid {} on {}: {:?}", receipt.amount, receipt.network, receipt.status);
}
```

A Ledger device (`alloy-signer-ledger`) or a KMS key (`alloy-signer-aws`) plugs in the same way: plug402 calls `Signer::sign_typed_data`, so a hardware wallet shows the transfer. Runnable: [`examples/alloy_reqwest.rs`](examples/alloy_reqwest.rs).

## Solana with solana-signer and reqwest

```rust,ignore
use plug402::svm::HttpSvmRpc;
use plug402::{Policy, X402Client, X402Middleware};
use reqwest_middleware::ClientBuilder;
use solana_keypair::Keypair;

let keypair = Keypair::try_from_base58_string(&std::env::var("PLUG402_E2E_SOLANA_SECRET_KEY")?)?;
let x402 = X402Client::builder(Policy::from_file("policy.json")?)
    .solana(keypair, HttpSvmRpc::new()) // any solana_signer::Signer
    .build();
let http = ClientBuilder::new(reqwest::Client::new())
    .with(X402Middleware::new(x402))
    .build();
```

Building the transaction needs a little chain data: a recent blockhash (unless the server sends `extra.recentBlockhash`), the mint's token program and decimals, and, for recipients marked `ataCreationRequired`, whether their token account exists. It comes from an `SvmRpc`:

- `HttpSvmRpc` (feature `solana-rpc`): public endpoints by default, `.endpoint(network, url)` for your own;
- `StaticSvmRpc`: fixed answers, for tests or when you already know them;
- or your own implementation over the RPC client you already use:

```rust,ignore
use plug402::BoxFuture;
use plug402::svm::{BoxError, MintInfo, SvmRpc};
use solana_address::Address;
use solana_hash::Hash;

struct MyRpc(solana_rpc_client::nonblocking::rpc_client::RpcClient);

impl SvmRpc for MyRpc {
    fn latest_blockhash<'a>(&'a self, _network: &'a str) -> BoxFuture<'a, Result<Hash, BoxError>> {
        Box::pin(async move { Ok(Hash::new_from_array(self.0.get_latest_blockhash().await?.to_bytes())) })
    }
    fn mint_info<'a>(&'a self, _network: &'a str, mint: &'a Address) -> BoxFuture<'a, Result<MintInfo, BoxError>> {
        Box::pin(async move {
            let account = self.0.get_account(&mint.to_bytes().into()).await?;
            // SPL mint layout: decimals at byte 44.
            Ok(MintInfo { token_program: Address::new_from_array(account.owner.to_bytes()), decimals: account.data[44] })
        })
    }
    fn account_exists<'a>(&'a self, _network: &'a str, account: &'a Address) -> BoxFuture<'a, Result<bool, BoxError>> {
        Box::pin(async move {
            let key = account.to_bytes().into();
            Ok(self.0.get_account_with_commitment(&key, self.0.commitment()).await?.value.is_some())
        })
    }
}
```

The transaction is built as the official TypeScript SDK builds it: `SetComputeUnitLimit` (20,000 plus 15,000 per split and 40,000 per account creation, capped at 400,000) and `SetComputeUnitPrice` (1 microlamport) for version 0, or the same budget in the message config for version 1; fee-payer-funded `CreateIdempotent` where needed; `TransferChecked` of the primary remainder to `payTo`, then one per `extra.splits` entry; a Memo with `extra.memo` or 16 random bytes as hex. The facilitator's `extra.feePayer` is the fee payer; its signature slot is left empty. Version 1 is built when `extra.transactionVersions` allows it (restrict with `ExactSvm::with_transaction_versions(&[0])`). Runnable: [`examples/solana_reqwest.rs`](examples/solana_reqwest.rs).

## The spend policy

The policy is the contract's JSON document ([`spec/policy.schema.json`](../spec/policy.schema.json)), loaded with `Policy::from_file`, `Policy::from_json` or `Policy::from_value`, and validated against the schema's rules.

```json
{
  "version": 1,
  "networks": ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
  "schemes": ["exact"],
  "payTo": null,
  "limits": [
    { "network": "eip155:84532", "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "maxPerRequest": "100000", "maxPerDay": "1000000", "askAbove": "50000" },
    { "network": "solana:*", "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      "maxPerRequest": "200000" }
  ],
  "maxPaymentsPerMinute": 30,
  "allowHttp": false
}
```

Amounts are atomic units as decimal strings (USDC has 6 decimals: `"100000"` is 0.10 USDC), compared as arbitrary-precision integers. For each `accepts` entry the policy answers, in this order (spec §3.1):

| Reason | When |
|---|---|
| `invalid-requirement` | `scheme`, `network`, `asset` or `payTo` missing, empty or not a string; `maxTimeoutSeconds` not a positive integer; the amount not a canonical amount string |
| `scheme-not-allowed` | the scheme is not in `schemes` (default `["exact"]`) |
| `unsupported` | `extra.assetTransferMethod` is not `eip3009` (no Permit2 or ERC-7710 in v0.1), or `extra.paymentFlow` is not `authorization`, `upfront` or `escrow` (`null` counts as absent) |
| `network-not-allowed` | the network is not in `networks`, or an unknown v1 name |
| `payto-not-allowed` | `payTo` is an allowlist and `payTo`, or any `extra.splits[].payTo`, is not in it |
| `no-limit` | no limit rule matches the network and asset |
| `over-per-request`, `over-daily`, `rate-limited` | over `maxPerRequest`, `maxPerDay` or `maxPaymentsPerMinute` |
| `needs-approval` (ask) | above `askAbove` |
| `within-policy` (allow) | otherwise |

Around the policy, the client (spec §3.2):

- refuses every entry with `insecure-origin` when the resource is plain `http:` and not loopback (`localhost`, `127.0.0.1`, `::1`), unless the policy sets `allowHttp: true`;
- turns an entry the policy would allow or ask about into `unsupported` when no configured signer can pay it (no signer for its chain family, or a Solana transaction version it cannot build). An entry the policy denies keeps the policy's reason;
- pays the first allowed entry in the server's order; if none is allowed but one needs approval, asks your callback about the first such entry;
- otherwise returns `PaymentDenied` with every entry's index, reason and, for `invalid-requirement`, `unsupported` and `insecure-origin`, a free-text `detail`. Nothing is signed.

`X402Client::evaluate(url, &challenge)` runs the same decisions without paying.

### Human approval

```rust,ignore
let x402 = X402Client::builder(policy)
    .approver(|req: &plug402::ApprovalRequest| {
        // network, asset, amount, pay_to, scheme, origin: read-only, no URL path, no payload
        ask_the_user(req)
    })
    .evm(signer)
    .build();
```

A closure decides synchronously; implement `plug402::Approver` on your own type for an asynchronous decision. Without an approver, payments above `askAbove` are refused. After a "yes", the budget is checked again before signing, since other payments may have landed meanwhile.

### Errors

Errors from the middleware arrive as `reqwest_middleware::Error::Middleware` wrapping a `plug402::Error`:

```rust,ignore
match http.get(url).send().await {
    Err(reqwest_middleware::Error::Middleware(e)) => match e.downcast_ref::<plug402::Error>() {
        Some(plug402::Error::Denied(denied)) => {
            for entry in &denied.entries { println!("[{}] {}", entry.index, entry.reason) }
        }
        Some(plug402::Error::PaymentRejected { settle, .. }) => { /* the server said 402 again */ }
        _ => {}
    },
    other => { /* ... */ }
}
```

## Receipts

Every payment gets a receipt (spec §4): `v`, `id`, `ts` (UTC), `origin` (scheme, host and port only), `network` (CAIP-2, v1 names mapped), `asset`, `amount`, `payTo`, `scheme`, `x402Version`, `decision` (`allow`/`ask`), `approvedBy` (`policy`/`human`), `status`, `transaction`, `policyHash` and `rule`. A receipt never holds the full URL, query, headers, body, signature, payload or any key.

- `policyHash` is the policy the payment was decided under: `"sha256:"` and the SHA-256 of the policy document's RFC 8785 canonical JSON, `null` members dropped (spec §4.1). `X402Client` computes it once when it is built (`client.policy_hash()`, or `Policy::policy_hash`). `rule` is the limit rule that decided, `limits[i]` (zero-based): for `allow` the rule the payment stayed within, for `ask` the rule whose `askAbove` it crossed, from the decision made again after the human approved. Receipts written by plug402 0.1 have neither field (`None`).

- `pending` is written **before** the paid request is sent, under a lock, so concurrent requests cannot spend the same budget twice.
- `settled` when the settlement response (`PAYMENT-RESPONSE`, `X-PAYMENT-RESPONSE` in v1) says `success: true`, with its transaction.
- `settled` also when that response comes with a non-2xx status: the funds moved.
- `failed` on `success: false`, a non-2xx response without settlement, a transport error, or a second `402`. Failed receipts do not count toward limits.
- It stays `pending`, and keeps counting, on `errorReason: "settlement_pending"` (x402 treats it as non-terminal; the transaction is recorded) and on a 2xx without a settlement response.
- `ts` is when the payment was decided and does not change; `paymentsLastMinute` counts receipts with `now - ts < 60 s`.

Ledgers: `MemoryLedger` (default) and `JsonlLedger` (one JSON object per line, appended; a status change appends the updated receipt, the last line for an `id` wins; created with mode `0600`). Implement `plug402::Ledger` for anything else. The receipt of a paid request is also in the response: `response.extensions().get::<plug402::Receipt>()`.

## Without reqwest

The engine is transport-agnostic. With any HTTP client: on a `402`, build a `Challenge::from_response(payment_required_header, body)`, call `X402Client::prepare(url, &challenge)` to get the header name and value to retry with, then `X402Client::complete(&prepared, Outcome::Response { status, settle })` with `client::settle_response(...)`.

## Limits (v0.1)

- Scheme `exact` only: no `upto`, `batch-settlement`, `auth-capture`. On EVM only the `eip3009` transfer method: no Permit2, no ERC-7710.
- v1 networks: `base`, `base-sepolia`, `solana`, `solana-devnet`; any other v1 name is denied with `network-not-allowed`.
- A request whose body is a stream cannot be sent twice, so it cannot be paid (`Error::RequestNotCloneable`).
- `JsonlLedger` reads its file once and then appends: one writing process per file.
- Solana: no address lookup tables; the facilitator must supply `extra.feePayer`; the payer cannot be the fee payer.
- Minimum Rust: 1.94.1 (`rust-version`), set by `alloy-signer` 2.2+; the Solana crates alone need 1.89.

## Tests

```sh
cargo test --all-features            # offline: spec vectors, the mock x402 server, unit tests
cargo test --no-default-features     # the core alone
PLUG402_E2E=1 cargo test --all-features --test e2e -- --nocapture   # testnets, keys from a git-ignored .env
```

- `spec/vectors/policy.json` (every decision case) and `selection.json` (choosing among `accepts`, run through the real client with a seeded ledger);
- `spec/vectors/evm-exact.json` and `svm-exact.json`: signing vectors from the official TypeScript SDK, compared by content as spec §5 asks (EVM addresses case-insensitively, the EIP-712 digest and signature exactly; for Solana the header counts, the account set and its flags, every instruction, the blockhash, the empty fee-payer slot, and the payer signature verified). The tests also report byte identity: plug402 orders accounts like `@solana/kit`, so the Solana transactions are byte-identical to the TypeScript ones;
- an in-process mock x402 server (wiremock) for v2 and v1, EVM and Solana: the EVM signature must recover to the payer, the Solana payer signature must verify with the fee payer's slot empty; second `402`, denial (the signer is never called), approval, daily and per-minute limits, concurrency, JSONL ledger, and that receipts never contain the URL path or query;
- the client rules around the policy: `insecure-origin`, `allowHttp`, `unsupported` with its detail.

The e2e tests use the variables shared by every language (spec §5), from the environment or a git-ignored `.env`: `PLUG402_E2E_EVM_PRIVATE_KEY` with `PLUG402_E2E_EVM_URL`, and `PLUG402_E2E_SOLANA_SECRET_KEY` (base58 or a JSON byte array) with `PLUG402_E2E_SVM_URL` and optionally `PLUG402_E2E_SOLANA_RPC_URL`. Each chain is skipped when its variables are missing; the policy allows Base Sepolia and Solana devnet only.

## License

Apache-2.0, like x402 itself.
