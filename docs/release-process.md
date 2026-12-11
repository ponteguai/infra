# Release process

Applies to the five repositories: `ponteguai-api`, `ponteguai-dashboard`, `ponteguai-storefront` (which also holds the public documentation site), `ponteguai-mcp` and this
one (`ponteguai-infra`). The product repositories' own CI is defined in those repositories; this document says what each
gate is expected to cover so the platform can be released consistently. Every repository ships the same release automation
(see [Branches, pull requests and release automation](#branches-pull-requests-and-release-automation)).

## Versioning

- **Semantic versioning per repository** (`MAJOR.MINOR.PATCH`), tagged `vX.Y.Z` on `main`. **The `version` in `package.json` is the single
  source of truth** in every repository (this one only has a `package.json` for that): the api reports it in its logs, Sentry release and MCP
  server info, the mcp in its server info, images and GitHub releases use it. Never hard-code a version or read it from an env var
  (`APP_VERSION` and `GIT_SHA` no longer exist).
  - **api**: MAJOR for a breaking change of a public contract. HTTP breaking changes ship under a **new prefix** (`/v2`),
    never inside `/v1`; unversioned operational URLs (`/health`, `/webhooks/*`) must stay stable because they
    are registered in third-party consoles and in Caddy/Cloudflare. MINOR for additive endpoints/fields and migrations; PATCH for fixes.
  - **dashboard / storefront**: MINOR for features, PATCH for fixes; MAJOR only for a forced behavior change (for example
    a required new environment variable).
  - **mcp**: follows the **public API contract** (`GET /v1/public/openapi.json`): a breaking change there is a MAJOR here.
  - **infra**: MAJOR when an upgrade needs manual steps (renamed variables, volume changes), MINOR for new services/options,
    PATCH for doc and script fixes.
- Images are tagged with the exact version (`ponteguai/api:1.4.2`) and the short commit; never deploy `latest`.
- **Platform release = a set of versions.** Record it in the infra repository's `CHANGELOG.md` (the compose tags that
  were deployed, e.g. `api 1.4.2, dashboard 1.3.0, storefront 1.3.1, mcp 1.1.0, infra 1.2.0`) so any state can be reproduced.
- **Compatibility rule:** api version N must work with dashboard and storefront N-1 and N (deploy the api first; the frontends deploy independently on Vercel, so **a frontend rolled back with Instant Rollback meets the current api**). New api
  migrations follow expand/contract ([deploy.md](deploy.md#rollback-and-migrations)) so the previous api version keeps
  running against the new schema.

## Changelog and commits

- Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`, `ci:`; `!` or `BREAKING CHANGE:` for majors).
- Each repository keeps a `CHANGELOG.md` in the *Keep a Changelog* format: **one section per version, newest first, headed
  `## [x.y.z] - YYYY-MM-DD`** (Added / Changed / Fixed / Security / Removed), and **no `Unreleased` section**. A user-facing change bumps
  `package.json` and adds its entry in the same pull request; `package.json` and the top entry always agree
  (`scripts/check-release.mjs`). Breaking changes and **new or changed environment variables** are listed
  explicitly, because operators act on them.
- Commits made with an AI assistant carry the trailer `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Branches, pull requests and release automation

- **`dev` is the integration branch, `main` is production** and always releasable. Both are protected: no direct pushes, required status
  checks, at least one review (two for changes to RLS policies, encryption, billing or authentication). Create `dev` from `main` in each repository.
- Short-lived branches `feat/<topic>`, `fix/<topic>`, `docs/<topic>`, `chore/<topic>` branch from `dev` and are **squash-merged into `dev`** with a Conventional
  Commit title.
- A PR must: pass CI, describe rollout and rollback, update docs and the env matrix when variables change, bump `package.json` and `CHANGELOG.md`
  for user-facing changes, and never include secrets. Each repository's template enforces the checklist.
- **Release PR.** When `CHANGELOG.md` changes on `dev`, `release-pr.yml` opens (or updates) a PR `dev` → `main` titled with the top version and
  carrying its changelog entry as the body. CI job **Version & CHANGELOG** (`scripts/check-release.mjs`) fails when `package.json`, the top
  changelog entry and the latest `vX.Y.Z` tag disagree, or the version is not higher than the latest release. Merge the Release PR with a **merge
  commit** (squashing it would make `dev` diverge from `main`).
- **Release.** A push to `main` that changes `package.json` runs `release.yml` (it can also be run by hand: **Actions > Release > Run workflow**, branch `main`, which is how the very first release is started, because creating `main` from `dev` changes no file). It tags `vX.Y.Z`, publishes the GitHub release with that
  changelog entry (the tag step does nothing when the tag already exists) and, in the api and mcp, builds and pushes the images to GHCR in the same workflow (`ghcr.io/ponteguai/api`, `api-tools` and `mcp`, tagged with the `package.json` version). The image publish lives in `release.yml` itself because pushes made with the default `GITHUB_TOKEN` do not start other workflows; the same limit applies to
  CI on the Release PR (`RELEASE_PR_TOKEN` secret, optional; without it re-run CI by hand).
- **When CI runs** (every repository): on pushes to `dev` and on pull requests. A push to `main` is not built again, and on the `dev` → `main` Release PR only **Version & CHANGELOG** runs: the other jobs are skipped (a skipped job satisfies a required check) because the merged code is what `dev` already passed. This holds while `main` has nothing `dev` lacks: merge every hotfix back to `dev` (below); a hotfix PR into `main` from another branch runs the full CI.
- Required checks per product repository (expected): typecheck, lint, unit tests, **database tests against Postgres as the runtime
  role** (api), end-to-end suite (api, storefront, dashboard), build, `docker build` of the Dockerfile, dependency audit. This repository: [ci.yml](../.github/workflows/ci.yml)
  (`docker compose config`, yamllint, shellcheck, `caddy validate`, env matrix check, link check).

## Promotion path

```mermaid
flowchart LR
  pr["Release PR dev → main merged"] --> ci["CI: build + test + docker build"]
  ci --> tag["release.yml tags vX.Y.Z"]
  tag --> img["publish image to the registry"]
  img --> stg["staging: migrate, up, smoke + sandbox subset"]
  stg -->|"approved"| prod["production: migrate, up, verify"]
  prod --> note["release note + CHANGELOG"]
```

1. **Merge** the Release PR to `main` (CI green).
2. **Tag**: `release.yml` tags each repository that changed (`vX.Y.Z`, from `package.json`) and publishes the GitHub release. For the api and mcp the same workflow then builds and pushes the images to GHCR (`REGISTRY=ghcr.io/ponteguai`, `API_TAG` / `MCP_TAG` = the version, no `v`); the first time, open each package in GitHub (profile or organization > Packages > the package > Package settings) and set the visibility to **Public** so the VPS can pull without a token. The dashboard, storefront and docs deploy from Git to Vercel (a push to `main` is a production deployment; use the project's preview deployment for the staging check, or a protected production branch).
3. **Staging** (the **platform operator's** full stack with sandbox accounts, never offered to tenants: they only use production; [sandbox-validation](sandbox-validation.md), [domain-plan](domain-plan.md#environments-tenants-only-use-production)): set the api/mcp tags in `compose/.env`,
   `docker compose pull && docker compose run --rm migrate && docker compose up -d`, check the frontend **preview deployment** against that api, then the smoke checks in
   [deploy.md](deploy.md#verify) and the sections of the sandbox checklist the release touches (billing changes: the Stripe
   test-clock run; payment changes: the Pagar.me sandbox; domain changes: section 8).
4. **Production**: automatic for the api and mcp: after publishing, `release.yml` calls `deploy.yml`, which runs `scripts/deploy.sh` on the VPS (migrate, start, health check, rollback; approve it in the `production` environment when it has required reviewers; [deploy.md](deploy.md#automatic-deploy)). Order: **api first** (migrations run before it starts), then **promote the frontends** (dashboard, storefront, docs) in Vercel, then mcp. Verify health, then one real checkout and one webhook delivery. Record the Vercel deployment ids.
5. **Announce** (tenants, if user-facing) and record the platform release (the set of component versions) in this repository's `CHANGELOG.md`.

**Build once, promote the artifact, with one exception.** The api and mcp images are environment independent: promote the
same image from staging to production. The **dashboard and storefront bake `NEXT_PUBLIC_*` values at build time**
(Clerk publishable key, public URLs, the api origin), so they need **one build per environment** from the same commit (on Vercel a preview deployment and a production deployment are different builds with different variables);
record the commit/tag, not only the image digest or deployment id.

## Hotfixes and rollback

- Hotfix: branch from the production tag, fix, PR to `dev` and to `main` (cherry-pick if they moved apart), bump a PATCH, run the promotion
  path with the minimum checks that cover the fix.
- Rollback: **frontends** with Vercel's Instant Rollback on the project (environment variables are not rolled back with it); **api/mcp** by redeploying the previous image tags (Actions > Deploy > Run workflow, or `scripts/deploy.sh`). Schema changes are forward-only; a release that includes a migration must keep the
  previous version working (expand/contract). See [deploy.md](deploy.md#rollback-and-migrations).
- Never edit an already-applied migration file; add a new one. Never re-tag a published version.

## This repository

- Changes to compose, Caddy or scripts are released by tagging `ponteguai-infra`; servers update by pulling the tag.
- When a product repository changes its contract (a new/renamed environment variable, a port, a health path, a build
  argument), the same change must land here: `compose/docker-compose.yml`, `compose/.env.example`, `docs/env-matrix.md`.
  `scripts/check-env.ps1` compares them against the repositories' `.env.example` and code.
- Dependency updates for image tags and GitHub Actions come from Dependabot ([dependabot.yml](../.github/dependabot.yml)); review
  database and Caddy image bumps in staging first.
