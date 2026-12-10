/**
 * Receipts and ledgers (spec/README.md sections 3.3 and 4).
 */
import { isAmount, sameAddress, type PolicyState } from "./policy.js";

export type ReceiptStatus = "pending" | "settled" | "failed";

/** One payment (spec section 4). Never holds URLs, queries, headers, bodies, signatures or payloads. */
export interface Receipt {
  readonly v: 1;
  /** 16 random bytes, hex. */
  readonly id: string;
  /** ISO 8601 UTC time the payment was authorized. */
  readonly ts: string;
  /** Scheme, host and port only. */
  readonly origin: string;
  /** CAIP-2 id (v1 names are mapped). */
  readonly network: string;
  readonly asset: string;
  readonly amount: string;
  readonly payTo: string;
  readonly scheme: string;
  readonly x402Version: number;
  readonly decision: "allow" | "ask";
  readonly approvedBy: "policy" | "human";
  readonly status: ReceiptStatus;
  /** Transaction hash or signature from the settlement response, or null. */
  readonly transaction: string | null;
  /**
   * The policy the payment was decided under: `"sha256:"` and the hex SHA-256 of
   * its canonical JSON (spec section 4.1). Set on every receipt plug402 writes;
   * absent on receipts written by plug402 0.1.
   */
  readonly policyHash?: string;
  /**
   * The limit rule that decided, `limits[i]` (zero-based index in the policy's
   * `limits`; spec section 4). For `ask`, the rule of the decision made again
   * after the human approved. Absent on receipts written by plug402 0.1.
   */
  readonly rule?: string;
}

/**
 * Stores receipts. `put` inserts a receipt or replaces the one with the same
 * `id`; `list` returns the latest version of every receipt.
 */
export interface Ledger {
  put(receipt: Receipt): void | Promise<void>;
  list(): readonly Receipt[] | Promise<readonly Receipt[]>;
}

/** The default ledger: receipts live in memory for the life of the process. */
export class MemoryLedger implements Ledger {
  readonly #receipts = new Map<string, Receipt>();

  put(receipt: Receipt): void {
    this.#receipts.set(receipt.id, Object.freeze(toReceiptJson(receipt)));
  }

  list(): readonly Receipt[] {
    return [...this.#receipts.values()];
  }
}

const RECEIPT_KEYS = [
  "v",
  "id",
  "ts",
  "origin",
  "network",
  "asset",
  "amount",
  "payTo",
  "scheme",
  "x402Version",
  "decision",
  "approvedBy",
  "status",
  "transaction",
  "policyHash",
  "rule",
] as const;

/** Fields a receipt written by plug402 0.1 does not have. */
const OPTIONAL_KEYS: ReadonlySet<string> = new Set(["policyHash", "rule"]);

/** Copies only the spec's receipt fields, in the spec's order (optional ones only when set). */
export function toReceiptJson(receipt: Receipt): Receipt {
  const out: Record<string, unknown> = {};
  for (const key of RECEIPT_KEYS) {
    if (OPTIONAL_KEYS.has(key) && receipt[key] === undefined) continue;
    out[key] = receipt[key];
  }
  return out as unknown as Receipt;
}

function isReceiptLike(value: unknown): value is Receipt {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return typeof r.id === "string" && typeof r.ts === "string" && typeof r.network === "string";
}

/**
 * A JSONL file ledger (spec section 4): one receipt per line, appended; a
 * status change appends the updated receipt and the last line for an `id`
 * wins. The file is created with mode 0600. Node.js only.
 *
 * Concurrency: writes from one process are serialized by `wrapFetch`; several
 * processes sharing one file are not coordinated.
 */
export class JsonlLedger implements Ledger {
  constructor(readonly path: string) {}

  async put(receipt: Receipt): Promise<void> {
    const fs = await import("node:fs/promises");
    await fs.appendFile(this.path, `${JSON.stringify(toReceiptJson(receipt))}\n`, { encoding: "utf8", mode: 0o600 });
  }

  async list(): Promise<readonly Receipt[]> {
    const fs = await import("node:fs/promises");
    let text: string;
    try {
      text = await fs.readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const byId = new Map<string, Receipt>();
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue; // a torn final line from a crash; skip it
      }
      if (!isReceiptLike(parsed)) continue;
      byId.set(parsed.id, Object.freeze(parsed)); // first-seen order, latest version

    }
    return [...byId.values()];
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDay(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

/**
 * Spend state for one network and asset from a ledger's receipts (spec section 3.3):
 * `spentToday` sums non-failed receipts on the current UTC day; `paymentsLastMinute`
 * counts non-failed receipts in the last 60 seconds across all networks and assets.
 */
export function ledgerState(
  receipts: readonly Receipt[],
  network: string,
  asset: string,
  nowMs: number,
): { spentToday: bigint; paymentsLastMinute: number } {
  const today = utcDay(nowMs);
  let spentToday = 0n;
  let paymentsLastMinute = 0;
  for (const r of receipts) {
    if (r.status === "failed") continue;
    const t = Date.parse(r.ts);
    if (Number.isNaN(t)) continue;
    if (t > nowMs - 60_000) paymentsLastMinute += 1;
    if (utcDay(t) === today && r.network === network && sameAddress(network, r.asset, asset) && isAmount(r.amount)) {
      spentToday += BigInt(r.amount);
    }
  }
  return { spentToday, paymentsLastMinute } satisfies PolicyState;
}

/** A receipt id: 16 random bytes, hex. */
export function newReceiptId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

/** Scheme, host and port of a URL (default ports omitted), never path, query or credentials. */
export function originOf(url: string): string {
  return new URL(url).origin;
}
