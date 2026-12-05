use anchor_lang::prelude::*;

#[error_code]
pub enum ResolverError {
    #[msg("end_ts must be more than 300 s in the future")]
    EndTooSoon,
    #[msg("observe_after must be at least end_ts + 60 s")]
    ObserveTooEarly,
    #[msg("min_signatures must be at least 2")]
    MinSignaturesTooLow,
    #[msg("preimage length out of range")]
    BadPreimageLength,
    #[msg("too many void values")]
    TooManyVoidValues,
    #[msg("only EQ is allowed for word values")]
    RuleNotAllowedForKind,
    #[msg(
        "a fallback resolver is required, with fallback_after at least 1 day after observe_after"
    )]
    BadFallback,
    #[msg("the pm-AMM market already exists")]
    MarketExists,
    #[msg("keccak256(preimage) does not equal source_id")]
    SourceIdMismatch,
    #[msg("binding is not in the expected state")]
    BadBindingStatus,
    #[msg("pm-AMM market does not match the binding")]
    MarketMismatch,
    #[msg("registry account is not a live Molpha registry")]
    InvalidRegistry,
    #[msg("attestation is for another source")]
    WrongSource,
    #[msg("attestation signed at a lower threshold, or by fewer nodes, than the binding requires")]
    BelowMinSignatures,
    #[msg("round observed before observe_after")]
    ObservedTooEarly,
    #[msg("round timestamp is in the future")]
    TimestampInFuture,
    #[msg("attestation signature does not verify")]
    InvalidAttestation,
    #[msg("signed value is a policy fallback, not a result")]
    FallbackValue,
    #[msg("signer is not the fallback resolver")]
    NotFallbackResolver,
    #[msg("fallback window not open yet")]
    FallbackNotOpen,
    #[msg("market already resolved")]
    AlreadyResolved,
    // New variants go last so earlier error codes keep their numbers.
    #[msg("round observed after observe_before")]
    ObservedTooLate,
    #[msg("observe_before must be 0 or 30 s to 1 h after observe_after")]
    BadWindow,
    #[msg("not a binding in the layout before observe_before")]
    NotLegacyBinding,
}
