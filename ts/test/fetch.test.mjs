// wrapFetch against the in-process mock x402 server (spec section 5).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JsonlLedger,
  MemoryLedger,
  PaymentDenied,
  PaymentFailed,
  policyHash,
  PolicyError,
  wrapFetch,
} from "../dist/index.js";
import { createMockX402Server } from "./helpers/mock-server.mjs";
import {
  evmReq,
  evmReqV1,
  NOW_MS,
  offlineSolana,
  POLICY,
  solReq,
  solReqV1,
  spyEvmSigner,
  spySvmSigner,
  SVM_CONFIG,
  URL_PAID,
} from "./helpers/fixtures.mjs";

let offline;
before(() => {
  offline = offlineSolana();
});
after(() => offline.restore());

async function setup({ x402Version = 2, accepts, mode, policy = POLICY, ledger = new MemoryLedger(), approve, now, transaction } = {}) {
  const server = createMockX402Server({ x402Version, accepts, mode, transaction });
  const evm = spyEvmSigner();
  const svm = await spySvmSigner();
  const pay = wrapFetch(server.fetch, { signers: { evm, svm }, policy, ledger, approve, svm: SVM_CONFIG, now });
  return { server, evm, svm, pay, ledger };
}

const decode = value => JSON.parse(Buffer.from(value, "base64").toString("utf8"));

