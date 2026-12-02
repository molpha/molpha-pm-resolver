use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::{constants::*, state::Binding};

#[derive(Accounts)]
pub struct ClaimCreatorFees<'info> {
    pub caller: Signer<'info>,

    #[account(seeds = [BINDING_SEED, binding.market.as_ref()], bump = binding.bump)]
    pub binding: Box<Account<'info, Binding>>,

    /// CHECK: PDA that owns the fee account; signs the transfer.
    #[account(seeds = [AUTH_SEED, binding.market.as_ref()], bump = binding.auth_bump)]
    pub auth: UncheckedAccount<'info>,

    #[account(mut, token::authority = auth)]
    pub auth_fee_account: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::authority = binding.creator,
        token::mint = auth_fee_account.mint,
    )]
    pub creator_token_account: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn claim_creator_fees(ctx: Context<ClaimCreatorFees>) -> Result<()> {
    let accs = &ctx.accounts;
    let amount = accs.auth_fee_account.amount;
    if amount == 0 {
        return Ok(());
    }
    let market = accs.binding.market;
    let auth_seeds: &[&[u8]] = &[AUTH_SEED, market.as_ref(), &[accs.binding.auth_bump]];
    token::transfer(
        CpiContext::new_with_signer(
            accs.token_program.key(),
            Transfer {
                from: accs.auth_fee_account.to_account_info(),
                to: accs.creator_token_account.to_account_info(),
                authority: accs.auth.to_account_info(),
            },
            &[auth_seeds],
        ),
        amount,
    )
}
