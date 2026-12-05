//! Resolver scenarios on LiteSVM against the devnet pm-AMM + Metaplex binaries and the real
//! Molpha Registry v5 with a real ECB EUR/USD attestation (value 1.0894, 3 of 5 signers).

use anchor_lang::error::ErrorCode as AnchorError;
use anchor_lang::prelude::Pubkey;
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
    env.ok(
        &[ix_init_binding(&creator.pubkey(), market_id, args)],
        &[&creator],
    );
    let mint = env.collateral_mint;
    env.ok(
        &[ix_create_market(
            &creator.pubkey(),
            market_id,
            &mint,
            create_args(),
        )],
        &[&creator],
    );
    env.set_time(round_secs(&att) + 5);
    Live {
        env,
        creator,
        market_id,
        att,
        ck,
    }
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
    env.ok(
        &[ix_init_binding(
            &creator.pubkey(),
            id,
            ecb_binding_args(id, now, int256(10_000)),
        )],
        &[&creator],
    );
    assert_eq!(env.binding(&p.binding).status, BindingStatus::Ready);

    let before = env.lamports(&creator.pubkey());
    let mint = env.collateral_mint;
    let meta = env.ok(
        &[ix_create_market(
            &creator.pubkey(),
            id,
            &mint,
            create_args(),
        )],
        &[&creator],
    );
    println!("create_market CU: {}", meta.compute_units_consumed);

    let market = env.market(&p.market);
    assert_eq!(market.authority, p.auth);
    assert_eq!(market.market_id, id);
    assert!(!market.resolved);
    assert_eq!(env.lamports(&p.auth), 0, "auth PDA must end empty");
    assert_eq!(env.binding(&p.binding).status, BindingStatus::Live);
    assert_eq!(env.token_amount(&ata(&p.auth, &mint)), 0);
    println!(
        "creator paid {} lamports",
        before - env.lamports(&creator.pubkey())
    );
}

#[test]
fn create_market_twice_fails() {
    let mut l = live_market(|_| {});
    let mint = l.env.collateral_mint;
    let creator = l.creator.insecure_clone();
    let r = l.env.send(
        &[ix_create_market(
            &creator.pubkey(),
            l.market_id,
            &mint,
            create_args(),
        )],
        &[&creator],
    );
    expect_resolver_err(r, E::BadBindingStatus);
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
    assert_eq!(
        l.env.market(&pdas(l.market_id).market).winning_side,
        WIN_NO,
        "No"
    );
}

#[test]
fn negative_threshold_compares_signed() {
    // 1.0894 > -5.0 must be YES; an unsigned compare would read -5.0 as huge.
    let mut l = live_market(|a| a.rule_threshold = int256(-50_000));
    let cranker = l.env.funded(1);
    let ix = resolve_ix(&l, &cranker, l.att.clone());
    l.env.ok(&[ix], &[&cranker]);
    assert_eq!(
        l.env.market(&pdas(l.market_id).market).winning_side,
        WIN_YES
    );
}

#[test]
fn second_resolve_fails() {
    let mut l = live_market(|_| {});
    let cranker = l.env.funded(1);
    let ix = resolve_ix(&l, &cranker, l.att.clone());
    l.env.ok(std::slice::from_ref(&ix), &[&cranker]);
    expect_resolver_err(l.env.send(&[ix], &[&cranker]), E::AlreadyResolved);
}

// ---------- resolve rejections ----------

#[test]
fn rejects_attestation_for_another_source() {
    let mut l = live_market(|a| {
        let other = b"{\"v\":\"1\",\"other\":true}".to_vec();
        a.source_id = keccak(&other);
        a.source_preimage = other;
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
    let mut l = live_market(|a| {
        a.observe_after = a.end_ts + 2000;
        a.fallback_after = a.observe_after + 86_400;
    });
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
        a.fallback_resolver = fb_key;
        a.fallback_after = a.observe_after + 86_400;
    });
    l.env.svm.airdrop(&fb_key, SOL).unwrap();
    let fallback_after = l.env.binding(&pdas(l.market_id).binding).fallback_after;

    let ix = ix_fallback_resolve(&fb_key, l.market_id, OutcomeSide::No);
    expect_resolver_err(
        l.env.send(std::slice::from_ref(&ix), &[&fb]),
        E::FallbackNotOpen,
    );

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
fn only_the_fallback_key_can_fallback_even_much_later() {
    let mut l = live_market(|_| {});
    l.env.set_time(round_secs(&l.att) + 30 * 86_400);
    let k = l.env.funded(1);
    let ix = ix_fallback_resolve(&k.pubkey(), l.market_id, OutcomeSide::Yes);
    expect_resolver_err(l.env.send(&[ix], &[&k]), E::NotFallbackResolver);
}

// ---------- closing window ----------

/// The ECB market with a window ending `before_minus_round` seconds after the real round, and a
/// fallback key the test holds.
fn windowed_market(before_minus_round: i64, fallback: Pubkey) -> Live {
    live_market(|a| {
        // The round is 540 s after observe_after (see `live_market`).
        a.observe_before = a.observe_after + 540 + before_minus_round;
        a.fallback_resolver = fallback;
    })
}

#[test]
fn resolves_inside_the_window_including_its_last_second() {
    let mut l = windowed_market(0, FALLBACK_KEY);
    assert_eq!(
        l.env.binding(&pdas(l.market_id).binding).observe_before,
        round_secs(&l.att)
    );
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    l.env.ok(&[ix], &[&c]);
    assert_eq!(
        l.env.market(&pdas(l.market_id).market).winning_side,
        WIN_YES
    );
}

#[test]
fn rejects_a_round_after_the_window_and_only_the_fallback_settles() {
    let fb = Keypair::new();
    let mut l = windowed_market(-1, fb.pubkey());
    l.env.svm.airdrop(&fb.pubkey(), SOL).unwrap();
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(
        l.env.send(std::slice::from_ref(&ix), &[&c]),
        E::ObservedTooLate,
    );
    // Submitting later changes nothing: the round's own time is outside the window.
    let fallback_after = l.env.binding(&pdas(l.market_id).binding).fallback_after;
    l.env.set_time(fallback_after);
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::ObservedTooLate);
    l.env.ok(
        &[ix_fallback_resolve(
            &fb.pubkey(),
            l.market_id,
            OutcomeSide::Yes,
        )],
        &[&fb],
    );
    assert_eq!(
        l.env.market(&pdas(l.market_id).market).winning_side,
        WIN_YES
    );
}

