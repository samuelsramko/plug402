/**
 * Server configuration: the spend policy, the origins the server may call, and
 * the safety switches. From a JSON config file (`--config <path>` or
 * `PLUG402_MCP_CONFIG`) and/or environment variables; the environment wins.
 * Private keys never come from here (see wallet.ts).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parsePolicy, PolicyError, type Policy } from "plug402";
import { isTestnet } from "./networks.js";

/** A configuration problem. The message never contains file contents or secret values. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export interface ServerConfig {
  readonly policy: Policy;
  /** Where the policy came from, for messages: a file path, or "inline". */
  readonly policySource: string;
  /** Origins (scheme://host[:port]) the server may send requests to. Nothing else is called. */
  readonly origins: readonly string[];
  /** Allow allowlisted host names that resolve to loopback, private or link-local addresses. */
  readonly allowPrivateNetwork: boolean;
  /** Allow policy networks that are not known testnets. Real money. */
  readonly allowMainnet: boolean;
  /** JSONL receipts file, or null to keep receipts in memory (budgets then reset on restart). */
  readonly receipts: string | null;
  /** Response bodies are cut at this many bytes. */
  readonly maxResponseBytes: number;
  /** Timeout for each HTTP request. */
  readonly requestTimeoutMs: number;
  /** Solana RPC for the official client (mint lookups, blockhash); default: the SDK's public endpoint. */
  readonly solanaRpcUrl?: string;
}

/** The config file / object shape (all optional here; required ones are checked). */
export interface ConfigInput {
  policy?: unknown;
  origins?: unknown;
  allowPrivateNetwork?: unknown;
  allowMainnet?: unknown;
  receipts?: unknown;
  maxResponseBytes?: unknown;
  requestTimeoutMs?: unknown;
  solanaRpcUrl?: unknown;
}

const CONFIG_KEYS = [
  "policy",
  "origins",
  "allowPrivateNetwork",
  "allowMainnet",
  "receipts",
  "maxResponseBytes",
  "requestTimeoutMs",
  "solanaRpcUrl",
] as const;

export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Normalizes "https://api.example.com/" to "https://api.example.com"; refuses paths, queries and credentials. */
export function normalizeOrigin(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new ConfigError("an origin must be a non-empty string");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ConfigError(`not a URL: origin "${value}"`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConfigError(`origin "${value}" must be http: or https:`);
  }
  if (url.username || url.password) throw new ConfigError(`origin "${value}" must not contain credentials`);
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new ConfigError(`origin "${value}" must be scheme://host[:port] only, without a path, query or fragment`);
  }
  return url.origin;
}

function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

