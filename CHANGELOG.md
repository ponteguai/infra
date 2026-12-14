# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [docs/release-process.md](docs/release-process.md).
Record the component versions deployed with each platform release here.

## [0.1.2] - 2026-12-12

Platform release with **api 0.5.0** (AI design generation removed) and a dashboard that shows the "build your own frontend with an AI tool" prompt.

### Removed (AI design wiring)
- `DESIGN_LLM_MODEL` and `DESIGN_AI_PER_HOUR` are removed from **compose/docker-compose.yml**, **compose/.env.example** and **docs/env-matrix.md**: api 0.5.0 no longer has the design model or its hourly guard and only logs a warning when they are still set. Remove them from Doppler or `compose/.env`. `LLM_API_KEY`, `LLM_API_URL` and `LLM_MODEL` now serve only the WhatsApp agents.

### Changed (docs for api 0.5.0)
- **Migration 0009** (`0009_store_external_frontend_url.sql`, api 0.5.0) gives each store an explicit external frontend address (`stores.external_frontend_url`) and lowers the "also allowed" origins to 3: every store's first allowed origin becomes its address and the next three stay, any further ones are dropped (check `select id, cardinality(allowed_origins) from stores where cardinality(allowed_origins) > 4` before deploying if you want to know). Nothing to configure.
- **Migration 0008** (`0008_whatsapp_buyer_notifications.sql`, api 0.5.0) is additive: three per-store switches for WhatsApp messages to buyers (off by default) and wider checks on the notification ledger. Nothing to configure: the messages go through the store's own connected WhatsApp channel and Evolution, which the api already uses.
- **Migration 0007** (`0007_remove_ai_design.sql`) runs before api 0.5.0 starts and drops the `design_runs` table and the `designRunsPerMonth` key of every plan's limits (plans now have five limits: stores, members, channels, agents, `aiRepliesPerMonth`). It is not reversible: back up first, deploy the api before the dashboard ([docs/deploy.md](docs/deploy.md#rollback-and-migrations)). **Plans created through `docs/deploy.md` must not send `designRunsPerMonth` any more**: the plan table, the example body and the margin figures (no design runs) are updated.
- **docs/deploy.md**, **docs/domain-plan.md**, **docs/architecture.md**, **docs/operations.md**, **docs/sandbox-validation.md**: no api endpoint waits for a model call any more, so Cloudflare's 125 s proxy timeout (524) affects none (the options for the AI design suggestion are gone); the design studio runbook steps, the `design_runs` data inventory row, the SSRF reference-URL node of the trust diagram and the Redis fail-closed notes are removed; sandbox section 6 validates only the Gateway and the agents.
- **README.md**, **caddy/README.md**, **caddy/Caddyfile**, **caddy/Caddyfile.cloudflare**: the AI design studio sentence is replaced by the prompt owners hand to their own AI tool, which builds a custom frontend through the public MCP server. The Caddy 8 MB body cap is unchanged; its comment no longer refers to the design studio.

