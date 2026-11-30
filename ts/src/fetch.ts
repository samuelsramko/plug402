/**
 * wrapFetch: pays x402 `402 Payment Required` responses through the official
 * `@x402/fetch` / `@x402/core` client, under a plug402 spend policy.
 *
 * How the policy runs before anything is signed (all official hooks):
 *
 * 1. `x402HTTPClient.onPaymentRequired` (async, runs after the 402 is parsed and
 *    before any payload is created): decides every `accepts` entry, asks the
 *    approval callback if needed, writes the `pending` receipt, or throws
 *    `PaymentDenied`.
 * 2. `x402Client.registerPolicy` + the requirements selector: narrow `accepts`
 *    to exactly the entry the policy chose (by object identity).
 * 3. `x402Client.onBeforePaymentCreation` (async, can abort; runs right before
 *    the scheme's `createPaymentPayload`, the only code that signs): aborts
 *    unless the selected entry is the approved one, a pending receipt exists and
 *    nothing was signed yet for this request.
 *
 * Source (@x402 2.32.0, commit e35bf884):
 * https://github.com/x402-foundation/x402/blob/e35bf8846f3e40f584f7235ea96c0841cb597b27/typescript/packages/http/fetch/src/index.ts#L103-L121
 * https://github.com/x402-foundation/x402/blob/e35bf8846f3e40f584f7235ea96c0841cb597b27/typescript/packages/core/src/http/x402HTTPClient.ts#L62-L85
 * https://github.com/x402-foundation/x402/blob/e35bf8846f3e40f584f7235ea96c0841cb597b27/typescript/packages/core/src/client/x402Client.ts#L545-L570
 */
