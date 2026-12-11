#!/usr/bin/env bash
# Runs docker compose with the production secrets injected from Doppler, so no .env with secrets lives on the server.
#
#   scripts/compose.sh pull
#   scripts/compose.sh run --rm migrate
#   scripts/compose.sh up -d
#
# Every argument goes to `docker compose`, run inside compose/ through `doppler run`.
# The VPS needs the Doppler CLI and a read-only SERVICE TOKEN of the `infra` project, `prd` config:
#   export DOPPLER_TOKEN=dp.st.prd....        (or: echo "$token" | doppler configure set token --scope /)
# A service token already pins the project and config. With a personal login instead, set them explicitly:
#   DOPPLER_PROJECT=infra DOPPLER_CONFIG=prd scripts/compose.sh up -d
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root/compose"

command -v doppler > /dev/null 2>&1 || { echo "doppler CLI not found: https://docs.doppler.com/docs/install-cli" >&2; exit 1; }
command -v docker > /dev/null 2>&1 || { echo "docker not found" >&2; exit 1; }

# Compose also reads compose/.env on its own, and values already in the environment win over it:
# an old file would silently shadow nothing, but it would still keep secrets on disk.
if [ -f .env ]; then
  echo "warning: compose/.env exists. Secrets come from Doppler; delete it once you rely on Doppler." >&2
fi

args=()
[ -n "${DOPPLER_PROJECT:-}" ] && args+=(--project "$DOPPLER_PROJECT")
[ -n "${DOPPLER_CONFIG:-}" ] && args+=(--config "$DOPPLER_CONFIG")

# Image tags recorded by scripts/deploy.sh (not secret). They win over Doppler's API_TAG/MCP_TAG so a manual `up -d`
# keeps the deployed versions; a value already set in the shell (API_TAG=1.4.1 scripts/compose.sh ...) wins over both.
if [ -f versions.env ]; then
  while IFS='=' read -r name value; do
    case "$name" in
      API_TAG | MCP_TAG)
        if [ -z "${!name:-}" ] && [[ "$value" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then export "$name=$value"; fi
        ;;
    esac
  done < versions.env
fi

# --preserve-env keeps variables already set in the shell (for example API_TAG=1.4.1) ahead of Doppler's values
exec doppler run ${args[@]+"${args[@]}"} --preserve-env -- docker compose "$@"
