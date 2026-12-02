use anchor_lang::prelude::*;

use crate::{
    constants::BINDING_SEED,
    errors::ResolverError,
    instructions::init_binding::finalize_if_complete,
    state::{Binding, BindingStatus},
};

#[derive(Accounts)]
pub struct AppendPreimage<'info> {
    pub creator: Signer<'info>,

    #[account(
        mut,
        has_one = creator,
        seeds = [BINDING_SEED, binding.market.as_ref()],
        bump = binding.bump,
        constraint = binding.status == BindingStatus::Writing @ ResolverError::BadBindingStatus,
    )]
    pub binding: Box<Account<'info, Binding>>,
}

pub fn append_preimage(ctx: Context<AppendPreimage>, chunk: Vec<u8>) -> Result<()> {
    let binding = &mut ctx.accounts.binding;
    require!(
        !chunk.is_empty()
            && binding.source_preimage.len().saturating_add(chunk.len())
                <= binding.preimage_len as usize,
        ResolverError::BadPreimageLength
    );
    binding.source_preimage.extend_from_slice(&chunk);
    finalize_if_complete(binding)
}
