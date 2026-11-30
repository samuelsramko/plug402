#!/usr/bin/env node
// Generates spec/vectors/evm-exact.json, svm-exact.json and selection.json.
//
// Signing vectors come from the official x402 TypeScript SDK (@x402/core,
// @x402/evm, @x402/svm) with public test keys, a fixed clock, fixed random
// bytes and a mock Solana RPC; nothing touches the network. Selection vectors
// are written by hand below and checked against plug402's implementation
// (run `npm run build` first; `npm run vectors` does both).
//
// Usage: node scripts/gen-vectors.mjs [--check]
//   --check  compare with the committed files instead of writing them.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

import { x402Client, x402HTTPClient } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { ExactEvmSchemeV1 } from "@x402/evm/exact/v1/client";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { ExactSvmSchemeV1 } from "@x402/svm/exact/v1/client";
import { getAddress, hashTypedData, recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  address,
  createKeyPairSignerFromPrivateKeyBytes,
  getAddressEncoder,
  getBase58Decoder,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  signatureBytes,
  verifySignature,
} from "@solana/kit";

import { parsePolicy, selectRequirement, normalizeRequirement, sameAddress } from "../dist/index.js";
import {
  MOCK_RPC_URL,
  TOKEN_PROGRAM,
  b64,
  blockNetwork,
  createSolanaRpcMock,
  fixClock,
  fixRandomness,
  hex,
  range,
} from "../test/helpers/offline.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const vectorsDir = join(here, "..", "..", "spec", "vectors");
const CHECK = process.argv.includes("--check");

// ---------------------------------------------------------------------------
// Shared fixtures (public test values only)
// ---------------------------------------------------------------------------

export const EVM_PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // Anvil/Hardhat #0
export const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const USDC_SOLANA_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const NOW = 1796040000; // 2026-11-30T12:00:00Z
const EVM_NONCE = range(0x00, 32); // 0x000102...1f
const MEMO_NONCE = range(0xa0, 16); // a0a1...af
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const BLOCKHASH = getBase58Decoder().decode(range(0x07, 32));
const RESOURCE = {
  url: "https://api.example.com/premium-data",
  description: "Access to premium market data",
  mimeType: "application/json",
};

async function solanaAddressFromSeed(byte) {
  return (await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(byte))).address;
}

async function ata(owner, mint, tokenProgram) {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(ATA_PROGRAM),
    seeds: [enc.encode(address(owner)), enc.encode(address(tokenProgram)), enc.encode(address(mint))],
  });
  return pda;
}

/** Runs the official client: register, createPaymentPayload, encode the header. */
async function officialPayment(paymentRequired, register) {
  const client = new x402Client();
  client.setSpendControls(false);
  register(client);
  const paymentPayload = await client.createPaymentPayload(paymentRequired);
  const headers = new x402HTTPClient(client).encodePaymentSignatureHeader(paymentPayload);
  const [headerName, header] = Object.entries(headers)[0];
  return { paymentPayload, headerName, header };
}

// ---------------------------------------------------------------------------
// EVM exact (EIP-3009)
// ---------------------------------------------------------------------------

