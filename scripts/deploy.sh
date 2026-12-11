#!/usr/bin/env bash
# Deploys one released image (api or mcp) on this host and rolls back by itself when it does not come up healthy.
#
#   scripts/deploy.sh api 0.2.0      # pull, migrate (owner role), start, wait for /health/ready
#   scripts/deploy.sh mcp 0.2.0      # pull, start, wait for /health
#
# Run as the deploy user from the repository (GitHub Actions reaches it through scripts/deploy-ssh.sh). Secrets come from
# Doppler through scripts/compose.sh; the deployed tags are recorded in compose/versions.env (not secret, git-ignored),
# which scripts/compose.sh exports, so a later manual `scripts/compose.sh up -d` keeps running the deployed versions.
#
# Rollback restarts the previous image. Migrations are forward-only and expand/contract (docs/deploy.md#rollback-and-migrations),
# so the previous api version keeps working on the migrated schema.
set -euo pipefail

usage() { echo "usage: $0 <api|mcp> <version>   (version: x.y.z, the image tag)" >&2; exit 64; }

service="${1:-}"
version="${2:-}"
[[ "$service" == "api" || "$service" == "mcp" ]] || usage
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
compose=(bash "$repo_root/scripts/compose.sh")
versions_file="$repo_root/compose/versions.env"
health_timeout="${DEPLOY_HEALTH_TIMEOUT:-180}"

if [[ "$service" == "api" ]]; then
  tag_var="API_TAG"
  health_url="http://127.0.0.1:3001/health/ready"
else
  tag_var="MCP_TAG"
  health_url="http://127.0.0.1:3100/health"
fi

log() { printf '%s deploy %s %s: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$service" "$version" "$*"; }

# One deploy at a time on this host (api and mcp share compose and the versions file)
exec 9> "${DEPLOY_LOCK_FILE:-/tmp/ponteguai-deploy.lock}"
flock -w 600 9 || { log "another deploy is still running"; exit 75; }

# Keep the stack definition current (read-only deploy key). Without --ff-only a diverged checkout could be merged.
if [[ "${DEPLOY_SKIP_GIT_PULL:-}" != "1" ]]; then
  git -C "$repo_root" pull --ff-only --quiet || { log "git pull --ff-only failed: fix the infra checkout first"; exit 1; }
fi

# The tag running now, read from the container, so a rollback restores what was really there
previous=""
container="$("${compose[@]}" ps -q "$service" 2> /dev/null | head -n 1 || true)"
if [[ -n "$container" ]]; then
  image="$(docker inspect --format '{{.Config.Image}}' "$container" 2> /dev/null || true)"
  previous="${image##*:}"
fi
[[ "$previous" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || previous=""
log "running: ${previous:-unknown}"

record_version() {
  local value="$1" tmp
  tmp="$(mktemp "$versions_file.XXXXXX")"
  if [[ -f "$versions_file" ]]; then grep -v "^${tag_var}=" "$versions_file" > "$tmp" || true; fi
  printf '%s=%s\n' "$tag_var" "$value" >> "$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$versions_file"
}

wait_healthy() {
  local deadline=$((SECONDS + health_timeout))
  until curl -fsS -o /dev/null --max-time 5 "$health_url"; do
    if ((SECONDS >= deadline)); then return 1; fi
    sleep 3
  done
}

start() {
  export "${tag_var}=$1"
  "${compose[@]}" up -d "$service"
}

export "${tag_var}=${version}"
log "pulling images"
if [[ "$service" == "api" ]]; then
  "${compose[@]}" pull api migrate
  # Explicit run first: a failing migration stops here, before any running service is touched
  log "applying migrations"
  "${compose[@]}" run --rm migrate
else
  "${compose[@]}" pull mcp
fi

log "starting"
start "$version"
if wait_healthy; then
  record_version "$version"
  log "healthy at $health_url"
  exit 0
fi

log "not healthy after ${health_timeout}s"
"${compose[@]}" logs --tail 80 "$service" >&2 || true
if [[ -z "$previous" ]]; then
  log "no previous version to roll back to"
  exit 1
fi
log "rolling back to $previous"
start "$previous"
if wait_healthy; then
  record_version "$previous"
  log "rolled back to $previous (healthy)"
else
  log "rollback to $previous is not healthy either: follow docs/operations.md"
fi
exit 1
