package io.github.samuelsramko.plug402

import kotlinx.serialization.SerializationException
import java.io.IOException
import java.math.BigInteger
import java.nio.channels.FileChannel
import java.nio.charset.StandardCharsets
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.PosixFilePermissions
import java.time.Instant
import java.time.ZoneOffset

/** Stores receipts (spec 4). Implementations must be thread-safe. */
public interface Ledger {
    /** Stores a new receipt, or replaces the receipt with the same id. */
    public fun record(receipt: Receipt)

    /** Every receipt (the latest version of each id), oldest first. */
    public fun receipts(): List<Receipt>
}

/** The default ledger: receipts live in memory for the life of the process. */
public class InMemoryLedger : Ledger {
    private val byId = LinkedHashMap<String, Receipt>()

    @Synchronized
    override fun record(receipt: Receipt) {
        byId[receipt.id] = receipt
    }

    @Synchronized
    override fun receipts(): List<Receipt> = byId.values.toList()
}

/**
 * A JSONL file ledger: one receipt per line, appended. A status change appends the updated receipt
 * with the same id; the last line for an id wins. A new file is created readable by its owner only
 * where the file system supports POSIX permissions.
 *
 * The file is read once when the ledger is opened and kept in memory; open one ledger per file per
 * process. A malformed line fails the load (fail closed: a lost receipt would understate spend),
 * except a final line without a newline, which is the trace of an interrupted append.
 */
public class JsonlFileLedger(public val path: Path) : Ledger {
    private val byId = LinkedHashMap<String, Receipt>()

    init {
        load()
    }

    @Synchronized
    override fun record(receipt: Receipt) {
        val line = (receipt.toJson() + "\n").toByteArray(StandardCharsets.UTF_8)
        ensureFile()
        FileChannel.open(path, StandardOpenOption.WRITE, StandardOpenOption.APPEND).use { ch ->
            ch.lock().use {
                val buf = java.nio.ByteBuffer.wrap(line)
                while (buf.hasRemaining()) ch.write(buf)
                ch.force(false)
            }
        }
        byId[receipt.id] = receipt
    }

    @Synchronized
    override fun receipts(): List<Receipt> = byId.values.toList()

    private fun load() {
        if (!Files.exists(path)) return
        val text = String(Files.readAllBytes(path), StandardCharsets.UTF_8)
        val lines = text.split('\n')
        lines.forEachIndexed { i, raw ->
            val line = raw.trim()
            if (line.isEmpty()) return@forEachIndexed
            val isUnterminatedLast = i == lines.lastIndex
            val receipt = try {
                Receipt.fromJson(line).also { it.instant }
            } catch (e: java.time.DateTimeException) {
                if (isUnterminatedLast) return@forEachIndexed
                throw IOException("receipt ledger $path: line ${i + 1} has an invalid ts", e)
            } catch (e: SerializationException) {
                if (isUnterminatedLast) return@forEachIndexed
                throw IOException("receipt ledger $path: line ${i + 1} is not a receipt", e)
            } catch (e: IllegalArgumentException) {
                if (isUnterminatedLast) return@forEachIndexed
                throw IOException("receipt ledger $path: line ${i + 1} is not a receipt", e)
            }
            byId[receipt.id] = receipt
        }
    }

    private fun ensureFile() {
        if (Files.exists(path)) return
        path.toAbsolutePath().parent?.let { Files.createDirectories(it) }
        val posix = FileSystems.getDefault().supportedFileAttributeViews().contains("posix")
        try {
            if (posix) {
                Files.createFile(path, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))
            } else {
                Files.createFile(path)
            }
        } catch (e: java.nio.file.FileAlreadyExistsException) {
            // created concurrently; fine
        }
    }
}

/** Computes the policy state from a ledger's receipts (spec 3.3). */
public object LedgerState {
    /**
     * [network] and [asset] select `spentToday` (assets compared like `payTo`: EVM
     * case-insensitively). Receipts with status `failed` never count.
     */
    @JvmStatic
    public fun of(receipts: List<Receipt>, network: String?, asset: String?, now: Instant): SpendState {
        val today = now.atOffset(ZoneOffset.UTC).toLocalDate()
        val minuteAgo = now.minusSeconds(60)
        var spent = BigInteger.ZERO
        var lastMinute = 0
        for (r in receipts) {
            if (r.status == ReceiptStatus.FAILED) continue
            // An unreadable timestamp counts as now: fail closed rather than understate spend.
            val ts = try {
                r.instant
            } catch (e: Exception) {
                now
            }
            if (ts.isAfter(minuteAgo)) lastMinute++
            if (network != null && asset != null && r.network == network &&
                Networks.sameAddress(network, r.asset, asset) &&
                ts.atOffset(ZoneOffset.UTC).toLocalDate() == today
            ) {
                spent += r.amount.toBigIntegerOrNull() ?: BigInteger.ZERO
            }
        }
        return SpendState(spent, lastMinute)
    }
}
