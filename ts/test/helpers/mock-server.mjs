// An in-process mock x402 resource server (spec section 5): a fetch function,
// no sockets. It answers 402 with the payment requirements, checks the paid
// request's payload (shape; EVM signature recovery; Solana payer signature)
// and answers 200 with a settlement header.

import assert from "node:assert/strict";
import { getAddress, recoverTypedDataAddress } from "viem";
import {
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  verifySignature,
} from "@solana/kit";

export const RESOURCE = {
  url: "https://api.example.com/premium-data",
  description: "Access to premium market data",
  mimeType: "application/json",
};

const b64json = value => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

const V1_CHAIN_IDS = { base: 8453, "base-sepolia": 84532 };

async function verifyEvm(x402Version, requirement, payload) {
  const { authorization, signature } = payload;
  const amount = x402Version === 2 ? requirement.amount : requirement.maxAmountRequired;
  const chainId = x402Version === 2 ? Number(requirement.network.split(":")[1]) : V1_CHAIN_IDS[requirement.network];
  assert.equal(authorization.to, getAddress(requirement.payTo), "authorization.to");
  assert.equal(authorization.value, amount, "authorization.value");
  assert.match(authorization.nonce, /^0x[0-9a-f]{64}$/, "nonce");
  assert.ok(BigInt(authorization.validBefore) > BigInt(authorization.validAfter), "validity window");
  const recovered = await recoverTypedDataAddress({
    domain: {
      name: requirement.extra.name,
      version: requirement.extra.version,
      chainId,
      verifyingContract: getAddress(requirement.asset),
    },
    types: AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization",
    message: {
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
    signature,
  });
  assert.equal(recovered, getAddress(authorization.from), "signature recovers to authorization.from");
  return recovered;
}

async function verifySvm(x402Version, requirement, payload) {
  const amount = BigInt(x402Version === 2 ? requirement.amount : requirement.maxAmountRequired);
  const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(payload.transaction, "base64")));
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const accounts = message.staticAccounts.map(String);
  assert.equal(accounts[0], requirement.extra.feePayer, "fee payer is the first account");
  assert.equal(tx.signatures[requirement.extra.feePayer], null, "fee payer has not signed");
  const signers = Object.entries(tx.signatures).filter(([, sig]) => sig !== null);
  assert.equal(signers.length, 1, "exactly one client signature");
  const [payer, signature] = signers[0];
  const ok = await verifySignature(await getPublicKeyFromAddress(payer), signature, tx.messageBytes);
  assert.ok(ok, "payer signature verifies");
  const transfer = message.instructions.find(ix => ix.data?.[0] === 12); // TransferChecked
  assert.ok(transfer, "TransferChecked present");
  const data = Buffer.from(transfer.data);
  assert.equal(data.readBigUInt64LE(1), amount, "transfer amount");
  return payer;
}

/**
 * @param {object} options
 * @param {1|2} [options.x402Version]
 * @param {object[]} options.accepts
 * @param {"ok"|"again-402"|"settle-false"|"server-error"|"no-settle-header"|"network-error"} [options.mode]
 * @param {string} [options.transaction] settlement transaction id
 */
export function createMockX402Server({ x402Version = 2, accepts, mode = "ok", transaction = "0xfeedbeef" }) {
  const state = { requests: 0, paidRequests: 0, payloads: [], payers: [], errors: [] };

  function paymentRequired(error) {
    if (x402Version === 2) {
      const pr = { x402Version: 2, error, resource: RESOURCE, accepts };
      return new Response(JSON.stringify({}), {
        status: 402,
        headers: { "PAYMENT-REQUIRED": b64json(pr), "content-type": "application/json" },
      });
    }
    return Response.json({ x402Version: 1, error, accepts }, { status: 402 });
  }

  function settleHeaders(success, network, payer) {
    const settle = { success, transaction: success ? transaction : "", network, payer };
    if (!success) settle.errorReason = "insufficient_funds";
    return { [x402Version === 2 ? "PAYMENT-RESPONSE" : "X-PAYMENT-RESPONSE"]: b64json(settle) };
  }

  async function fetch(input, init) {
    const request = new Request(input, init);
    state.requests += 1;
    const header = request.headers.get(x402Version === 2 ? "PAYMENT-SIGNATURE" : "X-PAYMENT");
    if (!header) return paymentRequired(x402Version === 2 ? "Payment required" : "X-PAYMENT header is required");

    state.paidRequests += 1;
    const payload = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    state.payloads.push(payload);
    let requirement;
    let payer;
    try {
      assert.equal(payload.x402Version, x402Version);
      if (x402Version === 2) {
        requirement = accepts.find(a => JSON.stringify(a) === JSON.stringify(payload.accepted));
        assert.ok(requirement, "accepted is one of accepts, unchanged");
        assert.deepEqual(payload.resource, RESOURCE);
      } else {
        requirement = accepts.find(a => a.scheme === payload.scheme && a.network === payload.network);
        assert.ok(requirement, "scheme and network match an accepts entry");
      }
      const evm = requirement.network.startsWith("eip155:") || requirement.network in V1_CHAIN_IDS;
      payer = evm ? await verifyEvm(x402Version, requirement, payload.payload) : await verifySvm(x402Version, requirement, payload.payload);
      state.payers.push(payer);
    } catch (error) {
      state.errors.push(error);
      return paymentRequired("invalid_payload");
    }

    const network = requirement.network;
    switch (mode) {
      case "ok":
        return Response.json({ data: "premium" }, { status: 200, headers: settleHeaders(true, network, payer) });
      case "again-402":
        return paymentRequired("insufficient_funds");
      case "settle-false":
        return Response.json({ error: "settlement failed" }, { status: 200, headers: settleHeaders(false, network, payer) });
      case "server-error":
        return new Response("boom", { status: 500 });
      case "no-settle-header":
        return Response.json({ data: "premium" }, { status: 200 });
      case "network-error":
        throw new TypeError("fetch failed");
      default:
        throw new Error(`unknown mode ${mode}`);
    }
  }

  return { fetch, state };
}
