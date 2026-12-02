//! Resolver scenarios on LiteSVM against the devnet pm-AMM + Metaplex binaries and the real
//! Molpha Registry v5 with a real ECB EUR/USD attestation (value 1.0894, 3 of 5 signers).

use anchor_lang::solana_program::instruction::Instruction;
use molpha_resolver::{
    errors::ResolverError as E,
    instructions::InitBindingArgs,
    state::{BindingStatus, OutcomeSide, RuleOp, ValueKind},
};
use resolver_tests::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

const ECB_VALUE: i128 = 10_894; // 1.0894 at 4 decimals
/// pm-AMM `Market::winning_side`: 0 unresolved, 1 Yes, 2 No.
const WIN_YES: u8 = 1;
const WIN_NO: u8 = 2;

struct Live {
    env: Env,
    creator: Keypair,
    market_id: u64,
    att: molpha_verifier::Attestation,
    ck: molpha_verifier::CoalitionKey,
}

fn round_secs(att: &molpha_verifier::Attestation) -> i64 {
    (att.payload.timestamp / 1000) as i64
}

/// Market created ~1000 s before the real round, closed, clock just after the round.
fn live_market(edit: impl FnOnce(&mut InitBindingArgs)) -> Live {
    let mut env = Env::new();
    let (att, ck) = ecb_attestation();
    let t0 = round_secs(&att) - 1000;
    env.set_time(t0);
    let creator = env.funded(10);
    let market_id = 42;
    let mut args = ecb_binding_args(market_id, t0, int256(10_000));
    edit(&mut args);
    env.ok(&[ix_init_binding(&creator.pubkey(), market_id, args)], &[&creator]);
    let mint = env.collateral_mint;
    env.ok(&[ix_create_market(&creator.pubkey(), market_id, &mint, create_args())], &[&creator]);
    env.set_time(round_secs(&att) + 5);
    Live { env, creator, market_id, att, ck }
}

fn resolve_ix(l: &Live, cranker: &Keypair, att: molpha_verifier::Attestation) -> Instruction {
    ix_resolve(&cranker.pubkey(), l.market_id, &l.env.registry, att, l.ck)
}

// ---------- S1: the PDA authority ----------

#[test]
fn create_market_makes_the_pda_authority_and_sweeps_it_to_zero() {
    let mut env = Env::new();
    let creator = env.funded(10);
    let now = env.now();
    let id = 7;
    let p = pdas(id);
    env.ok(&[ix_init_binding(&creator.pubkey(), id, ecb_binding_args(id, now, int256(10_000)))], &[&creator]);
    assert_eq!(env.binding(&p.binding).status, BindingStatus::Ready);

    let before = env.lamports(&creator.pubkey());
    let mint = env.collateral_mint;
    let meta = env.ok(&[ix_create_market(&creator.pubkey(), id, &mint, create_args())], &[&creator]);
    println!("create_market CU: {}", meta.compute_units_consumed);

    let market = env.market(&p.market);
    assert_eq!(market.authority, p.auth);
    assert_eq!(market.market_id, id);
    assert!(!market.resolved);
    assert_eq!(env.lamports(&p.auth), 0, "auth PDA must end empty");
    assert_eq!(env.binding(&p.binding).status, BindingStatus::Live);
    assert_eq!(env.token_amount(&ata(&p.auth, &mint)), 0);
    println!("creator paid {} lamports", before - env.lamports(&creator.pubkey()));
}

#[test]
fn create_market_twice_fails() {
    let mut l = live_market(|_| {});
    let mint = l.env.collateral_mint;
    let creator = l.creator.insecure_clone();
    let r = l.env.send(&[ix_create_market(&creator.pubkey(), l.market_id, &mint, create_args())], &[&creator]);
    assert!(r.is_err());
}

// ---------- S2: resolve with the real attestation ----------

#[test]
fn real_attestation_resolves_yes() {
    let mut l = live_market(|_| {});
    let cranker = l.env.funded(1);
    let ix = resolve_ix(&l, &cranker, l.att.clone());
    let meta = l.env.ok(&[ix], &[&cranker]);
    println!("resolve CU: {}", meta.compute_units_consumed);
    let m = l.env.market(&pdas(l.market_id).market);
    assert!(m.resolved);
    assert_eq!(m.winning_side, WIN_YES, "Yes");
}

