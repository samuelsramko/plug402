# plug402 e2e server

A local x402 resource server for plug402's end-to-end tests. It uses the **official** TypeScript middleware (`@x402/express` 2.32, the same minor as `ts/`) and the public **testnet facilitator** `https://x402.org/facilitator`, which settles `exact` payments on Base Sepolia and Solana devnet (checked with `GET /supported`). Testnets only.

| Route | Price | Network | Paid to |
|---|---|---|---|
| `GET /evm` | 0.001 USDC (`1000` atomic) | `eip155:84532` (Base Sepolia) | `PLUG402_E2E_EVM_PAYTO` |
| `GET /svm` | 0.001 USDC (`1000` atomic) | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (devnet) | `PLUG402_E2E_SVM_PAYTO` |
| `GET /health` | free | | |

It listens on `127.0.0.1` only (plug402 pays loopback `http:` without `allowHttp`). x402 v2 only: the official 2.32 server packages have no v1 server scheme, so v1 stays covered by each language's in-process mock server.

## Run

```sh
cd e2e/server
npm ci --ignore-scripts
npm start            # http://127.0.0.1:4021
```

The server reads only the two public receiver addresses, `PLUG402_E2E_EVM_PAYTO` and `PLUG402_E2E_SVM_PAYTO`, from the environment or the repository root `.env`. It never loads a key. Optional settings:

| Variable | Default | |
|---|---|---|
| `PORT` | `4021` | |
| `FACILITATOR_URL` | `https://x402.org/facilitator` | |
| `MAX_SETTLEMENTS` | `20` | refuses to settle more than this many payments per run (a spend cap) |

The log shows each verify and settle result, the facilitator's error reason when there is one, and the public transaction id. It never shows a payment payload or a header.

## Before the first run

- **Payers** (the keys in the root `.env`): Base Sepolia USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`) for `PLUG402_E2E_EVM_PRIVATE_KEY` and devnet USDC (`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`) for `PLUG402_E2E_SOLANA_SECRET_KEY`, from a testnet faucet. Neither needs ETH or SOL: the facilitator pays the gas (EIP-3009) and the Solana fee.
- **Solana receiver**: `PLUG402_E2E_SVM_PAYTO` needs a devnet USDC token account. Without one the facilitator refuses the payment with `invalid_exact_svm_recipient_ata_missing` (the `exact` transfer does not create it). Create it once, for example with `spl-token create-account 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU --owner <PLUG402_E2E_SVM_PAYTO> --fee-payer <devnet keypair> --url devnet`.

## Run the e2e tests against it

With the server running, each language reads its keys from the root `.env` (or the environment) and the URLs from the environment:

```sh
export PLUG402_E2E=1 PLUG402_E2E_EVM_URL=http://127.0.0.1:4021/evm PLUG402_E2E_SVM_URL=http://127.0.0.1:4021/svm

(cd ts && npm run build && node --test test/e2e.test.mjs)
(cd python && .venv/bin/python -m pytest -s tests/test_e2e.py)
(cd rust && cargo test --all-features --test e2e -- --nocapture --test-threads=1)
(cd kotlin && ./gradlew :plug402-okhttp:test --tests '*TestnetE2eTest' --rerun)
```

Each language pays `/evm` and `/svm` once (0.002 USDC in all) under a policy of at most 0.10 USDC a request, checks the `200`, the settled receipt and that its transaction id is the one in `PAYMENT-RESPONSE`, and runs one denial: a policy with `maxPerRequest` `999` is refused with `over-per-request` before anything is signed. The Kotlin test prints its transaction ids to the test report (`plug402-okhttp/build/test-results/test/`).
