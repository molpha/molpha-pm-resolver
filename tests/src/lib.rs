//! LiteSVM harness: the resolver, the pm-AMM and Metaplex programs dumped from devnet, and the
//! Molpha Registry v5 account dumped from devnet (program MoLFzbM…).

// Test harness: LiteSVM returns its own large `TransactionResult`, and pm-AMM swap needs 9 accounts.
#![allow(clippy::result_large_err, clippy::too_many_arguments)]

use std::path::PathBuf;

use anchor_lang::prelude::{Clock, Pubkey};
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::{
    system_program, AccountDeserialize, AnchorDeserialize, InstructionData, ToAccountMetas,
};
use base64::Engine;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata, TransactionResult};
use litesvm::LiteSVM;
use solana_account::Account;
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;

use molpha_resolver::{
    constants::MPL_TOKEN_METADATA_ID,
    instructions::{BeginBindingArgs, CreateMarketArgs, InitBindingArgs},
    pm_amm,
    state::{Binding, OutcomeSide, RuleOp, ValueKind},
};
use molpha_verifier::{Attestation, CoalitionKey};

pub const SOL: u64 = 1_000_000_000;
/// Default fallback key of test bindings (required on-chain); tests that use it set their own.
pub const FALLBACK_KEY: Pubkey =
    Pubkey::from_str_const("FaLLback11111111111111111111111111111111111");
pub const TOKEN_PROGRAM_ID: Pubkey =
    Pubkey::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA_PROGRAM_ID: Pubkey =
    Pubkey::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const MOLPHA_PROGRAM_ID: Pubkey = molpha_verifier::solana::PROGRAM_ID;
/// pm-AMM's fee recipient for the protocol half of swap fees.
pub const PROTOCOL_DAO: Pubkey =
    Pubkey::from_str_const("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

pub fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../fixtures")
        .join(name)
}

pub fn read_fixture(name: &str) -> Vec<u8> {
    std::fs::read(fixture(name)).unwrap_or_else(|e| {
        panic!("cannot read fixture {name}: {e}\nRun scripts/fetch-fixtures.sh and `anchor build --arch v3` first")
    })
}

/// The real devnet ECB EUR/USD round submitted on 2026-11-30 (tx 4d367mj3…): attestation plus
/// the coalition key the submitter computed.
pub fn ecb_attestation() -> (Attestation, CoalitionKey) {
    let ix = read_fixture("ecb_eurusd_submit_ix.bin");
    let mut rest = &ix[8..];
    let att = Attestation::deserialize(&mut rest).unwrap();
    let raw_value: Option<Vec<u8>> = AnchorDeserialize::deserialize(&mut rest).unwrap();
    assert!(raw_value.is_none());
    let ck = CoalitionKey::deserialize(&mut rest).unwrap();
    assert!(rest.is_empty());
    (att, ck)
}

/// Canonical bytes of the ECB EUR/USD source (`keccak256` = the attestation's source id).
pub fn ecb_preimage() -> Vec<u8> {
    read_fixture("ecb_eurusd_source.json")
}

pub fn keccak(bytes: &[u8]) -> [u8; 32] {
    solana_keccak_hasher::hashv(&[bytes]).to_bytes()
}

/// int256 word for an integer already scaled by the source's decimals.
pub fn int256(v: i128) -> [u8; 32] {
    let mut w = if v < 0 { [0xff; 32] } else { [0; 32] };
    w[16..].copy_from_slice(&v.to_be_bytes());
    w
}

pub struct Pdas {
    pub market: Pubkey,
    pub binding: Pubkey,
    pub auth: Pubkey,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub vault: Pubkey,
    pub yes_metadata: Pubkey,
    pub no_metadata: Pubkey,
}

pub fn pdas(market_id: u64) -> Pdas {
    let pm = pm_amm::ID;
    let market = Pubkey::find_program_address(&[b"market", &market_id.to_le_bytes()], &pm).0;
    let yes_mint = Pubkey::find_program_address(&[b"yes_mint", market.as_ref()], &pm).0;
    let no_mint = Pubkey::find_program_address(&[b"no_mint", market.as_ref()], &pm).0;
    let metadata = |mint: &Pubkey| {
        Pubkey::find_program_address(
            &[b"metadata", MPL_TOKEN_METADATA_ID.as_ref(), mint.as_ref()],
            &MPL_TOKEN_METADATA_ID,
        )
        .0
    };
    Pdas {
        market,
        binding: Pubkey::find_program_address(&[b"binding", market.as_ref()], &molpha_resolver::ID)
            .0,
        auth: Pubkey::find_program_address(&[b"auth", market.as_ref()], &molpha_resolver::ID).0,
        yes_metadata: metadata(&yes_mint),
        no_metadata: metadata(&no_mint),
        vault: Pubkey::find_program_address(&[b"vault", market.as_ref()], &pm).0,
        yes_mint,
        no_mint,
    }
}

