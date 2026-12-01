// A local x402 resource server for plug402's end-to-end tests, built on the
// official @x402/express middleware and the public testnet facilitator.
//
// Two paid routes on 127.0.0.1, 0.001 USDC each:
//   GET /evm  Base Sepolia (eip155:84532), paid to PLUG402_E2E_EVM_PAYTO
//   GET /svm  Solana devnet (solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1), paid to PLUG402_E2E_SVM_PAYTO
//
// Only the two public receiver addresses are read from the repository root .env
// (or the environment); no key is ever loaded. Testnets only. The log shows the
// route, the facilitator's verify/settle result and the public transaction id,
// never a payment payload or a header.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { ExactSvmScheme } from "@x402/svm/exact/server";

const BASE_SEPOLIA = "eip155:84532";
const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const PRICE = "$0.001"; // 1000 atomic units of USDC (6 decimals)
const HOST = "127.0.0.1";

const here = dirname(fileURLToPath(import.meta.url));

/** Reads only the named public variables from the root .env; the environment wins. */
function publicVars(names) {
  const out = {};
  const file = join(here, "..", "..", ".env");
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && names.includes(m[1])) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  for (const name of names) if (process.env[name]) out[name] = process.env[name];
  return out;
}

const vars = publicVars(["PLUG402_E2E_EVM_PAYTO", "PLUG402_E2E_SVM_PAYTO"]);
const evmPayTo = vars.PLUG402_E2E_EVM_PAYTO;
const svmPayTo = vars.PLUG402_E2E_SVM_PAYTO;
if (!evmPayTo && !svmPayTo) {
  console.error("set PLUG402_E2E_EVM_PAYTO and/or PLUG402_E2E_SVM_PAYTO (repository root .env or environment)");
  process.exit(1);
}

const port = Number(process.env.PORT ?? 4021);
const facilitatorUrl = process.env.FACILITATOR_URL ?? "https://x402.org/facilitator";
// A safety cap: refuse to settle more than this many payments per server run.
const maxSettlements = Number(process.env.MAX_SETTLEMENTS ?? 20);
let settlements = 0;

const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl }))
  .register(BASE_SEPOLIA, new ExactEvmScheme())
  .register(SOLANA_DEVNET, new ExactSvmScheme())
  .onAfterVerify(async ({ requirements, result }) => {
    const why = result.isValid ? "" : ` reason=${result.invalidReason ?? "?"} message=${result.invalidMessage ?? ""}`;
    console.log(`verify ${requirements.network} valid=${result.isValid}${why}`);
  })
  .onVerifyFailure(async ({ requirements, error }) => {
    console.log(`verify ${requirements.network} error: ${error.message}`);
  })
  .onBeforeSettle(async ({ requirements }) => {
    if (settlements >= maxSettlements) {
      console.log(`settle ${requirements.network} refused: MAX_SETTLEMENTS=${maxSettlements} reached`);
      return { abort: true, reason: "e2e_settlement_cap", message: "the e2e server's settlement cap is reached" };
    }
    settlements += 1;
  })
  .onAfterSettle(async ({ requirements, result }) => {
    const why = result.success ? "" : ` reason=${result.errorReason ?? "?"} message=${result.errorMessage ?? ""}`;
    console.log(
      `settle ${requirements.network} amount=${requirements.amount} success=${result.success} transaction=${result.transaction || "-"}${why}`,
    );
  })
  .onSettleFailure(async ({ requirements, error }) => {
    console.log(`settle ${requirements.network} error: ${error.message}`);
  });

const routes = {};
if (evmPayTo) {
  routes["GET /evm"] = {
    accepts: [{ scheme: "exact", price: PRICE, network: BASE_SEPOLIA, payTo: evmPayTo, maxTimeoutSeconds: 120 }],
    description: "plug402 e2e: Base Sepolia",
    mimeType: "application/json",
  };
}
if (svmPayTo) {
  routes["GET /svm"] = {
    accepts: [{ scheme: "exact", price: PRICE, network: SOLANA_DEVNET, payTo: svmPayTo, maxTimeoutSeconds: 120 }],
    description: "plug402 e2e: Solana devnet",
    mimeType: "application/json",
  };
}

const app = express();
app.get("/health", (_req, res) => res.json({ ok: true, routes: Object.keys(routes), settlements, maxSettlements }));
app.use(paymentMiddleware(routes, resourceServer));
app.get("/evm", (_req, res) => res.json({ ok: true, network: BASE_SEPOLIA }));
app.get("/svm", (_req, res) => res.json({ ok: true, network: SOLANA_DEVNET }));

app.listen(port, HOST, () => {
  console.log(`plug402 e2e server on http://${HOST}:${port} (facilitator ${facilitatorUrl})`);
  if (evmPayTo) console.log(`  GET /evm  ${PRICE} (USDC) on ${BASE_SEPOLIA} to ${evmPayTo}`);
  if (svmPayTo) console.log(`  GET /svm  ${PRICE} (USDC) on ${SOLANA_DEVNET} to ${svmPayTo}`);
  console.log(`  at most ${maxSettlements} settlements per run (MAX_SETTLEMENTS)`);
});
