# plug402: project rules

plug402 is the client (paying) side of x402, as add-ons to the blockchain SDKs developers already use, in TypeScript, Python, Rust and Kotlin. Open source (Apache-2.0), public repo.

## Hard rules

- **`spec/` is the contract.** Change the spec first, then every language. `spec/vectors/` must pass in all four languages. Where the spec and the official x402 spec differ on the wire format, the official spec wins: fix ours.
- **Testnets and public test keys only.** Tests use the well-known Anvil/Hardhat account #0 key and a Solana keypair from a fixed seed. Never a key that holds real funds, never mainnet in tests.
- **Secrets stay local.** Real keys only in a git-ignored `.env`, never committed, never printed, never logged. Check that a secret exists with `grep -c '^NAME=' .env`.
- **Receipts are minimal.** Origin only (scheme, host, port) — never full URLs, queries, headers, bodies, signatures or payloads.
- **Default deny.** A payment no policy limit covers is refused. Nothing is signed before the policy allows it.
- **Offline tests.** Unit and conformance tests use an in-process mock x402 server. Network tests (testnets) run only with `PLUG402_E2E=1`.
- **Build on the official SDKs where they exist** (TypeScript `@x402/*`, Python `x402`); implement the protocol ourselves only where none exists (Rust, Kotlin/JVM). Minimal dependencies otherwise; no install scripts.
- **No attribution lines** (no Co-Authored-By or similar) in commits or PRs.
- Each language lives in its own directory with its own CI workflow file (`.github/workflows/<lang>.yml`).

## Publishing (later, not in v0.1 development)

npm with provenance (trusted publishing), PyPI trusted publishing, crates.io trusted publishing (first release by hand), Maven Central under `io.github.samuelsramko`.
