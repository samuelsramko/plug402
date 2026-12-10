#!/usr/bin/env node
// Generates spec/vectors/evm-exact.json, svm-exact.json, selection.json and
// policy-hash.json.
//
// Signing vectors come from the official x402 TypeScript SDK (@x402/core,
// @x402/evm, @x402/svm) with public test keys, a fixed clock, fixed random
// bytes and a mock Solana RPC; nothing touches the network. Selection vectors
// are written by hand below and checked against plug402's implementation
// (run `npm run build` first; `npm run vectors` does both). Policy-hash vectors
// are JSON texts written by hand below; their expected canonical forms and
// hashes come from a reference RFC 8785 implementation in this script and
// node:crypto, and are checked against plug402's implementation.
//
// Usage: node scripts/gen-vectors.mjs [--check]
//   --check  compare with the committed files instead of writing them.

import { createHash } from "node:crypto";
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

import {
  canonicalJson,
  decideNormalized,
  normalizeRequirement,
  parsePolicy,
  policyHash,
  sameAddress,
  selectRequirement,
} from "../dist/index.js";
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
// rule: index of the limit rule in the case's policy (basePolicy: 0 for evm, 1 for sol).
const paid = (index, decision, rule) => ({
  index,
  decision,
  approvedBy: decision === "allow" ? "policy" : "human",
  rule: `limits[${rule}]`,
});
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
    expected: expected.paid ? { ...expected, paid: withPolicyHash(expected.paid, policy) } : expected,
  });
  return [
    c("single entry within policy", { accepts: [evm("10000")] }, {
      entries: [e(0, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(0, "allow", 0),
    }),
    c("first allowed entry in server order wins", { accepts: [sol("10000"), evm("10000")] }, {
      entries: [e(0, "allow", "within-policy"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(0, "allow", 1),
    }),
    c("denied entries are skipped", { accepts: [evm("10000", { network: "eip155:8453" }), sol("10000")] }, {
      entries: [e(0, "deny", "network-not-allowed"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow", 1),
    }),
    c("a later allow beats an earlier ask; the callback is not called", {
      accepts: [evm("60000"), sol("10000")],
      approval: "approve",
    }, {
      entries: [e(0, "ask", "needs-approval"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow", 1),
    }),
    c("ask approved by the callback", { accepts: [evm("60000")], approval: "approve" }, {
      entries: [e(0, "ask", "needs-approval")],
      approvalRequest: ask(evm("60000")),
      outcome: "pay",
      paid: paid(0, "ask", 0),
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
      paid: paid(1, "ask", 0),
    }),
    c("ask, then an entry over the limit; approved", { accepts: [evm("60000"), sol("300000")], approval: "approve" }, {
      entries: [e(0, "ask", "needs-approval"), e(1, "deny", "over-per-request")],
      approvalRequest: ask(evm("60000")),
      outcome: "pay",
      paid: paid(0, "ask", 0),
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
      paid: paid(1, "allow", 1),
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
      paid: paid(1, "allow", 1),
    }),
    c("v1: an unknown network name is skipped", {
      x402Version: 1,
      accepts: [evmV1("10000", "polygon-amoy"), evmV1("10000")],
    }, {
      entries: [e(0, "deny", "network-not-allowed"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow", 0),
    }),
    c("v1: ask approved; the callback sees CAIP-2 and the v2 amount name", {
      x402Version: 1,
      accepts: [evmV1("60000")],
      approval: "approve",
    }, {
      entries: [e(0, "ask", "needs-approval")],
      approvalRequest: ask(evmV1("60000"), 1),
      outcome: "pay",
      paid: paid(0, "ask", 0),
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
      paid: paid(0, "allow", 0),
    }),
    c("http://127.0.0.1 is loopback, not an insecure origin", { origin: "http://127.0.0.1:8080", accepts: [sol("10000")] }, {
      entries: [e(0, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(0, "allow", 1),
    }),
    c("allowHttp: true allows a plain http origin", {
      policy: { ...basePolicy, allowHttp: true },
      origin: "http://api.example.com",
      accepts: [evm("10000")],
    }, {
      entries: [e(0, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(0, "allow", 0),
    }),
    c("no signer for the chain: unsupported, the next entry is paid", {
      signers: ["eip155"],
      accepts: [sol("10000"), evm("10000")],
    }, {
      entries: [e(0, "deny", "unsupported"), e(1, "allow", "within-policy")],
      approvalRequest: null,
      outcome: "pay",
      paid: paid(1, "allow", 0),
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
  const hash = policyHash(policy);
  const receiptOf = (index, decision, ruleIndex) => {
    const { rule, ...rest } = paid(index, decision, ruleIndex);
    return { ...rest, policyHash: hash, rule };
  };
  if (pick?.decision === "allow") {
    return { ...out, outcome: "pay", paid: receiptOf(pick.index, "allow", selection.entries[pick.index].ruleIndex) };
  }
  if (pick?.decision === "ask" && c.approval !== "absent") {
    out.approvalRequest = ask(c.accepts[pick.index], c.x402Version);
    if (c.approval === "approve") {
      // The receipt records the rule of the decision made again after approval (section 3.2, step 3).
      const again = decideNormalized(policy, normalizeRequirement(c.accepts[pick.index], c.x402Version), state);
      return { ...out, outcome: "pay", paid: receiptOf(pick.index, "ask", again.ruleIndex) };
    }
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
      "expected: entries (every entry's index, decision and reason in server order: the section 3.1 table, then the client check), approvalRequest (the read-only data the callback receives: scheme, network as CAIP-2, asset, amount in atomic units, payTo, origin; null when the callback is not called), outcome (\"pay\" or \"deny\") and, for pay, paid { index, decision, approvedBy, policyHash, rule }: index is the accepts entry paid; the others are the receipt's fields (section 4): approvedBy is \"policy\" for allow and \"human\" for an approved ask, policyHash is the hash of the case's policy (section 4.1) and rule is the limit rule of the decision the payment was made under (for an approved ask, the decision made again after approval), \"limits[i]\".",
      "On deny, the language's PaymentDenied error carries { index, reason } for every entry as listed (an unapproved ask keeps reason needs-approval; an implementation may add a free-text detail to unsupported) and nothing is signed.",
    ].join(" "),
    cases,
  };
}

// ---------------------------------------------------------------------------
// Policy hash (spec section 4.1)
// ---------------------------------------------------------------------------

// A reference RFC 8785 canonicalisation, independent of src/hash.ts: the
// algorithm of the RFC's own reference implementation (JSON.stringify for
// strings and numbers, member names sorted by UTF-16 code units), restricted to
// the integers a policy can hold. Hashes come from node:crypto.
function refCanonical(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number") assert.ok(Number.isSafeInteger(value), `not a safe integer: ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(refCanonical).join(",")}]`;
  const names = Object.keys(value).sort();
  return `{${names.map(n => `${JSON.stringify(n)}:${refCanonical(value[n])}`).join(",")}}`;
}

function refDropNulls(value) {
  if (Array.isArray(value)) return value.map(refDropNulls);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, refDropNulls(v)]));
}

function refPolicyHash(doc) {
  return `sha256:${createHash("sha256").update(refCanonical(refDropNulls(doc)), "utf8").digest("hex")}`;
}

function withPolicyHash(receipt, policy) {
  const { rule, ...rest } = receipt;
  return { ...rest, policyHash: refPolicyHash(policy), rule };
}

/** The policy of spec section 3, as printed there. */
const SPEC_POLICY_TEXT = `{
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
}`;

const TWO_RULES = [
  '{"network":"eip155:*","asset":"*","maxPerRequest":"1000"}',
  '{"network":"solana:*","asset":"4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU","maxPerRequest":"200000","askAbove":"150000"}',
];
const twoRulePolicy = rules =>
  `{"version":1,"networks":["eip155:84532","solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],"schemes":["exact"],` +
  `"payTo":["0x1111111111111111111111111111111111111111","9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"],` +
  `"limits":[${rules.join(",")}],"maxPaymentsPerMinute":120,"allowHttp":true}`;

// Hand-written JSON texts. Escapes are spelled with U (a backslash and "u")
// and B (a backslash) so that the texts below are exactly what a file holds.
const U = "\\" + "u";
const B = "\\";

// Several cases spell the same policy differently and must hash the same; the
// vectors' description lists which.
const POLICY_HASH_POLICIES = [
  ["the policy of section 3, as printed there", SPEC_POLICY_TEXT],
  [
    "the same policy: members in another order, no whitespace",
    '{"maxPaymentsPerMinute":30,"limits":[{"askAbove":"50000","maxPerDay":"1000000","maxPerRequest":"100000","asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","network":"eip155:84532"}],"payTo":null,"schemes":["exact"],"networks":["eip155:84532","solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],"version":1}',
  ],
  [
    "the same policy without payTo (null means absent), with other whitespace",
    '{\n\t"version" : 1 ,\r\n\t"networks" : [ "eip155:84532" , "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" ] ,\n\t"schemes" : [ "exact" ] ,\n\t"limits" : [ { "network" : "eip155:84532" , "asset" : "0x036CbD53842c5426634e7929541eC2318f3dCF7e" , "maxPerRequest" : "100000" , "maxPerDay" : "1000000" , "askAbove" : "50000" } ] ,\n\t"maxPaymentsPerMinute" : 30\n}\n',
  ],
  [
    "the same policy with escaped characters in names and values",
    `{"${U}0076ersion":1,"networks":["eip155${U}003a84532","solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],"schemes":["${U}0065xact"],"payTo":null,"limits":[{"network":"eip155:84532","asset":"${U}0030x036CbD53842c5426634e7929541eC2318f3dCF7e","maxPerRequest":"100000","max${U}0050erDay":"1000000","askAbove":"50000"}],"maxPaymentsPerMinute":30}`,
  ],
  [
    "one amount changed: a new hash",
    SPEC_POLICY_TEXT.replace('"maxPerRequest": "100000"', '"maxPerRequest": "100001"'),
  ],
  ["two rules, payTo allowlist, allowHttp", twoRulePolicy(TWO_RULES)],
  ["the same two rules in the other order: a new hash", twoRulePolicy([TWO_RULES[1], TWO_RULES[0]])],
  [
    "non-ASCII strings, escaped",
    `{"version":1,"networks":["eip155:84532","test:r${U}00e9seau-${U}20ac"],"payTo":["Z${U}00fcrich-${U}d83d${U}de00"],"limits":[{"network":"eip155:84532","asset":"${U}00fcn${U}00efc${U}00f8d${U}00e9-${U}20ac-${U}d83d${U}de00","maxPerRequest":"1"}]}`,
  ],
  [
    "the same non-ASCII strings, written as UTF-8",
    '{"version":1,"networks":["eip155:84532","test:réseau-€"],"payTo":["Zürich-😀"],"limits":[{"network":"eip155:84532","asset":"ünïcødé-€-😀","maxPerRequest":"1"}]}',
  ],
  ["the smallest policy: no networks, no limits", '{"version":1,"networks":[],"limits":[]}'],
  [
    "the section 3 policy built in code: its minimal document (defaults left out)",
    '{"version":1,"networks":["eip155:84532","solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],"limits":[{"network":"eip155:84532","asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","maxPerRequest":"100000","maxPerDay":"1000000","askAbove":"50000"}],"maxPaymentsPerMinute":30}',
  ],
];

const POLICY_HASH_JCS = [
  [
    "RFC 8785 section 3.2.2 example: strings and literals",
    `{"string": "${U}20ac$${U}000F${U}000aA'${U}0042${U}0022${U}005c${B}${B}${B}"${B}/", "literals": [null, true, false]}`,
  ],
  ["integers in any spelling", "[1, 1.0, 1e0, 1E+0, 10E-1, 100e-2, 0.1e1, -0, 0.0, -0.0, 1e2, 30, -30]"],
  ["the largest safe integers", "[9007199254740991, -9007199254740991, 9007199254740991.0, 9.007199254740991e15]"],
  [
    "member names sorted by UTF-16 code units",
    `{"${U}fb01": 1, "${U}d83d${U}de00": 2, "${U}20ac": 3, "a": 4, "A": 5, "10": 6, "2": 7, "1": 8, "": 9, "aa": 10, "a${U}0000": 11}`,
  ],
  [
    "string escapes: only quote, backslash and U+0000 to U+001F",
    `["${B}" ${B}${B} ${B}/ ${B}b ${B}f ${B}n ${B}r ${B}t", "${U}0000${U}0001${U}001f${U}0020${U}007f${U}0080", "${U}2028${U}2029", "${U}d83d${U}de00 ${U}00e9 é 😀"]`,
  ],
  ["nested arrays and empty containers", '[[], {}, [[[]]], [{"b": [1, [2, [3, []]]], "a": {"c": {}}}], "", true, false, null]'],
  ["null members are kept by JCS itself (only the policy hash drops them)", '{"b": null, "a": [null, {"c": null}]}'],
];

const POLICY_HASH_REJECTS = [
  ["a fraction", '{"maxPaymentsPerMinute": 1.5}'],
  ["a small fraction", "[2.5e-1]"],
  ["2^53 is past the safe integers", "[9007199254740992]"],
  ["-2^53 is past the safe integers", "[-9007199254740992]"],
  ["a number too large for a double", "[1e400]"],
  ["NaN is not JSON", "[NaN]"],
  ["a lone high surrogate", `["${U}d800"]`],
  ["a lone low surrogate", `["a${U}dc00b"]`],
];

function policyHashVectors() {
  const policies = POLICY_HASH_POLICIES.map(([name, json]) => {
    const doc = JSON.parse(json);
    const canonical = refCanonical(refDropNulls(doc));
    const hash = refPolicyHash(doc);
    assert.equal(policyHash(json), hash, name);
    assert.equal(policyHash(doc), hash, name);
    return { name, json, canonical, policyHash: hash };
  });
  const sameHash = (a, b) => assert.equal(policies[a].policyHash, policies[b].policyHash);
  sameHash(0, 1);
  sameHash(0, 2);
  sameHash(0, 3);
  sameHash(7, 8);
  assert.equal(new Set(policies.map(p => p.policyHash)).size, policies.length - 4);
  const jcs = POLICY_HASH_JCS.map(([name, json]) => {
    const canonical = refCanonical(JSON.parse(json));
    assert.equal(canonicalJson(JSON.parse(json)), canonical, name);
    return { name, json, canonical };
  });
  const jcsRejects = POLICY_HASH_REJECTS.map(([name, json]) => {
    assert.throws(() => canonicalJson(JSON.parse(json)), name);
    return { name, json };
  });
  return {
    version: 1,
    description: [
      "plug402 policy-hash vectors (spec/README.md section 4.1). Hand-written JSON texts in ts/scripts/gen-vectors.mjs; canonical forms and hashes from a reference RFC 8785 implementation in that script and node:crypto, checked against the TypeScript implementation.",
      "policies: valid policy documents as JSON text (json), their canonical form with null members dropped (canonical) and policyHash = \"sha256:\" + lowercase hex SHA-256 of the UTF-8 bytes of canonical. Every language loads each json through its policy loader, from the text and from an already-parsed object, and gets policyHash. Cases 1 to 4 are one policy spelled four ways and share a hash, as do the two non-ASCII cases. The last case is the minimal document of the section 3 policy: a policy built in code with the same values (schemes and allowHttp left at their defaults) must hash to it (section 4.1, step 1).",
      "jcs: JSON texts and their RFC 8785 form (null members kept). Numbers are integers of magnitude at most 2^53 - 1 in any spelling; they are written as plain digits.",
      "jcsRejects: JSON texts that must not canonicalise: the language's JSON parser refuses them, or the canonicalisation does (fractions, integers past 2^53 - 1, numbers that are not finite, lone surrogates).",
    ].join(" "),
    policies,
    jcs,
    jcsRejects,
  };
}

// ---------------------------------------------------------------------------

const outputs = {
  "evm-exact.json": await evmVectors(),
  "svm-exact.json": await svmVectors(),
  "selection.json": await selectionVectors(),
  "policy-hash.json": policyHashVectors(),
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
    const count = data.cases?.length ?? data.policies.length + data.jcs.length + data.jcsRejects.length;
    console.log(`wrote spec/vectors/${file} (${count} cases)`);
  }
}
if (stale) process.exit(1);
