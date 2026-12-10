# plug402 for Kotlin, JVM and Android

x402 payments for the HTTP client and blockchain SDK you already use. When a request comes back
`402 Payment Required`, plug402 reads the payment requirements, checks them against your **spend
policy**, signs with your existing **web3j** or **sol4k** key (or any signer you plug in), retries
the request once with the payment and writes a **receipt**.

> Status: v0.1 in development. Not published yet. Testnets only.

There is no published Kotlin/JVM x402 v2 SDK, so this package implements the client side of x402
**v2** (and v1 responses) for the `exact` scheme itself, following the official specs
([x402-specification-v2](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md),
the [v2](https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/http.md) and
[v1](https://github.com/x402-foundation/x402/blob/main/specs/transports-v1/http.md) HTTP transports,
[exact on EVM](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md) and
[exact on Solana](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_svm.md)).
It is checked against signing vectors generated with the official TypeScript SDK
(`spec/vectors/evm-exact.json`, `svm-exact.json`): signatures, Solana message bytes and payment
headers match byte for byte.

## Modules

| Artifact (`io.github.samuelsramko:…`) | What it is | Depends on |
|---|---|---|
| `plug402-core` | Policy, receipts, ledgers, x402 v2/v1 wire format, `exact` on EVM (EIP-3009) and Solana, the transport-independent `X402Client`, signer interfaces | kotlinx-serialization-json |
| `plug402-okhttp` | `X402Interceptor` for OkHttp, and so Retrofit | OkHttp 5 |
| `plug402-ktor` | `X402Payments` Ktor client plugin | Ktor 3 client |
| `plug402-web3j` | `Web3jEvmSigner` from web3j `Credentials` | web3j `crypto` 4.12+ (Java 17) |
| `plug402-sol4k` | `Sol4kSolanaSigner` from a sol4k `Keypair`, `Sol4kSolanaRpc` from a `Connection` | sol4k 0.9 |

```kotlin
// build.gradle.kts (once published)
dependencies {
    implementation("io.github.samuelsramko:plug402-okhttp:0.1.0")   // or plug402-ktor
    implementation("io.github.samuelsramko:plug402-web3j:0.1.0")    // and/or plug402-sol4k
}
```

Requirements: JVM 11+ (core, okhttp, ktor, sol4k are compiled to Java 11 bytecode against the JDK 11
API); `plug402-web3j` needs Java 17 because web3j 4.12+ does (on Android: AGP 8+). Kotlin 2.2+ in
consuming projects. Android: minSdk 26 (it uses `java.time`, `java.nio.file` and
`java.util.Base64`), or core library desugaring.

## OkHttp (and Retrofit) with web3j

```kotlin
val policy = SpendPolicy.fromFile(Path.of("plug402-policy.json"))
val x402 = x402Client(policy) {
    evmSigner(Web3jEvmSigner(credentials))            // your existing web3j Credentials
    ledger(JsonlFileLedger(Path.of("receipts.jsonl")))
    approval { req -> askTheUser("Pay ${req.amount} to ${req.payTo} for ${req.origin}?") }
}

val http = OkHttpClient.Builder().x402(x402).build()   // = addInterceptor(X402Interceptor(x402))
http.newCall(Request.Builder().url("https://api.example.com/premium").build()).execute().use { r ->
    println(r.body.string())
}

// Retrofit: give it the same OkHttpClient.
val api = Retrofit.Builder().baseUrl("https://api.example.com/").client(http).build()
```

From Java:

```java
X402Client x402 = X402Client.builder(SpendPolicy.fromFile(Path.of("plug402-policy.json")))
        .evmSigner(Web3jEvmSigner.fromPrivateKey(System.getenv("PLUG402_EVM_PRIVATE_KEY")))
        .build();
OkHttpClient http = new OkHttpClient.Builder().addInterceptor(new X402Interceptor(x402)).build();
```

## Ktor with sol4k

```kotlin
val x402 = x402Client(policy) {
    solanaSigner(Sol4kSolanaSigner(keypair))                  // your existing sol4k Keypair
    solanaRpc(Sol4kSolanaRpc(Networks.SOLANA_DEVNET, Connection(RpcUrl.DEVNET)))
}
val http = HttpClient(CIO) { install(X402Payments) { client = x402 } }
val text = http.get("https://api.example.com/premium").bodyAsText()
```

The RPC is only used when the 402 has no `extra.recentBlockhash`, for mints plug402 does not know
(USDC on Solana mainnet and devnet are built in; add others with `mintInfo(network, mint, info)`),
and to skip creating a recipient's token account that already exists.

## What happens on a 402

1. Read the requirements: v2 `PAYMENT-REQUIRED` header (base64 JSON) or a v1 JSON body. A 402
   without x402 data goes back to the caller unchanged; a malformed `PAYMENT-REQUIRED` throws
   `X402ProtocolException`.
2. Decide **every** `accepts` entry against the policy and the ledger, in the server's order
   ([spec 3.1/3.2](../spec/README.md#3-spend-policy)). Over plain `http:` to a host that is not
   loopback, every entry is denied with `insecure-origin` unless the policy sets `allowHttp`. Pay
   the first `allow`; if there is none, ask the approval callback about the first `ask`, and pay
   it if approved and still within limits when decided again. Otherwise throw `PaymentDenied`
   with each entry's index and reason. **Nothing is signed before the policy allows it.**
3. Write a `pending` receipt (so concurrent requests count it), then sign:
   - EVM: EIP-712 `TransferWithAuthorization` (EIP-3009), valid from `0` (v2) or `now - 600` (v1)
     until `now + maxTimeoutSeconds`, a random 32-byte nonce.
   - Solana: a version-0 transaction with fee payer `extra.feePayer`, `SetComputeUnitLimit`,
     `SetComputeUnitPrice` (1 µlamport), `CreateIdempotent` for recipients marked
     `ataCreationRequired`, one `TransferChecked` per payment leg (`extra.splits` supported) and a
     Memo (`extra.memo` or a random 16-byte hex nonce), signed by the payer only; the fee payer's
     signature slot stays empty for the facilitator.
4. Retry **once** with `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1).
5. Update the receipt from `PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE` (spec 3.3): `settled` (with
   the transaction) on `success: true` whatever the HTTP status; `failed` on `success: false`, a
   non-2xx response without a settlement response, or a transport error; still `pending` (and
   counting) on a 2xx without a settlement response or on `errorReason: "settlement_pending"`. A
   second 402 throws `PaymentRejected`; the request is never paid again automatically.

## Spend policy

A JSON document ([`spec/policy.schema.json`](../spec/policy.schema.json)), loaded with
`SpendPolicy.fromJson(...)` / `fromFile(...)` or built with the `SpendPolicy(...)` constructor.
**Default deny**: a payment no limit rule covers is refused. Amounts are atomic units as decimal
strings and are compared as `BigInteger`.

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
      "maxPerRequest": "100000" }
  ],
  "maxPaymentsPerMinute": 30,
  "allowHttp": false
}
```

`maxPerDay` counts today's (UTC) receipts for the same network and asset that are not `failed`
(per asset, even under a `*` rule); `maxPaymentsPerMinute` counts receipts of the last 60 seconds
across everything. A `payTo` allowlist covers the primary recipient and every Solana split
recipient (`extra.splits[].payTo`). An entry without a positive integer `maxTimeoutSeconds` is
`invalid-requirement`. `allowHttp: true` permits paying for non-loopback `http:` origins. Use
`client.decide(requestUrl, paymentRequired)` for a dry run.

An entry this client cannot pay is denied with reason `unsupported` and a `detail` text, and the
next entry is tried: a transfer method other than EIP-3009 or an unknown `paymentFlow` (decided by
the policy, step 1a), no signer for its chain, a Solana `transactionVersions` without `0`,
malformed splits or scheme fields. The policy runs first, so an entry it refuses keeps the policy's
reason (an `upto` entry is `scheme-not-allowed`, as in `spec/vectors/selection.json`).

## Receipts and ledgers

```json
{"v":1,"id":"5f0c…","ts":"2026-11-30T12:00:00.000Z","origin":"https://api.example.com",
 "network":"eip155:84532","asset":"0x036C…CF7e","amount":"10000","payTo":"0x2096…287C",
 "scheme":"exact","x402Version":2,"decision":"allow","approvedBy":"policy","status":"settled",
 "transaction":"0x…","policyHash":"sha256:e51c…35ba","rule":"limits[0]"}
```

`policyHash` is the policy the payment was decided under: `"sha256:"` and the SHA-256 of the
policy document's RFC 8785 canonical JSON, `null` members dropped (spec 4.1), computed once when
the policy is loaded (`SpendPolicy.policyHash`, `X402Client.policyHash`). `rule` is the limit rule
that decided, `limits[i]` (zero-based): for `allow` the rule the payment stayed within, for `ask`
the rule whose `askAbove` it crossed, from the decision made again after the human approved.
Receipts written by plug402 0.1 have neither field (null).

Origin only (scheme, host, port): never the URL path or query, headers, bodies, signatures or
payloads. `InMemoryLedger` is the default; `JsonlFileLedger(path)` appends one line per change (the
last line for an id wins), creates the file owner-readable only, fails closed on a corrupt line and
tolerates an interrupted last line. Implement `Ledger` to store receipts elsewhere (a database, a
shared budget). Share one `X402Client` per budget: the decision and the `pending` write are atomic
within a client, not across clients that share a ledger.

## Signers: plug in any key store

```kotlin
interface EvmTypedDataSigner { val address: String; fun signTypedData(typedData: Eip712TypedData): String }
interface SolanaSigner { val publicKey: String; fun signMessage(message: ByteArray): ByteArray }
```

`Eip712TypedData` gives both the `eth_signTypedData_v4` JSON (`toJson()`) for wallets and remote
signers, and the 32-byte digest (`hash()`) for HSM/KMS keys:
`EvmTypedDataSigner.fromDigestSigner(address) { digest -> kms.sign(digest) }` (65-byte `r‖s‖v`).
`Web3jEvmSigner` cross-checks web3j's digest against plug402's own encoder before signing.
`SolanaSigner.signMessage` receives the serialized version-0 message and returns the payer's
64-byte ed25519 signature. Signers are called only after the policy allowed the payment, possibly
on a background thread, and may block.

### Android notes

- Everything except `plug402-web3j` is Java 11 bytecode against the JDK 11 API; minSdk 26.
  `plug402-web3j` is Java 17 bytecode, which needs Android Gradle Plugin 8+. The OkHttp interceptor runs on OkHttp's threads, so a signer may block (for example while a
  wallet app asks the user); the Ktor plugin calls signer, approval callback and ledger on
  `Dispatchers.IO`.
- The Android Keystore has no secp256k1 keys. For EVM, use a wallet (WalletConnect,
  `eth_signTypedData_v4` with `toJson()`), a remote/KMS signer (`fromDigestSigner`), or web3j
  credentials whose key you keep encrypted under a Keystore key.
- **Mobile Wallet Adapter (Solana): x402 needs sign-only.** The facilitator is the fee payer and
  submits the transaction, so the wallet must sign without sending. In MWA 2.0 sign-only
  (`sign_transactions`, feature `solana:signTransactions`) is a deprecated, optional feature next
  to the mandatory sign-and-send; check `get_capabilities` before relying on it. `sign_messages`
  cannot be used: wallets reject payloads that parse as a transaction message. An MWA
  `SolanaSigner` sends the transaction (fee payer slot empty) to `sign_transactions` and returns
  the signature from the payer's slot; it must fail if the wallet changed the message (for example
  by adding assertion instructions), because that signature would not match the message plug402
  sends. Some wallets also warn about or refuse transactions whose fee payer is another account.
- Use `JsonlFileLedger(context.filesDir.toPath().resolve("receipts.jsonl"))` to keep receipts in
  app-private storage.

## Errors

All are `IOException`s, as OkHttp and Ktor expect: `PaymentDenied` (nothing payable; per-entry
index, decision and reason; nothing signed), `PaymentRejected` (the server answered 402 to the
paid retry), `PaymentSigningException` (building or signing failed; the receipt is `failed`),
`X402ProtocolException` (a malformed `PAYMENT-REQUIRED` or v1 body).

## Limits of v0.1

- `exact` only; EVM transfer method EIP-3009 only (no Permit2, no ERC-7710); no `upto`,
  `batch-settlement`, `auth-capture`; no MCP/A2A transports, no server side.
- Solana: builds version-0 transactions only (the spec requires version 0; version 1 is optional
  and not built, so a requirement advertising only version 1 is `unsupported`), no address lookup
  tables; recipients' token accounts are created only when the server marks them
  `ataCreationRequired`.
- v1: network names `base`, `base-sepolia`, `solana`, `solana-devnet` only.
- `JsonlFileLedger` keeps its state in memory: one ledger per file per process. A ledger shared
  across processes is not part of v0.1.
- Not yet published to Maven Central. The POM, sources and javadoc jars are configured; publishing
  will use the vanniktech `gradle-maven-publish-plugin`.

## Development

```sh
cd kotlin
./gradlew build          # all modules, all offline tests (JDK 17 or 21)
./gradlew :plug402-web3j:test -Pplug402.web3jTestVersion=6.1.0   # web3j 6.x at runtime (JDK 21)
PLUG402_E2E=1 ./gradlew :plug402-okhttp:test --tests '*E2e*'      # testnets, keys from .env
```

Tests run offline: all `spec/vectors` (policy, selection, EVM and Solana signing vectors from the
official TypeScript SDK) and an in-process mock x402 server (`plug402-testkit`) that verifies each
payment independently of plug402's code (web3j's EIP-712 encoder and ecrecover; the JDK's Ed25519
and sol4k's address derivation), over OkHttp `MockWebServer` and Ktor `MockEngine`, for v2 and v1,
EVM and Solana. Test keys are public only: Anvil/Hardhat account #0 and Solana keypairs from fixed
seeds.

The end-to-end tests read `PLUG402_E2E_EVM_PRIVATE_KEY`, `PLUG402_E2E_EVM_URL`,
`PLUG402_E2E_SOLANA_SECRET_KEY`, `PLUG402_E2E_SVM_URL` and optionally `PLUG402_E2E_SOLANA_RPC_URL`
from a git-ignored `.env` (repo root or `kotlin/`). Their policy allows Base Sepolia and Solana
devnet USDC only. Never use a key that holds real funds.

## License

Apache-2.0.
