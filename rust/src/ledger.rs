//! Receipts and ledgers (spec §3.3 and §4).
//!
//! A receipt records one payment: what was paid, to whom, on which origin, who
//! approved it and how it ended. It never holds a full URL, query, headers, body,
//! signature, payload or key.

use std::collections::HashMap;
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::amount::Amount;
use crate::network;
use crate::policy::State;

/// Who approved a payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovedBy {
    /// The policy allowed it.
    Policy,
    /// A human approved it through the approval callback.
    Human,
}

/// The policy decision a receipt was paid under.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReceiptDecision {
    /// Within policy.
    Allow,
    /// Above `askAbove`, approved by a human.
    Ask,
}

/// Where a payment stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReceiptStatus {
    /// Written before the paid request is sent; counts toward limits.
    Pending,
    /// The server reported a successful settlement.
    Settled,
    /// The paid request failed; does not count toward limits.
    Failed,
}

/// One payment (spec §4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    /// Receipt format version (1).
    pub v: u32,
    /// 16 random bytes, hex.
    pub id: String,
    /// When the payment was decided, UTC, `YYYY-MM-DDTHH:MM:SS.mmmZ`.
    pub ts: String,
    /// Scheme, host and port only.
    pub origin: String,
    /// CAIP-2 network (v1 names are mapped).
    pub network: String,
    /// Asset contract or mint.
    pub asset: String,
    /// Amount in atomic units.
    pub amount: String,
    /// Recipient.
    pub pay_to: String,
    /// Payment scheme.
    pub scheme: String,
    /// x402 protocol version of the challenge.
    pub x402_version: u32,
    /// `allow` or `ask`.
    pub decision: ReceiptDecision,
    /// `policy` or `human`.
    pub approved_by: ApprovedBy,
    /// `pending`, `settled` or `failed`.
    pub status: ReceiptStatus,
    /// Transaction hash or Solana signature, when the server reported one.
    pub transaction: Option<String>,
    /// The policy the payment was decided under: `"sha256:"` and the hex SHA-256
    /// of its canonical JSON (spec §4.1). Set on every receipt plug402 writes;
    /// `None` on receipts written by plug402 0.1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_hash: Option<String>,
    /// The limit rule that decided, `limits[i]` (zero-based index in the
    /// policy's `limits`, spec §4); for `ask`, the rule of the decision made
    /// again after the human approved. `None` on receipts written by plug402 0.1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<String>,
}

impl Receipt {
    /// `ts` as milliseconds since the Unix epoch, if it parses.
    pub fn ts_millis(&self) -> Option<i64> {
        parse_timestamp(&self.ts)
    }
}

/// Error reading or writing a ledger.
#[derive(Debug)]
pub struct LedgerError(pub String);

impl fmt::Display for LedgerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ledger: {}", self.0)
    }
}

impl std::error::Error for LedgerError {}

/// Stores receipts. Writing a receipt whose `id` already exists replaces it.
pub trait Ledger: Send + Sync {
    /// Inserts or updates a receipt.
    fn record(&self, receipt: &Receipt) -> Result<(), LedgerError>;
    /// The latest version of every receipt, oldest first.
    fn receipts(&self) -> Result<Vec<Receipt>, LedgerError>;
}

#[derive(Default)]
struct Store {
    order: Vec<Receipt>,
    index: HashMap<String, usize>,
}

impl Store {
    fn upsert(&mut self, receipt: Receipt) {
        match self.index.get(&receipt.id) {
            Some(&i) => self.order[i] = receipt,
            None => {
                self.index.insert(receipt.id.clone(), self.order.len());
                self.order.push(receipt);
            }
        }
    }
}

/// An in-memory ledger (the default).
#[derive(Default)]
pub struct MemoryLedger {
    store: Mutex<Store>,
}

impl MemoryLedger {
    /// An empty ledger.
    pub fn new() -> Self {
        Self::default()
    }
}

impl Ledger for MemoryLedger {
    fn record(&self, receipt: &Receipt) -> Result<(), LedgerError> {
        lock(&self.store)?.upsert(receipt.clone());
        Ok(())
    }

    fn receipts(&self) -> Result<Vec<Receipt>, LedgerError> {
        Ok(lock(&self.store)?.order.clone())
    }
}

/// A JSONL file ledger (spec §4): one receipt per line, appended; a status change
/// appends the updated receipt with the same `id`, and the last line for an `id` wins.
///
/// The file is read once when opened and then only appended to, so it assumes a
/// single writing process. On Unix a new file is created with mode `0600`.
pub struct JsonlLedger {
    path: PathBuf,
    inner: Mutex<(File, Store)>,
}

