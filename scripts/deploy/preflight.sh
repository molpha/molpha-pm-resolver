#!/usr/bin/env bash
# Read-only checks before deploying the resolver. Spends nothing.
#   DEPLOYER_KEYPAIR=~/keys/deployer.json scripts/deploy/preflight.sh [--with-tests]
# Exits non-zero if anything that would make the deploy wrong or fail is off.
source "$(dirname "$0")/lib.sh"
FAILED=0
WITH_TESTS=0
[[ "${1:-}" == "--with-tests" ]] && WITH_TESTS=1

echo "Preflight: resolver → $(rpc_host)"

echo "Toolchain"
solana_v="$(solana --version | awk '{print $2}')"
anchor_v="$(anchor --version | awk '{print $2}')"
(( ${solana_v%%.*} >= SOLANA_MIN_DEPLOY_MAJOR )) && ok "solana-cli $solana_v (deploys sBPF v3)" \
  || fail "solana-cli $solana_v cannot parse a v3 ELF: deploy needs >= $SOLANA_MIN_DEPLOY_MAJOR.0 (set SOLANA_BIN_DIR to a 4.x bin dir)"
[[ "$anchor_v" == "1.2.1" ]] && ok "anchor $anchor_v" || fail "anchor $anchor_v, expected 1.2.1"

echo "Cluster"
genesis="$(solana genesis-hash --url "$RPC_URL")"
[[ "$genesis" == "$DEVNET_GENESIS" ]] && ok "devnet (genesis $genesis)" || warn "not devnet: genesis $genesis (fine only for a local rehearsal)"

echo "Program identity"
[[ -f "$PROGRAM_KEYPAIR" ]] || die "program keypair missing: $PROGRAM_KEYPAIR (it is the program address; restore it from your backup)"
kp_id="$(solana-keygen pubkey "$PROGRAM_KEYPAIR")"
src_id="$(sed -nE 's/^declare_id!\("([^"]+)"\);/\1/p' "$ROOT/programs/molpha_resolver/src/lib.rs")"
toml_id="$(sed -nE '/^\[programs\.devnet\]/,/^\[/{s/^molpha_resolver = "([^"]+)"/\1/p;}' "$ROOT/Anchor.toml")"
idl_id="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$ROOT/target/idl/molpha_resolver.json")"
keeper_idl_id="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$ROOT/sdk/src/idl/molpha_resolver.json")"
for pair in "keypair:$kp_id" "declare_id:$src_id" "Anchor.toml devnet:$toml_id" "target IDL:$idl_id" "package IDL:$keeper_idl_id"; do
  name="${pair%%:*}"; id="${pair#*:}"
  [[ "$id" == "$EXPECTED_PROGRAM_ID" ]] && ok "$name = $id" || fail "$name = $id, expected $EXPECTED_PROGRAM_ID"
done

echo "Build"
[[ -f "$PROGRAM_SO" ]] || die "no $PROGRAM_SO: run anchor build --arch $SBPF_ARCH"
newest_src="$(find "$ROOT/programs" "$ROOT/idls" "$ROOT/Cargo.lock" -type f -newer "$PROGRAM_SO" | head -1)"
[[ -z "$newest_src" ]] && ok "molpha_resolver.so ($(file_size "$PROGRAM_SO") bytes) is newer than every source" \
  || fail "source changed after the last build ($newest_src): run anchor build --arch $SBPF_ARCH"
sbpf="$(sbpf_version "$PROGRAM_SO")"
gate="$(sbpf_feature "$sbpf")"
simd0500="$(feature_state "$SIMD0500_FEATURE")"
if [[ "v$sbpf" != "$SBPF_ARCH" ]]; then
  fail "molpha_resolver.so is sBPF v$sbpf, expected $SBPF_ARCH: run anchor build --arch $SBPF_ARCH"
elif [[ "$gate" == "unknown" ]]; then
  fail "molpha_resolver.so has an unknown sBPF version ($sbpf)"
elif [[ -n "$gate" && "$(feature_state "$gate")" != "active" ]]; then
  fail "sBPF v$sbpf is not enabled on this cluster (feature $gate)"
elif (( sbpf < 3 )) && [[ "$simd0500" == "active" ]]; then
  fail "SIMD-0500 is active on this cluster: it refuses to deploy sBPF v$sbpf (needs v3)"
