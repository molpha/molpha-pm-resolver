use anchor_lang::prelude::*;

/// How the 32-byte signed value is read. Set by the source's `output.type`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ValueKind {
    /// `int256`: two's complement, big-endian, scaled by the source's `decimals`.
    Int256,
    /// `uint256`: unsigned big-endian.
    Uint256,
    /// `bool`, `bytes32`, `string32`, `keccak256`: compared for equality only.
    Word,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuleOp {
    Gt,
    Gte,
    Lt,
    Lte,
    Eq,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutcomeSide {
    Yes,
    No,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum BindingStatus {
    /// Preimage still arriving.
    Writing,
    /// Preimage complete and checked; market not created yet.
    Ready,
    /// pm-AMM market created with the auth PDA as authority.
    Live,
}

/// PDA `["binding", market]`. Fixed-size fields first so `source_id` sits at a fixed offset
/// (8 + 32 + 32 = 72) for `getProgramAccounts` memcmp filters.
#[account]
pub struct Binding {
    pub market: Pubkey,
    pub creator: Pubkey,
    pub source_id: [u8; 32],
    pub market_id: u64,
    pub end_ts: i64,
    pub value_kind: ValueKind,
    pub rule_op: RuleOp,
    /// Threshold in the source's value encoding.
    pub rule_threshold: [u8; 32],
    pub min_signatures: u8,
    /// Earliest round time (unix seconds) accepted.
    pub observe_after: i64,
    /// `Pubkey::default()` = no fallback.
    pub fallback_resolver: Pubkey,
    pub fallback_after: i64,
    pub status: BindingStatus,
    pub bump: u8,
    pub auth_bump: u8,
    pub preimage_len: u16,
    /// Signed values that are policy fallbacks, never results.
    pub void_values: Vec<[u8; 32]>,
    /// Canonical Molpha source bytes; `keccak256(source_preimage) == source_id`.
    pub source_preimage: Vec<u8>,
}

impl Binding {
    pub const SOURCE_ID_OFFSET: usize = 8 + 32 + 32;

    pub fn space(preimage_len: u16, void_values: usize) -> usize {
        8 + 32 + 32 + 32 + 8 + 8 + 1 + 1 + 32 + 1 + 8 + 32 + 8 + 1 + 1 + 1 + 2
            + (4 + 32 * void_values)
            + (4 + preimage_len as usize)
    }

    pub fn has_fallback(&self) -> bool {
        self.fallback_resolver != Pubkey::default()
    }
}
