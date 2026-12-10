/**
 * plug402: x402 payments for the signer you already use, under a spend policy,
 * with receipts. Thin layer on the official `@x402/*` SDK.
 *
 * Adapters live in subpaths: `plug402/viem`, `plug402/ethers`, `plug402/kit`,
 * `plug402/web3js`.
 */
export {
  decide,
  decideNormalized,
  findLimit,
  findLimitIndex,
  isAmount,
  isInsecureOrigin,
  normalizeRequirement,
  parsePolicy,
  policyHash,
  PolicyError,
  sameAddress,
  selectRequirement,
  toCaip2,
  V1_NETWORKS,
  type Decision,
  type DecisionResult,
  type EntryResult,
  type LimitRule,
  type NormalizedRequirement,
  type Policy,
  type PolicyReason,
  type PolicyState,
  type Reason,
  type Selection,
  type SelectOptions,
} from "./policy.js";
export {
  JsonlLedger,
  ledgerState,
  MemoryLedger,
  originOf,
  toReceiptJson,
  type Ledger,
  type Receipt,
  type ReceiptStatus,
} from "./ledger.js";
export { PaymentDenied, PaymentFailed, type DeniedEntry } from "./errors.js";
export {
  wrapFetch,
  type ApprovalRequest,
  type ApproveCallback,
  type FetchLike,
  type PaidFetch,
  type Signers,
  type WrapFetchOptions,
} from "./fetch.js";
export { loadPolicy } from "./load.js";
export { canonicalJson, sha256Hex } from "./hash.js";
