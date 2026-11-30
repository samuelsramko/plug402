/**
 * plug402/kit: a @solana/kit client plugin that adds `client.x402.fetch`.
 *
 * ```ts
 * const client = createClient()
 *   .use(payer(signer))
 *   .use(x402({ policy }));
 * const res = await client.x402.fetch("https://api.example.com/paid");
 * ```
 */
import { extendClient, type ExtendedClient, type TransactionSigner } from "@solana/kit";
import type { ClientEvmSigner } from "@x402/evm";
import { wrapFetch, type FetchLike, type PaidFetch, type WrapFetchOptions } from "./fetch.js";
import type { Ledger } from "./ledger.js";

export interface X402PluginOptions extends Omit<WrapFetchOptions, "signers"> {
  /**
   * The signer that owns the tokens. Defaults to the client's `identity`, then
   * its `payer` (the Kit plugin conventions).
   */
  readonly signer?: TransactionSigner;
  /** The fetch to wrap; defaults to the global fetch at call time. */
  readonly fetch?: FetchLike;
  /** Also pay on `eip155:*` with this signer. */
  readonly evmSigner?: ClientEvmSigner;
}

export interface X402KitAdditions {
  readonly x402: {
    /** fetch that pays `402` responses under the policy. */
    readonly fetch: PaidFetch;
    readonly signer: TransactionSigner;
    readonly ledger: Ledger;
  };
}

const globalFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

function signerOf(client: object): TransactionSigner | undefined {
  const c = client as { identity?: TransactionSigner; payer?: TransactionSigner };
  return c.identity ?? c.payer;
}

/**
 * Kit plugin: `createClient().use(payer(signer)).use(x402({ policy }))`.
 * The signer is fixed when the plugin is applied.
 */
export function x402(options: X402PluginOptions) {
  return <TClient extends object>(client: TClient): ExtendedClient<TClient, X402KitAdditions> => {
    const signer = options.signer ?? signerOf(client);
    if (!signer) {
      throw new TypeError("plug402/kit: pass options.signer, or apply a payer or identity plugin first");
    }
    const fetch = wrapFetch(options.fetch ?? globalFetch, {
      ...options,
      signers: options.evmSigner ? { svm: signer, evm: options.evmSigner } : { svm: signer },
    });
    return extendClient(client, { x402: { fetch, signer, ledger: fetch.ledger } });
  };
}