#[test]
fn init_checks_the_window_bounds() {
    init_err(|a| a.observe_before = a.observe_after + 29, E::BadWindow);
    init_err(|a| a.observe_before = a.observe_after + 3_601, E::BadWindow);
    init_err(|a| a.observe_before = a.observe_after - 1, E::BadWindow);
    init_err(|a| a.observe_before = 1, E::BadWindow);
    for w in [30, 3_600] {
        let mut env = Env::new();
        let creator = env.funded(10);
        let now = env.now();
        let mut args = ecb_binding_args(9, now, int256(10_000));
        args.observe_before = args.observe_after + w;
        env.ok(&[ix_init_binding(&creator.pubkey(), 9, args)], &[&creator]);
        assert_eq!(
            env.binding(&pdas(9).binding).observe_before,
            env.binding(&pdas(9).binding).observe_after + w
        );
    }
}

// ---------- migrate_binding ----------

/// Rewrite a binding account into the layout before `observe_before` (which must be 0), with the
/// rent that size needed, as accounts created by the previous program are.
fn make_legacy(env: &mut Env, binding: &Pubkey) -> usize {
    use molpha_resolver::instructions::migrate_binding::LEGACY_PREFIX;
    let mut acc = env.account(binding).unwrap();
    assert_eq!(&acc.data[LEGACY_PREFIX..LEGACY_PREFIX + 8], &[0; 8]);
    acc.data.drain(LEGACY_PREFIX..LEGACY_PREFIX + 8);
    acc.lamports = env.svm.minimum_balance_for_rent_exemption(acc.data.len());
    let len = acc.data.len();
    env.svm.set_account(*binding, acc).unwrap();
    len
}

#[test]
fn migrated_bindings_resolve_and_fall_back() {
    // Oracle path.
    let mut l = live_market(|_| {});
    let b = pdas(l.market_id).binding;
    let before = l.env.binding(&b);
    let old_len = make_legacy(&mut l.env, &b);
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_anchor_err(
        l.env.send(std::slice::from_ref(&ix), &[&c]),
        AnchorError::AccountDidNotDeserialize,
    );
    let payer = l.env.funded(1);
    l.env
        .ok(&[ix_migrate_binding(&payer.pubkey(), &b)], &[&payer]);
    let acc = l.env.account(&b).unwrap();
    assert_eq!(acc.data.len(), old_len + 8);
    assert!(acc.lamports >= l.env.svm.minimum_balance_for_rent_exemption(old_len + 8));
    let after = l.env.binding(&b);
    assert_eq!(after.observe_before, 0);
    assert_eq!(after.source_preimage, before.source_preimage);
    assert_eq!(after.fallback_after, before.fallback_after);
    assert_eq!(after.status, BindingStatus::Live);
    // Twice is refused; so is a binding that was never old.
    expect_resolver_err(
        l.env
            .send(&[ix_migrate_binding(&payer.pubkey(), &b)], &[&payer]),
        E::NotLegacyBinding,
    );
    l.env.ok(&[ix], &[&c]);
    assert_eq!(
        l.env.market(&pdas(l.market_id).market).winning_side,
        WIN_YES
    );

    // Fallback path.
    let fb = Keypair::new();
    let fb_key = fb.pubkey();
    let mut l = live_market(|a| a.fallback_resolver = fb_key);
    l.env.svm.airdrop(&fb_key, SOL).unwrap();
    let b = pdas(l.market_id).binding;
    make_legacy(&mut l.env, &b);
    let payer = l.env.funded(1);
    l.env
        .ok(&[ix_migrate_binding(&payer.pubkey(), &b)], &[&payer]);
    let fallback_after = l.env.binding(&b).fallback_after;
    l.env.set_time(fallback_after);
    l.env.ok(
        &[ix_fallback_resolve(&fb_key, l.market_id, OutcomeSide::No)],
        &[&fb],
    );
    assert_eq!(l.env.market(&pdas(l.market_id).market).winning_side, WIN_NO);
}

#[test]
fn migrate_refuses_accounts_it_does_not_own_or_that_are_current() {
    let mut l = live_market(|_| {});
    let payer = l.env.funded(1);
    let b = pdas(l.market_id).binding;
    expect_resolver_err(
        l.env
            .send(&[ix_migrate_binding(&payer.pubkey(), &b)], &[&payer]),
        E::NotLegacyBinding,
    );
    // The pm-AMM market account is not ours.
    let m = pdas(l.market_id).market;
    expect_resolver_err(
        l.env
            .send(&[ix_migrate_binding(&payer.pubkey(), &m)], &[&payer]),
        E::NotLegacyBinding,
    );
}

// ---------- init_binding validation ----------

fn init_err(edit: impl FnOnce(&mut InitBindingArgs), err: E) {
    let mut env = Env::new();
    let creator = env.funded(10);
    let now = env.now();
    let mut args = ecb_binding_args(9, now, int256(10_000));
    edit(&mut args);
    expect_resolver_err(
        env.send(&[ix_init_binding(&creator.pubkey(), 9, args)], &[&creator]),
        err,
    );
}

