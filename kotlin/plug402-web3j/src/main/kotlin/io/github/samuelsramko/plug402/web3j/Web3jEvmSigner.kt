package io.github.samuelsramko.plug402.web3j

import io.github.samuelsramko.plug402.EvmTypedDataSigner
import io.github.samuelsramko.plug402.evm.Eip712TypedData
import org.web3j.crypto.Credentials
import org.web3j.crypto.ECKeyPair
import org.web3j.crypto.Keys
import org.web3j.crypto.Sign
import org.web3j.crypto.StructuredDataEncoder

/**
 * An [EvmTypedDataSigner] over web3j [Credentials]. The typed data goes through web3j's
 * [StructuredDataEncoder] and [Sign.signMessage]; the digest is cross-checked against plug402's
 * own EIP-712 encoder before signing, so a disagreement fails instead of producing a signature the
 * facilitator would reject.
 */
public class Web3jEvmSigner(credentials: Credentials) : EvmTypedDataSigner {
    private val keyPair: ECKeyPair = credentials.ecKeyPair

    override val address: String = Keys.toChecksumAddress(credentials.address)

    override fun signTypedData(typedData: Eip712TypedData): String {
        val digest = StructuredDataEncoder(typedData.toJson()).hashStructuredData()
        check(digest.contentEquals(typedData.hash())) { "web3j and plug402 computed different EIP-712 digests" }
        val sig = Sign.signMessage(digest, keyPair, false)
        val bytes = sig.r + sig.s + sig.v
        check(bytes.size == 65) { "web3j returned a ${bytes.size}-byte signature" }
        return "0x" + bytes.joinToString("") { "%02x".format(it) }
    }

    /** Never prints key material. */
    override fun toString(): String = "Web3jEvmSigner($address)"

    public companion object {
        /** From a hex private key (with or without `0x`). Keep real keys out of source and logs. */
        @JvmStatic
        public fun fromPrivateKey(privateKeyHex: String): Web3jEvmSigner = Web3jEvmSigner(Credentials.create(privateKeyHex))

        @JvmStatic
        public fun fromKeyPair(keyPair: ECKeyPair): Web3jEvmSigner = Web3jEvmSigner(Credentials.create(keyPair))
    }
}

/** `credentials.asX402Signer()` */
public fun Credentials.asX402Signer(): EvmTypedDataSigner = Web3jEvmSigner(this)
