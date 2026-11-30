//! Solana `exact` payments (x402 `specs/schemes/exact/scheme_exact_svm.md`): a
//! versioned transaction with a `TransferChecked` per payment leg, signed by the
//! payer and left for the facilitator to complete as fee payer.
//!
//! The transaction is built the way the official TypeScript SDK (`@x402/svm`)
//! builds it, instruction for instruction and account for account:
//!
//! 1. version 0: `SetComputeUnitLimit`, `SetComputeUnitPrice` (1 microlamport);
//!    version 1 carries the budget in the message config instead;
//! 2. one fee-payer-funded `CreateIdempotent` per recipient marked
//!    `ataCreationRequired` whose token account does not exist yet;
//! 3. `TransferChecked` of the primary remainder to `payTo`, then one per
//!    `extra.splits` entry, in order;
//! 4. a Memo: `extra.memo`, or 16 random bytes as hex.
//!
//! Accounts are ordered as `@solana/kit` orders them, so the same inputs give the
//! same bytes in both SDKs.
//!
//! Works with any [`solana_signer::Signer`]. The chain data the transaction needs
//! (a recent blockhash, the mint's token program and decimals, whether a token
//! account exists) comes from an [`SvmRpc`]: implement it over the RPC client you
//! already use, use [`StaticSvmRpc`] for fixed values, or enable `solana-rpc` for
//! [`HttpSvmRpc`].

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use solana_address::Address;
use solana_hash::Hash;
use solana_instruction::{AccountMeta, Instruction};
use solana_message::compiled_instruction::CompiledInstruction;
use solana_message::v1::TransactionConfig;
use solana_message::{v0, v1, MessageHeader, VersionedMessage};
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;

use crate::approval::BoxFuture;
use crate::network;
use crate::scheme::{payment_flow_recognized, transfer_method_supported, SchemeClient};
use crate::types::PaymentRequirements;

/// A boxed error from an [`SvmRpc`] implementation.
pub type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// SPL Token program.
pub const TOKEN_PROGRAM: Address = spl_token_interface::ID;
/// Token-2022 program.
pub const TOKEN_2022_PROGRAM: Address =
    Address::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
/// SPL Memo program (v3).
pub const MEMO_PROGRAM: Address = spl_memo_interface::v3::ID;
/// Associated Token Account program.
pub const ASSOCIATED_TOKEN_PROGRAM: Address = spl_associated_token_account_interface::program::ID;

/// Compute unit price the client offers, in microlamports.
pub const COMPUTE_UNIT_PRICE_MICROLAMPORTS: u64 = 1;
/// Compute unit limit for a single transfer.
pub const COMPUTE_UNIT_LIMIT: u32 = 20_000;
/// Ceiling on the compute unit limit (the reference sponsor default).
pub const MAX_COMPUTE_UNITS: u32 = 400_000;
/// Compute units added per split transfer.
pub const SPLIT_TRANSFER_COMPUTE_UNITS: u32 = 15_000;
/// Compute units added per `CreateIdempotent`.
pub const ATA_CREATION_COMPUTE_UNITS: u32 = 40_000;
/// Loaded-account-data budget of a version-1 transaction.
pub const LOADED_ACCOUNTS_DATA_SIZE_LIMIT: u32 = 4_194_304;
/// Largest `extra.memo`, in bytes.
pub const MAX_MEMO_BYTES: usize = 256;
/// Most `extra.splits` entries.
pub const MAX_SPLITS: usize = 8;
/// Largest `extra.splits[].memo`, in bytes.
pub const MAX_SPLIT_MEMO_BYTES: usize = 566;
/// Serialized size limit of a version-0 transaction.
pub const V0_MAX_TRANSACTION_SIZE: usize = 1232;
/// Serialized size limit of a version-1 transaction.
pub const V1_MAX_TRANSACTION_SIZE: usize = 4096;

/// What a mint account says about the token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MintInfo {
    /// The program that owns the mint (SPL Token or Token-2022).
    pub token_program: Address,
    /// The token's decimals.
    pub decimals: u8,
}