for (const [label, x402Version, accepts, settleHeader] of [
  ["v2 EVM", 2, [evmReq()], "PAYMENT-RESPONSE"],
  ["v1 EVM", 1, [evmReqV1()], "X-PAYMENT-RESPONSE"],
  ["v2 Solana", 2, [solReq()], "PAYMENT-RESPONSE"],
  ["v1 Solana", 1, [solReqV1()], "X-PAYMENT-RESPONSE"],
]) {
  test(`${label}: 402 -> paid retry -> 200 with a settlement header; receipt settled`, async () => {
    const { server, evm, svm, pay, ledger } = await setup({ x402Version, accepts, transaction: "tx-abc" });
    const response = await pay(URL_PAID, { headers: { accept: "application/json" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { data: "premium" });
    assert.equal(decode(response.headers.get(settleHeader)).success, true);
    assert.equal(server.state.requests, 2);
    assert.equal(server.state.paidRequests, 1);
    assert.deepEqual(server.state.errors, []);
    const isEvm = label.includes("EVM");
    assert.equal(server.state.payers[0], isEvm ? evm.address : svm.address, "signature verifies to the payer");
    assert.equal(evm.calls + svm.calls, 1);

    const [receipt] = ledger.list();
    assert.equal(ledger.list().length, 1);
    assert.equal(receipt.status, "settled");
    assert.equal(receipt.transaction, "tx-abc");
    assert.equal(receipt.x402Version, x402Version);
    assert.equal(receipt.network, isEvm ? "eip155:84532" : "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
    assert.equal(receipt.amount, "10000");
    assert.equal(receipt.decision, "allow");
    assert.equal(receipt.approvedBy, "policy");
    assert.equal(receipt.origin, "https://api.example.com");
    assert.match(receipt.id, /^[0-9a-f]{32}$/);
    assert.equal(receipt.policyHash, policyHash(POLICY));
    assert.equal(receipt.rule, isEvm ? "limits[0]" : "limits[1]");
  });
}

test("every receipt records the policy hash, computed once when the policy is loaded", async () => {
  const { pay, ledger } = await setup({ accepts: [evmReq()] });
  assert.match(pay.policyHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(pay.policyHash, policyHash(POLICY));
  assert.equal(pay.policyHash, policyHash(JSON.stringify(POLICY)), "the same document as text");
  const { payTo: _payTo, ...withoutPayTo } = POLICY;
  assert.equal(pay.policyHash, policyHash(withoutPayTo), "payTo: null means absent");
  assert.notEqual(pay.policyHash, policyHash({ ...POLICY, maxPaymentsPerMinute: 31 }));
  await pay(URL_PAID);
  const receipts = ledger.list();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].policyHash, pay.policyHash);
  // The status update keeps both fields.
  assert.equal(receipts[0].status, "settled");
  assert.equal(receipts[0].rule, "limits[0]");
});

test("a response that is not 402 passes through: no signing, no receipt", async () => {
  const evm = spyEvmSigner();
  const ledger = new MemoryLedger();
  const pay = wrapFetch(async () => new Response("free", { status: 200 }), { signers: { evm }, policy: POLICY, ledger });
  const response = await pay("https://api.example.com/free");
  assert.equal(await response.text(), "free");
  assert.equal(evm.calls, 0);
  assert.equal(ledger.list().length, 0);
});

test("a second 402 after paying throws PaymentFailed and is not paid twice", async () => {
  const { server, evm, pay, ledger } = await setup({ accepts: [evmReq()], mode: "again-402" });
  await assert.rejects(pay(URL_PAID), err => {
    assert.ok(err instanceof PaymentFailed, String(err));
    assert.equal(err.status, 402);
    assert.equal(err.reason, "insufficient_funds");
    assert.equal(err.receiptId, ledger.list()[0].id);
    assert.equal(err.response.status, 402);
    return true;
  });
  assert.equal(server.state.paidRequests, 1);
  assert.equal(evm.calls, 1);
  assert.equal(ledger.list()[0].status, "failed");
});

test("v1: a second 402 carries the reason in the body", async () => {
  const { server, pay, ledger } = await setup({ x402Version: 1, accepts: [evmReqV1()], mode: "again-402" });
  await assert.rejects(pay(URL_PAID), err => err instanceof PaymentFailed && err.reason === "insufficient_funds");
  assert.equal(server.state.paidRequests, 1);
  assert.equal(ledger.list()[0].status, "failed");
});

for (const [mode, status, expected, transaction] of [
  ["settle-false", 200, "failed", null],
  ["settlement-pending", 200, "pending", "tx-pending"],
  ["server-error-settled", 500, "settled", "tx-pending"],
  ["server-error", 500, "failed", null],
  ["no-settle-header", 200, "pending", null],
]) {
  test(`settlement: ${mode} -> receipt ${expected}, response returned`, async () => {
    const { pay, ledger } = await setup({ accepts: [evmReq()], mode, transaction: "tx-pending" });
    const response = await pay(URL_PAID);
    assert.equal(response.status, status);
    const [receipt] = ledger.list();
    assert.equal(receipt.status, expected);
    assert.equal(receipt.transaction, transaction);
  });
}

test("settlement_pending keeps counting toward the limits", async () => {
  const policy = { ...POLICY, limits: [{ network: "eip155:84532", asset: "*", maxPerRequest: "10000", maxPerDay: "10000" }] };
  const ledger = new MemoryLedger();
  const first = await setup({ accepts: [evmReq()], policy, ledger, mode: "settlement-pending" });
  await first.pay(URL_PAID);
  await assert.rejects(first.pay(URL_PAID), err => err instanceof PaymentDenied && err.entries[0].reason === "over-daily");
});

test("a transport error on the paid request marks the receipt failed and rethrows", async () => {
  const { pay, ledger, evm } = await setup({ accepts: [evmReq()], mode: "network-error" });
  await assert.rejects(pay(URL_PAID), /fetch failed/);
  assert.equal(evm.calls, 1);
  assert.equal(ledger.list()[0].status, "failed");
});

test("a failure while building the payment (unknown Solana mint) marks the reserved receipt failed", async () => {
  const policy = { ...POLICY, limits: [{ network: "solana:*", asset: "*", maxPerRequest: "100000" }] };
  const unknownMint = solReq("10000", { asset: "So11111111111111111111111111111111111111112" });
  const { server, svm, pay, ledger } = await setup({ accepts: [unknownMint], policy });
  await assert.rejects(pay(URL_PAID), /Failed to create payment payload/);
  assert.equal(svm.calls, 0);
  assert.equal(server.state.paidRequests, 0);
  assert.deepEqual(ledger.list().map(r => r.status), ["failed"]);
});

test("denial: PaymentDenied with every entry's reason, signer never called, no receipt", async () => {
  const accepts = [evmReq("100001"), solReq("10000", { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" })];
  const { server, evm, svm, pay, ledger } = await setup({ accepts });
  const rpcCallsBefore = offline.rpc.calls.length;
  await assert.rejects(pay(URL_PAID), err => {
    assert.ok(err instanceof PaymentDenied);
    assert.deepEqual(err.entries.map(e => ({ ...e })), [
      { index: 0, reason: "over-per-request" },
      { index: 1, reason: "network-not-allowed" },
    ]);
    assert.equal(err.approval, undefined);
    return true;
  });
  assert.equal(evm.calls + svm.calls, 0);
  assert.equal(server.state.requests, 1);
  assert.equal(ledger.list().length, 0);
  assert.equal(offline.rpc.calls.length, rpcCallsBefore, "no Solana RPC traffic either");
});

test("ask: the callback approves; receipt says ask / human", async () => {
  const seen = [];
  const { evm, pay, ledger } = await setup({
    accepts: [evmReq("60000")],
    approve: request => {
      seen.push({ ...request, signedBefore: evm.calls });
      return true;
    },
  });
  const response = await pay(URL_PAID);
  assert.equal(response.status, 200);
  assert.deepEqual(seen, [
    {
      scheme: "exact",
      network: "eip155:84532",
      asset: evmReq().asset,
      amount: "60000",
      payTo: evmReq().payTo,
      origin: "https://api.example.com",
      signedBefore: 0,
    },
  ]);
  const [receipt] = ledger.list();
  assert.equal(receipt.decision, "ask");
  assert.equal(receipt.approvedBy, "human");
  assert.equal(receipt.status, "settled");
  assert.equal(receipt.policyHash, policyHash(POLICY));
  assert.equal(receipt.rule, "limits[0]");
});

test("ask: the receipt records the rule of the decision made again after approval", async () => {
  // A wildcard rule first that never covers Solana, then the Solana rule with askAbove.
  const policy = {
    ...POLICY,
    limits: [
      { network: "eip155:*", asset: "*", maxPerRequest: "100000" },
      { network: "solana:*", asset: "*", maxPerRequest: "200000", maxPerDay: "300000", askAbove: "150000" },
    ],
  };
  const ledger = new MemoryLedger();
  const { pay } = await setup({
    accepts: [solReq("160000")],
    policy,
    ledger,
    approve: async () => {
      // While the human decides, another Solana payment lands; the limits still hold.
      await ledger.put({
        v: 1, id: "concurrent", ts: new Date().toISOString(), origin: "https://other.example", network: solReq().network,
        asset: solReq().asset, amount: "100000", payTo: solReq().payTo, scheme: "exact", x402Version: 2,
        decision: "allow", approvedBy: "policy", status: "pending", transaction: null,
      });
      return true;
    },
  });
  const response = await pay(URL_PAID);
  assert.equal(response.status, 200);
  const receipt = ledger.list().find(r => r.id !== "concurrent");
  assert.equal(receipt.decision, "ask");
  assert.equal(receipt.approvedBy, "human");
  assert.equal(receipt.rule, "limits[1]");
  assert.equal(receipt.policyHash, policyHash(policy));
});

test("ask: a callback that returns anything but true refuses; nothing signed", async () => {
  for (const answer of [false, "yes", 1, undefined]) {
    const { evm, pay, server } = await setup({ accepts: [evmReq("60000")], approve: () => answer });
    await assert.rejects(pay(URL_PAID), err => err instanceof PaymentDenied && err.approval === "rejected");
    assert.equal(evm.calls, 0);
    assert.equal(server.state.paidRequests, 0);
  }
});

test("ask: without a callback the payment is refused", async () => {
  const { evm, pay } = await setup({ accepts: [evmReq("60000")] });
  await assert.rejects(pay(URL_PAID), err => err instanceof PaymentDenied && err.approval === "absent");
  assert.equal(evm.calls, 0);
});

test("ask: a callback that throws stops the payment; nothing signed", async () => {
  const { evm, pay, ledger } = await setup({
    accepts: [evmReq("60000")],
    approve: () => {
      throw new Error("prompt closed");
    },
  });
  await assert.rejects(pay(URL_PAID), /prompt closed/);
  assert.equal(evm.calls, 0);
  assert.equal(ledger.list().length, 0);
});

test("ask: state is re-checked after approval (a concurrent payment used the budget)", async () => {
  const policy = {
    ...POLICY,
    limits: [{ network: "eip155:84532", asset: "*", maxPerRequest: "100000", maxPerDay: "100000", askAbove: "50000" }],
  };
  const ledger = new MemoryLedger();
  const { pay } = await setup({
    accepts: [evmReq("60000")],
    policy,
    ledger,
    approve: async () => {
      // While the human decides, another payment of 50000 lands.
      await ledger.put({
        v: 1, id: "concurrent", ts: new Date().toISOString(), origin: "https://other.example", network: "eip155:84532",
        asset: evmReq().asset, amount: "50000", payTo: evmReq().payTo, scheme: "exact", x402Version: 2,
        decision: "allow", approvedBy: "policy", status: "pending", transaction: null,
      });
      return true;
    },
  });
  await assert.rejects(pay(URL_PAID), err => err instanceof PaymentDenied && err.entries[0].reason === "over-daily");
});

test("daily budget: settled and pending payments count, failed ones do not", async () => {
  const policy = { ...POLICY, limits: [{ network: "eip155:84532", asset: "*", maxPerRequest: "10000", maxPerDay: "25000" }] };
  const ledger = new MemoryLedger();
  const failing = await setup({ accepts: [evmReq()], policy, ledger, mode: "again-402" });
  await assert.rejects(failing.pay(URL_PAID), PaymentFailed);
  const ok = await setup({ accepts: [evmReq()], policy, ledger });
  assert.equal((await ok.pay(URL_PAID)).status, 200);
  assert.equal((await ok.pay(URL_PAID)).status, 200);
  await assert.rejects(ok.pay(URL_PAID), err => err instanceof PaymentDenied && err.entries[0].reason === "over-daily");
  assert.deepEqual(ledger.list().map(r => r.status), ["failed", "settled", "settled"]);
});

test("daily budget resets on the next UTC day", async () => {
  const policy = { ...POLICY, limits: [{ network: "eip155:84532", asset: "*", maxPerRequest: "10000", maxPerDay: "10000" }] };
  let now = Date.UTC(2026, 10, 30, 23, 59, 0);
  const { pay } = await setup({ accepts: [evmReq()], policy, now: () => now });
  await pay(URL_PAID);
  await assert.rejects(pay(URL_PAID), err => err.entries?.[0].reason === "over-daily");
  now = Date.UTC(2026, 11, 1, 0, 0, 1);
  assert.equal((await pay(URL_PAID)).status, 200);
});

test("rate limit: maxPaymentsPerMinute, then the window slides", async () => {
  let now = NOW_MS;
  const { pay } = await setup({ accepts: [evmReq()], policy: { ...POLICY, maxPaymentsPerMinute: 2 }, now: () => now });
  await pay(URL_PAID);
  await pay(URL_PAID);
  await assert.rejects(pay(URL_PAID), err => err instanceof PaymentDenied && err.entries[0].reason === "rate-limited");
  now += 61_000;
  assert.equal((await pay(URL_PAID)).status, 200);
});

test("concurrent requests: the pending receipt counts, so only one of two is paid", async () => {
  const { server, pay, ledger } = await setup({ accepts: [evmReq()], policy: { ...POLICY, maxPaymentsPerMinute: 1 } });
  const results = await Promise.allSettled([pay(URL_PAID), pay(URL_PAID)]);
  const paid = results.filter(r => r.status === "fulfilled");
  const denied = results.filter(r => r.status === "rejected");
  assert.equal(paid.length, 1);
  assert.equal(denied.length, 1);
  assert.ok(denied[0].reason instanceof PaymentDenied);
  assert.equal(denied[0].reason.entries[0].reason, "rate-limited");
  assert.equal(server.state.paidRequests, 1);
  assert.equal(ledger.list().length, 1);
});

test("receipts hold the origin only: never the path, query, fragment, headers, body or signature", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plug402-"));
  const ledger = new JsonlLedger(join(dir, "receipts.jsonl"));
  const { pay, server } = await setup({ accepts: [evmReq(), solReq()], ledger });
  await pay("https://api.example.com:8443/premium-data?token=secret-query-value#frag", {
    method: "POST",
    headers: { authorization: "Bearer secret-header-value" },
    body: JSON.stringify({ secret: "secret-body-value" }),
  });
  const text = readFileSync(ledger.path, "utf8");
  const payload = server.state.payloads[0];
  for (const needle of ["premium-data", "token", "secret", "Bearer", "frag", payload.payload.signature]) {
    assert.ok(!text.includes(needle), `receipt must not contain ${needle}`);
  }
  const receipts = await ledger.list();
  assert.equal(receipts[0].origin, "https://api.example.com:8443");
  assert.deepEqual(Object.keys(receipts[0]), [
    "v", "id", "ts", "origin", "network", "asset", "amount", "payTo", "scheme", "x402Version", "decision", "approvedBy", "status", "transaction",
    "policyHash", "rule",
  ]);
});

test("JSONL ledger: pending is written before the paid request, then settled; budgets persist across instances", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plug402-"));
  const path = join(dir, "receipts.jsonl");
  let linesAtPaidRequest;
  const server = createMockX402Server({ accepts: [evmReq()] });
  const spyFetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.headers.has("PAYMENT-SIGNATURE")) linesAtPaidRequest = readFileSync(path, "utf8").trim().split("\n");
    return server.fetch(request);
  };
  const policy = { ...POLICY, limits: [{ network: "*", asset: "*", maxPerRequest: "10000", maxPerDay: "10000" }] };
  const pay = wrapFetch(spyFetch, { signers: { evm: spyEvmSigner() }, policy, ledger: new JsonlLedger(path) });
  await pay(URL_PAID);
  assert.equal(linesAtPaidRequest.length, 1);
  assert.equal(JSON.parse(linesAtPaidRequest[0]).status, "pending");
  const lines = readFileSync(path, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => l.status), ["pending", "settled"]);
  assert.equal(lines[0].id, lines[1].id);

  // A new process (new ledger instance on the same file) sees today's spend.
  const again = wrapFetch(server.fetch, { signers: { evm: spyEvmSigner() }, policy, ledger: new JsonlLedger(path) });
  await assert.rejects(again(URL_PAID), err => err instanceof PaymentDenied && err.entries[0].reason === "over-daily");
});

