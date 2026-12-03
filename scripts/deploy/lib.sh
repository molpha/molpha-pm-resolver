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
# sBPF version to build: `anchor build --arch v2`. Anchor 1.2.1 defaults to v3, which devnet and
# mainnet do not enable (feature BUwGLeF3…); a v3 binary fails to deploy with "Detected
# sbpf_version required by the executable which are not enabled".
SBPF_ARCH="v2"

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
# Feature gate that enables deploying sBPF version $1 (v0 needs none).
sbpf_feature() {
  case "$1" in
    0) echo "" ;;
    1) echo "JE86WkYvTrzW8HgNmrHY7dFYpCmSptUpKupbo2AdQ9cG" ;;
    2) echo "F6UVKh1ujTEFK3en2SyAL3cdVnqko1FVEXWhmdLRu6WP" ;;
    3) echo "BUwGLeF3Lxyfv1J1wY8biFHBB2hrk2QhbNftQf3VV3cC" ;;
    *) echo "unknown" ;;
  esac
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
