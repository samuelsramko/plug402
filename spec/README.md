# plug402 spec (v0.1)

This is the contract every plug402 add-on implements, in every language. Change the spec first, then the code. The vectors in `spec/vectors/` must pass in all four languages.

plug402 is the **client (paying) side** of [x402](https://github.com/x402-foundation/x402): an add-on to the blockchain SDK a developer already uses. When an HTTP request comes back `402 Payment Required`, the add-on reads the payment requirements, checks them against a **spend policy**, signs the payment with the developer's existing signer, retries the request with the payment attached, and writes a **receipt**.

## 1. Scope of v0.1

- **Protocol:** x402 **v2** (the current spec), and **v1** responses for compatibility.
- **Scheme:** `exact` only.
- **Chains:** EVM (`eip155:*`, transfer method EIP-3009 `transferWithAuthorization`) and Solana (`solana:*`, a partially signed versioned transaction that the facilitator completes as fee payer).
- **Not in v0.1:** `upto`, `batch-settlement`, `auth-capture`, Permit2, ERC-7710, server middleware, facilitators, MCP/A2A transports.

Where an official x402 SDK exists (TypeScript `@x402/*`, Python `x402`), plug402 builds on it for the wire format and scheme mechanics and adds adapters, the spend policy and receipts. Where none exists (Rust, Kotlin/JVM), plug402 implements the v2 and v1 client for `exact` itself. In both cases the official spec in the x402 repo is the authority: `specs/x402-specification-v2.md`, `specs/transports-v2/http.md`, `specs/transports-v1/http.md`, `specs/schemes/exact/scheme_exact_evm.md`, `specs/schemes/exact/scheme_exact_svm.md`.

## 2. Wire format (summary; the official spec wins on any difference)

| | v2 | v1 |
|---|---|---|
| Payment required | `402` with header `PAYMENT-REQUIRED`: base64 of the `PaymentRequired` JSON | `402` with a JSON body `{ x402Version: 1, accepts: [...] }` |
| Payment sent | header `PAYMENT-SIGNATURE`: base64 of the `PaymentPayload` JSON | header `X-PAYMENT`: base64 of `{ x402Version: 1, scheme, network, payload }` |
| Settlement result | header `PAYMENT-RESPONSE`: base64 of the `SettleResponse` JSON | header `X-PAYMENT-RESPONSE` |
| Network ids | CAIP-2 (`eip155:8453`, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`) | names (`base`, `base-sepolia`, `solana`, `solana-devnet`) |
| Amount field | `amount` | `maxAmountRequired` |

A request is retried **once** with the payment. A second `402` is returned to the caller as an error, never paid again automatically.

### v1 network names

| v1 name | CAIP-2 |
|---|---|
| `base` | `eip155:8453` |
| `base-sepolia` | `eip155:84532` |
| `solana` | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` |
| `solana-devnet` | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` |

Any other v1 name is not supported in v0.1 and is denied with `network-not-allowed`.

### Well-known assets (verify against the official repo before relying on them)

| Network | USDC |
|---|---|
| `eip155:8453` (Base) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| `eip155:84532` (Base Sepolia) | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (mainnet) | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (devnet) | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |

## 3. Spend policy

A policy is a JSON document (schema: `policy.schema.json`). Every add-on loads it from a file or accepts it as an object. **Default deny:** a payment that no limit rule covers is refused.

```json
{
  "version": 1,
  "networks": ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
  "schemes": ["exact"],
  "payTo": null,
  "limits": [
    {
      "network": "eip155:84532",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "maxPerRequest": "100000",
      "maxPerDay": "1000000",
      "askAbove": "50000"
    }
  ],
  "maxPaymentsPerMinute": 30
}
```

- **Amounts** are decimal strings of non-negative integers in the asset's atomic units (USDC has 6 decimals, so `"100000"` is 0.10 USDC). Compare them as arbitrary-precision integers, never as floats. A string with anything but digits, or with leading zeros (other than `"0"`), is invalid.
- **`networks`** (required): CAIP-2 ids the client may pay on. Exact string match.
- **`schemes`** (optional, default `["exact"]`).
- **`payTo`** (optional): `null` or absent means any recipient; an array is an allowlist. EVM addresses compare case-insensitively; Solana addresses compare exactly.
- **`limits`** (required, may be empty): rules matched **in order**; the first rule whose `network` and `asset` both match is used.
  - `network`: an exact CAIP-2 id, a namespace wildcard (`eip155:*`, `solana:*`) or `*`.
  - `asset`: an exact asset id (EVM case-insensitive, Solana exact) or `*`.
  - `maxPerRequest` (required), `maxPerDay` (optional), `askAbove` (optional).
- **`maxPaymentsPerMinute`** (optional): across all networks and assets.

### 3.1 Decision

For one `PaymentRequirements` entry `r` (amount `a`, after mapping v1 fields to v2 names) and the current state (`spentToday` for `r.network` + `r.asset`, `paymentsLastMinute`), apply these steps in order. The first that matches is the answer:

| # | Condition | Decision | Reason code |
|---|---|---|---|
| 0 | `r` lacks `scheme`, `network`, `asset` or `payTo`, or its amount is not a valid amount string | deny | `invalid-requirement` |
| 1 | `r.scheme` not in `schemes` | deny | `scheme-not-allowed` |
| 2 | `r.network` not in `networks` (or an unknown v1 name) | deny | `network-not-allowed` |
| 3 | `payTo` is an array and `r.payTo` is not in it | deny | `payto-not-allowed` |
| 4 | no limit rule matches (`network`, `asset`) | deny | `no-limit` |
| 5 | `a > maxPerRequest` | deny | `over-per-request` |
| 6 | `maxPerDay` set and `spentToday + a > maxPerDay` | deny | `over-daily` |
| 7 | `maxPaymentsPerMinute` set and `paymentsLastMinute >= maxPaymentsPerMinute` | deny | `rate-limited` |
| 8 | `askAbove` set and `a > askAbove` | ask | `needs-approval` |
| 9 | otherwise | allow | `within-policy` |

### 3.2 Choosing among `accepts`

1. Decide every entry of `accepts`, in the server's order.
2. Pay with the first entry decided `allow`.
3. If none is `allow` but at least one is `ask`, call the developer's approval callback with the first `ask` entry (read-only data: network, asset, amount, payTo, scheme, origin). Approved: pay with it, receipt `approvedBy: "human"`. Rejected or no callback: refuse.
4. If nothing can be paid, raise the language's `PaymentDenied` error carrying, for every entry, its index and reason code. Never sign anything in this case.

### 3.3 State

- `spentToday`: the sum of `amount` over this ledger's receipts with the same `network` and `asset` (assets compared as in `payTo`), `status` not `failed`, and `ts` on the current **UTC** day.
- `paymentsLastMinute`: the number of receipts with `status` not `failed` and `ts` within the last 60 seconds.
- A receipt is written with `status: "pending"` **before** the paid request is sent, so concurrent requests count it. It is updated to `settled` (a `PAYMENT-RESPONSE` with `success: true`) or `failed` (a non-2xx response, a `success: false` response, or a transport error before any response).

## 4. Receipts

One JSON object per payment, stored by a ledger. Every add-on ships an in-memory ledger (the default) and a JSONL file ledger (one object per line, appended; a status change appends the updated object with the same `id`, and the last line for an `id` wins).

```json
{
  "v": 1,
  "id": "a 16-byte random hex string",
  "ts": "2026-11-30T12:00:00.000Z",
  "origin": "https://api.example.com",
  "network": "eip155:84532",
  "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  "amount": "10000",
  "payTo": "0x…",
  "scheme": "exact",
  "x402Version": 2,
  "decision": "allow",
  "approvedBy": "policy",
  "status": "settled",
  "transaction": "0x… or a Solana signature, or null"
}
```

- `origin` is scheme, host and port only. **Never store the full URL, query, headers or response body.**
- `decision` is `allow` or `ask`; `approvedBy` is `policy` or `human`.
- A ledger never stores private keys, signatures or the payment payload.

## 5. Conformance

- `spec/vectors/policy.json`: decision cases (`policy`, `requirement`, `state`, expected `decision` and `reason`). Every language runs all of them.
- `spec/vectors/selection.json`: choosing among `accepts` (added with the first implementation).
- `spec/vectors/evm-exact.json` and `spec/vectors/svm-exact.json`: signing vectors with **public test keys only** (for EVM, the well-known Anvil/Hardhat account #0; for Solana, a keypair from a fixed 32-byte seed of `0x01` bytes), fixed times, nonces and blockhashes, and the exact expected payload. Generated from the official TypeScript SDK and checked by every other language.
- Every add-on also tests against an **in-process mock x402 server** (no network): it returns `402` with `PAYMENT-REQUIRED`, checks the paid request's `PAYMENT-SIGNATURE` (shape, and for EVM that the signature recovers to the payer), and returns `200` with `PAYMENT-RESPONSE`. Same for v1.
- Optional end-to-end tests against testnets (Base Sepolia, Solana devnet) run only when `PLUG402_E2E=1` and keys are in a local, git-ignored `.env`. They never run in CI by default and never use mainnet.