impl JsonlLedger {
    /// Opens (or creates) the ledger file and loads its receipts.
    ///
    /// Fails on a line that is not a receipt: an unreadable ledger cannot prove the
    /// budget, so it is refused rather than skipped.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, LedgerError> {
        let path = path.as_ref().to_path_buf();
        let mut store = Store::default();
        match File::open(&path) {
            Ok(file) => {
                for (n, line) in BufReader::new(file).lines().enumerate() {
                    let line = line.map_err(|e| LedgerError(format!("{}: {e}", path.display())))?;
                    if line.trim().is_empty() {
                        continue;
                    }
                    let receipt: Receipt = serde_json::from_str(&line).map_err(|e| {
                        LedgerError(format!("{} line {}: {e}", path.display(), n + 1))
                    })?;
                    store.upsert(receipt);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(LedgerError(format!("{}: {e}", path.display()))),
        }
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options
            .open(&path)
            .map_err(|e| LedgerError(format!("{}: {e}", path.display())))?;
        Ok(JsonlLedger {
            path,
            inner: Mutex::new((file, store)),
        })
    }

    /// The file path.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Ledger for JsonlLedger {
    fn record(&self, receipt: &Receipt) -> Result<(), LedgerError> {
        let mut guard = lock(&self.inner)?;
        let (file, store) = &mut *guard;
        let mut line = serde_json::to_string(receipt).map_err(|e| LedgerError(e.to_string()))?;
        line.push('\n');
        file.write_all(line.as_bytes())
            .and_then(|()| file.flush())
            .map_err(|e| LedgerError(format!("{}: {e}", self.path.display())))?;
        store.upsert(receipt.clone());
        Ok(())
    }

    fn receipts(&self) -> Result<Vec<Receipt>, LedgerError> {
        Ok(lock(&self.inner)?.1.order.clone())
    }
}

fn lock<T>(m: &Mutex<T>) -> Result<std::sync::MutexGuard<'_, T>, LedgerError> {
    m.lock().map_err(|_| LedgerError("lock poisoned".into()))
}

const DAY_MS: i64 = 86_400_000;
const MINUTE_MS: i64 = 60_000;

/// The state for deciding a payment on `network` + `asset` at `now_ms` (spec §3.3).
///
/// `spentToday` sums non-failed receipts for the same network and asset (assets
/// compared like `payTo`) on the current UTC day; `paymentsLastMinute` counts
/// non-failed receipts in the last 60 seconds. A receipt whose `ts` does not
/// parse is counted as if it were made now.
pub fn state_for(receipts: &[Receipt], network: &str, asset: &str, now_ms: i64) -> State {
    let today = now_ms.div_euclid(DAY_MS);
    let mut spent = Amount::zero();
    let mut last_minute = 0u64;
    for r in receipts {
        if r.status == ReceiptStatus::Failed {
            continue;
        }
        let ts = r.ts_millis().unwrap_or(now_ms);
        if ts > now_ms - MINUTE_MS {
            last_minute += 1;
        }
        if ts.div_euclid(DAY_MS) == today
            && r.network == network
            && network::same_address(network, &r.asset, asset)
        {
            // An unparseable amount cannot be ours; count nothing rather than fail.
            if let Some(a) = Amount::parse(&r.amount) {
                spent = spent.add(&a);
            }
        }
    }
    State {
        spent_today: spent,
        payments_last_minute: last_minute,
    }
}

/// Milliseconds since the Unix epoch, now.
pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Formats epoch milliseconds as `YYYY-MM-DDTHH:MM:SS.mmmZ` (UTC).
pub fn format_timestamp(ms: i64) -> String {
    let days = ms.div_euclid(DAY_MS);
    let rem = ms.rem_euclid(DAY_MS);
    let (y, m, d) = civil_from_days(days);
    let secs = rem / 1000;
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        secs / 3600,
        (secs / 60) % 60,
        secs % 60,
        rem % 1000
    )
}

/// Parses an RFC 3339 timestamp (`Z` or `±HH:MM` offset, optional fraction) to
/// epoch milliseconds.
pub fn parse_timestamp(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || !matches!(b[10], b'T' | b't')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let part = s.get(r)?;
        if part.bytes().all(|c| c.is_ascii_digit()) {
            part.parse().ok()
        } else {
            None
        }
    };
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, se) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    let mut i = 19;
    let mut millis = 0i64;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return None;
        }
        let frac = &s[start..i.min(start + 3)];
        millis = frac.parse::<i64>().ok()? * 10i64.pow(3 - frac.len() as u32);
    }
    let offset_min = match b.get(i) {
        Some(b'Z' | b'z') if i + 1 == b.len() => 0,
        Some(sign @ (b'+' | b'-')) if i + 6 == b.len() && b[i + 3] == b':' => {
            let oh = num(i + 1..i + 3)?;
            let om = num(i + 4..i + 6)?;
            let total = oh * 60 + om;
            if *sign == b'+' {
                total
            } else {
                -total
            }
        }
        _ => return None,
    };
    let days = days_from_civil(y, mo, d);
    Some(days * DAY_MS + ((h * 60 + mi - offset_min) * 60 + se) * 1000 + millis)
}

// Howard Hinnant's civil calendar algorithms.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// A new receipt id: 16 random bytes, hex.
pub fn new_receipt_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("operating system random number generator");
    hex(&bytes)
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(DIGITS[(b >> 4) as usize] as char);
        s.push(DIGITS[(b & 15) as usize] as char);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_roundtrip() {
        for ms in [
            0i64,
            1,
            999,
            86_399_999,
            1_764_504_000_000,
            1_795_000_000_123,
            951_782_400_000,
        ] {
            let s = format_timestamp(ms);
            assert_eq!(parse_timestamp(&s), Some(ms), "{s}");
        }
        assert_eq!(
            format_timestamp(1_764_504_000_000),
            "2025-11-30T12:00:00.000Z"
        );
        assert_eq!(
            parse_timestamp("2026-11-30T12:00:00.000Z"),
            parse_timestamp("2026-11-30T13:00:00+01:00")
        );
        assert_eq!(
            parse_timestamp("2026-11-30T12:00:00.123456Z").unwrap() % 1000,
            123
        );
        for bad in [
            "",
            "2026-11-30",
            "2026-13-01T00:00:00Z",
            "2026-11-30T12:00:00",
            "2026-11-30T12:00:00.Z",
        ] {
            assert_eq!(parse_timestamp(bad), None, "{bad}");
        }
    }

    #[test]
    fn receipt_ids_are_random_hex() {
        let a = new_receipt_id();
        let b = new_receipt_id();
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }
}
