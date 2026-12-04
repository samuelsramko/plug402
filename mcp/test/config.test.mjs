// Configuration, wallet loading and the target checks, without a client.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildConfig,
  checkTarget,
  ConfigError,
  DEFAULT_MAX_RESPONSE_BYTES,
  isPrivateAddress,
  isTestnet,
  loadConfig,
  loadWallet,
  makeRedactor,
  normalizeOrigin,
} from "../dist/index.js";
import { EVM_PRIVATE_KEY, POLICY } from "../../ts/test/helpers/fixtures.mjs";

const ANVIL_0 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const tmp = () => mkdtempSync(join(tmpdir(), "plug402-mcp-config-"));
const config = overrides => buildConfig({ policy: POLICY, origins: ["https://api.example.com"], receipts: "memory", ...overrides });

test("defaults: receipts in ~/.plug402, 64 KiB bodies, testnets only", () => {
  const c = buildConfig({ policy: POLICY, origins: ["https://api.example.com/"] });
  assert.equal(c.receipts, join(homedir(), ".plug402", "receipts.jsonl"));
  assert.equal(c.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES);
  assert.equal(c.allowMainnet, false);
  assert.equal(c.allowPrivateNetwork, false);
  assert.deepEqual(c.origins, ["https://api.example.com"]);
  assert.equal(c.policySource, "inline");
  assert.equal(config({ receipts: "memory" }).receipts, null);
});

