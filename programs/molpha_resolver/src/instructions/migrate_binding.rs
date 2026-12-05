use anchor_lang::{prelude::*, system_program, Discriminator};

use crate::{errors::ResolverError, events::BindingMigrated, state::Binding};

/// Bytes before the two vectors in the layout without `observe_before`: every fixed field through
/// `auth_bump`. `observe_before` now sits here, so the vectors move up by 8.
pub const LEGACY_PREFIX: usize = Binding::STATUS_OFFSET + 3;
/// What `migrate_binding` adds.
pub const OBSERVE_BEFORE_LEN: usize = 8;

/// Anyone: move a binding created before `observe_before` existed to the current layout, with no
/// closing window (what it had). The payer covers the extra rent. Refuses anything that is not
/// exactly an old-layout `Ready` or `Live` binding, so it cannot run twice on one account.
#[derive(Accounts)]
pub struct MigrateBinding<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    /// CHECK: owned by this program; the layout is checked by hand (`legacy_len`), since the old
    /// layout does not deserialize as `Binding`.
    #[account(mut, owner = crate::ID @ ResolverError::NotLegacyBinding)]
    pub binding: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

/// The length a binding's bytes take when read with `prefix` fixed bytes before the vectors
/// (`u32` count, 32-byte void values, `u32` length, preimage), or `None` if they do not parse.
fn vectors_end(data: &[u8], prefix: usize) -> Option<usize> {
    let u32_at = |at: usize| -> Option<usize> {
        Some(u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?) as usize)
    };
    let voids = u32_at(prefix)?;
    let preimage_at = prefix.checked_add(4)?.checked_add(voids.checked_mul(32)?)?;
    let len = u32_at(preimage_at)?;
    preimage_at.checked_add(4)?.checked_add(len)
}

/// The account's length if it is an old-layout `Ready`/`Live` binding that fills its account
/// exactly and does not also read as a current one; `None` otherwise.
pub fn legacy_len(data: &[u8]) -> Option<usize> {
    if data.len() < LEGACY_PREFIX || &data[..8] != Binding::DISCRIMINATOR {
        return None;
    }
    // `Ready` = 0, `Live` = 1. A `Writing` binding is allocated past its preimage, so its length
    // says nothing; none existed when this shipped.
    if data[Binding::STATUS_OFFSET] > 1 {
        return None;
    }
    let old = vectors_end(data, LEGACY_PREFIX)?;
    let current = vectors_end(data, LEGACY_PREFIX + OBSERVE_BEFORE_LEN);
    (old == data.len() && current != Some(data.len())).then_some(old)
}

/// The same binding in the current layout: `observe_before = 0` inserted before the vectors.
pub fn migrated(data: &[u8]) -> Option<Vec<u8>> {
    let len = legacy_len(data)?;
    let mut out = Vec::with_capacity(len + OBSERVE_BEFORE_LEN);
    out.extend_from_slice(&data[..LEGACY_PREFIX]);
    out.extend_from_slice(&0i64.to_le_bytes());
    out.extend_from_slice(&data[LEGACY_PREFIX..len]);
    Some(out)
}

