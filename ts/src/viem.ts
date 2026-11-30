/**
 * plug402/viem: pay x402 with a viem account or wallet client.
 *
 * ```ts
 * const client = createWalletClient({ account, chain: baseSepolia, transport: http() })
 *   .extend(x402Actions({ policy }));
 * const res = await client.x402.fetch("https://api.example.com/paid");
 * ```
 */
import type { ClientEvmSigner } from "@x402/evm";
import type { ClientSvmSigner } from "@x402/svm";
import { wrapFetch, type FetchLike, type PaidFetch, type WrapFetchOptions } from "./fetch.js";
import type { Ledger } from "./ledger.js";

type TypedData = Parameters<ClientEvmSigner["signTypedData"]>[0];
type Hex = `0x${string}`;

/** A viem local account (`privateKeyToAccount`, `mnemonicToAccount`, `toAccount`, ...). */
export interface ViemAccountLike {
  readonly address: Hex;
  signTypedData(args: TypedData): Promise<Hex>;
}

/** A viem wallet client with an account (local or JSON-RPC). */
export interface ViemWalletClientLike {
  readonly account?: { readonly address: Hex } | undefined;
  signTypedData(args: TypedData & { account: { readonly address: Hex } }): Promise<Hex>;
}

function isAccount(source: unknown): source is ViemAccountLike {
  const s = source as Partial<ViemAccountLike> | null;
  return typeof s?.address === "string" && typeof s.signTypedData === "function";
}

/**
 * Turns a viem local account, or a wallet client that has an account, into the
 * official `ClientEvmSigner`. A wallet client signs with `eth_signTypedData_v4`
 * for a JSON-RPC account and locally for a local account.
 */
export function toX402Signer(source: ViemAccountLike | ViemWalletClientLike): ClientEvmSigner {
  if (isAccount(source)) {
    return { address: source.address, signTypedData: args => source.signTypedData(args) };
  }
  const client = source as ViemWalletClientLike;
  const account = client.account;
  if (!account || typeof client.signTypedData !== "function") {
    throw new TypeError("plug402/viem: pass a local account, or a wallet client created with an account");
  }
  return { address: account.address, signTypedData: args => client.signTypedData({ ...args, account }) };
}

export interface X402ActionsOptions extends Omit<WrapFetchOptions, "signers"> {
  /** The fetch to wrap; defaults to the global fetch at call time. */
  readonly fetch?: FetchLike;
  /** Sign with this account instead of the client's own account. */
  readonly account?: ViemAccountLike;
  /** Also pay on `solana:*` with this Kit signer. */
  readonly svmSigner?: ClientSvmSigner;
}

/** A type alias, not an interface: viem's `extend()` needs an implicit index signature. */
export type X402Actions = {
  readonly x402: {
    /** fetch that pays `402` responses under the policy. */
    readonly fetch: PaidFetch;
    readonly signer: ClientEvmSigner;
    readonly ledger: Ledger;
  };
};

const globalFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

/**
 * Actions for viem's `client.extend()`: adds `client.x402.fetch`, which pays with
 * the client's account (or `options.account`).
 */
export function x402Actions(options: X402ActionsOptions) {
  return <TClient extends object>(client: TClient): X402Actions => {
    const signer = toX402Signer(options.account ?? (client as unknown as ViemWalletClientLike));
    const fetch = wrapFetch(options.fetch ?? globalFetch, {
      ...options,
      signers: options.svmSigner ? { evm: signer, svm: options.svmSigner } : { evm: signer },
    });
    return { x402: { fetch, signer, ledger: fetch.ledger } };
  };
}