#[test]
fn init_rejects_bad_rules() {
    init_err(|a| a.end_ts -= 200, E::EndTooSoon);
    init_err(|a| a.observe_after = a.end_ts + 59, E::ObserveTooEarly);
    init_err(|a| a.min_signatures = 0, E::MinSignaturesTooLow);
    init_err(|a| a.min_signatures = 1, E::MinSignaturesTooLow);
    init_err(
        |a| {
            a.fallback_resolver = Pubkey::default();
            a.fallback_after = a.observe_after + 86_400;
        },
        E::BadFallback,
    );
    init_err(|a| a.void_values = vec![[0; 32]; 5], E::TooManyVoidValues);
    init_err(
        |a| {
            a.value_kind = ValueKind::Word;
            a.rule_op = RuleOp::Gte;
        },
        E::RuleNotAllowedForKind,
    );
    init_err(
        |a| {
            a.fallback_resolver = Keypair::new().pubkey();
            a.fallback_after = a.observe_after + 10;
        },
        E::BadFallback,
    );
    init_err(|a| a.source_id[0] ^= 1, E::SourceIdMismatch);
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
    env.ok(
        &[ix_init_binding(
            &creator.pubkey(),
            id,
            ecb_binding_args(id, now, int256(10_000)),
        )],
        &[&creator],
    );
    env.ok(
        &[ix_create_market(
            &creator.pubkey(),
            id,
            &mint,
            create_args(),
        )],
        &[&creator],
    );

    // LP and trader balances.
    let lp = env.funded(5);
    let lp_usdc = anchor_lang::prelude::Pubkey::new_unique();
    env.put_token_account(lp_usdc, &lp.pubkey(), &mint, 1_000_000_000);
    env.ok(
        &[ix_pm_deposit(
            &lp.pubkey(),
            id,
            &mint,
            &lp_usdc,
            500_000_000,
        )],
        &[&lp],
    );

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
        &[ix_pm_buy_yes(
            &trader.pubkey(),
            id,
            &mint,
            &t_usdc,
            &t_yes,
            &t_no,
            &dao,
            &auth_fee,
            10_000_000,
        )],
        &[&trader],
    );
    let fees = env.token_amount(&auth_fee);
    assert!(
        fees > 0,
        "creator half of the 2% fee lands in the PDA's account"
    );
    println!("creator fee from a 10 USDC buy: {fees}");

    let creator_usdc = anchor_lang::prelude::Pubkey::new_unique();
    env.put_token_account(creator_usdc, &creator.pubkey(), &mint, 0);
    let anyone = env.funded(1);
    env.ok(
        &[ix_claim_creator_fees(
            &anyone.pubkey(),
            id,
            &mint,
            &creator_usdc,
        )],
        &[&anyone],
    );
    assert_eq!(env.token_amount(&creator_usdc), fees);
    assert_eq!(env.token_amount(&auth_fee), 0);

    // Fees cannot be redirected to someone else's account.
    let thief = env.funded(1);
    let thief_usdc = anchor_lang::prelude::Pubkey::new_unique();
    env.put_token_account(thief_usdc, &thief.pubkey(), &mint, 0);
    assert!(env
        .send(
            &[ix_claim_creator_fees(
                &thief.pubkey(),
                id,
                &mint,
                &thief_usdc
            )],
            &[&thief]
        )
        .is_err());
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
    let init = legacy_size(
        &[ix_init_binding(
            &creator.pubkey(),
            1,
            ecb_binding_args(1, now, int256(1)),
        )],
        &creator,
    );
    let create = legacy_size(
        &[ix_create_market(&creator.pubkey(), 1, &mint, create_args())],
        &creator,
    );
    let resolve = legacy_size(
        &[ix_resolve(&creator.pubkey(), 1, &env.registry, att, ck)],
        &creator,
    );
    println!(
        "tx bytes: init_binding(613 B preimage)={init} create_market={create} resolve={resolve}"
    );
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

/// Bind a market to the HL candle (whole 854-byte preimage) and create it in one v1 transaction.
fn hl_market(env: &mut Env, id: u64, threshold: i128) -> Keypair {
    let mut args = hl_one_shot_args(env, id);
    args.rule_threshold = int256(threshold);
    let creator = env.funded(10);
    let mint = env.collateral_mint;
    let ixs = [
        ix_init_binding(&creator.pubkey(), id, args),
        ix_create_market(&creator.pubkey(), id, &mint, create_args()),
    ];
    let (r, _) = env.send_v1(&ixs, &[&creator], 400_000);
    r.unwrap_or_else(|f| panic!("{:?}\n{}", f.err, f.meta.logs.join("\n")));
    creator
}

