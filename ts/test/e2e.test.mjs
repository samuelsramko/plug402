// Optional end-to-end payments on testnets (Base Sepolia, Solana devnet).
// Runs only with PLUG402_E2E=1. Keys and target URLs come from the environment
// or a git-ignored .env (ts/.env, then the repository root .env); see
// ts/.env.example. A local resource server for these URLs is in e2e/server.
// Never mainnet: the policy below allows the two testnets only. Nothing secret
// is printed; the public transaction id is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";
import { PaymentDenied, wrapFetch } from "../dist/index.js";
import { toX402Signer } from "../dist/viem.js";

const ENABLED = process.env.PLUG402_E2E === "1";
const here = dirname(fileURLToPath(import.meta.url));

/** ts/.env first, then the repository root .env; the environment wins. Empty values count as unset. */
function loadEnv() {
  const env = {};
  for (const file of [join(here, "..", ".env"), join(here, "..", "..", ".env")]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      const value = m?.[2].replace(/^["']|["']$/g, "");
      if (m && value && !(m[1] in env)) env[m[1]] = value;
    }
  }
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith("PLUG402_E2E_") && v) env[k] = v;
  return env;
}

const BASE_SEPOLIA = "eip155:84532";
const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const USDC_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

/** Base Sepolia and Solana devnet USDC only, at most 0.10 USDC a request. */
function testnetPolicy(maxPerRequest = "100000") {
  return {
    version: 1,
    networks: [BASE_SEPOLIA, SOLANA_DEVNET],
    limits: [
      { network: BASE_SEPOLIA, asset: USDC_BASE_SEPOLIA, maxPerRequest, maxPerDay: "1000000" },
      { network: SOLANA_DEVNET, asset: USDC_DEVNET, maxPerRequest, maxPerDay: "1000000" },
    ],
    maxPaymentsPerMinute: 5,
  };
}

function solanaSecret(value) {
  const trimmed = value.trim();
  return trimmed.startsWith("[") ? Uint8Array.from(JSON.parse(trimmed)) : new Uint8Array(getBase58Encoder().encode(trimmed));
}

/** fetch that records whether each request carried a payment (header names only, never values). */
function spyFetch() {
  const calls = [];
  const spy = async (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    calls.push({ paid: headers.has("PAYMENT-SIGNATURE") || headers.has("X-PAYMENT") });
    return fetch(input, init);
  };
  return { spy, calls };
}

async function payOnce(options, url, network) {
  const { spy, calls } = spyFetch();
  const pay = wrapFetch(spy, options);
  const response = await pay(url);
  assert.equal(response.status, 200, `HTTP ${response.status}`);
  assert.deepEqual(calls, [{ paid: false }, { paid: true }], "one unpaid request, then one paid retry");
  const header = response.headers.get("PAYMENT-RESPONSE");
  assert.ok(header, "PAYMENT-RESPONSE header");
  const settle = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  assert.equal(settle.success, true);
  assert.equal(settle.network, network);
  const [receipt, ...rest] = await pay.ledger.list();
  assert.equal(rest.length, 0, "one receipt");
  assert.equal(receipt.status, "settled");
  assert.equal(receipt.network, network, "testnet only");
  assert.ok(receipt.transaction, "settlement transaction id");
  assert.equal(receipt.transaction, settle.transaction, "receipt transaction = PAYMENT-RESPONSE transaction");
  console.log(`e2e: settled ${receipt.amount} on ${receipt.network}, transaction ${receipt.transaction}`);
}

const skip = !ENABLED && "set PLUG402_E2E=1";

test("e2e: pay an x402 endpoint on Base Sepolia", { skip }, async t => {
  const env = loadEnv();
  if (!env.PLUG402_E2E_EVM_PRIVATE_KEY || !env.PLUG402_E2E_EVM_URL) return t.skip("PLUG402_E2E_EVM_PRIVATE_KEY / PLUG402_E2E_EVM_URL not set");
  const evm = toX402Signer(privateKeyToAccount(env.PLUG402_E2E_EVM_PRIVATE_KEY));
  await payOnce({ signers: { evm }, policy: testnetPolicy() }, env.PLUG402_E2E_EVM_URL, BASE_SEPOLIA);
});

test("e2e: pay an x402 endpoint on Solana devnet", { skip }, async t => {
  const env = loadEnv();
  if (!env.PLUG402_E2E_SOLANA_SECRET_KEY || !env.PLUG402_E2E_SVM_URL) return t.skip("PLUG402_E2E_SOLANA_SECRET_KEY / PLUG402_E2E_SVM_URL not set");
  const svm = await createKeyPairSignerFromBytes(solanaSecret(env.PLUG402_E2E_SOLANA_SECRET_KEY));
  const svmConfig = env.PLUG402_E2E_SOLANA_RPC_URL ? { rpcUrl: env.PLUG402_E2E_SOLANA_RPC_URL } : undefined;
  await payOnce({ signers: { svm }, policy: testnetPolicy(), svm: svmConfig }, env.PLUG402_E2E_SVM_URL, SOLANA_DEVNET);
});

test("e2e: a price above maxPerRequest is denied before anything is signed", { skip }, async t => {
  const env = loadEnv();
  if (!env.PLUG402_E2E_EVM_PRIVATE_KEY || !env.PLUG402_E2E_EVM_URL) return t.skip("PLUG402_E2E_EVM_PRIVATE_KEY / PLUG402_E2E_EVM_URL not set");
  const evm = toX402Signer(privateKeyToAccount(env.PLUG402_E2E_EVM_PRIVATE_KEY));
  const { spy, calls } = spyFetch();
  // The e2e server charges 1000 atomic units; allow at most 999.
  const pay = wrapFetch(spy, { signers: { evm }, policy: testnetPolicy("999") });
  await assert.rejects(pay(env.PLUG402_E2E_EVM_URL), err => {
    assert.ok(err instanceof PaymentDenied, String(err));
    assert.deepEqual(err.entries.map(e => e.reason), ["over-per-request"]);
    return true;
  });
  assert.deepEqual(calls, [{ paid: false }], "one unpaid request, no payment sent");
  assert.equal((await pay.ledger.list()).length, 0, "no receipt");
  console.log("e2e: denied over-per-request, nothing signed");
});
