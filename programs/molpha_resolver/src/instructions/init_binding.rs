use anchor_lang::prelude::*;
use solana_keccak_hasher::hashv;

use crate::{
    constants::*,
    errors::ResolverError,
    pm_amm,
    state::{Binding, BindingStatus, RuleOp, ValueKind},
};

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitBindingArgs {
    pub market_id: u64,
    pub end_ts: i64,
    pub source_id: [u8; 32],
    /// The whole canonical source; `keccak256(source_preimage)` must equal `source_id`.
    pub source_preimage: Vec<u8>,
    pub value_kind: ValueKind,
    pub rule_op: RuleOp,
    pub rule_threshold: [u8; 32],
    pub min_signatures: u8,
    pub observe_after: i64,
    /// Latest round time accepted (inclusive), or 0 for no closing window. When set, at least
    /// `MIN_WINDOW_SECS` and at most `MAX_WINDOW_SECS` after `observe_after`.
    pub observe_before: i64,
    /// Required: pm-AMM standalone markets have no void, so a market whose source stops answering
    /// would otherwise lock its funds for good.
    pub fallback_resolver: Pubkey,
    /// At least `MIN_FALLBACK_DELAY_SECS` after `observe_after`.
    pub fallback_after: i64,
    pub void_values: Vec<[u8; 32]>,
}

#[derive(Accounts)]
#[instruction(args: InitBindingArgs)]
pub struct InitBinding<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,

    /// CHECK: the pm-AMM market PDA for `args.market_id`; must not exist yet.
    #[account(
        seeds = [PM_MARKET_SEED, &args.market_id.to_le_bytes()],
        bump,
        seeds::program = pm_amm::ID,
    )]
    pub market: UncheckedAccount<'info>,

    #[account(
        init,
        payer = creator,
        space = Binding::space(args.source_preimage.len(), args.void_values.len()),
        seeds = [BINDING_SEED, market.key().as_ref()],
        bump,
    )]
    pub binding: Box<Account<'info, Binding>>,

    pub system_program: Program<'info, System>,
}

pub fn init_binding(ctx: Context<InitBinding>, args: InitBindingArgs) -> Result<()> {
    require!(
        !args.source_preimage.is_empty() && args.source_preimage.len() <= MAX_PREIMAGE_LEN,
        ResolverError::BadPreimageLength
    );
    require!(
        hashv(&[args.source_preimage.as_slice()]).to_bytes() == args.source_id,
        ResolverError::SourceIdMismatch
    );
    check_terms(&args, &ctx.accounts.market)?;
    let creator = ctx.accounts.creator.key();
    let market = ctx.accounts.market.key();
    let bump = ctx.bumps.binding;
    fill_binding(
        &mut ctx.accounts.binding,
        market,
        creator,
        bump,
        args,
        BindingStatus::Ready,
    );
    Ok(())
}

/// Every check on the market's terms except the preimage ones (shared with `begin_binding`).
pub(crate) fn check_terms(args: &InitBindingArgs, market: &UncheckedAccount) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(
        args.end_ts > now.saturating_add(MIN_MARKET_SECS),
        ResolverError::EndTooSoon
    );
    require!(
        args.observe_after >= args.end_ts.saturating_add(MIN_SETTLE_SECS),
        ResolverError::ObserveTooEarly
    );
    require!(
        args.observe_before == 0
            || (args.observe_before >= args.observe_after.saturating_add(MIN_WINDOW_SECS)
                && args.observe_before <= args.observe_after.saturating_add(MAX_WINDOW_SECS)),
        ResolverError::BadWindow
    );
    require!(
        args.min_signatures >= MIN_SIGNATURES_FLOOR,
        ResolverError::MinSignaturesTooLow
    );
    require!(
        args.void_values.len() <= MAX_VOID_VALUES,
        ResolverError::TooManyVoidValues
    );
    require!(
        args.value_kind != ValueKind::Word || args.rule_op == RuleOp::Eq,
        ResolverError::RuleNotAllowedForKind
    );
    require!(
        args.fallback_resolver != Pubkey::default()
            && args.fallback_after >= args.observe_after.saturating_add(MIN_FALLBACK_DELAY_SECS),
        ResolverError::BadFallback
    );
    require!(
        market.data_is_empty() && market.owner == &System::id(),
        ResolverError::MarketExists
    );
    Ok(())
}

pub(crate) fn fill_binding(
    binding: &mut Binding,
    market: Pubkey,
    creator: Pubkey,
    bump: u8,
    args: InitBindingArgs,
    status: BindingStatus,
) {
    let (_, auth_bump) = Pubkey::find_program_address(&[AUTH_SEED, market.as_ref()], &crate::ID);
    binding.market = market;
    binding.creator = creator;
    binding.source_id = args.source_id;
    binding.market_id = args.market_id;
    binding.end_ts = args.end_ts;
    binding.value_kind = args.value_kind;
    binding.rule_op = args.rule_op;
    binding.rule_threshold = args.rule_threshold;
    binding.min_signatures = args.min_signatures;
    binding.observe_after = args.observe_after;
    binding.fallback_resolver = args.fallback_resolver;
    binding.fallback_after = args.fallback_after;
    binding.status = status;
    binding.bump = bump;
    binding.auth_bump = auth_bump;
    binding.observe_before = args.observe_before;
    binding.void_values = args.void_values;
    binding.source_preimage = args.source_preimage;
}