#[test]
fn every_live_round_of_the_pinned_candle_resolves_the_same_side() {
    let hl = hl_rounds();
    assert_eq!(hl.rounds.len(), 3);
    assert_eq!(keccak(&hl.canonical), hl.rounds[0].payload.source_id);
    for (i, att) in hl.rounds.iter().enumerate() {
        assert_eq!(
            att.payload.value, hl.rounds[0].payload.value,
            "same value in every round"
        );
        for (threshold, want) in [(725_000i128, WIN_YES), (726_000, WIN_NO)] {
            let mut env = Env::new();
            let id = 1000 + i as u64;
            hl_market(&mut env, id, threshold);
            env.set_time((att.payload.timestamp / 1000) as i64 + 2);
            let reg = env.account(&env.registry).unwrap();
            let ck = coalition_key_from_registry(&reg.data, att);
            let c = env.funded(1);
            let registry = env.registry;
            env.ok(
                &[ix_resolve(&c.pubkey(), id, &registry, att.clone(), ck)],
                &[&c],
            );
            assert_eq!(
                env.market(&pdas(id).market).winning_side,
                want,
                "round {i}, threshold {threshold}"
            );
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
    let rust = ix_resolve(
        &c.pubkey(),
        id,
        &registry,
        att.clone(),
        coalition_key_from_registry(&reg.data, att),
    );
    assert_eq!(ix.program_id, rust.program_id);
    assert_eq!(ix.accounts, rust.accounts, "keeper account metas");
    assert_eq!(
        ix.data, rust.data,
        "keeper instruction data (attestation + coalition key)"
    );
    env.ok(&[ix], &[&c]);
    assert_eq!(env.market(&pdas(id).market).winning_side, WIN_YES);
}

// ---------- review hardening (2026-12-02) ----------

fn ready_binding(env: &mut Env, id: u64) -> (Keypair, i64) {
    let creator = env.funded(10);
    let now = env.now();
    let args = ecb_binding_args(id, now, int256(10_000));
    let end_ts = args.end_ts;
    env.ok(&[ix_init_binding(&creator.pubkey(), id, args)], &[&creator]);
    (creator, end_ts)
}

#[test]
fn precreated_fee_account_does_not_block_create_market() {
    // Anyone can create the auth PDA's ATA once the binding is public; `init` would then fail.
    let mut env = Env::new();
    let id = 21;
    let (creator, _) = ready_binding(&mut env, id);
    let mint = env.collateral_mint;
    let p = pdas(id);
    env.put_token_account(ata(&p.auth, &mint), &p.auth, &mint, 0);
    env.ok(
        &[ix_create_market(
            &creator.pubkey(),
            id,
            &mint,
            create_args(),
        )],
        &[&creator],
    );
    assert_eq!(env.binding(&p.binding).status, BindingStatus::Live);
    assert_eq!(env.market(&p.market).authority, p.auth);
}

#[test]
fn fee_account_with_another_owner_is_refused() {
    let mut env = Env::new();
    let id = 22;
    let (creator, _) = ready_binding(&mut env, id);
    let mint = env.collateral_mint;
    let p = pdas(id);
    env.put_token_account(ata(&p.auth, &mint), &Pubkey::new_unique(), &mint, 0);
    let r = env.send(
        &[ix_create_market(
            &creator.pubkey(),
            id,
            &mint,
            create_args(),
        )],
        &[&creator],
    );
    assert!(
        r.is_err(),
        "an existing fee account must be the auth PDA's ATA"
    );
    assert_eq!(env.binding(&p.binding).status, BindingStatus::Ready);
}

#[test]
fn squatted_market_id_strands_the_binding_until_the_creator_closes_it() {
    let mut env = Env::new();
    let id = 23;
    let (creator, end_ts) = ready_binding(&mut env, id);
    let p = pdas(id);
    let mint = env.collateral_mint;
    let squatter = env.funded(10);
    env.ok(
        &[ix_pm_initialize_market(
            &squatter.pubkey(),
            id,
            &mint,
            end_ts,
        )],
        &[&squatter],
    );

    // Our market now belongs to someone else: create and resolve both refuse.
    assert!(env
        .send(
            &[ix_create_market(
                &creator.pubkey(),
                id,
                &mint,
                create_args()
            )],
            &[&creator]
        )
        .is_err());
    let (att, ck) = ecb_attestation();
    env.set_time(round_secs(&att) + 5);
    let c = env.funded(1);
    let registry = env.registry;
    expect_resolver_err(
        env.send(&[ix_resolve(&c.pubkey(), id, &registry, att, ck)], &[&c]),
        E::BadBindingStatus,
    );

    // A stranger cannot close it; the creator can and gets the rent back.
    let stranger = env.funded(1);
    expect_anchor_err(
        env.send(&[ix_close_binding(&stranger.pubkey(), id)], &[&stranger]),
        AnchorError::ConstraintHasOne,
    );
    let rent = env.lamports(&p.binding);
    let before = env.lamports(&creator.pubkey());
    env.ok(&[ix_close_binding(&creator.pubkey(), id)], &[&creator]);
    assert!(env.account(&p.binding).is_none());
    assert!(
        env.lamports(&creator.pubkey()) + 10_000 >= before + rent,
        "rent returned (minus the fee)"
    );

    // The id stays taken: a new binding for it is refused.
    let now = env.now();
    let args = ecb_binding_args(id, now, int256(10_000));
    expect_resolver_err(
        env.send(&[ix_init_binding(&creator.pubkey(), id, args)], &[&creator]),
        E::MarketExists,
    );
}

#[test]
fn a_live_binding_cannot_be_closed() {
    let mut l = live_market(|_| {});
    let creator = l.creator.insecure_clone();
    expect_resolver_err(
        l.env.send(
            &[ix_close_binding(&creator.pubkey(), l.market_id)],
            &[&creator],
        ),
        E::BadBindingStatus,
    );
}

#[test]
fn init_rejects_bad_preimage_lengths() {
    init_err(
        |a| {
            a.source_preimage = vec![];
            a.source_id = keccak(&[]);
        },
        E::BadPreimageLength,
    );
    // Over the 2048-byte cap: only a v1 transaction can carry it.
    let mut env = Env::new();
    let creator = env.funded(10);
    let now = env.now();
    let mut args = ecb_binding_args(9, now, int256(10_000));
    args.source_preimage = vec![b'x'; 2049];
    args.source_id = keccak(&args.source_preimage);
    let (r, _) = env.send_v1(
        &[ix_init_binding(&creator.pubkey(), 9, args)],
        &[&creator],
        400_000,
    );
    expect_resolver_err(r, E::BadPreimageLength);
}

#[test]
fn resolve_refuses_a_market_whose_authority_changed() {
    let mut l = live_market(|_| {});
    let m = pdas(l.market_id).market;
    let mut acct = l.env.account(&m).unwrap();
    acct.data[8..40].copy_from_slice(Pubkey::new_unique().as_ref()); // Market.authority
    l.env.svm.set_account(m, acct).unwrap();
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::MarketMismatch);
}

#[test]
fn provider_bits_do_not_count_toward_min_signatures() {
    // 3 node bits signed. Swap one for a provider bit (64): the quorum floor counts nodes only,
    // and the check runs before the signature, so it is this error and not InvalidAttestation.
    let mut l = live_market(|_| {});
    let mut att = l.att.clone();
    let bm = &mut att.signature.signers_bitmap;
    let low = bm[31];
    assert_eq!(low.count_ones(), 3);
    bm[31] = low & (low - 1); // clear the lowest set node bit
    bm[23] |= 1; // provider slot 0
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, att);
    expect_resolver_err(l.env.send(&[ix], &[&c]), E::BelowMinSignatures);
}

