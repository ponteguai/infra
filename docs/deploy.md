# Deployment runbook

Hosting layout of `ponteguai.com.br` (decision in [architecture](architecture.md#7-decisions-adr-style) ADRs 29 and 30):

| Where | What runs there |
|---|---|
| **Vercel** (region São Paulo, `gru1`) | The two frontends: the **storefront** (one project that serves `ponteguai.com.br/<slug>`, `www.`, **every tenant's custom domain** and the public **documentation site** at the root of `ponteguai.com.br`) and the **dashboard** (`app.`) |
| **VPS in São Paulo** (Docker Compose + Caddy) | **Only** the api (`api.`, including `/mcp`, the webhooks and the AI worker) and the public read-only MCP server (`mcp.`) |
| **Supabase** (São Paulo) | Postgres (transaction pooler for the app, direct or session connection for migrations) and Storage |
| **Cloudflare** | Authoritative DNS (every record **DNS only / grey cloud**, including `api.` and `mcp.`) and Email Routing (inbound). Its proxy in front of `api.`/`mcp.` is an optional later step ([runbook](#turn-on-the-cloudflare-proxy-optional)) |

Redis only when a second api instance exists. Cloudflare for SaaS, the Caddy on-demand TLS endpoint, `DOMAIN_CNAME_TARGET` and the `cdn.` record are gone.
The dashboard and storefront Docker images remain as a **self-hosting fallback** (compose profile `selfhost-frontends`, [below](#fallback-the-frontends-on-the-vps)).

**Tenants only use production.** There is no tenant-facing staging: a tenant rehearses a purchase inside production by saving a Pagar.me **sandbox key** (`sk_test_...`), which puts the store in [test mode](architecture.md#adr-32-test-mode-is-derived-from-the-key-and-snapshotted-on-the-order). The **staging** stack mentioned in this runbook, in [release-process](release-process.md) and in
[sandbox-validation](sandbox-validation.md) is for the **platform operator only** (releases, migrations, integrations against sandbox accounts); its hostnames, including an optional `app.stg.` dashboard (a Vercel preview deployment against the staging api is the alternative), are described in [domain-plan](domain-plan.md#environments-tenants-only-use-production).

Nothing here was executed against real infrastructure (no cloud accounts were available while writing it); items marked *unverified* need a first-time check. After
the first deploy, run the [sandbox validation](sandbox-validation.md) before taking real money.

Contents: [Prerequisites](#prerequisites) · [1. Supabase](#1-supabase) · [2. Cloudflare DNS](#2-cloudflare-dns) · [3. VPS](#3-vps-compose-caddy-lets-encrypt) ·
[Cloudflare proxy (optional)](#turn-on-the-cloudflare-proxy-optional) ·
[4. Vercel](#4-vercel) · [5. Clerk](#5-clerk-production) · [6. Stripe](#6-stripe) · [7. E-mail](#7-e-mail) · [8. Checklist](#8-first-deploy-checklist) ·
[AI access](#enable-ai-access-optional) · [Secrets](#secrets-management) · [Rollback](#rollback-and-migrations) · [Backup](#backup-and-restore) · [Fallback](#fallback-the-frontends-on-the-vps) ·
[Scaling](#scaling-notes) · [Cost](#cost-sketch-estimate)

## Prerequisites

- The domain `ponteguai.com.br` (registered at Registro.br) and accounts: **Cloudflare**, **Vercel (Pro, see [4. Vercel](#4-vercel))**, **Supabase**, Clerk, Stripe (BRL), at least one e-mail provider,
  a Vercel AI Gateway key (optional; or a Gemini/OpenAI key directly), an Evolution API deployment (optional), a container registry (optional, recommended).
- One Linux VPS in São Paulo (Ubuntu 24.04 LTS assumed) with a public IPv4: **2 vCPU / 4 GB** is enough for api + mcp + Caddy (the frontends are no longer on it); builds are the heaviest moment, prebuilt images need less.
- The repositories next to each other (or published images, [release-process](release-process.md)): `ponteguai-infra`, `-api`, `-mcp` for the VPS; `-storefront`, `-dashboard`, `-docs` are built by Vercel from their own Git repositories.

```mermaid
flowchart LR
  user["Visitors, AI clients, provider webhooks"] --> cfdns["Cloudflare DNS (all records DNS only)"]
  cfdns -->|"apex, www, app, tenant domains"| vercel
  cfdns -->|"api, mcp: A record to the VPS"| caddy
  subgraph vercel["Vercel (gru1)"]
    sf["storefront project<br/>apex, www, tenant domains"]
    dash["dashboard project<br/>app."]
    docs["docs project<br/>docs."]
  end
  subgraph vps["VPS Sao Paulo (compose), ports 80/443 open"]
    caddy["Caddy<br/>Let's Encrypt certificates"] --> api
    caddy --> mcp
  end
  sf -->|"server-side: X-Frontend-Token, X-Client-Ip"| caddy
  dash -->|"server-side"| caddy
  api -->|"transaction pooler :6543 as platform_app"| supa[("Supabase Postgres + Storage")]
  mig["migrate (owner role)"] -->|"direct / session pooler :5432"| supa
  api -->|"domains API (token)"| vapi["Vercel REST API"]
```

## 1. Supabase

### Project

1. Create a project in **São Paulo** (`sa-east-1`; *check the current region list in the dashboard*), the same city as the VPS: every api request talks to the database.
2. Settings: disable the auto-exposed Data API if your plan allows it (the api is the only entry point; the migrations
   also revoke `anon`/`authenticated`), enable SSL enforcement, set a strong database password.
3. Note the project ref (`<ref>`) and your pooler host (`aws-0-<region>.pooler.supabase.com`, *copy it from the Connect
   dialog*: the exact host differs per project).

### Roles

Run once as the `postgres` role in the SQL editor (generate two long random passwords):

```sql
-- runtime role: DML only, never bypasses RLS
create role platform_app login password '<random-1>' nosuperuser nobypassrls nocreatedb nocreaterole;
-- owner role: runs migrations and owns every table (never used by the running api)
create role platform_owner login password '<random-2>' nosuperuser nobypassrls nocreatedb nocreaterole;

grant connect on database postgres to platform_app, platform_owner;
grant create on database postgres to platform_owner;          -- the runner creates the "migrations" schema
grant usage, create on schema public to platform_owner;
grant platform_owner to postgres;                              -- lets you inspect/repair as postgres (SET ROLE)

alter role platform_app set statement_timeout = '30s';
alter role platform_app set idle_in_transaction_session_timeout = '30s';
```

- The migrations themselves grant `platform_app` DML on all tables and set **default privileges** for tables created
  by the role that runs them. Default privileges are per creating role, so **always run migrations as the same owner
  role** (`platform_owner`); mixing in `postgres` leaves some tables without grants for `platform_app`.
- The built-in `postgres` role bypasses RLS: never put it in `DATABASE_URL`.
- Tables created by `platform_owner` do not get Supabase's default grants to `anon`/`authenticated` (those defaults belong to
  `postgres`/`supabase_admin`), and the migrations revoke them anyway: two layers.
- The migrations need `gen_random_uuid()` (built in since PostgreSQL 13) and no extensions.
- Role names with a pooler: the pooler identifies the project by the user name, so the runtime user is
  `platform_app.<ref>` and the migration user `platform_owner.<ref>` on pooler hosts, plain names on the direct host.
  *(Supavisor convention; confirm in the Connect dialog.)*

### Connection strings and pooling modes

| Use | Connection | Port | User | Why |
|---|---|---|---|---|
| Runtime `DATABASE_URL` | **Transaction pooler** (Supavisor) | 6543 | `platform_app.<ref>` | Many short connections from several replicas without exhausting Postgres |
| Migrations `DATABASE_MIGRATION_URL` | **Direct** connection, or **session pooler** if the host has no IPv6 | 5432 | `platform_owner` / `platform_owner.<ref>` | The runner takes a **session-level advisory lock** (`pg_advisory_lock`) and runs a multi-statement migration per transaction; both need a session-stable connection |

The direct host (`db.<ref>.supabase.co`) is IPv6-only unless you buy the IPv4 add-on; a typical IPv4-only VPS must use
the session pooler (port 5432 on the pooler host, `aws-1-<region>.pooler.supabase.com`) for migrations. Append `?sslmode=require`: the installed
`pg` treats it as `verify-full`, so Node must trust Supabase's CA. The API image ships it (`ponteguai-api/certs/supabase-ca.crt`, "Supabase Root 2021 CA",
valid to 2031-04) and sets `NODE_EXTRA_CA_CERTS`, which covers `api`, `migrate` and the maintenance jobs; on a laptop set the variable yourself before
starting Node. *Verified against a real project: with the CA the connection succeeds, without it Node fails with "self-signed certificate in certificate chain".*

**Why `SET LOCAL app.tenant_id` style isolation works with the transaction pooler.** In transaction mode the pooler
assigns a server connection **for the duration of a transaction** and may give the next transaction of the same client a
different one. The api sets the tenant with `select set_config('app.tenant_id', $1, true)` as the first statement
inside `BEGIN ... COMMIT` (the `true` means transaction-local, the same as `SET LOCAL`). The setting lives and dies
inside that transaction, on the one connection that runs all its statements, so RLS sees it and nothing leaks to the
next client that reuses the connection. This is also why code must never use a plain session `SET`/`set_config(..., false)`:
with any pooler the value would survive on the physical connection and could be seen by another tenant's request.
`TenantDatabase.tx` throws outside a scope, so queries cannot run unscoped.

Things that **do not** survive transaction pooling and must stay out of runtime code: session-level `SET`, session
advisory locks, `LISTEN/NOTIFY`, `WITH HOLD` cursors, temporary tables. The AI job queue claims jobs with
`FOR UPDATE SKIP LOCKED` inside a transaction, which is fine on the transaction pooler; any future use of
`LISTEN/NOTIFY` would need a direct or session connection.

**Prepared statements.** The api uses `pg` through Drizzle's `node-postgres` driver; it only creates *named* prepared
statements when a query is given a name, and Drizzle does not do that unless you call `.prepare("name")`, so the default
usage is compatible with transaction pooling. If you ever switch to `postgres.js`, set `prepare: false`; with Prisma it
is `?pgbouncer=true`. Supabase's own documentation has changed over time on prepared-statement support in transaction
mode (*check the current page*); avoiding named statements keeps you safe either way.

**Sizing.** Total connections = replicas x `DATABASE_POOL_MAX` (default 10). Transaction mode lets clients exceed the
database's own limit, but the pooler has a client-connection cap and a pool size that depend on the compute tier
(*see the Supabase docs for the current numbers*). Start with `DATABASE_POOL_MAX=10` and one replica. The api's
pool times out connection attempts after 5 s and queries after 15 s; `platform_app` also has the role-level timeouts above.
The Vercel frontends **never** connect to the database: they only call the api.

### Storage (uploads)

Product and store images go to a Supabase Storage bucket. The browser uploads **directly to Supabase** with a signed URL the
api issues (2 hours; the object path is fixed, the type and size are not), so the **bucket's own limits are the enforcement**:
env vars are in [env-matrix](env-matrix.md#uploads-and-admin-openapi-product-gaps-phase).

1. In the project: copy the URL (`SUPABASE_URL`) and the **service-role key** (Settings > API; server side only, never a
   `NEXT_PUBLIC_*` variable and never a Vercel variable). **Disable the Data API**: that key bypasses RLS and the migrations do not revoke its table grants.
2. Create the bucket on the VPS ([step 3](#3-vps-compose-caddy-lets-encrypt)): `docker compose --profile maintenance run --rm -T storage-setup --dry-run`, then without `--dry-run`. It is
   idempotent and leaves a **public** bucket (default `ponteguai-public`) with `file_size_limit = UPLOAD_MAX_BYTES` and the
   MIME allowlist `image/jpeg, image/png, image/webp, image/avif`. Or by hand with exactly those settings.
3. Set `NEXT_PUBLIC_STORAGE_ORIGIN` (the Supabase project URL) as a **dashboard project variable on Vercel**: it enters the
   CSP `connect-src`/`img-src` at build time, otherwise the browser blocks the upload. Redeploy the dashboard after changing it.
4. Add the hostname of the public URLs (`<ref>.supabase.co`) to the storefront's
   `IMAGE_OPTIMIZE_HOSTS` only if you want `next/image` to optimize them (a storefront project variable, build time; Vercel bills image transformations, see [cost](#cost-sketch-estimate)); otherwise they are shown as-is.
5. CORS: Supabase Storage answers any origin by default.
6. Verify with the doctor (it checks the key, the bucket, that it is public and that its limits match) and one upload from the
   dashboard ([sandbox-validation](sandbox-validation.md#2-supabase-rls-roles-pooler-storage)). Uploads go browser → Supabase and do not cross Vercel, so the
   4.5 MB body limit of Vercel functions does not apply to them ([consequences](architecture.md#adr-30-custom-domains-via-vercel-replaces-cloudflare-for-saas-and-caddy-on-demand-tls)).
7. Orphans (uploaded, never saved or replaced) are removed by the weekly `storage-sweep` job ([Operate](#operate)). There is no
   per-plan storage quota.

## 2. Cloudflare DNS

Hostnames, what runs where and the full record table: [domain-plan](domain-plan.md). The runbook:

1. **Add the zone** `ponteguai.com.br` to Cloudflare (Free plan is enough) and import or recreate existing records.
2. **Registro.br**: change the domain's nameservers to the two Cloudflare gives you. If you enable DNSSEC in Cloudflare, also publish its DS record at Registro.br (or keep DNSSEC off until you can).
   Lower the TTL of existing records beforehand; nameserver changes can take up to 24-48 h to propagate everywhere.
3. **Records that point to Vercel are DNS only (grey cloud)**: Vercel issues and renews their certificates itself and must see the visitor's connection, so a Cloudflare proxy in front of
   them is not supported by this plan. Create them **after** the Vercel domains exist ([step 4](#4-vercel)) and copy the values from the project's **Settings > Domains** page, not from this document.
4. **`api` and `mcp`**: `A` records to the VPS IPv4, **DNS only (grey cloud)**: no proxy, no Origin CA certificate; Caddy gets Let's Encrypt certificates ([step 3](#3-vps-compose-caddy-lets-encrypt)). Leave the zone's SSL/TLS mode alone (it only matters for proxied records). Create the records **before** the first `docker compose up` of the edge (Let's Encrypt validates the name).
5. **Clerk** records (`clerk`, `accounts`, `clkmail`, DKIM) and e-mail provider records (SPF, DKIM, DMARC): DNS only, values from each dashboard ([5](#5-clerk-production), [7](#7-e-mail)).
6. **Email Routing** (inbound only, `suporte@`, `contato@`, DMARC reports): enable it in Cloudflare; it adds MX/TXT records. Merge its SPF with your sending provider's.
7. **No wildcard record.** Stores are not on subdomains, and any unknown name must stay unresolvable. Do not create `AAAA` records for Vercel hosts (Vercel does not support IPv6 for custom domains yet, per its troubleshooting page).
8. **CAA** (optional): if you publish CAA records, they must allow `letsencrypt.org`: Vercel's certificates (*verify on Vercel's "missing CAA records" troubleshooting page*) and Caddy's on `api.`/`mcp.` both come from it. A missing allowance is the most common reason for certificate issuance failing. (Cloudflare's own CAs only matter once the proxy is on.)

### Optional: Cloudflare Cache Rule for resolve

**Only when the Cloudflare proxy is on** ([runbook](#turn-on-the-cloudflare-proxy-optional)): a DNS-only hostname has no Cloudflare cache. Every storefront request needs the store behind its host. The storefront caches that **per serverless instance only** (30 s for a found host, 10 s for an unknown one: Next's data cache does not work inside its `proxy.ts`), so many Vercel instances still ask the api often. The api answers `GET /v1/public/resolve`
with `public, max-age=0, s-maxage=30, stale-while-revalidate=30` (found) or `max-age=0, s-maxage=10` (not found), but **Cloudflare does not cache JSON by default** (it caches by file extension and, for other types, only with a Cache Rule), so those headers do nothing at the edge until you add one. *Optional and unverified*: it reduces
load on the VPS, it is not needed to launch.

Cloudflare dashboard > the zone > **Caching > Cache Rules > Create rule**:

| Field | Value |
|---|---|
| If | Hostname equals `api.ponteguai.com.br` **and** URI Path equals `/v1/public/resolve` |
| Then: Cache eligibility | **Eligible for cache** |
| Edge TTL | **Use cache-control header if present, bypass cache if not** (respect the origin's `Cache-Control`) |
| Browser TTL | Respect origin |

Things to check after enabling it: the response carries `cf-cache-status: HIT` on the second request; that the cache key includes the query string (the answer depends only on the `host` and `slug` query parameters, as the api's OpenAPI description states, and Cloudflare's default cache key includes the query string); that the suspended-tenant case still turns into a 404 within about 30 s (that is the TTL); and that a `max-age=0` in the same header does not stop Cloudflare from honouring `s-maxage` (*Cloudflare's cache-control documentation lists `s-maxage`, but this exact combination was not tested*; if it does not cache, switch the rule to **Ignore cache-control header and use this Edge TTL** = 30 s). Cached answers skip the api's rate limiter, which is the point.

## 3. VPS: Compose, Caddy, Let's Encrypt

### Prepare the server

```bash
# as root, once
adduser --disabled-password --gecos "" deploy
usermod -aG docker deploy             # after installing Docker (https://docs.docker.com/engine/install/ubuntu/)
ufw default deny incoming && ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443 && ufw enable   # 443 = tcp and udp (HTTP/3)
apt-get install -y unattended-upgrades
```

**Firewall.** Let's Encrypt validates from the public internet and visitors, AI clients and webhook senders come from everywhere, so ports **80/tcp, 443/tcp and 443/udp** (HTTP/3) are open to the whole world; **SSH (22) only from your own address(es)**. Docker publishes ports through its own iptables rules, which **bypass `ufw`**, so the
rule that matters is **the provider's cloud firewall**: allow 80 and 443 (tcp and udp) from anywhere and 22 from your address only. Keep the api and mcp ports published on `127.0.0.1` (`BIND_ADDR`, the default): only Caddy is public.
With the proxy off the origin IP is public by design (it is in DNS); [Turn on the Cloudflare proxy](#turn-on-the-cloudflare-proxy-optional) is the step that hides it.

### Get the code or images

```bash
sudo -iu deploy
mkdir -p ~/ponteguai && cd ~/ponteguai
git clone <your-git-host>/ponteguai-infra.git      # plus ponteguai-api and ponteguai-mcp next to it...
./ponteguai-infra/scripts/bootstrap.sh --base-url https://github.com/your-org   # ...or let the script clone them
```

Images are built in CI: the api and mcp `release.yml` push `ghcr.io/ponteguai/api`, `api-tools` and `mcp` (tagged with the version, see [release-process](release-process.md)). Set `REGISTRY=ghcr.io/ponteguai`, `API_TAG` and `MCP_TAG` to that version in the infra `prd` config; the server then only needs `ponteguai-infra`, cloned with a **read-only deploy key** (one key on that repository: `ssh-keygen -t ed25519`, add the public key under Settings > Deploy keys, leave write access off). Building on the server is possible but a small VPS cannot build the Node images.

### Let's Encrypt prerequisites

Caddy gets and renews a public certificate for `api.` and `mcp.` by itself (HTTP-01 on port 80 / TLS-ALPN-01 on 443). Before the **first** `docker compose up -d`:

1. **DNS resolves**: `api.ponteguai.com.br` and `mcp.ponteguai.com.br` are `A` records (DNS only) to this VPS ([step 2](#2-cloudflare-dns)); check from outside with `dig +short api.ponteguai.com.br @1.1.1.1`. A name that does not resolve yet burns validation attempts for nothing.
2. **Ports 80 and 443 reachable** from the internet (the provider firewall above), and nothing else listening on them on the host.
3. **The ACME contact** is `admin@ponteguai.com.br`, written in the Caddyfiles (`email`); make sure that mailbox exists. Let's Encrypt no longer sends expiry reminders (*per its 2025 announcement, not re-checked here*), so watch renewals through the [operations runbook](operations.md#520-certificate-not-issued-or-renewal-failing).
4. **`caddy_data` is a volume** (compose does this) and stays: it holds the ACME account and the certificates. Do not `docker compose down -v` in production and do not delete the volume to "reset" Caddy.
5. **Dry run against the staging CA first** (recommended): set `ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory` in `.env`, `docker compose up -d`, wait for `certificate obtained successfully` in `docker compose logs caddy`, and check `curl -vkI https://api.ponteguai.com.br/health/live 2>&1 | grep -i issuer` (a staging issuer, not trusted by browsers).
   Then empty `ACME_CA` again and `docker compose up -d caddy`: Caddy issues the real certificates (staging certificates are stored apart from production ones).

**Let's Encrypt rate limits** (read from <https://letsencrypt.org/docs/rate-limits/>, page "last updated August 5, 2026", on 2026-12-09; they change, re-check before relying on them): **5 certificates per exact set of identifiers per 7 days** (no override: this is the one a restart loop or a wiped `caddy_data` hits;
`api.` and `mcp.` are two sets, one certificate each), **50 certificates per registered domain per 7 days** (`ponteguai.com.br`, shared with anything else issued for the zone, including `app.`/`www.` in the fallback), **5 authorization failures per identifier per account per hour** (a closed port 80/443 or DNS not pointing here), and 300 new orders per account per 3 hours.
Renewals are designed to rarely hit these limits. A hit is not an outage by itself (the existing certificate keeps serving until it expires): see the [runbook](operations.md#521-lets-encrypt-rate-limit-hit).

### Configure

Secrets live in **Doppler** (project `infra`, config `prd`), not in a file on the server. The VPS needs the [Doppler CLI](https://docs.doppler.com/docs/install-cli) and a read-only **service token** for that config, and every compose command goes through `scripts/compose.sh`, which runs `doppler run -- docker compose ...` so the variables reach the containers:

```bash
# once, on the VPS (as the deploy user)
export DOPPLER_TOKEN=dp.st.prd.xxxx        # service token, access: read, config infra/prd. Keep it in a root-only file or `doppler configure set token`
cd ponteguai-infra
bash scripts/compose.sh config -q          # same as `docker compose config -q`, with Doppler's values
```

Everywhere below, `docker compose <args>` means `bash scripts/compose.sh <args>` from the repository root (or `doppler run -- docker compose <args>` from `compose/`). A plain `docker compose up -d` without Doppler would start containers with empty settings. Changing a secret in Doppler does not touch running containers: run `bash scripts/compose.sh up -d api` (or `mcp`) to restart with the new value. Without Doppler, the old way still works: `cp .env.example .env && chmod 600 .env`, then plain `docker compose`.

Production values that differ from the local defaults:

| Variable | Production value |
|---|---|
| `COMPOSE_PROFILES` | **empty** (api + mcp + caddy). Add `redis` only with a second api instance, `whatsapp` to run Evolution on this host. Never `selfhost-frontends` unless you are in the [fallback](#fallback-the-frontends-on-the-vps) |
| `CADDYFILE` | `../caddy/Caddyfile` |
| `PLATFORM_DOMAIN` | `ponteguai.com.br` |
| `ACME_CA` | **empty** (Let's Encrypt production); the staging directory only for the dry run above |
| `API_TRUST_PROXY_HOPS`, `MCP_TRUST_PROXY_HOPS` | `1` = Caddy only (the default path): Caddy hands the api one `X-Forwarded-For` value, the client's address, and ignores any value the client sent ([caddy/README](../caddy/README.md#real-client-ip)); `2` only with the optional Cloudflare proxy; `0` would make every visitor share Caddy's allowance |
| `DATABASE_URL`, `DATABASE_MIGRATION_URL` | the Supabase strings (see [1. Supabase](#1-supabase)) |
| `REDIS_URL` | **empty** with one api instance and no managed Redis (limits are per process; the api warns, which is fine for one instance). Using **Upstash** (`rediss://default:<password>@<name>.upstash.io:6379`, no compose profile): create the database in the region closest to the VPS, set a budget in the Upstash console, and run `docker compose run --rm --no-deps api node dist/cli/doctor.js` to check the connection (it also pings Redis) |
| `MCP_STOREFRONT_API_URL` | **empty** (the example sets a local `http://api:3001`; empty gives `https://api.<PLATFORM_DOMAIN>`) |
| `MASTER_KEY` | freshly generated, see [env-matrix](env-matrix.md). Required in production; it is the only key-encryption key, so back it up apart from the database and never change it afterwards (existing secrets would become unreadable) |
| `FRONTEND_TRUST_TOKEN` | freshly generated, 32+ characters; **the same value goes into the storefront Vercel project** ([step 4](#frontend-trust-token)) |
| `FRONTEND_RATE_LIMIT_PER_MINUTE` | leave empty (default 6000): the shared bucket for storefront server calls that carry the token but no buyer address ([step 4](#frontend-trust-token)) |
| `VERCEL_API_TOKEN`, `VERCEL_PROJECT_ID`, `VERCEL_TEAM_ID` | from [step 4](#vercel-api-token-and-project-id-for-the-api): token with access to the team, the **storefront** project's id, the team id. Production without them answers `422` when a tenant adds a domain |
| `CLERK_*` | **production** Clerk instance keys (`sk_live_`; `CLERK_PUBLISHABLE_KEY` = the `pk_live_` key if you use AI access) |
| `STRIPE_*` | live-mode values, only after the test-clock validation. **No plan variables:** the plans live in the database ([Plans: the first deploy](#plans-the-first-deploy), [6. Stripe](#6-stripe)) |
| `EMAIL_*` | your providers; `EMAIL_FROM` authorized everywhere |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `STORAGE_BUCKET` | the project URL, its service-role key (server-side secret) and the bucket name (default `ponteguai-public`); see [Storage](#storage-uploads) |
| `AUDIT_RETENTION_DAYS` | default `730`; decide the real period with counsel ([operations](operations.md#6-data-retention-and-lgpd-notes)) |
| `SENTRY_DSN` | the Sentry DSN (the release id is the `version` of the api's `package.json`) |
| `PLATFORM_ALERT_EMAILS` | the operators' address(es), comma separated: the api e-mails them when the AI queue backs up, jobs die, an integration keeps failing or the MCP server is unreachable. Optional, but without it nobody is told ([monitoring](monitoring.md#in-app-alerts-from-the-api)); the other three alert settings (`HEALTH_MONITOR_INTERVAL_SECONDS`, `ALERT_QUEUE_BACKLOG_SECONDS`, `ALERT_REMINDER_HOURS`) stay empty |
| `ENABLE_ADMIN_OPENAPI` | leave unset (off in production) |
| `MCP_ENABLED`, `MCP_RESOURCE_URL`, `CLERK_PUBLISHABLE_KEY` | leave `MCP_ENABLED=false` until you follow [Enable AI access](#enable-ai-access-optional) |
| `DOMAIN_CNAME_TARGET`, `CLOUDFLARE_*`, `INTERNAL_API_TOKEN`, `NEXT_PUBLIC_*` | **not used on the VPS** any more (`NEXT_PUBLIC_*` belong to the Vercel projects) |
| `BILLING_PLANS`, `BILLING_TRIAL_DAYS`, `PLATFORM_ADMIN_USER_IDS`, `APP_VERSION`, `GIT_SHA` | **removed**: delete them from `.env` after the upgrade (a leftover only makes the api log one warning at boot and is ignored). Plans: database. Platform admin: a Clerk role ([5. Clerk production](#5-clerk-production)). Release id: the `version` of the api's `package.json` |

After upgrading, confirm the compose variables still match the matrix (PowerShell 7 works on Linux; the sibling repos are not needed): `pwsh ../scripts/check-env.ps1 -ComposeOnly`.

### Validate, migrate, start

```bash
docker compose config -q                 # syntax and required variables
docker compose config --services         # exactly: migrate api mcp caddy
docker compose pull                      # or: docker compose build
docker compose run --rm migrate          # applies migrations as the owner role; safe to repeat
docker compose --profile maintenance run --rm -T storage-setup --dry-run   # then without --dry-run: creates the Storage bucket (idempotent)
docker compose up -d
docker compose ps                        # every service healthy
docker compose logs -f --tail=100 api caddy
```

`up` runs `migrate` again as a dependency of `api` (it is idempotent and takes an advisory lock), so the explicit run
is only there to see migration failures before anything else changes. The schema is **one baseline migration** (`0001_init.sql`, the squash of the migrations written during development: nothing had been deployed yet), and every later change is a new numbered file. So a first deploy has no upgrade steps: no backfill, no plan import, no domain reset to announce.

Then make sure the `api` and `mcp` DNS records (DNS only) exist and resolve to this VPS if you have not yet: Caddy asks Let's Encrypt for the certificates when it starts, and `docker compose logs caddy` must show `certificate obtained successfully` for both names.

### Plans: the first deploy

The baseline migration seeds exactly one plan, the **default** (`default` / "Padrão": no price, fee 0, unlimited, trial 0), which applies to every tenant without an entitled subscription. **Paid plans are not created by the migration.**

**Create the plans in the dashboard admin, or through the admin API.** The dashboard has a screen for plans: **Administração da plataforma › Planos** (`https://app.ponteguai.com.br/admin/plans`, dashboard 0.3.0 or later) lists them and lets you create a plan (**Novo plano**), edit it, change its monthly price and archive or reactivate it; it calls the API below. After `migrate` and `up -d`, with Stripe configured ([6. Stripe](#6-stripe)) and your Clerk admin role set ([5. Clerk production](#5-clerk-production)), use that screen or call `/v1/admin/billing/plans` with your admin session token (see [the launch plans](#launch-plans-prices-fees-and-limits) below for the values). Edit the **default** plan first (`PATCH /v1/admin/billing/plans/<id>`): it applies to tenants without a subscription, so **give it restrictive limits**; its fee is never collected because there is no invoice to add it to (the doctor warns while it is still fee 0 and unlimited). Then create each paid plan with `POST`: key (an immutable slug), name, description, `feeBps`, the five limits (stores, members, WhatsApp numbers, AI agents, AI replies per month; `null` = unlimited; **do not send `designRunsPerMonth`**: the AI design feature was removed in api 0.5.0 and migration 0007 deleted that limit key from every plan), trial days, sort order, and either a **monthly price in cents** (`monthlyPriceCents`: the api creates the Stripe product and a monthly BRL price itself) or an existing `price_...` (`stripePriceId`: the api checks it: active, recurring monthly, BRL). In the screen the fee is typed in percent (`2` = `feeBps` 200), the price in reais and each limit as a number or **Ilimitado**. Without Stripe configured, paid plans and price changes answer `422 billing_not_configured`; only the default plan can be edited.

#### Launch plans (prices, fees and limits)

The ladder was sized so that the **cheapest plan covers a VPS plus its AI costs by itself**, and the fee falls as the plan grows (3% / 2% / 1%). Assumptions (estimates, measure and revisit in the first weeks): VPS about R$110/month, an AI reply about R$0.02, Stripe about 3.99% + R$0.39 per invoice.

| Plan | `key` | `monthlyPriceCents` | `feeBps` | stores | members | channels | agents | `aiRepliesPerMonth` | `trialDays` | `sortOrder` |
|---|---|---|---|---|---|---|---|---|---|---|
| Start | `start` | 14900 | 300 | 1 | 2 | 1 | 1 | 500 | 14 | 10 |
| Pro | `pro` | 29900 | 200 | 3 | 5 | 3 | 3 | 2000 | 14 | 20 |
| Scale | `scale` | 59900 | 100 | `null` | `null` | 10 | 10 | 10000 | 14 | 30 |
| Padrão (default plan, edit it) | `default` | none | 0 (never collected) | 1 | 1 | 0 | 0 | 0 | 0 | 0 |

Why these numbers: a Start tenant at the AI cap costs about R$10 and leaves about R$133 a month after Stripe, more than the VPS; Pro leaves about R$247 and Scale about R$375 at the cap with no sales (the old R$249 Scale left only about R$39 at the AI cap, less than the VPS). A store pays the least on Start below R$15,000 of monthly sales, on Pro between R$15,000 and R$30,000, and on Scale above R$30,000. Example body:

```json
POST /v1/admin/billing/plans
{ "key": "start", "name": "Start", "description": "Para começar a vender", "feeBps": 300, "trialDays": 14, "sortOrder": 10,
  "monthlyPriceCents": 14900,
  "limits": { "stores": 1, "members": 2, "channels": 1, "agents": 1, "aiRepliesPerMonth": 500 } }
```

A fee or price change applies from the next renewal invoice (price changes create a new Stripe price; subscribers keep theirs).

Either way, finish with the doctor (below) and the plan checks of [sandbox-validation section 5](sandbox-validation.md#5-stripe-billing-and-test-clocks). Day-two changes (price, fee, archiving) are made in the same dashboard screen: see [Plans: the first deploy](#plans-the-first-deploy).

**Doctor checks that concern plans and admin** (`docker compose run --rm --no-deps api node dist/cli/doctor.js`): `billing plans` (FAIL unless exactly one default plan exists; **WARN while the default plan is still fee 0 and unlimited**; says billing is off when `STRIPE_SECRET_KEY` is empty), `stripe: plan prices` (every **current** price exists in Stripe and is active, monthly, in BRL, with the amount stored in the database; retired prices still used by subscribers and archived plans with subscribers appear as information), `clerk: secret key` (a harmless read through Clerk's Backend API, the one the admin check uses) and `platform admin (clerk role)` (explains the role; it cannot tell whether anyone has it).

### Verify

```bash
curl -fsS https://api.ponteguai.com.br/health/live            # {"status":"ok"}
curl -fsS https://api.ponteguai.com.br/health/ready           # 200 when database and migrations checks pass (redis only if configured)
curl -fsS https://mcp.ponteguai.com.br/health                 # public read-only MCP server
curl -s -o /dev/null -w "%{http_code}\n" https://api.ponteguai.com.br/mcp -X POST   # 404 while MCP_ENABLED is false (AI access off); 401 when it is on
curl -s -o /dev/null -w "%{http_code}\n" https://api.ponteguai.com.br/metrics        # 404 from outside
curl -vI https://api.ponteguai.com.br/health/live 2>&1 | grep -i 'issuer\|subject\|HTTP/'   # issuer: Let's Encrypt (E5/E6/R10... intermediates change), no cf-ray header
```

The frontends are verified after [step 4](#4-vercel). To see the real client IP: a request from your machine must show your public address in the api's access log (`docker compose logs api | tail`), and a request that sends a forged `X-Forwarded-For` must still be logged with your own address ([sandbox-validation](sandbox-validation.md#edge-checks)).

### Register the webhooks

| Provider | URL | Details |
|---|---|---|
| Clerk | `https://api.ponteguai.com.br/webhooks/clerk` | `user.created`, `user.updated`, `user.deleted`; copy the signing secret to `CLERK_WEBHOOK_SECRET` |
| Stripe | `https://api.ponteguai.com.br/webhooks/stripe` | `checkout.session.completed`, `customer.subscription.created|updated|deleted`, `invoice.created`, `invoice.paid`, `invoice.payment_failed`; copy the signing secret to `STRIPE_WEBHOOK_SECRET` |
| Pagar.me | `https://api.ponteguai.com.br/webhooks/pagarme/<storeId>` | per tenant; the dashboard shows the URL and the Basic-auth credentials once. Events the api reconciles: `order.paid`, `order.payment_failed`, `order.canceled`, `charge.paid`, `charge.payment_failed`, `charge.refunded`, `charge.partial_canceled` (refunds) |
| Evolution | `https://api.ponteguai.com.br/webhooks/evolution/<channelId>` | registered by the api itself when the channel is created |
| Carriers | `https://api.ponteguai.com.br/webhooks/carriers/<code>` | only when a carrier gateway is registered in the api (none by default); secrets in `CARRIER_WEBHOOK_SECRETS`; rate limited, 404 for unknown carriers, 401 on a bad signature |

Webhooks reach the api **directly** (DNS-only hostname, Caddy's certificate): nothing between the provider and Caddy filters them. (With the optional Cloudflare proxy on, its WAF/bot protections can block them: [add skip rules](#turn-on-the-cloudflare-proxy-optional).)
Then apply the secrets (`docker compose up -d api`) and continue with [sandbox-validation](sandbox-validation.md).

### Operate

- Update: automatic on each api/mcp release ([below](#automatic-deploy)); by hand, `scripts/deploy.sh api 1.4.2` (or `mcp`) does the same on the server: pull, migrate, start, wait for health, roll back on failure.
- Logs rotate (`json-file`, 3 x 10 MB per service). Ship them elsewhere for retention ([operations](operations.md)).
- Reboot safety: every service has `restart: unless-stopped`; Docker starts on boot.
- Keep `caddy_data` (the ACME account and the Let's Encrypt certificates) in your backup/snapshot plan: it is what keeps a rebuilt server from re-issuing and meeting the rate limits.
- **Scheduled maintenance** (compose profile `maintenance`, run from the host's cron; one-shot containers, never `up`):

  | Job | Command (from `compose/`) | Cadence | Notes |
  |---|---|---|---|
  | Orphan uploads sweep | `docker compose --profile maintenance run --rm -T storage-sweep --apply` | weekly | Dry run by default: read a few dry-run reports first. Deletes only unreferenced objects shaped like the api's keys and older than 24 h; refuses to delete if it finds no references at all |
  | Audit log retention | `docker compose --profile maintenance run --rm -T audit-purge --apply` | monthly | **Owner role** (`DATABASE_MIGRATION_URL`). Dry run by default; the period is `AUDIT_RETENTION_DAYS` or `--older-than-days=N` |
  | Bucket setup | `docker compose --profile maintenance run --rm -T storage-setup` | once, and after changing `UPLOAD_MAX_BYTES` | Idempotent |

  ```cron
  # /etc/cron.d/ponteguai (user deploy); pass --apply only after the dry runs looked right
  30 3 * * 0   deploy  cd /home/deploy/ponteguai/ponteguai-infra/compose && docker compose --profile maintenance run --rm -T storage-sweep --apply >> /var/log/ponteguai-maintenance.log 2>&1
  0  4 1 * *   deploy  cd /home/deploy/ponteguai/ponteguai-infra/compose && docker compose --profile maintenance run --rm -T audit-purge --apply >> /var/log/ponteguai-maintenance.log 2>&1
  ```

  The same jobs exist as `pnpm storage:sweep`, `pnpm audit:purge` (and `:prod`) in the api repository; the `tools` profile runs them
  from source. Alert when a run fails or does not run (a heartbeat/uptime check that the cron wrote a line this week).

### Automatic deploy

When `release.yml` publishes an api or mcp image, its `deploy` job (the repository's `deploy.yml`) runs
`ssh deploy@<host> deploy <api|mcp> <version>`. On the server that key is forced to [`scripts/deploy-ssh.sh`](../scripts/deploy-ssh.sh),
which accepts only that command and runs [`scripts/deploy.sh`](../scripts/deploy.sh):

1. one deploy at a time (`flock`), `git pull --ff-only` of this repository;
2. `pull` the image; for the api, `run --rm migrate` (owner role) **before** touching the running service, so a failing migration stops the deploy with the old api still up;
3. `up -d <service>` and wait for `127.0.0.1:3001/health/ready` (api) or `127.0.0.1:3100/health` (mcp), `DEPLOY_HEALTH_TIMEOUT` seconds (180);
4. healthy: record the tag in `compose/versions.env`; not healthy: print the logs, start the previous tag again and fail the job.

`compose/versions.env` (git-ignored, not secret) is read by `scripts/compose.sh` and wins over `API_TAG`/`MCP_TAG` in Doppler,
so a later manual `scripts/compose.sh up -d` keeps the deployed versions; a tag set in the shell still wins over both.
Rollback or redeploy of any published version: **Actions > Deploy > Run workflow** in the api/mcp repository, or `scripts/deploy.sh api 1.4.1` on the server.
The rollback restarts code only: migrations are forward-only ([below](#rollback-and-migrations)).

One-time setup:

1. On the VPS, as `deploy`: store the Doppler service token for non-interactive runs and create the CI key.

   ```bash
   install -m 700 -d ~/.config/ponteguai
   printf '%s' 'dp.st.prd....' > ~/.config/ponteguai/doppler-token && chmod 600 ~/.config/ponteguai/doppler-token
   ssh-keygen -t ed25519 -N '' -C github-actions-deploy -f /tmp/gh-deploy
   # one line in ~/.ssh/authorized_keys (adjust the path if the checkout lives elsewhere):
   echo "command=\"$HOME/ponteguai/ponteguai-infra/scripts/deploy-ssh.sh\",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty $(cat /tmp/gh-deploy.pub)" >> ~/.ssh/authorized_keys
   cat /tmp/gh-deploy   # copy into DEPLOY_SSH_KEY, then: shred -u /tmp/gh-deploy /tmp/gh-deploy.pub
   ssh-keyscan -p 22 <host>   # copy into DEPLOY_KNOWN_HOSTS (run from a trusted machine)
   ```

   The server needs `flock` and `curl` (util-linux and curl, present on Debian/Ubuntu). Seed the current tags once so the
   first rollback has a target: `printf 'API_TAG=%s\nMCP_TAG=%s\n' <api version> <mcp version> > compose/versions.env`.
2. In **ponteguai-api** and **ponteguai-mcp**: Settings > Environments > `production`, with **required reviewers** if every deploy should be approved,
   and the secrets `DEPLOY_HOST`, `DEPLOY_USER` (`deploy`), `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS` and optionally `DEPLOY_PORT`.
   Until `DEPLOY_HOST` exists the job only prints a notice.
3. Network: the SSH port is closed to everything but the operator. Either add the secrets `TS_OAUTH_CLIENT_ID` and
   `TS_OAUTH_SECRET` (a Tailscale OAuth client allowed to create `tag:ci` devices; the VPS on the same tailnet, `DEPLOY_HOST`
   its tailnet name or 100.x address) — recommended, the port stays closed — or open SSH to GitHub's runner ranges
   (`curl https://api.github.com/meta | jq .actions`, long and changing) with keys-only authentication.

### Turn on the Cloudflare proxy (optional)

Not part of the first deploy. Do it when the VPS address is being attacked or scanned, when you want Cloudflare's WAF and rate limiting in front of the API, or when you want the origin IP hidden. What changes:

| | DNS-only (default) | Proxy on (this runbook) |
|---|---|---|
| Origin IP | public (DNS shows it) | hidden, provided nothing else leaks it (the DNS-only hostname of the timeout workaround below does) |
| DDoS and WAF | none in front of Caddy | Cloudflare's, at the edge |
| Certificate | Let's Encrypt, renewed by Caddy | Cloudflare Origin CA on Caddy (trusted only by Cloudflare; **no expiry notice**: calendar it) |
| Client IP | the TCP peer | `CF-Connecting-IP`, resolved by Caddy against Cloudflare's ranges; `TRUST_PROXY_HOPS=2` |
| Request time limit | none from the edge | **125 s to the first response byte** (error 524) |
| Webhooks | straight to Caddy | through the WAF: may need skip rules |
| Firewall | 80/443 open to the world | 80/443 from Cloudflare's ranges only |

Cloudflare's proxy read timeout is **125 seconds by default** on every plan and can only be raised on Enterprise (<https://developers.cloudflare.com/fundamentals/reference/connection-limits/> and the Error 524 page, read 2026-12-09; older material says 100 s). **No api endpoint waits for a model call any more** (the AI design suggestion was removed in api 0.5.0; the WhatsApp agents answer from a background queue, not inside a request), so the 125 s limit no longer affects any request. **No code changes are part of this step.**

Ordered steps (have the rollback below at hand; allow a short, low-traffic window):

1. **Prepare the certificate.** Cloudflare dashboard > SSL/TLS > Origin Server > **Create Certificate**: hostnames `ponteguai.com.br` and `*.ponteguai.com.br` (the default), key type ECC or RSA, a validity you will remember to renew. Save them on the VPS as `ponteguai-infra/caddy/origin/origin.pem` and `origin.key` (`chmod 600`, both git-ignored). Calendar the expiry. Details and the DNS-01 alternative: [caddy/README](../caddy/README.md#origin-certificates-proxy-variant-only).
2. **Prepare the WAF** while the records are still grey (harmless): Security > WAF > Custom rules > **Skip** (skip the remaining custom rules, rate limiting rules, managed rules and, if offered, Browser Integrity Check and Security Level) for `(http.host eq "api.ponteguai.com.br" and starts_with(http.request.uri.path, "/webhooks/"))`.
   The senders: **Stripe**, **Pagar.me**, **Clerk (Svix)** and **Evolution** (Evolution runs on your own VPS: let it call `PUBLIC_API_URL=http://api:3001` inside compose instead of going out and back in through Cloudflare). All four sign their requests and the api verifies the signatures, which is why a path-based skip is acceptable; where a sender publishes its IP list, narrow the rule to it
   (look the lists up in each provider's documentation: not copied here, *unverified*). Cloudflare's Bot Fight Mode may not be skippable by custom rules on the Free plan (*unverified*): if deliveries are challenged, switch it off for the zone.
3. **SSL/TLS mode: Full (strict)** (SSL/TLS > Overview). It only affects proxied records.
4. **Flip the records.** `api` (and `mcp`) from grey to **proxied (orange)**. Right away Cloudflare connects to Caddy, which still presents the Let's Encrypt certificate (valid, so strict mode accepts it). Until step 5 finishes, every visitor shares Cloudflare's address in the api's rate limits: do steps 4 and 5 back to back.
5. **Switch Caddy** to the proxy variant and set the hop count, in `compose/.env`: `COMPOSE_FILE=docker-compose.yml:docker-compose.cloudflare.yml` (`;` as separator on Windows), `API_TRUST_PROXY_HOPS=2` and `MCP_TRUST_PROXY_HOPS=2`
   (`1` = Caddy only, `2` = Cloudflare + Caddy; `Caddyfile.cloudflare` already hands the api a single `X-Forwarded-For` computed from `CF-Connecting-IP`, so `1` would give the same address, and `2` stays right if that replacement is ever removed). Then `docker compose config -q && docker compose up -d`.
6. **Restrict the firewall** (the provider's, Docker bypasses `ufw`) so 80 and 443/tcp accept only [Cloudflare's IPv4 and IPv6 ranges](https://www.cloudflare.com/ips/) (443/udp is not needed: Cloudflare connects over TCP), 22 stays limited to you. Keep the list current: the Caddyfile carries a copy (checked 2026-12-08) for client-IP trust, and Let's Encrypt renewals are no longer possible or needed.
7. **Verify** ([sandbox-validation](sandbox-validation.md#optional-checks-with-the-cloudflare-proxy-on)): `curl -sI https://api.ponteguai.com.br/health/live` shows `cf-ray` and `server: cloudflare`; no 525/526; a direct request to the VPS IP on 443 times out; a forged `X-Forwarded-For` or `CF-Connecting-IP` does not change the client address in the api log; a test webhook delivery from each provider succeeds (Cloudflare > Security > Events shows nothing blocked); the dashboard still loads data through the proxied `api.` host.
8. Optional: the [Cache Rule for resolve](#optional-cloudflare-cache-rule-for-resolve).

#### Back to DNS-only (rollback)

1. Open 80/tcp and 443 (tcp and udp) to the world in the provider's firewall again (Let's Encrypt needs them).
2. Flip `api` and `mcp` to **DNS only (grey)**.
3. At once: remove `COMPOSE_FILE` (or the override from the command), set `API_TRUST_PROXY_HOPS=1` and `MCP_TRUST_PROXY_HOPS=1`, `docker compose up -d`. Caddy requests the Let's Encrypt certificates on start (`docker compose logs -f caddy`). Until they are issued (normally seconds) direct clients get the Origin CA certificate or a handshake error;
   proxied traffic still reaching the origin through stale DNS caches is accepted (Caddy without trusted proxies identifies it by the Cloudflare address, for a few minutes).
4. Verify as in [Verify](#verify): Let's Encrypt issuer, no `cf-ray`.
5. Delete the WAF skip rule if you do not need it; the Origin CA certificate can stay unused until you flip again.

## 4. Vercel

Three projects in one Vercel **team**, each connected to its own Git repository (the repositories are standalone, so every project's **Root Directory** stays the repository root).

| Project | Repository | Framework preset | Domains | Region |
|---|---|---|---|---|
| `ponteguai-storefront` | `ponteguai-storefront` | Next.js | `ponteguai.com.br`, `www.ponteguai.com.br` (+ every tenant's custom domain, added by the api) | São Paulo (`gru1`) |
| `ponteguai-dashboard` | `ponteguai-dashboard` | Next.js | `app.ponteguai.com.br` | São Paulo (`gru1`) |

The documentation site is part of the `ponteguai-storefront` project (route group `(docs)`): there is no separate docs project and no `docs.` host.

Build and install commands stay on the defaults (the lockfile selects pnpm; Node 22). Each repository can carry a `vercel.json`; the storefront's sets `"regions": ["gru1"]`. In the dashboard of each project, **Settings > Functions > Function Region**
must also read São Paulo (the default of a new project is `iad1`, Washington D.C.). Hobby teams can use one region; multiple regions need Pro. Source: Vercel's regions and function limits pages.

### Plan: Pro

- **Hobby is not an option for this platform.** Vercel caps a Hobby project at **50 custom domains**, and Hobby is meant for personal, non-commercial use (*verify in Vercel's Terms of Service, "Fair Use"; the public docs page that lists the examples could not be read in full when this was written*): a paid SaaS belongs on **Pro**.
  Pro has unlimited custom domains per project (Vercel documents a soft limit of 100,000 per project on Pro, raisable on request), automatic certificates, and more build and function resources. Pro costs **$20 per developer seat per month** plus usage (*Vercel's Hobby-plan page; confirm current pricing*).
- Vercel rate-limits domain management through its API per team: **100 additions, 50 verifications and 100 removals per hour** (Vercel's multi-tenant limits page). The api answers a Vercel `429` as `429 rate_limited` with `Retry-After`. If you expect a burst
  (a mass import of tenants' domains), spread it out.
- Keep the team a **dedicated production team**: the API token below can add and remove domains of every project it can see.

### Environment variables per project

Set them in **Settings > Environment Variables** for **Production** (and Preview where a preview should work end to end). Names are the siblings' own; the authoritative lists are their `.env.example` files. Values that start with `NEXT_PUBLIC_` are inlined at **build** time: changing one needs a redeploy.

| Project | Variable | Value |
|---|---|---|
| storefront | `API_URL` | `https://api.ponteguai.com.br` (server-side: the api is reached directly, DNS only) |
| storefront | `NEXT_PUBLIC_API_URL` | `https://api.ponteguai.com.br` (build time; also in the CSP) |
| storefront | `PLATFORM_DOMAIN` | `ponteguai.com.br` |
| storefront | `DASHBOARD_ORIGINS` | `https://app.ponteguai.com.br` |
| storefront | `FRONTEND_TRUST_TOKEN` | the same secret as the api's; **server-only, never a `NEXT_PUBLIC_` variable** (*see the storefront README for its exact name*) |
| storefront | `IMAGE_OPTIMIZE_HOSTS` | optional |
| dashboard | `API_URL` | `https://api.ponteguai.com.br` |
| dashboard | `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | the **production** Clerk instance's keys |
| dashboard | `NEXT_PUBLIC_APP_URL` | `https://app.ponteguai.com.br` |
| dashboard | `NEXT_PUBLIC_STOREFRONT_URL` | `https://ponteguai.com.br` |
| dashboard | `NEXT_PUBLIC_STORAGE_ORIGIN` | the Supabase project URL |
| storefront | `NEXT_PUBLIC_MCP_BASE_URL`, `NEXT_PUBLIC_SITE_URL` (documentation, build-time) | `https://mcp.ponteguai.com.br`, `https://ponteguai.com.br`; see the storefront README ("Documentation site") |

Full per-service tables, including which are secrets: [env-matrix](env-matrix.md).

### Domains

1. In each project: **Settings > Domains > Add** the hostnames of the table above. Vercel shows the record to create for each one: a `CNAME` for `www` and `app` (each **project has its own CNAME value**, for example `d1d4fc829fe7bc7c.vercel-dns-017.com` in Vercel's current docs) and an `A` record for the apex.
2. In Cloudflare create exactly those records, **DNS only (grey cloud)**. Do not copy values between projects.
   - *Which values are current?* Vercel's current documentation says each project has a unique CNAME target and that the dashboard "tailors" the `A`/`CNAME` values to the project; the older generic values (`A 76.76.21.21` for the apex and `cname.vercel-dns.com`) are still what the api falls back to when Vercel recommends nothing. Use what the Domains page shows; treat the generic ones as legacy and **unverified** for new projects.
3. On the storefront project add **both** `ponteguai.com.br` and `www.ponteguai.com.br`. Vercel offers to redirect one to the other (Vercel recommends the `www` as canonical, *a trade-off*): decide whether `www.` redirects to the apex (the stores live at `ponteguai.com.br/<slug>`) or serves path mode too; the platform supports both, and the api's CORS allows both hosts. Recommended: **redirect `www.` to the apex** so a store has one URL.
4. Wait until each domain shows a valid configuration and a certificate (usually minutes after DNS resolves). `curl -I https://app.ponteguai.com.br` must answer from Vercel (`server: Vercel`).
5. **Tenant domains are not added by hand**: the api adds them to the storefront project when a tenant adds one in the dashboard. The project's domain list therefore grows on its own; do not remove entries you did not create.

### Vercel API token and project id for the api

The api manages tenant domains through Vercel's REST API: plain HTTPS calls on the **storefront** project.

1. **Token**: Vercel > Account Settings > **Tokens** > create a token, **scope: the production team**, an expiry you will calendar (rotation: [operations](operations.md#514-vercel-api-errors-429-expired-or-rejected-token)). Vercel tokens are scoped to a team and not to a project, so the
   token can touch every project of that team: this is why the team is dedicated. *Unverified: whether Vercel now offers narrower token scopes; prefer the narrowest it offers.*
2. **`VERCEL_PROJECT_ID`**: the storefront project's id (Settings > General, `prj_...`) or its name. It must be the **storefront** project, not the dashboard or docs.
3. **`VERCEL_TEAM_ID`** (`team_...`, Team Settings > General): required when the project belongs to a team (it is a query parameter on every call).
4. Put the three in the VPS `compose/.env` and run `docker compose up -d api`. The doctor's `vercel (custom domains)` check validates the token (`GET /v2/user`), the project, how many domains it already holds and warns on Hobby:
   `docker compose run --rm --no-deps api node dist/cli/doctor.js`.

### Frontend trust token

Per-IP rate limits would otherwise see Vercel's shared egress addresses instead of the buyer. The storefront's server sends `X-Frontend-Token` (a shared secret) on **every** server-side call to `/v1/public/*`, and `X-Client-Ip` (the visitor) on the per-buyer dynamic calls; the api honours them only when the token matches:

| Request | Bucket |
|---|---|
| valid token + valid `X-Client-Ip` (per-buyer dynamic calls: catalog search, design preview) | that buyer's own allowance |
| valid token, **no** `X-Client-Ip` (host resolution, cached catalog reads, sitemap) | one shared, generous bucket for the whole storefront: `FRONTEND_RATE_LIMIT_PER_MINUTE` (default **6000**/min) |
| no or wrong token | the connection's address (the shared Vercel egress address): 120/min |

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"   # 43 characters; the api requires at least 32
```

Set the **same value** as `FRONTEND_TRUST_TOKEN` on **both** the api (`compose/.env`, then `docker compose up -d api`) and the storefront Vercel project (Production, then redeploy). A mismatch is silent: the api ignores the headers, and every buyer then shares one 120/min allowance per Vercel egress IP
(symptom and fix: [operations 5.17](operations.md#517-rate-limit-429-storms-from-shared-ips)). Rotation: [operations 5.18](operations.md#518-rotating-frontend_trust_token).

### Abuse protection on the storefront (recommended)

Whatever reaches the shared bucket (for example unknown-product lookups from catalog pages, which leave from Vercel's shared egress address) is not limited per visitor by the api. **Add a rate-limit rule in Vercel's WAF** on the storefront project (**Firewall > Configure > New Rule**, action *Rate Limit*, fixed window; Vercel documents WAF rate limiting as available on all plans, with counters kept **per region**).
Suggested starting point (tune with real traffic): match the paths that take user input (the product, search and order-tracking routes, not static assets), key on the visitor's **IP**, and set a limit well above human browsing, for example 120 requests per minute per IP, first in *log* mode, then *deny*/`429`. Vercel's Firewall page also offers Attack Mode for a sudden flood. This is a recommendation, not something the platform needs to boot; the exact route names come from the storefront repository.

### Image upload size

Vercel functions accept request bodies up to **4.5 MB** (Vercel's function limits; *confirm the current figure*). The dashboard shrinks images in the browser before they reach its server routes. Product and logo uploads go straight to Supabase and are not affected. Raising `UPLOAD_MAX_BYTES` above 4.5 MB is therefore fine for uploads but not for anything proxied through the dashboard.

### Verify

```bash
curl -fsSI https://ponteguai.com.br/api/health           # storefront liveness
curl -fsSI https://www.ponteguai.com.br                  # redirect to the apex (or the store index, as you decided)
curl -fsSI https://app.ponteguai.com.br                  # 200/307 (Clerk redirect)
curl -fsSI https://ponteguai.com.br/docs                 # the public documentation (served by the storefront project)
```

Sign in at `app.`, create a company, a store and a product, and open `https://ponteguai.com.br/<slug>`. Then the end-to-end custom-domain check ([sandbox-validation section 8](sandbox-validation.md#8-custom-domains-vercel)).

## 5. Clerk production

1. Create the **production** instance (or promote the development one) for `ponteguai.com.br`. Clerk shows the DNS records for `clerk.`, `accounts.`, `clkmail.` and the DKIM keys: create them in Cloudflare as **DNS only**.
2. Allowed origins / authorized parties: `https://app.ponteguai.com.br` → api `CLERK_AUTHORIZED_PARTIES` (default `https://app.<PLATFORM_DOMAIN>`).
3. Keys: `pk_live_` → the dashboard Vercel project (`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`); `sk_live_` → dashboard project **and** the VPS (`CLERK_SECRET_KEY`); the JWT public key → `CLERK_JWT_KEY` (optional); the webhook signing secret → `CLERK_WEBHOOK_SECRET` (endpoint in [Register the webhooks](#register-the-webhooks)).
4. Test sign-in across `app.`, `accounts.` and `clerk.`; session cookies must be `HttpOnly`, `Secure` and without a `Domain` attribute.
5. **Platform admin (replaces the old `PLATFORM_ADMIN_USER_IDS` allowlist).** Platform admins are a Clerk role: Clerk Dashboard > **Users** > yourself > **Public metadata** > `{ "role": "admin" }`. **Never "Unsafe metadata"** (the user can edit that one from the browser; the api ignores it). No redeploy and no env variable: the api reads the role through Clerk's Backend API (`CLERK_SECRET_KEY`) on every `/v1/admin/*` request, so it takes effect within 30 s (cache), and removing it revokes access within 30 s. Use a **Clerk application dedicated to Ponteguai** (a Clerk instance shared with another product shares the `role` too), and keep the Dashboard seats few: **anyone who can edit users in the Clerk Dashboard can create platform admins**. Check: with your session token `GET /v1/admin/overview` answers `200`; a signed-in non-admin gets `404`; no token `401`; Clerk unreachable `503` (fail closed). The runbook for access problems is [operations 5.10](operations.md#510-platform-admin-access-control-and-rotation).

## 6. Stripe

Live mode only after the test-clock validation ([sandbox-validation section 5](sandbox-validation.md#5-stripe-billing-and-test-clocks)). Set `STRIPE_SECRET_KEY` (live key or a restricted key) and `STRIPE_WEBHOOK_SECRET` on the VPS, register the webhook of
[the table above](#register-the-webhooks). Stripe's return URLs use `APP_URL` (`https://app.ponteguai.com.br`). **There are no price ids to put in `.env`:** the plans live in the database ([Plans: the first deploy](#plans-the-first-deploy)).

Stripe prerequisites per plan:

1. Nothing to create by hand when the api makes the price: `POST /v1/admin/billing/plans` with a monthly price in cents creates the **Stripe product and a monthly BRL price itself**. To reuse an existing price, give its `price_...` id: it must be **active, recurring monthly and in BRL** (the api reads the amount from Stripe and refuses anything else). Fees are charged in BRL only.
2. **Customer portal** activated (Stripe Dashboard > Settings > Billing > Customer portal) with plan switching and cancellation enabled: tenants change plan and cancel there. When a price changes, the api adds the new price to the *default* portal configuration's allowed subscription updates; if there is no default configuration with plan switching enabled, or Stripe refuses, the answer says `portalSync: "manual"` and you add the price by hand ([Plans: the first deploy](#plans-the-first-deploy)).
3. The webhook endpoint with the events listed above (`invoice.created` is what adds the fee: a healthy endpoint is part of billing).

## 7. E-mail

One platform sender, `nao-responda@ponteguai.com.br`: authorize `EMAIL_FROM` at every provider in `EMAIL_PROVIDERS`, publish SPF, DKIM and DMARC (DNS only, in Cloudflare), and keep inbound `suporte@`/`contato@` on Cloudflare Email Routing
([domain-plan](domain-plan.md#e-mail)). Send a team invitation to verify every provider in the chain.

## 8. First-deploy checklist

Infrastructure
- [ ] Nameservers at Registro.br point to Cloudflare; every record is **DNS only (grey)** (the proxy is [optional, later](#turn-on-the-cloudflare-proxy-optional))
- [ ] Records: `api`, `mcp` as `A` to the VPS (DNS only, resolving **before** Caddy's first start); apex, `www`, `app` **DNS only** with the values Vercel showed; no wildcard, no `cdn.` record
- [ ] Supabase roles created, `platform_app` is `NOSUPERUSER NOBYPASSRLS` (`select rolname, rolsuper, rolbypassrls from pg_roles where rolname like 'platform%';`)
- [ ] `docker compose run --rm migrate` printed `migrations up to date` (the schema is the baseline `0001_init.sql`, plus any later numbered file)
- [ ] VPS firewall (provider level) allows 80/443 (tcp, and 443/udp) from anywhere and SSH only from you; `docker compose config --services` lists exactly `migrate api mcp caddy`; all services `healthy`
- [ ] Caddy logged `certificate obtained successfully` for `api.` and `mcp.` (staging dry run done first); `curl -vI https://api.ponteguai.com.br/health/live` shows a Let's Encrypt issuer; `/metrics` is 404
- [ ] Storage bucket created (`storage-setup`), `SUPABASE_SERVICE_ROLE_KEY` set on the VPS only, Data API disabled
- [ ] Three Vercel projects exist on a **Pro** team, region São Paulo, domains valid with certificates; production environment variables set; `NEXT_PUBLIC_*` match the production domains
- [ ] `VERCEL_API_TOKEN`, `VERCEL_PROJECT_ID` (storefront), `VERCEL_TEAM_ID` set on the VPS; the doctor's `vercel (custom domains)` line is PASS with no Hobby warning
- [ ] `FRONTEND_TRUST_TOKEN` identical on the api and the storefront project (same character count in both; never printed in logs); a request through the storefront is rate limited per visitor, not per Vercel IP (api logs show different client IPs for different buyers)
- [ ] The real client IP appears in api access logs, also when the request carries a forged `X-Forwarded-For` (`API_TRUST_PROXY_HOPS=1`, Caddy `real_ip`)
- [ ] Recommended: a Vercel WAF rate-limit rule on the storefront project ([abuse protection](#abuse-protection-on-the-storefront-recommended)); optional, only with the Cloudflare proxy on: the Cache Rule for `/v1/public/resolve`

Application
- [ ] Clerk production instance: `app.` origin in `CLERK_AUTHORIZED_PARTIES`, you can sign in and create a company
- [ ] Clerk, Stripe webhooks registered and delivering (2xx)
- [ ] **Plans exist in the database** and match Stripe: on an existing deployment the `billing:import-plans` import ran (dry run first) **before the new api took traffic**; on a first deploy the default plan was edited and the paid plans created through `/v1/admin/billing/plans` ([launch plans](#launch-plans-prices-fees-and-limits)); `BILLING_PLANS`/`BILLING_TRIAL_DAYS` removed from `.env`; the doctor's `billing plans` has no WARN and `stripe: plan prices` PASSes; test-clock run done ([sandbox-validation](sandbox-validation.md))
- [ ] One store created, a product published, `https://ponteguai.com.br/<slug>` loads with a valid certificate
- [ ] Sandbox payment with a tenant Pagar.me test key paid and marked paid by the webhook; the store reads `paymentsMode: test` and the order `isTest` ([sandbox-validation](sandbox-validation.md#4-pagarme))
- [ ] An e-mail (invitation) arrives from every provider in the chain
- [ ] **A real tenant domain is added in the dashboard, shows DNS instructions, becomes active after the records are set, and serves the store with a Vercel certificate** ([sandbox-validation section 8](sandbox-validation.md#8-custom-domains-vercel))
- [ ] An image uploaded from the dashboard appears on the storefront; a Pagar.me sandbox **refund** (card) reconciles ([sandbox-validation](sandbox-validation.md#4-pagarme))
- [ ] You are a platform admin by Clerk **public metadata** `{"role":"admin"}` (not unsafe metadata): `GET /v1/admin/overview` with your session token answers 200 (within 30 s of setting it), a signed-in non-admin gets 404, no token 401; the old `PLATFORM_ADMIN_USER_IDS` is gone from `.env`; Clerk Dashboard seats reviewed
- [ ] Scheduled jobs installed: weekly `storage-sweep`, monthly `audit-purge` (dry runs reviewed first) ([Operate](#operate))
- [ ] `docker compose run --rm --no-deps api node dist/cli/doctor.js` (`pnpm run doctor:prod`, in the runtime image) is green with the production environment
- [ ] **Enable AI access (optional)**, only if you decided to offer it: Clerk Dashboard *Agents → MCP servers* has `https://api.ponteguai.com.br/mcp`, **Include Audience** on, refresh-token grace period 30 s; `MCP_ENABLED=true`, `MCP_RESOURCE_URL`, `CLERK_PUBLISHABLE_KEY` set; `doctor` check `mcp server` is PASS; the metadata URL answers 200 and a bare `POST /mcp` answers 401 with `WWW-Authenticate`; one real sign-in from each client done ([steps](#enable-ai-access-optional)). Otherwise leave `MCP_ENABLED=false` and confirm `https://api.ponteguai.com.br/mcp` answers 404

Operations
- [ ] Backups: Supabase plan with daily backups/PITR confirmed; a **restore test** done
- [ ] `MASTER_KEY` backed up separately from the database
- [ ] The audit log is covered by the backups too (it is append-only; retention only through `audit-purge`)
- [ ] Uptime checks on `api/health/live` and `api/health/ready`, on the storefront apex (and `/docs`) and `app.`; alerts routed to a person ([operations](operations.md))
- [ ] Image tags, compose commit and the Vercel deployment ids recorded (release notes) so you can roll back

## Enable AI access (optional)

Lets AI clients (Claude, Cursor, VS Code) manage a company's shop through the **authenticated MCP server inside the api**
(`https://api.ponteguai.com.br/mcp`, OAuth through Clerk, 27 tools, the user's own role; no refunds, billing, team, domains or
credentials). It is **off** until you do all of this, and each company must still opt in. It is unrelated to the public
read-only `mcp.ponteguai.com.br` service. Design and threat model: [architecture](architecture.md#39-ai-access-authenticated-mcp);
incidents: [operations 5.13](operations.md#513-ai-access-mcp-clients-cannot-connect-or-misbehave).

Prerequisites: the production Caddyfile (it routes `/mcp` and the discovery document unmodified, see
[caddy/README.md](../caddy/README.md#authenticated-mcp-ai-access-on-the-api-host)), a Clerk **production** instance, and the
api reachable from the internet on a public HTTPS name (Clerk's checks and cloud connectors such as Claude's call it from outside). With the default DNS-only edge nothing limits the request time; with the optional Cloudflare proxy on, its **125 s** read timeout still sits above the api's 120 s ceiling for a tool call.

1. **Database** (part of the baseline migration: `tenants.ai_access_enabled`, default `false`, and the audit actor type `mcp`):
   `docker compose run --rm migrate` must print `migrations up to date`. Nothing changes for any company until its owner opts in.
2. **Clerk Dashboard** (production instance): *Agents → MCP servers* → add the **full MCP URL**,
   `https://api.ponteguai.com.br/mcp` (exactly the string you will put in `MCP_RESOURCE_URL`); turn **Include Audience** on (tokens then
   carry `aud` = that URL and the api rejects any token without it); set the OAuth **refresh-token grace period to 30 seconds**.
   The api builds its OAuth metadata from `CLERK_PUBLISHABLE_KEY`; `pnpm run doctor` warns if Clerk's metadata has no
   `registration_endpoint` (clients register themselves dynamically: enable that option in Clerk if so). Dashboard labels move
   between Clerk releases: the doctor prints the current steps.
3. **Environment** in `compose/.env` (compose passes them to the `api` service):

   | Variable | Value |
   |---|---|
   | `MCP_ENABLED` | `true` |
   | `MCP_RESOURCE_URL` | `https://api.ponteguai.com.br/mcp` (https, path exactly `/mcp`, no trailing slash or query; the same string as in Clerk) |
   | `CLERK_PUBLISHABLE_KEY` | the production `pk_live_` key (must be the same Clerk instance as `CLERK_SECRET_KEY`; empty falls back to `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, which is not set on the VPS in this layout) |
   | `MCP_REQUEST_TIMEOUT_MS` | optional, default `30000` (max `120000`; Caddy waits 150 s, and Cloudflare 125 s if the proxy is on) |

   `API_TRUST_PROXY_HOPS` stays `1` (Caddy): the api's per-IP ceiling in front of `/mcp` and the `Host` check depend on it ([env-matrix](env-matrix.md#ai-access-authenticated-mcp-server)). An invalid or
   incomplete combination aborts the api's boot with the variable names.
4. **Apply and check**: `docker compose up -d api`, then the doctor (it validates the URL, DNS, Clerk's OAuth metadata and prints
   the Dashboard steps; no secrets):

   ```bash
   docker compose run --rm --no-deps api node dist/cli/doctor.js     # the `mcp server` line must be PASS (WARN lines say what to fix)
   curl -sS https://api.ponteguai.com.br/.well-known/oauth-protected-resource/mcp   # {"resource":"https://api.ponteguai.com.br/mcp","authorization_servers":["https://<clerk frontend api>"],...}
   curl -isS -X POST https://api.ponteguai.com.br/mcp -H 'content-type: application/json' -d '{}' | head -n 5   # 401 + WWW-Authenticate: Bearer resource_metadata="...", scope="profile"
   ```

   With `MCP_ENABLED=false` both answer 404 (that is the off state, not a routing error).
5. **Per-company opt-in** (each company, when its owner wants it): *Acesso por IA* in the dashboard (owner only; the dashboard
   also has a "Conectar IA" page with the URL and per-client instructions). Equivalent API call:
   `PATCH /v1/tenants/:id/ai-access`. Until then every company tool answers `ai_access_disabled`. Owners decide; staff must not
   enable it on a customer's behalf.
6. **Real sign-in from each client** before announcing it: [sandbox-validation section 12](sandbox-validation.md#12-ai-access-authenticated-mcp-oauth-through-clerk)
   (the OAuth consent flow of Claude, Cursor and VS Code and Clerk's real token format are not covered by any automated test).
7. **Tell owners about privacy**: an AI client reads what the signed-in user's role can read, including buyers' names, phones,
   e-mails and addresses, and the AI vendor the user chose receives it ([operations 6](operations.md#6-data-retention-and-lgpd-notes)).

Turning it off: per company (owner switch, effective on the next call) or everywhere (`MCP_ENABLED=false`, `docker compose up -d api`:
the routes answer 404). The migration needs no rollback: the column is ignored while the switch is off.

## Secrets management

| Option | When | Notes |
|---|---|---|
| `compose/.env`, mode `600`, owner `deploy` | Start here (VPS) | Never in git (`.gitignore` covers it); back it up in a password manager |
| Vercel project environment variables | Frontends | Mark secrets (`CLERK_SECRET_KEY`, `FRONTEND_TRUST_TOKEN`) as **Sensitive** where Vercel offers it (*verify the option*); only `NEXT_PUBLIC_*` values are exposed to browsers |
| `sops` + `age` encrypted `compose/.env.enc` in a **private** repo | Team deploys | Decrypt at deploy time: `sops -d .env.enc > .env`. *Unverified here* |

`MASTER_KEY` lives in the api's process environment, next to the database it protects: anyone who can read both can decrypt
every tenant's gateway keys and webhook secrets. Keep the VPS and `compose/.env` tight (mode `600`, SSH restricted), and back
the key up apart from the database. A KMS-backed key provider is not implemented.

Rotation cadence and blast radius per secret: [env-matrix.md](env-matrix.md#secrets-inventory). The apps read secrets from
environment variables only, so Docker/Swarm file secrets would need an entrypoint wrapper. Never pass secrets as build
arguments.

## Rollback and migrations

**Frontends (Vercel):** *Instant Rollback*: in the project's **Deployments** list, promote a previous production deployment (Vercel re-points the production domains to it without rebuilding; *Instant Rollback availability depends on the plan: confirm on Vercel's page*). Environment variables are **not** rolled back with the deployment: a rollback after changing a variable needs the variable restored too. `NEXT_PUBLIC_*` values are baked into each deployment.

**API (VPS):** redeploy the previous image tag: **Actions > Deploy > Run workflow** with that version, or `scripts/deploy.sh api 1.4.1` on the server ([automatic deploy](#automatic-deploy); a deploy that fails its health check already rolls back by itself). Images are immutable and
tagged per [release-process](release-process.md); keep the last three on the registry.

**Database: migrations are forward-only.** The runner has no down migrations. A migration file runs in a transaction and
is recorded on success, so a failed file leaves the schema untouched. Because the schema is migrated **before** the new
api starts (and the old api keeps running until then), every release must follow *expand/contract*, and since the frontends deploy independently of the api, the **frontends of release N-1 must also keep working against the api of release N**:

1. **Expand** (release N): only additive, backward-compatible changes: new tables/columns (nullable or with a default),
   new indexes, new optional response fields. New tenant tables enable **and force** RLS and add the `tenant_isolation` policy in the same file (a test
   fails otherwise). The code of N-1 (api **and** Vercel frontends) must keep working against the new schema and contract.
2. **Migrate data** (release N or a job): backfill; write both old and new representations while both exist.
3. **Switch reads** (release N+1) once the backfill is complete and N is stable.
4. **Contract** (release N+2 or later): drop the old column/table/constraint/field in its own migration, only when no running
   version (including a frontend that was rolled back) reads it.

Never rename or drop in the same release that stops using the thing. For large tables avoid long locks (add nullable
column, backfill in batches, then add the constraint `NOT VALID` and validate); `CREATE INDEX CONCURRENTLY` cannot run
inside the runner's per-file transaction, so create such indexes by hand beforehand (and add `IF NOT EXISTS` to the
migration). If a release must be undone, roll the **code** back (it is compatible with the expanded schema); only if the
data itself was damaged use point-in-time recovery ([below](#backup-and-restore)).

Order of a release that changes the api contract: **api first** (expand), then the frontends; to undo, roll the frontends back first, then the api.

**Api 0.5.0 (migrations 0007, 0008 and 0009).** `0009_store_external_frontend_url.sql` adds the store's explicit external frontend address and lowers the extra allowed origins to 3 (each store's first origin becomes its address, the next three stay, the rest is dropped). `0008_whatsapp_buyer_notifications.sql` is additive (three `stores` switches, default off, and wider checks on the notification ledger). `0007_remove_ai_design.sql` runs before the new api starts and is a *contract* step: it drops the `design_runs` table and removes the `designRunsPerMonth` key from every plan's limits (plans now have five limits). It is not reversible: rolling back to api 0.4.x after it leaves that version without its design table and limit key, so the old AI design routes fail. Take a backup before deploying 0.5.0 (see [Backup and restore](#backup-and-restore)), deploy the api first and the dashboard after, and do not send `designRunsPerMonth` when creating plans ([Plans: the first deploy](#plans-the-first-deploy)). `DESIGN_LLM_MODEL` and `DESIGN_AI_PER_HOUR` are gone: the api only logs a warning when they are still set, so remove them from the environment (Doppler or `compose/.env`).

## Backup and restore

- **Supabase backups:** daily backups on paid plans and optional point-in-time recovery (PITR) as an add-on; retention
  and plan availability change, so *confirm on the current Supabase pricing/docs page* and do not assume the free tier
  has any. Enable PITR before real money flows.
- **Own logical dump (independent of the vendor):** nightly `pg_dump -Fc` over the direct/session connection with the
  owner role, encrypted (`age`/`gpg`) and copied to object storage in another provider/region; keep 30 days.
- **Restore test (monthly, and before launch):** restore the latest dump or a PITR point into a **scratch Supabase project**
  (never over production), run the migrations runner (it should report up to date), point a staging api at it and
  check: sign-in, a store's public page, `select count(*)` on `orders`, and that a Pagar.me credential **decrypts**
  (this proves you hold the right `MASTER_KEY`).
- **The database backup is useless for payment credentials without `MASTER_KEY`.** Back up `MASTER_KEY`/`MASTER_KEY_ID`
  separately from the dump (password manager + offline copy).
- Also back up: `compose/.env` (secrets), the `caddy_data` volume (Let's Encrypt account and certificates; with the proxy variant also the Origin CA key/certificate), **the list of Vercel environment variables** (a Vercel project can be rebuilt from Git, its variables cannot) and Evolution's Postgres and
  `evolution_instances` volume if WhatsApp is on (otherwise every tenant must re-scan the QR code).
- The tenants' custom domains live in **two** places: the api's `store_domains` table and the storefront project's domain list on Vercel. After restoring the database to a point in time, run **verify** on domains that
  were added or removed after it (the api re-attaches a hostname Vercel lost).
- Recovery objectives to decide and write down: RPO (data you can lose; PITR gives minutes) and RTO (time to be back).

## Fallback: the frontends on the VPS

If Vercel is unavailable for long (outage, account suspension), the dashboard and the storefront can run on the VPS from their Docker images (profile `selfhost-frontends`) while DNS is re-pointed. What it covers and what it does not:

| Works | Does not work |
|---|---|
| `ponteguai.com.br/<slug>` (path mode), `www.`, `app.` served by Caddy from the containers | **Tenants' custom domains**: they are CNAME/A records to Vercel and their certificates are Vercel's; the VPS has no on-demand TLS any more. During the fallback those stores are reachable only at `ponteguai.com.br/<slug>` |
| The api, MCP and webhooks (unchanged) | New custom domains cannot become active (the api still talks to Vercel; if Vercel is down, adding a domain answers `502`) |

Steps (rehearse them once, *unverified*): build the dashboard image for the production domain (`NEXT_PUBLIC_*` are baked in: `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `NEXT_PUBLIC_STORAGE_ORIGIN`), set `COMPOSE_PROFILES=selfhost-frontends`,
`CADDYFILE=../caddy/Caddyfile.selfhost`, set the storefront's `FRONTEND_TRUST_TOKEN` equivalent if the image supports it, open 80/443 to the world, `docker compose up -d --build`, then in Cloudflare change the apex, `www` and `app` records to the VPS IP, still **DNS only (grey)**
(Caddy gets a Let's Encrypt certificate for each name, so the records must resolve to the VPS before Caddy can issue; mind the [rate limits](#lets-encrypt-prerequisites)). Roll back by restoring the DNS-only records to the Vercel values and removing the profile. Keep the TTLs of those records low (300 s).

## Scaling notes

- `api` and `mcp` can run several replicas, but **first scale vertically** on a single VPS, it is simpler. The step to a **second VPS (api #2)** needs, together: a load balancer or Cloudflare Load Balancing in front of both origins (or a second `A` record
  with health checks), **Redis** (compose profile `redis` on one host or a managed Redis, `REDIS_URL`; without it every instance counts its own rate limits and a client gets `limit x instances`), and the same `.env` on both. Add it when one VPS is the bottleneck or you need to
  deploy without downtime, not before. The AI worker is already safe to run on both (`FOR UPDATE SKIP LOCKED`).
- **Rate limiting** is shared through Redis when `REDIS_URL` is set; without it limits are per process. The MCP server's limiter is per process.
- **AI work:** the queue is a Postgres table claimed with `FOR UPDATE SKIP LOCKED`, so replicas can
  share it and a restart does not lose turns. `AI_WORKER_CONCURRENCY` (default 2 per process; `0` = no worker in that
  process, handy for API-only replicas) bounds parallel model calls: size it by the LLM provider's rate limit and the
  database pool (turns hold no transaction while the model works).
- **Storefront and dashboard** scale on Vercel (functions are billed by usage, see [cost](#cost-sketch-estimate)): one deployment serves all stores, so CPU is driven by SSR and by the api calls it makes; host resolution is cached per serverless instance (30 s / 10 s) and, optionally, at Cloudflare ([Cache Rule](#optional-cloudflare-cache-rule-for-resolve)).
- **Database** is the bottleneck: pool sizes, `statement_timeout`, indexes. Use the pooler, not more direct connections.
- **Evolution** is a singleton per WhatsApp number set; scale by sharding numbers across Evolution instances, not by replicas.

## Cost sketch (estimate)

Rough monthly figures in USD for a small launch (a few dozen tenants). **These are orders of magnitude, not quotes; check every vendor's current pricing before budgeting.**

| Item | Rough monthly cost | Notes |
|---|---|---|
| Vercel Pro | 20 per developer seat + usage | The prices that matter are function CPU/memory, fast data transfer and image transformations; one seat to start. Hobby is not allowed for a commercial product and caps domains at 50 |
| VPS 2 vCPU / 4 GB in São Paulo | 10 - 40 | api + mcp + Caddy only |
| Supabase Pro + small compute | 25 - 60 | Add PITR and IPv4 add-ons if needed |
| Cloudflare | 0 | Free plan: DNS, Email Routing (proxy and Origin CA only if you turn them on) |
| Clerk | 0 - 25 | Free tier covers early user counts; check MAU limits |
| Stripe | per transaction | Fees are deducted from each platform charge |
| E-mail providers | 0 | Free tiers cover early transactional volume |
| LLM (Vercel AI Gateway) | usage | Bound by the agents' reply limit (`aiRepliesPerMonth`); set a **budget** on the Gateway key |
| Sentry / logs / uptime | 0 - 30 | Free tiers first |
| Object storage for backups | 1 - 5 | |
| Domain | ~1 | |
| **Total** | **~60 - 220** | Dominated by Vercel usage, the VPS, Supabase and LLM usage. **Lock-in**: the storefront's custom-domain model is tied to Vercel's domains API ([ADR 30](architecture.md#adr-30-custom-domains-via-vercel-replaces-cloudflare-for-saas-and-caddy-on-demand-tls)) |