import type { ClientEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { ExactEvmSchemeV1 } from "@x402/evm/exact/v1/client";
import type { ClientSvmConfig, ClientSvmSigner } from "@x402/svm";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { ExactSvmSchemeV1 } from "@x402/svm/exact/v1/client";
import {
  decodePaymentResponseHeader,
  wrapFetchWithPayment,
  x402Client,
  x402HTTPClient,
  type PaymentRequired,
  type SchemeNetworkClient,
} from "@x402/fetch";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { PaymentDenied, PaymentFailed, type DeniedEntry } from "./errors.js";
import {
  ledgerState,
  MemoryLedger,
  newReceiptId,
  originOf,
  type Ledger,
  type Receipt,
  type ReceiptStatus,
} from "./ledger.js";
import {
  decideNormalized,
  isEvmNetwork,
  normalizeRequirement,
  parsePolicy,
  selectRequirement,
  V1_NETWORKS,
  type EntryResult,
  type NormalizedRequirement,
  type Policy,
} from "./policy.js";

/** Read-only data passed to the approval callback (spec section 3.2, step 3). */
export interface ApprovalRequest {
  readonly scheme: string;
  /** CAIP-2 id. */
  readonly network: string;
  readonly asset: string;
  /** Atomic units, decimal string. */
  readonly amount: string;
  readonly payTo: string;
  /** Scheme, host and port of the requested URL. */
  readonly origin: string;
}

/** Return `true` to approve; anything else refuses. */
export type ApproveCallback = (request: ApprovalRequest) => boolean | Promise<boolean>;

export interface Signers {
  /** Signs EIP-3009 authorizations on `eip155:*` networks (viem account, or an adapter). */
  readonly evm?: ClientEvmSigner;
  /** Partially signs Solana transactions on `solana:*` networks (a Kit `TransactionSigner`). */
  readonly svm?: ClientSvmSigner;
}

export interface WrapFetchOptions {
  readonly signers: Signers;
  /** A policy object or JSON string (spec/policy.schema.json); validated up front. */
  readonly policy: Policy | Record<string, unknown> | string;
  /** Where receipts go; defaults to a new {@link MemoryLedger}. */
  readonly ledger?: Ledger;
  /** Called for an entry above `askAbove` when no entry is within policy. */
  readonly approve?: ApproveCallback;
  /** Options for the official Solana client (`rpcUrl`, `transactionVersions`). */
  readonly svm?: ClientSvmConfig;
  /** Clock in milliseconds since the epoch; for tests. */
  readonly now?: () => number;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** A fetch that pays under the policy. Exposes the ledger and the parsed policy. */
export interface PaidFetch extends FetchLike {
  readonly ledger: Ledger;
  readonly policy: Policy;
}

interface SchemeSet {
  readonly v2: ReadonlyArray<readonly [string, SchemeNetworkClient]>;
  readonly v1: ReadonlyArray<readonly [string, SchemeNetworkClient]>;
  readonly evm: boolean;
  readonly svm: boolean;
}

function buildSchemes(signers: Signers, svmConfig: ClientSvmConfig | undefined): SchemeSet {
  const v2: Array<readonly [string, SchemeNetworkClient]> = [];
  const v1: Array<readonly [string, SchemeNetworkClient]> = [];
  if (signers.evm) {
    v2.push(["eip155:*", new ExactEvmScheme(signers.evm)]);
    const scheme = new ExactEvmSchemeV1(signers.evm);
    for (const [name, caip2] of Object.entries(V1_NETWORKS)) if (isEvmNetwork(caip2)) v1.push([name, scheme]);
  }
  if (signers.svm) {
    v2.push(["solana:*", new ExactSvmScheme(signers.svm, svmConfig)]);
    const scheme = new ExactSvmSchemeV1(signers.svm, svmConfig);
    for (const [name, caip2] of Object.entries(V1_NETWORKS)) if (caip2.startsWith("solana:")) v1.push([name, scheme]);
  }
  return { v2, v1, evm: Boolean(signers.evm), svm: Boolean(signers.svm) };
}

/** Payment flows an `exact` client can build (official spec section 6.1). */
const PAYMENT_FLOWS = new Set([undefined, null, "authorization", "upfront"]);

/**
 * Whether this add-on can pay an entry: a signer for its namespace, the
 * EIP-3009 transfer method on EVM, no `extra.splits` on Solana (v0.1 scope).
 */
function payableWith(schemes: SchemeSet) {
  return (raw: unknown, r: NormalizedRequirement): boolean => {
    const extra = ((raw as { extra?: unknown }).extra ?? {}) as Record<string, unknown>;
    if (typeof extra !== "object" || extra === null) return false;
    if (!PAYMENT_FLOWS.has(extra.paymentFlow as string | undefined)) return false;
    if (isEvmNetwork(r.network)) {
      return schemes.evm && (extra.assetTransferMethod === undefined || extra.assetTransferMethod === "eip3009");
    }
    if (r.network?.startsWith("solana:")) {
      const splits = extra.splits;
      return schemes.svm && (splits === undefined || (Array.isArray(splits) && splits.length === 0));
    }
    return false;
  };
}

const locks = new WeakMap<object, Promise<void>>();

/** Runs `fn` exclusively per ledger, so decide-and-reserve is atomic within a process. */
async function withLock<T>(key: object, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => (release = resolve));
  const tail = previous.then(() => current);
  locks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

interface Attempt {
  chosen?: object;
  receipt?: Receipt;
  signed: boolean;
}

function settleHeader(headers: Headers): { success: boolean; transaction: string | null } | undefined {
  const value = headers.get("PAYMENT-RESPONSE") ?? headers.get("X-PAYMENT-RESPONSE");
  if (!value) return undefined;
  try {
    const settle = decodePaymentResponseHeader(value);
    if (typeof settle.success !== "boolean") return undefined;
    const tx = typeof settle.transaction === "string" && settle.transaction.length > 0 ? settle.transaction : null;
    return { success: settle.success, transaction: tx };
  } catch {
    return undefined;
  }
}

function serverReason(response: Response, paymentRequiredBody: string | undefined): string | undefined {
  let reason: unknown;
  const header = response.headers.get("PAYMENT-REQUIRED");
  if (header) {
    try {
      reason = decodePaymentRequiredHeader(header).error;
    } catch {
      /* ignore */
    }
  }
  if (reason === undefined && paymentRequiredBody) {
    try {
      reason = (JSON.parse(paymentRequiredBody) as { error?: unknown }).error;
    } catch {
      /* ignore */
    }
  }
  return typeof reason === "string" && reason.length > 0 ? reason.slice(0, 200) : undefined;
}

/**
 * Wraps a fetch so that `402 Payment Required` responses are paid with the given
 * signers, through the official x402 client, under the spend policy.
 *
 * - Nothing is signed unless the policy allows the entry, or it asks and the
 *   approval callback returns `true`. Otherwise `PaymentDenied` is thrown.
 * - A request is paid at most once. A second `402` throws `PaymentFailed`.
 * - A `pending` receipt is written before the paid request is sent and updated
 *   to `settled` or `failed` from the response.
 */
export function wrapFetch(fetchImpl: FetchLike, options: WrapFetchOptions): PaidFetch {
  if (typeof fetchImpl !== "function") throw new TypeError("plug402: wrapFetch needs a fetch function");
  const policy = parsePolicy(options.policy);
  const ledger = options.ledger ?? new MemoryLedger();
  const now = options.now ?? (() => Date.now());
  const approve = options.approve;
  const signers = options.signers ?? {};
  if (!signers.evm && !signers.svm) {
    throw new TypeError("plug402: wrapFetch needs at least one signer (signers.evm or signers.svm)");
  }
  const schemes = buildSchemes(signers, options.svm);
  const payable = payableWith(schemes);

  async function reserve(
    attempt: Attempt,
    chosen: object,
    r: NormalizedRequirement & { network: string },
    origin: string,
    decision: "allow" | "ask",
  ): Promise<void> {
    const receipt: Receipt = {
      v: 1,
      id: newReceiptId(),
      ts: new Date(now()).toISOString(),
      origin,
      network: r.network,
      asset: r.asset,
      amount: r.amount.toString(),
      payTo: r.payTo,
      scheme: r.scheme,
      x402Version: r.x402Version,
      decision,
      approvedBy: decision === "allow" ? "policy" : "human",
      status: "pending",
      transaction: null,
    };
    await ledger.put(receipt);
    attempt.chosen = chosen;
    attempt.receipt = receipt;
  }

  async function finish(attempt: Attempt, status: ReceiptStatus, transaction: string | null): Promise<void> {
    const receipt = attempt.receipt;
    if (!receipt || receipt.status !== "pending") return;
    const updated: Receipt = { ...receipt, status, transaction };
    attempt.receipt = updated;
    await ledger.put(updated);
  }

  /** Decide, ask, reserve. Throws PaymentDenied when nothing may be paid. */
  async function authorize(paymentRequired: PaymentRequired, origin: string, attempt: Attempt): Promise<void> {
    const x402Version = paymentRequired.x402Version;
    const accepts: readonly unknown[] = Array.isArray(paymentRequired.accepts) ? paymentRequired.accepts : [];
    const stateAt = (receipts: readonly Receipt[]) => (r: { network: string; asset: string }) =>
      ledgerState(receipts, r.network, r.asset, now());

    const first = await withLock(ledger, async () => {
      const receipts = await ledger.list();
      const selection = selectRequirement(policy, accepts, x402Version, { state: stateAt(receipts), payable });
      const pick = selection.pick;
      if (pick?.decision === "allow") {
        const r = normalizeRequirement(accepts[pick.index], x402Version) as NormalizedRequirement & { network: string };
        await reserve(attempt, accepts[pick.index] as object, r, origin, "allow");
      }
      return selection;
    });
    if (attempt.receipt) return;

    const entries: DeniedEntry[] = first.entries.map(e => ({ index: e.index, reason: e.reason }));
    const pick = first.pick;
    if (!pick) throw new PaymentDenied(entries);
    if (!approve) throw new PaymentDenied(entries, "absent");

    const raw = accepts[pick.index] as object;
    const r = normalizeRequirement(raw, x402Version) as NormalizedRequirement & { network: string };
    const request: ApprovalRequest = Object.freeze({
      scheme: r.scheme,
      network: r.network,
      asset: r.asset,
      amount: r.amount.toString(),
      payTo: r.payTo,
      origin,
    });
    const approved = (await approve(request)) === true;
    if (!approved) throw new PaymentDenied(entries, "rejected");

    // Re-check the approved entry against fresh state: other payments may have
    // landed while the human was deciding.
    await withLock(ledger, async () => {
      const receipts = await ledger.list();
      const again = decideNormalized(policy, r, stateAt(receipts));
      if (again.decision === "deny") {
        const updated: EntryResult[] = first.entries.map(e =>
          e.index === pick.index ? { index: e.index, decision: "deny", reason: again.reason } : e,
        );
        throw new PaymentDenied(updated.map(e => ({ index: e.index, reason: e.reason })));
      }
      await reserve(attempt, raw, r, origin, "ask");
    });
  }

  const paidFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    // A request that already carries a payment is never paid again.
    if (request.headers.has("PAYMENT-SIGNATURE") || request.headers.has("X-PAYMENT")) {
      return fetchImpl(request);
    }
    const origin = originOf(request.url);
    const attempt: Attempt = { signed: false };

    const client = new x402Client((_version, requirements) => {
      const selected = requirements.find(r => r === attempt.chosen);
      if (!selected) throw new Error("plug402: no payment requirement was approved by the spend policy");
      return selected;
    });
    client.setSpendControls(false); // the plug402 policy replaces the SDK's default spend controls
    for (const [pattern, scheme] of schemes.v2) client.register(pattern as `${string}:${string}`, scheme);
    for (const [name, scheme] of schemes.v1) client.registerV1(name, scheme);
    client.registerPolicy((_version, requirements) => requirements.filter(r => r === attempt.chosen));
    client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
      if (attempt.chosen === undefined || attempt.receipt === undefined || selectedRequirements !== attempt.chosen) {
        return { abort: true, reason: "plug402: requirement not approved by the spend policy" };
      }
      if (attempt.signed) return { abort: true, reason: "plug402: this request was already paid once" };
      attempt.signed = true;
      return undefined;
    });

    const http = new x402HTTPClient(client).onPaymentRequired(async ({ paymentRequired }) => {
      if (attempt.receipt) throw new Error("plug402: this request was already paid once");
      await authorize(paymentRequired, origin, attempt);
    });

    let response: Response;
    try {
      response = await wrapFetchWithPayment(fetchImpl, http)(request);
    } catch (error) {
      await finish(attempt, "failed", null);
      throw error;
    }
    if (!attempt.receipt) return response; // no payment was made

    const receiptId = attempt.receipt.id;
    if (response.status === 402) {
      const body = await response.clone().text().catch(() => undefined);
      await finish(attempt, "failed", null);
      throw new PaymentFailed(402, receiptId, serverReason(response, body), response);
    }
    const settle = settleHeader(response.headers);
    if (settle?.success === true) await finish(attempt, "settled", settle.transaction);
    else if (settle?.success === false || !response.ok) await finish(attempt, "failed", settle?.transaction ?? null);
    // A 2xx without a settlement header stays `pending` and keeps counting toward limits.
    return response;
  };

  return Object.assign(paidFetch, { ledger, policy });
}