function readJson(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(`cannot read the ${what} (${(error as NodeJS.ErrnoException).code ?? "unreadable"}): ${path}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ConfigError(`the ${what} is not valid JSON: ${path}`);
  }
}

function toPolicy(value: unknown, source: string): Policy {
  try {
    return parsePolicy(value as Record<string, unknown>);
  } catch (error) {
    if (error instanceof PolicyError) throw new ConfigError(`${source}: ${error.message}`);
    throw new ConfigError(`${source}: not a valid policy`);
  }
}

function bool(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new ConfigError(`${name} must be true or false`);
  return value;
}

function int(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/**
 * Validates a configuration object. `policy` is a policy object, or a path to a
 * policy JSON file (relative to `baseDir`). Throws {@link ConfigError}.
 */
export function buildConfig(input: ConfigInput, options: { baseDir?: string; home?: string } = {}): ServerConfig {
  const baseDir = options.baseDir ?? process.cwd();
  const home = options.home ?? homedir();
  for (const key of Object.keys(input)) {
    if (/key|secret|mnemonic|seed/i.test(key)) {
      throw new ConfigError(
        `"${key}": keys never go in the config file; use PLUG402_EVM_PRIVATE_KEY_FILE or PLUG402_SOLANA_SECRET_KEY_FILE`,
      );
    }
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) throw new ConfigError(`unknown config property "${key}"`);
  }

  let policy: Policy;
  let policySource: string;
  if (typeof input.policy === "string") {
    const path = resolve(baseDir, expandHome(input.policy, home));
    policy = toPolicy(readJson(path, "policy file"), path);
    policySource = path;
  } else if (typeof input.policy === "object" && input.policy !== null) {
    policy = toPolicy(input.policy, "policy");
    policySource = "inline";
  } else {
    throw new ConfigError("no spend policy: set PLUG402_POLICY to a policy file, or \"policy\" in the config file");
  }

  if (!Array.isArray(input.origins) || input.origins.length === 0) {
    throw new ConfigError(
      "no origins: list the origins the server may call in PLUG402_ORIGINS (comma-separated) or \"origins\" in the config file",
    );
  }
  const origins = [...new Set(input.origins.map(normalizeOrigin))];

  const allowMainnet = bool(input.allowMainnet, "allowMainnet");
  const mainnets = policy.networks.filter(n => !isTestnet(n));
  if (mainnets.length > 0 && !allowMainnet) {
    throw new ConfigError(
      `the policy allows ${mainnets.join(", ")}, which ${mainnets.length === 1 ? "is not a known testnet" : "are not known testnets"}. ` +
        "Mainnet payments move real money: set \"allowMainnet\": true in the config file (or PLUG402_ALLOW_MAINNET=1) only if you mean it",
    );
  }

  let receipts: string | null;
  if (input.receipts === undefined) receipts = join(home, ".plug402", "receipts.jsonl");
  else if (input.receipts === null || input.receipts === "memory") receipts = null;
  else if (typeof input.receipts === "string" && input.receipts.trim() !== "") {
    receipts = resolve(baseDir, expandHome(input.receipts.trim(), home));
  } else throw new ConfigError("receipts must be a file path, \"memory\" or null");

  let solanaRpcUrl: string | undefined;
  if (input.solanaRpcUrl !== undefined) {
    if (typeof input.solanaRpcUrl !== "string") throw new ConfigError("solanaRpcUrl must be a URL");
    let url: URL;
    try {
      url = new URL(input.solanaRpcUrl);
    } catch {
      throw new ConfigError("solanaRpcUrl must be a URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new ConfigError("solanaRpcUrl must be http: or https:");
    solanaRpcUrl = url.href;
  }

  return Object.freeze({
    policy,
    policySource,
    origins: Object.freeze(origins),
    allowPrivateNetwork: bool(input.allowPrivateNetwork, "allowPrivateNetwork"),
    allowMainnet,
    receipts,
    maxResponseBytes: int(input.maxResponseBytes, "maxResponseBytes", DEFAULT_MAX_RESPONSE_BYTES, 1, 10 * 1024 * 1024),
    requestTimeoutMs: int(input.requestTimeoutMs, "requestTimeoutMs", DEFAULT_REQUEST_TIMEOUT_MS, 1000, 300_000),
    ...(solanaRpcUrl ? { solanaRpcUrl } : {}),
  });
}

function envFlag(value: string | undefined, name: string): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  if (["1", "true", "yes"].includes(value.toLowerCase())) return true;
  if (["0", "false", "no"].includes(value.toLowerCase())) return false;
  throw new ConfigError(`${name} must be 1 or 0`);
}

/** `--config <path>` or `--config=<path>`; nothing else is accepted. */
function configPathFromArgv(argv: readonly string[]): string | undefined {
  let path: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--config") {
      path = argv[++i];
      if (!path) throw new ConfigError("--config needs a path");
    } else if (arg.startsWith("--config=")) {
      path = arg.slice("--config=".length);
    } else {
      throw new ConfigError(`unknown argument "${arg}" (only --config <path> is accepted)`);
    }
  }
  return path;
}

/**
 * Reads the configuration from an optional config file (`--config` or
 * `PLUG402_MCP_CONFIG`) and the environment: `PLUG402_POLICY` (policy file),
 * `PLUG402_ORIGINS` (comma- or space-separated), `PLUG402_ALLOW_MAINNET`,
 * `PLUG402_RECEIPTS` (file path or "memory"), `PLUG402_SOLANA_RPC_URL`.
 */
export function loadConfig(env: Record<string, string | undefined>, argv: readonly string[] = []): ServerConfig {
  const home = homedir();
  const file = configPathFromArgv(argv) ?? env.PLUG402_MCP_CONFIG;
  let input: ConfigInput = {};
  let baseDir = process.cwd();
  if (file) {
    const path = resolve(expandHome(file, home));
    const parsed = readJson(path, "config file");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ConfigError(`the config file must hold a JSON object: ${path}`);
    }
    input = { ...(parsed as ConfigInput) };
    baseDir = dirname(path);
  }
  // Paths from the environment are relative to the working directory, not the config file.
  if (env.PLUG402_POLICY) input.policy = resolve(expandHome(env.PLUG402_POLICY, home));
  if (env.PLUG402_ORIGINS) input.origins = env.PLUG402_ORIGINS.split(/[\s,]+/).filter(Boolean);
  const mainnet = envFlag(env.PLUG402_ALLOW_MAINNET, "PLUG402_ALLOW_MAINNET");
  if (mainnet !== undefined) input.allowMainnet = mainnet;
  if (env.PLUG402_RECEIPTS) {
    input.receipts = env.PLUG402_RECEIPTS === "memory" ? "memory" : resolve(expandHome(env.PLUG402_RECEIPTS, home));
  }
  if (env.PLUG402_SOLANA_RPC_URL) input.solanaRpcUrl = env.PLUG402_SOLANA_RPC_URL;
  return buildConfig(input, { baseDir, home });
}
