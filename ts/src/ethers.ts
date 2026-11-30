/**
 * plug402/ethers: pay x402 with an ethers v6 (or v5) `Signer`.
 *
 * ```ts
 * const signer = await fromEthersSigner(new Wallet(key, provider));
 * const pay = wrapFetch(fetch, { signers: { evm: signer }, policy });
 * ```
 */
import type { ClientEvmSigner } from "@x402/evm";

type Hex = `0x${string}`;
type TypedDataField = { name: string; type: string };
type TypedDataTypes = Record<string, TypedDataField[]>;

/** ethers v6 `Signer` (Wallet, JsonRpcSigner, ...). */
export interface EthersV6SignerLike {
  getAddress(): Promise<string>;
  signTypedData(domain: Record<string, unknown>, types: TypedDataTypes, value: Record<string, unknown>): Promise<string>;
}

/** ethers v5 `Signer` with `_signTypedData` (Wallet, JsonRpcSigner). */
export interface EthersV5SignerLike {
  getAddress(): Promise<string>;
  _signTypedData(domain: Record<string, unknown>, types: TypedDataTypes, value: Record<string, unknown>): Promise<string>;
}

/**
 * The struct types reachable from `primaryType`, without `EIP712Domain`. ethers
 * derives the domain type itself, rejects `EIP712Domain` in `types` and infers
 * the primary type as the only type no other type references, so the types it
 * receives must have exactly one root.
 */
export function typesForEthers(types: Record<string, unknown>, primaryType: string): TypedDataTypes {
  const out: TypedDataTypes = {};
  const queue = [primaryType];
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (name === "EIP712Domain" || name in out) continue;
    const fields = types[name];
    if (!Array.isArray(fields)) continue; // a base type such as address or uint256
    out[name] = fields.map((f: TypedDataField) => ({ name: f.name, type: f.type }));
    for (const f of out[name]) queue.push(f.type.replace(/(\[[0-9]*\])+$/, ""));
  }
  if (!(primaryType in out)) throw new TypeError(`plug402/ethers: primary type ${primaryType} is not in types`);
  return out;
}

function bigintsToStrings(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(bigintsToStrings);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bigintsToStrings(v)]));
  }
  return value;
}

/**
 * Adapts an ethers v6 `Signer` (`signTypedData(domain, types, value)`) or an
 * ethers v5 `Signer` (`_signTypedData`) to the official `ClientEvmSigner`.
 * Async because ethers resolves the address asynchronously.
 */
export async function fromEthersSigner(signer: EthersV6SignerLike | EthersV5SignerLike): Promise<ClientEvmSigner> {
  const address = (await signer.getAddress()) as Hex;
  const v6 = typeof (signer as EthersV6SignerLike).signTypedData === "function";
  const v5 = typeof (signer as EthersV5SignerLike)._signTypedData === "function";
  if (!v6 && !v5) throw new TypeError("plug402/ethers: the signer has neither signTypedData (v6) nor _signTypedData (v5)");
  return {
    address,
    async signTypedData({ domain, types, primaryType, message }) {
      const t = typesForEthers(types, primaryType);
      if (v6) return (await (signer as EthersV6SignerLike).signTypedData(domain, t, message)) as Hex;
      // ethers v5 encodes uint256 from BigNumberish; decimal strings are safe across 5.x.
      const value = bigintsToStrings(message) as Record<string, unknown>;
      return (await (signer as EthersV5SignerLike)._signTypedData(domain, t, value)) as Hex;
    },
  };
}