async function evmCase({ name, x402Version, requirement, chainId }) {
  const account = privateKeyToAccount(EVM_PRIVATE_KEY);
  const paymentRequired =
    x402Version === 2
      ? { x402Version: 2, error: "Payment required", resource: RESOURCE, accepts: [requirement] }
      : { x402Version: 1, error: "X-PAYMENT header is required", accepts: [requirement] };

  const restoreClock = fixClock(NOW);
  const restoreRandom = fixRandomness({ 32: EVM_NONCE });
  let result;
  try {
    result = await officialPayment(paymentRequired, client =>
      x402Version === 2
        ? client.register("eip155:*", new ExactEvmScheme(account))
        : client.registerV1(requirement.network, new ExactEvmSchemeV1(account)),
    );
  } finally {
    restoreRandom();
    restoreClock();
  }

  const { authorization, signature } = result.paymentPayload.payload;
  const domain = {
    name: requirement.extra.name,
    version: requirement.extra.version,
    chainId,
    verifyingContract: getAddress(requirement.asset),
  };
  const types = {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  };
  const message = {
    from: getAddress(authorization.from),
    to: getAddress(authorization.to),
    value: authorization.value,
    validAfter: authorization.validAfter,
    validBefore: authorization.validBefore,
    nonce: authorization.nonce,
  };
  const typed = {
    domain,
    types,
    primaryType: "TransferWithAuthorization",
    message: {
      ...message,
      value: BigInt(message.value),
      validAfter: BigInt(message.validAfter),
      validBefore: BigInt(message.validBefore),
    },
  };
  const digest = hashTypedData(typed);
  const recovered = await recoverTypedDataAddress({ ...typed, signature });
  assert.equal(recovered, account.address, `${name}: signature must recover to the payer`);
  assert.equal(authorization.nonce, hex(EVM_NONCE));
  assert.equal(Buffer.from(result.header, "base64").toString("utf8"), JSON.stringify(result.paymentPayload));

  const maxTimeout = requirement.maxTimeoutSeconds;
  assert.equal(authorization.validBefore, String(NOW + maxTimeout));
  assert.equal(authorization.validAfter, x402Version === 2 ? "0" : String(NOW - 600));

  return {
    name,
    x402Version,
    inputs: {
      privateKey: EVM_PRIVATE_KEY,
      chainId,
      now: NOW,
      nonce: hex(EVM_NONCE),
      paymentRequired,
    },
    expected: {
      payer: account.address,
      validAfter: authorization.validAfter,
      validBefore: authorization.validBefore,
      domain,
      primaryType: "TransferWithAuthorization",
      types,
      message,
      digest,
      signature,
      paymentPayload: result.paymentPayload,
      headerName: result.headerName,
      header: result.header,
    },
  };
}

async function evmVectors() {
  const base = {
    scheme: "exact",
    network: "eip155:84532",
    amount: "10000",
    asset: USDC_BASE_SEPOLIA,
    payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    maxTimeoutSeconds: 60,
    extra: { name: "USDC", version: "2" },
  };
  const cases = [
    await evmCase({ name: "v2 Base Sepolia USDC", x402Version: 2, chainId: 84532, requirement: base }),
    await evmCase({
      name: "v2 lowercase payTo and asset are checksummed in the signed message",
      x402Version: 2,
      chainId: 84532,
      requirement: {
        ...base,
        amount: "1234567",
        asset: USDC_BASE_SEPOLIA.toLowerCase(),
        payTo: "0x209693bc6afc0c5328ba36faf03c514ef312287c",
        maxTimeoutSeconds: 300,
      },
    }),
    await evmCase({
      name: "v1 base-sepolia (X-PAYMENT)",
      x402Version: 1,
      chainId: 84532,
      requirement: {
        scheme: "exact",
        network: "base-sepolia",
        maxAmountRequired: "10000",
        resource: RESOURCE.url,
        description: RESOURCE.description,
        mimeType: RESOURCE.mimeType,
        payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
        maxTimeoutSeconds: 60,
        asset: USDC_BASE_SEPOLIA,
        extra: { name: "USDC", version: "2" },
      },
    }),
  ];
  return {
    version: 1,
    description: [
      "plug402 signing vectors for x402 `exact` on EVM (EIP-3009 transferWithAuthorization), generated by ts/scripts/gen-vectors.mjs with the official @x402/evm client and the public Anvil/Hardhat account #0 key.",
      "Each case: inputs { privateKey, chainId, now (unix seconds the client reads as its clock), nonce (the 32 random bytes the client draws), paymentRequired (what the server sent: v2 PAYMENT-REQUIRED JSON, or the v1 402 body) } and expected { payer, validAfter, validBefore, domain, primaryType, types, message, digest (EIP-712 hash), signature, paymentPayload, headerName, header }.",
      "Validity window, following the official SDK: v2 validAfter = \"0\" and validBefore = now + maxTimeoutSeconds; v1 validAfter = now - 600 and validBefore = now + maxTimeoutSeconds. All are decimal strings of unix seconds.",
      "The client signs with domain { name: extra.name, version: extra.version, chainId, verifyingContract: checksum(asset) }; message.from is the payer and message.to is checksum(payTo); authorization in the payload holds the same values as decimal strings, value = amount (v2) or maxAmountRequired (v1).",
      "v2 paymentPayload = { x402Version, payload: { authorization, signature }, resource, accepted } where accepted is the chosen accepts entry unchanged and resource is copied from PaymentRequired; v1 paymentPayload = { x402Version, scheme, network, payload }.",
      "header = base64 (standard, padded) of the UTF-8 compact JSON of paymentPayload with keys in the order shown. Implementations should compare the decoded JSON structurally; byte equality of the header holds only with the same key order. v2 sends it as PAYMENT-SIGNATURE, v1 as X-PAYMENT.",
    ].join(" "),
    cases,
  };
}

