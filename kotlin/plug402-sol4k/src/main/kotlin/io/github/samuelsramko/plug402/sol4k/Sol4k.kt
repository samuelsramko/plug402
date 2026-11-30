package io.github.samuelsramko.plug402.sol4k

import io.github.samuelsramko.plug402.Networks
import io.github.samuelsramko.plug402.SolanaSigner
import io.github.samuelsramko.plug402.svm.MintInfo
import io.github.samuelsramko.plug402.svm.SolanaPrograms
import io.github.samuelsramko.plug402.svm.SolanaRpc
import org.sol4k.Connection
import org.sol4k.Keypair
import org.sol4k.PublicKey
import org.sol4k.RpcUrl

/**
 * A [SolanaSigner] over a sol4k [Keypair]. plug402 builds the transaction message itself and only
 * asks for the ed25519 signature of the payer, which goes in signature slot 1; slot 0 stays empty
 * for the facilitator's fee payer signature.
 */
public class Sol4kSolanaSigner(private val keypair: Keypair) : SolanaSigner {
    override val publicKey: String = keypair.publicKey.toBase58()

    override fun signMessage(message: ByteArray): ByteArray = keypair.sign(message)

    /** Never prints key material. */
    override fun toString(): String = "Sol4kSolanaSigner($publicKey)"

    public companion object {
        /** From a 32-byte ed25519 seed or a 64-byte secret key (seed followed by public key). */
        @JvmStatic
        public fun fromSecretKey(secret: ByteArray): Sol4kSolanaSigner {
            require(secret.size == 32 || secret.size == 64) { "a Solana secret key is 32 or 64 bytes" }
            return Sol4kSolanaSigner(Keypair.fromSecretKey(secret))
        }
    }
}

/** `keypair.asX402Signer()` */
public fun Keypair.asX402Signer(): SolanaSigner = Sol4kSolanaSigner(this)

/**
 * A [SolanaRpc] over sol4k [Connection]s, one per CAIP-2 network. Used only when the 402 lacks
 * `extra.recentBlockhash`, for mints that are not known, and to skip creating recipient token
 * accounts that already exist.
 */
public class Sol4kSolanaRpc(private val connections: Map<String, Connection>) : SolanaRpc {
    public constructor(network: String, connection: Connection) : this(mapOf(network to connection))

    private fun connection(network: String): Connection =
        connections[network] ?: throw IllegalArgumentException("no Solana RPC connection configured for $network")

    override fun getLatestBlockhash(network: String): String = connection(network).getLatestBlockhash()

    override fun getMintInfo(network: String, mint: String): MintInfo {
        val account = connection(network).getAccountInfo(PublicKey(mint))
            ?: throw IllegalStateException("mint $mint does not exist on $network")
        val owner = account.owner.toBase58()
        check(owner in SolanaPrograms.TOKEN_PROGRAMS) { "mint $mint is not owned by a token program" }
        // SPL mint layout: mint_authority (36) | supply (8) | decimals (1) | ...
        check(account.data.size >= 45) { "mint account $mint is too short" }
        return MintInfo(owner, account.data[44].toInt() and 0xff)
    }

    override fun accountExists(network: String, address: String): Boolean = try {
        connection(network).getAccountInfo(PublicKey(address)) != null
    } catch (e: Exception) {
        false
    }

    public companion object {
        /** Solana devnet's public RPC endpoint (rate limited; use your own provider in production). */
        @JvmStatic
        public fun devnet(): Sol4kSolanaRpc = Sol4kSolanaRpc(Networks.SOLANA_DEVNET, Connection(RpcUrl.DEVNET))
    }
}