pub fn migrate_binding(ctx: Context<MigrateBinding>) -> Result<()> {
    let info = ctx.accounts.binding.to_account_info();
    let old_len = legacy_len(&info.try_borrow_data()?).ok_or(ResolverError::NotLegacyBinding)?;
    let new_len = old_len + OBSERVE_BEFORE_LEN;

    let need = Rent::get()?
        .minimum_balance(new_len)
        .saturating_sub(info.lamports());
    if need > 0 {
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                system_program::Transfer {
                    from: ctx.accounts.payer.to_account_info(),
                    to: info.clone(),
                },
            ),
            need,
        )?;
    }
    info.resize(new_len)?;
    {
        let mut data = info.try_borrow_mut_data()?;
        data.copy_within(LEGACY_PREFIX..old_len, LEGACY_PREFIX + OBSERVE_BEFORE_LEN);
        data[LEGACY_PREFIX..LEGACY_PREFIX + OBSERVE_BEFORE_LEN]
            .copy_from_slice(&0i64.to_le_bytes());
    }
    // The result must be a binding this program reads, or the transaction fails as a whole.
    Binding::try_deserialize(&mut &info.try_borrow_data()?[..])?;
    emit!(BindingMigrated {
        binding: info.key()
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{BindingStatus, RuleOp, ValueKind};

    /// `Binding` as it was before `observe_before`, serialized the way Anchor did.
    #[derive(AnchorSerialize)]
    struct Legacy {
        market: Pubkey,
        creator: Pubkey,
        source_id: [u8; 32],
        market_id: u64,
        end_ts: i64,
        value_kind: ValueKind,
        rule_op: RuleOp,
        rule_threshold: [u8; 32],
        min_signatures: u8,
        observe_after: i64,
        fallback_resolver: Pubkey,
        fallback_after: i64,
        status: BindingStatus,
        bump: u8,
        auth_bump: u8,
        void_values: Vec<[u8; 32]>,
        source_preimage: Vec<u8>,
    }

    fn legacy(status: BindingStatus, voids: usize, preimage: usize) -> (Legacy, Vec<u8>) {
        let l = Legacy {
            market: Pubkey::new_unique(),
            creator: Pubkey::new_unique(),
            source_id: [7; 32],
            market_id: 42,
            end_ts: 1_800_000_000,
            value_kind: ValueKind::Int256,
            rule_op: RuleOp::Gte,
            rule_threshold: [3; 32],
            min_signatures: 3,
            observe_after: 1_800_000_060,
            fallback_resolver: Pubkey::new_unique(),
            fallback_after: 1_800_086_460,
            status,
            bump: 251,
            auth_bump: 250,
            void_values: vec![[9; 32]; voids],
            source_preimage: (0..preimage).map(|i| i as u8).collect(),
        };
        let mut data = Binding::DISCRIMINATOR.to_vec();
        l.serialize(&mut data).unwrap();
        (l, data)
    }

    #[test]
    fn legacy_prefix_matches_the_old_struct() {
        let (_, data) = legacy(BindingStatus::Live, 0, 0);
        assert_eq!(data.len(), LEGACY_PREFIX + 8);
    }

    #[test]
    fn migrates_every_field() {
        for (voids, preimage) in [(0, 1), (1, 613), (4, 2048), (2, 0x100)] {
            let (l, data) = legacy(BindingStatus::Live, voids, preimage);
            let out = migrated(&data).expect("old layout");
            assert_eq!(out.len(), data.len() + OBSERVE_BEFORE_LEN);
            let b = Binding::try_deserialize(&mut &out[..]).unwrap();
            assert_eq!(b.market, l.market);
            assert_eq!(b.creator, l.creator);
            assert_eq!(b.source_id, l.source_id);
            assert_eq!(b.market_id, l.market_id);
            assert_eq!(b.end_ts, l.end_ts);
            assert_eq!(b.value_kind, l.value_kind);
            assert_eq!(b.rule_op, l.rule_op);
            assert_eq!(b.rule_threshold, l.rule_threshold);
            assert_eq!(b.min_signatures, l.min_signatures);
            assert_eq!(b.observe_after, l.observe_after);
            assert_eq!(b.fallback_resolver, l.fallback_resolver);
            assert_eq!(b.fallback_after, l.fallback_after);
            assert_eq!(b.status, l.status);
            assert_eq!(b.bump, l.bump);
            assert_eq!(b.auth_bump, l.auth_bump);
            assert_eq!(b.observe_before, 0);
            assert_eq!(b.void_values, l.void_values);
            assert_eq!(b.source_preimage, l.source_preimage);
            assert_eq!(out.len(), Binding::space(preimage, voids));
            // Once migrated it is refused.
            assert_eq!(legacy_len(&out), None);
        }
    }

    #[test]
    fn refuses_writing_short_and_foreign_accounts() {
        let (_, data) = legacy(BindingStatus::Writing, 0, 10);
        assert_eq!(legacy_len(&data), None);
        let (_, mut data) = legacy(BindingStatus::Ready, 1, 10);
        assert!(legacy_len(&data).is_some());
        data.push(0); // extra byte: not an exact old binding
        assert_eq!(legacy_len(&data), None);
        let (_, mut data) = legacy(BindingStatus::Ready, 1, 10);
        data[0] ^= 1; // another account type
        assert_eq!(legacy_len(&data), None);
        assert_eq!(legacy_len(&[0u8; 10]), None);
    }
}