// ---------------------------------------------------------------------------
// SVM exact (partially signed versioned transaction)
// ---------------------------------------------------------------------------

function readableMessage(messageBytes) {
  const compiled = getCompiledTransactionMessageDecoder().decode(messageBytes);
  const accounts = compiled.staticAccounts.map(String);
  return {
    version: compiled.version,
    header: compiled.header,
    staticAccounts: accounts,
    recentBlockhash: compiled.lifetimeToken,
    instructions: compiled.instructions.map(ix => ({
      programAddress: accounts[ix.programAddressIndex],
      accounts: (ix.accountIndices ?? []).map(i => accounts[i]),
      data: hex(ix.data ?? new Uint8Array()),
    })),
    addressTableLookups: compiled.addressTableLookups ?? [],
  };
}

async function svmCase({ name, x402Version, requirement, rpcUsed }) {
  const payerSeed = new Uint8Array(32).fill(1);
  const signer = await createKeyPairSignerFromPrivateKeyBytes(payerSeed);
  const paymentRequired =
    x402Version === 2
      ? { x402Version: 2, error: "Payment required", resource: RESOURCE, accepts: [requirement] }
      : { x402Version: 1, error: "X-PAYMENT header is required", accepts: [requirement] };
  const rpc = createSolanaRpcMock({
    mints: { [USDC_SOLANA_DEVNET]: { decimals: 6, owner: TOKEN_PROGRAM } },
    blockhash: BLOCKHASH,
    lastValidBlockHeight: 1000,
  });
  const restoreNet = blockNetwork({ [MOCK_RPC_URL]: request => rpc.handle(request) });
  const restoreRandom = fixRandomness({ 16: MEMO_NONCE });
  let result;
  try {
    const config = { rpcUrl: MOCK_RPC_URL };
    result = await officialPayment(paymentRequired, client =>
      x402Version === 2
        ? client.register("solana:*", new ExactSvmScheme(signer, config))
        : client.registerV1(requirement.network, new ExactSvmSchemeV1(signer, config)),
    );
  } finally {
    restoreRandom();
    restoreNet();
  }
  assert.deepEqual(rpc.calls, rpcUsed, `${name}: RPC calls`);

  const wire = new Uint8Array(Buffer.from(result.paymentPayload.payload.transaction, "base64"));
  const tx = getTransactionDecoder().decode(wire);
  const messageBytes = new Uint8Array(tx.messageBytes);
  const payerSignature = tx.signatures[signer.address];
  assert.ok(payerSignature, "payer signed");
  const feePayer = requirement.extra.feePayer;
  assert.equal(tx.signatures[feePayer], null, "fee payer slot left empty");
  const ok = await verifySignature(await getPublicKeyFromAddress(signer.address), signatureBytes(payerSignature), messageBytes);
  assert.ok(ok, `${name}: payer signature verifies`);
  assert.equal(Buffer.from(result.header, "base64").toString("utf8"), JSON.stringify(result.paymentPayload));

  const message = readableMessage(messageBytes);
  const memo = requirement.extra.memo ?? Buffer.from(MEMO_NONCE).toString("hex");
  const sourceAta = await ata(signer.address, requirement.asset, TOKEN_PROGRAM);
  const destinationAta = await ata(requirement.payTo, requirement.asset, TOKEN_PROGRAM);

  return {
    name,
    x402Version,
    inputs: {
      payerSeed: hex(payerSeed),
      memoNonce: requirement.extra.memo ? null : hex(MEMO_NONCE),
      rpc: {
        getAccountInfo: { address: USDC_SOLANA_DEVNET, owner: TOKEN_PROGRAM, decimals: 6 },
        getLatestBlockhash: rpcUsed.includes("getLatestBlockhash")
          ? { blockhash: BLOCKHASH, lastValidBlockHeight: 1000 }
          : null,
      },
      paymentRequired,
    },
    expected: {
      payer: signer.address,
      feePayer,
      tokenProgram: TOKEN_PROGRAM,
      sourceAta,
      destinationAta,
      decimals: 6,
      memo,
      computeUnitLimit: 20000,
      computeUnitPriceMicroLamports: 1,
      transactionVersion: message.version,
      recentBlockhash: message.recentBlockhash,
      message,
      messageBase64: b64(messageBytes),
      payerSignature: getBase58Decoder().decode(payerSignature),
      payerSignatureBase64: b64(payerSignature),
      transaction: result.paymentPayload.payload.transaction,
      paymentPayload: result.paymentPayload,
      headerName: result.headerName,
      header: result.header,
    },
  };
}

