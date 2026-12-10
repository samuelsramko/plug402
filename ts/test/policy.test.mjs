import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, loadPolicy, parsePolicy, PolicyError, isAmount } from "../dist/index.js";
import { POLICY, readVectors } from "./helpers/fixtures.mjs";

const vectors = readVectors("policy.json");

test("spec/vectors/policy.json has cases", () => {
  assert.ok(vectors.cases.length >= 30);
});

for (const c of vectors.cases) {
  test(`policy vector: ${c.name}`, () => {
    const policy = parsePolicy(c.policy);
    const state = { spentToday: c.state.spentToday, paymentsLastMinute: c.state.paymentsLastMinute };
    const result = decide(policy, c.requirement, c.x402Version, state);
    assert.deepEqual(
      { decision: result.decision, reason: result.reason, rule: result.ruleIndex === undefined ? null : `limits[${result.ruleIndex}]` },
      c.expected,
    );
  });
}

test("amount strings: digits only, no leading zeros", () => {
  for (const ok of ["0", "1", "10000", "340282366920938463463374607431768211456"]) assert.ok(isAmount(ok), ok);
  for (const bad of ["", "01", "1e5", "-1", "1.0", " 1", "0x10", 10, null]) assert.ok(!isAmount(bad), String(bad));
});

test("parsePolicy accepts the README example and returns a frozen copy", () => {
  const p = parsePolicy(POLICY);
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.limits) && Object.isFrozen(p.limits[0]));
  assert.deepEqual(JSON.parse(JSON.stringify(p)), JSON.parse(JSON.stringify(POLICY)));
  assert.deepEqual(parsePolicy(JSON.stringify(POLICY)), p);
});

test("parsePolicy rejects documents that do not match the schema", () => {
  const bad = [
    [{ ...POLICY, version: 2 }, "$.version"],
    [{ ...POLICY, extra: true }, "$"],
    [{ version: 1, limits: [] }, "$.networks"],
    [{ version: 1, networks: [] }, "$.limits"],
    [{ ...POLICY, networks: ["eip155:1", "eip155:1"] }, "$.networks"],
    [{ ...POLICY, networks: ["ab"] }, "$.networks[0]"],
    [{ ...POLICY, payTo: [""] }, "$.payTo[0]"],
    [{ ...POLICY, payTo: "0x1" }, "$.payTo"],
    [{ ...POLICY, limits: [{ network: "eip155:84532", asset: "*", maxPerRequest: "01" }] }, "$.limits[0].maxPerRequest"],
    [{ ...POLICY, limits: [{ network: "eip155:84532", asset: "*", maxPerRequest: 100 }] }, "$.limits[0].maxPerRequest"],
    [{ ...POLICY, limits: [{ network: "EIP155:1", asset: "*", maxPerRequest: "1" }] }, "$.limits[0].network"],
    [{ ...POLICY, limits: [{ network: "*", asset: "", maxPerRequest: "1" }] }, "$.limits[0].asset"],
    [{ ...POLICY, limits: [{ network: "*", asset: "*", maxPerRequest: "1", foo: 1 }] }, "$.limits[0]"],
    [{ ...POLICY, limits: [{ network: "*", asset: "*", maxPerRequest: "1", askAbove: "1.5" }] }, "$.limits[0].askAbove"],
    [{ ...POLICY, maxPaymentsPerMinute: 0 }, "$.maxPaymentsPerMinute"],
    [{ ...POLICY, maxPaymentsPerMinute: 1.5 }, "$.maxPaymentsPerMinute"],
    [{ ...POLICY, maxPaymentsPerMinute: 2 ** 53 }, "$.maxPaymentsPerMinute"],
    [{ ...POLICY, allowHttp: "yes" }, "$.allowHttp"],
    [[], "$"],
  ];
  for (const [doc, path] of bad) {
    assert.throws(() => parsePolicy(doc), err => err instanceof PolicyError && err.path === path, JSON.stringify(doc));
  }
});

test("allowHttp is an optional boolean", () => {
  assert.equal(parsePolicy({ ...POLICY, allowHttp: true }).allowHttp, true);
  assert.equal(parsePolicy(POLICY).allowHttp, undefined);
});

test("every policy in the vectors is schema-valid", () => {
  for (const c of vectors.cases) assert.doesNotThrow(() => parsePolicy(c.policy), c.name);
});

test("loadPolicy reads and validates a file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plug402-"));
  const file = join(dir, "policy.json");
  writeFileSync(file, JSON.stringify(POLICY));
  assert.deepEqual((await loadPolicy(file)).networks, POLICY.networks);
  writeFileSync(file, JSON.stringify({ ...POLICY, version: 3 }));
  await assert.rejects(loadPolicy(file), PolicyError);
});

test("an unknown x402Version is an invalid requirement", () => {
  const p = parsePolicy(POLICY);
  const r = vectors.cases[0].requirement;
  assert.deepEqual(decide(p, r, 3, { spentToday: "0", paymentsLastMinute: 0 }), {
    decision: "deny",
    reason: "invalid-requirement",
  });
});