pub fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()],
        &ATA_PROGRAM_ID,
    )
    .0
}

pub struct Env {
    pub svm: LiteSVM,
    pub payer: Keypair,
    pub registry: Pubkey,
    pub collateral_mint: Pubkey,
    pub mint_authority: Keypair,
}

impl Env {
    pub fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(
            molpha_resolver::ID,
            fixture("../target/deploy/molpha_resolver.so"),
        )
        .expect("build the program first: `anchor build --arch v3`");
        svm.add_program_from_file(pm_amm::ID, fixture("pm_amm.so"))
            .unwrap();
        svm.add_program_from_file(MPL_TOKEN_METADATA_ID, fixture("mpl_token_metadata.so"))
            .unwrap();

        let registry = load_account_fixture(&mut svm, "molpha_registry_v5.json");

        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 100 * SOL).unwrap();
        let mint_authority = Keypair::new();
        let collateral_mint = Pubkey::new_unique();
        svm.set_account(collateral_mint, mint_account(&mint_authority.pubkey(), 6))
            .unwrap();

        let mut env = Self {
            svm,
            payer,
            registry,
            collateral_mint,
            mint_authority,
        };
        env.set_time(1_700_000_000);
        env
    }

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn set_time(&mut self, unix: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp = unix;
        clock.slot += 1;
        self.svm.set_sysvar(&clock);
    }

    pub fn funded(&mut self, sol: u64) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), sol * SOL).unwrap();
        k
    }

    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionResult {
        let mut all = vec![set_cu_limit(1_400_000)];
        all.extend_from_slice(ixs);
        self.send_raw(&all, signers)
    }

    /// Sends one v1 transaction; returns the result and its wire size.
    pub fn send_v1(
        &mut self,
        ixs: &[Instruction],
        signers: &[&Keypair],
        cu_limit: u32,
    ) -> (TransactionResult, usize) {
        let (tx, size) = v1_transaction(ixs, signers, self.svm.latest_blockhash(), cu_limit);
        let r = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        (r, size)
    }

    pub fn send_raw(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionResult {
        let payer = signers[0].pubkey();
        let msg = Message::new(ixs, Some(&payer));
        let tx = Transaction::new(signers, msg, self.svm.latest_blockhash());
        let r = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        r
    }

    #[track_caller]
    pub fn ok(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionMetadata {
        match self.send(ixs, signers) {
            Ok(m) => m,
            Err(f) => panic!(
                "transaction failed: {:?}\n{}",
                f.err,
                f.meta.logs.join("\n")
            ),
        }
    }

    pub fn account(&self, key: &Pubkey) -> Option<Account> {
        self.svm.get_account(key)
    }

    pub fn lamports(&self, key: &Pubkey) -> u64 {
        self.account(key).map(|a| a.lamports).unwrap_or(0)
    }

    pub fn binding(&self, key: &Pubkey) -> Binding {
        Binding::try_deserialize(&mut &self.account(key).unwrap().data[..]).unwrap()
    }

    pub fn market(&self, key: &Pubkey) -> pm_amm::accounts::Market {
        pm_amm::accounts::Market::try_deserialize(&mut &self.account(key).unwrap().data[..])
            .unwrap()
    }

    pub fn token_amount(&self, key: &Pubkey) -> u64 {
        let d = self.account(key).unwrap().data;
        u64::from_le_bytes(d[64..72].try_into().unwrap())
    }

    /// Token account at `key` (any address), already initialized with `amount`.
    pub fn put_token_account(&mut self, key: Pubkey, owner: &Pubkey, mint: &Pubkey, amount: u64) {
        self.svm
            .set_account(key, token_account(owner, mint, amount))
            .unwrap();
    }
}

impl Default for Env {
    fn default() -> Self {
        Self::new()
    }
}

/// `solana account --output json` dump → account at its original address.
pub fn load_account_fixture(svm: &mut LiteSVM, name: &str) -> Pubkey {
    let v: serde_json::Value = serde_json::from_slice(&read_fixture(name)).unwrap();
    let key: Pubkey = v["pubkey"].as_str().unwrap().parse().unwrap();
    let a = &v["account"];
    let data = base64::engine::general_purpose::STANDARD
        .decode(a["data"][0].as_str().unwrap())
        .unwrap();
    svm.set_account(
        key,
        Account {
            lamports: a["lamports"].as_u64().unwrap(),
            data,
            owner: a["owner"].as_str().unwrap().parse().unwrap(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
    key
}

pub fn mint_account(authority: &Pubkey, decimals: u8) -> Account {
    let mut d = vec![0u8; 82];
    d[0..4].copy_from_slice(&1u32.to_le_bytes());
    d[4..36].copy_from_slice(authority.as_ref());
    d[44] = decimals;
    d[45] = 1;
    Account {
        lamports: SOL,
        data: d,
        owner: TOKEN_PROGRAM_ID,
        executable: false,
        rent_epoch: 0,
    }
}

pub fn token_account(owner: &Pubkey, mint: &Pubkey, amount: u64) -> Account {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1; // AccountState::Initialized
    Account {
        lamports: SOL / 100,
        data: d,
        owner: TOKEN_PROGRAM_ID,
        executable: false,
        rent_epoch: 0,
    }
}

pub fn set_cu_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction {
        program_id: Pubkey::from_str_const("ComputeBudget111111111111111111111111111111"),
        accounts: vec![],
        data,
    }
}

/// Anchor custom error code of `TransactionError::InstructionError(_, Custom(code))`.
pub fn custom_code(f: &FailedTransactionMetadata) -> Option<u32> {
    match &f.err {
        TransactionError::InstructionError(_, InstructionError::Custom(c)) => Some(*c),
        _ => None,
    }
}

#[track_caller]
pub fn expect_resolver_err(r: TransactionResult, err: molpha_resolver::errors::ResolverError) {
    let want = anchor_lang::error::ERROR_CODE_OFFSET + err as u32;
    match r {
        Ok(_) => panic!("expected error {want}, transaction succeeded"),
        Err(f) => assert_eq!(
            custom_code(&f),
            Some(want),
            "wrong error: {:?}\n{}",
            f.err,
            f.meta.logs.join("\n")
        ),
    }
}

/// Anchor framework error (`anchor_lang::error::ErrorCode`), e.g. a failed `has_one`.
#[track_caller]
pub fn expect_anchor_err(r: TransactionResult, err: anchor_lang::error::ErrorCode) {
    let want = err as u32;
    match r {
        Ok(_) => panic!("expected anchor error {want}, transaction succeeded"),
        Err(f) => assert_eq!(
            custom_code(&f),
            Some(want),
            "wrong error: {:?}\n{}",
            f.err,
            f.meta.logs.join("\n")
        ),
    }
}

/// Largest loaded-accounts data size a transaction may request (64 MiB).
pub const MAX_LOADED_ACCOUNTS_DATA: u32 = 64 * 1024 * 1024;

/// Compiles `ixs` into one v1 transaction (SIMD-0385: up to 4096 bytes, budgets in the message
/// config instead of ComputeBudget instructions) and returns it with its wire size.
///
/// In v1 an unset compute-unit or loaded-data limit means **0**, not a default, so both are set.
pub fn v1_transaction(
    ixs: &[Instruction],
    signers: &[&Keypair],
    blockhash: solana_message::Hash,
    cu_limit: u32,
) -> (solana_transaction::versioned::VersionedTransaction, usize) {
    use solana_message::{v1, VersionedMessage};
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(cu_limit)
        .with_loaded_accounts_data_size_limit(MAX_LOADED_ACCOUNTS_DATA);
    let msg = v1::Message::try_compile_with_config(&signers[0].pubkey(), ixs, blockhash, config)
        .expect("compile v1 message");
    // v1 writes signatures as a fixed array sized by the header (no length prefix).
    let size = msg.serialize().len() + 64 * msg.header.num_required_signatures as usize;
    let tx = solana_transaction::versioned::VersionedTransaction::try_new(
        VersionedMessage::V1(msg),
        signers,
    )
    .expect("sign v1 transaction");
    (tx, size)
}

// ---------- instruction builders ----------

pub fn ix_init_binding(creator: &Pubkey, market_id: u64, args: InitBindingArgs) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: molpha_resolver::ID,
        accounts: molpha_resolver::accounts::InitBinding {
            creator: *creator,
            market: p.market,
            binding: p.binding,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: molpha_resolver::instruction::InitBinding { args }.data(),
    }
}

pub fn ix_create_market(
    creator: &Pubkey,
    market_id: u64,
    collateral_mint: &Pubkey,
    args: CreateMarketArgs,
) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: molpha_resolver::ID,
        accounts: molpha_resolver::accounts::CreateMarket {
            creator: *creator,
            binding: p.binding,
            auth: p.auth,
            market: p.market,
            collateral_mint: *collateral_mint,
            yes_mint: p.yes_mint,
            no_mint: p.no_mint,
            vault: p.vault,
            yes_metadata: p.yes_metadata,
            no_metadata: p.no_metadata,
            auth_fee_account: ata(&p.auth, collateral_mint),
            token_metadata_program: MPL_TOKEN_METADATA_ID,
            pm_amm_program: pm_amm::ID,
            token_program: TOKEN_PROGRAM_ID,
            associated_token_program: ATA_PROGRAM_ID,
            system_program: system_program::ID,
            rent: Pubkey::from_str_const("SysvarRent111111111111111111111111111111111"),
        }
        .to_account_metas(None),
        data: molpha_resolver::instruction::CreateMarket { args }.data(),
    }
}

