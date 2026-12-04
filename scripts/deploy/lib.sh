#!/usr/bin/env bash
# Shared settings for the deploy scripts. Source it; do not run it.
# Never echo key material: only public keys and paths are printed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RPC_URL="${RPC_URL:-https://api.devnet.solana.com}"
DEVNET_GENESIS="EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
PROGRAM_SO="${PROGRAM_SO:-$ROOT/target/deploy/molpha_resolver.so}"
PROGRAM_KEYPAIR="${PROGRAM_KEYPAIR:-$ROOT/target/deploy/molpha_resolver-keypair.json}"
EXPECTED_PROGRAM_ID="${EXPECTED_PROGRAM_ID:-A18xXEJtBoXnDHVRksVZajBo4YFLyxUqPMExntGwUsj4}"
# Fee payer and upgrade authority. Keep it outside the repository.
DEPLOYER_KEYPAIR="${DEPLOYER_KEYPAIR:-}"
# Priority fee for deploy transactions (micro-lamports per CU).
CU_PRICE="${CU_PRICE:-10000}"
# sBPF version to build: `anchor build --arch v3` (also Anchor 1.2.1's default). Devnet runs
# Agave 4.5 with SIMD-0500 active, which refuses to deploy or upgrade v0, v1 and v2.
SBPF_ARCH="v3"
# Deploying a v3 binary needs solana-cli >= 4.0: 3.x cannot parse the current v3 ELF and checks a
# retired v3 gate. Builds may stay on the pinned 3.1.10; point the deploy scripts at a 4.x CLI with
# SOLANA_BIN_DIR (e.g. ~/.local/share/solana/install/releases/4.1.1/solana-release/bin).
if [[ -n "${SOLANA_BIN_DIR:-}" ]]; then
  [[ -x "$SOLANA_BIN_DIR/solana" ]] || { echo "SOLANA_BIN_DIR has no solana binary: $SOLANA_BIN_DIR" >&2; exit 1; }
  PATH="$SOLANA_BIN_DIR:$PATH"
fi
SOLANA_MIN_DEPLOY_MAJOR=4

PM_AMM_ID="GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"
PM_AMM_SHA256="f8c52a12d4355fd6f1b9d82fd1e593513d7492791ec47f7e293cf697f5063460"
MPL_ID="metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
MPL_SHA256="bb0842f6d5740eabe8f9fb3b723b9ecd89cadf9f48ef9ad6a9dc6cfa8a9658e4"
MOLPHA_ID="MoLFzbM2hpKDGRmsbvB4vLdrNLHyZU8TkXQ1izbbtmB"
MOLPHA_REGISTRY_V5="6GBpaDM1dPtgmJMLUhvKrzRRhbbpXpbEV7jv8CANJQRC"
MUSDC_MINT="3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"
TOKEN_PROGRAM="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"

ok()   { printf '  \033[32mok\033[0m   %s\n' "$*"; }
warn() { printf '  \033[33mwarn\033[0m %s\n' "$*"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$*"; FAILED=1; }
die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# The RPC host only: an RPC URL may carry an API key.
rpc_host() { printf '%s' "$RPC_URL" | sed -E 's#^[a-z]+://([^/?]+).*#\1#'; }

# Rent-exempt minimum in lamports for an account of $1 bytes.
rent_lamports() { solana rent --lamports --url "$RPC_URL" "$1" | awk '/Rent-exempt/{print $3}'; }

# sBPF version of an ELF: the low byte of e_flags (offset 48).
sbpf_version() { python3 -c 'import struct,sys; print(struct.unpack_from("<I", open(sys.argv[1], "rb").read(52), 48)[0])' "$1"; }
# Feature gate that enables sBPF version $1 (v0 needs none), as in Agave >= 4.0. The v3 gate
# 5cC3… (SIMD-0178/0189/0377) replaced 3.x's BUwGLeF3…, which was never requested on any cluster.
sbpf_feature() {
  case "$1" in
    0) echo "" ;;
    1) echo "JE86WkYvTrzW8HgNmrHY7dFYpCmSptUpKupbo2AdQ9cG" ;;
    2) echo "F6UVKh1ujTEFK3en2SyAL3cdVnqko1FVEXWhmdLRu6WP" ;;
    3) echo "5cC3foj77CWun58pC51ebHFUWavHWKarWyR5UUik7dnC" ;;
    *) echo "unknown" ;;
  esac
}
# SIMD-0500: once active, the loader refuses to deploy, upgrade or finalize v0, v1 and v2.
SIMD0500_FEATURE="B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g"

# Whether feature $1 is active on the cluster, read from its account (works for gates the local
# CLI does not know). Prints "active", "pending" or "absent".
feature_state() {
  rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getAccountInfo\",\"params\":[\"$1\",{\"encoding\":\"base64\"}]}" \
    | python3 -c '
import base64, json, sys
v = json.load(sys.stdin)["result"]["value"]
if not v or v["owner"] != "Feature111111111111111111111111111111111111": print("absent"); sys.exit()
d = base64.b64decode(v["data"][0])
print("active" if len(d) >= 9 and d[0] == 1 else "pending")'
}

file_size() { wc -c < "$1" | tr -d ' '; }
sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }

# JSON-RPC call; prints the raw response.
rpc() { curl -s -X POST "$RPC_URL" -H 'content-type: application/json' -d "$1"; }

account_owner() {
  rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getAccountInfo\",\"params\":[\"$1\",{\"encoding\":\"base64\",\"dataSlice\":{\"offset\":0,\"length\":0}}]}" |
    python3 -c 'import sys,json; v=json.load(sys.stdin)["result"]["value"]; print(v["owner"] if v else "")'
}

require_deployer() {
  [[ -n "$DEPLOYER_KEYPAIR" ]] || die "set DEPLOYER_KEYPAIR to the deployer keypair file (fee payer + upgrade authority)"
  [[ -f "$DEPLOYER_KEYPAIR" ]] || die "DEPLOYER_KEYPAIR does not exist: $DEPLOYER_KEYPAIR"
  case "$(cd "$(dirname "$DEPLOYER_KEYPAIR")" && pwd)/" in
    "$ROOT"/*) die "DEPLOYER_KEYPAIR is inside the repository; keep it outside" ;;
  esac
}