async function svmVectors() {
  const feePayer = await solanaAddressFromSeed(2);
  const payTo = await solanaAddressFromSeed(3);
  const base = {
    scheme: "exact",
    network: SOLANA_DEVNET,
    amount: "10000",
    asset: USDC_SOLANA_DEVNET,
    payTo,
    maxTimeoutSeconds: 60,
    extra: { feePayer },
  };
  const cases = [
    await svmCase({
      name: "v2 devnet USDC, blockhash from RPC, random memo",
      x402Version: 2,
      requirement: base,
      rpcUsed: ["getAccountInfo", "getLatestBlockhash"],
    }),
    await svmCase({
      name: "v2 devnet USDC, server-provided recentBlockhash and memo",
      x402Version: 2,
      requirement: {
        ...base,
        amount: "250000",
        extra: { feePayer, memo: "pi_3abc123def456", recentBlockhash: BLOCKHASH, lastValidBlockHeight: "1000" },
      },
      rpcUsed: ["getAccountInfo"],
    }),
    await svmCase({
      name: "v1 solana-devnet (X-PAYMENT)",
      x402Version: 1,
      requirement: {
        scheme: "exact",
        network: "solana-devnet",
        maxAmountRequired: "10000",
        resource: RESOURCE.url,
        description: RESOURCE.description,
        mimeType: RESOURCE.mimeType,
        payTo,
        maxTimeoutSeconds: 60,
        asset: USDC_SOLANA_DEVNET,
        extra: { feePayer },
      },
      rpcUsed: ["getAccountInfo", "getLatestBlockhash"],
    }),
  ];
  return {
    version: 1,
    description: [
      "plug402 signing vectors for x402 `exact` on Solana (SVM), generated by ts/scripts/gen-vectors.mjs with the official @x402/svm client against a mock RPC.",
      "Keys: the payer is the ed25519 keypair from the 32-byte seed 0x01..01; the fee payer and payTo are the public keys from seeds 0x02..02 and 0x03..03 (only their addresses are used).",
      "Each case: inputs { payerSeed, memoNonce (the 16 random bytes the client draws for the memo when extra.memo is absent, else null), rpc (what the mock RPC answered: the mint account, owned by the SPL Token program with 6 decimals, and getLatestBlockhash or null when the server supplied extra.recentBlockhash), paymentRequired } and expected { payer, feePayer, tokenProgram, sourceAta, destinationAta, decimals, memo, computeUnitLimit, computeUnitPriceMicroLamports, transactionVersion, recentBlockhash, message (the decoded compiled message: header, staticAccounts, instructions with program, accounts and hex data), messageBase64 (the exact bytes signed), payerSignature (base58) and payerSignatureBase64, transaction (base64 wire transaction: the fee payer's signature slot is all zeros, the payer's is set), paymentPayload, headerName, header }.",
      "The transaction, as the official client builds it: version 0 (no extra.transactionVersions), fee payer = extra.feePayer, instructions [SetComputeUnitLimit(20000), SetComputeUnitPrice(1 microlamport), TransferChecked(sourceAta -> destinationAta, mint, payer authority, amount, decimals), Memo(memo as UTF-8)]; memo = extra.memo, else the hex of 16 random bytes; blockhash = extra.recentBlockhash when it is a valid 32-byte base58 value, else getLatestBlockhash (v1 always asks the RPC).",
      "v2 paymentPayload = { x402Version, payload: { transaction }, resource, accepted }; v1 = { x402Version, scheme, network, payload: { transaction } }. header = base64 of the compact JSON of paymentPayload in the key order shown (compare decoded JSON structurally).",
    ].join(" "),
    cases,
  };
}

