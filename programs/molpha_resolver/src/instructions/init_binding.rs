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
    /// Total preimage length; the first `preimage_chunk.len()` bytes are sent here.
    pub preimage_len: u16,
    pub preimage_chunk: Vec<u8>,
    pub value_kind: ValueKind,
    pub rule_op: RuleOp,
    pub rule_threshold: [u8; 32],
    pub min_signatures: u8,
    pub observe_after: i64,
    pub fallback_resolver: Option<Pubkey>,
    /// Ignored without a fallback resolver.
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
        space = Binding::space(args.preimage_len, args.void_values.len()),
        seeds = [BINDING_SEED, market.key().as_ref()],
        bump,
    )]
    pub binding: Box<Account<'info, Binding>>,

    pub system_program: Program<'info, System>,
}

pub fn init_binding(ctx: Context<InitBinding>, args: InitBindingArgs) -> Result<()> {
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
        args.min_signatures >= MIN_SIGNATURES_FLOOR,
        ResolverError::MinSignaturesTooLow
    );
    require!(
        args.preimage_len >= 1
            && args.preimage_len <= MAX_PREIMAGE_LEN
            && args.preimage_chunk.len() <= args.preimage_len as usize,
        ResolverError::BadPreimageLength
    );
    require!(
        args.void_values.len() <= MAX_VOID_VALUES,
        ResolverError::TooManyVoidValues
    );
    require!(
        args.value_kind != ValueKind::Word || args.rule_op == RuleOp::Eq,
        ResolverError::RuleNotAllowedForKind
    );
    let (fallback_resolver, fallback_after) = match args.fallback_resolver {
        Some(key) => {
            require!(
                key != Pubkey::default()
                    && args.fallback_after
                        >= args.observe_after.saturating_add(MIN_FALLBACK_DELAY_SECS),
                ResolverError::BadFallback
            );
            (key, args.fallback_after)
        }
        None => (Pubkey::default(), 0),
    };
    let market = &ctx.accounts.market;
    require!(
        market.data_is_empty() && market.owner == &System::id(),
        ResolverError::MarketExists
    );

    let market_key = market.key();
    let (_, auth_bump) =
        Pubkey::find_program_address(&[AUTH_SEED, market_key.as_ref()], &crate::ID);

    let binding = &mut ctx.accounts.binding;
    binding.market = market_key;
    binding.creator = ctx.accounts.creator.key();
    binding.source_id = args.source_id;
    binding.market_id = args.market_id;
    binding.end_ts = args.end_ts;
    binding.value_kind = args.value_kind;
    binding.rule_op = args.rule_op;
    binding.rule_threshold = args.rule_threshold;
    binding.min_signatures = args.min_signatures;
    binding.observe_after = args.observe_after;
    binding.fallback_resolver = fallback_resolver;
    binding.fallback_after = fallback_after;
    binding.status = BindingStatus::Writing;
    binding.bump = ctx.bumps.binding;
    binding.auth_bump = auth_bump;
    binding.preimage_len = args.preimage_len;
    binding.void_values = args.void_values;
    binding.source_preimage = args.preimage_chunk;

    finalize_if_complete(binding)
}

/// Once every preimage byte has arrived, check it hashes to the bound source id.
pub(crate) fn finalize_if_complete(binding: &mut Binding) -> Result<()> {
    if binding.source_preimage.len() == binding.preimage_len as usize {
        require!(
            hashv(&[binding.source_preimage.as_slice()]).to_bytes() == binding.source_id,
            ResolverError::SourceIdMismatch
        );
        binding.status = BindingStatus::Ready;
    }
    Ok(())
}
