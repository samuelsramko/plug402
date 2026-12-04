/**
 * plug402-mcp: an MCP server that pays x402 APIs under the plug402 spend policy.
 * The CLI (`plug402-mcp`) serves it over stdio; these exports build it in-process.
 */
export { createPlug402Mcp, APPROVAL_KEY, SERVER_NAME, SERVER_VERSION, type Plug402Mcp, type Plug402McpOptions } from "./server.js";
export {
  buildConfig,
  ConfigError,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  loadConfig,
  normalizeOrigin,
  type ConfigInput,
  type ServerConfig,
} from "./config.js";
export { loadWallet, makeRedactor, EVM_KEY_VAR, SOLANA_KEY_VAR, type Wallet } from "./wallet.js";
export { checkTarget, guardedFetch, isPrivateAddress, systemLookup, type Lookup, type TargetCheck } from "./target.js";
export { describeNetwork, displayAmount, isTestnet, TESTNETS } from "./networks.js";