// ---------------------------------------------------------------------------
// Selection among accepts (spec section 3.2), hand-written expectations
// ---------------------------------------------------------------------------

const PAYTO_EVM = "0x1111111111111111111111111111111111111111";
const PAYTO_SOL = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const FEE_PAYER = "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4";
const ORIGIN = "https://api.example.com";

const basePolicy = {
  version: 1,
  networks: ["eip155:84532", SOLANA_DEVNET],
  schemes: ["exact"],
  payTo: null,
  limits: [
    {
      network: "eip155:84532",
      asset: USDC_BASE_SEPOLIA,
      maxPerRequest: "100000",
      maxPerDay: "1000000",
      askAbove: "50000",
    },
    { network: "solana:*", asset: USDC_SOLANA_DEVNET, maxPerRequest: "200000", maxPerDay: "1000000", askAbove: "150000" },
  ],
  maxPaymentsPerMinute: 3,
};

const evm = (amount, more = {}) => ({
  scheme: "exact",
  network: "eip155:84532",
  amount,
  asset: USDC_BASE_SEPOLIA,
  payTo: PAYTO_EVM,
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
  ...more,
});
const sol = (amount, more = {}) => ({
  scheme: "exact",
  network: SOLANA_DEVNET,
  amount,
  asset: USDC_SOLANA_DEVNET,
  payTo: PAYTO_SOL,
  maxTimeoutSeconds: 60,
  extra: { feePayer: FEE_PAYER },
  ...more,
});
const evmV1 = (amount, network = "base-sepolia") => ({
  scheme: "exact",
  network,
  maxAmountRequired: amount,
  resource: RESOURCE.url,
  description: "",
  mimeType: "application/json",
  payTo: PAYTO_EVM,
  maxTimeoutSeconds: 60,
  asset: USDC_BASE_SEPOLIA,
  extra: { name: "USDC", version: "2" },
});

const noState = { spentToday: [], paymentsLastMinute: 0 };
const e = (index, decision, reason) => ({ index, decision, reason });
const paid = (index, decision) => ({ index, decision, approvedBy: decision === "allow" ? "policy" : "human" });
const ask = (r, x402Version = 2) => {
  const n = normalizeRequirement(r, x402Version);
  return { scheme: n.scheme, network: n.network, asset: n.asset, amount: n.amount.toString(), payTo: n.payTo, origin: ORIGIN };
};

