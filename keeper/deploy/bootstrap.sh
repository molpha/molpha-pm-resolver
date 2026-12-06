#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu droplet for the resolver keeper. Run as root:
#
#   ssh root@<droplet> "bash -s -- '$(cat deploy_key.pub)'" < keeper/deploy/bootstrap.sh
#
# Installs Docker Engine and the compose plugin, creates the `deploy` user the workflow logs in as
# (in the docker group, which is root-equivalent: keep its key in the GitHub Environment only),
# creates the deploy directory with keys/ and data/ owned by the container's user (uid 1000), and
# opens only SSH in ufw: the keeper makes outbound connections only.
set -euo pipefail

pubkey="${1:?usage: bootstrap.sh \"<ssh public key for the deploy user>\"}"
user="${DEPLOY_USER:-deploy}"
dir="${DEPLOY_PATH:-/opt/pm-resolver-keeper}"

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

if ! command -v docker > /dev/null; then
  apt-get update
  apt-get install -y ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  # shellcheck source=/dev/null
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker

id "$user" > /dev/null 2>&1 || useradd --create-home --shell /bin/bash "$user"
usermod -aG docker "$user"
install -d -m 700 -o "$user" -g "$user" "/home/$user/.ssh"
touch "/home/$user/.ssh/authorized_keys"
grep -qxF "$pubkey" "/home/$user/.ssh/authorized_keys" || printf '%s\n' "$pubkey" >> "/home/$user/.ssh/authorized_keys"
chown "$user:$user" "/home/$user/.ssh/authorized_keys"
chmod 600 "/home/$user/.ssh/authorized_keys"

install -d -m 750 -o "$user" -g "$user" "$dir"
# The container runs as `node` (uid 1000): it reads the key and writes its state.
install -d -m 700 -o 1000 -g 1000 "$dir/data"
# 711: deploy.sh may check that the key exists (stat), but not list or read it.
install -d -m 711 -o 1000 -g 1000 "$dir/keys"

if command -v ufw > /dev/null; then
  ufw allow OpenSSH
  ufw --force enable
fi

echo "Ready: $user@$(hostname) can deploy to $dir"
[ -f "$dir/keys/operator.json" ] || echo "Next: install the operator key at $dir/keys/operator.json (see keeper/deploy/README.md)"
