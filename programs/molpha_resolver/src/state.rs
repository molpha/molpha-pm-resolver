use anchor_lang::prelude::*;

/// How the 32-byte signed value is read. Set by the source's `output.type`.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ValueKind {
    /// `int256`: two's complement, big-endian, scaled by the source's `decimals`.
    Int256,
    /// `uint256`: unsigned big-endian.
    Uint256,
    /// `bool`, `bytes32`, `string32`, `keccak256`: compared for equality only.
    Word,
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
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

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum BindingStatus {
    /// Preimage stored and checked; market not created yet.
    Ready,
    /// pm-AMM market created with the auth PDA as authority.
    Live,
    /// `begin_binding`: preimage still arriving (`append_preimage`). Last, so `Ready` = 0 and
    /// `Live` = 1 keep their bytes.
    Writing,
}

/// PDA `["binding", market]`. Fixed-size fields first, so `source_id` and `status` sit at fixed
/// offsets for `getProgramAccounts` memcmp filters (the keeper filters on `status`).
#[account]
#[derive(InitSpace)]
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
    /// May resolve either side once `fallback_after` passes, while the market is unresolved.
    pub fallback_resolver: Pubkey,
    pub fallback_after: i64,
    pub status: BindingStatus,
    pub bump: u8,
    pub auth_bump: u8,
    /// Latest round time (unix seconds, inclusive) accepted; 0 = no closing window. Set for live
    /// sources, which read whatever the value is at round time: only a round inside
    /// `[observe_after, observe_before]` counts. After the status, so the memcmp offsets stay put.
    pub observe_before: i64,
    /// Signed values that are policy fallbacks, never results.
    #[max_len(0)]
    pub void_values: Vec<[u8; 32]>,
    /// Canonical Molpha source bytes; `keccak256(source_preimage) == source_id`.
    #[max_len(0)]
    pub source_preimage: Vec<u8>,
}

impl Binding {
    /// Byte offset of `source_id` (discriminator, market, creator).
    pub const SOURCE_ID_OFFSET: usize = 8 + 32 + 32;
    /// Byte offset of `status`: every field before it is fixed-size.
    pub const STATUS_OFFSET: usize = 8 + 32 + 32 + 32 + 8 + 8 + 1 + 1 + 32 + 1 + 8 + 32 + 8;

    /// Exact account size: `INIT_SPACE` counts both vectors empty (`max_len(0)`, length prefixes
    /// only), so only their contents are added. Accounts are never resized; a `Writing` binding is allocated for
    /// its whole preimage up front (`begin_binding`).
    pub fn space(preimage_len: usize, void_values: usize) -> usize {
        8 + Self::INIT_SPACE + 32 * void_values + preimage_len
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(preimage: Vec<u8>, voids: usize) -> Binding {
        Binding {
            market: Pubkey::new_unique(),
            creator: Pubkey::new_unique(),
            source_id: [7; 32],
            market_id: 1,
            end_ts: 2,
            value_kind: ValueKind::Int256,
            rule_op: RuleOp::Gt,
            rule_threshold: [0; 32],
            min_signatures: 3,
            observe_after: 4,
            fallback_resolver: Pubkey::default(),
            fallback_after: 0,
            status: BindingStatus::Live,
            bump: 255,
            auth_bump: 254,
            observe_before: 5,
            void_values: vec![[9; 32]; voids],
            source_preimage: preimage,
        }
    }

    #[test]
    fn space_is_the_exact_serialized_size() {
        for (len, voids) in [(1usize, 0usize), (613, 1), (2048, 4)] {
            let mut data = Vec::new();
            sample(vec![1; len], voids)
                .try_serialize(&mut data)
                .unwrap();
            assert_eq!(
                data.len(),
                Binding::space(len, voids),
                "len {len}, voids {voids}"
            );
        }
    }

    /// The keeper (`keeper/src/programs.ts`) filters on these offsets.
    #[test]
    fn fixed_offsets() {
        let mut data = Vec::new();
        sample(vec![1; 10], 1).try_serialize(&mut data).unwrap();
        assert_eq!(Binding::SOURCE_ID_OFFSET, 72);
        assert_eq!(Binding::STATUS_OFFSET, 203);
        assert_eq!(&data[Binding::SOURCE_ID_OFFSET..][..32], &[7; 32]);
        assert_eq!(data[Binding::STATUS_OFFSET], BindingStatus::Live as u8);
    }
}
