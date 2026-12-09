// The policy hash (spec section 4.1) against spec/vectors/policy-hash.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, loadPolicy, parsePolicy, policyHash, PolicyError, sha256Hex } from "../dist/index.js";
import { readVectors } from "./helpers/fixtures.mjs";

const vectors = readVectors("policy-hash.json");

const dropNulls = value => {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, dropNulls(v)]));
};

test("spec/vectors/policy-hash.json has cases", () => {
  assert.ok(vectors.policies.length >= 8 && vectors.jcs.length >= 5 && vectors.jcsRejects.length >= 5);
});

for (const c of vectors.policies) {
  test(`policy hash vector: ${c.name}`, async () => {
    const parsed = JSON.parse(c.json);
    assert.equal(canonicalJson(dropNulls(parsed)), c.canonical);
    assert.equal(`sha256:${sha256Hex(new TextEncoder().encode(c.canonical))}`, c.policyHash);
    // Through the policy loaders: JSON text, an object, a file.
    assert.equal(policyHash(c.json), c.policyHash);
    assert.equal(policyHash(parsed), c.policyHash);
    assert.equal(policyHash(parsePolicy(c.json)), c.policyHash);
    const file = join(mkdtempSync(join(tmpdir(), "plug402-")), "policy.json");
    writeFileSync(file, c.json);
    assert.equal(policyHash(await loadPolicy(file)), c.policyHash);
  });
}

for (const c of vectors.jcs) {
  test(`JCS vector: ${c.name}`, () => {
    assert.equal(canonicalJson(JSON.parse(c.json)), c.canonical);
  });
}

for (const c of vectors.jcsRejects) {
  test(`JCS rejects: ${c.name}`, () => {
    assert.throws(() => canonicalJson(JSON.parse(c.json)));
  });
}

test("sha256Hex matches node:crypto (FIPS 180-4 examples and random lengths across block boundaries)", () => {
  assert.equal(sha256Hex(new Uint8Array()), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex(new TextEncoder().encode("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  for (let n = 0; n < 200; n++) {
    const bytes = randomBytes(n);
    assert.equal(sha256Hex(bytes), createHash("sha256").update(bytes).digest("hex"), `length ${n}`);
  }
  const large = randomBytes(1 << 20);
  assert.equal(sha256Hex(large), createHash("sha256").update(large).digest("hex"));
});

test("a policy built in code with the section 3 values hashes as its minimal document", () => {
  const built = {
    version: 1,
    networks: ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
    limits: [
      { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", maxPerRequest: "100000", maxPerDay: "1000000", askAbove: "50000" },
    ],
    maxPaymentsPerMinute: 30,
  };
  assert.equal(policyHash(built), vectors.policies.at(-1).policyHash);
});

test("policyHash validates first, and refuses what it cannot canonicalise", () => {
  const base = JSON.parse(vectors.policies[0].json);
  assert.throws(() => policyHash({ ...base, version: 2 }), PolicyError);
  assert.throws(() => policyHash({ ...base, maxPaymentsPerMinute: 2 ** 53 }), PolicyError);
  const lone = String.fromCharCode(0xd800);
  assert.throws(() => policyHash({ ...base, networks: [`eip155:1${lone}`] }), PolicyError);
});