#[test]
fn uint256_and_word_rules_end_to_end() {
    for (edit, want) in [
        (
            Box::new(|a: &mut InitBindingArgs| {
                a.value_kind = ValueKind::Uint256;
                a.rule_op = RuleOp::Gte;
                a.rule_threshold = int256(ECB_VALUE);
            }) as Box<dyn FnOnce(&mut InitBindingArgs)>,
            WIN_YES,
        ),
        (
            Box::new(|a: &mut InitBindingArgs| {
                a.value_kind = ValueKind::Uint256;
                a.rule_op = RuleOp::Lt;
                a.rule_threshold = int256(-1);
            }),
            WIN_YES,
        ),
        (
            Box::new(|a: &mut InitBindingArgs| {
                a.value_kind = ValueKind::Word;
                a.rule_op = RuleOp::Eq;
                a.rule_threshold = int256(ECB_VALUE);
            }),
            WIN_YES,
        ),
        (
            Box::new(|a: &mut InitBindingArgs| {
                a.value_kind = ValueKind::Word;
                a.rule_op = RuleOp::Eq;
                a.rule_threshold = int256(ECB_VALUE + 1);
            }),
            WIN_NO,
        ),
    ] {
        let mut l = live_market(edit);
        let c = l.env.funded(1);
        let ix = resolve_ix(&l, &c, l.att.clone());
        l.env.ok(&[ix], &[&c]);
        assert_eq!(l.env.market(&pdas(l.market_id).market).winning_side, want);
    }
}

#[test]
fn fallback_cannot_overturn_an_oracle_resolution() {
    let fb = Keypair::new();
    let fb_key = fb.pubkey();
    let mut l = live_market(|a| {
        a.fallback_resolver = fb_key;
        a.fallback_after = a.observe_after + 86_400;
    });
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    l.env.ok(&[ix], &[&c]);
    l.env.svm.airdrop(&fb_key, SOL).unwrap();
    let after = l.env.binding(&pdas(l.market_id).binding).fallback_after;
    l.env.set_time(after);
    let fx = ix_fallback_resolve(&fb_key, l.market_id, OutcomeSide::No);
    expect_resolver_err(l.env.send(&[fx], &[&fb]), E::AlreadyResolved);
    assert_eq!(
        l.env.market(&pdas(l.market_id).market).winning_side,
        WIN_YES
    );
}

#[test]
fn claim_pays_only_the_creator_in_the_fee_mint() {
    let mut l = live_market(|_| {});
    let mint = l.env.collateral_mint;
    let p = pdas(l.market_id);
    let fee = ata(&p.auth, &mint);
    let c = l.env.funded(1);

    // Nothing to claim: a no-op, not an error.
    let mine = Pubkey::new_unique();
    l.env.put_token_account(mine, &l.creator.pubkey(), &mint, 0);
    l.env.ok(
        &[ix_claim_creator_fees(
            &c.pubkey(),
            l.market_id,
            &mint,
            &mine,
        )],
        &[&c],
    );

    l.env.put_token_account(fee, &p.auth, &mint, 1_000);
    let thief = Pubkey::new_unique();
    l.env.put_token_account(thief, &c.pubkey(), &mint, 0);
    expect_anchor_err(
        l.env.send(
            &[ix_claim_creator_fees(
                &c.pubkey(),
                l.market_id,
                &mint,
                &thief,
            )],
            &[&c],
        ),
        AnchorError::ConstraintTokenOwner,
    );
    let other_mint = Pubkey::new_unique();
    let wrong_mint = Pubkey::new_unique();
    l.env
        .put_token_account(wrong_mint, &l.creator.pubkey(), &other_mint, 0);
    expect_anchor_err(
        l.env.send(
            &[ix_claim_creator_fees(
                &c.pubkey(),
                l.market_id,
                &mint,
                &wrong_mint,
            )],
            &[&c],
        ),
        AnchorError::ConstraintTokenMint,
    );
    l.env.ok(
        &[ix_claim_creator_fees(
            &c.pubkey(),
            l.market_id,
            &mint,
            &mine,
        )],
        &[&c],
    );
    assert_eq!(l.env.token_amount(&mine), 1_000);
    assert_eq!(l.env.token_amount(&fee), 0);
}

