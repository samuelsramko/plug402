# Testnet end-to-end results

Real payments made by each plug402 add-on through `e2e/server/` (the official `@x402/express` middleware with the public x402.org testnet facilitator). Every payment is 0.001 USDC (1000 atomic units), and every transaction was checked on-chain: a successful transaction with exactly one USDC transfer from the payer to the receiver.

**Run of 2026-12-01** · payer `0xb703965e187AB96629afCf9af7543586a5A8e474` (Base Sepolia) and `AcDJiysnijeJ1fqDZXvVeoBRcScf7bXEKmskzYCcz3xL` (Solana devnet) · testnet funds only.

| Add-on | Base Sepolia (`eip155:84532`) | Solana devnet |
|---|---|---|
| TypeScript | [0xd543b709…9386](https://sepolia.basescan.org/tx/0xd543b7090c34775386759bc8f2e90fb46ce8b7b14b411b3c8a42a9d9df2c9386) | [AEJvdwpN…B9TT](https://explorer.solana.com/tx/AEJvdwpNYfa4aawvYwDxo28FWimxd47NN4oGAMhaYARh1DLhJ4bcRdX4PQQzfrkTEQaZNYo4vKW75mEbRv5B9TT?cluster=devnet) (tx v1) |
| Python | [0x2325e0b8…0cc5](https://sepolia.basescan.org/tx/0x2325e0b85732a052cfecd0da40c8f2ceee1a53a0fbfa48a2168db374a8c20cc5) | [3ePGrwvd…dd5f](https://explorer.solana.com/tx/3ePGrwvdr9Bncvj1uam5UszAfSMdU4HUpuXA9xrMJvKWXABTzJXEqGnx3fB6fDxE9zftfryizqSLfhw3z9jSdd5f?cluster=devnet) (tx v1) |
| Rust | [0x94901068…31e5](https://sepolia.basescan.org/tx/0x94901068a70106e3aae2426d260ac37108808a48c1b7213c500e7e681d3531e5) | [2XctL7t6…oovh](https://explorer.solana.com/tx/2XctL7t6J3yKTbFp6xNhBbWJ99KNqPqU1qqDY8rM1Kmi3gHT7z52wEJVwskMrV9w84z4ygk3eu96vxvCBxUSoovh?cluster=devnet) (tx v1) |
| Kotlin | [0xb36c25e3…d488](https://sepolia.basescan.org/tx/0xb36c25e37d1e16ec0b8d659ce97412ab94d400073f268ba52a673cdd2fb3d488) | [5QdPynhV…xddnv](https://explorer.solana.com/tx/5QdPynhV74wL38Wc3BrY5nxZr3CVJcosyZBiJ66CqSXtCKpB3XotTgfCA8cTr5ymzt4BQ4nkRKGkZ5rT6Ljxddnv?cluster=devnet) (tx v0) |

**Refusals.** Each add-on also ran with a policy whose `maxPerRequest` (999) is below the price (1000). Each raised its `PaymentDenied` error with the single reason `over-per-request`; only the unpaid request was sent, nothing was signed, the ledger stayed empty and the server saw no verify or settle.

**Notes.**
- The Solana receiver needed a USDC token account before it could be paid; the first attempt was refused at verify with `invalid_exact_svm_recipient_ata_missing` and moved no funds. See `e2e/server/README.md`.
- The facilitator advertises Solana transaction versions 0 and 1. TypeScript, Python and Rust built version 1, Kotlin built version 0; both settled.

Reproduce: start `e2e/server/` and run each language's e2e tests with `PLUG402_E2E=1` and the variables listed in `spec/README.md` §5 (testnet keys in a git-ignored `.env`).
