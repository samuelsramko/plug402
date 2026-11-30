// Optional end-to-end payments on testnets (Base Sepolia, Solana devnet).
// Runs only with PLUG402_E2E=1. Keys and target URLs come from a git-ignored
// .env (ts/.env or the repo root .env); see ts/.env.example. Never mainnet:
// the policy below allows the two testnets only. Nothing secret is printed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";
import { wrapFetch } from "../dist/index.js";
import { toX402Signer } from "../dist/viem.js";

const ENABLED = process.env.PLUG402_E2E === "1";
const here = dirname(fileURLToPath(import.meta.url));

function loadEnv() {
  const env = {};
  for (const file of [join(here, "..", ".env"), join(here, "..", "..", ".env")]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  return { ...env, ...process.env };
}

const TESTNET_POLICY = {
  version: 1,
  networks: ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
  limits: [
    { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", maxPerRequest: "100000", maxPerDay: "1000000" },
    { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", asset: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", maxPerRequest: "100000", maxPerDay: "1000000" },
  ],
  maxPaymentsPerMinute: 5,
};

function solanaSecret(value) {
  const trimmed = value.trim();
  return trimmed.startsWith("[") ? Uint8Array.from(JSON.parse(trimmed)) : new Uint8Array(getBase58Encoder().encode(trimmed));
}

async function payOnce(pay, url) {
  const response = await pay(url);
  assert.equal(response.status, 200, `HTTP ${response.status}`);
  const [receipt] = await pay.ledger.list();
  assert.equal(receipt.status, "settled");
  assert.ok(receipt.transaction, "settlement transaction id");
  assert.ok(TESTNET_POLICY.networks.includes(receipt.network), "testnet only");
  console.log(`settled on ${receipt.network}: ${receipt.amount} atomic units`);
}

test("e2e: pay an x402 endpoint on Base Sepolia", { skip: !ENABLED && "set PLUG402_E2E=1" }, async t => {
  const env = loadEnv();
  if (!env.PLUG402_E2E_EVM_PRIVATE_KEY || !env.PLUG402_E2E_EVM_URL) return t.skip("PLUG402_E2E_EVM_PRIVATE_KEY / PLUG402_E2E_EVM_URL not set");
  const evm = toX402Signer(privateKeyToAccount(env.PLUG402_E2E_EVM_PRIVATE_KEY));
  await payOnce(wrapFetch(fetch, { signers: { evm }, policy: TESTNET_POLICY }), env.PLUG402_E2E_EVM_URL);
});

test("e2e: pay an x402 endpoint on Solana devnet", { skip: !ENABLED && "set PLUG402_E2E=1" }, async t => {
  const env = loadEnv();
  if (!env.PLUG402_E2E_SOLANA_SECRET_KEY || !env.PLUG402_E2E_SVM_URL) return t.skip("PLUG402_E2E_SOLANA_SECRET_KEY / PLUG402_E2E_SVM_URL not set");
  const svm = await createKeyPairSignerFromBytes(solanaSecret(env.PLUG402_E2E_SOLANA_SECRET_KEY));
  const svmConfig = env.PLUG402_E2E_SOLANA_RPC_URL ? { rpcUrl: env.PLUG402_E2E_SOLANA_RPC_URL } : undefined;
  await payOnce(wrapFetch(fetch, { signers: { svm }, policy: TESTNET_POLICY, svm: svmConfig }), env.PLUG402_E2E_SVM_URL);
});
