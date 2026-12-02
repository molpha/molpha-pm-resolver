use anchor_lang::prelude::*;
use molpha_verifier::{
    solana::{verify_attestation, RegistryAccount, PROGRAM_ID as MOLPHA_PROGRAM_ID, REGISTRY_SEED_PREFIX},
    Attestation, CoalitionKey,
};

use crate::{
    constants::*,
    errors::ResolverError,
    events::Resolved,
    pm_amm::{self, accounts::Market, program::PmAmm},
    rule,
    state::{Binding, BindingStatus, OutcomeSide},
};

#[derive(Accounts)]
pub struct Resolve<'info> {
    pub cranker: Signer<'info>,

    #[account(
        has_one = market,
        seeds = [BINDING_SEED, market.key().as_ref()],
        bump = binding.bump,
    )]
    pub binding: Box<Account<'info, Binding>>,

    /// CHECK: PDA that is `market.authority`; signs the CPI.
    #[account(seeds = [AUTH_SEED, market.key().as_ref()], bump = binding.auth_bump)]
    pub auth: UncheckedAccount<'info>,

    #[account(mut)]
    pub market: Box<Account<'info, Market>>,

    /// CHECK: owner, discriminator and version checked by `molpha_verifier`; canonical PDA and
    /// liveness at the clock checked here.
    pub registry: UncheckedAccount<'info>,

    pub pm_amm_program: Program<'info, PmAmm>,
}

pub fn resolve(
    ctx: Context<Resolve>,
    attestation: Attestation,
    coalition_key: CoalitionKey,
) -> Result<()> {
    let accs = &ctx.accounts;
    let binding = &accs.binding;
    let now = Clock::get()?.unix_timestamp;
    let payload = &attestation.payload;

    // 1. The market is ours and still open.
    require!(
        binding.status == BindingStatus::Live && accs.market.authority == accs.auth.key(),
        ResolverError::MarketMismatch
    );
    require!(!accs.market.resolved, ResolverError::AlreadyResolved);

    // 2. A canonical Molpha registry that is live now (a retired key set could backdate rounds).
    {
        let registry = RegistryAccount::load(&accs.registry).map_err(|e| {
            msg!("molpha verifier: {}", e.code());
            error!(ResolverError::InvalidRegistry)
        })?;
        let canonical = Pubkey::create_program_address(
            &[
                REGISTRY_SEED_PREFIX,
                &registry.version().to_le_bytes(),
                &[registry.bump()],
            ],
            &MOLPHA_PROGRAM_ID,
        )
        .map_err(|_| error!(ResolverError::InvalidRegistry))?;
        require!(
            canonical == accs.registry.key() && registry.is_active_at(now),
            ResolverError::InvalidRegistry
        );
    }

    // 3-5. Source, threshold and time policy.
    require!(payload.source_id == binding.source_id, ResolverError::WrongSource);
    require!(
        payload.signatures_required >= binding.min_signatures,
        ResolverError::BelowMinSignatures
    );
    let round_secs = i64::try_from(payload.timestamp_secs()).unwrap_or(i64::MAX);
    require!(
        round_secs >= binding.observe_after,
        ResolverError::ObservedTooEarly
    );
    require!(
        round_secs <= now.saturating_add(MAX_FUTURE_DRIFT_SECS),
        ResolverError::TimestampInFuture
    );

    // 6. The threshold signature.
    verify_attestation(&attestation, &accs.registry, Some(&coalition_key)).map_err(|e| {
        msg!("molpha verifier: {}", e.code());
        error!(ResolverError::InvalidAttestation)
    })?;

    // 7. A policy fallback is "no result", never a side.
    require!(
        !binding.void_values.contains(&payload.value),
        ResolverError::FallbackValue
    );

    // 8. The rule decides the side.
    let side = if rule::evaluate(
        binding.value_kind,
        binding.rule_op,
        &payload.value,
        &binding.rule_threshold,
    ) {
        OutcomeSide::Yes
    } else {
        OutcomeSide::No
    };

    // 9. pm-AMM re-checks `now >= end_ts` and that the market is unresolved.
    cpi_resolve_market(
        &accs.pm_amm_program,
        &accs.auth,
        &accs.market.to_account_info(),
        binding.auth_bump,
        side,
    )?;

    emit!(Resolved {
        market: accs.market.key(),
        source_id: payload.source_id,
        value: payload.value,
        timestamp_ms: payload.timestamp,
        registry_version: payload.registry_version,
        signatures_required: payload.signatures_required,
        side,
        cranker: accs.cranker.key(),
    });
    Ok(())
}

pub(crate) fn cpi_resolve_market<'info>(
    pm_amm_program: &Program<'info, PmAmm>,
    auth: &AccountInfo<'info>,
    market: &AccountInfo<'info>,
    auth_bump: u8,
    side: OutcomeSide,
) -> Result<()> {
    let market_key = market.key();
    let auth_seeds: &[&[u8]] = &[AUTH_SEED, market_key.as_ref(), &[auth_bump]];
    pm_amm::cpi::resolve_market(
        CpiContext::new_with_signer(
            pm_amm_program.key(),
            pm_amm::cpi::accounts::ResolveMarket {
                signer: auth.clone(),
                market: market.clone(),
            },
            &[auth_seeds],
        ),
        match side {
            OutcomeSide::Yes => pm_amm::types::Side::Yes,
            OutcomeSide::No => pm_amm::types::Side::No,
        },
    )
}
