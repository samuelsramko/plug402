import type { Reason } from "./policy.js";

/** One refused `accepts` entry: its index in the server's list and the reason code. */
export interface DeniedEntry {
  readonly index: number;
  readonly reason: Reason;
  /** Free text for an `unsupported` entry (e.g. "no signer for solana"). */
  readonly detail?: string;
}

/**
 * Nothing could be paid under the spend policy (spec section 3.2, step 4).
 * Nothing was signed. `entries` holds every `accepts` entry's index and reason.
 */
export class PaymentDenied extends Error {
  override readonly name = "PaymentDenied";
  readonly entries: readonly DeniedEntry[];
  /** For an entry that needed approval: `absent` (no callback) or `rejected`. */
  readonly approval?: "absent" | "rejected";

  constructor(entries: readonly DeniedEntry[], approval?: "absent" | "rejected") {
    const summary = entries.length === 0 ? "no payment options" : entries.map(e => `#${e.index} ${e.reason}`).join(", ");
    super(`payment denied by spend policy: ${summary}${approval ? ` (approval ${approval})` : ""}`);
    this.entries = Object.freeze(
      entries.map(e =>
        Object.freeze(e.detail ? { index: e.index, reason: e.reason, detail: e.detail } : { index: e.index, reason: e.reason }),
      ),
    );
    if (approval) this.approval = approval;
  }
}

/**
 * The request was paid once and the server answered `402` again. The payment is
 * not retried (spec section 2); its receipt is marked `failed` (unless the
 * server's settlement header says it settled or is still pending).
 */
export class PaymentFailed extends Error {
  override readonly name = "PaymentFailed";

  constructor(
    /** HTTP status of the paid request (402). */
    readonly status: number,
    /** The receipt of the failed payment. */
    readonly receiptId: string,
    /** The server's error code, when it sent one (e.g. `insufficient_funds`). */
    readonly reason: string | undefined,
    /** The server's response, body unread. */
    readonly response: Response,
  ) {
    super(`payment was not accepted (HTTP ${status}${reason ? `, ${reason}` : ""})`);
  }
}