### Added
- **docs/monitoring.md** (linked from the README and operations.md): what each monitoring layer catches, the GitHub uptime workflow and its honest limits (delayed or skipped schedules, 5-minute minimum, disabled after 60 days without activity in a public repository, minutes on a private one), step-by-step setup of a free external monitor (UptimeRobot, with Better Stack as the alternative), the Sentry alert rules and the api's e-mail alerts.
- **Uptime checks:** `.github/workflows/uptime.yml` (every 5 minutes and on demand, no secrets) probes the endpoints in the repository variables `UPTIME_API_URL`, `UPTIME_MCP_URL`, `UPTIME_STOREFRONT_URL`, `UPTIME_DASHBOARD_URL` and `UPTIME_DOCS_URL` (unset = skipped; optional `UPTIME_<SERVICE>_EXPECT` for the expected body) with **scripts/uptime-check.mjs**. A service that fails two probes in a run (20 s apart) gets one GitHub issue `Uptime: <name> is down` (label `uptime`), reminded at most hourly and closed with a "Recovered" comment. **To enable it:** set the variables (*Settings > Secrets and variables > Actions > Variables*); the schedule runs once this is on `main`.
- **Sentry alerts:** **scripts/sentry-alert-rules.mjs** creates or updates, idempotently (`--dry-run` by default, `--apply` to write), the alerts `ponteguai: <project>: New issue | Issue regression | Spike` of the projects `api`, `mcp`, `dashboard` and `storefront` through Sentry's current Alerts API with a `SENTRY_AUTH_TOKEN` you provide (not stored anywhere in this repository). Not yet run against a live organization.
- **ci.yml** runs `node --test scripts/*.test.mjs` (job "script tests"); `uptime.yml` is covered by the existing yamllint job.
- **docs/env-matrix.md**, **compose/.env.example** and the `api` service of **compose/docker-compose.yml** carry the api's alert settings `PLATFORM_ALERT_EMAILS` (comma separated, empty = no platform alerts; set it in production), `HEALTH_MONITOR_INTERVAL_SECONDS` (300), `ALERT_QUEUE_BACKLOG_SECONDS` (300) and `ALERT_REMINDER_HOURS` (6). All optional: empty keeps the api's defaults. **scripts/check-env.ps1** accepts `-EnvFile` (or the process environment, e.g. `doppler run --`) and warns when `PLATFORM_ALERT_EMAILS` is empty in production; it fails on values the api refuses at boot.
- **docs/env-matrix.md** documents the dashboard's optional `STORE_MCP_URL` (public MCP base address, default `https://mcp.<storefront host without www.>`; a Vercel variable, not passed by compose). **scripts/check-env.ps1** lists it among the dashboard variables compose does not pass.
- **docs/env-matrix.md**, **compose/.env.example** and the `api` service of **compose/docker-compose.yml** carry the api's payment reminder settings (WhatsApp reminders to buyers of unpaid orders, api 0.5.0): `PAYMENT_REMINDERS_ENABLED` (`true`; `false` stops the job) and `PAYMENT_REMINDER_INTERVAL_SECONDS` (600, 60-3600). Both optional: empty keeps the defaults. Migration `0012_payment_reminder_events.sql` (api 0.5.0, additive) runs with the api's migrations.

## [0.1.1] - 2026-12-11

### Added (Sentry for every service)
- The api, mcp, dashboard and storefront each report to their own Sentry project (`api`, `mcp`, `dashboard`, `storefront`, org `ponteguai`). Compose passes `MCP_SENTRY_DSN` to the mcp container as its `SENTRY_DSN` (the api keeps `SENTRY_DSN`); `SENTRY_ENVIRONMENT` and the sample rates are shared. **compose/.env.example** and **docs/env-matrix.md** document them, including the dashboard and storefront variables that live on Vercel (`NEXT_PUBLIC_SENTRY_DSN` and `NEXT_PUBLIC_SENTRY_ENVIRONMENT`, one value each for server, edge and browser, plus `SENTRY_TRACES_SAMPLE_RATE` and the optional `SENTRY_AUTH_TOKEN`). Deploy mcp, dashboard and storefront with their Sentry changes.

### Added (admin health)
- `MCP_HEALTH_URL` (optional, default `http://mcp:3100/health`, `off` to skip): where the api's platform health page checks the public MCP server and reads its version; wired in **compose**, **.env.example** and **env-matrix.md**. Deploy api 0.4.0 and mcp 0.4.0 together to see the MCP version.

### Changed (plans have a dashboard screen)
- **docs/deploy.md** (*Create the plans*): the plans can now be created and edited in the dashboard admin, **Administração da plataforma › Planos** (`/admin/plans`, dashboard 0.3.0): list, **Novo plano**, edit, monthly price change and archive/reactivate. The `/v1/admin/billing/plans` API reference stays for scripted setups.

## [0.1.0] - 2026-12-09

### Added (automatic deploy)
- **scripts/deploy.sh** `<api|mcp> <version>`: lock, `git pull --ff-only`, pull, migrate (api) before touching the running service, `up -d`, wait for the health check, record the tag in `compose/versions.env`; when the new version is not healthy it starts the previous tag again and fails.
- **scripts/deploy-ssh.sh**: forced command for the CI SSH key (only `deploy <api|mcp> <x.y.z>` is accepted). The api and mcp `release.yml` call a new `deploy.yml` after publishing (also runnable by hand to redeploy or roll back); it is a no-op until the `production` environment has `DEPLOY_HOST`. Optional Tailscale keeps the SSH port closed.
- **scripts/compose.sh** reads `compose/versions.env` (git-ignored) so the deployed tags win over `API_TAG`/`MCP_TAG` in Doppler. One-time setup in **docs/deploy.md#automatic-deploy**; **release-process.md** and **env-matrix.md** updated.

