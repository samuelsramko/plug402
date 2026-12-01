# plug402

**x402 payments for the blockchain SDK you already use.** Plug-and-play add-ons for TypeScript, Python, Rust and Kotlin that let your HTTP client pay for `402 Payment Required` resources with the signer you already have — viem, ethers, Solana Kit or web3.js, web3.py or eth-account, alloy or solana-sdk, web3j or sol4k — under a **spend policy** you control.

> Status: **v0.1 in development.** Not yet published to any registry. Testnets only.

## Why

[x402](https://github.com/x402-foundation/x402) is the open standard for paying for HTTP resources with stablecoins. Official SDKs exist for some languages, built around specific libraries. plug402 meets developers where they are:

| Language | Plugs into | HTTP clients |
|---|---|---|
| TypeScript | viem, ethers v6, @solana/kit, @solana/web3.js v1 | fetch |
| Python | web3.py, eth-account, solders | httpx, requests |
| Rust | alloy, solana-sdk | reqwest (reqwest-middleware) |
| Kotlin / JVM / Android | web3j, sol4k | OkHttp (and Retrofit), Ktor |

Every add-on enforces the same **spend policy** — maximum per request, daily budget, allowed networks, assets and recipients, a rate limit, and an optional human approval above a threshold — and writes a **receipt** for every payment: what was paid, to whom, and who approved it (the policy or a human). The x402 spec leaves client-side budgets out on purpose; plug402 puts them in.

## Layout

- `spec/` — the contract all four languages implement: wire format summary, spend policy and its JSON schema, receipts, and conformance vectors.
- `ts/`, `python/`, `rust/`, `kotlin/` — one add-on family per language.
- `e2e/server/` — a local x402 resource server (official `@x402/express`, testnet facilitator) for the optional end-to-end tests on Base Sepolia and Solana devnet.

## License

Apache-2.0, like x402 itself.