/// The chain data a Solana payment needs. All methods take the CAIP-2 network of
/// the payment.
pub trait SvmRpc: Send + Sync {
    /// A recent blockhash (`getLatestBlockhash`).
    fn latest_blockhash<'a>(&'a self, network: &'a str) -> BoxFuture<'a, Result<Hash, BoxError>>;
    /// The mint's owning program and decimals.
    fn mint_info<'a>(
        &'a self,
        network: &'a str,
        mint: &'a Address,
    ) -> BoxFuture<'a, Result<MintInfo, BoxError>>;
    /// Whether an account exists. Only asked for recipients marked
    /// `ataCreationRequired`; an error counts as "not confirmed".
    fn account_exists<'a>(
        &'a self,
        network: &'a str,
        account: &'a Address,
    ) -> BoxFuture<'a, Result<bool, BoxError>>;
}

/// An [`SvmRpc`] with fixed answers: for tests, and for callers that already know
/// the blockhash and mint.
#[derive(Debug, Clone, Default)]
pub struct StaticSvmRpc {
    blockhash: Hash,
    mints: HashMap<Address, MintInfo>,
    accounts: HashSet<Address>,
}

impl StaticSvmRpc {
    /// Answers every blockhash request with `blockhash`.
    pub fn new(blockhash: Hash) -> Self {
        StaticSvmRpc {
            blockhash,
            ..Self::default()
        }
    }

    /// Adds a mint.
    pub fn with_mint(mut self, mint: Address, info: MintInfo) -> Self {
        self.mints.insert(mint, info);
        self
    }

    /// Marks an account as existing.
    pub fn with_account(mut self, account: Address) -> Self {
        self.accounts.insert(account);
        self
    }
}

impl SvmRpc for StaticSvmRpc {
    fn latest_blockhash<'a>(&'a self, _network: &'a str) -> BoxFuture<'a, Result<Hash, BoxError>> {
        Box::pin(async move { Ok(self.blockhash) })
    }

    fn mint_info<'a>(
        &'a self,
        _network: &'a str,
        mint: &'a Address,
    ) -> BoxFuture<'a, Result<MintInfo, BoxError>> {
        Box::pin(async move {
            self.mints
                .get(mint)
                .copied()
                .ok_or_else(|| format!("unknown mint {mint}").into())
        })
    }

    fn account_exists<'a>(
        &'a self,
        _network: &'a str,
        account: &'a Address,
    ) -> BoxFuture<'a, Result<bool, BoxError>> {
        Box::pin(async move { Ok(self.accounts.contains(account)) })
    }
}

/// The `payload` of a Solana `exact` payment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExactSvmPayload {
    /// Base64 of the serialized, partially signed transaction.
    pub transaction: String,
}

/// Pays `exact` requirements on `solana:*` networks with a Solana signer.
pub struct ExactSvm<S, R> {
    signer: S,
    rpc: R,
    versions: Vec<u8>,
    mint_cache: Mutex<HashMap<(String, Address), MintInfo>>,
}

impl<S, R> ExactSvm<S, R> {
    /// Wraps a signer and an RPC source. Builds transaction version 1 or 0,
    /// whichever is the highest the facilitator accepts.
    pub fn new(signer: S, rpc: R) -> Self {
        ExactSvm {
            signer,
            rpc,
            versions: vec![0, 1],
            mint_cache: Mutex::new(HashMap::new()),
        }
    }

    /// Restricts the transaction versions this client builds (a non-empty subset
    /// of `[0, 1]`), for a signer that cannot sign version 1.
    pub fn with_transaction_versions(mut self, versions: &[u8]) -> Result<Self, String> {
        if versions.is_empty() || versions.iter().any(|v| *v > 1) {
            return Err(format!(
                "transactionVersions must be a non-empty list of 0 and/or 1 (got {versions:?})"
            ));
        }
        self.versions = versions.to_vec();
        Ok(self)
    }

    /// The signer.
    pub fn signer(&self) -> &S {
        &self.signer
    }
}

