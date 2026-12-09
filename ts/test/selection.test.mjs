import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  MemoryLedger,
  parsePolicy,
  PaymentDenied,
  sameAddress,
  selectRequirement,
  wrapFetch,
} from "../dist/index.js";
import { createMockX402Server } from "./helpers/mock-server.mjs";
import { NOW_MS, offlineSolana, readVectors, spyEvmSigner, spySvmSigner, SVM_CONFIG } from "./helpers/fixtures.mjs";

const vectors = readVectors("selection.json");
let offline;
before(() => {
  offline = offlineSolana();
});
after(() => offline.restore());

test("spec/vectors/selection.json has cases", () => {
  assert.ok(vectors.cases.length >= 12);
});

function stateFor(c) {
  return r => {
    const hit = c.state.spentToday.find(s => s.network === r.network && sameAddress(r.network, s.asset, r.asset));
    return { spentToday: hit ? hit.amount : "0", paymentsLastMinute: c.state.paymentsLastMinute };
  };
}

const familiesOf = c => c.signers ?? ["eip155", "solana"];

for (const c of vectors.cases) {
  test(`selection vector (decisions): ${c.name}`, () => {
    const families = familiesOf(c);
    const selection = selectRequirement(parsePolicy(c.policy), c.accepts, c.x402Version, {
      state: stateFor(c),
      origin: c.origin,
      unsupported: r => (families.includes(r.network.split(":")[0]) ? undefined : "no signer"),
    });
    assert.deepEqual(
      selection.entries.map(e => ({ index: e.index, decision: e.decision, reason: e.reason })),
      c.expected.entries,
    );
  });
}

/** Seeds a ledger so that its state matches the vector's state at NOW_MS. */
function seededLedger(c) {
  const ledger = new MemoryLedger();
  let n = 0;
  const base = {
    v: 1,
    origin: "https://seed.example",
    payTo: "seed",
    scheme: "exact",
    x402Version: 2,
    decision: "allow",
    approvedBy: "policy",
    status: "settled",
    transaction: null,
  };
  for (const s of c.state.spentToday) {
    // Earlier the same UTC day, outside the last minute.
    ledger.put({ ...base, id: `seed${n++}`, ts: new Date(NOW_MS - 3_600_000).toISOString(), network: s.network, asset: s.asset, amount: s.amount });
  }
  for (let i = 0; i < c.state.paymentsLastMinute; i++) {
    // Within the last minute on an unrelated network, so spentToday is unaffected.
    ledger.put({ ...base, id: `seed${n++}`, ts: new Date(NOW_MS - 1_000).toISOString(), network: "eip155:1", asset: "0x0000000000000000000000000000000000000001", amount: "0" });
  }
  return ledger;
}

for (const c of vectors.cases) {
  test(`selection vector (end to end through wrapFetch): ${c.name}`, async () => {
    const server = createMockX402Server({ x402Version: c.x402Version, accepts: c.accepts });
    const evm = spyEvmSigner();
    const svm = await spySvmSigner();
    const ledger = seededLedger(c);
    const seeded = ledger.list().length;
    const approvals = [];
    const approve =
      c.approval === "absent"
        ? undefined
        : async request => {
            approvals.push({ request, signaturesSoFar: evm.calls + svm.calls });
            assert.ok(Object.isFrozen(request));
            return c.approval === "approve";
          };
    const families = familiesOf(c);
    const pay = wrapFetch(server.fetch, {
      signers: {
        ...(families.includes("eip155") ? { evm } : {}),
        ...(families.includes("solana") ? { svm } : {}),
      },
      policy: c.policy,
      ledger,
      approve,
      svm: SVM_CONFIG,
      now: () => NOW_MS,
    });

    if (c.expected.outcome === "pay") {
      const response = await pay(`${c.origin}/premium-data?q=1`);
      assert.equal(response.status, 200);
      assert.equal(server.state.paidRequests, 1);
      assert.deepEqual(server.state.errors, []);
      const sent = server.state.payloads[0];
      const chosen = c.accepts[c.expected.paid.index];
      if (c.x402Version === 2) assert.deepEqual(sent.accepted, chosen);
      else assert.equal(sent.network, chosen.network);
      assert.equal(evm.calls + svm.calls, 1, "signed exactly once");
      const receipts = ledger.list().slice(seeded);
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].decision, c.expected.paid.decision);
      assert.equal(receipts[0].approvedBy, c.expected.paid.approvedBy);
      assert.equal(receipts[0].policyHash, c.expected.paid.policyHash);
      assert.equal(receipts[0].rule, c.expected.paid.rule);
      assert.equal(pay.policyHash, c.expected.paid.policyHash);
      assert.equal(receipts[0].status, "settled");
    } else {
      await assert.rejects(pay(`${c.origin}/premium-data`), err => {
        assert.ok(err instanceof PaymentDenied, String(err));
        assert.deepEqual(
          err.entries.map(e => ({ index: e.index, reason: e.reason })),
          c.expected.entries.map(e => ({ index: e.index, reason: e.reason })),
        );
        return true;
      });
      assert.equal(server.state.paidRequests, 0);
      assert.equal(evm.calls + svm.calls, 0, "nothing signed");
      assert.equal(ledger.list().length, seeded, "no receipt written");
    }

    if (c.expected.approvalRequest === null) {
      assert.equal(approvals.length, 0);
    } else {
      assert.equal(approvals.length, 1);
      assert.deepEqual({ ...approvals[0].request }, c.expected.approvalRequest);
      assert.equal(approvals[0].signaturesSoFar, 0, "approval comes before any signature");
    }
  });
}
