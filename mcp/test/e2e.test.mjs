// Optional end-to-end payments through the MCP server, over stdio, on Base
// Sepolia. Runs only with PLUG402_E2E=1. The key and URL come from the
// environment or a git-ignored .env (mcp/.env, then the repository root .env),
// the same variables as the other languages (see ts/.env.example); a local
// resource server for the URL is in e2e/server. Testnets only. Nothing secret
// is printed; the public transaction id is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ENABLED = process.env.PLUG402_E2E === "1";
const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "dist", "cli.js");
const BASE_SEPOLIA = "eip155:84532";
const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

/** mcp/.env first, then the repository root .env; the environment wins. Empty values count as unset. */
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

/** Starts the CLI with a Base Sepolia-only policy; the e2e server charges 1000 atomic units (0.001 USDC). */
async function start(env, limit, { elicit } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "plug402-mcp-e2e-"));
  const policy = {
    version: 1,
    networks: [BASE_SEPOLIA],
    limits: [{ network: BASE_SEPOLIA, asset: USDC_BASE_SEPOLIA, maxPerDay: "1000000", ...limit }],
    maxPaymentsPerMinute: 5,
  };
  writeFileSync(join(dir, "policy.json"), JSON.stringify(policy));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI],
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      PLUG402_POLICY: join(dir, "policy.json"),
      PLUG402_ORIGINS: new URL(env.PLUG402_E2E_EVM_URL).origin,
      PLUG402_RECEIPTS: "memory",
      PLUG402_EVM_PRIVATE_KEY: env.PLUG402_E2E_EVM_PRIVATE_KEY,
    },
  });
  const client = new Client({ name: "e2e", version: "1.0.0" }, { capabilities: elicit ? { elicitation: { form: {} } } : {} });
  const asked = [];
  if (elicit) {
    client.setRequestHandler("elicitation/create", async request => {
      asked.push(request.params.message);
      return { action: "accept", content: { pay: true } };
    });
  }
  await client.connect(transport);
  return { client, asked };
}

const summaryOf = result => JSON.parse(result.content.find(c => c.text?.startsWith("{")).text);
const skip = !ENABLED && "set PLUG402_E2E=1";

test("e2e: pay_fetch pays a Base Sepolia x402 endpoint within the policy", { skip }, async t => {
  const env = loadEnv();
  if (!env.PLUG402_E2E_EVM_PRIVATE_KEY || !env.PLUG402_E2E_EVM_URL) return t.skip("PLUG402_E2E_EVM_PRIVATE_KEY / PLUG402_E2E_EVM_URL not set");
  const { client } = await start(env, { maxPerRequest: "100000" });
  const result = await client.callTool({ name: "pay_fetch", arguments: { url: env.PLUG402_E2E_EVM_URL } });
  await client.close();
  assert.equal(result.isError, undefined);
  const summary = summaryOf(result);
  assert.equal(summary.status, 200);
  assert.equal(summary.receipt.status, "settled");
  assert.equal(summary.receipt.network, BASE_SEPOLIA);
  assert.equal(summary.receipt.approvedBy, "policy");
  assert.ok(summary.receipt.transaction);
  console.log(`e2e (mcp): settled ${summary.receipt.amount} on ${summary.receipt.network}, transaction ${summary.receipt.transaction}`);
});

test("e2e: above askAbove, the person is asked through elicitation, then it is paid", { skip }, async t => {
  const env = loadEnv();
  if (!env.PLUG402_E2E_EVM_PRIVATE_KEY || !env.PLUG402_E2E_EVM_URL) return t.skip("PLUG402_E2E_EVM_PRIVATE_KEY / PLUG402_E2E_EVM_URL not set");
  const { client, asked } = await start(env, { maxPerRequest: "100000", askAbove: "999" }, { elicit: true });
  const result = await client.callTool({ name: "pay_fetch", arguments: { url: env.PLUG402_E2E_EVM_URL } });
  await client.close();
  assert.equal(asked.length, 1);
  assert.match(asked[0], /0\.001 USDC/);
  const summary = summaryOf(result);
  assert.equal(summary.receipt.status, "settled");
  assert.equal(summary.receipt.approvedBy, "human");
  console.log(`e2e (mcp, approved by a person): settled ${summary.receipt.amount}, transaction ${summary.receipt.transaction}`);
});

test("e2e: a price above maxPerRequest is refused before anything is signed", { skip }, async t => {
  const env = loadEnv();
  if (!env.PLUG402_E2E_EVM_PRIVATE_KEY || !env.PLUG402_E2E_EVM_URL) return t.skip("PLUG402_E2E_EVM_PRIVATE_KEY / PLUG402_E2E_EVM_URL not set");
  const { client } = await start(env, { maxPerRequest: "999" });
  const result = await client.callTool({ name: "pay_fetch", arguments: { url: env.PLUG402_E2E_EVM_URL } });
  await client.close();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /over-per-request/);
  console.log("e2e (mcp): refused over-per-request, nothing signed");
});
