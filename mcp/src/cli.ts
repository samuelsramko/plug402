#!/usr/bin/env node
/**
 * plug402-mcp: the MCP server over stdio. Configuration from `--config <path>`,
 * PLUG402_MCP_CONFIG and PLUG402_* environment variables (see README.md).
 * stdout carries the protocol; every log line goes to stderr, redacted.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { JsonlLedger, MemoryLedger, type Ledger } from "plug402";
import { ConfigError, loadConfig, type ServerConfig } from "./config.js";
import { createPlug402Mcp } from "./server.js";
import { loadWallet, type Wallet } from "./wallet.js";

let redact = (text: string) => text;
const log = (line: string) => {
  process.stderr.write(`plug402-mcp: ${redact(line)}\n`);
};

async function main(): Promise<void> {
  let wallet: Wallet;
  let config: ServerConfig;
  try {
    wallet = await loadWallet(process.env);
    redact = wallet.redact;
    config = loadConfig(process.env, process.argv.slice(2));
  } catch (error) {
    log(error instanceof ConfigError ? `cannot start: ${error.message}` : "cannot start: unexpected error while loading the configuration");
    process.exitCode = 1;
    return;
  }
  for (const warning of wallet.warnings) log(`warning: ${warning}`);

  let ledger: Ledger;
  if (config.receipts === null) {
    ledger = new MemoryLedger();
  } else {
    try {
      mkdirSync(dirname(config.receipts), { recursive: true, mode: 0o700 });
    } catch (error) {
      log(`cannot start: cannot create the receipts directory (${(error as NodeJS.ErrnoException).code ?? "error"}): ${dirname(config.receipts)}`);
      process.exitCode = 1;
      return;
    }
    ledger = new JsonlLedger(config.receipts);
  }

  const mcp = createPlug402Mcp({ config, signers: wallet.signers, addresses: wallet.addresses, ledger, redact, log });
  serveStdio(() => mcp.createServer(), { onerror: error => log(`transport error: ${error.message}`) });
  const wallets = [wallet.addresses.evm && `evm ${wallet.addresses.evm}`, wallet.addresses.solana && `solana ${wallet.addresses.solana}`]
    .filter(Boolean)
    .join(", ");
  log(
    `ready: wallet ${wallets}; networks ${config.policy.networks.join(", ")}${config.allowMainnet ? " (MAINNET ALLOWED)" : ""}; ` +
      `origins ${config.origins.join(", ")}; receipts ${config.receipts ?? "in memory"}`,
  );
}

main().catch(() => {
  log("cannot start: unexpected error");
  process.exitCode = 1;
});
