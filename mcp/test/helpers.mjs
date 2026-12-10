// Test helpers: the MCP server in-process, connected to an MCP client in
// either protocol era, paying the in-process mock x402 server of the ts/ tests
// (spec section 5). No sockets, no network.
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { MemoryLedger } from "plug402";
import { buildConfig, createPlug402Mcp } from "../dist/index.js";
import { createMockX402Server } from "../../ts/test/helpers/mock-server.mjs";
import { POLICY, spyEvmSigner } from "../../ts/test/helpers/fixtures.mjs";

export { createMockX402Server };
export * from "../../ts/test/helpers/fixtures.mjs";

export const ORIGIN = "https://api.example.com";
/** A public address for the fake DNS (TEST-NET ranges count as private, so not one of those). */
export const PUBLIC_ADDRESS = "93.184.215.14";
export const publicLookup = async () => [{ address: PUBLIC_ADDRESS, family: 4 }];

export const ERAS = ["2025-11-25", "2026-07-28"];

export function testConfig(overrides = {}) {
  return buildConfig({ policy: POLICY, origins: [ORIGIN], receipts: "memory", ...overrides });
}

/**
 * Starts the server and a client.
 * @param {object} o
 * @param {string} [o.era] "2025-11-25" (in-memory, legacy handshake) or "2026-07-28" (in-process HTTP handler, pinned)
 * @param {"accept"|"accept-unticked"|"decline"|"cancel"|"none"} [o.elicit] how the "person" answers; "none" = no elicitation capability
 */
export async function connect({
  era = "2025-11-25",
  elicit = "accept",
  accepts,
  x402Version,
  mode,
  server,
  config = testConfig(),
  signers,
  ledger = new MemoryLedger(),
  lookup = publicLookup,
  fetch,
  redact,
  now,
} = {}) {
  const x402 = server ?? (accepts ? createMockX402Server({ accepts, x402Version, mode }) : undefined);
  const evm = signers ? undefined : spyEvmSigner();
  const logs = [];
  const mcp = createPlug402Mcp({
    config,
    signers: signers ?? { evm },
    addresses: { evm: (signers?.evm ?? evm)?.address, solana: signers?.svm?.address },
    ledger,
    fetch: fetch ?? x402?.fetch,
    lookup,
    redact,
    now,
    log: line => logs.push(line),
  });

  const elicitations = [];
  const capabilities = elicit === "none" ? {} : { elicitation: { form: {} } };
  const options = { capabilities };
  if (era === "2026-07-28") options.versionNegotiation = { mode: { pin: "2026-07-28" } };
  const client = new Client({ name: "test-client", version: "1.0.0" }, options);
  if (elicit !== "none") {
    client.setRequestHandler("elicitation/create", async request => {
      elicitations.push(request.params);
      if (elicit === "accept") return { action: "accept", content: { pay: true } };
      if (elicit === "accept-unticked") return { action: "accept", content: { pay: false } };
      return { action: elicit };
    });
  }

  if (era === "2026-07-28") {
    const handler = createMcpHandler(() => mcp.createServer());
    const transport = new StreamableHTTPClientTransport(new URL("http://mcp.test/mcp"), {
      fetch: (input, init) => handler.fetch(new Request(input, init)),
    });
    await client.connect(transport);
  } else {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcp.createServer().connect(serverTransport);
    await client.connect(clientTransport);
  }

  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  return { client, call, x402, evm, ledger, logs, elicitations, close: () => client.close() };
}

/** All text of a tool result. */
export const textOf = result => result.content.map(c => c.text ?? "").join("\n");

/** The first JSON content block of a tool result. */
export function jsonOf(result) {
  for (const block of result.content) {
    if (block.type !== "text") continue;
    try {
      const value = JSON.parse(block.text);
      if (typeof value === "object" && value !== null) return value;
    } catch {
      /* not JSON */
    }
  }
  return undefined;
}

/**
 * A receipt's fields in the spec's order (spec section 4): exactly these, no more. The receipts
 * the server returns are plug402's own (`toReceiptJson`), so this list follows the spec: when the
 * spec adds a field, add it here.
 */
export const SPEC_RECEIPT_KEYS = [
  "v",
  "id",
  "ts",
  "origin",
  "network",
  "asset",
  "amount",
  "payTo",
  "scheme",
  "x402Version",
  "decision",
  "approvedBy",
  "status",
  "transaction",
  "policyHash",
  "rule",
];