impl<S, R> SchemeClient for ExactSvm<S, R>
where
    S: Signer + Send + Sync + 'static,
    R: SvmRpc + 'static,
{
    fn supports(&self, r: &PaymentRequirements) -> bool {
        r.scheme == "exact"
            && network::is_solana(&r.network)
            && payment_flow_recognized(r)
            && transfer_method_supported(r)
            && transaction_version(r, &self.versions).is_ok()
    }

    fn create_payload<'a>(
        &'a self,
        r: &'a PaymentRequirements,
    ) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            let mut memo_nonce = [0u8; 16];
            getrandom::fill(&mut memo_nonce).map_err(|e| e.to_string())?;
            let cached = CachedMints {
                rpc: &self.rpc,
                cache: &self.mint_cache,
            };
            let transaction =
                build_payment_transaction(&self.signer, &cached, r, &self.versions, memo_nonce)
                    .await?;
            serde_json::to_value(ExactSvmPayload { transaction }).map_err(|e| e.to_string())
        })
    }
}

/// Caches mint metadata per network and mint, as the TypeScript SDK does.
struct CachedMints<'a, R> {
    rpc: &'a R,
    cache: &'a Mutex<HashMap<(String, Address), MintInfo>>,
}

impl<R: SvmRpc> SvmRpc for CachedMints<'_, R> {
    fn latest_blockhash<'a>(&'a self, network: &'a str) -> BoxFuture<'a, Result<Hash, BoxError>> {
        self.rpc.latest_blockhash(network)
    }

    fn mint_info<'a>(
        &'a self,
        network: &'a str,
        mint: &'a Address,
    ) -> BoxFuture<'a, Result<MintInfo, BoxError>> {
        Box::pin(async move {
            let key = (network.to_owned(), *mint);
            if let Some(info) = self
                .cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&key)
            {
                return Ok(*info);
            }
            let info = self.rpc.mint_info(network, mint).await?;
            self.cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(key, info);
            Ok(info)
        })
    }

    fn account_exists<'a>(
        &'a self,
        network: &'a str,
        account: &'a Address,
    ) -> BoxFuture<'a, Result<bool, BoxError>> {
        self.rpc.account_exists(network, account)
    }
}

/// One payment leg: the primary remainder to `payTo`, or one split.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaymentLeg {
    /// Recipient wallet.
    pub owner: Address,
    /// Amount in atomic units.
    pub amount: u64,
    /// Whether the recipient's token account may need creating.
    pub ata_creation_required: bool,
}

fn parse_svm_address(field: &str, value: Option<&Value>) -> Result<Address, String> {
    let s = value.and_then(Value::as_str).ok_or_else(|| {
        format!("invalid_exact_svm_splits_invalid: {field} is not a valid address")
    })?;
    Address::from_str(s)
        .map_err(|_| format!("invalid_exact_svm_splits_invalid: {field} is not a valid address"))
}

fn parse_leg_amount(field: &str, value: Option<&Value>) -> Result<u64, String> {
    let invalid =
        || format!("invalid_exact_svm_splits_invalid: {field} must be a positive integer string");
    let s = value.and_then(Value::as_str).ok_or_else(invalid)?;
    if s.is_empty() || s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid());
    }
    s.parse::<u64>()
        .map_err(|_| format!("invalid_exact_svm_splits_invalid: {field} exceeds u64"))
}

fn optional_bool(field: &str, value: Option<&Value>) -> Result<bool, String> {
    match value {
        None => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(format!(
            "invalid_exact_svm_splits_invalid: {field} must be a boolean"
        )),
    }
}

