package io.github.samuelsramko.plug402

import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.IOException
import java.math.BigInteger
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.time.Instant
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class LedgerTest {
    private fun receipt(
        id: String,
        ts: String = "2026-11-30T12:00:00.000Z",
        amount: String = "10000",
        status: ReceiptStatus = ReceiptStatus.PENDING,
        network: String = "eip155:84532",
        asset: String = "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    ) = Receipt(
        id = id, ts = ts, origin = "https://api.example.com", network = network, asset = asset, amount = amount,
        payTo = "0x1111111111111111111111111111111111111111", scheme = "exact", x402Version = 2,
        decision = Decision.ALLOW, approvedBy = ApprovedBy.POLICY, status = status,
    )

    @Test
    fun `receipt JSON has the spec shape`() {
        val json = receipt("ab").toJson()
        assertEquals(
            """{"v":1,"id":"ab","ts":"2026-11-30T12:00:00.000Z","origin":"https://api.example.com","network":"eip155:84532",""" +
                """"asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","amount":"10000","payTo":"0x1111111111111111111111111111111111111111",""" +
                """"scheme":"exact","x402Version":2,"decision":"allow","approvedBy":"policy","status":"pending","transaction":null}""",
            json,
        )
        assertEquals(receipt("ab"), Receipt.fromJson(json))
        assertEquals("2026-11-30T12:00:00.000Z", Receipt.formatTs(Instant.parse("2026-11-30T12:00:00Z")))
    }

    @Test
    fun `in-memory ledger keeps the latest version of each id`() {
        val l = InMemoryLedger()
        l.record(receipt("a"))
        l.record(receipt("b"))
        l.record(receipt("a", status = ReceiptStatus.SETTLED))
        assertEquals(listOf("a" to ReceiptStatus.SETTLED, "b" to ReceiptStatus.PENDING), l.receipts().map { it.id to it.status })
    }

    @Test
    fun `JSONL ledger round-trips and the last line for an id wins`(@TempDir dir: Path) {
        val path = dir.resolve("sub/receipts.jsonl")
        val l = JsonlFileLedger(path)
        l.record(receipt("a"))
        l.record(receipt("b"))
        l.record(receipt("a", status = ReceiptStatus.SETTLED).copy(transaction = "0xabc"))
        val lines = Files.readAllLines(path)
        assertEquals(3, lines.size)
        val reopened = JsonlFileLedger(path)
        assertEquals(l.receipts(), reopened.receipts())
        assertEquals(ReceiptStatus.SETTLED, reopened.receipts().single { it.id == "a" }.status)
        assertEquals("0xabc", reopened.receipts().single { it.id == "a" }.transaction)
        if (FileSystems.getDefault().supportedFileAttributeViews().contains("posix")) {
            assertEquals("rw-------", PosixFilePermissions.toString(Files.getPosixFilePermissions(path)))
        }
    }

    @Test
    fun `JSONL ledger ignores an interrupted last line but fails on a corrupt one`(@TempDir dir: Path) {
        val path = dir.resolve("r.jsonl")
        Files.write(path, (receipt("a").toJson() + "\n" + "{\"v\":1,\"id\":\"b\",\"ts").toByteArray())
        assertEquals(listOf("a"), JsonlFileLedger(path).receipts().map { it.id })

        Files.write(path, ("garbage\n" + receipt("a").toJson() + "\n").toByteArray())
        assertFailsWith<IOException> { JsonlFileLedger(path) }

        Files.write(path, (receipt("a", ts = "yesterday").toJson() + "\n").toByteArray())
        assertFailsWith<IOException> { JsonlFileLedger(path) }
    }

    @Test
    fun `state counts today's non-failed spend per network and asset, UTC`() {
        val now = Instant.parse("2026-11-30T00:00:30Z")
        val receipts = listOf(
            receipt("1", ts = "2026-11-30T00:00:10.000Z", amount = "100"),
            receipt("2", ts = "2026-11-30T00:00:00.000Z", amount = "200", status = ReceiptStatus.SETTLED),
            receipt("3", ts = "2026-11-29T23:59:59.999Z", amount = "400"), // yesterday (UTC)
            receipt("4", ts = "2026-11-30T00:00:20.000Z", amount = "800", status = ReceiptStatus.FAILED),
            receipt("5", ts = "2026-11-30T00:00:20.000Z", amount = "1600", asset = "0x0000000000000000000000000000000000000001"),
            receipt("6", ts = "2026-11-30T00:00:20.000Z", amount = "3200", network = "eip155:8453"),
        )
        // asset compared case-insensitively on EVM
        val s = LedgerState.of(receipts, "eip155:84532", "0x036cbd53842c5426634e7929541ec2318f3dcf7e", now)
        assertEquals(BigInteger("300"), s.spentToday)
        // last minute: 1, 2, 3, 5, 6 (not the failed one)
        assertEquals(5, s.paymentsLastMinute)
        // 45 s later only 5 and 6 (00:00:20) are within the last 60 seconds
        assertEquals(2, LedgerState.of(receipts, null, null, now.plusSeconds(45)).paymentsLastMinute)
    }

    @Test
    fun `Solana assets compare exactly`() {
        val now = Instant.parse("2026-11-30T12:00:30Z")
        val mint = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
        val r = receipt("1", network = Networks.SOLANA_DEVNET, asset = mint)
        assertEquals(BigInteger("10000"), LedgerState.of(listOf(r), Networks.SOLANA_DEVNET, mint, now).spentToday)
        assertEquals(BigInteger.ZERO, LedgerState.of(listOf(r), Networks.SOLANA_DEVNET, mint.lowercase(), now).spentToday)
    }

    @Test
    fun `policyHash and rule round-trip, and receipts written by 0_1 still load and count`(@TempDir dir: Path) {
        val path = dir.resolve("r.jsonl")
        val old = receipt("old", amount = "100", status = ReceiptStatus.SETTLED)
        // A line as plug402 0.1 wrote it: neither field.
        assertTrue(!old.toJson().contains("policyHash") && !old.toJson().contains("\"rule\""))
        Files.write(path, (old.toJson() + "\n").toByteArray())
        val hash = "sha256:" + "ab".repeat(32)
        val new = receipt("new", amount = "5").copy(policyHash = hash, rule = "limits[1]")
        JsonlFileLedger(path).record(new)
        assertTrue(new.toJson().endsWith(""""transaction":null,"policyHash":"$hash","rule":"limits[1]"}"""))
        val reopened = JsonlFileLedger(path).receipts()
        assertEquals(listOf(null to null, hash to "limits[1]"), reopened.map { it.policyHash to it.rule })
        assertEquals("limits[1]", reopened[1].copy(status = ReceiptStatus.SETTLED).rule)
        val state = LedgerState.of(reopened, "eip155:84532", "0x036CbD53842c5426634e7929541eC2318f3dCF7e", Instant.parse("2026-11-30T12:00:30Z"))
        assertEquals(BigInteger("105"), state.spentToday)
    }

    @Test
    fun `receipt without transaction serializes null explicitly`() {
        assertTrue(receipt("x").toJson().endsWith("\"transaction\":null}"))
        assertNull(Receipt.fromJson(receipt("x").toJson()).transaction)
    }
}
