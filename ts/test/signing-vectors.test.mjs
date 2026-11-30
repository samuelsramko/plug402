// The signing vectors in spec/vectors/{evm,svm}-exact.json, reproduced through
// plug402's full path (wrapFetch -> official SDK -> mock server) with every adapter.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import { Wallet as WalletV5 } from "ethers5";
import { createWalletClient, custom } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { createClient, createKeyPairSignerFromPrivateKeyBytes } from "@solana/kit";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import { wrapFetch } from "../dist/index.js";
import { fromEthersSigner } from "../dist/ethers.js";
import { toX402Signer, x402Actions } from "../dist/viem.js";
import { x402 } from "../dist/kit.js";
import { fromWeb3jsKeypair, fromWeb3jsWallet } from "../dist/web3js.js";
import { createMockX402Server } from "./helpers/mock-server.mjs";
import { fixClock, fixRandomness } from "./helpers/offline.mjs";
import { offlineSolana, readVectors, SVM_CONFIG } from "./helpers/fixtures.mjs";

const evmVectors = readVectors("evm-exact.json");
const svmVectors = readVectors("svm-exact.json");
const bytes = h => Uint8Array.from(Buffer.from(h.slice(2), "hex"));
const OPEN_POLICY = {
  version: 1,
  networks: ["eip155:84532", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
  limits: [{ network: "*", asset: "*", maxPerRequest: "100000000" }],
};

let offline;
before(() => {
  offline = offlineSolana();
});
after(() => offline.restore());

/** Pays the vector's 402 through `pay` with the vector's clock and randomness; returns the header sent. */
async function headerSent(c, makePay, randomness) {
  const server = createMockX402Server({ x402Version: c.x402Version, accepts: c.inputs.paymentRequired.accepts });
  const pay = await makePay(server.fetch);
  const restoreClock = c.inputs.now ? fixClock(c.inputs.now) : () => {};
  const restoreRandom = fixRandomness(randomness);
  let response;
  try {
    response = await pay("https://api.example.com/premium-data");
  } finally {
    restoreRandom();
    restoreClock();
  }
  assert.equal(response.status, 200);
  assert.deepEqual(server.state.errors, []);
  assert.equal(server.state.paidRequests, 1);
  return server.state.payloads[0];
}

function assertPayload(c, payload) {
  assert.deepEqual(payload, c.expected.paymentPayload);
  const header = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  assert.equal(header, c.expected.header);
}

const evmSigners = {
  "viem local account": async () => toX402Signer(privateKeyToAccount(evmVectors.cases[0].inputs.privateKey)),
  "viem wallet client": async () =>
    toX402Signer(
      createWalletClient({
        account: privateKeyToAccount(evmVectors.cases[0].inputs.privateKey),
        chain: baseSepolia,
        transport: custom({ request: async () => { throw new Error("no RPC in tests"); } }),
      }),
    ),
  "ethers v6 Wallet": async () => fromEthersSigner(new Wallet(evmVectors.cases[0].inputs.privateKey)),
  "ethers v5 Wallet": async () => fromEthersSigner(new WalletV5(evmVectors.cases[0].inputs.privateKey)),
};

for (const c of evmVectors.cases) {
  for (const [name, makeSigner] of Object.entries(evmSigners)) {
    test(`evm vector "${c.name}" via ${name}: typed-data signature`, async () => {
      const signer = await makeSigner();
      assert.equal(signer.address, c.expected.payer);
      const m = c.expected.message;
      const signature = await signer.signTypedData({
        domain: c.expected.domain,
        types: c.expected.types,
        primaryType: c.expected.primaryType,
        message: { ...m, value: BigInt(m.value), validAfter: BigInt(m.validAfter), validBefore: BigInt(m.validBefore) },
      });
      assert.equal(signature, c.expected.signature);
    });

    test(`evm vector "${c.name}" via ${name}: wrapFetch sends the expected header`, async () => {
      const signer = await makeSigner();
      const payload = await headerSent(
        c,
        fetch => wrapFetch(fetch, { signers: { evm: signer }, policy: OPEN_POLICY }),
        { 32: bytes(c.inputs.nonce), 16: new Uint8Array(16) },
      );
      assertPayload(c, payload);
    });
  }

  test(`evm vector "${c.name}" via viem client.extend(x402Actions)`, async () => {
    const payload = await headerSent(
      c,
      fetch =>
        createWalletClient({
          account: privateKeyToAccount(c.inputs.privateKey),
          chain: baseSepolia,
          transport: custom({ request: async () => { throw new Error("no RPC in tests"); } }),
        }).extend(x402Actions({ policy: OPEN_POLICY, fetch })).x402.fetch,
      { 32: bytes(c.inputs.nonce), 16: new Uint8Array(16) },
    );
    assertPayload(c, payload);
  });
}

const seedOf = c => bytes(c.inputs.payerSeed);

/** A wallet-adapter-style wallet backed by a web3.js Keypair. */
function fakeWallet(keypair) {
  return {
    publicKey: keypair.publicKey,
    async signTransaction(transaction) {
      assert.ok(transaction instanceof VersionedTransaction);
      transaction.sign([keypair]);
      return transaction;
    },
  };
}

const svmSigners = {
  "Kit KeyPairSigner": c => createKeyPairSignerFromPrivateKeyBytes(seedOf(c)),
  "web3.js Keypair (fromWeb3jsKeypair)": c => fromWeb3jsKeypair(Keypair.fromSeed(seedOf(c))),
  "web3.js wallet adapter (fromWeb3jsWallet)": async c => fromWeb3jsWallet(fakeWallet(Keypair.fromSeed(seedOf(c)))),
};

for (const c of svmVectors.cases) {
  const randomness = { 16: c.inputs.memoNonce ? bytes(c.inputs.memoNonce) : new Uint8Array(16) };
  for (const [name, makeSigner] of Object.entries(svmSigners)) {
    test(`svm vector "${c.name}" via ${name}: wrapFetch sends the expected transaction`, async () => {
      const signer = await makeSigner(c);
      assert.equal(signer.address, c.expected.payer);
      const payload = await headerSent(
        c,
        fetch => wrapFetch(fetch, { signers: { svm: signer }, policy: OPEN_POLICY, svm: SVM_CONFIG }),
        randomness,
      );
      assertPayload(c, payload);
    });
  }

  test(`svm vector "${c.name}" via the Kit plugin (createClient().use(x402))`, async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(seedOf(c));
    const payload = await headerSent(
      c,
      fetch => createClient({ payer: signer }).use(x402({ policy: OPEN_POLICY, fetch, svm: SVM_CONFIG })).x402.fetch,
      randomness,
    );
    assertPayload(c, payload);
  });
}