pub fn ix_resolve(
    cranker: &Pubkey,
    market_id: u64,
    registry: &Pubkey,
    attestation: Attestation,
    coalition_key: CoalitionKey,
) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: molpha_resolver::ID,
        accounts: molpha_resolver::accounts::Resolve {
            cranker: *cranker,
            binding: p.binding,
            auth: p.auth,
            market: p.market,
            registry: *registry,
            pm_amm_program: pm_amm::ID,
        }
        .to_account_metas(None),
        data: molpha_resolver::instruction::Resolve {
            attestation,
            coalition_key,
        }
        .data(),
    }
}

pub fn ix_fallback_resolve(resolver: &Pubkey, market_id: u64, side: OutcomeSide) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: molpha_resolver::ID,
        accounts: molpha_resolver::accounts::FallbackResolve {
            resolver: *resolver,
            binding: p.binding,
            auth: p.auth,
            market: p.market,
            pm_amm_program: pm_amm::ID,
        }
        .to_account_metas(None),
        data: molpha_resolver::instruction::FallbackResolve { side }.data(),
    }
}

pub fn ix_claim_creator_fees(
    caller: &Pubkey,
    market_id: u64,
    mint: &Pubkey,
    creator_token: &Pubkey,
) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: molpha_resolver::ID,
        accounts: molpha_resolver::accounts::ClaimCreatorFees {
            caller: *caller,
            binding: p.binding,
            auth: p.auth,
            auth_fee_account: ata(&p.auth, mint),
            creator_token_account: *creator_token,
            token_program: TOKEN_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: molpha_resolver::instruction::ClaimCreatorFees {}.data(),
    }
}

