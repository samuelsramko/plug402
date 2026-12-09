import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlLedger, ledgerState, MemoryLedger, originOf } from "../dist/index.js";

const receipt = (over = {}) => ({
  v: 1,
  id: "00112233445566778899aabbccddeeff",
  ts: "2026-11-30T12:00:00.000Z",
  origin: "https://api.example.com",
  network: "eip155:84532",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  amount: "10000",
  payTo: "0x1111111111111111111111111111111111111111",
  scheme: "exact",
  x402Version: 2,
  decision: "allow",
  approvedBy: "policy",
  status: "pending",
  transaction: null,
  ...over,
});

test("MemoryLedger: put replaces by id; only spec fields are kept", () => {
  const ledger = new MemoryLedger();
  ledger.put({ ...receipt(), url: "https://api.example.com/secret?q=1", signature: "0xdead" });
  ledger.put(receipt({ status: "settled", transaction: "0xabc" }));
  ledger.put(receipt({ id: "ff", status: "failed" }));
  const list = ledger.list();
  assert.equal(list.length, 2);
  assert.equal(list[0].status, "settled");
  assert.equal(list[0].transaction, "0xabc");
  assert.ok(!("url" in list[0]) && !("signature" in list[0]));
});

test("JsonlLedger round trip: appended lines, last line per id wins, mode 0600", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "plug402-")), "receipts.jsonl");
  const ledger = new JsonlLedger(path);
  assert.deepEqual(await ledger.list(), []);
  await ledger.put(receipt());
  await ledger.put(receipt({ id: "second" }));
  await ledger.put(receipt({ status: "settled", transaction: "0xabc" }));
  const lines = readFileSync(path, "utf8").trim().split("\n");
  assert.equal(lines.length, 3);
  const list = await new JsonlLedger(path).list();
  assert.equal(list.length, 2);
  const first = list.find(r => r.id === receipt().id);
  assert.equal(first.status, "settled");
  assert.equal(first.transaction, "0xabc");
  assert.deepEqual(first, receipt({ status: "settled", transaction: "0xabc" }));
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("receipts from plug402 0.1 (no policyHash, no rule) still load and count; new ones keep both fields", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "plug402-")), "receipts.jsonl");
  // A line exactly as plug402 0.1 wrote it.
  appendFileSync(path, `${JSON.stringify(receipt({ id: "old", status: "settled", transaction: "0xabc" }))}\n`);
  const ledger = new JsonlLedger(path);
  const hash = `sha256:${"ab".repeat(32)}`;
  await ledger.put(receipt({ id: "new", amount: "5", policyHash: hash, rule: "limits[1]" }));
  const list = await new JsonlLedger(path).list();
  assert.deepEqual(list.map(r => r.id), ["old", "new"]);
  assert.ok(!("policyHash" in list[0]) && !("rule" in list[0]));
  assert.equal(list[1].policyHash, hash);
  assert.equal(list[1].rule, "limits[1]");
  const state = ledgerState(list, "eip155:84532", receipt().asset, Date.parse("2026-11-30T12:00:30.000Z"));
  assert.equal(state.spentToday, 10005n);
  assert.equal(state.paymentsLastMinute, 2);
  const memory = new MemoryLedger();
  memory.put(receipt({ id: "old" }));
  assert.ok(!("policyHash" in memory.list()[0]), "an absent field stays absent");
});

test("JsonlLedger skips a torn last line and non-receipt lines", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "plug402-")), "receipts.jsonl");
  const ledger = new JsonlLedger(path);
  await ledger.put(receipt());
  appendFileSync(path, '{"v":1,"id":"torn","ts":"2026-11-30T12:0');
  appendFileSync(path, "\n[1,2]\n\n");
  const list = await ledger.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, receipt().id);
});

test("ledgerState: spentToday per network and asset on the current UTC day, failed excluded", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const receipts = [
    receipt({ id: "a", amount: "100", status: "settled" }),
    receipt({ id: "b", amount: "200", status: "pending", asset: "0x036cbd53842c5426634e7929541ec2318f3dcf7e" }),
    receipt({ id: "c", amount: "400", status: "failed" }),
    receipt({ id: "d", amount: "800", ts: "2026-11-29T23:59:59.999Z", status: "settled" }),
    receipt({ id: "e", amount: "1600", ts: "2026-11-30T00:00:00.000Z", status: "settled" }),
    receipt({ id: "f", amount: "3200", network: "eip155:8453", status: "settled" }),
    receipt({ id: "g", amount: "6400", asset: "0x0000000000000000000000000000000000000001", status: "settled" }),
  ];
  const s = ledgerState(receipts, "eip155:84532", "0x036CbD53842c5426634e7929541eC2318f3dCF7e", now);
  assert.equal(s.spentToday, 100n + 200n + 1600n);
});

test("ledgerState: Solana assets compare exactly", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const sol = { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", asset: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" };
  const receipts = [receipt({ ...sol, id: "a", amount: "5" }), receipt({ ...sol, id: "b", amount: "7", asset: sol.asset.toLowerCase() })];
  assert.equal(ledgerState(receipts, sol.network, sol.asset, now).spentToday, 5n);
});

test("ledgerState: paymentsLastMinute counts non-failed receipts of any network in the last 60 s", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const receipts = [
    receipt({ id: "a", ts: "2026-11-30T11:59:00.001Z" }),
    receipt({ id: "b", ts: "2026-11-30T11:59:00.000Z" }),
    receipt({ id: "c", ts: "2026-11-30T11:59:30.000Z", status: "failed" }),
    receipt({ id: "d", ts: "2026-11-30T11:59:59.000Z", network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" }),
  ];
  assert.equal(ledgerState(receipts, "eip155:84532", "x", now).paymentsLastMinute, 2);
});

test("originOf keeps scheme, host and port only", () => {
  assert.equal(originOf("https://api.example.com/a/b?c=d#e"), "https://api.example.com");
  assert.equal(originOf("http://localhost:4021/weather"), "http://localhost:4021");
  assert.equal(originOf("https://api.example.com:443/x"), "https://api.example.com");
});
