use anchor_lang::prelude::*;
use molpha_verifier::{
    solana::{
        verify_attestation, RegistryAccount, PROGRAM_ID as MOLPHA_PROGRAM_ID, REGISTRY_SEED_PREFIX,
    },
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
        constraint = binding.status == BindingStatus::Live @ ResolverError::BadBindingStatus,
    )]
    pub binding: Box<Account<'info, Binding>>,

    /// CHECK: PDA that is `market.authority`; signs the CPI.
    #[account(seeds = [AUTH_SEED, market.key().as_ref()], bump = binding.auth_bump)]
    pub auth: UncheckedAccount<'info>,

    /// Owned by pm-AMM (`Account` checks it), ours, and still open.
    #[account(
        mut,
        constraint = market.authority == auth.key() @ ResolverError::MarketMismatch,
        constraint = !market.resolved @ ResolverError::AlreadyResolved,
    )]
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

    // 1. Live binding, our market, still open: account constraints.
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
    require!(
        payload.source_id == binding.source_id,
        ResolverError::WrongSource
    );
    // The floor counts node signers only: the verifier lets one data-provider bit count toward
    // the quorum, and a provider is not pinned to this binding's source.
    require!(
        payload.signatures_required >= binding.min_signatures
            && node_signers(&attestation.signature.signers_bitmap)
                >= u32::from(binding.min_signatures),
        ResolverError::BelowMinSignatures
    );
    let round_secs = i64::try_from(payload.timestamp_secs()).unwrap_or(i64::MAX);
    require!(
        round_secs >= binding.observe_after,
        ResolverError::ObservedTooEarly
    );
    require!(
        binding.observe_before == 0 || round_secs <= binding.observe_before,
        ResolverError::ObservedTooLate
    );
    require!(
        round_secs <= now.saturating_add(MAX_FUTURE_DRIFT_SECS),
        ResolverError::TimestampInFuture
    );

    // 6. A policy fallback is "no result", never a side (cheap, so before the signature).
    require!(
        !binding.void_values.contains(&payload.value),
        ResolverError::FallbackValue
    );

    // 7. The threshold signature over every field read above.
    verify_attestation(&attestation, &accs.registry, Some(&coalition_key)).map_err(|e| {
        msg!("molpha verifier: {}", e.code());
        error!(ResolverError::InvalidAttestation)
    })?;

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

/// Set node bits (`[0, NODE_SLOTS)`) of a 256-bit big-endian signers bitmap: its last 8 bytes.
pub(crate) fn node_signers(bitmap: &[u8; 32]) -> u32 {
    const _: () = assert!(NODE_SLOTS == 64);
    let mut low = [0u8; 8];
    low.copy_from_slice(&bitmap[32 - NODE_SLOTS / 8..]);
    u64::from_be_bytes(low).count_ones()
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

#[cfg(test)]
mod tests {
    use super::node_signers;

    #[test]
    fn node_signers_ignores_provider_bits() {
        let mut bm = [0u8; 32];
        bm[31] = 0b1_0110; // nodes 1, 2, 4
        assert_eq!(node_signers(&bm), 3);
        bm[23] = 0b1; // provider slot 0 = bit 64
        bm[0] = 0x80; // bit 255
        assert_eq!(node_signers(&bm), 3);
        bm[24] = 0x80; // node 63
        assert_eq!(node_signers(&bm), 4);
    }
}