/// `begin_binding`: `args.source_preimage` is the first chunk of a `preimage_len`-byte preimage.
pub fn ix_begin_binding(
    creator: &Pubkey,
    market_id: u64,
    preimage_len: u16,
    args: InitBindingArgs,
) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: molpha_resolver::ID,
        accounts: molpha_resolver::accounts::BeginBinding {
            creator: *creator,
            market: p.market,
            binding: p.binding,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: molpha_resolver::instruction::BeginBinding {
            args: BeginBindingArgs {
                preimage_len,
                binding: args,
            },
        }
        .data(),
    }
}

pub fn ix_append_preimage(creator: &Pubkey, market_id: u64, chunk: Vec<u8>) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: molpha_resolver::ID,
        accounts: molpha_resolver::accounts::AppendPreimage {
            creator: *creator,
            binding: p.binding,
        }
        .to_account_metas(None),
        data: molpha_resolver::instruction::AppendPreimage { chunk }.data(),
    }
}

pub fn ix_migrate_binding(payer: &Pubkey, binding: &Pubkey) -> Instruction {
    Instruction {
        program_id: molpha_resolver::ID,
        accounts: molpha_resolver::accounts::MigrateBinding {
            payer: *payer,
            binding: *binding,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: molpha_resolver::instruction::MigrateBinding {}.data(),
    }
}

pub fn ix_close_binding(creator: &Pubkey, market_id: u64) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: molpha_resolver::ID,
        accounts: molpha_resolver::accounts::CloseBinding {
            creator: *creator,
            binding: p.binding,
        }
        .to_account_metas(None),
        data: molpha_resolver::instruction::CloseBinding {}.data(),
    }
}