/// Validates `extra.splits` and `extra.ataCreationRequired` (spec §5.1, §5.2) and
/// returns the legs: the primary remainder first, then one per split in order.
pub fn payment_legs(r: &PaymentRequirements) -> Result<Vec<PaymentLeg>, String> {
    let pay_to = parse_svm_address("payTo", Some(&Value::String(r.pay_to.clone())))?;
    let splits = match r.extra.get("splits") {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(a)) => a.as_slice(),
        Some(_) => {
            return Err("invalid_exact_svm_splits_invalid: extra.splits must be an array".into())
        }
    };
    if splits.len() > MAX_SPLITS {
        return Err(format!(
            "invalid_exact_svm_splits_invalid: extra.splits allows at most {MAX_SPLITS}"
        ));
    }
    let primary_ata = optional_bool(
        "extra.ataCreationRequired",
        r.extra.get("ataCreationRequired"),
    )?;
    let total = parse_leg_amount("amount", Some(&Value::String(r.amount.to_string())))?;

    let mut seen = HashSet::from([r.pay_to.clone()]);
    let mut legs = Vec::with_capacity(splits.len() + 1);
    let mut split_total: u128 = 0;
    for (i, raw) in splits.iter().enumerate() {
        let field = format!("extra.splits[{i}]");
        let split = raw.as_object().ok_or_else(|| {
            format!("invalid_exact_svm_splits_invalid: {field} must be an object")
        })?;
        let owner = parse_svm_address(&format!("{field}.payTo"), split.get("payTo"))?;
        let owner_text = split["payTo"].as_str().unwrap_or_default().to_owned();
        if !seen.insert(owner_text) {
            return Err(format!(
                "invalid_exact_svm_splits_invalid: {field}.payTo duplicates another recipient"
            ));
        }
        let amount = parse_leg_amount(&format!("{field}.amount"), split.get("amount"))?;
        match split.get("memo") {
            None => {}
            Some(Value::String(m)) if m.len() <= MAX_SPLIT_MEMO_BYTES => {}
            Some(Value::String(_)) => {
                return Err(format!(
                    "invalid_exact_svm_splits_invalid: {field}.memo exceeds {MAX_SPLIT_MEMO_BYTES} bytes"
                ))
            }
            Some(_) => return Err(format!("invalid_exact_svm_splits_invalid: {field}.memo must be a string")),
        }
        let ata = optional_bool(
            &format!("{field}.ataCreationRequired"),
            split.get("ataCreationRequired"),
        )?;
        split_total += u128::from(amount);
        legs.push(PaymentLeg {
            owner,
            amount,
            ata_creation_required: ata,
        });
    }
    if split_total >= u128::from(total) {
        return Err("split_remainder_not_positive".into());
    }
    legs.insert(
        0,
        PaymentLeg {
            owner: pay_to,
            amount: total - split_total as u64,
            ata_creation_required: primary_ata,
        },
    );
    Ok(legs)
}

/// Resolves the transaction version (spec §1.5): the highest of
/// `extra.transactionVersions` (default `[0]`) that the client also supports.
pub fn transaction_version(r: &PaymentRequirements, supported: &[u8]) -> Result<u8, String> {
    let advertised: Vec<u8> = match r.extra.get("transactionVersions") {
        None => vec![0],
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                // JSON numbers equal to 0 or 1, as the TypeScript SDK reads them.
                let version = item.as_f64();
                if version == Some(0.0) {
                    out.push(0);
                } else if version == Some(1.0) {
                    out.push(1);
                } else {
                    return Err(format!(
                        "unsupported_transaction_version: transactionVersions entries must be the integers 0 or 1 (got {item})"
                    ));
                }
            }
            out
        }
        Some(_) => {
            return Err(
                "unsupported_transaction_version: transactionVersions must be an array".into(),
            )
        }
    };
    advertised
        .iter()
        .copied()
        .filter(|v| supported.contains(v))
        .max()
        .ok_or_else(|| {
            format!(
                "unsupported_transaction_version: facilitator accepts none of the transaction versions this client can build (advertised {advertised:?})"
            )
        })
}

/// The ATA of `owner` for `mint` under `token_program`.
pub fn associated_token_address(
    owner: &Address,
    mint: &Address,
    token_program: &Address,
) -> Address {
    spl_associated_token_account_interface::address::get_associated_token_address_with_program_id(
        owner,
        mint,
        token_program,
    )
}

/// A blockhash supplied in `extra.recentBlockhash` (x402 v2 only), if valid.
fn hinted_blockhash(r: &PaymentRequirements) -> Option<Hash> {
    let s = r.extra_str("recentBlockhash").filter(|s| !s.is_empty())?;
    Hash::from_str(s).ok()
}

