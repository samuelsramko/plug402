# plug402 (TypeScript)

Pay for [x402](https://github.com/x402-foundation/x402) `402 Payment Required` resources with the signer you already have (viem, ethers, Solana Kit or web3.js), under a **spend policy** you control, with a **receipt** for every payment.

plug402 is a thin layer on the official x402 SDK (`@x402/core`, `@x402/fetch`, `@x402/evm`, `@x402/svm`). The SDK does the wire format and the signing. plug402 adds the adapters, the policy and the receipts, and makes sure **nothing is signed before the policy allows it**.

- x402 **v2** and **v1**, scheme `exact`.
- EVM (`eip155:*`, EIP-3009 `transferWithAuthorization`) and Solana (`solana:*`, a partially signed transaction that the facilitator completes as fee payer).
- Node.js 20.18 or later. ESM with types. No install scripts.

> Status: v0.1, in development. Use testnets.

## Install

```sh
npm install plug402
# plus the SDK you already use: viem, ethers, @solana/kit or @solana/web3.js
```

## Quick start

```ts
import { wrapFetch } from "plug402";
import { toX402Signer } from "plug402/viem";
import { privateKeyToAccount } from "viem/accounts";

const pay = wrapFetch(fetch, { signers: { evm: toX402Signer(privateKeyToAccount(KEY)) }, policy });
const res = await pay("https://api.example.com/paid"); // a 402 is paid once, within the policy
```

## Adapters

**viem** (`plug402/viem`): extend a wallet client.

```ts
import { x402Actions } from "plug402/viem";
const client = createWalletClient({ account, chain: baseSepolia, transport: http() })
  .extend(x402Actions({ policy }));
const res = await client.x402.fetch("https://api.example.com/paid");
```

`toX402Signer(accountOrWalletClient)` turns a local account, or a wallet client with a local or JSON-RPC account, into the SDK's `ClientEvmSigner`.

**ethers** (`plug402/ethers`): v6 `Signer.signTypedData`, or v5 `_signTypedData`.

```ts
import { fromEthersSigner } from "plug402/ethers";
const evm = await fromEthersSigner(new Wallet(KEY, provider));
const pay = wrapFetch(fetch, { signers: { evm }, policy });
```

The adapter drops `EIP712Domain` from the types and keeps only the types reachable from the primary type, because ethers derives the domain type and infers the primary type itself.

**Solana Kit** (`plug402/kit`): a client plugin.

```ts
import { x402 } from "plug402/kit";
const client = createClient({ payer: signer }).use(x402({ policy }));
const res = await client.x402.fetch("https://api.example.com/paid");
```

It signs with `options.signer`, else the client's `identity`, else its `payer`.

**web3.js v1** (`plug402/web3js`): a `Keypair`, or a wallet-adapter-style wallet.

```ts
import { fromWeb3jsKeypair, fromWeb3jsWallet } from "plug402/web3js";
const svm = await fromWeb3jsKeypair(Keypair.fromSecretKey(secret)); // or fromWeb3jsWallet(wallet)
const pay = wrapFetch(fetch, { signers: { svm }, policy, svm: { transactionVersions: [0] } });
```

`fromWeb3jsWallet` refuses a wallet that changes the transaction message. web3.js v1 reads version-0 transactions only, hence `transactionVersions: [0]`. The adapters target web3.js 1.x (`^1.95`); the Kit-based web3.js 3.x is untested.

Pass both signers to pay on either chain: `signers: { evm, svm }`. Solana options for the official client (`rpcUrl`, `transactionVersions`) go in `svm`.

## Spend policy

The policy format is shared by every plug402 language: [`spec/README.md`](../spec/README.md#3-spend-policy) and [`spec/policy.schema.json`](../spec/policy.schema.json). `wrapFetch` validates it up front (`parsePolicy`, or `loadPolicy(path)` for a file).

```json
{
  "version": 1,
  "networks": ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
  "payTo": null,
  "limits": [
    { "network": "eip155:84532", "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "maxPerRequest": "100000", "maxPerDay": "1000000", "askAbove": "50000" },
    { "network": "solana:*", "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", "maxPerRequest": "100000" }
  ],
  "maxPaymentsPerMinute": 30
}
```

- **Default deny.** A payment that no limit rule covers is refused.
- **HTTPS only by default.** For an `http:` origin whose host is not `localhost`, `127.0.0.1` or `::1`, every entry is refused with `insecure-origin`. Set `"allowHttp": true` to allow it.
- `payTo` (an allowlist, or `null` for any) also applies to every Solana `extra.splits[].payTo`.
- Amounts are atomic units as decimal strings (`"100000"` is 0.10 USDC) and are compared as `BigInt`.
- Each `accepts` entry gets `allow`, `ask` or `deny` with a reason code. plug402 pays the first `allow` in the server's order. If there is none, it calls `approve` with the first `ask`:

```ts
const pay = wrapFetch(fetch, {
  signers, policy,
  approve: ({ amount, asset, network, payTo, origin }) => confirm(`Pay ${amount} to ${payTo} for ${origin}?`),
});
```

Only `true` approves. Without a callback, `ask` means no.
After approval the entry is decided again with the current state, because the limits may have filled while you decided.
- An entry the policy would pay but this client cannot (no signer for its chain, or a term it does not implement) is refused with `unsupported` and a `detail`.
- If nothing can be paid, `PaymentDenied` is thrown with `entries: [{ index, reason, detail? }]` for every entry, and nothing is signed.

## Receipts

Every payment gets a receipt in the ledger. The default ledger is in memory (`pay.ledger`). For a file, use `new JsonlLedger("receipts.jsonl")`: one JSON object per line, mode 0600, and the last line for an `id` wins.

```json
{"v":1,"id":"5f0c…","ts":"2026-11-30T12:00:00.000Z","origin":"https://api.example.com","network":"eip155:84532","asset":"0x036C…","amount":"10000","payTo":"0x…","scheme":"exact","x402Version":2,"decision":"allow","approvedBy":"policy","status":"settled","transaction":"0x…","policyHash":"sha256:e51c…35ba","rule":"limits[0]"}
```

- `policyHash` is the policy the payment was decided under: `"sha256:"` and the SHA-256 of the policy's RFC 8785 canonical JSON (`null` members dropped; spec section 4.1), computed once by `wrapFetch` (`pay.policyHash`, or `policyHash(policy)`). `rule` is the limit rule that decided, `limits[i]` (zero-based): for `allow` the rule the payment stayed within, for `ask` the rule whose `askAbove` it crossed, from the decision made again after the human approved. Receipts written by plug402 0.1 have neither field.
- A receipt is written `pending` before the paid request is sent, so concurrent requests count it. Then:
  - `settled` when the settlement header (`PAYMENT-RESPONSE`, v1 `X-PAYMENT-RESPONSE`) says `success: true`, whatever the HTTP status;
  - stays `pending`, with the transaction recorded, on `success: false` with `errorReason: "settlement_pending"`;
  - `failed` on any other `success: false`, a non-2xx response without the header, a second `402`, or a transport error;
  - stays `pending` on a 2xx without the header, and keeps counting toward the limits.
- `ts` is when the payment was decided and never changes. `origin` is the scheme, host and port (default ports dropped) of the URL that answered `402`. Receipts never hold URLs, queries, headers, bodies, signatures or payloads. v1 payments store the CAIP-2 network.
- Daily budgets use non-failed receipts on the current UTC day for the same network and asset. The rate limit counts non-failed receipts with `now - ts < 60 s`.
- A ledger is any object with `put(receipt)` and `list()`, sync or async.

## Errors

- `PaymentDenied`: nothing could be paid under the policy. Nothing was signed.
- `PaymentFailed`: the server answered `402` again after the payment. plug402 does not pay a second time. The error has `status`, `reason` (the server's error code), `receiptId` and `response`.
- A `402` without x402 data (no `PAYMENT-REQUIRED` header and no v1 JSON body) is returned to you unchanged. A malformed `PAYMENT-REQUIRED` header is an error.

## How the policy runs before signing

`wrapFetch` builds an official `x402Client` per request and uses its hooks ([@x402 2.32.0 source](https://github.com/x402-foundation/x402/blob/e35bf8846f3e40f584f7235ea96c0841cb597b27/typescript/packages/core/src/client/x402Client.ts#L545-L570)):

1. [`x402HTTPClient.onPaymentRequired`](https://github.com/x402-foundation/x402/blob/e35bf8846f3e40f584f7235ea96c0841cb597b27/typescript/packages/core/src/http/x402HTTPClient.ts#L62-L85) runs after the 402 is parsed and before any payload exists. Here plug402 decides every entry, asks for approval, writes the `pending` receipt, or throws `PaymentDenied`.
2. `registerPolicy` and the requirements selector narrow `accepts` to exactly the approved entry.
3. `onBeforePaymentCreation` runs right before the scheme signs. It aborts unless the selected entry is the approved one and this request has not been paid yet.

The SDK's own default spend controls are turned off (`setSpendControls(false)`), because the plug402 policy replaces them.

## Limits (v0.1)

- Scheme `exact` only. EVM uses EIP-3009 only. The policy refuses `extra.assetTransferMethod` other than `eip3009` (Permit2 and others) and an `extra.paymentFlow` other than `authorization`, `upfront` or `escrow` with `unsupported`. A JSON `null` counts as absent.
- Solana `extra.splits` and `extra.ataCreationRequired: true` are refused with `unsupported`, after the `payTo` allowlist check, because the official client in `@x402/svm` 2.32 does not build them yet.
- Entries on a chain without a signer, or on a Solana transaction version this client and the facilitator do not share, are refused with `unsupported` and a `detail`.
- v1 networks: `base`, `base-sepolia`, `solana`, `solana-devnet`. Receipts store the CAIP-2 id.
- `JsonlLedger` serializes writes within one process. It does not coordinate several processes that share one file.
- The main entry runs in browsers too, except `JsonlLedger` and `loadPolicy`, which need Node.js.

## Development

```sh
npm ci --ignore-scripts
npm test               # build + all offline tests (an in-process mock x402 server, a mock Solana RPC)
npm run typecheck      # also type-checks the README examples (test/types)
npm run vectors        # regenerate spec/vectors/{evm-exact,svm-exact,selection}.json
npm run vectors:check  # fail if the committed vectors are stale
PLUG402_E2E=1 npm run test:e2e   # Base Sepolia and Solana devnet; keys in a git-ignored .env (see .env.example)
```

## License

Apache-2.0
