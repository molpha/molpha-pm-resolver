use anchor_lang::prelude::*;

use crate::{
    constants::BINDING_SEED,
    errors::ResolverError,
    state::{Binding, BindingStatus},
};

/// Creator: close a binding whose market was never created and return its rent.
///
/// A binding can be stranded: the market id is public once `init_binding` lands, so anyone can
/// call pm-AMM `initialize_market` for that id with their own authority first, and `create_market`
/// then fails for good. A `Live` binding is the market's public record (source, rule, auth bump for
/// fee claims) and is never closed.
#[derive(Accounts)]
pub struct CloseBinding<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,

    #[account(
        mut,
        close = creator,
        has_one = creator,
        seeds = [BINDING_SEED, binding.market.as_ref()],
        bump = binding.bump,
        constraint = binding.status != BindingStatus::Live @ ResolverError::BadBindingStatus,
    )]
    pub binding: Box<Account<'info, Binding>>,
}

pub fn close_binding(_ctx: Context<CloseBinding>) -> Result<()> {
    Ok(())
}