else
  ok "molpha_resolver.so is sBPF v$sbpf, enabled on this cluster (SIMD-0500 $simd0500)"
fi
cmp -s "$ROOT/target/idl/molpha_resolver.json" "$ROOT/sdk/src/idl/molpha_resolver.json" \
  && ok "sdk/src/idl matches target/idl" || fail "sdk/src/idl/molpha_resolver.json differs from target/idl: copy it"
cmp -s "$ROOT/target/idl/molpha_resolver.json" "$ROOT/app/src/lib/resolver/idl/molpha_resolver.json" \
  && ok "app/src/lib/resolver/idl matches target/idl" || fail "app/src/lib/resolver/idl/molpha_resolver.json differs from target/idl: copy it"
if [[ $WITH_TESTS == 1 ]]; then
  (cd "$ROOT" && cargo test --workspace --locked -q >/dev/null 2>&1) && ok "cargo test --workspace" || fail "cargo test --workspace failed"
  (cd "$ROOT/sdk" && pnpm test >/dev/null 2>&1) && ok "package tests" || fail "package tests failed"
  (cd "$ROOT/keeper" && pnpm test >/dev/null 2>&1) && ok "keeper tests" || fail "keeper tests failed"
fi

echo "Devnet dependencies"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
for pair in "pm-AMM:$PM_AMM_ID:$PM_AMM_SHA256" "Metaplex:$MPL_ID:$MPL_SHA256"; do
  IFS=: read -r name id want <<<"$pair"
  if solana program dump --url "$RPC_URL" "$id" "$tmp/$id.so" >/dev/null 2>&1; then
    got="$(sha256_of "$tmp/$id.so")"
    [[ "$got" == "$want" ]] && ok "$name $id (sha256 matches the tested binary)" \
      || fail "$name $id changed since the suite ran (sha256 $got): re-run scripts/fetch-fixtures.sh and the tests"
  else
    fail "$name $id not found"
  fi
done
[[ "$(account_owner "$MOLPHA_REGISTRY_V5")" == "$MOLPHA_ID" ]] && ok "Molpha registry v5 owned by $MOLPHA_ID" || fail "Molpha registry v5 $MOLPHA_REGISTRY_V5 missing or not owned by $MOLPHA_ID"
[[ "$(account_owner "$MUSDC_MINT")" == "$TOKEN_PROGRAM" ]] && ok "mUSDC mint $MUSDC_MINT" || fail "mUSDC mint $MUSDC_MINT not found"

echo "Target and deployer"
require_deployer
deployer="$(solana-keygen pubkey "$DEPLOYER_KEYPAIR")"
ok "deployer $deployer"
so_size="$(file_size "$PROGRAM_SO")"
if solana program show --url "$RPC_URL" "$EXPECTED_PROGRAM_ID" >"$tmp/show" 2>/dev/null; then
  authority="$(awk -F': *' '/^Authority/{print $2}' "$tmp/show")"
  data_len="$(awk -F': *' '/^Data Length/{print $2}' "$tmp/show" | awk '{print $1}')"
  [[ "$authority" == "$deployer" ]] && ok "already deployed: this is an UPGRADE (authority = deployer, data length $data_len)" \
    || fail "already deployed with upgrade authority $authority, not the deployer"
  # An upgrade uploads a buffer of the new size (refunded after); auto-extend may add program data.
  need_lamports=$(( $(rent_lamports $((so_size + 45))) * 2 + 50000000 ))
else
  ok "not deployed yet: this is a FIRST deploy"
  # Program data (exact size) + the upload buffer (refunded after) + ~0.05 SOL fees.
  need_lamports=$(( $(rent_lamports $((so_size + 45))) * 2 + 50000000 ))
fi
bal_lamports="$(solana balance --lamports --url "$RPC_URL" "$deployer" | awk '{print $1}')"
need_sol="$(python3 -c "print(f'{$need_lamports/1e9:.3f}')")"
bal_sol="$(python3 -c "print(f'{$bal_lamports/1e9:.3f}')")"
(( bal_lamports >= need_lamports )) && ok "deployer balance $bal_sol SOL ≥ $need_sol SOL needed" \
  || fail "deployer balance $bal_sol SOL < $need_sol SOL needed (devnet faucet: solana airdrop / faucet.solana.com)"

echo
if [[ $FAILED == 0 ]]; then echo "Preflight passed."; else echo "Preflight FAILED: fix the items above."; exit 1; fi
