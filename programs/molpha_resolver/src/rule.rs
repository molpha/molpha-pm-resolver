use core::cmp::Ordering;

use crate::state::{RuleOp, ValueKind};

/// Whether `value rule_op threshold` holds, reading both words as `kind`.
pub fn evaluate(kind: ValueKind, op: RuleOp, value: &[u8; 32], threshold: &[u8; 32]) -> bool {
    let ord = match kind {
        ValueKind::Uint256 => value.cmp(threshold),
        // Flipping the sign bit maps two's complement order onto unsigned byte order.
        ValueKind::Int256 => {
            let (mut a, mut b) = (*value, *threshold);
            a[0] ^= 0x80;
            b[0] ^= 0x80;
            a.cmp(&b)
        }
        ValueKind::Word => return op == RuleOp::Eq && value == threshold,
    };
    match op {
        RuleOp::Gt => ord == Ordering::Greater,
        RuleOp::Gte => ord != Ordering::Less,
        RuleOp::Lt => ord == Ordering::Less,
        RuleOp::Lte => ord != Ordering::Greater,
        RuleOp::Eq => ord == Ordering::Equal,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn int(v: i128) -> [u8; 32] {
        let mut w = if v < 0 { [0xff; 32] } else { [0; 32] };
        w[16..].copy_from_slice(&v.to_be_bytes());
        w
    }

    #[test]
    fn signed_order() {
        for (a, b) in [
            (-5i128, 3i128),
            (-1, 0),
            (i128::MIN, -1),
            (0, 1),
            (7, 7),
            (10, -10),
        ] {
            let (wa, wb) = (int(a), int(b));
            assert_eq!(
                evaluate(ValueKind::Int256, RuleOp::Gt, &wa, &wb),
                a > b,
                "{a} > {b}"
            );
            assert_eq!(evaluate(ValueKind::Int256, RuleOp::Gte, &wa, &wb), a >= b);
            assert_eq!(evaluate(ValueKind::Int256, RuleOp::Lt, &wa, &wb), a < b);
            assert_eq!(evaluate(ValueKind::Int256, RuleOp::Lte, &wa, &wb), a <= b);
            assert_eq!(evaluate(ValueKind::Int256, RuleOp::Eq, &wa, &wb), a == b);
        }
    }

    #[test]
    fn unsigned_reads_high_bit_as_large() {
        let big = int(-1); // 2^256 - 1 unsigned
        assert!(evaluate(ValueKind::Uint256, RuleOp::Gt, &big, &int(1)));
        assert!(!evaluate(ValueKind::Int256, RuleOp::Gt, &big, &int(1)));
    }

    #[test]
    fn word_is_equality_only() {
        let a = [7u8; 32];
        assert!(evaluate(ValueKind::Word, RuleOp::Eq, &a, &a));
        assert!(!evaluate(ValueKind::Word, RuleOp::Gte, &a, &a));
    }
}
