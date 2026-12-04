// The private key never appears in a tool result, an error, an elicitation, a
// log line or a receipt, whatever happens. Public test keys only.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyPairSignerFromPrivateKeyBytes, getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { JsonlLedger } from "plug402";
import { loadWallet } from "../dist/index.js";
import { connect, ERAS, EVM_PRIVATE_KEY, evmReq, offlineSolana, solReq, SVM_CONFIG, testConfig, URL_PAID } from "./helpers.mjs";

let offline;
before(() => {
  offline = offlineSolana();
});
after(() => offline.restore());

async function solanaSecret() {
  const seed = new Uint8Array(32).fill(1);
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const secret = new Uint8Array([...seed, ...getBase58Encoder().encode(signer.address)]);
  return { secret, base58: getBase58Decoder().decode(secret), seedBase58: getBase58Decoder().decode(seed) };
}

/** Every form of the two keys that must never be seen. */
async function forbiddenForms() {
  const hex = EVM_PRIVATE_KEY.slice(2);
  const { secret, base58, seedBase58 } = await solanaSecret();
  const toHex = bytes => Buffer.from(bytes).toString("hex");
  return [
    hex,
    hex.toUpperCase(),
    hex.slice(0, 24), // even a fragment
    base58,
    seedBase58,
    JSON.stringify([...secret]),
    toHex(secret),
    toHex(secret.subarray(0, 32)),
    Buffer.from(secret).toString("base64"),
  ];
}

function assertClean(label, text, forms) {
  const lower = text.toLowerCase();
  for (const form of forms) {
    const found = /^[0-9a-fA-F]+$/.test(form) ? lower.includes(form.toLowerCase()) : text.includes(form);
    assert.equal(found, false, `${label}: key material leaked`);
  }
}

for (const era of ERAS) {
  test(`${era}: no key material in results, elicitations, logs or receipts, in every outcome`, async () => {
    const forms = await forbiddenForms();
    const { base58 } = await solanaSecret();
    const env = { PLUG402_EVM_PRIVATE_KEY: EVM_PRIVATE_KEY, PLUG402_SOLANA_SECRET_KEY: base58 };
    const wallet = await loadWallet(env);
    assert.deepEqual(Object.keys(env), [], "the key variables are gone from the environment");
    const file = join(mkdtempSync(join(tmpdir(), "plug402-mcp-secrets-")), "receipts.jsonl");
    const ledger = new JsonlLedger(file);
    const outputs = [];
    const run = async (options, calls) => {
      const session = await connect({
        era,
        signers: wallet.signers,
        redact: wallet.redact,
        ledger,
        config: testConfig({ solanaRpcUrl: SVM_CONFIG.rpcUrl }),
        ...options,
      });
      outputs.push(JSON.stringify(await session.client.listTools()));
      for (const [name, args] of calls) {
        const result = await session.client.callTool({ name, arguments: args }).catch(error => ({ thrown: String(error) }));
        outputs.push(JSON.stringify(result));
      }
      outputs.push(JSON.stringify(session.elicitations), ...session.logs);
      await session.close();
    };

    await run({ accepts: [evmReq("10000")] }, [["pay_fetch", { url: URL_PAID }]]); // paid by the policy
    await run({ accepts: [solReq("10000")] }, [["pay_fetch", { url: URL_PAID }]]); // Solana
    await run({ accepts: [evmReq("75000")], elicit: "accept" }, [["pay_fetch", { url: URL_PAID }]]); // a person approves
    await run({ accepts: [evmReq("75000")], elicit: "decline" }, [["pay_fetch", { url: URL_PAID }]]);
    await run({ accepts: [evmReq("75000")], elicit: "none" }, [["pay_fetch", { url: URL_PAID }]]);
    await run({ accepts: [evmReq("150000")] }, [["pay_fetch", { url: URL_PAID }]]); // over the limit
    await run({ accepts: [evmReq("10000")], mode: "again-402" }, [["pay_fetch", { url: URL_PAID }]]);
    await run({ accepts: [evmReq("10000")], mode: "network-error" }, [["pay_fetch", { url: URL_PAID }]]);
    await run({ accepts: [evmReq("10000")] }, [
      ["pay_fetch", { url: "https://evil.example.com/" }],
      ["pay_fetch", { url: URL_PAID, headers: { "X-PAYMENT": "x" } }],
      ["pay_fetch", {}], // schema error
      ["pay_fetch", { url: URL_PAID, method: "TRACE" }],
      ["spend_status", {}],
      ["receipts", { limit: 100 }],
    ]);

    // A signer whose error message carries the key: the result is redacted.
    const leaky = {
      evm: {
        address: wallet.addresses.evm,
        signTypedData: async () => {
          throw new Error(`signer failed for key ${EVM_PRIVATE_KEY} (${EVM_PRIVATE_KEY.slice(2).toUpperCase()})`);
        },
      },
    };
    const session = await connect({ era, accepts: [evmReq("10000")], signers: leaky, redact: wallet.redact, ledger });
    const leakyResult = await session.call("pay_fetch", { url: URL_PAID });
    assert.equal(leakyResult.isError, true);
    assert.match(JSON.stringify(leakyResult), /\[redacted\]/);
    outputs.push(JSON.stringify(leakyResult), ...session.logs);
    await session.close();

    outputs.push(readFileSync(file, "utf8"));
    assert.ok(outputs.length > 20);
    for (const [i, output] of outputs.entries()) assertClean(`output ${i}`, output, forms);
  });
}