/// pm-AMM `initialize_market` called directly, with `authority` as the market authority: what a
/// third party can do with any market id it learns.
pub fn ix_pm_initialize_market(
    authority: &Pubkey,
    market_id: u64,
    mint: &Pubkey,
    end_ts: i64,
) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: pm_amm::ID,
        accounts: pm_amm::client::accounts::InitializeMarket {
            authority: *authority,
            market: p.market,
            collateral_mint: *mint,
            yes_mint: p.yes_mint,
            no_mint: p.no_mint,
            vault: p.vault,
            yes_metadata: p.yes_metadata,
            no_metadata: p.no_metadata,
            token_metadata_program: MPL_TOKEN_METADATA_ID,
            system_program: system_program::ID,
            token_program: TOKEN_PROGRAM_ID,
            rent: Pubkey::from_str_const("SysvarRent111111111111111111111111111111111"),
        }
        .to_account_metas(None),
        data: pm_amm::client::args::InitializeMarket {
            market_id,
            end_ts,
            name: "squatted".to_string(),
            initial_price_bps: 5000,
        }
        .data(),
    }
}

pub fn ix_pm_initialize_group(
    authority: &Pubkey,
    group_id: u64,
    end_ts: i64,
    leg_count: u8,
) -> Instruction {
    let group = Pubkey::find_program_address(&[b"group", &group_id.to_le_bytes()], &pm_amm::ID).0;
    Instruction {
        program_id: pm_amm::ID,
        accounts: pm_amm::client::accounts::InitializeGroupMarket {
            authority: *authority,
            group_market: group,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: pm_amm::client::args::InitializeGroupMarket {
            group_id,
            end_ts,
            name: "group".into(),
            leg_count,
        }
        .data(),
    }
}

pub fn ix_pm_attach_leg(
    authority: &Pubkey,
    group: &Pubkey,
    market: &Pubkey,
    leg_index: u8,
) -> Instruction {
    Instruction {
        program_id: pm_amm::ID,
        accounts: pm_amm::client::accounts::AttachLegToGroup {
            authority: *authority,
            group_market: *group,
            market: *market,
        }
        .to_account_metas(None),
        data: pm_amm::client::args::AttachLegToGroup { leg_index }.data(),
    }
}

/// pm-AMM `deposit_liquidity`, built from the pm-AMM IDL.
pub fn ix_pm_deposit(
    signer: &Pubkey,
    market_id: u64,
    mint: &Pubkey,
    user_collateral: &Pubkey,
    amount: u64,
) -> Instruction {
    let p = pdas(market_id);
    let lp =
        Pubkey::find_program_address(&[b"lp", p.market.as_ref(), signer.as_ref()], &pm_amm::ID).0;
    Instruction {
        program_id: pm_amm::ID,
        accounts: pm_amm::client::accounts::DepositLiquidity {
            signer: *signer,
            market: p.market,
            collateral_mint: *mint,
            vault: p.vault,
            user_collateral: *user_collateral,
            lp_position: lp,
            system_program: system_program::ID,
            token_program: TOKEN_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: pm_amm::client::args::DepositLiquidity { amount }.data(),
    }
}

/// pm-AMM `swap` USDC → YES.
pub fn ix_pm_buy_yes(
    signer: &Pubkey,
    market_id: u64,
    mint: &Pubkey,
    user_collateral: &Pubkey,
    user_yes: &Pubkey,
    user_no: &Pubkey,
    dao_usdc: &Pubkey,
    creator_usdc: &Pubkey,
    amount_in: u64,
) -> Instruction {
    let p = pdas(market_id);
    Instruction {
        program_id: pm_amm::ID,
        accounts: pm_amm::client::accounts::Swap {
            signer: *signer,
            market: p.market,
            collateral_mint: *mint,
            yes_mint: p.yes_mint,
            no_mint: p.no_mint,
            vault: p.vault,
            user_collateral: *user_collateral,
            user_yes: *user_yes,
            user_no: *user_no,
            dao_usdc: *dao_usdc,
            creator_usdc: Some(*creator_usdc),
            token_program: TOKEN_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: pm_amm::client::args::Swap {
            direction: pm_amm::types::SwapDirection::UsdcToYes,
            amount_in,
            min_output: 0,
        }
        .data(),
    }
}

pub fn meta(key: Pubkey, writable: bool) -> AccountMeta {
    if writable {
        AccountMeta::new(key, false)
    } else {
        AccountMeta::new_readonly(key, false)
    }
}

/// Default binding for a market against the ECB source: `value > threshold` → YES.
pub fn ecb_binding_args(market_id: u64, now: i64, threshold: [u8; 32]) -> InitBindingArgs {
    let preimage = ecb_preimage();
    let end_ts = now + 400;
    InitBindingArgs {
        market_id,
        end_ts,
        source_id: keccak(&preimage),
        source_preimage: preimage,
        value_kind: ValueKind::Int256,
        rule_op: RuleOp::Gt,
        rule_threshold: threshold,
        min_signatures: 3,
        observe_after: end_ts + 60,
        observe_before: 0,
        fallback_resolver: FALLBACK_KEY,
        fallback_after: end_ts + 60 + 86_400,
        void_values: vec![],
    }
}

pub fn create_args() -> CreateMarketArgs {
    CreateMarketArgs {
        name: "EUR/USD above 1.0000?".into(),
        initial_price_bps: 5_000,
        rent_budget: SOL / 10,
    }
}

// ---------- live gateway rounds (S3) ----------

fn hex32(s: &str) -> [u8; 32] {
    let s = s.trim_start_matches("0x");
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
    }
    out
}

fn hex20(s: &str) -> [u8; 20] {
    let s = s.trim_start_matches("0x");
    let mut out = [0u8; 20];
    for i in 0..20 {
        out[i] = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
    }
    out
}

/// Attestation as the gateway returns it (`data.attestation`, hex strings).
pub fn attestation_from_gateway(v: &serde_json::Value) -> Attestation {
    let p = &v["payload"];
    let s = &v["signature"];
    Attestation {
        payload: molpha_verifier::AttestationPayload {
            value: hex32(p["value"].as_str().unwrap()),
            source_id: hex32(p["sourceId"].as_str().unwrap()),
            registry_version: p["registryVersion"].as_u64().unwrap() as u32,
            signatures_required: p["signaturesRequired"].as_u64().unwrap() as u8,
            timestamp: p["timestamp"].as_u64().unwrap(),
        },
        signature: molpha_verifier::SchnorrSignature {
            agg_sig_s: hex32(s["signature"].as_str().unwrap()),
            commitment: hex20(s["commitment"].as_str().unwrap()),
            signers_bitmap: hex32(s["signersBitmap"].as_str().unwrap()),
        },
    }
}

/// The coalition-key hint a cranker computes: the sum of the signing node keys, read from the
/// registry account the attestation names (node slot `i` = bit `i` of the big-endian bitmap).
pub fn coalition_key_from_registry(registry_data: &[u8], att: &Attestation) -> CoalitionKey {
    let node_count = registry_data[28] as usize;
    let bm = &att.signature.signers_bitmap;
    let mut signers = Vec::new();
    for i in 0..node_count {
        if bm[31 - i / 8] >> (i % 8) & 1 == 1 {
            let off = molpha_verifier::solana::REGISTRY_NODES_OFFSET + 96 * i;
            let x: [u8; 32] = registry_data[off + 32..off + 64].try_into().unwrap();
            let y: [u8; 32] = registry_data[off + 64..off + 96].try_into().unwrap();
            signers.push((x, y));
        }
    }
    molpha_verifier::coalition_key(&signers).unwrap()
}

pub struct GatewayRounds {
    pub candle_start_secs: i64,
    pub canonical: Vec<u8>,
    pub rounds: Vec<Attestation>,
}

/// Three x402 rounds of one closed Hyperliquid SOL 1m candle on gateway.molpha.io (2026-12-02).
pub fn hl_rounds() -> GatewayRounds {
    let v: serde_json::Value =
        serde_json::from_slice(&read_fixture("hl_sol_1m_rounds.json")).unwrap();
    GatewayRounds {
        candle_start_secs: (v["candleStartMs"].as_i64().unwrap()) / 1000,
        canonical: v["canonical"].as_str().unwrap().as_bytes().to_vec(),
        rounds: v["rounds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| attestation_from_gateway(&r["attestation"]))
            .collect(),
    }
}

pub fn unhex(s: &str) -> Vec<u8> {
    let s = s.trim_start_matches("0x");
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
        .collect()
}

/// `fixtures/keeper_resolve_ix.json`: the `resolve` instruction the TS keeper builds
/// (`keeper/src/golden.ts`), with its cranker placeholder replaced by `cranker`.
pub fn keeper_resolve_ix(cranker: &Pubkey) -> (u64, Instruction) {
    let v: serde_json::Value =
        serde_json::from_slice(&read_fixture("keeper_resolve_ix.json")).unwrap();
    let mut accounts: Vec<AccountMeta> = v["keys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| AccountMeta {
            pubkey: Pubkey::from_str_const(k["pubkey"].as_str().unwrap()),
            is_signer: k["isSigner"].as_bool().unwrap(),
            is_writable: k["isWritable"].as_bool().unwrap(),
        })
        .collect();
    assert!(accounts[0].is_signer, "slot 0 is the cranker");
    accounts[0].pubkey = *cranker;
    let ix = Instruction {
        program_id: Pubkey::from_str_const(v["programId"].as_str().unwrap()),
        accounts,
        data: unhex(v["data"].as_str().unwrap()),
    };
    (v["marketId"].as_u64().unwrap(), ix)
}

/// `fixtures/keeper_create_v1.json`: `init_binding` + `create_market` as the TS client builds them
/// (`keeper/src/market.ts` via `golden.ts`), with its creator placeholder replaced by `creator`.
/// Returns the market id, the collateral mint the fixture names, the instructions and the v1 size
/// `@solana/kit` computed.
pub fn keeper_create_v1(creator: &Pubkey) -> (u64, Pubkey, Vec<Instruction>, usize) {
    let v: serde_json::Value =
        serde_json::from_slice(&read_fixture("keeper_create_v1.json")).unwrap();
    let placeholder = Pubkey::from_str_const(v["creator"].as_str().unwrap());
    let ixs = v["instructions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|ix| Instruction {
            program_id: Pubkey::from_str_const(ix["programId"].as_str().unwrap()),
            accounts: ix["keys"]
                .as_array()
                .unwrap()
                .iter()
                .map(|k| {
                    let key = Pubkey::from_str_const(k["pubkey"].as_str().unwrap());
                    AccountMeta {
                        pubkey: if key == placeholder { *creator } else { key },
                        is_signer: k["isSigner"].as_bool().unwrap(),
                        is_writable: k["isWritable"].as_bool().unwrap(),
                    }
                })
                .collect(),
            data: unhex(ix["data"].as_str().unwrap()),
        })
        .collect();
    (
        v["marketId"].as_u64().unwrap(),
        Pubkey::from_str_const(v["collateralMint"].as_str().unwrap()),
        ixs,
        v["v1Size"].as_u64().unwrap() as usize,
    )
}

/// `fixtures/app_create_legacy.json`: the app's legacy create transactions (instructions per
/// transaction, compute budget omitted), with the creator placeholder replaced by `creator`.
pub fn app_create_legacy(creator: &Pubkey) -> (u64, Pubkey, Vec<(usize, Vec<Instruction>)>) {
    let v: serde_json::Value =
        serde_json::from_slice(&read_fixture("app_create_legacy.json")).unwrap();
    let placeholder = Pubkey::from_str_const(v["creator"].as_str().unwrap());
    let txs = v["transactions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            let ixs = t["instructions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|ix| Instruction {
                    program_id: Pubkey::from_str_const(ix["programId"].as_str().unwrap()),
                    accounts: ix["keys"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|k| {
                            let key = Pubkey::from_str_const(k["pubkey"].as_str().unwrap());
                            AccountMeta {
                                pubkey: if key == placeholder { *creator } else { key },
                                is_signer: k["isSigner"].as_bool().unwrap(),
                                is_writable: k["isWritable"].as_bool().unwrap(),
                            }
                        })
                        .collect(),
                    data: unhex(ix["data"].as_str().unwrap()),
                })
                .collect();
            (t["size"].as_u64().unwrap() as usize, ixs)
        })
        .collect();
    (
        v["marketId"].as_u64().unwrap(),
        Pubkey::from_str_const(v["collateralMint"].as_str().unwrap()),
        txs,
    )
}
