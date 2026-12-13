# Ponteguai

Ponteguai is a multi-tenant SaaS for Brazilian buyers who purchase in Paraguay and resell or ship across Brazil. Each
tenant gets a catalog, orders with **several shipments each**, a public storefront at `<platform domain>/<slug>`
or on its **own domain**, and WhatsApp sales agents. Tenants bring **their own Pagar.me keys**: the
platform never holds funds; it earns a Stripe subscription plus a percentage of each tenant's revenue, added as a second
line to the renewal invoice. Authentication is Clerk, e-mail goes through a multi-provider failover, a public read-only MCP
server lets AI tools build store pages against the public API, an **authenticated MCP server inside the api** (opt-in per
company, OAuth through Clerk) lets AI clients such as Claude, Cursor and VS Code manage a company's shop, and owners can hand a prompt to their own AI tool (ChatGPT, Claude, Lovable...), which builds a custom frontend through the public MCP server.

This repository (`ponteguai-infra`) is the **entry point of the platform**: how the pieces fit together, how to run them
locally, and everything needed to deploy and operate them. It contains no product code.

## Repositories

| Repository | What it is | Stack | Runs on | Port | Health |
|---|---|---|---|---|---|
| [`ponteguai-api`](../ponteguai-api) | Multi-tenant backend: catalog, orders, payments, domains (through Vercel), storefront API, WhatsApp agents, billing, authenticated MCP server (`/mcp`) | NestJS 12, Drizzle, Postgres (RLS), Clerk | **VPS** (`api.`) | 3001 | `GET /health` |
| [`ponteguai-dashboard`](../ponteguai-dashboard) | Staff UI (pt-BR) | Next 16, React 19, Clerk, Tailwind 4 | **Vercel** (`app.`) | 3000 in the fallback image | `GET /api/health` |
| [`ponteguai-storefront`](../ponteguai-storefront) | Public stores, one deployment for all hosts (`ponteguai.com.br/<slug>` and every tenant domain), **plus the public documentation site** (developer guides, "Manual do lojista", API reference) at the root of `ponteguai.com.br` | Next 16, host-based multi-tenancy | **Vercel** (apex, `www.`, tenant domains) | 3000 in the fallback image (3002 with `pnpm dev`) | `GET /api/health` |
| [`ponteguai-mcp`](../ponteguai-mcp) | **Public**, read-only MCP server over the public API (for building storefronts) | Node 22, MCP SDK | **VPS** (`mcp.`) | 3100 (`--http`) | `GET /health` |
| `ponteguai-infra` (this) | Compose stack for the VPS, Caddy edge, runbooks, platform docs | Docker Compose, Caddy | VPS | 80/443 | n/a |

The sibling links assume the repositories sit side by side (`scripts/bootstrap.ps1` checks and clones them).

## Architecture at a glance

```mermaid
flowchart TB
  user["Browsers / AI clients / provider webhooks"] --> cfdns["Cloudflare DNS<br/>(all records DNS only)"]
  cfdns -->|"apex, www, app, tenant domains"| vercel
  cfdns -->|"api., mcp.: A record to the VPS"| caddy
  subgraph vercel["Vercel (gru1)"]
    sf["storefront<br/>apex, www., every tenant domain"]
    dash["dashboard (app.)"]
    docs["docs (docs.)"]
  end
  subgraph vps["VPS Sao Paulo (compose)"]
    caddy["Caddy :80 :443<br/>Let's Encrypt, fixed hostnames"] -->|"api. (incl. /mcp for AI access)"| api["api"]
    caddy -->|"mcp. (public, read-only)"| mcp["mcp"]
  end
  dash -->|"server-side"| caddy
  sf -->|"SSR + host resolution<br/>X-Frontend-Token"| caddy
  user -.->|"buyer actions (CORS)"| caddy
  mcp --> api
  api --> db[("Postgres + Storage<br/>Supabase Sao Paulo, RLS")]
  api -->|"domains API"| vapi["Vercel REST API"]
  api --> ext["Clerk, Stripe, Pagar.me (tenant keys),<br/>Evolution API, LLM, SMTP providers"]
```

Details, request flows (checkout, billing renewal, WhatsApp, custom domains through Vercel, the buyer request path), the RLS and encryption models and the list
of architectural decisions: [docs/architecture.md](docs/architecture.md). Where each hostname runs and its DNS record: [docs/domain-plan.md](docs/domain-plan.md).

## Run everything locally

Requirements: Docker with Compose v2, Git, Node 22 (to generate secrets), PowerShell or bash. A Clerk **development**
application (free) for the sign-in screens.

```powershell
# 1. Layout check (clones missing repositories when you pass -BaseUrl https://github.com/<org>)
.\scripts\bootstrap.ps1

# 2. Configure
cd compose
Copy-Item .env.example .env
#   MASTER_KEY ............................ generate (commands are in .env.example / docs/env-matrix.md), back it up apart from the database
#   CLERK_SECRET_KEY, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ... from your Clerk dev instance

# 3. Start (builds the images; first build takes a few minutes). The example enables COMPOSE_PROFILES=localdb,selfhost-frontends:
#    a local Postgres and the dashboard + storefront containers (in production those two are on Vercel)
docker compose up -d --build
docker compose ps                      # wait until everything is healthy
```

```bash
./scripts/bootstrap.sh && cd compose && cp .env.example .env && docker compose up -d --build
```

