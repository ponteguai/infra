# Ponteguai Infra — Copilot instructions

`ponteguai-infra` is the operations repository of Ponteguai: the Docker Compose stack (api, mcp, Caddy edge, optional Redis, WhatsApp/Evolution, local Postgres, self-hosted frontends as a fallback), Caddyfiles, the deploy runbook, the environment matrix, the architecture/ADRs, operations runbooks and the sandbox validation checklist. The product repositories (`ponteguai-api`, `-dashboard`, `-storefront` (which also serves the public documentation site), `-mcp`) own their code; this repository **describes and runs** them. Production: frontends on Vercel, api + mcp on a VPS in São Paulo, Supabase for the data, Cloudflare for DNS only.

Read the [README](../README.md) and `docs/release-process.md` before larger changes.

## Layout

| What | Where |
|---|---|
| Compose stack and its `.env.example` | `compose/docker-compose.yml`, `compose/.env.example` (profiles: `localdb`, `redis`, `whatsapp`, `selfhost-frontends`, `maintenance`, `tools`) |
| Caddy | `caddy/` (+ its README explaining each Caddyfile) |
| Deploy, operations, architecture, env matrix, sandbox checklist, release process | `docs/*.md` |
| Scripts | `scripts/` (`bootstrap`, `check-env.ps1`, `check-release.mjs`, `uptime-check.mjs`, `sentry-alert-rules.mjs`; the `.mjs` ones have `node --test scripts/*.test.mjs` tests) |
| Release version | `package.json` (**version only**, read by the release automation) |

## Rules

- **Environment variables are a contract with the product repositories.** Adding, renaming or removing one: `compose/.env.example`, `compose/docker-compose.yml`, `docs/env-matrix.md` and the secrets inventory change together, and `pwsh scripts/check-env.ps1` reports no errors. Production runs with `COMPOSE_PROFILES` empty.
- Pin image tags (never `latest`) and say why in the PR when one changes. Images are tagged with the exact service version.
- No secrets, real domains or tokens in the diff; examples use `example.com` / dummy values.
- Caddy changes are validated (`caddy validate`) and the explanation in `caddy/README.md` still matches.
- Runbooks and the checklist are operational documents: commands must be copy-pasteable and verified, and anything **not verified** is marked as such. Architecture decisions are numbered ADRs in `docs/architecture.md`.
- Keep the documented compatibility rule: the api version N works with dashboard and storefront N-1 and N; deploy the api first. New migrations are expand/contract.

## Validation (run before saying "done")

1. `docker compose --env-file compose/.env.example -f compose/docker-compose.yml config -q` (CI also runs it with every profile).
2. `pwsh scripts/check-env.ps1` after any variable change; `yamllint`, `shellcheck` and `caddy validate` as in CI; the link check (`lychee.toml`) for docs links.
3. `node scripts/check-release.mjs` after touching `CHANGELOG.md` or `package.json`.

## Keep docs in sync (same change)

| Changed | Update |
|---|---|
| Env var, port, health path, build arg | `compose/.env.example`, `docs/env-matrix.md`, `docs/deploy.md`, the product repository that owns it |
| Behaviour operators act on | `docs/deploy.md`, `docs/operations.md`, `docs/sandbox-validation.md` |
| Architecture decision | new ADR in `docs/architecture.md` |
| Release or upgrade needing manual steps | `CHANGELOG.md` (explicit upgrade notes) + `package.json` version |

## Versioning

SemVer + Keep a Changelog: every change operators should know about bumps `package.json` and adds a matching top entry `## [x.y.z] - YYYY-MM-DD` in `CHANGELOG.md`; the two always agree and there is no `Unreleased` section. **`package.json` is the only source of the version.** **MAJOR** when an upgrade needs manual steps (renamed variables, volume changes), **MINOR** for new services/options, **PATCH** for doc and script fixes. The changelog also records the component versions deployed with each platform release (for example `api 0.1.0, dashboard 0.1.0, storefront 0.1.0, mcp 0.1.0, docs 0.1.0, infra 0.1.0`) so any state can be reproduced.

- Before bumping, check whether the current version is already released (`git tag --sort=-creatordate`, tags are `vX.Y.Z`). **Released**: new version, new heading at the top, never add bullets to a released entry. **Not released yet**: keep the version and add bullets to its entry.
- `scripts/check-release.mjs` (CI job "Version & CHANGELOG" on PRs to `main`) enforces agreement; `release-pr.yml` opens/updates the `dev` → `main` PR when `CHANGELOG.md` changes on `dev`; merging it runs `release.yml` (tag `vX.Y.Z` + GitHub release). See `docs/release-process.md` for the promotion path.

## Editing rules

- Minimal, scoped changes; no drive-by rewrites of runbooks. Remove dead content immediately.
- Conventional Commits. Commits made with an AI assistant carry `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
- Never revert user changes or run destructive git commands unless asked.

## Working as the Copilot coding agent (issues → PRs)

- Branch from `dev`; PRs target `dev` (never `main`). Title in English, imperative.
- Restate the acceptance criteria as a checklist in the PR body; finish by ticking it and listing the validation commands you ran with their results. Describe rollout and rollback.
- If the issue is ambiguous or touches production data, DNS, certificates, billing or secrets handling in a way not covered here, open the PR as draft and ask in the description.
