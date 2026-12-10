/**
 * The plug402 spend policy (spec/README.md section 3): validation, the
 * per-entry decision table (section 3.1) and the choice among `accepts`
 * (section 3.2). Pure functions, no I/O.
 */
import { documentHash } from "./hash.js";

/** A limit rule (spec section 3). Amounts are decimal strings in atomic units. */
export interface LimitRule {
  readonly network: string;
  readonly asset: string;
  readonly maxPerRequest: string;
  readonly maxPerDay?: string;
  readonly askAbove?: string;
}

/** A spend policy document (spec/policy.schema.json). */
export interface Policy {
  readonly version: 1;
  readonly networks: readonly string[];
  readonly schemes?: readonly string[];
  readonly payTo?: readonly string[] | null;
  readonly limits: readonly LimitRule[];
  readonly maxPaymentsPerMinute?: number;
  /** Allow paying for non-loopback `http:` origins (spec section 3.2, step 0). Default false. */
  readonly allowHttp?: boolean;
}

export type Decision = "allow" | "ask" | "deny";

/** Reason codes of the decision table (spec section 3.1). */
export type PolicyReason =
  | "invalid-requirement"
  | "scheme-not-allowed"
  | "unsupported"
  | "network-not-allowed"
  | "payto-not-allowed"
  | "no-limit"
  | "over-per-request"
  | "over-daily"
  | "rate-limited"
  | "needs-approval"
  | "within-policy";

/**
 * Reason codes a payment can be refused with: the decision table's, plus
 * `insecure-origin` (spec section 3.2, step 0). `unsupported` comes from the
 * table (step 1a) or from the client (section 3.2, step 1: no signer for the
 * chain, or something this client does not implement).
 */
export type Reason = PolicyReason | "insecure-origin";

/** Spend state for one requirement (spec section 3.3). */
export interface PolicyState {
  /** Sum of today's (UTC) non-failed payments on the same network and asset. */
  readonly spentToday: bigint | string;
  /** Non-failed payments in the last 60 seconds, across all networks and assets. */
  readonly paymentsLastMinute: number;
}

export interface DecisionResult {
  readonly decision: Decision;
  readonly reason: PolicyReason;
  /**
   * Index in `policy.limits` of the limit rule steps 5 to 9 checked the payment
   * against (the first rule matching its network and asset); absent when the
   * answer came before step 5. Receipts record it as `limits[i]` (spec section 4).
   */
  readonly ruleIndex?: number;
}

/** A requirement after mapping v1 fields to v2 names. */
export interface NormalizedRequirement {
  readonly scheme: string;
  /** CAIP-2 id; for v1 the mapped id, or undefined for an unknown v1 name. */
  readonly network: string | undefined;
  /** The network string as the server sent it. */
  readonly rawNetwork: string;
  readonly asset: string;
  readonly payTo: string;
  readonly amount: bigint;
  readonly maxTimeoutSeconds: number;
  /** `extra` when it is an object, else an empty object. */
  readonly extra: Readonly<Record<string, unknown>>;
  readonly x402Version: number;
}

/** v1 network names supported in v0.1 (spec section 2). */
export const V1_NETWORKS: Readonly<Record<string, string>> = Object.freeze({
  base: "eip155:8453",
  "base-sepolia": "eip155:84532",
  solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana-devnet": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
});

const AMOUNT = /^(0|[1-9][0-9]*)$/;
const LIMIT_NETWORK = /^(\*|[-a-z0-9]{3,8}:(\*|[-_a-zA-Z0-9]{1,32}))$/;

/** True for a valid amount string: digits only, no leading zeros (other than "0"). */
export function isAmount(value: unknown): value is string {
  return typeof value === "string" && AMOUNT.test(value);
}

/** Thrown by {@link parsePolicy} for a document that does not match the schema. */
export class PolicyError extends Error {
  override readonly name = "PolicyError";
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(`invalid policy at ${path}: ${message}`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new PolicyError(`unknown property "${key}"`, path);
  }
}

function checkStringArray(
  value: unknown,
  path: string,
  { minLength = 0, unique = false }: { minLength?: number; unique?: boolean },
): string[] {
  if (!Array.isArray(value)) throw new PolicyError("must be an array", path);
  value.forEach((item, i) => {
    if (typeof item !== "string" || item.length < minLength) {
      throw new PolicyError(`must be a string of at least ${minLength} characters`, `${path}[${i}]`);
    }
  });
  if (unique && new Set(value).size !== value.length) throw new PolicyError("items must be unique", path);
  return [...(value as string[])];
}