### Changed (CI only on dev)
- CI in every repository runs on pushes to `dev` and on pull requests; pushes to `main` are not built again and the `dev` → `main` Release PR runs only the version/CHANGELOG check (**release-process.md**).

### Changed (docs have no host of their own)
- The documentation is served by the storefront at `ponteguai.com.br/docs`, `/manual` and `/reference`; the leftover mentions of a `docs.` host and DNS record (README, deploy, domain-plan, operations) are gone.

### Added (images from GHCR)
- The api and mcp release workflows publish the images, `REGISTRY=ghcr.io/ponteguai` and the tags are the version (**docs/deploy.md**, **release-process.md**, **env-matrix.md**).

### Changed (ACME contact fixed in the Caddyfiles)
- `ACME_EMAIL` is gone: the Let's Encrypt account contact is written directly as `email admin@ponteguai.com.br` in **Caddyfile**, **Caddyfile.selfhost** and **Caddyfile.cloudflare**, so compose, CI, `.env.example`, the docs and the validation commands no longer pass it. A forked deployment edits that line.

### Removed (api environment variables `METRICS_TOKEN`, `STORAGE_PUBLIC_BASE_URL`, `VERCEL_API_URL`, `CLERK_API_URL`, `STRIPE_API_BASE_URL`)
- The api no longer reads them (a leftover value only logs a warning): **compose/.env.example**, **docker-compose.yml**, **docs/env-matrix.md** (variables and the secret-rotation row), **docs/deploy.md**, **docs/operations.md** (Metrics: no scrape endpoint) and **docs/sandbox-validation.md** no longer mention them, and `scripts/check-env.ps1` has no test-only exception left. Delete them from your real `.env` files; nothing else to do.

### Changed (api migrations squashed into one baseline)
- The api's 27 development migrations are now one baseline (`0001_init.sql`, see the api changelog). **docs/deploy.md** loses the three upgrade procedures (test-mode backfill, plans import from `BILLING_PLANS`, the 0023 domain reset announcement) because a first deploy has none of them; "Plans: the first deploy" and the launch plans remain. **docs/operations.md 5.19** is now a template for a future custom-domain reset; the architecture, domain-plan, sandbox-validation and env-matrix docs no longer cite migration numbers.

### Added (secrets from Doppler on the VPS)
- **scripts/compose.sh**: runs `docker compose` through `doppler run` (service token of the `infra` project, `prd` config), so the VPS needs no `.env` with secrets; **docs/deploy.md** "Configure" explains the token, the wrapper and that a changed secret needs `up -d <service>`. The dashboard and storefront (Vercel) are fed by Doppler's Vercel integration. The plain `compose/.env` way keeps working.

### Added (shared Evolution behind a gatekeeper; api migration 0027)
- **compose/.env.example**, **docker-compose.yml** and **docs/env-matrix.md**: `EVOLUTION_INSTANCE_PREFIX` (set it, with the gatekeeper project key as `EVOLUTION_API_KEY`, when Evolution is shared; leave empty with the bundled Evolution). Migration 0027 adds `channels.instance_token_ciphertext`; run `credentials:rewrap` after a KEK change as before.

