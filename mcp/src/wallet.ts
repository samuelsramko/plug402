/**
 * The wallet: private keys from an environment variable or a file, never from
 * the config file, and never echoed. Errors name the variable, not the value.
 */
import { readFileSync, statSync } from "node:fs";
import { createKeyPairSignerFromBytes, getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { privateKeyToAccount } from "viem/accounts";
import type { Signers } from "plug402";
import { toX402Signer } from "plug402/viem";
import { ConfigError } from "./config.js";

export const EVM_KEY_VAR = "PLUG402_EVM_PRIVATE_KEY";
export const SOLANA_KEY_VAR = "PLUG402_SOLANA_SECRET_KEY";

export interface Wallet {
  readonly signers: Signers;
  /** Public addresses (safe to show). */
  readonly addresses: { readonly evm?: string; readonly solana?: string };
  /** Replaces every known form of the loaded key material with "[redacted]". */
  readonly redact: (text: string) => string;
  /** Non-fatal notes for the log (e.g. a key file readable by other users). */
  readonly warnings: readonly string[];
}

type Env = Record<string, string | undefined>;

/** Reads NAME or NAME_FILE (not both). Removes both from `env` once read. */
function readSecret(env: Env, name: string, warnings: string[]): string | undefined {
  const direct = env[name]?.trim();
  const file = env[`${name}_FILE`]?.trim();
  delete env[name];
  delete env[`${name}_FILE`];
  if (direct && file) throw new ConfigError(`set ${name} or ${name}_FILE, not both`);
  if (direct) return direct;
  if (!file) return undefined;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    throw new ConfigError(`cannot read the file named by ${name}_FILE (${code}): ${file}`);
  }
  try {
    if ((statSync(file).mode & 0o077) !== 0) {
      warnings.push(`the file named by ${name}_FILE is readable by other users; run chmod 600 on it`);
    }
  } catch {
    /* stat after a successful read: ignore */
  }
  const value = text.trim();
  if (!value) throw new ConfigError(`the file named by ${name}_FILE is empty`);
  return value;
}

const HEX_KEY = /^(0x)?([0-9a-fA-F]{64})$/;

const toHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");

function parseSolanaSecret(value: string): Uint8Array {
  let bytes: Uint8Array;
  try {
    if (value.startsWith("[")) {
      const parsed = JSON.parse(value) as unknown;
      if (!Array.isArray(parsed) || parsed.some(b => !Number.isInteger(b) || b < 0 || b > 255)) throw new Error("bad");
      bytes = Uint8Array.from(parsed as number[]);
    } else {
      bytes = new Uint8Array(getBase58Encoder().encode(value));
    }
  } catch {
    throw new ConfigError(`${SOLANA_KEY_VAR} is not a base58 string or a JSON byte array`);
  }
  if (bytes.length !== 64) {
    bytes.fill(0);
    throw new ConfigError(`${SOLANA_KEY_VAR} must be a 64-byte secret key (seed and public key), as solana-keygen writes it`);
  }
  return bytes;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A redactor for the given secret strings: hex compares case-insensitively, everything else exactly. */
export function makeRedactor(secrets: readonly string[]): (text: string) => string {
  const patterns = [...new Set(secrets.filter(s => s.length >= 16))]
    .sort((a, b) => b.length - a.length)
    .map(s => new RegExp(escapeRegExp(s), /^[0-9a-fA-F]+$/.test(s) ? "gi" : "g"));
  return (text: string) => patterns.reduce((out, pattern) => out.replace(pattern, "[redacted]"), text);
}

/**
 * Loads the signers from `PLUG402_EVM_PRIVATE_KEY` / `PLUG402_EVM_PRIVATE_KEY_FILE`
 * (a 32-byte hex key) and `PLUG402_SOLANA_SECRET_KEY` / `PLUG402_SOLANA_SECRET_KEY_FILE`
 * (a 64-byte secret key, base58 or a JSON byte array). At least one is required.
 * The variables are removed from `env` after reading.
 */
export async function loadWallet(env: Env): Promise<Wallet> {
  const warnings: string[] = [];
  const secrets: string[] = [];
  const signers: { evm?: Signers["evm"]; svm?: Signers["svm"] } = {};
  const addresses: { evm?: string; solana?: string } = {};

  const evmRaw = readSecret(env, EVM_KEY_VAR, warnings);
  const solanaRaw = readSecret(env, SOLANA_KEY_VAR, warnings);

  if (evmRaw !== undefined) {
    secrets.push(evmRaw);
    const match = HEX_KEY.exec(evmRaw);
    if (!match) throw new ConfigError(`${EVM_KEY_VAR} is not a 32-byte hex private key`);
    const hex = (match[2] as string).toLowerCase();
    secrets.push(hex);
    let account;
    try {
      account = privateKeyToAccount(`0x${hex}`);
    } catch {
      throw new ConfigError(`${EVM_KEY_VAR} is not a valid secp256k1 private key`);
    }
    signers.evm = toX402Signer(account);
    addresses.evm = account.address;
  }

  if (solanaRaw !== undefined) {
    secrets.push(solanaRaw);
    const bytes = parseSolanaSecret(solanaRaw);
    const base58 = getBase58Decoder();
    secrets.push(base58.decode(bytes), base58.decode(bytes.subarray(0, 32)), toHex(bytes), toHex(bytes.subarray(0, 32)));
    try {
      const signer = await createKeyPairSignerFromBytes(bytes);
      signers.svm = signer;
      addresses.solana = signer.address;
    } catch {
      throw new ConfigError(`${SOLANA_KEY_VAR} is not a valid Ed25519 secret key (the public key half does not match)`);
    } finally {
      bytes.fill(0);
    }
  }

  if (!signers.evm && !signers.svm) {
    throw new ConfigError(
      `no wallet: set ${EVM_KEY_VAR}_FILE (or ${EVM_KEY_VAR}) and/or ${SOLANA_KEY_VAR}_FILE (or ${SOLANA_KEY_VAR})`,
    );
  }
  return { signers: Object.freeze(signers), addresses: Object.freeze(addresses), redact: makeRedactor(secrets), warnings };
}
