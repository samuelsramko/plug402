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
import { decodePaymentRequiredHeader, MAX_CONTROL_PLANE_RESPONSE_BYTES } from "@x402/core/http";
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
import { ruleRef } from "./hash.js";
import {
  decideNormalized,
  isEvmNetwork,
  normalizeRequirement,
  parsePolicy,
  policyHash as hashPolicy,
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

/** A fetch that pays under the policy. Exposes the ledger, the parsed policy and its hash. */
export interface PaidFetch extends FetchLike {
  readonly ledger: Ledger;
  readonly policy: Policy;
  /** The policy hash every receipt records (spec section 4.1), computed once here. */
  readonly policyHash: string;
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

/**
 * The client check (spec section 3.2, step 1), run on entries the policy would
 * allow or ask about: a signer for the entry's chain family, the `exact`
 * scheme, and a Solana transaction version both this client and the
 * facilitator accept. Transfer methods and payment flows are step 1a of the
 * decision table.
 */
function unsupportedWith(schemes: SchemeSet, svmConfig: ClientSvmConfig | undefined) {
  const clientVersions: readonly number[] = svmConfig?.transactionVersions ?? [0, 1];
  return (r: NormalizedRequirement & { network: string }): string | undefined => {
    const family = r.network.split(":")[0];
    if (family === "eip155" && !schemes.evm) return "no signer for eip155";
    if (family === "solana" && !schemes.svm) return "no signer for solana";
    if (family !== "eip155" && family !== "solana") return `no signer for ${family}`;
    if (r.scheme !== "exact") return `scheme ${r.scheme} is not implemented`;
    if (family === "solana") {
      // Payment terms the installed @x402/svm (2.32) does not build; its client
      // would sign one full transfer to payTo, which the facilitator rejects.
      const splits = r.extra.splits;
      if (splits !== undefined && splits !== null && !(Array.isArray(splits) && splits.length === 0)) {
        return "extra.splits is not implemented by the installed @x402/svm";
      }
      if (r.extra.ataCreationRequired === true) {
        return "extra.ataCreationRequired is not implemented by the installed @x402/svm";
      }
      const advertised = r.extra.transactionVersions ?? [0];
      if (!Array.isArray(advertised) || advertised.some(v => v !== 0 && v !== 1)) {
        return "invalid extra.transactionVersions";
      }
      if (!advertised.some(v => clientVersions.includes(v))) return "no common Solana transaction version";
    }
    return undefined;
  };
}

/** An allow or ask decision always comes from a limit rule (spec section 3.1, steps 8 and 9). */
function ruleIndexOf(result: { readonly ruleIndex?: number } | undefined): number {
  if (result?.ruleIndex === undefined) throw new Error("plug402: an allow or ask decision without a limit rule");
  return result.ruleIndex;
}

/** Thrown inside the wrapped fetch to hand a 402 without x402 data back unchanged. */
class NotX402 {
  constructor(readonly response: Response) {}
}

/**
 * Reads at most `limit` bytes of a clone of the body; undefined when it is
 * longer. The cancel of the clone's branch is not awaited: a tee branch's
 * cancel settles only once the other branch is cancelled or the source ends,
 * and the original body is still unread here.
 */
async function peekText(response: Response, limit: number): Promise<string | undefined> {
  const reader = response.clone().body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Whether a 402 carries x402 data: a PAYMENT-REQUIRED header, or a v1 JSON body. */
async function isX402(response: Response): Promise<boolean> {
  if (response.headers.has("PAYMENT-REQUIRED")) return true;
  try {
    const text = await peekText(response, MAX_CONTROL_PLANE_RESPONSE_BYTES);
    if (text === undefined) return false;
    const body = JSON.parse(text) as unknown;
    return typeof body === "object" && body !== null && (body as { x402Version?: unknown }).x402Version === 1;
  } catch {
    return false;
  }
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

interface Settlement {
  readonly success: boolean;
  readonly transaction: string | null;
  readonly errorReason?: string;
}

function settleHeader(headers: Headers): Settlement | undefined {
  const value = headers.get("PAYMENT-RESPONSE") ?? headers.get("X-PAYMENT-RESPONSE");
  if (!value) return undefined;
  try {
    const settle = decodePaymentResponseHeader(value);
    if (typeof settle.success !== "boolean") return undefined;
    const tx = typeof settle.transaction === "string" && settle.transaction.length > 0 ? settle.transaction : null;
    return typeof settle.errorReason === "string"
      ? { success: settle.success, transaction: tx, errorReason: settle.errorReason }
      : { success: settle.success, transaction: tx };
  } catch {
    return undefined;
  }
}

/**
 * Receipt status after the paid request (spec section 3.3): the settlement
 * header decides when present (`settlement_pending` is not terminal); without
 * it, a second 402 or another non-2xx fails and a 2xx stays pending.
 */
function statusAfter(response: Response, settle: Settlement | undefined): ReceiptStatus {
  if (settle?.success === true) return "settled";
  if (settle?.success === false) return settle.errorReason === "settlement_pending" ? "pending" : "failed";
  return response.ok ? "pending" : "failed";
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
 * - Non-loopback `http:` origins are refused (`insecure-origin`) unless the
 *   policy sets `allowHttp: true`.
 * - A request is paid at most once. A second `402` throws `PaymentFailed`.
 *   A `402` without x402 data is returned unchanged.
 * - A `pending` receipt is written before the paid request is sent and updated
 *   from the response (spec section 3.3).
 */
export function wrapFetch(fetchImpl: FetchLike, options: WrapFetchOptions): PaidFetch {
  if (typeof fetchImpl !== "function") throw new TypeError("plug402: wrapFetch needs a fetch function");
  const policy = parsePolicy(options.policy);
  const policyHash = hashPolicy(policy);
  const ledger = options.ledger ?? new MemoryLedger();
  const now = options.now ?? (() => Date.now());
  const approve = options.approve;
  const signers = options.signers ?? {};
  if (!signers.evm && !signers.svm) {
    throw new TypeError("plug402: wrapFetch needs at least one signer (signers.evm or signers.svm)");
  }
  const schemes = buildSchemes(signers, options.svm);
  const unsupported = unsupportedWith(schemes, options.svm);

  async function reserve(
    attempt: Attempt,
    chosen: object,
    r: NormalizedRequirement & { network: string },
    origin: string,
    decision: "allow" | "ask",
    ruleIndex: number,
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
      policyHash,
      rule: ruleRef(ruleIndex),
    };
    await ledger.put(receipt);
    attempt.chosen = chosen;
    attempt.receipt = receipt;
  }

  /** Moves a pending receipt to its next status; `ts` never changes. */
  async function finish(attempt: Attempt, status: ReceiptStatus, transaction: string | null): Promise<void> {
    const receipt = attempt.receipt;
    if (!receipt || receipt.status !== "pending") return;
    if (status === "pending" && transaction === receipt.transaction) return;
    const updated: Receipt = { ...receipt, status, transaction };
    attempt.receipt = updated;
    await ledger.put(updated);
  }

  const denied = (entries: readonly EntryResult[]): DeniedEntry[] =>
    entries.map(e => (e.detail ? { index: e.index, reason: e.reason, detail: e.detail } : { index: e.index, reason: e.reason }));

  /** Decide, ask, reserve. Throws PaymentDenied when nothing may be paid. */
  async function authorize(paymentRequired: PaymentRequired, origin: string, attempt: Attempt): Promise<void> {
    const x402Version = paymentRequired.x402Version;
    const accepts: readonly unknown[] = Array.isArray(paymentRequired.accepts) ? paymentRequired.accepts : [];
    const stateAt = (receipts: readonly Receipt[]) => (r: { network: string; asset: string }) =>
      ledgerState(receipts, r.network, r.asset, now());

    const first = await withLock(ledger, async () => {
      const receipts = await ledger.list();
      const selection = selectRequirement(policy, accepts, x402Version, { state: stateAt(receipts), origin, unsupported });
      const pick = selection.pick;
      if (pick?.decision === "allow") {
        const r = normalizeRequirement(accepts[pick.index], x402Version) as NormalizedRequirement & { network: string };
        await reserve(attempt, accepts[pick.index] as object, r, origin, "allow", ruleIndexOf(selection.entries[pick.index]));
      }
      return selection;
    });
    if (attempt.receipt) return;

    const pick = first.pick;
    if (!pick) throw new PaymentDenied(denied(first.entries));
    if (!approve) throw new PaymentDenied(denied(first.entries), "absent");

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
    if (!approved) throw new PaymentDenied(denied(first.entries), "rejected");

    // Decide the approved entry again with the current state (spec section 3.2,
    // step 3): other payments may have landed while the human was deciding.
    await withLock(ledger, async () => {
      const receipts = await ledger.list();
      const again = decideNormalized(policy, r, stateAt(receipts));
      if (again.decision === "deny") {
        const updated: EntryResult[] = first.entries.map(e =>
          e.index === pick.index ? { index: e.index, decision: "deny", reason: again.reason } : e,
        );
        throw new PaymentDenied(denied(updated));
      }
      // The receipt records the rule of this second decision: the one the payment is made under.
      await reserve(attempt, raw, r, origin, "ask", ruleIndexOf(again));
    });
  }

  const paidFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    // A request that already carries a payment is never paid again.
    if (request.headers.has("PAYMENT-SIGNATURE") || request.headers.has("X-PAYMENT")) {
      return fetchImpl(request);
    }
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

    // requestUrl is the URL that answered 402 (after redirects): its origin is
    // checked (insecure-origin) and recorded on the receipt.
    const http = new x402HTTPClient(client).onPaymentRequired(async ({ paymentRequired, requestUrl }) => {
      if (attempt.receipt) throw new Error("plug402: this request was already paid once");
      await authorize(paymentRequired, originOf(requestUrl || request.url), attempt);
    });

    // A 402 without x402 data goes back to the caller unchanged (spec section 2).
    let first = true;
    const guardedFetch: FetchLike = async (input, init) => {
      const response = await fetchImpl(input, init);
      if (first) {
        first = false;
        if (response.status === 402 && !(await isX402(response))) throw new NotX402(response);
      }
      return response;
    };

    let response: Response;
    try {
      response = await wrapFetchWithPayment(guardedFetch, http)(request);
    } catch (error) {
      if (error instanceof NotX402) return error.response;
      await finish(attempt, "failed", null);
      throw error;
    }
    if (!attempt.receipt) return response; // no payment was made

    const receiptId = attempt.receipt.id;
    const settle = settleHeader(response.headers);
    const status = statusAfter(response, settle);
    await finish(attempt, status, settle?.transaction ?? null);
    if (response.status === 402) {
      // Paid once and refused: never paid again (spec section 2).
      const body = await response.clone().text().catch(() => undefined);
      throw new PaymentFailed(402, receiptId, serverReason(response, body), response);
    }
    return response;
  };

  return Object.assign(paidFetch, { ledger, policy, policyHash });
}