#[test]
fn real_attestation_resolves_no_above_threshold() {
    let mut l = live_market(|a| a.rule_threshold = int256(ECB_VALUE + 1));
    let cranker = l.env.funded(1);
    let ix = resolve_ix(&l, &cranker, l.att.clone());
    l.env.ok(&[ix], &[&cranker]);
    assert_eq!(l.env.market(&pdas(l.market_id).market).winning_side, WIN_NO, "No");
}

#[test]
fn negative_threshold_compares_signed() {
    // 1.0894 > -5.0 must be YES; an unsigned compare would read -5.0 as huge.
    let mut l = live_market(|a| a.rule_threshold = int256(-50_000));
    let cranker = l.env.funded(1);
    let ix = resolve_ix(&l, &cranker, l.att.clone());
    l.env.ok(&[ix], &[&cranker]);
    assert_eq!(l.env.market(&pdas(l.market_id).market).winning_side, WIN_YES);
}

#[test]
fn second_resolve_fails() {
    let mut l = live_market(|_| {});
    let cranker = l.env.funded(1);
    let ix = resolve_ix(&l, &cranker, l.att.clone());
    l.env.ok(&[ix.clone()], &[&cranker]);
    expect_resolver_err(l.env.send(&[ix], &[&cranker]), E::AlreadyResolved);
}

// ---------- resolve rejections ----------

#[test]
fn rejects_attestation_for_another_source() {
    let mut l = live_market(|a| {
        let other = b"{\"v\":\"1\",\"other\":true}".to_vec();
        a.source_id = keccak(&other);
        a.preimage_len = other.len() as u16;
        a.preimage_chunk = other;
    });
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::WrongSource);
}

#[test]
fn rejects_below_min_signatures() {
    let mut l = live_market(|a| a.min_signatures = 4);
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::BelowMinSignatures);
}

#[test]
fn rejects_round_before_observe_after() {
    let mut l = live_market(|a| a.observe_after = a.end_ts + 2000);
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::ObservedTooEarly);
}

#[test]
fn rejects_round_from_the_future() {
    let mut l = live_market(|_| {});
    let ts = round_secs(&l.att);
    l.env.set_time(ts - 61);
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::TimestampInFuture);
}

#[test]
fn rejects_tampered_value() {
    let mut l = live_market(|_| {});
    let mut att = l.att.clone();
    att.payload.value = int256(ECB_VALUE + 1);
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, att);
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::InvalidAttestation);
}

#[test]
fn rejects_lowered_signatures_required() {
    // Claiming a lower quorum changes the signed message, so the signature fails.
    let mut l = live_market(|a| a.min_signatures = 2);
    let mut att = l.att.clone();
    att.payload.signatures_required = 2;
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, att);
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::InvalidAttestation);
}

#[test]
fn rejects_fallback_value() {
    let mut l = live_market(|a| a.void_values = vec![int256(ECB_VALUE)]);
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::FallbackValue);
    assert!(!l.env.market(&pdas(l.market_id).market).resolved);
}

#[test]
fn rejects_registry_copy_at_another_address() {
    let mut l = live_market(|_| {});
    let mut acct = l.env.account(&l.env.registry).unwrap();
    acct.rent_epoch = 0;
    let fake = anchor_lang::prelude::Pubkey::new_unique();
    l.env.svm.set_account(fake, acct).unwrap();
    let c = l.env.funded(1);
    let ix = ix_resolve(&c.pubkey(), l.market_id, &fake, l.att.clone(), l.ck);
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::InvalidRegistry);
}

#[test]
fn rejects_registry_not_owned_by_molpha() {
    let mut l = live_market(|_| {});
    let reg = l.env.registry;
    let mut acct = l.env.account(&reg).unwrap();
    acct.owner = anchor_lang::prelude::Pubkey::new_unique();
    l.env.svm.set_account(reg, acct).unwrap();
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::InvalidRegistry);
}

#[test]
fn rejects_registry_retired_by_the_clock() {
    // Version superseded with a grace window that ended after the round but before now.
    let mut l = live_market(|_| {});
    let ts = round_secs(&l.att);
    let reg = l.env.registry;
    let mut acct = l.env.account(&reg).unwrap();
    acct.data[8..16].copy_from_slice(&(ts + 100).to_le_bytes());
    l.env.svm.set_account(reg, acct).unwrap();
    l.env.set_time(ts + 200);
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::InvalidRegistry);
}

