#!/usr/bin/env bash
# Re-dump the devnet binaries the LiteSVM tests load. Read-only RPC calls; no keys needed.
# Pinned hashes are the ones the suite was written against (2026-12-02); a mismatch means the
# upstream program was upgraded and the suite must be re-run against it on purpose.
set -euo pipefail
cd "$(dirname "$0")/../fixtures"
RPC="${RPC:-https://api.devnet.solana.com}"
solana program dump -u "$RPC" GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y pm_amm.so
solana program dump -u "$RPC" metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s mpl_token_metadata.so
shasum -a 256 -c <<'SUMS'
f8c52a12d4355fd6f1b9d82fd1e593513d7492791ec47f7e293cf697f5063460  pm_amm.so
bb0842f6d5740eabe8f9fb3b723b9ecd89cadf9f48ef9ad6a9dc6cfa8a9658e4  mpl_token_metadata.so
SUMS
