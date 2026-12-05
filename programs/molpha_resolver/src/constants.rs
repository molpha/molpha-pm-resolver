use anchor_lang::prelude::*;

pub const BINDING_SEED: &[u8] = b"binding";
pub const AUTH_SEED: &[u8] = b"auth";
/// pm-AMM market PDA: `["market", market_id.to_le_bytes()]` under the pm-AMM program.
pub const PM_MARKET_SEED: &[u8] = b"market";

pub const MPL_TOKEN_METADATA_ID: Pubkey =
    Pubkey::from_str_const("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

/// Largest canonical source preimage a binding stores (the protocol cap is 8 KiB).
pub const MAX_PREIMAGE_LEN: usize = 2048;
/// Values a source's policy may sign instead of a result (`fallbackWords`).
pub const MAX_VOID_VALUES: usize = 4;
/// pm-AMM requires `end_ts > now + 300`.
pub const MIN_MARKET_SECS: i64 = 300;
/// `observe_after` must leave the provider this long after close to finalize the data point.
pub const MIN_SETTLE_SECS: i64 = 60;
/// A fallback key may act only this long after `observe_after`.
pub const MIN_FALLBACK_DELAY_SECS: i64 = 86_400;
/// Shortest closing window (`observe_before - observe_after`): one keeper wake-up and one round.
pub const MIN_WINDOW_SECS: i64 = 30;
/// Longest closing window: every second of it is more rounds a cranker can choose a value from.
pub const MAX_WINDOW_SECS: i64 = 3_600;
const _: () = assert!(
    MAX_WINDOW_SECS < MIN_FALLBACK_DELAY_SECS,
    "the fallback must not open inside a window"
);
/// Smallest `min_signatures` a binding accepts: one signer alone would decide the market.
pub const MIN_SIGNATURES_FLOOR: u8 = 2;
/// Node bits are `[0, 64)` of the signers bitmap; `[64, 256)` are data-provider bits.
pub const NODE_SLOTS: usize = 64;
/// Largest amount a round's stamp may run ahead of the chain clock.
pub const MAX_FUTURE_DRIFT_SECS: i64 = 60;