#[test]
fn rejects_wrong_coalition_key() {
    let mut l = live_market(|_| {});
    let mut ck = l.ck;
    ck.x[31] ^= 1;
    let c = l.env.funded(1);
    let ix = ix_resolve(&c.pubkey(), l.market_id, &l.env.registry, l.att.clone(), ck);
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::InvalidAttestation);
}

// ---------- fallback ----------

#[test]
fn fallback_only_after_its_window_and_only_by_its_key() {
    let fb = Keypair::new();
    let fb_key = fb.pubkey();
    let mut l = live_market(|a| {
        a.fallback_resolver = Some(fb_key);
        a.fallback_after = a.observe_after + 86_400;
    });
    l.env.svm.airdrop(&fb_key, SOL).unwrap();
    let fallback_after = l.env.binding(&pdas(l.market_id).binding).fallback_after;

    let ix = ix_fallback_resolve(&fb_key, l.market_id, OutcomeSide::No);
    expect_resolver_err(l.env.send(&[ix.clone()], &[&fb]), E::FallbackNotOpen);

    l.env.set_time(fallback_after);
    let stranger = l.env.funded(1);
    let bad = ix_fallback_resolve(&stranger.pubkey(), l.market_id, OutcomeSide::No);
    expect_resolver_err(l.env.send(&[bad], &[&stranger]), E::NotFallbackResolver);

    l.env.ok(&[ix], &[&fb]);
    let m = l.env.market(&pdas(l.market_id).market);
    assert!(m.resolved);
    assert_eq!(m.winning_side, WIN_NO);

    // The oracle path cannot overturn it.
    let c = l.env.funded(1);
    let r = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(l.env.send(&[r], &[&c]), E::AlreadyResolved);
}

#[test]
fn no_fallback_key_means_no_fallback() {
    let mut l = live_market(|_| {});
    l.env.set_time(round_secs(&l.att) + 30 * 86_400);
    let k = l.env.funded(1);
    let ix = ix_fallback_resolve(&k.pubkey(), l.market_id, OutcomeSide::Yes);
    expect_resolver_err(l.env.send(&[ix], &[&k]), E::NotFallbackResolver);
}

// ---------- init_binding validation ----------

fn init_err(edit: impl FnOnce(&mut InitBindingArgs), err: E) {
    let mut env = Env::new();
    let creator = env.funded(10);
    let now = env.now();
    let mut args = ecb_binding_args(9, now, int256(10_000));
    edit(&mut args);
    expect_resolver_err(env.send(&[ix_init_binding(&creator.pubkey(), 9, args)], &[&creator]), err);
}

#[test]
fn init_rejects_bad_rules() {
    init_err(|a| a.end_ts = a.end_ts - 200, E::EndTooSoon);
    init_err(|a| a.observe_after = a.end_ts + 59, E::ObserveTooEarly);
    init_err(|a| a.min_signatures = 0, E::ZeroMinSignatures);
    init_err(|a| a.void_values = vec![[0; 32]; 5], E::TooManyVoidValues);
    init_err(|a| { a.value_kind = ValueKind::Word; a.rule_op = RuleOp::Gte; }, E::RuleNotAllowedForKind);
    init_err(|a| { a.fallback_resolver = Some(Keypair::new().pubkey()); a.fallback_after = a.observe_after + 10; }, E::BadFallback);
    init_err(|a| a.source_id[0] ^= 1, E::SourceIdMismatch);
}

#[test]
fn preimage_in_chunks() {
    let mut env = Env::new();
    let creator = env.funded(10);
    let now = env.now();
    let id = 11;
    let mut args = ecb_binding_args(id, now, int256(10_000));
    let full = args.preimage_chunk.clone();
    args.preimage_chunk = full[..200].to_vec();
    env.ok(&[ix_init_binding(&creator.pubkey(), id, args)], &[&creator]);
    let p = pdas(id);
    assert_eq!(env.binding(&p.binding).status, BindingStatus::Writing);

    // Creating the market before the preimage is complete fails.
    let mint = env.collateral_mint;
    expect_resolver_err(
        env.send(&[ix_create_market(&creator.pubkey(), id, &mint, create_args())], &[&creator]),
        E::BadBindingStatus,
    );

    env.ok(&[ix_append_preimage(&creator.pubkey(), id, full[200..400].to_vec())], &[&creator]);
    env.ok(&[ix_append_preimage(&creator.pubkey(), id, full[400..].to_vec())], &[&creator]);
    let b = env.binding(&p.binding);
    assert_eq!(b.status, BindingStatus::Ready);
    assert_eq!(b.source_preimage, full);
}

