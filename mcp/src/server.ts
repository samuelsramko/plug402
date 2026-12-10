/**
 * The MCP server: three tools on top of plug402's `wrapFetch`.
 *
 * - `pay_fetch` makes one HTTP request to an allowlisted origin. A `402` is paid
 *   only as the plug402 spend policy allows; above the policy's `askAbove` a
 *   person is asked through MCP elicitation, and without elicitation the
 *   payment is refused. Nothing is signed before the policy (or the person)
 *   allows it: wrapFetch decides before the official x402 client may sign.
 * - `spend_status` shows the limits and what is left of today's budgets.
 * - `receipts` lists recent receipts (origin only, never URLs).
 *
 * Asking a person is written once for both protocol eras of the MCP TypeScript
 * SDK v2: the handler returns `inputRequired(...)` with an elicitation; on a
 * 2026-07-28 connection the client asks and calls again, and on a 2025-era
 * connection the SDK sends `elicitation/create` itself and calls the handler
 * again. The approval is bound to the exact payment terms and request, and can
 * be used once.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  McpServer,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import {
  findLimit,
  ledgerState,
  PaymentDenied,
  PaymentFailed,
  toReceiptJson,
  wrapFetch,
  type ApprovalRequest,
  type FetchLike,
  type Ledger,
  type LimitRule,
  type Receipt,
  type Signers,
} from "plug402";
import type { ServerConfig } from "./config.js";
import { describeNetwork, displayAmount } from "./networks.js";
import { checkTarget, guardedFetch, systemLookup, type Lookup } from "./target.js";

export const SERVER_NAME = "plug402";
export const SERVER_VERSION = "0.1.0";

/** The key of the approval question in `inputRequests` / `inputResponses`. */
export const APPROVAL_KEY = "plug402_approve_payment";
/** How long a person has to answer, and how long an approval stays usable. */
const APPROVAL_TTL_SECONDS = 600;
const MAX_PENDING_APPROVALS = 64;

export interface Plug402McpOptions {
  readonly config: ServerConfig;
  readonly signers: Signers;
  /** Public wallet addresses, shown by spend_status. */
  readonly addresses?: { readonly evm?: string; readonly solana?: string };
  /** Where receipts go (a JsonlLedger in the CLI). */
  readonly ledger: Ledger;
  /** The fetch that reaches the network; defaults to the global fetch. Tests pass a mock x402 server. */
  readonly fetch?: FetchLike;
  /** DNS resolution for the private-address check; tests pass a fake. */
  readonly lookup?: Lookup;
  /** Clock in milliseconds; for tests. */
  readonly now?: () => number;
  /** Applied to every text the server returns or logs (removes key material). */
  readonly redact?: (text: string) => string;
  /** One line per payment or refusal, origin only (the CLI writes to stderr). */
  readonly log?: (line: string) => void;
}

export interface Plug402Mcp {
  /**
   * Builds an McpServer with the three tools. Pass it as the factory to
   * `serveStdio` or `createMcpHandler`; every instance shares the ledger and
   * the pending approvals.
   */
  createServer(): McpServer;
}

interface PendingApproval {
  readonly terms: ApprovalRequest;
  readonly requestHash: string;
  readonly expiresAt: number;
}

const INSTRUCTIONS =
  "plug402 pays for x402 (HTTP 402 Payment Required) APIs from a configured wallet, under a spend policy " +
  "set by a person: default deny, a maximum per request, a daily budget, a rate limit, and allowed networks, " +
  "assets and recipients. Only allowlisted origins can be called. Payments above the policy's approval " +
  "threshold need a person, who is asked in a dialog and may decline. Call spend_status to see the limits " +
  "before paying. A refused payment is final: do not try to get around the policy, and never edit the " +
  "policy or config yourself.";

const PAY_FETCH_DESCRIPTION =
  "Make an HTTP request to a URL on an allowlisted origin. If the server answers 402 Payment Required " +
  "(x402), pay it from the configured wallet, but only within the plug402 spend policy: default deny, a " +
  "maximum per request, a daily budget, a rate limit, and allowed networks, assets and recipients. " +
  "Payments above the policy's approval threshold (askAbove) need a person: they are asked in a dialog " +
  "and may decline; if this client cannot show the dialog, the payment is refused. Nothing is signed " +
  "unless the policy or the person allows it, and a request is paid at most once. Returns the HTTP status, " +
  "the response body (size-capped, redirects not followed) and a minimal receipt of any payment. Payments " +
  "spend real tokens from the wallet (testnet unless mainnet was enabled): check spend_status first, and " +
  "do not retry a refused payment to get around the policy.";

