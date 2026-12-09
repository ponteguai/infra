## What and why

<!-- One or two sentences. Link the issue or the release note. -->

## Type

- [ ] Compose / Caddy / deployment
- [ ] Documentation or runbook
- [ ] Scripts / CI
- [ ] Contract sync with a product repository (env vars, ports, health paths, build args)

## Checklist

- [ ] `docker compose --env-file compose/.env.example config -q` passes (CI runs it)
- [ ] Environment variables added, renamed or removed: `compose/.env.example`, `docs/env-matrix.md` and the secrets
      inventory are updated, and `pwsh scripts/check-env.ps1` reports no errors
- [ ] Caddyfile changes were validated (`caddy validate`) and the explanation in `caddy/README.md` still matches
- [ ] Image tags are pinned (no `latest`) and the reason for any change is in the description
- [ ] No secrets, real domains or tokens in the diff
- [ ] Docs updated where behaviour changed (`docs/deploy.md`, `docs/operations.md`, `docs/sandbox-validation.md`)
- [ ] Anything not verified is marked as such in the docs
- [ ] `CHANGELOG.md` and the `package.json` version updated (`node scripts/check-release.mjs` passes)

## Rollout and rollback

<!-- How is this applied on the server (commands), what happens to running services, and how do you undo it? -->

## Notes for reviewers

<!-- Risks, follow-ups, things deliberately left out. -->