test("a mainnet (or unknown) network in the policy needs allowMainnet", () => {
  for (const network of ["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "eip155:999999"]) {
    const policy = { version: 1, networks: ["eip155:84532", network], limits: [] };
    assert.throws(() => config({ policy }), error => error instanceof ConfigError && /allowMainnet/.test(error.message), network);
    assert.equal(config({ policy, allowMainnet: true }).allowMainnet, true);
  }
  assert.ok(isTestnet("eip155:84532"));
  assert.ok(isTestnet("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"));
  assert.ok(!isTestnet("eip155:1"));
});

test("origins: scheme://host[:port] only, at least one", () => {
  assert.equal(normalizeOrigin("https://API.example.com:443/"), "https://api.example.com");
  assert.equal(normalizeOrigin("http://localhost:4021"), "http://localhost:4021");
  for (const bad of ["https://api.example.com/v1", "https://a.example.com?x=1", "https://u:p@a.example.com", "ftp://a.example.com", "nope", ""]) {
    assert.throws(() => normalizeOrigin(bad), ConfigError, bad);
  }
  assert.throws(() => config({ origins: [] }), /no origins/);
  assert.throws(() => config({ origins: undefined }), /no origins/);
});

test("the config file refuses keys, unknown properties and bad values; errors never echo file contents", () => {
  assert.throws(() => config({ privateKey: EVM_PRIVATE_KEY }), error => /keys never go in the config file/.test(error.message) && !error.message.includes(EVM_PRIVATE_KEY));
  assert.throws(() => config({ origns: [] }), /unknown config property "origns"/);
  assert.throws(() => config({ maxResponseBytes: 0 }), /maxResponseBytes/);
  assert.throws(() => config({ allowMainnet: "yes" }), /allowMainnet/);
  assert.throws(() => config({ policy: { version: 1, networks: ["eip155:84532"], limits: [{ network: "eip155:84532", asset: "*", maxPerRequest: "1.5" }] } }), /maxPerRequest/);
  assert.throws(() => config({ policy: undefined }), /no spend policy/);

  const dir = tmp();
  writeFileSync(join(dir, "broken.json"), `{"secret": "${EVM_PRIVATE_KEY}"`);
  assert.throws(
    () => config({ policy: join(dir, "broken.json") }),
    error => error instanceof ConfigError && /not valid JSON/.test(error.message) && !error.message.includes(EVM_PRIVATE_KEY.slice(2)),
  );
});

test("loadConfig: a config file with a relative policy path; the environment wins", () => {
  const dir = tmp();
  mkdirSync(join(dir, "conf"));
  writeFileSync(join(dir, "conf", "policy.json"), JSON.stringify(POLICY));
  writeFileSync(
    join(dir, "conf", "plug402.json"),
    JSON.stringify({ policy: "policy.json", origins: ["https://a.example.com"], receipts: "receipts.jsonl", maxResponseBytes: 1024 }),
  );
  const fromFile = loadConfig({}, ["--config", join(dir, "conf", "plug402.json")]);
  assert.equal(fromFile.policySource, join(dir, "conf", "policy.json"));
  assert.equal(fromFile.receipts, join(dir, "conf", "receipts.jsonl"));
  assert.deepEqual(fromFile.origins, ["https://a.example.com"]);
  assert.equal(fromFile.maxResponseBytes, 1024);

  const fromEnv = loadConfig(
    {
      PLUG402_MCP_CONFIG: join(dir, "conf", "plug402.json"),
      PLUG402_ORIGINS: "https://b.example.com, https://c.example.com",
      PLUG402_RECEIPTS: "memory",
    },
    [],
  );
  assert.deepEqual(fromEnv.origins, ["https://b.example.com", "https://c.example.com"]);
  assert.equal(fromEnv.receipts, null);

  const envOnly = loadConfig({ PLUG402_POLICY: join(dir, "conf", "policy.json"), PLUG402_ORIGINS: "https://d.example.com" });
  assert.equal(envOnly.policy.limits.length, 2);
  assert.throws(() => loadConfig({}, ["--verbose"]), /unknown argument/);
  assert.throws(
    () => loadConfig({ PLUG402_POLICY: join(dir, "conf", "policy.json"), PLUG402_ORIGINS: "https://d.example.com", PLUG402_ALLOW_MAINNET: "maybe" }),
    /PLUG402_ALLOW_MAINNET/,
  );
});

test("wallet: the key from an environment variable or a file; the variables are removed after reading", async () => {
  const env = { PLUG402_EVM_PRIVATE_KEY: EVM_PRIVATE_KEY };
  const wallet = await loadWallet(env);
  assert.equal(wallet.addresses.evm, ANVIL_0);
  assert.equal(env.PLUG402_EVM_PRIVATE_KEY, undefined);
  assert.equal(typeof wallet.signers.evm.signTypedData, "function");
  assert.equal(JSON.stringify(wallet).includes(EVM_PRIVATE_KEY.slice(2)), false, "the wallet object does not serialize the key");

  const dir = tmp();
  const file = join(dir, "evm.key");
  writeFileSync(file, `${EVM_PRIVATE_KEY.slice(2).toUpperCase()}\n`, { mode: 0o600 });
  const fromFile = await loadWallet({ PLUG402_EVM_PRIVATE_KEY_FILE: file });
  assert.equal(fromFile.addresses.evm, ANVIL_0);
  assert.deepEqual(fromFile.warnings, []);
  chmodSync(file, 0o644);
  assert.match((await loadWallet({ PLUG402_EVM_PRIVATE_KEY_FILE: file })).warnings[0], /chmod 600/);

  await assert.rejects(loadWallet({}), /no wallet/);
  await assert.rejects(loadWallet({ PLUG402_EVM_PRIVATE_KEY: EVM_PRIVATE_KEY, PLUG402_EVM_PRIVATE_KEY_FILE: file }), /not both/);
  await assert.rejects(loadWallet({ PLUG402_EVM_PRIVATE_KEY_FILE: join(dir, "missing.key") }), /ENOENT/);
  const bad = `${EVM_PRIVATE_KEY}00`;
  await assert.rejects(loadWallet({ PLUG402_EVM_PRIVATE_KEY: bad }), error => /not a 32-byte hex/.test(error.message) && !error.message.includes(bad));
});

test("wallet: a Solana secret key as base58 or a JSON byte array", async () => {
  const { createKeyPairSignerFromPrivateKeyBytes, getBase58Decoder, getBase58Encoder } = await import("@solana/kit");
  const seed = new Uint8Array(32).fill(1);
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const secret = new Uint8Array([...seed, ...getBase58Encoder().encode(signer.address)]);
  const base58 = getBase58Decoder().decode(secret);
  assert.equal((await loadWallet({ PLUG402_SOLANA_SECRET_KEY: base58 })).addresses.solana, signer.address);
  const wallet = await loadWallet({ PLUG402_SOLANA_SECRET_KEY: JSON.stringify([...secret]) });
  assert.equal(wallet.addresses.solana, signer.address);
  assert.equal(wallet.redact(`x ${base58} y`), "x [redacted] y");
  const wrongHalf = new Uint8Array(secret);
  wrongHalf[40] ^= 1;
  await assert.rejects(loadWallet({ PLUG402_SOLANA_SECRET_KEY: JSON.stringify([...wrongHalf]) }), /does not match/);
  await assert.rejects(loadWallet({ PLUG402_SOLANA_SECRET_KEY: "[1,2,3]" }), /64-byte/);
});

test("the redactor removes hex keys in any case, with or without 0x", () => {
  const redact = makeRedactor([EVM_PRIVATE_KEY, EVM_PRIVATE_KEY.slice(2)]);
  const hex = EVM_PRIVATE_KEY.slice(2);
  assert.equal(redact(`a ${EVM_PRIVATE_KEY} b ${hex.toUpperCase()} c`), "a [redacted] b [redacted] c");
  assert.equal(redact("nothing to hide"), "nothing to hide");
});

test("private address ranges", () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "64:ff9b::a00:1", // NAT64 of 10.0.0.1
    "64:ff9b::127.0.0.1",
    "not-an-ip",
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "93.184.215.14", "172.32.0.1", "2606:4700:4700::1111", "64:ff9b::808:808", "::ffff:8.8.8.8"]) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test("checkTarget: allowlist first, then the address check (skipped for allowlisted IP literals and localhost)", async () => {
  const c = config({ origins: ["https://api.example.com", "http://127.0.0.1:8080", "http://localhost:4021"] });
  const noDns = async () => assert.fail("no lookup expected");
  assert.equal((await checkTarget("https://other.example.com/", c, noDns)).code, "origin-not-allowed");
  assert.equal((await checkTarget("http://127.0.0.1:8080/x", c, noDns)).ok, true);
  assert.equal((await checkTarget("http://localhost:4021/x", c, noDns)).ok, true);
  assert.equal((await checkTarget("https://api.example.com/x", c, async () => [{ address: "10.0.0.1", family: 4 }])).code, "private-address");
  assert.equal((await checkTarget("https://api.example.com/x", c, async () => [])).code, "dns-failed");
  assert.equal(
    (
      await checkTarget("https://api.example.com/x", c, async () => {
        throw new Error("ENOTFOUND");
      })
    ).code,
    "dns-failed",
  );
  assert.equal((await checkTarget("https://api.example.com/x", c, async () => [{ address: "8.8.8.8", family: 4 }])).ok, true);
});