test("a request that already carries a payment header is passed through, never paid", async () => {
  const { server, evm, pay, ledger } = await setup({ accepts: [evmReq()] });
  const response = await pay(URL_PAID, { headers: { "PAYMENT-SIGNATURE": "e30=" } });
  assert.equal(response.status, 402);
  assert.equal(evm.calls, 0);
  assert.equal(server.state.requests, 1);
  assert.equal(ledger.list().length, 0);
});

test("unsupported (step 1a): Permit2 and unknown payment flows are skipped; known flows are paid", async () => {
  const extra = more => ({ extra: { name: "USDC", version: "2", ...more } });
  const accepts = [
    evmReq("10000", extra({ assetTransferMethod: "permit2" })),
    evmReq("10000", extra({ paymentFlow: "layaway" })),
    evmReq("20000", extra({ assetTransferMethod: "eip3009", paymentFlow: "upfront" })),
  ];
  const { server, pay } = await setup({ accepts });
  assert.equal((await pay(URL_PAID)).status, 200);
  assert.deepEqual(server.state.payloads[0].accepted, accepts[2]);

  const only = await setup({ accepts: accepts.slice(0, 2) });
  await assert.rejects(only.pay(URL_PAID), err => {
    assert.deepEqual(err.entries.map(e => e.reason), ["unsupported", "unsupported"]);
    return true;
  });
  assert.equal(only.evm.calls, 0);
});