function checkAmount(value: unknown, path: string): string {
  if (!isAmount(value)) throw new PolicyError("must be a decimal string of a non-negative integer", path);
  return value;
}

/**
 * Validates a policy object against spec/policy.schema.json and returns a frozen
 * copy. Accepts a JSON string as well.
 */
export function parsePolicy(input: unknown): Policy {
  const value = typeof input === "string" ? (JSON.parse(input) as unknown) : input;
  if (!isPlainObject(value)) throw new PolicyError("must be an object", "$");
  checkKeys(value, ["version", "networks", "schemes", "payTo", "limits", "maxPaymentsPerMinute", "allowHttp"], "$");
  if (value.version !== 1) throw new PolicyError("must be 1", "$.version");
  if (!("networks" in value)) throw new PolicyError("is required", "$.networks");
  if (!("limits" in value)) throw new PolicyError("is required", "$.limits");

  const networks = checkStringArray(value.networks, "$.networks", { minLength: 3, unique: true });
  const policy: {
    version: 1;
    networks: readonly string[];
    schemes?: readonly string[];
    payTo?: readonly string[] | null;
    limits: readonly LimitRule[];
    maxPaymentsPerMinute?: number;
    allowHttp?: boolean;
  } = { version: 1, networks: Object.freeze(networks), limits: [] };

  if (value.schemes !== undefined) {
    policy.schemes = Object.freeze(checkStringArray(value.schemes, "$.schemes", { unique: true }));
  }
  if (value.payTo !== undefined) {
    policy.payTo =
      value.payTo === null ? null : Object.freeze(checkStringArray(value.payTo, "$.payTo", { minLength: 1 }));
  }

  if (!Array.isArray(value.limits)) throw new PolicyError("must be an array", "$.limits");
  policy.limits = Object.freeze(
    value.limits.map((raw: unknown, i: number) => {
      const path = `$.limits[${i}]`;
      if (!isPlainObject(raw)) throw new PolicyError("must be an object", path);
      checkKeys(raw, ["network", "asset", "maxPerRequest", "maxPerDay", "askAbove"], path);
      if (typeof raw.network !== "string" || !LIMIT_NETWORK.test(raw.network)) {
        throw new PolicyError("must be a CAIP-2 id, a namespace wildcard or *", `${path}.network`);
      }
      if (typeof raw.asset !== "string" || raw.asset.length === 0) {
        throw new PolicyError("must be a non-empty string", `${path}.asset`);
      }
      const rule: { -readonly [K in keyof LimitRule]: LimitRule[K] } = {
        network: raw.network,
        asset: raw.asset,
        maxPerRequest: checkAmount(raw.maxPerRequest, `${path}.maxPerRequest`),
      };
      if (raw.maxPerDay !== undefined) rule.maxPerDay = checkAmount(raw.maxPerDay, `${path}.maxPerDay`);
      if (raw.askAbove !== undefined) rule.askAbove = checkAmount(raw.askAbove, `${path}.askAbove`);
      return Object.freeze(rule);
    }),
  );

  if (value.maxPaymentsPerMinute !== undefined) {
    const n = value.maxPaymentsPerMinute;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
      throw new PolicyError("must be an integer from 1 to 9007199254740991", "$.maxPaymentsPerMinute");
    }
    policy.maxPaymentsPerMinute = n;
  }
  if (value.allowHttp !== undefined) {
    if (typeof value.allowHttp !== "boolean") throw new PolicyError("must be a boolean", "$.allowHttp");
    policy.allowHttp = value.allowHttp;
  }
  return Object.freeze(policy);
}

/**
 * The policy hash (spec section 4.1): `"sha256:"` and the hex SHA-256 of the
 * RFC 8785 form of the validated policy document, `null` members dropped.
 * Accepts what {@link parsePolicy} accepts; receipts record it as `policyHash`.
 */
export function policyHash(input: unknown): string {
  const policy = parsePolicy(input);
  try {
    return documentHash(policy);
  } catch (error) {
    throw new PolicyError(error instanceof Error ? error.message : String(error), "$");
  }
}

/** True when the network (CAIP-2) uses EVM addresses, which compare case-insensitively. */
export function isEvmNetwork(network: string | undefined): boolean {
  return typeof network === "string" && network.startsWith("eip155:");
}