function selectionCases() {
  const payToPolicy = { ...basePolicy, payTo: [PAYTO_SOL] };
  const c = (
    name,
    { policy = basePolicy, x402Version = 2, origin = ORIGIN, signers, accepts, state = noState, approval = "absent" },
    expected,
  ) => ({
    name,
    policy,
    x402Version,
    origin,
    ...(signers ? { signers } : {}),
    accepts,
    state,
    approval,
    expected,
  });
  return [
    c("single entry within policy", { accepts: [evm("10000")] }, {
      entries: [e(0, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(0, "allow"),
    }),
    c("first allowed entry in server order wins", { accepts: [sol("10000"), evm("10000")] }, {
      entries: [e(0, "allow", "within-policy"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(0, "allow"),
    }),
    c("denied entries are skipped", { accepts: [evm("10000", { network: "eip155:8453" }), sol("10000")] }, {
      entries: [e(0, "deny", "network-not-allowed"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow"),
    }),
    c("a later allow beats an earlier ask; the callback is not called", {
      accepts: [evm("60000"), sol("10000")],
      approval: "approve",
    }, {
      entries: [e(0, "ask", "needs-approval"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow"),
    }),
    c("ask approved by the callback", { accepts: [evm("60000")], approval: "approve" }, {
      entries: [e(0, "ask", "needs-approval")],
      approvalRequest: ask(evm("60000")),
      outcome: "pay",
      paid: paid(0, "ask"),
    }),
    c("ask rejected by the callback", { accepts: [evm("60000")], approval: "reject" }, {
      entries: [e(0, "ask", "needs-approval")],
      approvalRequest: ask(evm("60000")),
      outcome: "deny",
    }),
    c("ask without a callback is refused", { accepts: [evm("60000")], approval: "absent" }, {
      entries: [e(0, "ask", "needs-approval")],
      approvalRequest: null,
      outcome: "deny",
    }),
    c("the callback gets the first ask entry", {
      accepts: [evm("10000", { scheme: "upto" }), evm("60000"), sol("160000")],
      approval: "approve",
    }, {
      entries: [e(0, "deny", "scheme-not-allowed"), e(1, "ask", "needs-approval"), e(2, "ask", "needs-approval")],
      approvalRequest: ask(evm("60000")),
      outcome: "pay",
      paid: paid(1, "ask"),
    }),
    c("ask, then an entry over the limit; approved", { accepts: [evm("60000"), sol("300000")], approval: "approve" }, {
      entries: [e(0, "ask", "needs-approval"), e(1, "deny", "over-per-request")],
      approvalRequest: ask(evm("60000")),
      outcome: "pay",
      paid: paid(0, "ask"),
    }),
    c("all denied: a reason for every entry; the callback is not called", {
      accepts: [
        evm("10000", { scheme: "upto" }),
        evm("10000", { network: "eip155:8453" }),
        evm("100001"),
        { scheme: "exact", network: "eip155:84532", amount: "10000", asset: USDC_BASE_SEPOLIA, maxTimeoutSeconds: 60 },
        evm("10000", { asset: "0x000000000000000000000000000000000000dEaD" }),
      ],
      approval: "approve",
    }, {
      entries: [
        e(0, "deny", "scheme-not-allowed"),
        e(1, "deny", "network-not-allowed"),
        e(2, "deny", "over-per-request"),
        e(3, "deny", "invalid-requirement"),
        e(4, "deny", "no-limit"),
      ],
      approvalRequest: null,
      outcome: "deny",
    }),
    c("no accepts entries", { accepts: [] }, {
      entries: [],
      approvalRequest: null,
      outcome: "deny",
    }),
    c("daily budget is per network and asset", {
      accepts: [evm("10000"), sol("10000")],
      state: {
        spentToday: [{ network: "eip155:84532", asset: USDC_BASE_SEPOLIA.toLowerCase(), amount: "995000" }],
        paymentsLastMinute: 0,
      },
    }, {
      entries: [e(0, "deny", "over-daily"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow"),
    }),
    c("the rate limit applies to every entry", {
      accepts: [evm("10000"), sol("10000")],
      state: { spentToday: [], paymentsLastMinute: 3 },
    }, {
      entries: [e(0, "deny", "rate-limited"), e(1, "deny", "rate-limited")],
      approvalRequest: null,
      outcome: "deny",
    }),
    c("payTo allowlist", { policy: payToPolicy, accepts: [evm("10000"), sol("10000")] }, {
      entries: [e(0, "deny", "payto-not-allowed"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow"),
    }),
    c("v1: an unknown network name is skipped", {
      x402Version: 1,
      accepts: [evmV1("10000", "polygon-amoy"), evmV1("10000")],
    }, {
      entries: [e(0, "deny", "network-not-allowed"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow"),
    }),
    c("v1: ask approved; the callback sees CAIP-2 and the v2 amount name", {
      x402Version: 1,
      accepts: [evmV1("60000")],
      approval: "approve",
    }, {
      entries: [e(0, "ask", "needs-approval")],
      approvalRequest: ask(evmV1("60000"), 1),
      outcome: "pay",
      paid: paid(0, "ask"),
    }),
    c("insecure origin: plain http to a non-loopback host refuses every entry", {
      origin: "http://api.example.com",
      accepts: [evm("10000"), sol("10000")],
      approval: "approve",
    }, {
      entries: [e(0, "deny", "insecure-origin"), e(1, "deny", "insecure-origin")],
      approvalRequest: null,
      outcome: "deny",
    }),
    c("http://localhost is loopback, not an insecure origin", { origin: "http://localhost:4021", accepts: [evm("10000")] }, {
      entries: [e(0, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(0, "allow"),
    }),
    c("http://127.0.0.1 is loopback, not an insecure origin", { origin: "http://127.0.0.1:8080", accepts: [sol("10000")] }, {
      entries: [e(0, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(0, "allow"),
    }),
    c("allowHttp: true allows a plain http origin", {
      policy: { ...basePolicy, allowHttp: true },
      origin: "http://api.example.com",
      accepts: [evm("10000")],
    }, {
      entries: [e(0, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(0, "allow"),
    }),
    c("no signer for the chain: unsupported, the next entry is paid", {
      signers: ["eip155"],
      accepts: [sol("10000"), evm("10000")],
    }, {
      entries: [e(0, "deny", "unsupported"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow"),
    }),
    c("unsupported is checked after the policy; an unpayable ask never reaches the callback", {
      signers: ["eip155"],
      accepts: [sol("300000"), sol("160000")],
      approval: "approve",
    }, {
      entries: [e(0, "deny", "over-per-request"), e(1, "deny", "unsupported")],
      approvalRequest: null,
      outcome: "deny",
    }),
  ];
}

/** Applies spec section 3.2 with plug402's selectRequirement; used to check the hand-written expectations. */
async function simulate(c) {
  const policy = parsePolicy(c.policy);
  const state = r => {
    const hit = c.state.spentToday.find(s => s.network === r.network && sameAddress(r.network, s.asset, r.asset));
    return { spentToday: hit ? hit.amount : "0", paymentsLastMinute: c.state.paymentsLastMinute };
  };
  const signers = c.signers ?? ["eip155", "solana"];
  const unsupported = r => (signers.includes(r.network.split(":")[0]) ? undefined : "no signer for this chain");
  const selection = selectRequirement(policy, c.accepts, c.x402Version, { state, origin: c.origin, unsupported });
  const out = {
    entries: selection.entries.map(x => ({ index: x.index, decision: x.decision, reason: x.reason })),
    approvalRequest: null,
    outcome: "deny",
  };
  const pick = selection.pick;
  if (pick?.decision === "allow") return { ...out, outcome: "pay", paid: paid(pick.index, "allow") };
  if (pick?.decision === "ask" && c.approval !== "absent") {
    out.approvalRequest = ask(c.accepts[pick.index], c.x402Version);
    if (c.approval === "approve") return { ...out, outcome: "pay", paid: paid(pick.index, "ask") };
  }
  return out;
}

async function selectionVectors() {
  const cases = selectionCases();
  for (const c of cases) assert.deepEqual(await simulate(c), c.expected, c.name);
  return {
    version: 1,
    description: [
      "plug402 selection vectors: choosing among `accepts` (spec/README.md section 3.2). Hand-written in ts/scripts/gen-vectors.mjs and checked against the TypeScript implementation.",
      "Each case: policy, x402Version, origin (scheme://host[:port] of the request; step 0: an http origin whose host is not localhost, 127.0.0.1 or ::1 denies every entry with insecure-origin unless the policy sets allowHttp: true), signers (optional: the chain families the client has signers for, \"eip155\" and/or \"solana\"; absent means both; an entry the policy would allow or ask about on a family without a signer becomes deny / unsupported, step 1), accepts (the server's list, unchanged), state { spentToday: [{ network, asset, amount }] (per CAIP-2 network and asset, assets compared as in payTo; a pair not listed has spent \"0\"), paymentsLastMinute }, approval (\"absent\": no callback, \"approve\": the callback returns true, \"reject\": it returns false).",
      "expected: entries (every entry's index, decision and reason in server order: the section 3.1 table, then the client check), approvalRequest (the read-only data the callback receives: scheme, network as CAIP-2, asset, amount in atomic units, payTo, origin; null when the callback is not called), outcome (\"pay\" or \"deny\") and, for pay, paid { index, decision, approvedBy } where approvedBy is \"policy\" for allow and \"human\" for an approved ask.",
      "On deny, the language's PaymentDenied error carries { index, reason } for every entry as listed (an unapproved ask keeps reason needs-approval; an implementation may add a free-text detail to unsupported) and nothing is signed.",
    ].join(" "),
    cases,
  };
}

// ---------------------------------------------------------------------------

const outputs = {
  "evm-exact.json": await evmVectors(),
  "svm-exact.json": await svmVectors(),
  "selection.json": await selectionVectors(),
};

let stale = false;
for (const [file, data] of Object.entries(outputs)) {
  const path = join(vectorsDir, file);
  const text = `${JSON.stringify(data, null, 2)}\n`;
  if (CHECK) {
    let current = "";
    try {
      current = readFileSync(path, "utf8");
    } catch {
      /* missing */
    }
    if (current !== text) {
      stale = true;
      console.error(`stale: spec/vectors/${file}`);
    }
  } else {
    writeFileSync(path, text);
    console.log(`wrote spec/vectors/${file} (${data.cases.length} cases)`);
  }
}
if (stale) process.exit(1);
