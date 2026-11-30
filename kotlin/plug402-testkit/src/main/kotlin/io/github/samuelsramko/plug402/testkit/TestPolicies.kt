package io.github.samuelsramko.plug402.testkit

import io.github.samuelsramko.plug402.SpendPolicy
import io.github.samuelsramko.plug402.svm.MintInfo
import io.github.samuelsramko.plug402.svm.SolanaPrograms
import io.github.samuelsramko.plug402.svm.SolanaRpc

object TestPolicies {
    /** Base Sepolia and Solana devnet USDC: 0.10 per request, 1.00 per day, ask above 0.05. */
    val testnets: SpendPolicy = SpendPolicy.fromJson(
        """{"version":1,"networks":["eip155:84532","solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],"schemes":["exact"],"payTo":null,
        "limits":[
          {"network":"eip155:84532","asset":"${TestKeys.BASE_SEPOLIA_USDC}","maxPerRequest":"100000","maxPerDay":"1000000","askAbove":"50000"},
          {"network":"solana:*","asset":"${TestKeys.DEVNET_USDC}","maxPerRequest":"100000","maxPerDay":"1000000","askAbove":"50000"}],
        "maxPaymentsPerMinute":30}""",
    )
}

/** A Solana RPC that answers from fixed values, for offline tests. */
class FixedSolanaRpc(
    private val blockhash: String = TestKeys.BLOCKHASH,
    private val mint: MintInfo = MintInfo(SolanaPrograms.TOKEN, 6),
) : SolanaRpc {
    @Volatile
    var blockhashCalls = 0

    override fun getLatestBlockhash(network: String): String {
        blockhashCalls++
        return blockhash
    }

    override fun getMintInfo(network: String, mint: String): MintInfo = this.mint

    override fun accountExists(network: String, address: String): Boolean = false
}