/** Compares two addresses or asset ids on a network: EVM case-insensitively, others exactly. */
export function sameAddress(network: string | undefined, a: string, b: string): boolean {
  return isEvmNetwork(network) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Maps a network string to CAIP-2: v2 values pass through, v1 names use the v0.1 table. */
export function toCaip2(network: string, x402Version: number): string | undefined {
  if (x402Version === 1) return Object.prototype.hasOwnProperty.call(V1_NETWORKS, network) ? V1_NETWORKS[network] : undefined;
  return network;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Normalizes one `accepts` entry (v1 `maxAmountRequired` and network names to
 * v2). Returns undefined for an entry that fails step 0 of the decision table.
 */
export function normalizeRequirement(raw: unknown, x402Version: number): NormalizedRequirement | undefined {
  if (x402Version !== 1 && x402Version !== 2) return undefined;
  if (!isPlainObject(raw)) return undefined;
  const amount = x402Version === 1 ? raw.maxAmountRequired : raw.amount;
  if (!nonEmptyString(raw.scheme) || !nonEmptyString(raw.network) || !nonEmptyString(raw.asset)) return undefined;
  if (!nonEmptyString(raw.payTo) || !isAmount(amount)) return undefined;
  const timeout = raw.maxTimeoutSeconds;
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout <= 0) return undefined;
  return Object.freeze({
    scheme: raw.scheme,
    network: toCaip2(raw.network, x402Version),
    rawNetwork: raw.network,
    asset: raw.asset,
    payTo: raw.payTo,
    amount: BigInt(amount),
    maxTimeoutSeconds: timeout,
    extra: isPlainObject(raw.extra) ? raw.extra : {},
    x402Version,
  });
}

/** Payment flows a client may build (official x402 v2 spec section 6.1). */
const PAYMENT_FLOWS: readonly string[] = ["authorization", "upfront", "escrow"];

/** Step 1a: a transfer method or payment flow outside v0.1. Absent (or null) means the default. */
function unsupportedTerms(extra: Readonly<Record<string, unknown>>): boolean {
  const method = extra.assetTransferMethod;
  if (method !== undefined && method !== null && method !== "eip3009") return true;
  const flow = extra.paymentFlow;
  return flow !== undefined && flow !== null && !PAYMENT_FLOWS.includes(flow as string);
}

/** Every recipient of the payment: `payTo` and each `extra.splits[].payTo` (undefined when malformed). */
function recipients(r: NormalizedRequirement): (string | undefined)[] {
  const splits = r.extra.splits;
  if (splits === undefined || splits === null) return [r.payTo];
  if (!Array.isArray(splits)) return [r.payTo, undefined];
  return [r.payTo, ...splits.map(s => (isPlainObject(s) && nonEmptyString(s.payTo) ? s.payTo : undefined))];
}

/** Spec section 3.2, step 0: `http:` to a host other than localhost, 127.0.0.1 or ::1. */
export function isInsecureOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return true;
  }
  if (url.protocol !== "http:") return false;
  return !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

function networkMatches(pattern: string, network: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith(":*")) return network.startsWith(pattern.slice(0, -1));
  return pattern === network;
}

/** Index of the first limit rule matching the requirement's network and asset, or -1 (spec section 3). */
export function findLimitIndex(policy: Policy, network: string, asset: string): number {
  return policy.limits.findIndex(
    rule => networkMatches(rule.network, network) && (rule.asset === "*" || sameAddress(network, rule.asset, asset)),
  );
}

/** The first limit rule matching the requirement's network and asset (spec section 3). */
export function findLimit(policy: Policy, network: string, asset: string): LimitRule | undefined {
  const index = findLimitIndex(policy, network, asset);
  return index < 0 ? undefined : policy.limits[index];
}

type StateSource = PolicyState | ((requirement: NormalizedRequirement & { network: string }) => PolicyState);

/**
 * Decides one normalized requirement (spec section 3.1, steps 1 to 9). The state
 * may be a function so that it is only computed when a step needs it.
 */