// ---------- trading and creator fees ----------

#[test]
fn swap_fees_reach_the_pda_and_the_creator_can_claim_them() {
    let mut env = Env::new();
    let creator = env.funded(10);
    let now = env.now();
    let id = 77;
    let p = pdas(id);
    let mint = env.collateral_mint;
    env.ok(&[ix_init_binding(&creator.pubkey(), id, ecb_binding_args(id, now, int256(10_000)))], &[&creator]);
    env.ok(&[ix_create_market(&creator.pubkey(), id, &mint, create_args())], &[&creator]);

    // LP and trader balances.
    let lp = env.funded(5);
    let lp_usdc = anchor_lang::prelude::Pubkey::new_unique();
    env.put_token_account(lp_usdc, &lp.pubkey(), &mint, 1_000_000_000);
    env.ok(&[ix_pm_deposit(&lp.pubkey(), id, &mint, &lp_usdc, 500_000_000)], &[&lp]);

    let trader = env.funded(5);
    let t_usdc = anchor_lang::prelude::Pubkey::new_unique();
    let t_yes = anchor_lang::prelude::Pubkey::new_unique();
    let t_no = anchor_lang::prelude::Pubkey::new_unique();
    env.put_token_account(t_usdc, &trader.pubkey(), &mint, 100_000_000);
    env.put_token_account(t_yes, &trader.pubkey(), &p.yes_mint, 0);
    env.put_token_account(t_no, &trader.pubkey(), &p.no_mint, 0);
    let dao = anchor_lang::prelude::Pubkey::new_unique();
    env.put_token_account(dao, &PROTOCOL_DAO, &mint, 0);
    let auth_fee = ata(&p.auth, &mint);
    env.ok(
        &[ix_pm_buy_yes(&trader.pubkey(), id, &mint, &t_usdc, &t_yes, &t_no, &dao, &auth_fee, 10_000_000)],
        &[&trader],
    );
    let fees = env.token_amount(&auth_fee);
    assert!(fees > 0, "creator half of the 2% fee lands in the PDA's account");
    println!("creator fee from a 10 USDC buy: {fees}");

    let creator_usdc = anchor_lang::prelude::Pubkey::new_unique();
    env.put_token_account(creator_usdc, &creator.pubkey(), &mint, 0);
    let anyone = env.funded(1);
    env.ok(&[ix_claim_creator_fees(&anyone.pubkey(), id, &mint, &creator_usdc)], &[&anyone]);
    assert_eq!(env.token_amount(&creator_usdc), fees);
    assert_eq!(env.token_amount(&auth_fee), 0);

    // Fees cannot be redirected to someone else's account.
    let thief = env.funded(1);
    let thief_usdc = anchor_lang::prelude::Pubkey::new_unique();
    env.put_token_account(thief_usdc, &thief.pubkey(), &mint, 0);
    assert!(env.send(&[ix_claim_creator_fees(&thief.pubkey(), id, &mint, &thief_usdc)], &[&thief]).is_err());
}

// ---------- wire sizes ----------

fn legacy_size(ixs: &[Instruction], payer: &Keypair) -> usize {
    let mut all = vec![set_cu_limit(300_000)];
    all.extend_from_slice(ixs);
    let msg = solana_message::Message::new(&all, Some(&payer.pubkey()));
    let tx = solana_transaction::Transaction::new(&[payer], msg, env_blockhash());
    bincode_len(&tx)
}

fn bincode_len(tx: &solana_transaction::Transaction) -> usize {
    // signatures (shortvec + 64 each) + message
    1 + 64 * tx.signatures.len() + tx.message.serialize().len()
}

