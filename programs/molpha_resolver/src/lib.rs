//! Molpha Resolver: owns pm-AMM markets through a per-market PDA and resolves each one only on a
//! valid Molpha attestation of the source bound at creation.

use anchor_lang::prelude::*;

declare_id!("A18xXEJtBoXnDHVRksVZajBo4YFLyxUqPMExntGwUsj4");

// The generated pm-AMM client has instructions with more than 7 arguments.
#[allow(clippy::too_many_arguments)]
mod pm_amm_client {
    use anchor_lang::prelude::*;
    declare_program!(pm_amm);
}
pub use pm_amm_client::pm_amm;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod rule;
pub mod state;

use instructions::*;
use molpha_verifier::{Attestation, CoalitionKey};
use state::OutcomeSide;

#[program]
pub mod molpha_resolver {
    use super::*;

    /// Creator: bind a future pm-AMM market id to a Molpha source (its whole preimage) and a rule.
    /// Send it with `create_market` in one v1 transaction so both land together.
    pub fn init_binding(ctx: Context<InitBinding>, args: InitBindingArgs) -> Result<()> {
        instructions::init_binding(ctx, args)
    }

    /// Creator: `init_binding` for wallets without v1 transactions: allocate the binding for the
    /// whole preimage and store its first chunk. The binding is `Writing` until the last chunk.
    pub fn begin_binding(ctx: Context<BeginBinding>, args: BeginBindingArgs) -> Result<()> {
        instructions::begin_binding(ctx, args)
    }

    /// Creator: the next preimage chunk of a `Writing` binding; the last one checks the keccak.
    pub fn append_preimage(ctx: Context<AppendPreimage>, chunk: Vec<u8>) -> Result<()> {
        instructions::append_preimage(ctx, chunk)
    }

    /// Creator: close a binding whose market was never created; its rent goes back to the creator.
    pub fn close_binding(ctx: Context<CloseBinding>) -> Result<()> {
        instructions::close_binding(ctx)
    }

    /// Creator: create the pm-AMM market with the auth PDA as `market.authority`.
    pub fn create_market(ctx: Context<CreateMarket>, args: CreateMarketArgs) -> Result<()> {
        instructions::create_market(ctx, args)
    }

    /// Anyone: resolve the market from a valid attestation of its bound source.
    pub fn resolve(
        ctx: Context<Resolve>,
        attestation: Attestation,
        coalition_key: CoalitionKey,
    ) -> Result<()> {
        instructions::resolve(ctx, attestation, coalition_key)
    }

    /// The binding's fallback key, only after `fallback_after` and only while unresolved.
    pub fn fallback_resolve(ctx: Context<FallbackResolve>, side: OutcomeSide) -> Result<()> {
        instructions::fallback_resolve(ctx, side)
    }

    /// Anyone: move a binding created before `observe_before` to the current layout (no window).
    pub fn migrate_binding(ctx: Context<MigrateBinding>) -> Result<()> {
        instructions::migrate_binding(ctx)
    }

    /// Anyone: move the creator fees the auth PDA collected to the creator's token account.
    pub fn claim_creator_fees(ctx: Context<ClaimCreatorFees>) -> Result<()> {
        instructions::claim_creator_fees(ctx)
    }
}