export function decideNormalized(
  policy: Policy,
  r: NormalizedRequirement | undefined,
  state: StateSource,
): DecisionResult {
  if (r === undefined) return { decision: "deny", reason: "invalid-requirement" };
  const schemes = policy.schemes ?? ["exact"];
  if (!schemes.includes(r.scheme)) return { decision: "deny", reason: "scheme-not-allowed" };
  if (unsupportedTerms(r.extra)) return { decision: "deny", reason: "unsupported" };
  const network = r.network;
  if (network === undefined || !policy.networks.includes(network)) {
    return { decision: "deny", reason: "network-not-allowed" };
  }
  const allowlist = policy.payTo;
  if (
    Array.isArray(allowlist) &&
    !recipients(r).every(to => to !== undefined && allowlist.some(p => sameAddress(network, p, to)))
  ) {
    return { decision: "deny", reason: "payto-not-allowed" };
  }
  const ruleIndex = findLimitIndex(policy, network, r.asset);
  const rule = policy.limits[ruleIndex];
  if (rule === undefined) return { decision: "deny", reason: "no-limit" };
  if (r.amount > BigInt(rule.maxPerRequest)) return { decision: "deny", reason: "over-per-request", ruleIndex };

  const s = typeof state === "function" ? state({ ...r, network }) : state;
  if (rule.maxPerDay !== undefined && BigInt(s.spentToday) + r.amount > BigInt(rule.maxPerDay)) {
    return { decision: "deny", reason: "over-daily", ruleIndex };
  }
  if (policy.maxPaymentsPerMinute !== undefined && s.paymentsLastMinute >= policy.maxPaymentsPerMinute) {
    return { decision: "deny", reason: "rate-limited", ruleIndex };
  }
  if (rule.askAbove !== undefined && r.amount > BigInt(rule.askAbove)) {
    return { decision: "ask", reason: "needs-approval", ruleIndex };
  }
  return { decision: "allow", reason: "within-policy", ruleIndex };
}

/**
 * Decides one `PaymentRequirements` entry as received from the server
 * (spec section 3.1, steps 0 to 9). `x402Version` selects the v1 field names.
 */
export function decide(policy: Policy, requirement: unknown, x402Version: number, state: PolicyState): DecisionResult {
  return decideNormalized(policy, normalizeRequirement(requirement, x402Version), state);
}

export interface EntryResult {
  readonly index: number;
  readonly decision: Decision;
  readonly reason: Reason;
  /** As in {@link DecisionResult}: the limit rule the policy decided this entry with. */
  readonly ruleIndex?: number;
  /** Free text for `unsupported` from the client check (e.g. "no signer for solana"). */
  readonly detail?: string;
}

export interface Selection {
  /** The decision for every entry of `accepts`, in the server's order. */
  readonly entries: readonly EntryResult[];
  /** The entry to pay (first `allow`), or to ask about (first `ask` when none is `allow`). */
  readonly pick?: { readonly index: number; readonly decision: "allow" | "ask" };
}

export interface SelectOptions {
  /** State for a requirement; called only when a step needs it. */
  readonly state: StateSource;
  /** Origin of the request (scheme://host[:port]) for the `insecure-origin` check (step 0). */
  readonly origin?: string;
  /**
   * The client's own check (spec section 3.2, step 1), run after the policy on
   * entries it would allow or ask about: return a detail string when this
   * client cannot pay the entry (it becomes `deny` / `unsupported`), or undefined.
   */
  readonly unsupported?: (requirement: NormalizedRequirement & { network: string }) => string | undefined;
}

/**
 * Spec section 3.2, steps 0 to 2: the origin check, then every entry of
 * `accepts` in the server's order (the decision table, then the client check
 * on `allow` and `ask`), and the pick: the first `allow`, else the first `ask`.
 * Calling the approval callback is up to the caller.
 */
export function selectRequirement(
  policy: Policy,
  accepts: readonly unknown[],
  x402Version: number,
  options: SelectOptions,
): Selection {
  if (options.origin !== undefined && isInsecureOrigin(options.origin) && policy.allowHttp !== true) {
    const denied = accepts.map((_, index) => Object.freeze({ index, decision: "deny" as const, reason: "insecure-origin" as const }));
    return Object.freeze({ entries: Object.freeze(denied) });
  }
  const entries: EntryResult[] = accepts.map((raw, index) => {
    const normalized = normalizeRequirement(raw, x402Version);
    const result = decideNormalized(policy, normalized, options.state);
    // A non-deny result implies step 0 passed and the network is a known CAIP-2 id.
    if (result.decision !== "deny" && normalized?.network !== undefined && options.unsupported) {
      const detail = options.unsupported({ ...normalized, network: normalized.network });
      if (detail !== undefined) return Object.freeze({ index, decision: "deny" as const, reason: "unsupported" as const, detail });
    }
    return Object.freeze({ index, ...result });
  });
  const allow = entries.find(e => e.decision === "allow");
  const ask = entries.find(e => e.decision === "ask");
  const pickEntry = allow ?? ask;
  const pick = pickEntry ? Object.freeze({ index: pickEntry.index, decision: pickEntry.decision as "allow" | "ask" }) : undefined;
  return Object.freeze(pick ? { entries: Object.freeze(entries), pick } : { entries: Object.freeze(entries) });
}
