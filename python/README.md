# plug402 for Python

**x402 payments for the HTTP client and keys you already use**: `httpx`, `requests`, web3.py, eth-account and solders, under a **spend policy** you control.

When a request comes back `402 Payment Required`, plug402 reads the payment requirements, checks every offered option against your policy, signs the allowed one with your existing key through the official [`x402`](https://pypi.org/project/x402/) package, retries the request once with the payment, and writes a **receipt**.

> Status: **v0.1 in development.** Not yet published to PyPI. Testnets only. x402 v2 (and v1 responses), scheme `exact`, EVM (EIP-3009) and Solana.

## Install

```sh
pip install "plug402[httpx,evm]"      # httpx + an eth-account key
pip install "plug402[requests,svm]"   # requests + a solders keypair
pip install "plug402[web3]"           # w3.x402 for web3.py
pip install "plug402[all]"            # everything
```

| Extra | Gives you | Pulls in |
|---|---|---|
| (none) | policy, receipts, ledgers, errors | nothing: the core has no dependencies |
| `httpx` | `plug402.httpx.X402Auth` | `x402`, `httpx` |
| `requests` | `plug402.requests.X402Adapter`, `x402_session` | `x402`, `requests` |
| `web3` | `plug402.web3.X402Module` (`w3.x402`) | `x402[evm]`, `web3`, `requests` |
| `evm` | EVM signing (eth-account) | `x402[evm]` |
| `svm` | Solana signing (solders) | `x402[svm]` |

Python 3.10 or newer.

## A policy

Nothing is paid unless a limit rule covers it (default deny). Amounts are atomic units as decimal strings (USDC has 6 decimals: `"100000"` is 0.10 USDC).

```json
{
  "version": 1,
  "networks": ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
  "payTo": null,
  "limits": [
    { "network": "eip155:84532", "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "maxPerRequest": "100000", "maxPerDay": "1000000", "askAbove": "50000" },
    { "network": "solana:*", "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      "maxPerRequest": "200000" }
  ],
  "maxPaymentsPerMinute": 30
}
```

Pass it as a path, a dict, or a `plug402.Policy`. The full contract, including the decision table, is in [`spec/README.md`](../spec/README.md) and [`spec/policy.schema.json`](../spec/policy.schema.json).

A few rules beyond the limits:

- **HTTPS only by default.** A request to a non-loopback `http:` origin is never paid unless the policy sets `"allowHttp": true` (`http://localhost`, `127.0.0.1` and `::1` are fine).
- **Recipients.** With a `payTo` allowlist, the main recipient and every `extra.splits[].payTo` must be on it.
- **What v0.1 pays.** Scheme `exact`, EIP-3009 on EVM (Permit2 and other transfer methods are refused), the x402 payment flows `authorization`, `upfront` and `escrow`, and Solana transaction versions 0 and 1. Solana payments with `extra.splits` or `ataCreationRequired: true` are refused as `unsupported`: the official `x402` Python client (2.29) builds a single transfer to an existing token account and cannot build them.

## httpx

`X402Auth` is an `httpx.Auth`, so it works with `httpx.Client` and `httpx.AsyncClient`, new or existing, for every request or just one.

```python
import httpx
from eth_account import Account
from plug402.httpx import X402Auth

account = Account.from_key(TEST_KEY)  # your existing eth-account LocalAccount
auth = X402Auth(account, "policy.json")

with httpx.Client(auth=auth) as client:
    r = client.get("https://api.example.com/paid")

async with httpx.AsyncClient(auth=auth) as client:
    r = await client.get("https://api.example.com/paid")
```

## requests

```python
from plug402.requests import x402_session

session = x402_session(account, "policy.json")            # a new Session
session = x402_session(account, "policy.json", session=s) # or mount on yours
r = session.get("https://api.example.com/paid")
```

`X402Adapter` subclasses the official `x402HTTPAdapter`; mount it yourself with `session.mount("https://", X402Adapter(account, "policy.json"))` if you prefer.

## web3.py

```python
from web3 import Web3
from plug402.web3 import X402Module

w3 = Web3(Web3.HTTPProvider(RPC_URL))
w3.attach_modules({"x402": X402Module})
w3.x402.configure(account=account, policy="policy.json")

r = w3.x402.get("https://api.example.com/paid")
session = w3.x402.client()  # a requests.Session that pays 402s

# or in one step
w3 = Web3(provider, external_modules={
    "x402": X402Module.with_config(account=account, policy="policy.json"),
})
```

Signing is local (EIP-712 via the official `EthAccountSigner`); the web3 provider is never asked to sign or send anything.

## Solana (solders)

```python
from solders.keypair import Keypair
from plug402.httpx import X402Auth

keypair = Keypair.from_base58_string(TEST_KEY)
auth = X402Auth([account, keypair], "policy.json", svm_rpc_url="https://api.devnet.solana.com")
```

Give at most one EVM and one Solana signer. `plug402.signers.from_local_account(acct)` and `from_solders_keypair(kp)` wrap your keys in the official `EthAccountSigner` / `KeypairSigner`. Every add-on also accepts the raw account or keypair, or an official signer. The official Solana scheme reads the token mint over RPC (`svm_rpc_url`, or the network's public default).

## Approval above a threshold

When the policy says `ask` (an amount above `askAbove`), plug402 calls your callback with read-only data and pays only if it returns `True`:

```python
from plug402 import ApprovalRequest

def approve(req: ApprovalRequest) -> bool:
    return input(f"Pay {req.amount} of {req.asset} on {req.network} to {req.pay_to} for {req.origin}? ") == "y"

auth = X402Auth(account, "policy.json", approve=approve)
```

With `httpx.AsyncClient` the callback may be `async`. Without a callback, `ask` is refused.

## Receipts

Every payment gets a receipt in a ledger: an in-memory one by default, or a JSON Lines file.

```python
from plug402 import JsonlLedger

auth = X402Auth(account, "policy.json", JsonlLedger("payments.receipts.jsonl"))
for receipt in auth.ledger.receipts():
    print(receipt.to_dict())
```

```json
{"v":1,"id":"…","ts":"2026-11-30T12:00:00.000Z","origin":"https://api.example.com","network":"eip155:84532",
 "asset":"0x036C…","amount":"10000","payTo":"0x…","scheme":"exact","x402Version":2,
 "decision":"allow","approvedBy":"policy","status":"settled","transaction":"0x…",
 "policyHash":"sha256:e51c…35ba","rule":"limits[0]"}
```

`policyHash` (`Receipt.policy_hash`) is the policy the payment was decided under: `"sha256:"` and the SHA-256 of the policy document's RFC 8785 canonical JSON, `null` members dropped (spec 4.1), computed once when the policy is loaded (`Policy.policy_hash`). `rule` is the limit rule that decided, `limits[i]` (zero-based): for `allow` the rule the payment stayed within, for `ask` the rule whose `askAbove` it crossed, from the decision made again after the human approved. With both, any payment can be replayed to the rule that let it through. Receipts written by plug402 0.1 have neither field (`None`).

A receipt is written `pending` before the paid request is sent, so concurrent requests count it against the limits. Then:

- `settled` when `PAYMENT-RESPONSE` says `success: true`, whatever the HTTP status (money moved);
- `failed` when it says `success: false`, on a non-2xx response without `PAYMENT-RESPONSE` (a second `402` included), or on a transport error before any response;
- still `pending` (and still counting) on `success: false` with `errorReason: "settlement_pending"` (the transaction is recorded) and on a 2xx response without `PAYMENT-RESPONSE`.

`ts` is when the payment was decided and never changes; `network` is always CAIP-2, also for v1 payments, so v1 and v2 share one budget. The JSONL file is append-only (the last line per `id` wins) and is created with mode `0600`.

Receipts hold the **origin only** (scheme, host, port). They never hold the full URL, query, headers, bodies, signatures, payloads or keys.

## Errors and limits

| Error | When | Signed? |
|---|---|---|
| `PaymentDenied` | no offered entry is allowed (or approved); `.entries` gives `(index, reason)` for every entry, `.approval` says `"rejected"` or `"no-callback"` | never |
| `PaymentFailed` | the paid retry came back `402` again; `.receipt_id`, `.response` | once, never twice |
| `PaymentError` | a malformed `402`, or the payment could not be created | — |

Reason codes come from the spec: `invalid-requirement`, `scheme-not-allowed`, `unsupported`, `network-not-allowed`, `payto-not-allowed`, `no-limit`, `over-per-request`, `over-daily`, `rate-limited`, `needs-approval`, and `insecure-origin`. `unsupported` also covers entries this client cannot pay (no signer for the chain family, a scheme, transfer method, payment flow or Solana transaction version it does not implement); those carry a free-text `detail`, e.g. `DeniedEntry(index=0, reason="unsupported", detail="no Solana signer configured")`.

A request is retried **once**. A `402` without x402 payment requirements is returned to you unchanged. A request that already carries a payment header is not paid again.

## How "nothing is signed before the policy allows it" holds

1. plug402 reads the `402` itself, decides every entry with the policy, and picks one (asking you if needed). On a deny it raises `PaymentDenied` and the official client is never called.
2. It hands the official `x402Client`/`x402ClientSync` a `PaymentRequired` that contains **only the approved entry**, so the official selection cannot pick anything else.
3. Every official client plug402 builds carries a `before_payment_creation` hook, the official hook that runs before the scheme's `create_payment_payload`. It aborts unless plug402 issued a single-use permit for exactly that requirement. Calling the official client directly, or trying to sign twice for one `402`, is refused.

plug402's policy replaces the official SDK's own spend controls (default-asset allowlist and $1 cap), which it turns off on the clients it builds: the plug402 policy is explicit and default-deny.

## Development

```sh
cd python
uv venv .venv && uv pip install --python .venv/bin/python -e ".[all]" pytest ruff build
.venv/bin/python -m pytest          # offline: policy, selection, signing vectors, mock x402 server
.venv/bin/ruff check src tests && .venv/bin/ruff format --check src tests
```

Tests are offline: an in-process mock x402 server (v1 and v2, EVM and Solana) and the shared vectors in `spec/vectors/`. Tests use public test keys only (Anvil/Hardhat account #0, and a Solana keypair from a seed of 32 `0x01` bytes).

End-to-end tests against Base Sepolia and Solana devnet run only with `PLUG402_E2E=1`, with keys and endpoints in a git-ignored `.env` under the names every language uses: `PLUG402_E2E_EVM_PRIVATE_KEY`, `PLUG402_E2E_EVM_URL`, `PLUG402_E2E_SOLANA_SECRET_KEY`, `PLUG402_E2E_SVM_URL` and, optionally, `PLUG402_E2E_SOLANA_RPC_URL` (see `tests/test_e2e.py`). Never use a key that holds real funds.

## License

Apache-2.0.