/// Builds and partially signs the payment transaction for `r` and returns it as
/// base64. Deterministic given the RPC answers and `memo_nonce` (used only when
/// `extra.memo` is absent).
///
/// x402 v2 follows the TypeScript `ExactSvmScheme` (splits, ATA creation, the
/// `extra.recentBlockhash` hint); x402 v1 follows `ExactSvmSchemeV1` (one
/// transfer of `maxAmountRequired` to `payTo`, blockhash always from the RPC).
pub async fn build_payment_transaction<S, R>(
    signer: &S,
    rpc: &R,
    r: &PaymentRequirements,
    supported_versions: &[u8],
    memo_nonce: [u8; 16],
) -> Result<String, String>
where
    S: Signer + ?Sized,
    R: SvmRpc + ?Sized,
{
    let version = transaction_version(r, supported_versions)?;
    let v2 = r.x402_version != 1;

    let legs = if v2 {
        payment_legs(r)?
    } else {
        let owner = Address::from_str(&r.pay_to)
            .map_err(|_| format!("payTo {:?} is not a Solana address", r.pay_to))?;
        let amount = r
            .amount
            .to_u64()
            .ok_or_else(|| format!("amount {} does not fit in u64", r.amount))?;
        vec![PaymentLeg {
            owner,
            amount,
            ata_creation_required: false,
        }]
    };

    let mint = Address::from_str(&r.asset)
        .map_err(|_| format!("asset {:?} is not a Solana address", r.asset))?;
    let mint_info = rpc
        .mint_info(&r.network, &mint)
        .await
        .map_err(|e| format!("mint {mint}: {e}"))?;
    let token_program = mint_info.token_program;
    if token_program != TOKEN_PROGRAM && token_program != TOKEN_2022_PROGRAM {
        return Err("Asset was not created by a known token program".into());
    }

    let payer = signer.try_pubkey().map_err(|e| format!("signer: {e}"))?;
    let source = associated_token_address(&payer, &mint, &token_program);

    let fee_payer = match r.extra.get("feePayer").and_then(Value::as_str) {
        Some(s) if !s.is_empty() => {
            Address::from_str(s).map_err(|_| format!("feePayer {s:?} is not a Solana address"))?
        }
        _ => {
            return Err(
                "feePayer is required in paymentRequirements.extra for SVM transactions".into(),
            )
        }
    };
    if fee_payer == payer {
        return Err("the facilitator's feePayer is the payer's own address".into());
    }

    let mut creates = Vec::new();
    let mut transfers = Vec::with_capacity(legs.len());
    for leg in &legs {
        let destination = associated_token_address(&leg.owner, &mint, &token_program);
        if leg.ata_creation_required
            && !rpc
                .account_exists(&r.network, &destination)
                .await
                .unwrap_or(false)
        {
            creates.push(
                spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent(
                    &fee_payer,
                    &leg.owner,
                    &mint,
                    &token_program,
                ),
            );
        }
        // TransferChecked has the same layout in SPL Token and Token-2022; the
        // builder checks for the SPL Token id, so build there and retarget.
        let mut ix = spl_token_interface::instruction::transfer_checked(
            &TOKEN_PROGRAM,
            &source,
            &mint,
            &destination,
            &payer,
            &[],
            leg.amount,
            mint_info.decimals,
        )
        .map_err(|e| format!("TransferChecked: {e}"))?;
        ix.program_id = token_program;
        transfers.push(ix);
    }

    let compute_unit_limit = MAX_COMPUTE_UNITS.min(
        COMPUTE_UNIT_LIMIT
            + (legs.len() as u32 - 1) * SPLIT_TRANSFER_COMPUTE_UNITS
            + creates.len() as u32 * ATA_CREATION_COMPUTE_UNITS,
    );

    let blockhash = match (v2, hinted_blockhash(r)) {
        (true, Some(hash)) => hash,
        _ => rpc
            .latest_blockhash(&r.network)
            .await
            .map_err(|e| format!("latest blockhash: {e}"))?,
    };

    let memo = match r.extra_str("memo").filter(|m| !m.is_empty()) {
        Some(m) if m.len() > MAX_MEMO_BYTES => {
            return Err(format!("extra.memo exceeds maximum {MAX_MEMO_BYTES} bytes"));
        }
        Some(m) => m.as_bytes().to_vec(),
        None => crate::ledger::hex(&memo_nonce).into_bytes(),
    };

    let mut instructions = Vec::with_capacity(creates.len() + transfers.len() + 3);
    if version == 0 {
        instructions.push(
            solana_compute_budget_interface::ComputeBudgetInstruction::set_compute_unit_limit(
                compute_unit_limit,
            ),
        );
        instructions.push(
            solana_compute_budget_interface::ComputeBudgetInstruction::set_compute_unit_price(
                COMPUTE_UNIT_PRICE_MICROLAMPORTS,
            ),
        );
    }
    instructions.extend(creates);
    instructions.extend(transfers);
    instructions.push(spl_memo_interface::instruction::build_memo(
        &MEMO_PROGRAM,
        &memo,
        &[],
    ));

    let (header, account_keys, compiled) = compile_like_kit(&fee_payer, &instructions)?;
    let message = if version == 1 {
        let fee =
            (u64::from(compute_unit_limit) * COMPUTE_UNIT_PRICE_MICROLAMPORTS).div_ceil(1_000_000);
        let mut config = TransactionConfig::empty()
            .with_compute_unit_limit(compute_unit_limit)
            .with_loaded_accounts_data_size_limit(LOADED_ACCOUNTS_DATA_SIZE_LIMIT);
        if fee > 0 {
            config = config.with_priority_fee(fee);
        }
        VersionedMessage::V1(v1::Message::new(
            header,
            config,
            blockhash,
            account_keys,
            compiled,
        ))
    } else {
        VersionedMessage::V0(v0::Message {
            header,
            account_keys,
            recent_blockhash: blockhash,
            instructions: compiled,
            address_table_lookups: Vec::new(),
        })
    };

    let mut transaction = VersionedTransaction::new_unsigned(message);
    transaction
        .try_partial_sign(&[signer], blockhash)
        .map_err(|e| format!("signer: {e}"))?;
    let bytes = wincode::serialize(&transaction).map_err(|e| format!("serialize: {e}"))?;
    let limit = if version == 1 {
        V1_MAX_TRANSACTION_SIZE
    } else {
        V0_MAX_TRANSACTION_SIZE
    };
    if bytes.len() > limit {
        return Err(format!(
            "Transaction is {} bytes, over the {limit}-byte limit; reduce extra.splits or ATA creations",
            bytes.len()
        ));
    }
    Ok(STANDARD.encode(bytes))
}

