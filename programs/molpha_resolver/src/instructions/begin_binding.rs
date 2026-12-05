use anchor_lang::prelude::*;
use solana_keccak_hasher::hashv;

use crate::{
    constants::*,
    errors::ResolverError,
    instructions::init_binding::{check_terms, fill_binding, InitBindingArgs},
    pm_amm,
    state::{Binding, BindingStatus},
};

/// `init_binding` for wallets that cannot sign a v1 transaction: the preimage arrives in chunks.
///
/// The account is allocated for the whole preimage (`preimage_len`) and starts `Writing` with the
/// first chunk in `binding.source_preimage`; `append_preimage` adds the rest. When the last byte
/// lands, the keccak is checked against `source_id` and the binding becomes `Ready`, exactly as
/// `init_binding` leaves it. Same layout as `init_binding`'s accounts: no field records the target
/// length, it is the account size (`Binding::space`).
///
/// The market id is public from this transaction on, before `create_market` lands, so the market
/// can be squatted (see `close_binding`). Send the chunks and `create_market` back to back.
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct BeginBindingArgs {
    /// Total preimage length; `binding.source_preimage` is the first chunk.
    pub preimage_len: u16,
    pub binding: InitBindingArgs,
}

#[derive(Accounts)]
#[instruction(args: BeginBindingArgs)]
pub struct BeginBinding<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,

    /// CHECK: the pm-AMM market PDA for `args.binding.market_id`; must not exist yet.
    #[account(
        seeds = [PM_MARKET_SEED, &args.binding.market_id.to_le_bytes()],
        bump,
        seeds::program = pm_amm::ID,
    )]
    pub market: UncheckedAccount<'info>,

    #[account(
        init,
        payer = creator,
        space = Binding::space(args.preimage_len as usize, args.binding.void_values.len()),
        seeds = [BINDING_SEED, market.key().as_ref()],
        bump,
    )]
    pub binding: Box<Account<'info, Binding>>,

    pub system_program: Program<'info, System>,
}

pub fn begin_binding(ctx: Context<BeginBinding>, args: BeginBindingArgs) -> Result<()> {
    let total = args.preimage_len as usize;
    let chunk = args.binding.source_preimage.len();
    require!(
        (1..=MAX_PREIMAGE_LEN).contains(&total) && (1..=total).contains(&chunk),
        ResolverError::BadPreimageLength
    );
    check_terms(&args.binding, &ctx.accounts.market)?;
    let creator = ctx.accounts.creator.key();
    let market = ctx.accounts.market.key();
    let bump = ctx.bumps.binding;
    let binding = &mut ctx.accounts.binding;
    fill_binding(
        binding,
        market,
        creator,
        bump,
        args.binding,
        BindingStatus::Writing,
    );
    finalize_if_complete(binding, total)
}

/// The preimage length a `Writing` binding was allocated for.
pub(crate) fn target_len(binding: &Account<Binding>) -> usize {
    binding
        .to_account_info()
        .data_len()
        .saturating_sub(Binding::space(0, binding.void_values.len()))
}

/// `Writing` → `Ready` once every byte is in and its keccak is `source_id`.
pub(crate) fn finalize_if_complete(binding: &mut Binding, total: usize) -> Result<()> {
    if binding.source_preimage.len() == total {
        require!(
            hashv(&[binding.source_preimage.as_slice()]).to_bytes() == binding.source_id,
            ResolverError::SourceIdMismatch
        );
        binding.status = BindingStatus::Ready;
    }
    Ok(())
}
