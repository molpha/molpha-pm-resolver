use anchor_lang::prelude::*;

use crate::state::OutcomeSide;

#[event]
pub struct MarketCreated {
    pub market: Pubkey,
    pub binding: Pubkey,
    pub creator: Pubkey,
    pub source_id: [u8; 32],
    pub end_ts: i64,
    pub observe_after: i64,
    /// 0 = no closing window.
    pub observe_before: i64,
}

/// `migrate_binding` moved a binding to the current layout (no closing window).
#[event]
pub struct BindingMigrated {
    pub binding: Pubkey,
}

#[event]
pub struct Resolved {
    pub market: Pubkey,
    pub source_id: [u8; 32],
    pub value: [u8; 32],
    /// Round time, unix milliseconds.
    pub timestamp_ms: u64,
    pub registry_version: u32,
    pub signatures_required: u8,
    pub side: OutcomeSide,
    pub cranker: Pubkey,
}

#[event]
pub struct FallbackResolved {
    pub market: Pubkey,
    pub side: OutcomeSide,
    pub resolver: Pubkey,
}
