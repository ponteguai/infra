#!/usr/bin/env bash
# Checks (and optionally clones) the sibling repositories the compose stack builds from.
#
# compose/docker-compose.yml expects this layout:
#   <root>/ponteguai-infra  (this repository)
#   <root>/ponteguai-api, ponteguai-dashboard, ponteguai-storefront, ponteguai-mcp
#
# Usage: scripts/bootstrap.sh [--base-url https://github.com/your-org] [--pull]
#   --base-url  clone missing repositories from <base-url>/<name>.git (otherwise they are only reported)
#   --pull      git pull --ff-only in existing repositories with a clean working tree
set -euo pipefail

base_url=""
pull=0
while [ $# -gt 0 ]; do
  case "$1" in
    --base-url)
      base_url="${2:-}"
      [ -n "$base_url" ] || { echo "--base-url needs a value" >&2; exit 2; }
      shift 2
      ;;
    --pull)
      pull=1
      shift
      ;;
    -h | --help)
      sed -n '2,10p' "$0"
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(dirname "$repo_root")"
repos="ponteguai-api ponteguai-dashboard ponteguai-storefront ponteguai-mcp"
problems=0

echo "Tools"
for tool in git docker node; do
  if command -v "$tool" > /dev/null 2>&1; then
    echo "  [ok]      $tool"
  else
    echo "  [missing] $tool"
    problems=$((problems + 1))
  fi
done
if command -v docker > /dev/null 2>&1; then
  if docker compose version > /dev/null 2>&1; then
    echo "  [ok]      docker compose"
  else
    echo "  [missing] docker compose (plugin)"
    problems=$((problems + 1))
  fi
fi

echo "Layout under $root"
for name in $repos; do
  path="$root/$name"
  if [ ! -d "$path" ]; then
    if [ -n "$base_url" ]; then
      echo "  [clone]   $name"
      if ! git clone "${base_url%/}/$name.git" "$path"; then
        echo "  clone failed for $name"
        problems=$((problems + 1))
        continue
      fi
    else
      echo "  [missing] $name (use --base-url to clone it)"
      problems=$((problems + 1))
      continue
    fi
  elif [ "$pull" -eq 1 ] && [ -d "$path/.git" ]; then
    if [ -n "$(git -C "$path" status --porcelain)" ]; then
      echo "  [dirty]   $name: not pulling"
    else
      git -C "$path" pull --ff-only > /dev/null
    fi
  fi

  if [ -d "$path/.git" ]; then
    branch="$(git -C "$path" rev-parse --abbrev-ref HEAD 2> /dev/null || echo unknown)"
  else
    branch="not a git repository"
  fi
  state="branch $branch"
  if [ ! -f "$path/Dockerfile" ]; then
    state="$state, NO Dockerfile"
    problems=$((problems + 1))
  fi
  if [ ! -f "$path/.env.example" ]; then
    state="$state, NO .env.example"
    problems=$((problems + 1))
  fi
  echo "  [ok]      $name: $state"
done

echo "Compose environment"
if [ -f "$repo_root/compose/.env" ]; then
  echo "  [ok]      compose/.env exists"
else
  echo "  [todo]    copy compose/.env.example to compose/.env and fill in the secrets (docs/env-matrix.md)"
fi

if [ "$problems" -gt 0 ]; then
  echo "$problems problem(s) found"
  exit 1
fi
echo "Layout looks good. Next: cd compose && docker compose up -d --build"