test("unsupported (client check, after the policy): no signer for the chain, with a detail", async () => {
  const evmOnly = createMockX402Server({ accepts: [solReq(), evmReq()] });
  const payEvm = wrapFetch(evmOnly.fetch, { signers: { evm: spyEvmSigner() }, policy: POLICY });
  assert.equal((await payEvm(URL_PAID)).status, 200);
  assert.equal(evmOnly.state.payloads[0].accepted.network, "eip155:84532");

  // The policy's reason comes first: the over-limit entry reports over-per-request.
  const solOnly = createMockX402Server({ accepts: [solReq("10000"), solReq("999999999")] });
  const payNone = wrapFetch(solOnly.fetch, { signers: { evm: spyEvmSigner() }, policy: POLICY });
  await assert.rejects(payNone(URL_PAID), err => {
    assert.ok(err instanceof PaymentDenied);
    assert.deepEqual(err.entries.map(e => ({ ...e })), [
      { index: 0, reason: "unsupported", detail: "no signer for solana" },
      { index: 1, reason: "over-per-request" },
    ]);
    return true;
  });
});

test("a scheme the policy allows but this client does not implement is unsupported", async () => {
  const policy = { ...POLICY, schemes: ["exact", "upto"] };
  const { pay, evm } = await setup({ accepts: [evmReq("10000", { scheme: "upto" })], policy });
  await assert.rejects(pay(URL_PAID), err => err.entries?.[0].detail === "scheme upto is not implemented");
  assert.equal(evm.calls, 0);
});

