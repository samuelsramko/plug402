/**
 * plug402/web3js: use a @solana/web3.js v1 `Keypair` or a wallet-adapter-style
 * wallet as the Kit `TransactionSigner` the official Solana client needs.
 *
 * ```ts
 * const signer = await fromWeb3jsKeypair(Keypair.fromSecretKey(secret));
 * const pay = wrapFetch(fetch, { signers: { svm: signer }, policy });
 * ```
 */
import {
  address,
  createKeyPairSignerFromBytes,
  getTransactionEncoder,
  type KeyPairSigner,
  type SignatureDictionary,
  type Transaction,
  type TransactionPartialSigner,
} from "@solana/kit";

/** The part of a web3.js v1 `Keypair` used here. */
export interface Web3jsKeypairLike {
  readonly secretKey: Uint8Array;
  readonly publicKey: { toBytes(): Uint8Array };
}

/**
 * A web3.js v1 `Keypair` as a Kit `KeyPairSigner`. Same as
 * `createSignerFromKeyPair(await fromLegacyKeypair(keypair))` from
 * `@solana/compat`, without the extra dependency; Kit checks that the public
 * key matches the private key.
 */
export async function fromWeb3jsKeypair(keypair: Web3jsKeypairLike): Promise<KeyPairSigner> {
  const bytes = new Uint8Array(64);
  bytes.set(keypair.secretKey.subarray(0, 32), 0);
  bytes.set(keypair.publicKey.toBytes(), 32);
  return createKeyPairSignerFromBytes(bytes);
}

/** A wallet-adapter-style wallet (`@solana/wallet-adapter-base`, web3.js v1 types). */
export interface Web3jsWalletLike {
  readonly publicKey: { toBase58(): string } | null;
  signTransaction<T>(transaction: T): Promise<T>;
}

interface VersionedTransactionLike {
  readonly signatures: Uint8Array[];
  readonly message: { serialize(): Uint8Array; staticAccountKeys: { toBase58(): string }[] };
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * A wallet-adapter-style wallet as a Kit `TransactionPartialSigner`. Each
 * transaction is converted to a web3.js `VersionedTransaction`, signed by the
 * wallet, and only the wallet's signature is taken back; a wallet that changes
 * the message is refused. web3.js v1 reads version-0 transactions only, so pay
 * with `svm: { transactionVersions: [0] }`.
 */
export function fromWeb3jsWallet(wallet: Web3jsWalletLike): TransactionPartialSigner {
  if (!wallet.publicKey) throw new TypeError("plug402/web3js: the wallet is not connected");
  const signerAddress = address(wallet.publicKey.toBase58());
  const encoder = getTransactionEncoder();
  return Object.freeze({
    address: signerAddress,
    async signTransactions(transactions: readonly Transaction[]): Promise<readonly SignatureDictionary[]> {
      const { VersionedTransaction } = (await import("@solana/web3.js")) as unknown as {
        VersionedTransaction: { deserialize(bytes: Uint8Array): VersionedTransactionLike };
      };
      return Promise.all(
        transactions.map(async transaction => {
          const unsigned = VersionedTransaction.deserialize(new Uint8Array(encoder.encode(transaction)));
          const signed = (await wallet.signTransaction(unsigned)) as VersionedTransactionLike;
          if (!equalBytes(signed.message.serialize(), new Uint8Array(transaction.messageBytes))) {
            throw new Error("plug402/web3js: the wallet changed the transaction message");
          }
          const index = signed.message.staticAccountKeys.findIndex(k => k.toBase58() === signerAddress);
          const signature = index >= 0 ? signed.signatures[index] : undefined;
          if (!signature || signature.every(b => b === 0)) throw new Error("plug402/web3js: the wallet did not sign");
          return Object.freeze({ [signerAddress]: signature }) as SignatureDictionary;
        }),
      );
    },
  });
}