const PAYMENT_HEADERS = new Set(["payment-signature", "x-payment", "payment-required", "payment-response", "x-payment-response"]);
const FORBIDDEN_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const REASONS: Readonly<Record<string, string>> = {
  "invalid-requirement": "the server's payment terms are malformed",
  "scheme-not-allowed": "the payment scheme is not allowed by the policy",
  unsupported: "terms this client cannot pay",
  "network-not-allowed": "the network is not in the policy's networks",
  "payto-not-allowed": "the recipient is not on the policy's payTo allowlist",
  "no-limit": "no limit rule covers this network and asset (default deny)",
  "over-per-request": "the amount is above the policy's maxPerRequest",
  "over-daily": "the payment would exceed today's budget (maxPerDay, per UTC day)",
  "rate-limited": "too many payments in the last minute (maxPaymentsPerMinute)",
  "insecure-origin": "plain http to a non-loopback host (the policy's allowHttp is off)",
  "needs-approval": "the amount is above askAbove and needs a person's approval",
};

const TEXTUAL = /^(text\/|application\/([\w.+-]*\+)?(json|xml|javascript|ecmascript|x-www-form-urlencoded|x-ndjson|graphql)\b)/i;

const approvalSchema = {
  type: "object" as const,
  properties: {
    pay: {
      type: "boolean" as const,
      title: "Pay this amount",
      description: "Tick to pay. Leave it off, or decline, to refuse. Nothing is signed unless you approve.",
      default: false,
    },
  },
  required: ["pay"],
};

/** A ledger wrapper that also reports each receipt to the pay_fetch call that wrote it. One object, so plug402's per-ledger lock still serializes concurrent payments. */
class TrackingLedger implements Ledger {
  readonly calls = new AsyncLocalStorage<Map<string, Receipt>>();
  constructor(private readonly inner: Ledger) {}
  put(receipt: Receipt): void | Promise<void> {
    this.calls.getStore()?.set(receipt.id, receipt);
    return this.inner.put(receipt);
  }
  list(): readonly Receipt[] | Promise<readonly Receipt[]> {
    return this.inner.list();
  }
}

interface BodyRead {
  readonly bytes: number;
  readonly truncated: boolean;
  readonly text?: string;
  readonly omitted?: string;
}

async function readBody(response: Response, cap: number): Promise<BodyRead> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.body) return { bytes: 0, truncated: false, text: "" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = cap - size;
      if (value.byteLength > room) {
        chunks.push(value.subarray(0, room));
        size += room;
        truncated = true;
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    if (truncated) reader.cancel().catch(() => undefined);
  }
  if (contentType !== "" && !TEXTUAL.test(contentType)) {
    return { bytes: size, truncated, omitted: `not shown: ${contentType.split(";")[0]} content` };
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: size, truncated, text: new TextDecoder().decode(bytes) };
}

const ADDRESS = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;

/**
 * A value from the paid server (recipient, asset), made safe to show to a
 * person or the model: control, zero-width and bidi characters replaced, cut
 * at 100 characters, and quoted unless it looks like an address.
 */
function shown(value: string): string {
  return ADDRESS.test(value) ? value : JSON.stringify(clean(value));
}

function clean(value: string, max = 100): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, "?");
  return cleaned.length > max ? `${cleaned.slice(0, max)}...` : cleaned;
}

/** The `accepts` of a v2 PAYMENT-REQUIRED header, for explaining a refusal (best effort). */
function offeredTerms(response: Response): Array<Record<string, string>> | undefined {
  const header = response.headers.get("PAYMENT-REQUIRED");
  if (!header) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { accepts?: unknown };
    if (!Array.isArray(decoded.accepts)) return undefined;
    return decoded.accepts.slice(0, 8).map((entry: unknown) => {
      const e = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const key of ["scheme", "network", "asset", "amount", "payTo"]) {
        if (typeof e[key] === "string") out[key] = clean(e[key] as string);
      }
      if (out.network && out.asset && out.amount && /^\d{1,78}$/.test(out.amount)) {
        out.display = displayAmount(out.network, out.asset, out.amount);
      }
      return out;
    });
  } catch {
    return undefined;
  }
}