#[test]
fn a_foreign_group_cannot_adopt_our_market() {
    // pm-AMM `resolve_group_leg` is permissionless once a group resolves. If a stranger could attach
    // our market to their group, they could resolve it without the oracle. Every attach condition
    // but the authority holds here (same end_ts, 2 legs, seeded at 5000 bps).
    let mut env = Env::new();
    let id = 27;
    let (creator, end_ts) = ready_binding(&mut env, id);
    let mint = env.collateral_mint;
    env.ok(
        &[ix_create_market(
            &creator.pubkey(),
            id,
            &mint,
            create_args(),
        )],
        &[&creator],
    );
    let p = pdas(id);
    let attacker = env.funded(10);
    let group_id = 77u64;
    let group = Pubkey::find_program_address(
        &[b"group", &group_id.to_le_bytes()],
        &molpha_resolver::pm_amm::ID,
    )
    .0;
    env.ok(
        &[ix_pm_initialize_group(
            &attacker.pubkey(),
            group_id,
            end_ts,
            2,
        )],
        &[&attacker],
    );
    let r = env.send(
        &[ix_pm_attach_leg(&attacker.pubkey(), &group, &p.market, 0)],
        &[&attacker],
    );
    let f = r.expect_err("pm-AMM must refuse to attach a market the group authority does not own");
    println!(
        "attach refused: {:?}\n{}",
        f.err,
        f.meta
            .logs
            .iter()
            .filter(|l| l.contains("Error"))
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
    assert_eq!(
        custom_code(&f),
        Some(6008),
        "pm-AMM Unauthorized on `market`"
    );
    assert_eq!(env.market(&p.market).group, Pubkey::default());
}

#[test]
fn compute_budgets() {
    let mut l = live_market(|_| {});
    let c = l.env.funded(1);
    let ix = resolve_ix(&l, &c, l.att.clone());
    let meta = l.env.ok(&[ix], &[&c]);
    assert!(
        meta.compute_units_consumed < 100_000,
        "resolve used {} CU",
        meta.compute_units_consumed
    );

    let mut env = Env::new();
    let id = 26;
    let (creator, _) = ready_binding(&mut env, id);
    let mint = env.collateral_mint;
    let meta = env.ok(
        &[ix_create_market(
            &creator.pubkey(),
            id,
            &mint,
            create_args(),
        )],
        &[&creator],
    );
    assert!(
        meta.compute_units_consumed < 200_000,
        "create_market used {} CU",
        meta.compute_units_consumed
    );
}

// ---------- v1 transactions (SIMD-0385, live on devnet and mainnet) ----------

/// The HL candle binding with its whole 854-byte preimage (too large for a legacy transaction).
fn hl_one_shot_args(env: &mut Env, id: u64) -> InitBindingArgs {
    let hl = hl_rounds();
    let end_ts = hl.candle_start_secs + 60;
    env.set_time(end_ts - 400);
    InitBindingArgs {
        market_id: id,
        end_ts,
        source_id: keccak(&hl.canonical),
        source_preimage: hl.canonical.clone(),
        value_kind: ValueKind::Int256,
        rule_op: RuleOp::Gt,
        rule_threshold: int256(725_000),
        min_signatures: 3,
        observe_after: end_ts + 60,
        observe_before: 0,
        fallback_resolver: FALLBACK_KEY,
        fallback_after: end_ts + 60 + 86_400,
        void_values: vec![],
    }
}

#[test]
fn one_v1_transaction_binds_and_creates_the_market() {
    let mut env = Env::new();
    let id = 41;
    let args = hl_one_shot_args(&mut env, id);
    let creator = env.funded(10);
    let mint = env.collateral_mint;
    let ixs = [
        ix_init_binding(&creator.pubkey(), id, args),
        ix_create_market(&creator.pubkey(), id, &mint, create_args()),
    ];
    let (r, size) = env.send_v1(&ixs, &[&creator], 400_000);
    println!("init_binding (854 B preimage) + create_market as one v1 tx: {size} bytes");
    assert!(
        size > 1232,
        "this pair does not fit a legacy transaction ({size} B)"
    );
    assert!(size <= 4096, "v1 limit ({size} B)");
    let meta = r.unwrap_or_else(|f| panic!("{:?}\n{}", f.err, f.meta.logs.join("\n")));
    println!("CU: {}", meta.compute_units_consumed);

    let p = pdas(id);
    assert_eq!(env.binding(&p.binding).status, BindingStatus::Live);
    assert_eq!(
        env.binding(&p.binding).source_preimage,
        hl_rounds().canonical
    );
    assert_eq!(env.market(&p.market).authority, p.auth);
    assert_eq!(env.lamports(&p.auth), 0);

    // And the market resolves from the live rounds as before.
    let hl = hl_rounds();
    let att = &hl.rounds[0];
    env.set_time((att.payload.timestamp / 1000) as i64 + 2);
    let reg = env.account(&env.registry).unwrap();
    let ck = coalition_key_from_registry(&reg.data, att);
    let c = env.funded(1);
    let registry = env.registry;
    env.ok(
        &[ix_resolve(&c.pubkey(), id, &registry, att.clone(), ck)],
        &[&c],
    );
    assert_eq!(env.market(&p.market).winning_side, WIN_YES);
}

#[test]
fn a_failed_create_leaves_no_binding_behind() {
    // Atomic: when create_market fails, init_binding in the same transaction is undone too, so
    // there is no window in which a stranger can take the market id after the binding lands.
    let mut env = Env::new();
    let id = 42;
    let args = hl_one_shot_args(&mut env, id);
    let creator = env.funded(10);
    let mint = env.collateral_mint;
    let mut broke = create_args();
    broke.rent_budget = 0; // the auth PDA cannot pay pm-AMM's rent
    let ixs = [
        ix_init_binding(&creator.pubkey(), id, args),
        ix_create_market(&creator.pubkey(), id, &mint, broke),
    ];
    let (r, _) = env.send_v1(&ixs, &[&creator], 400_000);
    assert!(r.is_err());
    assert!(
        env.account(&pdas(id).binding).is_none(),
        "binding rolled back with the failed create"
    );
    assert!(env.account(&pdas(id).market).is_none());
}

#[test]
fn the_largest_binding_and_create_fit_one_v1_transaction() {
    // MAX_PREIMAGE_LEN (2048) in one chunk, 4 void values, plus create_market: size only.
    let mut env = Env::new();
    let id = 43;
    let mut args = hl_one_shot_args(&mut env, id);
    let pre = vec![b'x'; 2048];
    args.source_id = keccak(&pre);
    args.source_preimage = pre;
    args.void_values = vec![[0xff; 32]; 4];
    let creator = Keypair::new();
    let mint = env.collateral_mint;
    let ixs = [
        ix_init_binding(&creator.pubkey(), id, args),
        ix_create_market(&creator.pubkey(), id, &mint, create_args()),
    ];
    let (_, size) = v1_transaction(&ixs, &[&creator], env.svm.latest_blockhash(), 400_000);
    println!("largest binding + create_market as one v1 tx: {size} bytes");
    assert!(size <= 4096, "{size} B");
}

#[test]
fn keeper_built_v1_create_matches_and_runs() {
    let mut env = Env::new();
    let creator = env.funded(10);
    let (id, mint, ixs, kit_size) = keeper_create_v1(&creator.pubkey());
    env.svm
        .set_account(mint, mint_account(&env.mint_authority.pubkey(), 6))
        .unwrap();
    let args = hl_one_shot_args(&mut env, id);
    let rust = [
        ix_init_binding(&creator.pubkey(), id, args),
        ix_create_market(&creator.pubkey(), id, &mint, create_args()),
    ];
    for (ts, rs) in ixs.iter().zip(rust.iter()) {
        assert_eq!(ts.program_id, rs.program_id);
        assert_eq!(ts.accounts, rs.accounts, "account metas");
        assert_eq!(ts.data, rs.data, "instruction data");
    }
    let (r, size) = env.send_v1(&ixs, &[&creator], 400_000);
    assert_eq!(
        size, kit_size,
        "@solana/kit and solana-message agree on the v1 wire size"
    );
    r.unwrap_or_else(|f| panic!("{:?}\n{}", f.err, f.meta.logs.join("\n")));
    assert_eq!(env.binding(&pdas(id).binding).status, BindingStatus::Live);
}

#[test]
fn create_and_seed_liquidity_in_one_v1_transaction() {
    // What `pnpm create-market --liquidity` sends: init_binding + create_market + pm-AMM
    // deposit_liquidity, so the market is tradable as soon as it exists.
    let mut env = Env::new();
    let id = 44;
    let args = hl_one_shot_args(&mut env, id);
    let creator = env.funded(10);
    let mint = env.collateral_mint;
    let user = ata(&creator.pubkey(), &mint);
    env.put_token_account(user, &creator.pubkey(), &mint, 500_000_000);
    let ixs = [
        ix_init_binding(&creator.pubkey(), id, args),
        ix_create_market(&creator.pubkey(), id, &mint, create_args()),
        ix_pm_deposit(&creator.pubkey(), id, &mint, &user, 100_000_000),
    ];
    // 800k = CREATE_WITH_LIQUIDITY_CU_LIMIT in keeper/src/market.ts.
    let (r, size) = env.send_v1(&ixs, &[&creator], 800_000);
    let meta = r.unwrap_or_else(|f| panic!("{:?}\n{}", f.err, f.meta.logs.join("\n")));
    println!(
        "create + 100 USDC liquidity: {size} bytes, {} CU",
        meta.compute_units_consumed
    );
    assert!(size <= 4096);
    assert_eq!(env.token_amount(&pdas(id).vault), 100_000_000);
    assert_eq!(env.token_amount(&user), 400_000_000);
    assert_eq!(env.binding(&pdas(id).binding).status, BindingStatus::Live);
}

// ---------- Chunked creation for wallets without v1 (begin_binding + append_preimage) ----------

/// First chunk of `begin_binding` in the legacy flow; the app uses the same split.
const FIRST_CHUNK: usize = 700;

/// The HL binding split for legacy transactions: begin (first chunk), append (rest), create.
fn hl_chunked(
    env: &mut Env,
    id: u64,
    creator: &Keypair,
) -> (Vec<Instruction>, Instruction, Instruction) {
    let mut args = hl_one_shot_args(env, id);
    let whole = std::mem::take(&mut args.source_preimage);
    let total = whole.len() as u16;
    args.source_preimage = whole[..FIRST_CHUNK].to_vec();
    let begin = ix_begin_binding(&creator.pubkey(), id, total, args);
    let append = ix_append_preimage(&creator.pubkey(), id, whole[FIRST_CHUNK..].to_vec());
    let create = ix_create_market(&creator.pubkey(), id, &env.collateral_mint, create_args());
    (vec![begin], append, create)
}

#[test]
fn legacy_transactions_bind_and_create_the_hl_market() {
    let mut env = Env::new();
    let id = 61;
    let creator = env.funded(10);
    let (begin, append, create) = hl_chunked(&mut env, id, &creator);
    let tx1 = legacy_size(&begin, &creator);
    let tx2 = legacy_size(&[append.clone(), create.clone()], &creator);
    println!("legacy flow, 854 B preimage: begin_binding({FIRST_CHUNK} B)={tx1} B, append+create_market={tx2} B");
    assert!(tx1 <= 1232 && tx2 <= 1232, "both fit a legacy transaction");

    env.ok(&begin, &[&creator]);
    let p = pdas(id);
    let b = env.binding(&p.binding);
    assert_eq!(b.status, BindingStatus::Writing);
    assert_eq!(b.source_preimage.len(), FIRST_CHUNK);
    // Allocated for the whole preimage from the start: never resized.
    assert_eq!(
        env.account(&p.binding).unwrap().data.len(),
        molpha_resolver::state::Binding::space(hl_rounds().canonical.len(), 0)
    );

    env.ok(&[append, create], &[&creator]);
    let b = env.binding(&p.binding);
    assert_eq!(b.status, BindingStatus::Live);
    assert_eq!(b.source_preimage, hl_rounds().canonical);
    assert_eq!(env.market(&p.market).authority, p.auth);

    // Resolves from the live rounds exactly like a v1-created market.
    let hl = hl_rounds();
    let att = &hl.rounds[0];
    env.set_time((att.payload.timestamp / 1000) as i64 + 2);
    let reg = env.account(&env.registry).unwrap();
    let ck = coalition_key_from_registry(&reg.data, att);
    let c = env.funded(1);
    let registry = env.registry;
    env.ok(
        &[ix_resolve(&c.pubkey(), id, &registry, att.clone(), ck)],
        &[&c],
    );
    assert_eq!(env.market(&p.market).winning_side, WIN_YES);
}

#[test]
fn a_writing_binding_takes_only_its_creators_exact_bytes() {
    let mut env = Env::new();
    let id = 62;
    let creator = env.funded(10);
    let (begin, append, create) = hl_chunked(&mut env, id, &creator);
    env.ok(&begin, &[&creator]);
    let rest = hl_rounds().canonical[FIRST_CHUNK..].to_vec();

    // No market while the preimage is incomplete.
    expect_resolver_err(env.send(&[create], &[&creator]), E::BadBindingStatus);
    // A stranger cannot append.
    let stranger = env.funded(1);
    let mut foreign = ix_append_preimage(&stranger.pubkey(), id, rest.clone());
    foreign.accounts[0].pubkey = stranger.pubkey();
    expect_anchor_err(
        env.send(&[foreign], &[&stranger]),
        AnchorError::ConstraintHasOne,
    );
    // Past the allocated length.
    let mut long = rest.clone();
    long.push(b' ');
    expect_resolver_err(
        env.send(
            &[ix_append_preimage(&creator.pubkey(), id, long)],
            &[&creator],
        ),
        E::BadPreimageLength,
    );
    // The right length with a wrong byte fails the keccak and changes nothing.
    let mut wrong = rest.clone();
    wrong[0] ^= 1;
    expect_resolver_err(
        env.send(
            &[ix_append_preimage(&creator.pubkey(), id, wrong)],
            &[&creator],
        ),
        E::SourceIdMismatch,
    );
    assert_eq!(
        env.binding(&pdas(id).binding).source_preimage.len(),
        FIRST_CHUNK
    );
    // In pieces is fine; the last piece makes it Ready.
    let (a, b) = rest.split_at(10);
    env.ok(
        &[ix_append_preimage(&creator.pubkey(), id, a.to_vec())],
        &[&creator],
    );
    assert_eq!(
        env.binding(&pdas(id).binding).status,
        BindingStatus::Writing
    );
    env.ok(
        &[ix_append_preimage(&creator.pubkey(), id, b.to_vec())],
        &[&creator],
    );
    assert_eq!(env.binding(&pdas(id).binding).status, BindingStatus::Ready);
    // A Ready binding takes no more bytes.
    expect_resolver_err(
        env.send(
            &[ix_append_preimage(&creator.pubkey(), id, vec![b' '])],
            &[&creator],
        ),
        E::BadBindingStatus,
    );
    drop(append);
}

#[test]
fn begin_binding_checks_lengths_and_terms_and_a_writing_binding_closes() {
    let mut env = Env::new();
    let creator = env.funded(10);
    let id = 63;
    let mut args = hl_one_shot_args(&mut env, id);
    let whole = std::mem::take(&mut args.source_preimage);

    // First chunk longer than the declared total, or a total over the cap.
    let mut a = args.clone();
    a.source_preimage = whole.clone();
    expect_resolver_err(
        env.send(
            &[ix_begin_binding(&creator.pubkey(), id, 10, a)],
            &[&creator],
        ),
        E::BadPreimageLength,
    );
    let mut a = args.clone();
    a.source_preimage = whole[..10].to_vec();
    expect_resolver_err(
        env.send(
            &[ix_begin_binding(&creator.pubkey(), id, 2049, a)],
            &[&creator],
        ),
        E::BadPreimageLength,
    );
    // Same term checks as init_binding.
    let mut a = args.clone();
    a.source_preimage = whole[..10].to_vec();
    a.min_signatures = 1;
    expect_resolver_err(
        env.send(
            &[ix_begin_binding(
                &creator.pubkey(),
                id,
                whole.len() as u16,
                a,
            )],
            &[&creator],
        ),
        E::MinSignaturesTooLow,
    );
    // The whole preimage in begin_binding is Ready at once.
    let mut a = args.clone();
    a.source_preimage = whole.clone();
    env.ok(
        &[ix_begin_binding(
            &creator.pubkey(),
            id,
            whole.len() as u16,
            a,
        )],
        &[&creator],
    );
    assert_eq!(env.binding(&pdas(id).binding).status, BindingStatus::Ready);

    // A binding left Writing is closed by its creator, rent back.
    let id2 = 64;
    let mut a = hl_one_shot_args(&mut env, id2);
    a.source_preimage = whole[..FIRST_CHUNK].to_vec();
    env.ok(
        &[ix_begin_binding(
            &creator.pubkey(),
            id2,
            whole.len() as u16,
            a,
        )],
        &[&creator],
    );
    let before = env.lamports(&creator.pubkey());
    let rent = env.lamports(&pdas(id2).binding);
    env.ok(&[ix_close_binding(&creator.pubkey(), id2)], &[&creator]);
    assert!(env.account(&pdas(id2).binding).is_none());
    assert!(env.lamports(&creator.pubkey()) + 10_000 >= before + rent);
}

#[test]
fn app_built_legacy_create_runs() {
    // The browser's fallback for wallets without v1: the same market as two legacy transactions.
    let mut env = Env::new();
    let creator = env.funded(10);
    let (id, mint, txs) = app_create_legacy(&creator.pubkey());
    env.svm
        .set_account(mint, mint_account(&env.mint_authority.pubkey(), 6))
        .unwrap();
    // Same bytes as the Rust builders (begin with the first 700 bytes, then append + create).
    let mut args = hl_one_shot_args(&mut env, id);
    let whole = std::mem::take(&mut args.source_preimage);
    args.source_preimage = whole[..FIRST_CHUNK].to_vec();
    let rust = [
        ix_begin_binding(&creator.pubkey(), id, whole.len() as u16, args),
        ix_append_preimage(&creator.pubkey(), id, whole[FIRST_CHUNK..].to_vec()),
        ix_create_market(&creator.pubkey(), id, &mint, create_args()),
    ];
    let ts: Vec<&Instruction> = txs.iter().flat_map(|(_, ixs)| ixs.iter()).collect();
    assert_eq!(ts.len(), rust.len());
    for (t, r) in ts.iter().zip(rust.iter()) {
        assert_eq!(t.accounts, r.accounts, "account metas");
        assert_eq!(t.data, r.data, "instruction data");
    }
    for (size, ixs) in &txs {
        assert!(*size <= 1232, "legacy limit ({size} B)");
        env.ok(ixs, &[&creator]);
    }
    let b = env.binding(&pdas(id).binding);
    assert_eq!(b.status, BindingStatus::Live);
    assert_eq!(b.source_preimage, hl_rounds().canonical);
}
