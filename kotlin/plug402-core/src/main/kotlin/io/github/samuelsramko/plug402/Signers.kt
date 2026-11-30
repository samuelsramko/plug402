package io.github.samuelsramko.plug402

import io.github.samuelsramko.plug402.evm.Eip712TypedData

/**
 * Signs EIP-712 typed data for an EVM account. Implement it over any key store: web3j
 * (`plug402-web3j`), a hardware wallet, a remote or KMS signer. Called only after the spend policy
 * allowed the payment, possibly from a background thread.
 */
public interface EvmTypedDataSigner {
    /** The account address (`0x` + 40 hex digits). */
    public val address: String

    /**
     * Signs [typedData] and returns the 65-byte signature `r || s || v` as `0x` hex (`v` 27/28;
     * 0/1 is accepted and normalized). [Eip712TypedData.toJson] gives the `eth_signTypedData_v4`
     * JSON for signers that take JSON; [Eip712TypedData.hash] gives the digest for signers that
     * sign raw 32-byte hashes.
     */
    public fun signTypedData(typedData: Eip712TypedData): String

    public companion object {
        /**
         * An [EvmTypedDataSigner] over a signer of raw 32-byte digests (an HSM or KMS key, for
         * instance). [signDigest] returns the 65-byte `r || s || v` signature.
         */
        @JvmStatic
        public fun fromDigestSigner(address: String, signDigest: (ByteArray) -> ByteArray): EvmTypedDataSigner =
            object : EvmTypedDataSigner {
                override val address: String = address

                override fun signTypedData(typedData: Eip712TypedData): String {
                    val sig = signDigest(typedData.hash())
                    require(sig.size == 65) { "digest signer returned ${sig.size} bytes, expected 65" }
                    return "0x" + io.github.samuelsramko.plug402.internal.Hex.encode(sig)
                }
            }
    }
}

/**
 * Signs Solana transaction messages with an ed25519 key. Implement it over any key store: sol4k
 * (`plug402-sol4k`), a hardware wallet, a remote signer. Called only after the spend policy
 * allowed the payment, possibly from a background thread.
 */
public interface SolanaSigner {
    /** The public key, base58. */
    public val publicKey: String

    /** Signs the serialized transaction message and returns the 64-byte ed25519 signature. */
    public fun signMessage(message: ByteArray): ByteArray
}

/** Read-only data about a payment that needs a human's approval (spec 3.2 step 3). */
public data class ApprovalRequest(
    val network: String,
    val asset: String,
    /** Atomic units, decimal string. */
    val amount: String,
    val payTo: String,
    val scheme: String,
    /** Scheme, host and port of the resource. */
    val origin: String,
    val x402Version: Int,
)

/**
 * Asked when no payment option is allowed outright but one is above `askAbove`. Return true to pay
 * (the receipt records `approvedBy: "human"`). Called on the thread making the request; it may
 * block while a person decides.
 */
public fun interface ApprovalCallback {
    public fun approve(request: ApprovalRequest): Boolean
}
