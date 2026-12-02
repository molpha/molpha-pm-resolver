use anchor_lang::prelude::*;

use crate::{
    constants::*,
    errors::ResolverError,
    events::FallbackResolved,
    instructions::resolve::cpi_resolve_market,
    pm_amm::{accounts::Market, program::PmAmm},
    state::{Binding, BindingStatus, OutcomeSide},
};

#[derive(Accounts)]
pub struct FallbackResolve<'info> {
    pub resolver: Signer<'info>,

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

    pub pm_amm_program: Program<'info, PmAmm>,
}

pub fn fallback_resolve(ctx: Context<FallbackResolve>, side: OutcomeSide) -> Result<()> {
    let accs = &ctx.accounts;
    let binding = &accs.binding;
    require!(
        binding.status == BindingStatus::Live && accs.market.authority == accs.auth.key(),
        ResolverError::MarketMismatch
    );
    require!(
        binding.has_fallback() && binding.fallback_resolver == accs.resolver.key(),
        ResolverError::NotFallbackResolver
    );
    require!(
        Clock::get()?.unix_timestamp >= binding.fallback_after,
        ResolverError::FallbackNotOpen
    );
    require!(!accs.market.resolved, ResolverError::AlreadyResolved);

    cpi_resolve_market(
        &accs.pm_amm_program,
        &accs.auth,
        &accs.market.to_account_info(),
        binding.auth_bump,
        side,
    )?;
    emit!(FallbackResolved {
        market: accs.market.key(),
        side,
        resolver: accs.resolver.key(),
    });
    Ok(())
}