#[test]
fn every_transaction_fits_the_legacy_limit() {
    let env = Env::new();
    let creator = Keypair::new();
    let now = env.now();
    let (att, ck) = ecb_attestation();
    let mint = env.collateral_mint;
    let init = legacy_size(&[ix_init_binding(&creator.pubkey(), 1, ecb_binding_args(1, now, int256(1)))], &creator);
    let create = legacy_size(&[ix_create_market(&creator.pubkey(), 1, &mint, create_args())], &creator);
    let resolve = legacy_size(&[ix_resolve(&creator.pubkey(), 1, &env.registry, att, ck)], &creator);
    println!("tx bytes: init_binding(613 B preimage)={init} create_market={create} resolve={resolve}");
    assert!(init <= 1232 && create <= 1232 && resolve <= 1232);
}

fn env_blockhash() -> solana_message::Hash {
    solana_message::Hash::default()
}

// ---------- S3: live gateway rounds of a time-pinned source ----------

#[test]
fn coalition_key_helper_matches_the_real_submitter() {
    let env = Env::new();
    let (att, ck) = ecb_attestation();
    let reg = env.account(&env.registry).unwrap();
    assert_eq!(coalition_key_from_registry(&reg.data, &att), ck);
}

/// Bind a market to the HL candle (preimage in two chunks), close it at the candle's close.
fn hl_market(env: &mut Env, id: u64, threshold: i128) -> Keypair {
    let hl = hl_rounds();
    let end_ts = hl.candle_start_secs + 60;
    env.set_time(end_ts - 400);
    let creator = env.funded(10);
    let pre = hl.canonical.clone();
    let args = InitBindingArgs {
        market_id: id,
        end_ts,
        source_id: keccak(&pre),
        preimage_len: pre.len() as u16,
        preimage_chunk: pre[..500].to_vec(),
        value_kind: ValueKind::Int256,
        rule_op: RuleOp::Gt,
        rule_threshold: int256(threshold),
        min_signatures: 3,
        observe_after: end_ts + 60,
        fallback_resolver: None,
        fallback_after: 0,
        void_values: vec![],
    };
    env.ok(&[ix_init_binding(&creator.pubkey(), id, args)], &[&creator]);
    env.ok(&[ix_append_preimage(&creator.pubkey(), id, pre[500..].to_vec())], &[&creator]);
    let mint = env.collateral_mint;
    env.ok(&[ix_create_market(&creator.pubkey(), id, &mint, create_args())], &[&creator]);
    creator
}

#[test]
fn every_live_round_of_the_pinned_candle_resolves_the_same_side() {
    let hl = hl_rounds();
    assert_eq!(hl.rounds.len(), 3);
    assert_eq!(keccak(&hl.canonical), hl.rounds[0].payload.source_id);
    for (i, att) in hl.rounds.iter().enumerate() {
        assert_eq!(att.payload.value, hl.rounds[0].payload.value, "same value in every round");
        for (threshold, want) in [(725_000i128, WIN_YES), (726_000, WIN_NO)] {
            let mut env = Env::new();
            let id = 1000 + i as u64;
            hl_market(&mut env, id, threshold);
            env.set_time((att.payload.timestamp / 1000) as i64 + 2);
            let reg = env.account(&env.registry).unwrap();
            let ck = coalition_key_from_registry(&reg.data, att);
            let c = env.funded(1);
            let registry = env.registry;
            env.ok(&[ix_resolve(&c.pubkey(), id, &registry, att.clone(), ck)], &[&c]);
            assert_eq!(env.market(&pdas(id).market).winning_side, want, "round {i}, threshold {threshold}");
        }
    }
}

// ---------- keeper handoff ----------

#[test]
fn keeper_built_resolve_instruction_resolves() {
    let hl = hl_rounds();
    let att = &hl.rounds[0];
    let mut env = Env::new();
    let c = env.funded(1);
    let (id, ix) = keeper_resolve_ix(&c.pubkey());
    hl_market(&mut env, id, 725_000);
    env.set_time((att.payload.timestamp / 1000) as i64 + 2);
    let reg = env.account(&env.registry).unwrap();
    let registry = env.registry;
    let rust = ix_resolve(&c.pubkey(), id, &registry, att.clone(), coalition_key_from_registry(&reg.data, att));
    assert_eq!(ix.program_id, rust.program_id);
    assert_eq!(ix.accounts, rust.accounts, "keeper account metas");
    assert_eq!(ix.data, rust.data, "keeper instruction data (attestation + coalition key)");
    env.ok(&[ix], &[&c]);
    assert_eq!(env.market(&pdas(id).market).winning_side, WIN_YES);
}