### Added (store test mode; api migration 0024, ADR 32)
- **Release automation and versioning**: the repository has a `package.json` (version only) so it follows the same flow as the product repositories (`release-pr.yml`, `release.yml`, `scripts/check-release.mjs`, CI job "Version & CHANGELOG"); `.github/copilot-instructions.md` documents the conventions; **docs/release-process.md** describes the `dev` → `main` flow, and the e2e harness moved out of the retired `ponteguai-e2e` repository into `ponteguai-api/e2e`. `APP_VERSION` and `GIT_SHA` are gone from `compose/.env.example`, the compose file and `docs/env-matrix.md`: the api's release is the `version` of its `package.json`.
- **docs/deploy.md**: new "Upgrade: store test mode (migration 0024)": after the migration run `credentials-backfill-mode` (`docker compose run --rm --no-deps api node dist/cli/credentials-backfill-mode.js`, `pnpm run credentials:backfill-mode:prod` in the api repository) **dry run first, then real, then a second dry run**, before announcing the release; idempotent, resumable (`--after`), needs the api environment (runtime role and KEK), exits `1` when a credential cannot be read; the first-deploy checklist (latest migration 0024, the backfill item, the sandbox check of `paymentsMode`/`isTest`).
- **docs/operations.md**: runbooks 5.23 (orders counted and not counted in the fee base: how to read `GET /v1/admin/tenants/:id`, manual orders are operator-asserted and audited), 5.24 (a tenant says revenue is lower than expected) and 5.25 (stale test banner after a key switch, 60 s profile cache).
- **docs/sandbox-validation.md**: section 4c (save a sandbox key and check `paymentsMode`/`mode`, public `testMode`, checkout `isTest`, `[TESTE]` e-mails, banner and `noindex`, dashboard filters and figures, admin tenant detail, manual orders live, switch to a live-shaped key, old orders keep the flag, the backfill), an explicit test-order exclusion check in the Stripe test-clock renewal (5.3 step 4) and a production go-live rehearsal note (the real production key is used only there).
- **docs/architecture.md**: ADR 32 "Test mode is derived from the key and snapshotted on the order" (heuristic, history not rewritten, operator-asserted manual orders, fee base excludes test orders, migration/backfill); checkout and renewal diagrams and the refund note mention it.

### Added (plan limits for WhatsApp, AI agents, AI replies and design runs; api migration 0026)
- **docs/deploy.md, "Launch plans"**: the planned ladder (Start R$149 at 3%, Pro R$299 at 2%, Scale R$599 at 1%, 14-day trial, a restrictive default plan) with its limits, the cost assumptions behind it (VPS, AI reply, design run, Stripe) and an example `POST /v1/admin/billing/plans` body; the docs no longer point to a dashboard `/admin/plans` screen that does not exist.
- **docs/deploy.md** (migration 0026 needs no follow-up; give the default plan restrictive limits because a tenant without a subscription is never charged the fee), **docs/env-matrix.md** (`DESIGN_AI_PER_HOUR` is now a platform-wide guard on top of the plan's monthly design limit), **docs/operations.md** (data inventory: `design_runs`; runbook 5.2 step 8: a tenant's agent stopped answering because its monthly AI replies are used up).