/** EVM assets compare case-insensitively, others exactly (spec section 3). */
function pairKey(network: string, asset: string): string {
  return `${network} ${network.startsWith("eip155:") ? asset.toLowerCase() : asset}`;
}

function sameTerms(a: ApprovalRequest, b: ApprovalRequest): boolean {
  return (
    a.scheme === b.scheme &&
    a.network === b.network &&
    a.asset === b.asset &&
    a.amount === b.amount &&
    a.payTo === b.payTo &&
    a.origin === b.origin
  );
}

function requestHash(url: string, method: string, headers: Headers, body: string | undefined): string {
  const entries = [...headers.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify([url, method, entries, body ?? null])).digest("hex");
}

/** The capabilities the client declared: per request on 2026-07-28, from `initialize` on 2025-era connections. */
function clientCapabilities(server: McpServer, ctx: ServerContext): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const fromEnvelope = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  return fromEnvelope ?? server.server.getClientCapabilities();
}

/** Form-mode elicitation: `elicitation.form`, or a bare `elicitation: {}` (the pre-mode meaning). */
function canAskPerson(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation as Record<string, unknown> | undefined;
  if (typeof elicitation !== "object" || elicitation === null) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/** Builds the factory and the state its servers share. */
export function createPlug402Mcp(options: Plug402McpOptions): Plug402Mcp {
  const { config, signers } = options;
  const policy = config.policy;
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const lookup = options.lookup ?? systemLookup;
  const now = options.now ?? (() => Date.now());
  const redact = options.redact ?? ((text: string) => text);
  const log = (line: string) => options.log?.(redact(line));
  const ledger = new TrackingLedger(options.ledger);
  const pending = new Map<string, PendingApproval>();
  // requestState goes through the client and back: sealed with a per-process HMAC key.
  const codec = createRequestStateCodec<{ id: string }>({ key: randomBytes(32), ttlSeconds: APPROVAL_TTL_SECONDS });

  const text = (value: string) => ({ type: "text" as const, text: redact(value) });
  const json = (value: unknown) => text(JSON.stringify(value, null, 2));

  function refusal(code: string, message: string, details: Record<string, unknown> = {}): CallToolResult {
    return { isError: true, content: [text(message), json({ refused: code, paid: false, ...details })] };
  }

  function prune(): void {
    const t = now();
    for (const [id, entry] of pending) if (entry.expiresAt <= t) pending.delete(id);
    while (pending.size >= MAX_PENDING_APPROVALS) pending.delete(pending.keys().next().value as string);
  }

  /** Takes a pending approval out (one use only). */
  function take(id: string): PendingApproval | undefined {
    const entry = pending.get(id);
    pending.delete(id);
    return entry && entry.expiresAt > now() ? entry : undefined;
  }

  /** Payment terms for a tool result: server-provided strings cleaned, plus the amount for people. */
  function termsView(terms: ApprovalRequest): Record<string, string> {
    return { ...terms, asset: clean(terms.asset), payTo: clean(terms.payTo), display: show(terms, terms.amount) };
  }

  function limitFor(terms: { network: string; asset: string }): LimitRule | undefined {
    return findLimit(policy, terms.network, terms.asset);
  }

  async function spentToday(network: string, asset: string): Promise<bigint> {
    return ledgerState(await ledger.list(), network, asset, now()).spentToday;
  }

  function show(terms: { network: string; asset: string }, amount: string | bigint): string {
    return displayAmount(terms.network, terms.asset, amount);
  }

  async function approvalMessage(terms: ApprovalRequest, url: URL): Promise<string> {
    const rule = limitFor(terms);
    const spent = await spentToday(terms.network, terms.asset);
    const amount = show(terms, terms.amount);
    const lines = [
      "An AI agent wants to pay with your plug402 wallet.",
      "",
      `Amount: ${amount}${amount.endsWith("atomic units") ? "" : ` (${terms.amount} atomic units)`}`,
      `To: ${shown(terms.payTo)}`,
      `Network: ${describeNetwork(terms.network)}`,
      `Asset: ${shown(terms.asset)}`,
      `For: ${`${url.origin}${url.pathname}`.slice(0, 200)}`,
      "",
    ];
    if (rule?.askAbove !== undefined) lines.push(`You are asked because the spend policy asks a person above ${show(terms, rule.askAbove)} per request.`);
    if (rule?.maxPerDay !== undefined) lines.push(`Spent today (UTC): ${show(terms, spent)} of ${show(terms, rule.maxPerDay)}.`);
    lines.push("", "Tick \"Pay this amount\" and accept to pay. Decline to refuse. Nothing is signed unless you approve.");
    return lines.join("\n");
  }

  function cannotAskMessage(terms: ApprovalRequest): string {
    const rule = limitFor(terms);
    const askAbove = rule?.askAbove !== undefined ? show(terms, rule.askAbove) : "its askAbove";
    const max = rule ? show(terms, rule.maxPerRequest) : "maxPerRequest";
    return (
      `Refused: this payment of ${show(terms, terms.amount)} to ${shown(terms.payTo)} on ${describeNetwork(terms.network)} ` +
      `for ${terms.origin} is above the policy's approval threshold (askAbove ${askAbove}), so a person must approve it, ` +
      "but this MCP client cannot ask a person (it does not support MCP elicitation). Nothing was signed or paid.\n\n" +
      `How to allow it: a person can raise or remove askAbove for network ${rule?.network ?? terms.network}, ` +
      `asset ${rule?.asset ?? shown(terms.asset)} in the spend policy (${config.policySource}), up to maxPerRequest ${max}, ` +
      "and restart this MCP server; or use an MCP client that supports elicitation (Claude Code does). " +
      "Tell the person; do not edit the policy yourself."
    );
  }

  function deniedMessage(error: PaymentDenied, offered: Array<Record<string, string>> | undefined, approved: boolean): string {
    const lines = error.entries.map(e => {
      const terms = offered?.[e.index];
      const what = terms?.display ? ` (${terms.display} on ${terms.network ?? "?"})` : "";
      return `- option #${e.index}${what}: ${e.reason}: ${REASONS[e.reason] ?? e.reason}${e.detail ? ` (${e.detail})` : ""}`;
    });
    const head = approved
      ? "Refused: the person approved, but the payment is no longer within the spend policy."
      : "Refused by the plug402 spend policy.";
    return `${head} Nothing was signed or paid.\n${lines.join("\n") || "- the server offered no payment options"}\nCall spend_status to see the limits.`;
  }

  async function payFetch(
    server: McpServer,
    args: { url: string; method?: string | undefined; headers?: Record<string, string> | undefined; body?: string | undefined },
    ctx: ServerContext,
  ): Promise<CallToolResult | InputRequiredResult> {
    const method = args.method ?? "GET";
    if (args.body !== undefined && (method === "GET" || method === "HEAD")) {
      return refusal("invalid-request", `A body cannot be sent with ${method}. Nothing was sent.`);
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(args.headers ?? {})) {
      const lower = name.toLowerCase();
      if (PAYMENT_HEADERS.has(lower)) {
        return refusal("invalid-request", `The ${name} header cannot be set: plug402 adds payment headers itself. Nothing was sent.`);
      }
      if (FORBIDDEN_HEADERS.has(lower)) return refusal("invalid-request", `The ${name} header cannot be set. Nothing was sent.`);
      try {
        headers.set(name, value);
      } catch {
        return refusal("invalid-request", `The header ${JSON.stringify(name)} is not a valid HTTP header. Nothing was sent.`);
      }
    }

    const target = await checkTarget(args.url, config, lookup);
    if (!target.ok) {
      log(`pay_fetch refused before sending: ${target.code}`);
      return refusal(target.code, `Refused: ${target.message}`);
    }
    const url = target.url;
    const hash = requestHash(url.href, method, headers, args.body);

    // A second round: the person's answer to the approval question.
    let approval: PendingApproval | undefined;
    const state = ctx.mcpReq.requestState<{ id?: unknown }>();
    if (state !== undefined) {
      const id = typeof state === "object" && state !== null && typeof state.id === "string" ? state.id : undefined;
      const entry = id ? take(id) : undefined;
      if (!entry || entry.requestHash !== hash) {
        return refusal(
          "approval-invalid",
          "Refused: this approval is unknown, expired, already used, or for a different request. Nothing was signed or paid.",
        );
      }
      const answer = inputResponse(ctx.mcpReq.inputResponses, APPROVAL_KEY);
      const content = answer.kind === "elicit" ? answer.content : undefined;
      if (answer.kind !== "elicit" || answer.action !== "accept" || content?.pay !== true) {
        const how =
          answer.kind !== "elicit"
            ? "no answer arrived"
            : answer.action === "accept"
              ? "the person did not tick \"Pay this amount\""
              : answer.action === "cancel"
                ? "the person dismissed the question"
                : "the person declined";
        log(`pay_fetch ${entry.terms.origin}: approval refused (${answer.kind === "elicit" ? answer.action : "missing"})`);
        return refusal(
          "declined",
          `Refused: ${how}. The payment of ${show(entry.terms, entry.terms.amount)} to ${shown(entry.terms.payTo)} ` +
            `for ${entry.terms.origin} was not signed or paid. Do not retry it unless the person asks you to.`,
          { approval: answer.kind === "elicit" ? answer.action : "missing" },
        );
      }
      approval = entry;
    }

    let asked: ApprovalRequest | undefined;
    let offered: Array<Record<string, string>> | undefined;
    const approve = (request: ApprovalRequest): boolean => {
      if (approval) return sameTerms(request, approval.terms); // only what the person saw
      asked = request;
      return false; // the first round asks the person; nothing is signed now
    };
    const guarded = guardedFetch(fetchImpl, url.origin);
    const observed: FetchLike = async (input, init) => {
      const response = await guarded(input, init);
      if (response.status === 402 && offered === undefined) offered = offeredTerms(response);
      return response;
    };
    const pay = wrapFetch(observed, {
      signers,
      policy,
      ledger,
      approve,
      now,
      ...(config.solanaRpcUrl ? { svm: { rpcUrl: config.solanaRpcUrl } } : {}),
    });

    const signal = AbortSignal.any([ctx.mcpReq.signal, AbortSignal.timeout(config.requestTimeoutMs)]);
    const request = new Request(url, { method, headers, body: args.body ?? null, redirect: "manual", signal });
    const written = new Map<string, Receipt>();
    const receiptOf = (): Receipt | undefined => [...written.values()].pop();

    let response: Response;
    try {
      response = await ledger.calls.run(written, () => pay(request));
    } catch (error) {
      const receipt = receiptOf();
      if (error instanceof PaymentDenied) {
        if (error.approval === "rejected" && approval) {
          log(`pay_fetch ${url.origin}: refused, terms changed after approval`);
          return refusal(
            "terms-changed",
            "Refused: the server's payment terms changed after the person approved them, so the approval does not apply. " +
              "Nothing was signed or paid. Call pay_fetch again to ask about the new terms.",
            { approved: termsView(approval.terms), offered },
          );
        }
        if (error.approval === "rejected" && asked) {
          if (!canAskPerson(clientCapabilities(server, ctx))) {
            log(`pay_fetch ${asked.origin}: refused, needs approval and the client cannot ask`);
            return refusal("needs-approval", cannotAskMessage(asked), {
              payment: termsView(asked),
              limit: limitFor(asked) ?? null,
            });
          }
          prune();
          const id = randomBytes(16).toString("hex");
          pending.set(id, { terms: asked, requestHash: hash, expiresAt: now() + APPROVAL_TTL_SECONDS * 1000 });
          log(`pay_fetch ${asked.origin}: asking a person to approve ${show(asked, asked.amount)}`);
          return inputRequired({
            inputRequests: {
              [APPROVAL_KEY]: inputRequired.elicit({ message: redact(await approvalMessage(asked, url)), requestedSchema: approvalSchema }),
            },
            requestState: await codec.mint({ id }),
          });
        }
        log(`pay_fetch ${url.origin}: refused by policy (${error.entries.map(e => e.reason).join(", ") || "no options"})`);
        return refusal("policy", deniedMessage(error, offered, approval !== undefined), {
          entries: error.entries,
          ...(offered ? { offered } : {}),
        });
      }
      if (error instanceof PaymentFailed) {
        const body = await readBody(error.response, config.maxResponseBytes).catch(() => undefined);
        log(`pay_fetch ${url.origin}: paid once, server answered 402 again (${error.reason ?? "no reason"})`);
        const content = [
          text(
            `The payment was sent once and the server answered 402 again${error.reason ? ` (${error.reason})` : ""}. ` +
              "plug402 never pays a request twice. See the receipt for its status.",
          ),
          json({ status: 402, paid: true, accepted: false, reason: error.reason ?? null, receipt: receipt ? toReceiptJson(receipt) : null }),
        ];
        if (body?.text) content.push(text(body.text));
        return { isError: true, content };
      }
      const name = error instanceof Error ? error.name : "Error";
      const message =
        name === "TimeoutError"
          ? `the request timed out after ${config.requestTimeoutMs} ms`
          : name === "AbortError"
            ? "the request was cancelled"
            : // Redact before cutting, so a cut cannot leave part of a key behind.
              redact(`${name}: ${error instanceof Error ? error.message : String(error)}`).slice(0, 300);
      log(`pay_fetch ${url.origin}: error (${name})`);
      return {
        isError: true,
        content: [
          text(
            `The request failed: ${message}.` +
              (receipt
                ? ` A payment was authorized for this request; its receipt (status ${receipt.status}) is below.`
                : " Nothing was paid."),
          ),
          json({ paid: receipt !== undefined, receipt: receipt ? toReceiptJson(receipt) : null }),
        ],
      };
    }

    const receipt = receiptOf();
    const body = method === "HEAD" ? { bytes: 0, truncated: false, text: "" } : await readBody(response, config.maxResponseBytes);
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    const summary = {
      status: response.status,
      paid: receipt !== undefined,
      ...(receipt ? { amount: show(receipt, receipt.amount), receipt: toReceiptJson(receipt) } : { receipt: null }),
      contentType: response.headers.get("content-type"),
      bodyBytes: body.bytes,
      bodyTruncated: body.truncated,
      ...(body.omitted ? { body: body.omitted } : {}),
      ...(location !== null ? { redirectNotFollowed: location } : {}),
    };
    if (receipt) {
      log(`pay_fetch ${receipt.origin}: paid ${show(receipt, receipt.amount)} (${receipt.approvedBy}), ${receipt.status}`);
    }
    const content = [json(summary)];
    if (body.text) content.push(text(body.text));
    return { content };
  }

  async function spendStatus(): Promise<CallToolResult> {
    const receipts = await ledger.list();
    const t = now();
    const today = new Date(t).toISOString().slice(0, 10);
    const limits = policy.limits.map(rule => {
      // Budgets are per network and asset (spec section 3.3), also under a wildcard rule.
      const pairs = new Map<string, { network: string; asset: string }>();
      const exact = !rule.network.includes("*") && rule.asset !== "*";
      if (exact) pairs.set(pairKey(rule.network, rule.asset), { network: rule.network, asset: rule.asset });
      for (const r of receipts) {
        if (r.status === "failed" || r.ts.slice(0, 10) !== today) continue;
        if (findLimit(policy, r.network, r.asset) !== rule) continue;
        if (!pairs.has(pairKey(r.network, r.asset))) pairs.set(pairKey(r.network, r.asset), { network: r.network, asset: r.asset });
      }
      const usage = [...pairs.values()].map(pair => {
        const spent = ledgerState(receipts, pair.network, pair.asset, t).spentToday;
        const remaining = rule.maxPerDay === undefined ? null : BigInt(rule.maxPerDay) > spent ? BigInt(rule.maxPerDay) - spent : 0n;
        return {
          network: pair.network,
          asset: pair.asset,
          spentToday: spent.toString(),
          remainingToday: remaining === null ? null : remaining.toString(),
          display: {
            spentToday: show(pair, spent),
            remainingToday: remaining === null ? "no daily limit" : show(pair, remaining),
          },
        };
      });
      return {
        network: rule.network,
        asset: rule.asset,
        maxPerRequest: rule.maxPerRequest,
        maxPerDay: rule.maxPerDay ?? null,
        askAbove: rule.askAbove ?? null,
        ...(exact
          ? {
              display: {
                maxPerRequest: show(rule, rule.maxPerRequest),
                maxPerDay: rule.maxPerDay === undefined ? "no daily limit" : show(rule, rule.maxPerDay),
                askAbove: rule.askAbove === undefined ? "never asks" : show(rule, rule.askAbove),
              },
            }
          : {}),
        usage,
      };
    });
    const recent = [...receipts].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0)).slice(0, 5).map(toReceiptJson);
    const status = {
      wallet: options.addresses ?? {},
      networks: policy.networks.map(describeNetwork),
      mainnetAllowed: config.allowMainnet,
      origins: config.origins,
      utcDay: today,
      defaultDeny: "a payment no limit rule covers is refused",
      payTo: policy.payTo ?? "any recipient",
      maxPaymentsPerMinute: policy.maxPaymentsPerMinute ?? null,
      paymentsLastMinute: ledgerState(receipts, "", "", t).paymentsLastMinute,
      approval:
        "Payments above askAbove need a person's approval in an MCP elicitation dialog; without one they are refused.",
      limits,
      recent,
    };
    return { content: [json(status)] };
  }

  async function listReceipts(limit: number): Promise<CallToolResult> {
    const receipts = [...(await ledger.list())]
      .map((receipt, order) => ({ receipt, order }))
      .sort((a, b) => (a.receipt.ts < b.receipt.ts ? 1 : a.receipt.ts > b.receipt.ts ? -1 : b.order - a.order))
      .slice(0, limit)
      .map(({ receipt }) => toReceiptJson(receipt));
    return { content: [json({ count: receipts.length, receipts })] };
  }

  /** Never lets an exception carry text out unredacted. */
  const safely =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R | CallToolResult> => {
      try {
        return await fn(...args);
      } catch (error) {
        log(`internal error (${error instanceof Error ? error.name : "unknown"})`);
        return { isError: true, content: [text("Internal error in plug402-mcp. Nothing was paid by this call unless a receipt says so.")] };
      }
    };

  function createServer(): McpServer {
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      {
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        requestState: { verify: (state, ctx) => codec.verify(state, ctx) },
        maxToolInputElements: 200,
      },
    );

    server.registerTool(
      "pay_fetch",
      {
        title: "Fetch and pay (x402, spend-limited)",
        description: PAY_FETCH_DESCRIPTION,
        inputSchema: z.object({
          url: z.string().min(1).max(8192).describe("Absolute http(s) URL. Its origin must be on the server's allowlist (see spend_status)."),
          method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).optional().describe("HTTP method. Default GET."),
          headers: z
            .record(z.string(), z.string())
            .optional()
            .describe("Request headers. Payment headers (PAYMENT-SIGNATURE, X-PAYMENT) cannot be set: plug402 adds them."),
          body: z.string().max(1_000_000).optional().describe("Request body as text. Not allowed with GET or HEAD."),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      safely((args, ctx) => payFetch(server, args, ctx)),
    );

    server.registerTool(
      "spend_status",
      {
        title: "Spend limits and budget left",
        description:
          "Show the plug402 spend policy in force and what is left: allowed networks and origins, the maximum per " +
          "request, the daily budget and what remains of it today (UTC), the approval threshold above which a person " +
          "is asked, the rate limit, and the most recent payments. Read-only; pays nothing.",
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      safely(() => spendStatus()),
    );

    server.registerTool(
      "receipts",
      {
        title: "Recent payment receipts",
        description:
          "List recent plug402 payment receipts, newest first: amount, asset, network, recipient, the origin " +
          "(scheme, host and port only, never the full URL), who approved it (policy or a person), the settlement " +
          "status and transaction, and the hash of the spend policy and the limit rule that decided it. Read-only; pays nothing.",
        inputSchema: z.object({
          limit: z.number().int().min(1).max(100).optional().describe("How many receipts to return, 1 to 100. Default 20."),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      safely(args => listReceipts(args.limit ?? 20)),
    );

    return server;
  }

  return { createServer };
}
