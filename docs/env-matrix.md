# Environment matrix

One table per service. The tables are checked against each repository's `.env.example`, the variables its code actually
reads and `compose/docker-compose.yml` by [`scripts/check-env.ps1`](../scripts/check-env.ps1); run it after changing
any of them.

How to read the columns

- **Required**: `yes` = the process refuses to start (or the feature cannot work) without it; `prod` = required when
  `NODE_ENV=production`; `if X` = required together with another variable; `no` = optional.
- **Secret**: `yes` values belong in a secret store, never in git, images or logs (see the [secrets inventory](#secrets-inventory)).
  `no` values are public or non-sensitive (the `NEXT_PUBLIC_*` ones end up in browser bundles).
- An empty value in `.env`/compose means "not set" for the api and the MCP server.
- "Build time" variables are baked into the container image; changing them means rebuilding it.

Sources: api `src/shared/infrastructure/config/env.ts` and `.env.example`; MCP `src/config.ts`; dashboard and storefront
`.env.example` and `process.env.*` in `src`. Variables from the hardening and product-gaps phases are grouped in their own
tables. Variables that exist only in compose are listed under `compose`.

## compose

Variables that only exist in `compose/.env.example`. Every other variable in that file has the name of the service
variable documented in the service tables below.

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `COMPOSE_PROFILES` | no | no | `localdb,selfhost-frontends` (in the example) | Profiles to start: `localdb` (Postgres container), `redis` (Redis, only with a second api instance), `whatsapp` (Evolution; also starts Redis), `selfhost-frontends` (dashboard + storefront containers: local full stack or Vercel-outage fallback), `maintenance`/`tools` (one-shot jobs). **Production: empty** (api + mcp + caddy). | you |
| `BIND_ADDR` | no | no | `127.0.0.1` | Address the service ports (3000, 3001, 3002, 3100, 5432) are published on. Caddy (80/443) is the public entry point. | you |
| `REGISTRY` | no | no | `ponteguai` | Image repository prefix. Production: `ghcr.io/ponteguai` (the api and mcp release workflows publish `api`, `api-tools` and `mcp` there). | GHCR |
| `API_TAG` | no | no | `local` | Tag of the `api` and `api-migrate` images. | release; on the VPS `scripts/deploy.sh` records it in `compose/versions.env`, which wins over Doppler |
| `DASHBOARD_TAG` | no | no | `local` | Tag of the `dashboard` image (profile `selfhost-frontends` only). | release |
| `STOREFRONT_TAG` | no | no | `local` | Tag of the `storefront` image (profile `selfhost-frontends` only). | release |
| `MCP_TAG` | no | no | `local` | Tag of the `mcp` image. | release; recorded in `compose/versions.env` like `API_TAG` |
| `CADDYFILE` | no | no | `../caddy/Caddyfile.local` | Caddyfile mounted into the edge. Production: `../caddy/Caddyfile` (api + mcp, DNS-only records, Let's Encrypt); fallback: `../caddy/Caddyfile.selfhost`. The optional Cloudflare-proxy variant is not selected here but with the compose override `docker-compose.cloudflare.yml` (`COMPOSE_FILE`), which swaps in `Caddyfile.cloudflare`. | this repo |
| `ACME_CA` | no | no | `https://acme-v02.api.letsencrypt.org/directory` | ACME directory of the production Caddyfiles. Set the staging directory `https://acme-staging-v02.api.letsencrypt.org/directory` for dry runs (certificates are not browser-trusted), empty again afterwards. | Let's Encrypt |
| `ORIGIN_CERT` | no | no | `/etc/caddy/origin/origin.pem` | **Cloudflare-proxy variant only** (`docker-compose.cloudflare.yml`): path **inside the caddy container** of the Cloudflare Origin CA certificate. The override mounts `caddy/origin/` there. Not set in the default path. | Cloudflare > SSL/TLS > Origin Server |
| `ORIGIN_KEY` | no | yes (the file) | `/etc/caddy/origin/origin.key` | **Cloudflare-proxy variant only**: path of the matching private key. The path is not secret; the file is. | Cloudflare > SSL/TLS > Origin Server |
| `API_TRUST_PROXY_HOPS` | no | no | `1` | Becomes the api's `TRUST_PROXY_HOPS`: proxies between the client and the api. **`1` = Caddy only** (default: DNS-only records; Caddy sends one `X-Forwarded-For` value, the TCP peer, and ignores what the client sent). **`2` = Cloudflare proxy + Caddy** (optional variant; `Caddyfile.cloudflare` also sends a single value, taken from `CF-Connecting-IP`, so `1` would give the same address). | topology |
| `POSTGRES_OWNER_PASSWORD` | no | yes | `platform_owner` | Password of the owner role of the **local** Postgres container. Dev only. | you |
| `EVOLUTION_DB_PASSWORD` | no | yes | `evolution` | Password of Evolution's own Postgres (profile `whatsapp`). | you |
| `MCP_STOREFRONT_API_URL` | no | no | `https://api.<PLATFORM_DOMAIN>` | Becomes the MCP server's `STOREFRONT_API_URL`. | topology |
| `MCP_STORE_SLUG` | no | no | empty | Becomes the MCP server's `STORE_SLUG`. | store owner |
| `MCP_ALLOWED_HOSTS` | no | no | `mcp.<PLATFORM_DOMAIN>` | Same variable as the MCP server's, with the compose default. | topology |
| `MCP_ALLOWED_ORIGINS` | no | no | empty | Same as the MCP server's. | you |
| `MCP_RATE_LIMIT_PER_MINUTE` | no | no | `120` | Same as the MCP server's. | you |
| `MCP_TRUST_PROXY_HOPS` | no | no | `1` | Becomes the MCP server's `TRUST_PROXY_HOPS`. `1` = Caddy only (default); `2` = Cloudflare proxy + Caddy (optional variant). | topology |
| `MCP_SENTRY_DSN` | no | no (not a credential, but keep it out of public repos) | empty | Becomes the MCP server's `SENTRY_DSN` (its own Sentry project; the api's `SENTRY_DSN` is another one). `SENTRY_ENVIRONMENT`, `SENTRY_SAMPLE_RATE` and `SENTRY_TRACES_SAMPLE_RATE` are shared with the api. | Sentry > project `mcp` > Client Keys |
| `IMAGE_OPTIMIZE_HOSTS` | no | no | empty | Build argument of the storefront image (see the storefront table). | your CDN hostnames |

Derived by compose from `PLATFORM_DOMAIN` (`https://` always, TLS is terminated before the api): api `APP_URL` =
`https://app.<domain>`, `PUBLIC_API_URL` = `https://api.<domain>` (overridable), `CLERK_AUTHORIZED_PARTIES` =
`https://app.<domain>` (overridable), `CLERK_PUBLISHABLE_KEY` = the dashboard's `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`
(overridable; only used when `MCP_ENABLED=true`; in production the VPS has no `NEXT_PUBLIC_*`, so set `CLERK_PUBLISHABLE_KEY` itself); MCP `MCP_ALLOWED_HOSTS`.
With the `selfhost-frontends` profile also: dashboard `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_STOREFRONT_URL` (`https://<domain>`;
a store's address is `<that URL>/<slug>` or its custom domain); storefront `NEXT_PUBLIC_API_URL` and `DASHBOARD_ORIGINS`.
Container-to-container URLs are fixed (`http://api:3001`). In production the dashboard, storefront and docs get the same values as **Vercel project environment variables** (tables below, "Where it runs").

## api

`ponteguai-api`, port 3001. Validated at startup by zod: an invalid combination aborts the boot with the offending names.

### Core and database

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `NODE_ENV` | no | no | `development` (the image sets `production`) | Runtime mode; `production` makes `CLERK_AUTHORIZED_PARTIES` mandatory. | image |
| `PORT` | no | no | `3001` | Listen port. | image |
| `DATABASE_URL` | yes | yes | none | Runtime Postgres connection as **`platform_app`** (NOSUPERUSER, NOBYPASSRLS). Supabase: transaction pooler, port 6543. | Supabase > Connect, or your Postgres |
| `DATABASE_POOL_MAX` | no | no | `10` | `pg` pool size per process (1-100). Mind `replicas x pool` against the pooler/database limit. | you |
| `DATABASE_MIGRATION_URL` | for migrations | yes | none | Owner-role connection used **only** by the migration runner (`node dist/shared/infrastructure/persistence/migrate.js`, the `migrate` compose service; `pnpm run db:migrate` from source). Supabase: direct connection (5432) or session pooler. Not read by the running api. | Supabase > Connect |
| `MASTER_KEY` | yes | yes | none | 32 random bytes in base64. Required in every environment, production included. The only key-encryption key of the secret vault (each secret has its own data key wrapped by it: Pagar.me secret keys, webhook secrets) **and** the HMAC root of design preview tokens. It lives in the api's environment: whoever can read it and the database can decrypt every tenant's secrets, so protect the `.env` and back it up apart from the database (losing it loses every stored secret). | `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` |
| `MASTER_KEY_ID` | no | no | `local-1` | Identifier (`[A-Za-z0-9_-]{1,32}`) of the key; stored inside every ciphertext. Do not change it for existing data. | you |
| `TRUST_PROXY_HOPS` | no | no | `0` | Reverse proxies in front of the api, so rate limiting sees the real client IP (0-10). | topology (compose sets `1`: Caddy only; `2` with the optional Cloudflare proxy) |

### Authentication (Clerk)

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `CLERK_SECRET_KEY` | yes | yes | none | Clerk backend key (reads users on first request). | Clerk dashboard > API keys |
| `CLERK_JWT_KEY` | no (recommended) | no | none | PEM public key: verifies session tokens without a network call. `\n` escapes accepted. | Clerk dashboard > API keys > JWT public key |
| `CLERK_AUTHORIZED_PARTIES` | prod | no | none | Comma-separated dashboard origins accepted in the token's `azp` claim. | your dashboard URL(s) |
| `CLERK_WEBHOOK_SECRET` | no | yes | none | Signing secret (`whsec_...`) of `POST /webhooks/clerk`. Without it the endpoint answers 503 and users are provisioned on their first request. | Clerk dashboard > Webhooks |

### AI access: authenticated MCP server

Optional; everything is off unless `MCP_ENABLED=true`. The server lives **inside the api** (`/mcp`, Streamable HTTP,
stateless): AI clients sign in with OAuth through Clerk and act with the user's own role. It is a different thing from
the public read-only `mcp` service (next section) and shares no variable with it: **do not confuse** `MCP_ENABLED`,
`MCP_RESOURCE_URL` and `MCP_REQUEST_TIMEOUT_MS` (api) with `MCP_ALLOWED_HOSTS`, `MCP_RATE_LIMIT_PER_MINUTE`, ... (the
`mcp` service). Each company must also opt in (owner switch in the dashboard, `tenants.ai_access_enabled`, default off).
Setup: [`deploy.md`](deploy.md#enable-ai-access-optional); incidents: [`operations.md`](operations.md#513-ai-access-mcp-clients-cannot-connect-or-misbehave).

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `MCP_ENABLED` | no | no | `false` | `true`/`false`. Global kill switch: while not `true`, `/mcp` and `/.well-known/oauth-protected-resource/mcp` answer **404** whatever the companies chose. | decision |
| `MCP_RESOURCE_URL` | if `MCP_ENABLED=true` | no | none | The exact public URL clients enter: `https://api.<PLATFORM_DOMAIN>/mcp` (https in production, path exactly `/mcp`, no query). It is the `aud` every token must carry and the `Host` every request must be addressed to (421 otherwise). Must be the same string you add in the Clerk Dashboard. | your DNS |
| `CLERK_PUBLISHABLE_KEY` | if `MCP_ENABLED=true` | no (public) | compose: `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Publishable key (`pk_test_...`/`pk_live_...`) of the **same Clerk instance** as `CLERK_SECRET_KEY`: tells clients where Clerk's OAuth server is. | Clerk dashboard > API keys |
| `MCP_REQUEST_TIMEOUT_MS` | no | no | `30000` | Longest a single MCP request may run before it is answered with 504 (1000-120000). The production Caddyfile waits up to 150 s for the api on these routes, so keep this value below that. | tuning |

Interplay with `TRUST_PROXY_HOPS` (`API_TRUST_PROXY_HOPS` in compose): the api's per-IP ceiling in front of
authentication (600 requests/minute) and the `Host` check use what Express derives from the proxy headers. Caddy passes
`Host` untouched and sends **one** `X-Forwarded-For` value (the client's address: the TCP peer on the default DNS-only path, which ignores any `X-Forwarded-For`, `X-Real-IP` or `Forwarded` the client sent; with the optional Cloudflare proxy, Cloudflare's `CF-Connecting-IP`, honoured only when the connection comes from a Cloudflare range); with `TRUST_PROXY_HOPS=1` (Caddy)
the ceiling is per real client; `2` is the documented value with the Cloudflare proxy (Cloudflare + Caddy; `Caddyfile.cloudflare` sends a single value, so `1` gives the same address there); with `0` every client shares Caddy's address and one busy client could exhaust the
ceiling for all of them. A hop count **larger** than the real chain lets a caller forge the address through
`X-Forwarded-For`. Set the number of proxies you really have, as for the rest of the api.

### Public URLs, domains and edge

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `PUBLIC_API_URL` | recommended | no | none | Public base URL of the api; used for the webhook URLs shown to tenants (Pagar.me, Evolution). | your DNS (`https://api.<domain>`) |
| `PLATFORM_DOMAIN` | for public stores | no | none | Domain stores live under in path mode (`<domain>/<slug>`); stores have no `<slug>.<domain>` subdomain, and the api treats every other name under it as "not found" (resolve) and refuses it (CORS, custom domains). Also drives per-store CORS. Must equal the storefront's. | you |
| `VERCEL_API_TOKEN` | if `VERCEL_PROJECT_ID` | **yes** | none | Vercel access token the api uses to add, verify and remove tenants' domains on the storefront project (sent as a bearer token; never logged or returned). Set with the project id or not at all; production without them answers `422` when a tenant adds a domain; outside production a development adapter is used. | Vercel > Account Settings > Tokens (scope: the production team) |
| `VERCEL_PROJECT_ID` | if `VERCEL_API_TOKEN` | no | none | The **storefront** project's id (`prj_...`) or name. | Vercel > project > Settings > General |
| `VERCEL_TEAM_ID` | no (needs the two above) | no | none | Team that owns the project (`team_...`), sent as `teamId`. Needed for a team project. | Vercel > Team Settings > General |
| `FRONTEND_TRUST_TOKEN` | no | **yes** | none | Min 32 chars. Shared secret of the storefront's server: with `X-Frontend-Token` (+ `X-Client-Ip`) on `/v1/public/*` the rate limits count the buyer instead of Vercel's shared egress address. The **same value** goes into the storefront Vercel project, server-side only. Empty = the headers are ignored. | `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| `FRONTEND_RATE_LIMIT_PER_MINUTE` | no | no | `6000` (100-1000000) | Ceiling of the one shared bucket used by a valid `X-Frontend-Token` **without** `X-Client-Ip` (the storefront's server calls that carry no buyer address: host resolution, catalog reads). Token + address = the buyer's own bucket; no valid token = per-IP 120/min. | tuning ([operations 5.17](operations.md#517-rate-limit-429-storms-from-shared-ips)) |

Removed (the api no longer reads them; delete them from every `.env`): `DOMAIN_CNAME_TARGET`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID`, `INTERNAL_API_TOKEN` (and the Caddy `ask` endpoint they served).

### E-mail

`EMAIL_FROM` is required as soon as any provider has credentials; providers are tried in `EMAIL_PROVIDERS` order
(default `brevo,mailjet,resend,sendpulse,smtp`) and those without credentials are skipped. `EMAIL_FROM` must be an
authorized sender at every provider you enable.

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `EMAIL_FROM` | if any provider | no | none | Sender address of invitations, order confirmations and alerts. | a domain you verified (SPF/DKIM) |
| `EMAIL_FROM_NAME` | no | no | `Ponteguai` | Sender display name. | you |
| `SUPPORT_EMAIL` | no | no | none | Support address shown in e-mails. | you |
| `APP_URL` | if `STRIPE_SECRET_KEY`; for e-mail links | no | none | Dashboard base URL: invitation/alert links and Stripe return URLs. Must equal the dashboard's `NEXT_PUBLIC_APP_URL`. | your dashboard URL |
| `EMAIL_PROVIDERS` | no | no | `brevo,mailjet,resend,sendpulse,smtp` | Failover order. | you |
| `BREVO_SMTP_HOST` | no | no | provider default | Override of the Brevo SMTP host. | Brevo |
| `BREVO_SMTP_PORT` | no | no | provider default | Override of the Brevo SMTP port. | Brevo |
| `BREVO_SMTP_USER` | no | no | none | Brevo SMTP login. | Brevo > SMTP & API |
| `BREVO_SMTP_PASS` | no | yes | none | Brevo SMTP key. | Brevo > SMTP & API |
| `MAILJET_SMTP_HOST` | no | no | provider default | Override of the Mailjet SMTP host. | Mailjet |
| `MAILJET_SMTP_PORT` | no | no | provider default | Override of the Mailjet SMTP port. | Mailjet |
| `MAILJET_API_KEY` | no | yes | none | Mailjet API key (SMTP user). | Mailjet > API keys |
| `MAILJET_SECRET_KEY` | no | yes | none | Mailjet secret key (SMTP password). | Mailjet > API keys |
| `RESEND_API_KEY` | no | yes | none | Resend API key (used as the SMTP password). | Resend > API keys |
| `SENDPULSE_SMTP_HOST` | no | no | provider default | Override of the SendPulse SMTP host. | SendPulse |
| `SENDPULSE_SMTP_PORT` | no | no | provider default | Override of the SendPulse SMTP port. | SendPulse |
| `SENDPULSE_SMTP_USER` | no | no | none | SendPulse SMTP login. | SendPulse > SMTP |
| `SENDPULSE_SMTP_PASS` | no | yes | none | SendPulse SMTP password. | SendPulse > SMTP |
| `SMTP_HOST` | no | no | none | Generic SMTP server (last resort in the chain). | your provider |
| `SMTP_PORT` | no | no | `587` | Generic SMTP port (TLS implied on 465 unless `SMTP_SECURE` is set). | your provider |
| `SMTP_USER` | no | no | none | Generic SMTP login. | your provider |
| `SMTP_PASS` | no | yes | none | Generic SMTP password. | your provider |
| `SMTP_SECURE` | no | no | none | `true`/`false`: force or forbid implicit TLS. | your provider |

### WhatsApp and AI

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `EVOLUTION_API_URL` | if `EVOLUTION_API_KEY` | no | none | Evolution API base URL. Set with the key or not at all; without it channels cannot be created. | your Evolution deployment (`http://evolution:8080` in compose) |
| `EVOLUTION_API_KEY` | if `EVOLUTION_API_URL` | yes | none | Evolution global API key (its `AUTHENTICATION_API_KEY`), or, with `EVOLUTION_INSTANCE_PREFIX`, the gatekeeper project key. | you generate it; Evolution reads the same value (a project key: `add-project` on the gatekeeper) |
| `EVOLUTION_INSTANCE_PREFIX` | no | no | none | Set when Evolution is shared behind a gatekeeper (e.g. `ponteguai-`): channels are created, connected and deleted through `<url>/gatekeeper` with the project key, instance names start with the prefix, and each instance's own token (returned at creation) is stored encrypted and used to read its state and send messages. Needs the URL and key. | the prefix registered for the project on the gatekeeper |
| `LLM_API_KEY` | no | yes | none | OpenAI-compatible key, by default a **Vercel AI Gateway** API key. Used only by the WhatsApp agents. Without it conversations are stored but not answered. | Vercel dashboard > AI Gateway (or the provider, when `LLM_API_URL` points elsewhere) |
| `LLM_API_URL` | no | no | `https://ai-gateway.vercel.sh/v1` | OpenAI-compatible base URL. Another provider directly, e.g. Gemini: `https://generativelanguage.googleapis.com/v1beta/openai`. | provider docs |
| `LLM_MODEL` | no | no | `openai/gpt-4o-mini` | Model of the WhatsApp agents. On the Gateway ids are `provider/model` (a bare name fails the boot); with another endpoint use its own names (Gemini: `gemini-2.5-flash`). | provider docs |
| `AI_DEBOUNCE_MS` | no | no | `1500` | How long an agent waits for follow-up messages before answering (0-30000). | tuning |
| `MCP_HEALTH_URL` | no | no | `http://mcp:3100/health` | Where the admin platform health page (`GET /v1/admin/health`) checks the public MCP server and reads its version (at most every 30 s); `off` skips the check. | you |

### Billing (Stripe)

Leave `STRIPE_SECRET_KEY` empty to run without plans or limits (no limits are enforced and every tenant behaves as on an unlimited
plan). When it is set, `STRIPE_WEBHOOK_SECRET` and `APP_URL` are required.

**The plans are not environment variables.** Price, fee, limits (stores, members, WhatsApp numbers, AI agents and AI replies per month) and trial days live in the database (tables `billing_plans` and
`billing_plan_prices`) and are managed by the platform admin through the API
(`/v1/admin/billing/plans`; the dashboard has no screen for it yet). The launch values are in
[deploy](deploy.md#launch-plans-prices-fees-and-limits). `BILLING_PLANS` and `BILLING_TRIAL_DAYS` no longer exist: the api logs one warning at boot if they are
still set and ignores them. To carry an existing `BILLING_PLANS` value over, run the one-off import
([deploy](deploy.md#plans-the-first-deploy)).

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `STRIPE_SECRET_KEY` | no | yes | none | Stripe API key (`sk_test_...`/`sk_live_...`, or a restricted key). With it the api can also create each plan's Stripe product and monthly BRL price itself. | Stripe > Developers > API keys |
| `STRIPE_WEBHOOK_SECRET` | if `STRIPE_SECRET_KEY` | yes | none | Signing secret (`whsec_...`) of the endpoint `https://<api>/webhooks/stripe`. | Stripe > Developers > Webhooks (or `stripe listen` locally) |

### Shared state (hardening phase, in the api's code)

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `REDIS_URL` | prod with more than one replica | yes (may carry a password) | none (compose sets `redis://redis:6379`) | Shared rate-limit counters so every replica enforces the same limits (`rediss://` = TLS). Without it limits are per process (production warns). When Redis is down, read endpoints fail open and checkout and payment links fail closed (503). | the `redis` service, or a managed Redis (**Upstash**: `rediss://default:<password>@<name>.upstash.io:6379`; it bills per command and every rate-limited request is one command, so set a budget; use the region closest to the VPS because each command has a 500 ms timeout) |
| `REDIS_KEY_PREFIX` | no | no | `ponteguai:` | Key prefix (letters, digits, `: _ -`, max 40). | n/a |
| `REDIS_CONNECT_TIMEOUT_MS` | no | no | `2000` | Redis connect timeout (100-30000). | tuning |
| `REDIS_COMMAND_TIMEOUT_MS` | no | no | `500` | Redis command timeout (50-10000). | tuning |

The former `KEK_PROVIDER`, `AWS_KMS_KEY_ID`, `AWS_KMS_PREVIOUS_KEY_IDS`, `AWS_REGION` and `ALLOW_LOCAL_KEK` no longer exist; if still set, the api reports them as deprecated at boot and ignores them.

### Durable AI queue (hardening phase, in the api's code)

The queue is the Postgres table `ai_jobs`; a worker starts with the api process.

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `AI_WORKER_CONCURRENCY` | no | no | `2` | Parallel AI turns per api process (0-32). `0` = no worker in this process (use it to run API-only replicas next to worker replicas). Size by the LLM provider's rate limit. | tuning |
| `AI_WORKER_POLL_MS` | no | no | `1000` | How often an idle worker looks for due jobs (100-60000). | tuning |
| `AI_JOB_MAX_ATTEMPTS` | no | no | `5` | Attempts before a job becomes `dead` and staff are alerted (1-20). | tuning |
| `AI_JOB_LOCK_TIMEOUT_MS` | no | no | `300000` | A `running` job whose lock is older than this is considered abandoned (a crashed worker) and can be claimed again (10000-3600000). | tuning |
| `AI_JOB_BACKOFF_BASE_MS` | no | no | `5000` | Base delay of the retry backoff (100-600000). | tuning |
| `AI_JOB_BACKOFF_MAX_MS` | no | no | `600000` | Upper bound of the retry delay (1000-3600000). | tuning |

### Observability and lifecycle (hardening phase, in the api's code)

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `LOG_LEVEL` | no | no | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. | tuning |
| `SENTRY_DSN` | no | no (not a credential, but keep it out of public repos) | none | Error tracking; unset = off. The release it reports (and the `version` in the logs and the MCP server info) is the `version` of the api's `package.json`: there is no `APP_VERSION` / `GIT_SHA` variable (a warning is logged if one is still set). | Sentry > Project settings |
| `SENTRY_ENVIRONMENT` | no | no | none | Environment tag (`production`, `staging`). | you |
| `SENTRY_SAMPLE_RATE` | no | no | `1` | Fraction of errors sent (0-1). | tuning |
| `SENTRY_TRACES_SAMPLE_RATE` | no | no | `0` | Fraction of transactions traced (0-1). | tuning, mind the quota |
| `HEALTH_CHECK_TIMEOUT_MS` | no | no | `2000` | Timeout of each dependency check behind `GET /health/ready` (100-30000). | tuning |
| `SHUTDOWN_TIMEOUT_MS` | no | no | `15000` | Grace period to drain on SIGTERM before exiting (1000-120000). Keep the orchestrator's kill timeout above it (Docker's default is 10 s: set `stop_grace_period` higher than this value). | tuning |

### Platform alerts (health monitor)

E-mail alerts the api sends by itself; the sender and providers are the ones in [E-mail](#e-mail). What each alert means and what to do: [docs/monitoring.md](monitoring.md).

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `PLATFORM_ALERT_EMAILS` | no (set it in production) | no (personal data: keep it out of public repos) | empty | Comma separated recipients of the platform alerts: AI job queue backed up, AI jobs `dead`, an integration that keeps failing, MCP server unreachable (an invalid address aborts the boot). Empty = those alerts are not sent. **Does not affect** the e-mail to a store's owners and admins when its WhatsApp channel disconnects. `scripts/check-env.ps1` warns when it is empty in production. | you |
| `HEALTH_MONITOR_INTERVAL_SECONDS` | no | no | `300` | How often the monitor checks the queue, the integrations and the MCP server (30-3600). A problem is announced once it shows in two consecutive checks. | tuning |
| `ALERT_QUEUE_BACKLOG_SECONDS` | no | no | `300` | How long a due AI job may wait before the queue counts as backed up (60-3600). | tuning |
| `ALERT_REMINDER_HOURS` | no | no | `6` | A problem that lasts is e-mailed again after this many hours (1-168); a recovery e-mail is sent when it ends. | tuning |
| `PAYMENT_REMINDERS_ENABLED` | no | no | `true` | `false` stops the WhatsApp payment reminders to buyers of unpaid orders in this api process (stores also opt in with a setting; needs Evolution). | tuning |
| `PAYMENT_REMINDER_INTERVAL_SECONDS` | no | no | `600` | How often the api looks for due payment reminders (60-3600). | tuning |

### Uploads and admin OpenAPI (product-gaps phase)

Present in the api's `env.ts` and `.env.example`. The browser uploads **directly to Supabase Storage** with a signed URL, so
Caddy's body cap on `api.` does not apply to uploads; the bucket's own limits (set by `storage:setup`) are what is enforced.

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `STORAGE_PROVIDER` | no | no | `supabase` when `SUPABASE_URL` and the key are set, else `none` | `none` (upload endpoint answers 503), `local` (writes to `STORAGE_LOCAL_DIR`, refused in production) or `supabase`. | decision |
| `SUPABASE_URL` | if `supabase` | no | none | Project URL used for Storage (`https://<ref>.supabase.co`). | Supabase > Settings > API |
| `SUPABASE_SERVICE_ROLE_KEY` | if `supabase` | **yes** | none | Min 20 chars. Server-side only, never in a browser or `NEXT_PUBLIC_*` variable: it bypasses Storage policies and, with the Data API enabled, RLS. | Supabase > Settings > API |
| `STORAGE_BUCKET` | no | no | `ponteguai-public` | Bucket that holds uploads (lowercase letters, digits, `. _ -`). Created by `storage:setup` as **public**, with the size limit and the image MIME allowlist. | Supabase > Storage |
| `STORAGE_LOCAL_DIR` | no | no | `.uploads` | Directory for `STORAGE_PROVIDER=local` (development only). | n/a |
| `UPLOAD_MAX_BYTES` | no | no | `5242880` (5 MB) | Upload size cap (10 KB - 25 MB); also written to the bucket's `file_size_limit` by `storage:setup`. | tuning |
| `UPLOADS_PER_STORE_PER_MINUTE` | no | no | `30` | Upload tickets each store may request per minute (1-1000). | tuning |
| `ENABLE_ADMIN_OPENAPI` | no | no | `true` outside production, `false` in production | `true`/`false`: serve `GET /v1/openapi.json`, the OpenAPI of the dashboard API. Leave off in production unless protected. | decision |

### Carriers, platform admin and audit log (product-gaps phase)

**There is no variable for the platform admin.** A user is a platform admin if and only if their Clerk `publicMetadata.role` is exactly
`"admin"` (never `unsafeMetadata`, which the user can edit); the api checks it through Clerk's Backend API on every `/v1/admin/*` request
(cached 30 s; Clerk unreachable = `503`, fail closed). `PLATFORM_ADMIN_USER_IDS` was removed: the api logs one warning at boot if it is
still set and ignores it. Steps and runbooks: [deploy](deploy.md#5-clerk-production) and [operations 5.10](operations.md#510-platform-admin-access-control-and-rotation).

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `CARRIER_WEBHOOK_SECRETS` | only when a carrier gateway is registered | **yes** | none (`{}`) | One JSON line `{"<carrier code>": {"<name>": "<secret, 8+ chars>"}}`: what each gateway's `parseWebhook` reads to verify `POST /webhooks/carriers/<code>`. The catalog ships manual-first: no gateway is registered by default, so the endpoint answers 404 until one is. An invalid JSON aborts the boot. | the carrier's console |
| `CARRIER_SYNC_INTERVAL_MS` | no | no | `300000` | How often pollable carriers are polled (0 = never, max 86400000). Only matters once such a gateway is registered. | tuning |
| `CARRIER_SYNC_BATCH_SIZE` | no | no | `50` | Shipments polled per interval (1-500). | tuning |
| `AUDIT_RETENTION_DAYS` | no | no | `730` | Default period of `audit-purge` (30-3650 days). Nothing in the api deletes audit entries; the purge is a scheduled job run with the **owner** role. | legal/product decision |

## dashboard

`ponteguai-dashboard` (Next.js 16), container port 3000. **Production: a Vercel project (`app.ponteguai.com.br`): set these as the project's environment variables.** `NEXT_PUBLIC_*` are inlined at **build time** (on Vercel: redeploy after changing one; with the `selfhost-frontends` profile compose passes them as build args).

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `API_URL` | yes (runtime) | no | `http://localhost:3001` | API base URL; server-side only. **Vercel: `https://api.ponteguai.com.br`** (no internal network); compose profile: `http://api:3001`. | topology |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | yes (build) | no | none | Clerk publishable key; also yields the Clerk host for the CSP. | Clerk dashboard > API keys |
| `CLERK_SECRET_KEY` | yes (runtime) | yes | none | Clerk secret key (the image builds with a dummy one; the real one is never baked in). | Clerk dashboard > API keys |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL` | no | no | `/sign-in` | Sign-in route. | n/a |
| `NEXT_PUBLIC_CLERK_SIGN_UP_URL` | no | no | `/sign-up` | Sign-up route. | n/a |
| `NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL` | no | no | `/` | Post sign-in redirect. | n/a |
| `NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL` | no | no | `/` | Post sign-up redirect. | n/a |
| `NEXT_PUBLIC_APP_URL` | recommended (build) | no | request origin | Public dashboard URL (metadata, invite links). Must equal the api's `APP_URL`. | your DNS |
| `NEXT_PUBLIC_STOREFRONT_URL` | recommended (build) | no | none | Storefront base: a store's address is `<this URL>/<slug>` (path mode; stores have no platform subdomain), also used for tracking links and design previews. | your DNS |
| `NEXT_PUBLIC_STOREFRONT_ORDER_PATH` | no | no | `/pedido/{token}` | Path template of the order page. | n/a |
| `NEXT_PUBLIC_STORAGE_ORIGIN` | no (build) | no | none (compose: `SUPABASE_URL`) | Origin the **browser** uploads images to (Supabase: `https://<ref>.supabase.co`); added to the CSP `connect-src`/`img-src`. Without it, in production, only manual image URLs work. | Supabase project URL |
| `STORE_MCP_URL` | no (runtime, server-side) | no | `https://mcp.<storefront host without www.>` (derived from `NEXT_PUBLIC_STOREFRONT_URL`) | Public base address of the MCP server (no path, e.g. `https://mcp.ponteguai.com.br`). It feeds the **Copiar prompt** card on the store's appearance tab (`<URL>/stores/<slug>/mcp`): the owner pastes the prompt into their AI tool, which builds a custom frontend. For localhost or an IP storefront there is no derived address and the prompt names only the store slug. A Vercel variable only: compose does not pass it. | your DNS (the `mcp.` host) |
| `NEXT_PUBLIC_SENTRY_DSN` | no (build) | no (not a credential, but keep it out of public repos) | none | Error tracking (Sentry project `dashboard`): one DSN for the server, the edge and the browser; unset = off. Also derives the CSP `connect-src` origin. Build time: redeploy after changing it. Only unexpected errors are reported (not 4xx), with personal data scrubbed. | Sentry > project `dashboard` > Client Keys |
| `NEXT_PUBLIC_SENTRY_ENVIRONMENT` | no (build) | no | `NODE_ENV` | Environment tag of the events (server and browser, build time). Set `production`. | you |
| `NEXT_PUBLIC_SENTRY_RELEASE` | no | no | `package.json` version | Set by `next.config.ts` itself (server and browser report the same release); do not set it. | build |
| `SENTRY_TRACES_SAMPLE_RATE` | no | no | `0` | Fraction of server transactions traced (0-1), read at run time. The browser sends no performance data. | tuning, mind the quota |
| `SENTRY_AUTH_TOKEN` | no (build only) | **yes** | none | Uploads source maps while building; mark it Sensitive on Vercel. Without it the build does not touch Sentry. | Sentry > Settings > Auth Tokens |

## storefront

`ponteguai-storefront` (Next.js 16), container port 3000 (3002 with `pnpm dev`/`start`). **Production: the Vercel project that also holds every tenant domain** (`VERCEL_PROJECT_ID` of the api points at it); set these as its environment variables (Production, and Preview if previews should work). The same project serves the public documentation at the root of `ponteguai.com.br` (it used to be the separate `ponteguai-docs` project, which no longer exists); the `Documentation only` variables below are read at build time, are not secret and are not read by compose (the Docker fallback takes them as build args).
| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `API_URL` | yes (runtime) | no | `http://localhost:3001` | API base URL for SSR and the proxy. **Vercel: `https://api.ponteguai.com.br`**; compose profile: `http://api:3001`. | topology |
| `NEXT_PUBLIC_API_URL` | yes (**build**) | no | `http://localhost:3001` | Public API URL called from the buyer's browser; also the CSP `connect-src`. The deployment/image only works for this origin. | your DNS (`https://api.<domain>`) |
| `NEXT_PUBLIC_API_BASE_URL` | no (build) | no | `NEXT_PUBLIC_API_URL` | Documentation only: overrides the API URL shown in the interactive API reference. | your DNS |
| `NEXT_PUBLIC_MCP_BASE_URL` | no (build) | no | `https://mcp.example.com` | Documentation only: public MCP URL shown in the MCP guides. | your DNS (`https://mcp.<domain>`) |
| `NEXT_PUBLIC_SITE_URL` | no (build) | no | `https://<PLATFORM_DOMAIN>` if set at build time, else `http://localhost:3002` | Documentation only: canonical URLs and sitemap. | your public address |
| `NEXT_PUBLIC_SECURITY_CONTACT_URL` | no (build) | no | empty | Documentation only: reporting channel on the Security page. | your security contact |
| `PLATFORM_DOMAIN` | prod (runtime) | no | empty (development) | Platform domain. **Must equal the api's.** | you |
| `DEV_STORE_SLUG` | no | no | none | Development only: pins one store to localhost. | n/a |
| `IMAGE_OPTIMIZE_HOSTS` | no (build) | no | none | Hostnames served through `next/image` optimization (your CDN). On Vercel optimized images are billed. | your CDN |
| `DASHBOARD_ORIGINS` | recommended (runtime) | no | none | Dashboard origins allowed to embed `?preview=` iframes (`frame-ancestors`). `https://app.<domain>`. | your dashboard URL |
| `FRONTEND_TRUST_TOKEN` | recommended (runtime, **server only**) | **yes** | none | Same value as the api's `FRONTEND_TRUST_TOKEN` (32+ chars). The storefront's server sends it as `X-Frontend-Token` (and the buyer's address as `X-Client-Ip` on per-buyer calls) so the api's rate limits do not see Vercel's shared egress address. Never `NEXT_PUBLIC_`; mark it Sensitive on Vercel. | shared with the api |
| `TRUST_FORWARDED_FOR` | no (self-hosting only) | no | unset | `true` when a proxy in front **overwrites** `X-Forwarded-For`; ignored on Vercel. Compose sets it for the `selfhost-frontends` profile (Caddy hands over one value). | topology |
| `NEXT_PUBLIC_SENTRY_DSN` | no (build) | no (not a credential, but keep it out of public repos) | none | Error tracking (Sentry project `storefront`): one DSN for the server, the edge and the browser; unset = off. Also derives the CSP `connect-src` origin. Build time: redeploy after changing it. Only unexpected errors are reported (not 4xx); order tokens, the trust token, cookies and bodies are scrubbed. | Sentry > project `storefront` > Client Keys |
| `NEXT_PUBLIC_SENTRY_ENVIRONMENT` | no (build) | no | `NODE_ENV` | Environment tag of the events (server and browser, build time). Set `production`. | you |
| `NEXT_PUBLIC_SENTRY_RELEASE` | no | no | `package.json` version | Set by `next.config.ts` itself (server and browser report the same release); do not set it. | build |
| `SENTRY_TRACES_SAMPLE_RATE` | no | no | `0` | Fraction of server transactions traced (0-1), read at run time. The browser sends no performance data. | tuning, mind the quota |
| `SENTRY_AUTH_TOKEN` | no (build only) | **yes** | none | Uploads source maps while building; mark it Sensitive on Vercel. Without it the build does not touch Sentry. | Sentry > Settings > Auth Tokens |

## mcp

`ponteguai-mcp`, the **public, read-only** server for building storefronts (HTTP mode, `node dist/main.js --http`) on port
3100. The image sets `HOST=0.0.0.0` and `PORT=3100`. The authenticated server that manages a company with AI clients is
part of the api: see [AI access](#ai-access-authenticated-mcp-server).

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `STOREFRONT_API_URL` | yes | no | none | The api's **public** URL as a browser sees it: it is also written into the code the AI generates, and the server fetches it too. | your DNS |
| `STORE_SLUG` | no | no | none | Default store for tools called without one (stdio setups). | store owner |
| `PORT` | no | no | `3100` | HTTP listen port. | image |
| `HOST` | no | no | `127.0.0.1` | Bind address; `0.0.0.0` inside the container. | image |
| `MCP_ALLOWED_HOSTS` | prod | no | loopback names when `HOST` is loopback, otherwise no Host check | Accepted `Host` values (DNS-rebinding protection). Set to `mcp.<domain>`. | your DNS |
| `MCP_ALLOWED_ORIGINS` | no | no | empty | Browser origins allowed to call it (MCP clients are not browsers). | you |
| `MCP_RATE_LIMIT_PER_MINUTE` | no | no | `120` | Per-IP in-memory limit (1-100000). | tuning |
| `TRUST_PROXY_HOPS` | prod | no | `0` | Proxies in front of it, to read the client IP from `X-Forwarded-For`. | topology (compose sets `1`) |
| `SENTRY_DSN` | no | no (not a credential, but keep it out of public repos) | none | Error tracking (Sentry project `mcp`); unset = off. Compose passes `MCP_SENTRY_DSN` here. Only unexpected errors are reported, with bodies, headers and tool data never attached. | Sentry > project `mcp` > Client Keys |
| `SENTRY_ENVIRONMENT` | no | no | `NODE_ENV`, else `production` | Environment tag (shared with the api in compose). | you |
| `SENTRY_SAMPLE_RATE` | no | no | `1` | Fraction of errors sent (0-1). | tuning |
| `SENTRY_TRACES_SAMPLE_RATE` | no | no | `0` | Fraction of transactions traced (0-1). | tuning, mind the quota |

## evolution

Evolution API v2 container (compose profile `whatsapp`); these are **Evolution's own** variables, not read by the
Ponteguai code. Names checked against Evolution's published `.env.example`; the image tag is pinned in the compose file.

| Variable | Required | Secret | Default | Purpose | Where to obtain |
|---|---|---|---|---|---|
| `AUTHENTICATION_API_KEY` | yes | yes | none | Global API key; must equal the api's `EVOLUTION_API_KEY`. | you |
| `SERVER_URL` | yes | no | none | Evolution's own URL (`http://evolution:8080`). | compose |
| `DATABASE_PROVIDER` | yes | no | `postgresql` | Database engine. | compose |
| `DATABASE_CONNECTION_URI` | yes | yes | none | Evolution's own Postgres (`evolution-postgres`); not the platform database. | compose + `EVOLUTION_DB_PASSWORD` |
| `DATABASE_SAVE_DATA_INSTANCE` | yes | no | `true` | Persist instances (otherwise every restart loses the WhatsApp sessions). | compose |
| `CACHE_REDIS_ENABLED` | yes | no | `true` | Use Redis for the session cache. | compose |
| `CACHE_REDIS_URI` | yes | yes | none | `redis://redis:6379/6` (database 6 of the shared Redis). | compose |
| `CACHE_REDIS_PREFIX_KEY` | no | no | `evolution` | Key prefix, so it never collides with the api's keys. | compose |

## Secrets inventory

Everything marked secret above, plus where it can leak and a suggested rotation. Cadences are recommendations for a
small team, not requirements of the code; rotate immediately on any suspicion of exposure.

| Secret | Held by | Blast radius if leaked | Suggested rotation | How to rotate |
|---|---|---|---|---|
| `MASTER_KEY` (+ `MASTER_KEY_ID`) | api | Decrypts every tenant's Pagar.me secret key and webhook secret (needs the DB too); forges design preview tokens | no routine rotation: it is the only key, so changing it without a migration makes every stored secret unreadable | Not rotated by a procedure today (there is no second key to rewrap to). On suspected exposure: rotate the gateway keys and webhook secrets at their providers and have tenants save them again under the new key. Keep a backup of the current value apart from the database |
| `DATABASE_URL` password (`platform_app`) | api | Full tenant data through the app role (RLS still applies per session) | 6 months | `alter role platform_app password ...`, update the secret, restart the api |
| `DATABASE_MIGRATION_URL` (owner role) | migrate job, `audit-purge` job, CI only | Schema ownership; the only role that may delete audit entries (a trigger refuses everyone else, and the purge flag is switched on by the job itself) | 6 months; keep it out of the runtime environment (the `api` service does not receive it, only `migrate`, `audit-purge` and `tools`) | Same as above |
| `CLERK_SECRET_KEY` | api (VPS), dashboard (Vercel) | Read/modify Clerk users | on staff change; yearly | Clerk > API keys > roll; update the VPS `.env` and the Vercel project, redeploy both |
| `CLERK_WEBHOOK_SECRET` | api | Forge user sync events | yearly | Clerk > Webhooks > rotate signing secret |
| MCP OAuth tokens (issued by Clerk to AI clients; not an env var) | the user's AI client (Claude, Cursor, VS Code), Clerk | Act as that user in the companies that enabled AI access, within the user's role and the tool list (no refunds, billing, team, domains or credentials); audience-bound to `MCP_RESOURCE_URL`, so useless against any other API | short-lived access tokens, refresh tokens rotated by Clerk (grace period 30 s); the user can disconnect the client, an owner can switch AI access off per company, `MCP_ENABLED=false` stops everything | Disconnect in the AI client; revoke the session in Clerk > Users; remove the member (effective on the next call); see `operations.md` 5.13 |
| `STRIPE_SECRET_KEY` | api | Charge/refund platform customers | on staff change; prefer a restricted key | Stripe > API keys > roll (the old key has an expiry window) |
| `STRIPE_WEBHOOK_SECRET` | api | Forge billing events (the api re-reads state from Stripe, which limits the damage) | yearly | Stripe > Webhooks > roll secret |
| `VERCEL_API_TOKEN` | api (VPS) | Add/remove hostnames on the storefront project and read **every project of the team** (token scope is the team) | at its expiry (set one), yearly at most; on staff change | Vercel > Account Settings > Tokens: create the new one, swap it in `compose/.env`, `docker compose up -d api`, run the doctor, delete the old one ([operations 5.14](operations.md#514-vercel-api-errors-429-expired-or-rejected-token)) |
| `FRONTEND_TRUST_TOKEN` | api (VPS), storefront (Vercel project, server only) | Whoever holds it chooses the client IP the api rate-limits (and can spend the storefront's shared bucket) | yearly; on staff change; on suspicion | Same new value on both sides, api first then redeploy the storefront ([operations 5.18](operations.md#518-rotating-frontend_trust_token)) |
| Let's Encrypt account and certificate keys (`caddy_data` volume, not an env var) | VPS | Impersonate `api.`/`mcp.` to anyone (the certificates are publicly trusted) | Caddy renews the certificates by itself (about 30 days before expiry, *Caddy's default*); nothing to rotate by hand | Rebuild: restore the volume from backup, or let Caddy issue again (watch the [rate limits](deploy.md#lets-encrypt-prerequisites)); on a suspected key leak delete the volume's certificates and restart Caddy |
| Cloudflare Origin CA key (`caddy/origin/origin.key`, not an env var; **proxy variant only**) | VPS | Impersonate `api.`/`mcp.` towards Cloudflare only (nobody else trusts the certificate), and only to someone who can also reach the origin | before the certificate expires (no notification is sent) | Create a new certificate in Cloudflare, replace both files, `docker compose restart caddy` |
| `LLM_API_KEY` | api | Spend on the model account (every prompt, including customers' messages, passes through the Vercel AI Gateway) | 6 months; set a **budget** on the key in the Vercel AI Gateway | Vercel dashboard > AI Gateway |
| `EVOLUTION_API_KEY` | api, evolution | Control every WhatsApp instance | yearly | Change both sides together; instances keep their own webhook secrets |
| `SENTRY_AUTH_TOKEN` for `scripts/sentry-alert-rules.mjs` (an operator's token, **not** the one the Vercel build uses; not an env var of any service) | your machine or Doppler, only while running the script | Read and write the organization's alerts (`alerts:read`, `alerts:write`, plus `member:read` for `--notify-email`) | create it for the run, delete it afterwards (or yearly) | Sentry > Settings > Auth Tokens: create a new one, delete the old one ([docs/monitoring.md](monitoring.md#create-the-alerts)) |
| E-mail provider credentials (`BREVO_SMTP_PASS`, `MAILJET_SECRET_KEY`, `RESEND_API_KEY`, `SENDPULSE_SMTP_PASS`, `SMTP_PASS`) | api | Send mail as the platform | yearly | Provider console; keep the failover order in mind while rotating |
| `SUPABASE_SERVICE_ROLE_KEY` | api (and the `storage-*` jobs) | Full access to Storage, and with the Data API enabled **to every table, bypassing RLS** (the migrations revoke `anon`/`authenticated` but not `service_role`): disable the Data API in the project | yearly; on staff change | Supabase > Settings > API > roll; update the secret, restart the api |
| `CARRIER_WEBHOOK_SECRETS` | api | Forge tracking events for the shipments of one carrier (they only move shipments forward and e-mail buyers) | yearly, when a carrier is integrated | Carrier console + env, restart the api |
| Clerk `publicMetadata.role = "admin"` (a Clerk user attribute, not an env var) | Clerk instance | Anyone who can edit users in the Clerk Dashboard can create platform admins, who can suspend tenants and read cross-tenant audit data and edit the subscription plans: it is access control | review the Dashboard seats on every staff change, at least quarterly; list admins with a Clerk user search on the role | Remove the role in Clerk Dashboard > Users > Public metadata; access ends within 30 s (cache); see the admin access runbook in `operations.md` |
| Tenants' Pagar.me secret keys | database (encrypted) | Charge/refund that tenant's account | owned by the tenant | Tenant updates it in the dashboard (write-only field) |
| Per-store Pagar.me webhook password, Evolution per-channel webhook secret, order tokens | database (hashed) | Forge that store/channel's webhooks | on demand | Regenerated by the api when the tenant asks |

Where secrets live: a password manager for humans, `.env` with mode `600` on the VPS (see `deploy.md`), Vercel project environment variables
(marked Sensitive) for the frontends. Never in images, build args (except the public
`NEXT_PUBLIC_*`), CI logs or this repository.