### Changed (environments)
- **Public documentation site merged into the storefront; internal pages kept as Markdown** (infra `CHANGELOG.md`): `ponteguai-docs` no longer exists. The documentation (developer guides, the pt-BR "Manual do lojista", the public API reference) is served by the storefront project at the root of `ponteguai.com.br`; there is no `docs.` host, no docs Vercel project and no docs variables outside the storefront's. The four internal pages (dashboard API, admin API, audit log, architecture) are Markdown in `ponteguai-storefront/docs-internal/`, never published.
- **Managed Redis (Upstash) documented as the shared rate-limit store**: `compose/.env.example`, **docs/env-matrix.md** and **docs/deploy.md** show the `REDIS_URL=rediss://default:<password>@<name>.upstash.io:6379` form (no compose profile needed), the per-command billing (every rate-limited request is one command, so set a budget) and the advice to create the database in the region closest to the VPS because of the 500 ms command timeout. Not verified: the api's Lua rate-limit script against a live Upstash database (run the doctor's Redis check and the two-instance limit test of the sandbox checklist, section 10).
- **LLM through the Vercel AI Gateway**: `compose/.env.example`, `compose/docker-compose.yml` and **docs/env-matrix.md** default `LLM_API_URL` to `https://ai-gateway.vercel.sh/v1` and `LLM_MODEL` to `openai/gpt-4o-mini` (Gateway model ids are `provider/model`); the secrets inventory, **docs/operations.md** (cost spikes: lower the key's Gateway budget), **docs/deploy.md** and the architecture diagram name the Gateway; **docs/sandbox-validation.md** section 6 is now "Vercel AI Gateway (and Gemini directly)". Every prompt, including customers' messages, passes through Vercel: list it among the data processors. Not verified: the design request (`response_format: json_object`, images) on each Gateway model.
- **docs/domain-plan.md**, **docs/deploy.md**, **docs/release-process.md**: **tenants only use production**; the staging stack is for the platform operator only (releases, migrations, integrations). The staging dashboard hostname `app.stg.` is optional: a Vercel preview deployment of the dashboard against the staging api is an alternative (the preview origin must be in the staging api's `CLERK_AUTHORIZED_PARTIES` and allowed by the Clerk development instance: *unverified*).
- Not verified: whether saving a key validates it against Pagar.me, the refund of an old test order after a key switch, the storefront's actual cache time for the profile, the Clerk development instance with Vercel preview origins.

### Changed (API edge: DNS-only + Let's Encrypt first, Cloudflare proxy optional later; ADR 31)
- **Caddy**: the default `Caddyfile` no longer assumes the Cloudflare proxy: `api.` and `mcp.` are DNS-only (grey cloud) records straight to the VPS and Caddy obtains **Let's Encrypt** certificates (HTTP-01 / TLS-ALPN-01); no Origin CA `tls`, no Cloudflare ranges in `trusted_proxies`. The upstream gets exactly one trustworthy `X-Forwarded-For`
  (`header_up X-Forwarded-For {client_ip}`, the TCP peer) and `X-Real-IP`, `Forwarded`, `CF-Connecting-IP`, `True-Client-IP` are dropped, so `TRUST_PROXY_HOPS=1` is correct. New `ACME_CA` variable (default Let's Encrypt production; the staging directory for dry runs). All MCP routing improvements, the `/metrics` 404 and the body limits are kept.
  `Caddyfile.selfhost` follows (apex, `www.`, `app.` also Let's Encrypt, DNS-only).
- **Optional Cloudflare-proxy variant**: `caddy/Caddyfile.cloudflare` (the previous Caddyfile: Origin CA `tls`, Cloudflare ranges, `CF-Connecting-IP`) selected with the compose override `compose/docker-compose.cloudflare.yml`, which also mounts `caddy/origin/`. The default compose file no longer mounts `caddy/origin/` nor passes `ORIGIN_CERT`/`ORIGIN_KEY`; it still publishes 80, 443 and 443/udp and keeps `caddy_data`/`caddy_config` volumes.
- `API_TRUST_PROXY_HOPS` / `MCP_TRUST_PROXY_HOPS` default `1` (Caddy only), documented as `2` (Cloudflare + Caddy) when the proxy is on (the variant sends a single `X-Forwarded-For` value, so `1` gives the same address there).
- **Docs**: `domain-plan.md` (api/mcp DNS-only, "Optional: turn the Cloudflare proxy on later"), `deploy.md` (ports 80/443 open, Let's Encrypt prerequisites and rate limits, staging dry run, "Turn on the Cloudflare proxy (optional)" runbook with rollback and the 125 s timeout constraint), `env-matrix.md`, `operations.md` (runbooks 5.20-5.22; proxy-only items marked),
  `architecture.md` (ADR 31, default-path diagram), `sandbox-validation.md` (edge checks incl. the `X-Forwarded-For` spoof test; proxy checks optional), `caddy/README.md`, `README.md`.
- CI validates the four Caddyfiles and the Cloudflare override (default stack must not mount `caddy/origin`).

### Changed (hosting layout: frontends on Vercel, API on a VPS; ADRs 29 and 30)
- **Compose**: the primary stack is `migrate`, `api`, `mcp`, `caddy`. `dashboard` and `storefront` moved to the profile `selfhost-frontends` (local full stack and Vercel-outage fallback; the example `.env` enables it with `localdb`); Redis is the profile `redis`
  (also started by `whatsapp`) and `REDIS_URL` defaults to empty; Caddy's `depends_on` for the frontends is optional. The api service gets `VERCEL_API_TOKEN`, `VERCEL_PROJECT_ID`, `VERCEL_TEAM_ID`, `VERCEL_API_URL`, `FRONTEND_TRUST_TOKEN` and `FRONTEND_RATE_LIMIT_PER_MINUTE`;
  the storefront service (profile) gets `FRONTEND_TRUST_TOKEN` and `TRUST_FORWARDED_FOR`. `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` is no longer `:?`-required (Compose evaluates it even for a disabled profile).
- **Caddy**: `Caddyfile` serves only `api.` and `mcp.` behind the Cloudflare proxy with a **Cloudflare Origin CA certificate** (`caddy/origin/`, `ORIGIN_CERT`/`ORIGIN_KEY`), trusts Cloudflare's ranges and hands the upstream one `X-Forwarded-For` value (`client_ip`), so
  `API_TRUST_PROXY_HOPS` stays 1. New `Caddyfile.selfhost` (the same plus apex, `www.`, `app.`); `Caddyfile.local` keeps the local full stack. `/internal/*` is no longer special-cased. The edge README documents the Origin CA / DNS-01 options.
- **Docs rewritten for the new layout**: `deploy.md` (Supabase, Cloudflare DNS, VPS, Vercel projects/plan/token/trust token, Clerk, Stripe, e-mail, checklist, rollback across independent frontends, fallback, scaling, cost estimate), `domain-plan.md` (what runs where, DNS records), `env-matrix.md` (Vercel project vs VPS,
  new and removed variables, secrets inventory), `architecture.md` (container diagram, domain onboarding and buyer request path sequences, trust boundaries, ADRs 29-30), `operations.md` (runbooks 5.3 and 5.14-5.19), `sandbox-validation.md` (section 8 with ordered Vercel steps), `release-process.md`.
- CI validates the three Caddyfiles with a throwaway origin certificate, the production service set (`api caddy mcp migrate`) and every profile.
- `scripts/check-env.ps1` ignores `VERCEL` (set by the platform).

### Announcement needed
- **Existing tenants' custom domains were reset to `pending` by the api's migration 0023** (new DNS records are needed): follow [operations 5.19](docs/operations.md#519-announcing-a-custom-domain-reset) **before** deploying.

### Added
- Compose stack (Postgres, Redis, api, dashboard, storefront, MCP, Caddy, optional Evolution API), Caddyfiles, deployment runbook, architecture, environment matrix, sandbox validation checklist,
  operations and release documents, helper scripts and CI.
- Compose `maintenance` profile (`storage-setup`, `storage-sweep`, `audit-purge`) and `tools` profile; env matrix, runbooks,
  sandbox steps and architecture for refunds, audit log, platform admin, carriers and uploads.
- **AI access** (authenticated MCP server inside the api, OAuth through Clerk, off by default): Caddy routes `/mcp` and
  `/.well-known/oauth-protected-resource/mcp` of the api host unmodified (original `Host`, no compression, flushed responses,
  long timeouts; the `api.` site is a set of `handle` blocks); compose passes
  `MCP_ENABLED`, `MCP_RESOURCE_URL`, `CLERK_PUBLISHABLE_KEY` and `MCP_REQUEST_TIMEOUT_MS` to
  the api; env matrix, `.env.example` and secrets inventory; deploy step "Enable AI access (optional)" (migration `0022`,
  Clerk Dashboard steps, doctor check `mcp server`), operations runbook 5.13 (401 loops, 421, Clerk outage, limits, kill
  switches, audit by `actor_type=mcp`, privacy and the AI-vendor implication), sandbox section 12, architecture 3.9 with
  the OAuth and tool sequence, trust boundaries and ADRs 23-27.

### Changed (earlier)
- **No platform subdomains for stores** (ADR 28): a store is reachable only at `https://<PLATFORM_DOMAIN>/<slug>` (also `www.`)
  or on a tenant's own verified custom domain; no wildcard DNS record or certificate.

### Removed
- **AWS KMS from the env contract** (follows the api): `KEK_PROVIDER`, `ALLOW_LOCAL_KEK`, `AWS_KMS_KEY_ID`, `AWS_KMS_PREVIOUS_KEY_IDS`, `AWS_REGION`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are gone from the compose file, `compose/.env.example`, `docs/env-matrix.md` and `scripts/check-env.ps1`; `MASTER_KEY` is the only key-encryption key and is required in production. The KMS runbook and sandbox steps are replaced by a `MASTER_KEY` recovery runbook (operations 5.5), and ADR 16 is marked dropped.
- **Cloudflare for SaaS and Caddy on-demand TLS**: `DOMAIN_CNAME_TARGET`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID`, `INTERNAL_API_TOKEN` (compose, `.env.example`, matrix, docs), the `ask` hop on `127.0.0.1:9123`, the `cdn.` DNS record and the catch-all `https://` site of the Caddyfiles.
- `NEXT_PUBLIC_STOREFRONT_SUBDOMAIN_DOMAIN` (compose build arg for the dashboard, `.env` docs, env matrix, domain plan).
- The wildcard DNS record, the wildcard (DNS-01) certificate option and the Universal-wildcard-certificate note.
