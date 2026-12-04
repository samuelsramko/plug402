// The CLI over stdio, as Claude Code or Cursor start it: a child process with
// PLUG402_* environment variables. Nothing here reaches the network: the only
// pay_fetch call goes to an origin off the allowlist, which is refused first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { EVM_PRIVATE_KEY, POLICY } from "../../ts/test/helpers/fixtures.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const ANVIL_0 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

function setup(policy = POLICY) {
  const dir = mkdtempSync(join(tmpdir(), "plug402-mcp-stdio-"));
  writeFileSync(join(dir, "policy.json"), JSON.stringify(policy));
  writeFileSync(join(dir, "evm.key"), `${EVM_PRIVATE_KEY}\n`, { mode: 0o600 });
  return {
    dir,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      PLUG402_POLICY: join(dir, "policy.json"),
      PLUG402_ORIGINS: "https://api.example.com",
      PLUG402_EVM_PRIVATE_KEY_FILE: join(dir, "evm.key"),
      PLUG402_RECEIPTS: join(dir, "state", "receipts.jsonl"),
    },
  };
}

for (const era of ["2025-11-25", "2026-07-28"]) {
  test(`stdio (${era}): starts from environment variables, serves the tools, logs to stderr without the key`, async () => {
    const { env } = setup();
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI], env, stderr: "pipe" });
    let stderr = "";
    transport.stderr?.on("data", chunk => (stderr += chunk));
    const options = { capabilities: { elicitation: { form: {} } } };
    if (era === "2026-07-28") options.versionNegotiation = { mode: { pin: "2026-07-28" } };
    const client = new Client({ name: "stdio-test", version: "1.0.0" }, options);
    await client.connect(transport);
    assert.equal(client.getServerVersion().name, "plug402");

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), ["pay_fetch", "receipts", "spend_status"]);
    const status = JSON.parse((await client.callTool({ name: "spend_status", arguments: {} })).content[0].text);
    assert.equal(status.wallet.evm, ANVIL_0);
    assert.deepEqual(status.origins, ["https://api.example.com"]);
    const refused = await client.callTool({ name: "pay_fetch", arguments: { url: "https://elsewhere.example.org/" } });
    assert.equal(refused.isError, true);
    const receipts = JSON.parse((await client.callTool({ name: "receipts", arguments: {} })).content[0].text);
    assert.equal(receipts.count, 0);
    await client.close();

    assert.match(stderr, /plug402-mcp: ready: wallet evm 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266/);
    assert.match(stderr, /refused before sending: origin-not-allowed/);
    assert.equal(stderr.toLowerCase().includes(EVM_PRIVATE_KEY.slice(2)), false);
  });
}

test("stdio: refuses to start with a mainnet policy unless PLUG402_ALLOW_MAINNET=1", () => {
  const mainnet = { version: 1, networks: ["eip155:8453"], limits: [{ network: "eip155:8453", asset: "*", maxPerRequest: "1000" }] };
  const { env } = setup(mainnet);
  const refused = spawnSync(process.execPath, [CLI], { env, input: "", encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "", "nothing on stdout, which carries the protocol");
  assert.match(refused.stderr, /cannot start: the policy allows eip155:8453, which is not a known testnet/);
  assert.match(refused.stderr, /PLUG402_ALLOW_MAINNET=1/);

  const allowed = spawnSync(process.execPath, [CLI], { env: { ...env, PLUG402_ALLOW_MAINNET: "1" }, input: "", encoding: "utf8" });
  assert.equal(allowed.status, 0, allowed.stderr); // starts, then exits when stdin closes
  assert.match(allowed.stderr, /MAINNET ALLOWED/);
});

test("stdio: configuration errors name the variable, never the value", () => {
  const { env } = setup();
  const badKey = `${EVM_PRIVATE_KEY}ff`;
  const result = spawnSync(process.execPath, [CLI], {
    env: { ...env, PLUG402_EVM_PRIVATE_KEY_FILE: "", PLUG402_EVM_PRIVATE_KEY: badKey },
    input: "",
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PLUG402_EVM_PRIVATE_KEY is not a 32-byte hex private key/);
  assert.equal(result.stderr.toLowerCase().includes(EVM_PRIVATE_KEY.slice(2)), false);

  const noOrigins = spawnSync(process.execPath, [CLI], { env: { ...env, PLUG402_ORIGINS: "" }, input: "", encoding: "utf8" });
  assert.equal(noOrigins.status, 1);
  assert.match(noOrigins.stderr, /no origins/);
});