/// `@solana/kit`'s address comparator: `Intl.Collator('en', { caseFirst: 'lower',
/// sensitivity: 'variant' })`. For base58 strings this is a case-insensitive
/// comparison, then the first case difference with lowercase first.
fn kit_address_cmp(a: &str, b: &str) -> Ordering {
    let primary = a
        .bytes()
        .map(|c| c.to_ascii_lowercase())
        .cmp(b.bytes().map(|c| c.to_ascii_lowercase()));
    if primary != Ordering::Equal {
        return primary;
    }
    for (x, y) in a.bytes().zip(b.bytes()) {
        if x != y {
            return if x.is_ascii_lowercase() {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
    }
    Ordering::Equal
}

#[derive(Clone, Copy)]
struct Role {
    signer: bool,
    writable: bool,
}

/// Compiles instructions the way `@solana/kit` does: the fee payer first, then
/// writable signers, read-only signers, writable and read-only non-signers, each
/// group ordered by kit's address comparator.
fn compile_like_kit(
    fee_payer: &Address,
    instructions: &[Instruction],
) -> Result<(MessageHeader, Vec<Address>, Vec<CompiledInstruction>), String> {
    let mut roles: HashMap<Address, Role> = HashMap::new();
    let mut programs: HashSet<Address> = HashSet::new();
    let mut order: Vec<Address> = Vec::new();
    for ix in instructions {
        if ix.program_id == *fee_payer {
            return Err("the fee payer cannot be an invoked program".into());
        }
        programs.insert(ix.program_id);
        match roles.get(&ix.program_id) {
            Some(role) if role.writable => {
                return Err("an invoked program cannot be writable".into())
            }
            Some(_) => {}
            None => {
                roles.insert(
                    ix.program_id,
                    Role {
                        signer: false,
                        writable: false,
                    },
                );
                order.push(ix.program_id);
            }
        }
        for AccountMeta {
            pubkey,
            is_signer,
            is_writable,
        } in &ix.accounts
        {
            if pubkey == fee_payer {
                continue;
            }
            if programs.contains(pubkey) && *is_writable {
                return Err("an invoked program cannot be writable".into());
            }
            let role = roles.entry(*pubkey).or_insert_with(|| {
                order.push(*pubkey);
                Role {
                    signer: false,
                    writable: false,
                }
            });
            role.signer |= *is_signer;
            role.writable |= *is_writable;
        }
    }

    let texts: HashMap<Address, String> = order.iter().map(|a| (*a, a.to_string())).collect();
    order.sort_by(|a, b| {
        let (ra, rb) = (roles[a], roles[b]);
        rb.signer
            .cmp(&ra.signer)
            .then(rb.writable.cmp(&ra.writable))
            .then_with(|| kit_address_cmp(&texts[a], &texts[b]))
    });
    let mut keys = Vec::with_capacity(order.len() + 1);
    keys.push(*fee_payer);
    keys.extend(order.iter().copied());
    if keys.len() > 64 {
        return Err(format!("too many accounts ({})", keys.len()));
    }

    let role_of = |a: &Address| {
        if a == fee_payer {
            Role {
                signer: true,
                writable: true,
            }
        } else {
            roles[a]
        }
    };
    let header = MessageHeader {
        num_required_signatures: keys.iter().filter(|k| role_of(k).signer).count() as u8,
        num_readonly_signed_accounts: keys
            .iter()
            .filter(|k| {
                let r = role_of(k);
                r.signer && !r.writable
            })
            .count() as u8,
        num_readonly_unsigned_accounts: keys
            .iter()
            .filter(|k| {
                let r = role_of(k);
                !r.signer && !r.writable
            })
            .count() as u8,
    };
    let index: HashMap<Address, u8> = keys
        .iter()
        .enumerate()
        .map(|(i, k)| (*k, i as u8))
        .collect();
    let compiled = instructions
        .iter()
        .map(|ix| CompiledInstruction {
            program_id_index: index[&ix.program_id],
            accounts: ix.accounts.iter().map(|m| index[&m.pubkey]).collect(),
            data: ix.data.clone(),
        })
        .collect();
    Ok((header, keys, compiled))
}

#[cfg(feature = "solana-rpc")]
pub use http_rpc::HttpSvmRpc;

#[cfg(feature = "solana-rpc")]
mod http_rpc {
    use super::*;

    /// Public endpoints the official SDK uses by default.
    const ENDPOINTS: [(&str, &str); 3] = [
        (
            network::SOLANA_MAINNET,
            "https://api.mainnet-beta.solana.com",
        ),
        (network::SOLANA_DEVNET, "https://api.devnet.solana.com"),
        (
            "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z",
            "https://api.testnet.solana.com",
        ),
    ];

    /// A minimal Solana JSON-RPC client over reqwest (feature `solana-rpc`):
    /// `getLatestBlockhash` and `getAccountInfo`, one endpoint per network.
    ///
    /// Defaults to the public endpoints for mainnet, devnet and testnet; set your
    /// own with [`endpoint`](Self::endpoint). TLS comes from the reqwest features
    /// your application enables.
    #[derive(Debug, Clone)]
    pub struct HttpSvmRpc {
        client: reqwest::Client,
        endpoints: HashMap<String, String>,
    }

    impl Default for HttpSvmRpc {
        fn default() -> Self {
            Self::new()
        }
    }

    impl HttpSvmRpc {
        /// The public endpoints, with a default reqwest client.
        pub fn new() -> Self {
            Self::with_client(reqwest::Client::new())
        }

        /// The public endpoints, with your reqwest client.
        pub fn with_client(client: reqwest::Client) -> Self {
            HttpSvmRpc {
                client,
                endpoints: ENDPOINTS
                    .iter()
                    .map(|(n, u)| ((*n).to_owned(), (*u).to_owned()))
                    .collect(),
            }
        }

        /// Uses `url` for `network` (a CAIP-2 id).
        pub fn endpoint(mut self, network: &str, url: &str) -> Self {
            self.endpoints.insert(network.to_owned(), url.to_owned());
            self
        }

        async fn call(
            &self,
            network: &str,
            method: &str,
            params: Value,
        ) -> Result<Value, BoxError> {
            let url = self
                .endpoints
                .get(network)
                .ok_or_else(|| format!("no RPC endpoint for {network}"))?;
            let body =
                serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
            let response = self
                .client
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(serde_json::to_vec(&body)?)
                .send()
                .await?
                .error_for_status()?;
            let mut reply: Value = serde_json::from_slice(&response.bytes().await?)?;
            if let Some(error) = reply.get("error") {
                return Err(format!("{method}: {error}").into());
            }
            Ok(reply["result"].take())
        }
    }

    impl SvmRpc for HttpSvmRpc {
        fn latest_blockhash<'a>(
            &'a self,
            network: &'a str,
        ) -> BoxFuture<'a, Result<Hash, BoxError>> {
            Box::pin(async move {
                let result = self
                    .call(network, "getLatestBlockhash", serde_json::json!([]))
                    .await?;
                let text = result["value"]["blockhash"]
                    .as_str()
                    .ok_or("getLatestBlockhash: no blockhash")?;
                Ok(Hash::from_str(text).map_err(|e| format!("getLatestBlockhash: {e}"))?)
            })
        }

        fn mint_info<'a>(
            &'a self,
            network: &'a str,
            mint: &'a Address,
        ) -> BoxFuture<'a, Result<MintInfo, BoxError>> {
            Box::pin(async move {
                let result = self
                    .call(
                        network,
                        "getAccountInfo",
                        serde_json::json!([mint.to_string(), {"encoding": "base64"}]),
                    )
                    .await?;
                let value = &result["value"];
                if value.is_null() {
                    return Err(format!("mint {mint} not found").into());
                }
                let owner = value["owner"].as_str().ok_or("getAccountInfo: no owner")?;
                let token_program = Address::from_str(owner).map_err(|e| format!("owner: {e}"))?;
                let data = value["data"][0].as_str().ok_or("getAccountInfo: no data")?;
                let data = STANDARD.decode(data)?;
                // SPL mint layout: mint_authority (36), supply (8), decimals (1), ...
                let decimals = *data.get(44).ok_or("mint account too short")?;
                Ok(MintInfo {
                    token_program,
                    decimals,
                })
            })
        }

        fn account_exists<'a>(
            &'a self,
            network: &'a str,
            account: &'a Address,
        ) -> BoxFuture<'a, Result<bool, BoxError>> {
            Box::pin(async move {
                let result = self
                    .call(
                        network,
                        "getAccountInfo",
                        serde_json::json!([account.to_string(), {"encoding": "base64"}]),
                    )
                    .await?;
                Ok(!result["value"].is_null())
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kit_comparator_samples() {
        // Cross-checked against Intl.Collator('en', {caseFirst:'lower', sensitivity:'variant'}).
        assert_eq!(kit_address_cmp("a", "B"), Ordering::Less);
        assert_eq!(kit_address_cmp("B", "c"), Ordering::Less);
        assert_eq!(kit_address_cmp("ab", "aB"), Ordering::Less);
        assert_eq!(kit_address_cmp("9z", "A1"), Ordering::Less);
        assert_eq!(kit_address_cmp("abc", "ab"), Ordering::Greater);
        assert_eq!(
            kit_address_cmp(
                "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
                "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
            ),
            Ordering::Greater
        );
    }

    #[test]
    fn versions() {
        let mut r = PaymentRequirements::from_entry(
            &serde_json::json!({"scheme":"exact","network":"solana:x","amount":"1","asset":"a","payTo":"b","maxTimeoutSeconds":60}),
            2,
        )
        .unwrap();
        assert_eq!(transaction_version(&r, &[0, 1]), Ok(0));
        r.extra
            .insert("transactionVersions".into(), serde_json::json!([0, 1]));
        assert_eq!(transaction_version(&r, &[0, 1]), Ok(1));
        assert_eq!(transaction_version(&r, &[0]), Ok(0));
        r.extra
            .insert("transactionVersions".into(), serde_json::json!([1]));
        assert!(transaction_version(&r, &[0]).is_err());
        r.extra
            .insert("transactionVersions".into(), serde_json::json!(["1"]));
        assert!(transaction_version(&r, &[0, 1]).is_err());
        r.extra.insert(
            "transactionVersions".into(),
            serde_json::json!([0, "legacy"]),
        );
        assert!(transaction_version(&r, &[0, 1]).is_err());
    }
}
