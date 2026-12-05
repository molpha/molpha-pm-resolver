use anchor_lang::{
    prelude::*,
    system_program::{self, Transfer},
    AccountDeserialize,
};
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{Mint, Token, TokenAccount},
};

use crate::{
    constants::*,
    errors::ResolverError,
    events::MarketCreated,
    pm_amm::{self, accounts::Market, program::PmAmm},
    state::{Binding, BindingStatus},
};

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct CreateMarketArgs {
    pub name: String,
    pub initial_price_bps: u16,
    /// Lamports moved into the auth PDA to pay pm-AMM's rent; what is left is swept back.
    pub rent_budget: u64,
}

#[derive(Accounts)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,

    #[account(
        mut,
        has_one = creator,
        has_one = market,
        seeds = [BINDING_SEED, market.key().as_ref()],
        bump = binding.bump,
        constraint = binding.status == BindingStatus::Ready @ ResolverError::BadBindingStatus,
    )]
    pub binding: Box<Account<'info, Binding>>,

    /// System-owned, zero-data PDA that becomes `market.authority` and pays pm-AMM's rent.
    #[account(mut, seeds = [AUTH_SEED, market.key().as_ref()], bump = binding.auth_bump)]
    pub auth: SystemAccount<'info>,

    /// CHECK: created by pm-AMM (address bound by the binding).
    #[account(mut)]
    pub market: UncheckedAccount<'info>,

    pub collateral_mint: Box<Account<'info, Mint>>,

    /// CHECK: pm-AMM checks seeds.
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM checks seeds.
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM checks seeds.
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: Metaplex checks the metadata PDA.
    #[account(mut)]
    pub yes_metadata: UncheckedAccount<'info>,
    /// CHECK: Metaplex checks the metadata PDA.
    #[account(mut)]
    pub no_metadata: UncheckedAccount<'info>,

    /// The auth PDA's collateral account: pm-AMM pays the creator half of swap fees here.
    /// `init_if_needed`: anyone can create an ATA for any owner, so a plain `init` would let a
    /// third party block market creation by creating this account first. Anchor still checks an
    /// existing account is this ATA (mint, authority, token program).
    #[account(
        init_if_needed,
        payer = creator,
        associated_token::mint = collateral_mint,
        associated_token::authority = auth,
        associated_token::token_program = token_program,
    )]
    pub auth_fee_account: Box<Account<'info, TokenAccount>>,

    /// CHECK: address checked.
    #[account(address = MPL_TOKEN_METADATA_ID)]
    pub token_metadata_program: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, PmAmm>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

pub fn create_market(ctx: Context<CreateMarket>, args: CreateMarketArgs) -> Result<()> {
    let accs = &ctx.accounts;
    let market_key = accs.market.key();
    let auth_seeds: &[&[u8]] = &[AUTH_SEED, market_key.as_ref(), &[accs.binding.auth_bump]];
    let signer = &[auth_seeds];

    // 1. Fund the auth PDA: pm-AMM makes `authority` the payer of every account it creates.
    system_program::transfer(
        CpiContext::new(
            accs.system_program.key(),
            Transfer {
                from: accs.creator.to_account_info(),
                to: accs.auth.to_account_info(),
            },
        ),
        args.rent_budget,
    )?;

    // 2. Create the market with the PDA signing as authority.
    pm_amm::cpi::initialize_market(
        CpiContext::new_with_signer(
            accs.pm_amm_program.key(),
            pm_amm::cpi::accounts::InitializeMarket {
                authority: accs.auth.to_account_info(),
                market: accs.market.to_account_info(),
                collateral_mint: accs.collateral_mint.to_account_info(),
                yes_mint: accs.yes_mint.to_account_info(),
                no_mint: accs.no_mint.to_account_info(),
                vault: accs.vault.to_account_info(),
                yes_metadata: accs.yes_metadata.to_account_info(),
                no_metadata: accs.no_metadata.to_account_info(),
                token_metadata_program: accs.token_metadata_program.to_account_info(),
                system_program: accs.system_program.to_account_info(),
                token_program: accs.token_program.to_account_info(),
                rent: accs.rent.to_account_info(),
            },
            signer,
        ),
        accs.binding.market_id,
        accs.binding.end_ts,
        args.name,
        args.initial_price_bps,
    )?;

    // 3. Sweep the PDA back to exactly zero (a non-zero balance below rent-exempt is refused).
    let left = accs.auth.lamports();
    if left > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                accs.system_program.key(),
                Transfer {
                    from: accs.auth.to_account_info(),
                    to: accs.creator.to_account_info(),
                },
                signer,
            ),
            left,
        )?;
    }

    // 4. The market pm-AMM wrote must be the one we bound.
    let market = {
        let data = accs.market.try_borrow_data()?;
        Market::try_deserialize(&mut &data[..])?
    };
    require!(
        market.authority == accs.auth.key()
            && market.market_id == accs.binding.market_id
            && market.end_ts == accs.binding.end_ts,
        ResolverError::MarketMismatch
    );

    let binding = &mut ctx.accounts.binding;
    binding.status = BindingStatus::Live;
    emit!(MarketCreated {
        market: market_key,
        binding: binding.key(),
        creator: binding.creator,
        source_id: binding.source_id,
        end_ts: binding.end_ts,
        observe_after: binding.observe_after,
        observe_before: binding.observe_before,
    });
    Ok(())
}