Then trust Caddy's local CA once ([caddy/README.md](caddy/README.md#local-use)) and open:

| URL | What |
|---|---|
| `https://app.localhost` | Dashboard (sign up, create a company) |
| `https://api.localhost/health` | API |
| `https://localhost/<slug>` | A store in path mode (stores have no `<slug>.localhost` subdomain) |
| `https://mcp.localhost/health` | MCP server |
| `http://127.0.0.1:3000`, `:3001`, `:3002`, `:3100` | The services directly (loopback only) |

Custom domains are Vercel's and cannot be reached locally: with no Vercel variables the api's development adapter turns a domain `active` on "verify".
Add Clerk's `https://app.localhost` (or `http://localhost:3000`) to the Clerk instance's allowed origins if it asks.
WhatsApp is optional: `docker compose --profile whatsapp up -d` and see [sandbox-validation](docs/sandbox-validation.md#7-evolution-api-whatsapp).
The production stack is only api + mcp + caddy: `COMPOSE_PROFILES=` (empty) and `CADDYFILE=../caddy/Caddyfile` (DNS-only records, Let's Encrypt certificates, ports 80/443 open), see [docs/deploy.md](docs/deploy.md). Putting the Cloudflare proxy in front later is optional
(`docker-compose.cloudflare.yml` + `caddy/Caddyfile.cloudflare`, [runbook](docs/deploy.md#turn-on-the-cloudflare-proxy-optional)).
Stop with `docker compose down` (add `-v` to delete the data volumes).

Not running Docker? Each repository also runs natively (`pnpm install`, then `pnpm dev`); the api needs Postgres
(`pnpm infra:up` in its repository; Redis is optional). Their READMEs are the reference.

> The compose stack has been validated syntactically (`docker compose config` for the default, production, all-profile and Cloudflare-override sets, the real Caddy binary on the four Caddyfiles, a fake-upstream test that a forged `X-Forwarded-For` never reaches the api) but **not started**
> end to end: no Docker daemon was available when it was written. Expect to fix small things on the first run and
> report them.

## Documentation

| Document | For |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Context and container diagrams, request flows, RLS and encryption, trust boundaries, ADRs (29-31: frontends on Vercel, domains via Vercel, API edge DNS-only first; 32: store test mode derived from the key) |
| [docs/deploy.md](docs/deploy.md) | Production runbook: Supabase, Cloudflare DNS, the VPS (Compose, Caddy, Let's Encrypt), the optional Cloudflare-proxy switch and its rollback, Vercel (three projects, the API token, the trust token), Clerk, Stripe, e-mail, the launch plans, checklist, rollback, backups, fallback, scaling, costs |
| [docs/env-matrix.md](docs/env-matrix.md) | Every environment variable of every service (Vercel project vs VPS), secrets inventory and rotation |
| [docs/domain-plan.md](docs/domain-plan.md) | Hostnames (what runs where), DNS records and environment values for `ponteguai.com.br`; environments (tenants only use production, staging is the operator's) |
| [docs/sandbox-validation.md](docs/sandbox-validation.md) | Ordered checklist to validate with real Clerk (including the AI-access OAuth flow), Pagar.me (refunds, store test mode), Stripe (test clocks), Evolution, Vercel domains, e-mail, Vercel AI Gateway (and Gemini) and Supabase accounts |
| [docs/operations.md](docs/operations.md) | Monitoring, SLOs, alerts, incident playbooks (domains, Vercel API, rate-limit storms, test-mode orders and the fee base), on-call, LGPD notes |
| [docs/monitoring.md](docs/monitoring.md) | Monitoring and alerts: the GitHub uptime workflow and its limits, the external uptime monitor (steps), the Sentry alert rules script, the api's e-mail alerts (`PLATFORM_ALERT_EMAILS` and friends) |
| [docs/release-process.md](docs/release-process.md) | Versioning, changelog, branches, promotion, tagging |
| [caddy/README.md](caddy/README.md) | The edge: fixed hostnames, Let's Encrypt, the real client IP and the forged-header handling, the optional Cloudflare-proxy variant (ranges, Origin CA certificates) |

## Repository layout

```
compose/        docker-compose.yml, docker-compose.cloudflare.yml (optional proxy override) and .env.example (api, mcp, caddy; profiles localdb, redis, whatsapp, selfhost-frontends, maintenance, tools)
caddy/          Caddyfile (production: api + mcp), Caddyfile.cloudflare (optional proxy variant), Caddyfile.selfhost (+ frontends), Caddyfile.local, origin/ (proxy variant: Origin CA files, git-ignored), explanation
docs/           platform documentation
scripts/        bootstrap.ps1 / bootstrap.sh, check-env.ps1, check-release.mjs, uptime-check.mjs, sentry-alert-rules.mjs (and their `*.test.mjs`)
.github/        CI for this repository, the scheduled uptime check (uptime.yml), Dependabot
```

`scripts/check-env.ps1` compares each service's `.env.example` and the variables its code reads with
`docs/env-matrix.md` and the compose file: run it whenever a repository adds an environment variable.

## Status

The four product projects are feature complete against local fakes; the hardening phase (shared rate limiting,
persistent AI queue, metrics, error tracking, uploads) and the validation with real provider accounts are in progress.
Do not take real payments before [docs/sandbox-validation.md](docs/sandbox-validation.md) is done.

## License

Proprietary, all rights reserved. No license is granted to use, copy, modify or distribute this software or its
documentation without written permission of the owner.