test("unsupported: no Solana transaction version in common with the facilitator", async () => {
  const v1Only = solReq("10000", { extra: { feePayer: solReq().extra.feePayer, transactionVersions: [1] } });
  const server = createMockX402Server({ accepts: [v1Only] });
  const svm = await spySvmSigner();
  const pay = wrapFetch(server.fetch, { signers: { svm }, policy: POLICY, svm: { ...SVM_CONFIG, transactionVersions: [0] } });
  await assert.rejects(pay(URL_PAID), err => err.entries?.[0].detail === "no common Solana transaction version");
  assert.equal(svm.calls, 0);
});

test("Solana splits: payto-not-allowed for an unlisted recipient; else unsupported by @x402/svm 2.32", async () => {
  const SPLIT = "BPFLoaderUpgradeab1e11111111111111111111111";
  const split = solReq("10000", { extra: { feePayer: solReq().extra.feePayer, splits: [{ payTo: SPLIT, amount: "1000" }] } });
  const blocked = await setup({ accepts: [split], policy: { ...POLICY, payTo: [solReq().payTo] } });
  await assert.rejects(blocked.pay(URL_PAID), err => err instanceof PaymentDenied && err.entries[0].reason === "payto-not-allowed");
  assert.equal(blocked.svm.calls, 0);

  for (const entry of [split, solReq("10000", { extra: { feePayer: solReq().extra.feePayer, ataCreationRequired: true } })]) {
    const listed = await setup({ accepts: [entry], policy: { ...POLICY, payTo: [solReq().payTo, SPLIT] } });
    await assert.rejects(listed.pay(URL_PAID), err => err instanceof PaymentDenied && err.entries[0].reason === "unsupported");
    assert.equal(listed.svm.calls, 0);
  }
  const empty = await setup({ accepts: [solReq("10000", { extra: { feePayer: solReq().extra.feePayer, splits: [] } })] });
  assert.equal((await empty.pay(URL_PAID)).status, 200);
});

