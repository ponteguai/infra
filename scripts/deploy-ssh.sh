#!/usr/bin/env bash
# Forced command of the CI deploy key: the only thing that key can do on this host is `deploy <api|mcp> <version>`.
# In ~deploy/.ssh/authorized_keys (one line):
#   command="/home/deploy/ponteguai/ponteguai-infra/scripts/deploy-ssh.sh",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA... github-actions-deploy
# GitHub Actions then runs `ssh deploy@host deploy api 0.2.0`; anything else is refused. See docs/deploy.md.
set -euo pipefail

read -r -a words <<< "${SSH_ORIGINAL_COMMAND:-}"
if [[ "${#words[@]}" -ne 3 || "${words[0]}" != "deploy" ]] \
  || [[ "${words[1]}" != "api" && "${words[1]}" != "mcp" ]] \
  || [[ ! "${words[2]}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "refused: this key only runs 'deploy <api|mcp> <x.y.z>'" >&2
  exit 1
fi

# The Doppler service token lives in a root-owned-or-0600 file (see docs/deploy.md), not in the key's environment
if [[ -z "${DOPPLER_TOKEN:-}" && -r "$HOME/.config/ponteguai/doppler-token" ]]; then
  DOPPLER_TOKEN="$(< "$HOME/.config/ponteguai/doppler-token")"
  export DOPPLER_TOKEN
fi

exec bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deploy.sh" "${words[1]}" "${words[2]}"
