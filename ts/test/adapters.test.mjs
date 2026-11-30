import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import { Wallet as WalletV5 } from "ethers5";
import { privateKeyToAccount } from "viem/accounts";
import { createClient, createKeyPairSignerFromPrivateKeyBytes } from "@solana/kit";
import { Keypair } from "@solana/web3.js";
import { fromEthersSigner, typesForEthers } from "../dist/ethers.js";
import { toX402Signer, x402Actions } from "../dist/viem.js";
import { x402 } from "../dist/kit.js";
import { fromWeb3jsKeypair, fromWeb3jsWallet } from "../dist/web3js.js";
import { createMockX402Server } from "./helpers/mock-server.mjs";
import {
  EVM_PRIVATE_KEY,
  evmReq,
  offlineSolana,
  POLICY,
  SOLANA_SEED,
  solReq,
  SVM_CONFIG,
  URL_PAID,
} from "./helpers/fixtures.mjs";

let offline;
before(() => {
  offline = offlineSolana();
});
after(() => offline.restore());

const TYPES_WITH_DOMAIN = {
  EIP712Domain: [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
  ],
  Mail: [
    { name: "from", type: "Person" },
    { name: "to", type: "Person[]" },
    { name: "contents", type: "string" },
  ],
  Person: [
    { name: "name", type: "string" },
    { name: "wallet", type: "address" },
  ],
  Unused: [{ name: "x", type: "uint256" }],
};

test("typesForEthers drops EIP712Domain and types not reachable from the primary type", () => {
  assert.deepEqual(Object.keys(typesForEthers(TYPES_WITH_DOMAIN, "Mail")).sort(), ["Mail", "Person"]);
  assert.throws(() => typesForEthers(TYPES_WITH_DOMAIN, "Missing"), TypeError);
});

test("ethers v6, ethers v5 and viem sign the same nested typed data identically (EIP712Domain present)", async () => {
  const account = privateKeyToAccount(EVM_PRIVATE_KEY);
  const domain = { name: "Ether Mail", version: "1", chainId: 84532, verifyingContract: "0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC" };
  const person = (name, wallet) => ({ name, wallet });
  const message = {
    from: person("Cow", "0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826"),
    to: [person("Bob", "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB")],
    contents: "Hello, Bob!",
  };
  const args = { domain, types: TYPES_WITH_DOMAIN, primaryType: "Mail", message };
  const expected = await account.signTypedData(args);
  for (const signer of [
    toX402Signer(account),
    await fromEthersSigner(new Wallet(EVM_PRIVATE_KEY)),
    await fromEthersSigner(new WalletV5(EVM_PRIVATE_KEY)),
  ]) {
    assert.equal(signer.address, account.address);
    assert.equal(await signer.signTypedData(args), expected);
  }
});

test("fromEthersSigner refuses an object that cannot sign typed data", async () => {
  await assert.rejects(fromEthersSigner({ getAddress: async () => "0x1" }), TypeError);
});

test("toX402Signer refuses a JSON-RPC account without a client, and a client without an account", () => {
  assert.throws(() => toX402Signer({ address: "0x1111111111111111111111111111111111111111", type: "json-rpc" }), TypeError);
  assert.throws(() => toX402Signer({ account: undefined, signTypedData: async () => "0x" }), TypeError);
});

test("viem: a wallet client with a JSON-RPC account signs through the client (eth_signTypedData_v4)", async () => {
  const account = privateKeyToAccount(EVM_PRIVATE_KEY);
  const calls = [];
  const client = {
    account: { address: account.address, type: "json-rpc" },
    async signTypedData({ account: acct, ...args }) {
      calls.push(acct.address);
      return account.signTypedData(args);
    },
  };
  const server = createMockX402Server({ accepts: [evmReq()] });
  const { x402: x } = x402Actions({ policy: POLICY, fetch: server.fetch })(client);
  assert.equal((await x.fetch(URL_PAID)).status, 200);
  assert.deepEqual(calls, [account.address]);
  assert.equal(x.ledger.list()[0].status, "settled");
});

test("viem x402Actions with an svmSigner also pays Solana", async () => {
  const svm = await createKeyPairSignerFromPrivateKeyBytes(SOLANA_SEED);
  const server = createMockX402Server({ accepts: [solReq()] });
  const { x402: x } = x402Actions({ policy: POLICY, fetch: server.fetch, svmSigner: svm, svm: SVM_CONFIG })({
    account: privateKeyToAccount(EVM_PRIVATE_KEY),
    signTypedData: async () => {
      throw new Error("EVM must not sign");
    },
  });
  assert.equal((await x.fetch(URL_PAID)).status, 200);
  assert.equal(server.state.payers[0], svm.address);
});

test("web3.js Keypair and Kit signer produce the same Solana signature", async () => {
  const kit = await createKeyPairSignerFromPrivateKeyBytes(SOLANA_SEED);
  const fromV1 = await fromWeb3jsKeypair(Keypair.fromSeed(SOLANA_SEED));
  assert.equal(fromV1.address, kit.address);
  const data = new TextEncoder().encode("plug402");
  const [a] = await kit.signMessages([{ content: data, signatures: {} }]);
  const [b] = await fromV1.signMessages([{ content: data, signatures: {} }]);
  assert.deepEqual(b[fromV1.address], a[kit.address]);
});

test("fromWeb3jsWallet refuses a disconnected wallet and a wallet that changes the message", async () => {
  assert.throws(() => fromWeb3jsWallet({ publicKey: null, signTransaction: async t => t }), TypeError);
  const keypair = Keypair.fromSeed(SOLANA_SEED);
  const other = Keypair.fromSeed(new Uint8Array(32).fill(9));
  const tampering = {
    publicKey: keypair.publicKey,
    async signTransaction(tx) {
      tx.message.recentBlockhash = other.publicKey.toBase58();
      tx.sign([keypair]);
      return tx;
    },
  };
  const server = createMockX402Server({ accepts: [solReq()] });
  const { wrapFetch } = await import("../dist/index.js");
  const pay = wrapFetch(server.fetch, { signers: { svm: fromWeb3jsWallet(tampering) }, policy: POLICY, svm: SVM_CONFIG });
  await assert.rejects(pay(URL_PAID), /changed the transaction message/);
  assert.equal(server.state.paidRequests, 0);
});

test("Kit plugin: uses options.signer, else identity, else payer; refuses a client without one", async () => {
  const payer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(4));
  const identity = await createKeyPairSignerFromPrivateKeyBytes(SOLANA_SEED);
  const fetch = async () => new Response("free");
  assert.equal(createClient({ payer, identity }).use(x402({ policy: POLICY, fetch })).x402.signer, identity);
  assert.equal(createClient({ payer }).use(x402({ policy: POLICY, fetch })).x402.signer, payer);
  assert.equal(createClient({ payer }).use(x402({ policy: POLICY, fetch, signer: identity })).x402.signer, identity);
  assert.throws(() => createClient().use(x402({ policy: POLICY, fetch })), TypeError);
  const client = createClient({ payer, rpc: "kept" }).use(x402({ policy: POLICY, fetch }));
  assert.equal(client.rpc, "kept");
  assert.equal(await (await client.x402.fetch("https://api.example.com/free")).text(), "free");
});