test("insecure origin: plain http to a non-loopback host is refused unless allowHttp", async () => {
  const denied = await setup({ accepts: [evmReq(), solReq()] });
  await assert.rejects(denied.pay("http://api.example.com/premium-data"), err => {
    assert.ok(err instanceof PaymentDenied);
    assert.deepEqual(err.entries.map(e => ({ ...e })), [
      { index: 0, reason: "insecure-origin" },
      { index: 1, reason: "insecure-origin" },
    ]);
    return true;
  });
  assert.equal(denied.evm.calls + denied.svm.calls, 0);

  for (const url of ["http://localhost:4021/x", "http://127.0.0.1:8080/x", "http://[::1]:3000/x"]) {
    const loopback = await setup({ accepts: [evmReq()] });
    assert.equal((await loopback.pay(url)).status, 200, url);
    assert.equal(loopback.ledger.list()[0].origin, new URL(url).origin);
  }

  const allowed = await setup({ accepts: [evmReq()], policy: { ...POLICY, allowHttp: true } });
  assert.equal((await allowed.pay("http://api.example.com/premium-data")).status, 200);
});

test("a 402 without x402 data is returned unchanged; nothing signed", async () => {
  const evm = spyEvmSigner();
  const big = "x".repeat(2 * 1024 * 1024);
  for (const make of [
    () => new Response("pay me", { status: 402 }),
    () => Response.json({ error: "payment required", x402Version: 2 }, { status: 402 }),
    () => new Response(big, { status: 402 }),
  ]) {
    const ledger = new MemoryLedger();
    const pay = wrapFetch(async () => make(), { signers: { evm }, policy: POLICY, ledger });
    const response = await pay(URL_PAID);
    assert.equal(response.status, 402);
    assert.ok((await response.text()).length > 0, "body still readable");
    assert.equal(ledger.list().length, 0);
  }
  assert.equal(evm.calls, 0);
});

test("a malformed PAYMENT-REQUIRED header is an error; nothing signed", async () => {
  const evm = spyEvmSigner();
  const pay = wrapFetch(async () => new Response("", { status: 402, headers: { "PAYMENT-REQUIRED": "not base64 json!" } }), {
    signers: { evm },
    policy: POLICY,
  });
  await assert.rejects(pay(URL_PAID), /payment requirements/);
  assert.equal(evm.calls, 0);
});

test("wrapFetch validates its options up front", () => {
  const evm = spyEvmSigner();
  assert.throws(() => wrapFetch(fetch, { signers: { evm }, policy: { version: 1, networks: [] } }), PolicyError);
  assert.throws(() => wrapFetch(fetch, { signers: {}, policy: POLICY }), TypeError);
  assert.throws(() => wrapFetch(undefined, { signers: { evm }, policy: POLICY }), TypeError);
  const pay = wrapFetch(fetch, { signers: { evm }, policy: JSON.stringify(POLICY) });
  assert.ok(pay.ledger instanceof MemoryLedger);
  assert.deepEqual(pay.policy.networks, POLICY.networks);
});
