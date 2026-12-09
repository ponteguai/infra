# Architecture

Based on the READMEs and source of the four product repositories. The **hardening phase** (AWS KMS key wrapping, Redis
shared rate limits, a Postgres AI job queue, health/readiness, metrics, Sentry, structured logging) is now in the api's code
and is described as such; it has not been exercised here against live services. Uploads and the admin OpenAPI
(product-gaps phase) are in the api's `env.ts` but not yet in its `.env.example` or README, so they are only listed in the
[env matrix](env-matrix.md).

**Hosting layout (ADRs 29, 30 and 31).** The two frontends (storefront, which also serves the public documentation site at the root of the apex, and dashboard) run on **Vercel**; only the **api and the public MCP server** run on a **VPS in São Paulo** (Docker Compose + Caddy);
**Supabase** (São Paulo) holds Postgres and Storage; **Cloudflare** keeps the authoritative DNS and inbound Email Routing. All records are **DNS only**: `api.` and `mcp.` point straight at the VPS and Caddy gets Let's Encrypt certificates; the Cloudflare proxy in front of them is an optional, later hardening step ([ADR 31](#adr-31-api-edge-dns-only--lets-encrypt-first-cloudflare-proxy-optional-later)). Tenants' custom domains are attached to the storefront's Vercel project
through Vercel's domains API. Cloudflare for SaaS and Caddy's on-demand TLS are gone. Runbook: [deploy](deploy.md).

## 1. Context

```mermaid
flowchart LR
  owner["Tenant staff<br/>(owner, admin, operator, support)"]
  buyer["Buyer<br/>(anonymous)"]
  wa["Buyer on WhatsApp"]
  ai["AI assistant user<br/>(Claude, Cursor, VS Code)"]

  subgraph platform["Ponteguai platform"]
    core["dashboard + storefront + api + mcp"]
  end

  clerk["Clerk<br/>(authentication)"]
  stripe["Stripe<br/>(platform billing)"]
  pagarme["Pagar.me<br/>(tenant's own account)"]
  evo["Evolution API<br/>(WhatsApp gateway)"]
  llm["Vercel AI Gateway<br/>(OpenAI-compatible: OpenAI, Gemini, ...)"]
  mail["SMTP providers<br/>(Brevo, Mailjet, Resend, SendPulse, generic)"]
  vercel["Vercel<br/>(frontends hosting, domains API,<br/>certificates for tenant domains)"]
  cf["Cloudflare<br/>(authoritative DNS, DNS only,<br/>inbound e-mail routing)"]
  supa["Supabase / Postgres"]
  kms["AWS KMS<br/>(key wrapping, optional)"]
  owner --> core
  buyer --> core
  wa --> evo --> core
  ai --> core
  ai -->|"OAuth sign-in and consent"| clerk
  core --> clerk
  core --> stripe
  core --> pagarme
  core --> evo
  core --> llm
  core --> mail
  core --> vercel
  core --> cf
  core --> supa
  core --> kms
```

Ponteguai never holds funds: buyers pay the **tenant's own Pagar.me account**. The platform earns a Stripe subscription
plus a percentage of each tenant's revenue, added to the renewal invoice.

## 2. Containers

```mermaid
flowchart TB
  subgraph internet["Internet"]
    b1["Browsers"]
    mcpc["Public MCP clients<br/>(AI building a storefront)"]
    aic["AI clients with a signed-in user<br/>(Claude, Cursor, VS Code)"]
    prov["Provider webhooks<br/>(Clerk, Stripe, Pagar.me, Evolution)"]
    clerk["Clerk<br/>(OAuth server + token verification)"]
  end

  subgraph cfz["Cloudflare"]
    cfdns["Authoritative DNS<br/>(every record DNS only: no proxy)"]
  end

  subgraph vercel["Vercel (gru1)"]
    dash["dashboard (Next 16)<br/>app."]
    sf["storefront (Next 16)<br/>apex, www., every tenant domain;<br/>public docs at the apex root"]
  end

  subgraph host["VPS Sao Paulo (compose), 80/443 open"]
    caddy["Caddy :80/:443<br/>fixed hostnames, Let's Encrypt,<br/>client IP = TCP peer"]
    api["api (NestJS)<br/>:3001<br/>includes the authenticated MCP at /mcp"]
    mcp["mcp (public, read-only)<br/>:3100"]
    redis[("redis<br/>(only with a 2nd api instance)")]
    evo["evolution<br/>(profile whatsapp)"]
  end

  vapi["Vercel REST API<br/>(project domains)"]
  db[("Postgres / Supabase Sao Paulo<br/>RLS, role platform_app")]
  st[("Supabase Storage<br/>(images, public bucket)")]

  b1 -->|"DNS lookup"| cfdns
  b1 --> dash
  b1 --> sf
  mcpc --> caddy
  aic -->|"https://api.DOMAIN/mcp<br/>Bearer token"| caddy
  aic -. "OAuth consent (browser)" .-> clerk
  prov --> caddy
  caddy -->|"api.DOMAIN (incl. /mcp, unmodified)"| api
  caddy -->|"mcp.DOMAIN"| mcp
  api -->|"verify OAuth token"| clerk
  dash -->|"server-side, Bearer + x-tenant-id"| caddy
  sf -->|"SSR + resolve<br/>X-Frontend-Token + X-Client-Ip"| caddy
  b1 -->|"quote / checkout / tracking<br/>(CORS, per-IP limits)"| caddy
  mcp -->|"public API only"| api
  api -->|"add / verify / remove domains<br/>(VERCEL_API_TOKEN)"| vapi
  api --> db
  api -. "only with REDIS_URL" .-> redis
  b1 -->|"signed PUT of images"| st
  api -->|"signed upload URLs, sweep"| st
  api <--> evo
```

| Container | Repo | Runs on | Role | State |
|---|---|---|---|---|
| `api` | `ponteguai-api` | VPS | All business logic, RLS enforcement, webhooks, e-mail, AI agents, billing, the **authenticated MCP server** (`/mcp`, OAuth through Clerk) and the Vercel domains client | stateless (per-process rate limiter unless Redis is configured) |
| `dashboard` | `ponteguai-dashboard` | Vercel (`app.`) | Staff UI (pt-BR). Server-only API client and Server Actions; the Clerk token never reaches the browser | stateless |
| `storefront` | `ponteguai-storefront` | Vercel (apex, `www.`, tenant domains) | One deployment serves every store; resolves the store from the path (`<PLATFORM_DOMAIN>/<slug>`) or, on a custom domain, from the `Host` header; sends the trusted-frontend headers. It also serves the **public documentation site** (developer guides, "Manual do lojista", public API reference) at the root of the platform host: the proxy lets `/`, `/docs`, `/manual`, `/reference`, `/openapi` through on that host only, and those names are reserved store slugs | stateless (per-instance host-resolution cache, 30 s / 10 s) |
| `mcp` | `ponteguai-mcp` | VPS | **Public**, read-only tools over the public API for AI assistants that build storefronts; no DB, no credentials, no user login (not the AI-access server, which lives in the `api`: [3.9](#39-ai-access-authenticated-mcp)) | stateless |
| `caddy` | this repo | VPS | TLS termination (public Let's Encrypt certificates, issued and renewed by Caddy), routing of `api.` and `mcp.`, one trustworthy `X-Forwarded-For` (the TCP peer) for the upstreams. Optional variant behind the Cloudflare proxy: Origin CA certificate, Cloudflare ranges trusted | `caddy_data` volume (ACME account and certificates) |
| Postgres, Storage | Supabase | Supabase (São Paulo) | Single source of truth | the only durable state besides Evolution |
| `evolution` | upstream image | VPS (profile) | WhatsApp sessions (Baileys) or Cloud API bridge | its own Postgres + volume |

The dashboard and storefront also exist as Docker images that run on the VPS under the compose profile `selfhost-frontends` (local full stack and Vercel-outage fallback, [deploy](deploy.md#fallback-the-frontends-on-the-vps)).

Browsers call the API directly for buyer actions (quote, checkout, tracking, payment link) because its rate limits are
per client IP. The storefront's **server-side** calls come from Vercel's shared egress addresses, so it identifies the buyer with a shared secret and an
`X-Client-Ip` header ([3.10](#310-buyer-request-path-vercel-to-the-api-with-trusted-headers)). On the VPS the api sees the client directly through Caddy (`TRUST_PROXY_HOPS=1`; `2` only with the optional Cloudflare proxy, [caddy/README](../caddy/README.md#real-client-ip)).

## 3. Request flows

### 3.1 Storefront checkout with the tenant's Pagar.me key

```mermaid
sequenceDiagram
  autonumber
  actor B as Buyer
  participant SF as storefront
  participant API as api
  participant DB as Postgres (RLS)
  participant PG as Pagar.me
  B->>SF: GET {domain}/{slug} (path mode) or the custom domain (host decides the store)
  SF->>API: GET /v1/public/resolve?host=...  (cached 60 s, any other name under the platform domain is "not found")
  SF-->>B: SSR catalog (theme, products)
  B->>API: POST /v1/public/stores/:slug/checkout (Idempotency-Key, CORS)
  API->>DB: tx scope = tenant: server-side prices, customer, order pending_payment (is_test = the credentials' mode, see ADR 32)
  API->>DB: read payment_credentials (ciphertext)
  Note over API: vault.decrypt(secret, AAD = tenantId:purpose)<br/>KEK = MASTER_KEY (local) or AWS KMS
  API->>PG: POST /core/v5/paymentlinks (Basic sk_...)
  PG-->>API: link id + url
  API-->>B: order token (shown once, stored hashed) + checkoutUrl
  B->>PG: pays (card / Pix / boleto)
  PG->>API: POST /webhooks/pagarme/:storeId (Basic auth, per-store credentials)
  API->>PG: GET /orders/{id} with the tenant key (never trust the payload)
  API->>DB: status, store and amount must match, then order = paid
  API-->>B: e-mail confirmation (SMTP failover), /pedido/{token} shows the status
```

If the tenant has no credentials or Pagar.me fails, the order is still created and the response carries
`paymentIssue` (`not_available` or `gateway_error`); the buyer is sent to the tracking page. When the stored key is a sandbox key
(`mode = test`, derived from the `sk_test_` prefix when the key was saved) the order is flagged `is_test` at creation: the public
profile has `testMode`, the checkout answer and the tracking page `isTest`, and buyer e-mails are prefixed `[TESTE] ` ([ADR 32](#adr-32-test-mode-is-derived-from-the-key-and-snapshotted-on-the-order)).

### 3.2 Stripe billing renewal with the fee line

```mermaid
sequenceDiagram
  autonumber
  participant ST as Stripe
  participant API as api
  participant DB as Postgres
  ST->>API: invoice.created (draft, billing_reason = subscription_cycle)
  API->>API: verify signature (STRIPE_WEBHOOK_SECRET)
  API->>DB: find tenant by customer id, record event id (dedupe), lock subscription row
  API->>ST: GET subscription (state is always re-read)
  API->>DB: revenue = sum(orders.total_cents) of live orders (is_test = false) paid in the window, minus cancelled/refunded
  API->>ST: POST invoiceitems {invoice, amount = revenue x feeBps} (idempotency key fee:{invoice id})
  API->>DB: insert billing_fee_periods (key = invoice id)
  API-->>ST: 200 (Stripe waits for it before finalizing)
  ST->>ST: finalize and charge: subscription line + fee line
  ST->>API: invoice.paid -> ledger row marked paid
  Note over ST,API: On cancellation: customer.subscription.deleted -> API issues a standalone<br/>settlement invoice for the remaining window (ledger key final:{subscription id})
```

If the invoice is already finalized, nothing is recorded and the window is included in the next renewal. A failing
webhook endpoint therefore delays or loses the fee line for that cycle: it is part of billing, monitor it
([operations](operations.md)).

### 3.3 WhatsApp inbound, AI turn, reply

```mermaid
sequenceDiagram
  autonumber
  actor C as Customer (WhatsApp)
  participant EV as Evolution API
  participant API as api
  participant Q as AI job queue
  participant LLM as LLM endpoint
  C->>EV: message
  EV->>API: POST /webhooks/evolution/:channelId (Bearer per-channel secret)
  API->>API: secret compared against its hash, groups / own messages / reactions ignored
  API->>API: store message (dedupe by provider message id), upsert conversation
  API->>Q: enqueue or postpone the conversation's job (debounce AI_DEBOUNCE_MS)
  Q->>API: a worker runs the turn (no DB transaction is held while the model works)
  API->>LLM: platform rules + tenant prompt + history + tools bound to tenant/store/contact
  LLM-->>API: text and/or tool calls (search_catalog, quote_cart, create_order, ...)
  API->>EV: POST /message/sendText/{instance}
  EV->>C: reply
```

Limits: 30 agent replies per conversation per hour, then the conversation is handed to a person.

**Queue.** The original queue was in memory, so a restart lost pending turns. The hardening phase replaces it with a
durable queue in Postgres (migration `0013_ai_jobs`, present in the api's code at the time of writing): the inbound
message and its job are written in the same transaction, repeated messages push `run_after` forward on the conversation's
single queued job, workers claim jobs with `FOR UPDATE SKIP LOCKED` (a pattern that works behind the transaction pooler),
failed jobs retry with backoff up to `max_attempts` and then become `dead` with a staff alert. Confirm the final
behavior in the api's README once merged.

### 3.4 Custom domain onboarding

```mermaid
sequenceDiagram
  autonumber
  actor T as Tenant
  participant DASH as dashboard (Vercel)
  participant API as api (VPS)
  participant VAPI as Vercel REST API
  participant DNS as Tenant DNS
  participant VP as Vercel project (storefront)
  actor V as Visitor
  T->>DASH: Store > Domains > add shop.example.org
  DASH->>API: POST /v1/stores/:id/domains
  API->>VAPI: add project domain, read recommended records and domain config
  VAPI-->>API: verified? misconfigured? challenge? recommended CNAME / A
  API-->>DASH: 201 status pending + dnsInstructions [{type, host, value, purpose}]
  DASH-->>T: table of DNS records to create (CNAME for a subdomain, A for an apex, TXT if the name is held by another Vercel account)
  T->>DNS: creates the records
  loop until active (tenant presses Verify, DNS can take minutes to hours)
    T->>DASH: Verify
    DASH->>API: POST /v1/stores/:id/domains/:id/verify
    API->>VAPI: verify ownership (TXT) if challenged, re-read configuration
    VAPI-->>API: configured and verified, or still pending
    API-->>DASH: status pending or active, statusReason, refreshed dnsInstructions
  end
  Note over VAPI,VP: once DNS resolves to Vercel, Vercel issues and renews the certificate
  V->>VP: https://shop.example.org (Vercel terminates TLS, Host preserved)
  VP->>API: GET /v1/public/resolve (store by Host, active domains only)
  API-->>VP: store
  VP-->>V: the store
```

Only **active** domains (Vercel verified it **and** reports it not misconfigured) of **active** stores resolve a store, pass CORS and show up as the store's `customDomain`; a `pending` domain (DNS not set, or ownership
challenge open) serves nothing from the platform. `failed` means Vercel refused the name (invalid, or held by another project of our account). The platform domain and every name under it are refused as custom domains, and there is no wildcard record or certificate.
**Removing** a domain detaches it from the Vercel project **first** and keeps the row if Vercel cannot be reached, so a hostname never lingers on Vercel for another tenant to inherit. Vercel limits domain additions per team
(100/hour, 50 verifications/hour): a `429` from Vercel reaches the tenant as `429 rate_limited` with `Retry-After`. Runbooks: [operations 5.3](operations.md#53-custom-domain-stuck-pending-or-failed),
[5.14](operations.md#514-vercel-api-errors-429-expired-or-rejected-token), [5.15](operations.md#515-a-tenants-domain-is-held-by-another-vercel-account). The previous design (Cloudflare for SaaS or Caddy on-demand TLS with an `ask` endpoint) is replaced: [ADR 30](#adr-30-custom-domains-via-vercel-replaces-cloudflare-for-saas-and-caddy-on-demand-tls).

### 3.5 Refunds

The platform refunds **through Pagar.me with the tenant's own key**: it never moves money itself. Only `owner` and `admin` hold
`orders:refund`. The order row is locked while the refund is validated, the gateway is called **outside** any lock, and the
outcome plus the order and payment update are one transaction.

```mermaid
sequenceDiagram
  autonumber
  actor S as Staff (owner or admin)
  participant API as api
  participant DB as Postgres (RLS)
  participant PG as Pagar.me
  actor B as Buyer
  S->>API: POST /v1/orders/{id}/refunds (Idempotency-Key, amount optional, reason)
  API->>DB: lock order, check paid and remaining amount, insert refund pending (amount reserved), audit requested
  alt card
    API->>PG: DELETE /charges/{charge} amount (tenant key, outside the lock)
    PG-->>API: canceled, canceled_amount (synchronous)
    API->>DB: refund succeeded, order refunded_cents, payment partially_refunded or refunded, audit succeeded
    API-->>B: e-mail refund_succeeded (once, notification ledger)
  else Pix or another method answers pending_refund
    PG-->>API: pending_refund
    API-->>S: refund stays pending
    PG->>API: POST /webhooks/pagarme/{storeId} charge.refunded or charge.partial_canceled (Basic auth)
    API->>PG: GET /orders/{id} (never trust the payload)
    API->>DB: align refunds with the absolute canceled total, oldest pending first
    API-->>B: e-mail refund_succeeded
  else boleto or paid outside the gateway
    API-->>S: 422 refund_not_supported, refund the buyer at the bank
    S->>API: same endpoint with manual true (no gateway call)
  end
```

A refund made directly in the Pagar.me dashboard is reconciled by the webhook as an `external` refund. A refund stuck `pending` (event never
arrived) is resolved by platform staff: `GET /v1/admin/refunds?status=pending` (`resolvable` after 15 minutes) and
`POST /v1/admin/refunds/{id}/resolve` with `succeeded` or `failed` and a note. The call is audited and idempotent but **does not consult the
gateway**, so staff verify in the tenant's Pagar.me first; if money later shows for a refund resolved `failed`, the webhook records an `external`
refund. The revenue-fee base is
`total - refunded` of **live** (`is_test = false`) orders paid in the window; a refund **after** a renewal invoice is **not** clawed back.

### 3.6 Audit trail

```mermaid
flowchart LR
  req["Dashboard API request, provider webhook,<br/>or platform admin action"] --> ctx["Request context: request id, IP, user agent, actor<br/>(user, platform_admin, system, webhook)"]
  ctx --> uc["Use case inside TenantTransactionRunner"]
  uc --> change["State change"]
  uc --> audit["AuditLogger.record (same transaction)"]
  change --> commit["COMMIT: change and audit entry exist together"]
  audit --> commit
  commit --> log[("audit_logs<br/>append-only")]
  purge["audit-purge job<br/>(owner role, dry run by default)"] -->|"only exit: retention"| log
```

The entry exists **if and only if** the change committed. `audit_logs` is append-only for every role (the runtime role has only `SELECT`
and `INSERT`, RLS has select and insert policies, and a trigger refuses `UPDATE`, `DELETE` and `TRUNCATE`); the single exit is the
retention job run with the owner role. Only allowlisted, non-sensitive fields are recorded, as **field-level before/after** values in
`changes` (sensitive fields appear by name only, in `redactedFields`; never secrets, message bodies or customer
contact data). A drift test fails when a state-changing route is neither mapped to an action nor explicitly exempt. Tenant owners and
admins read their trail (`GET /v1/audit-logs`, CSV export, itself audited); platform staff read it across tenants.

### 3.7 Platform admin and tenant suspension

```mermaid
sequenceDiagram
  autonumber
  actor A as Platform staff (Clerk user in the allowlist)
  participant API as api (/v1/admin)
  participant DB as Postgres
  participant SF as storefront
  actor B as Buyer
  A->>API: POST /v1/admin/tenants/{id}/suspend (reason required, no x-tenant-id)
  API->>API: allowlist check (PLATFORM_ADMIN_USER_IDS), per-IP limit, otherwise 404 or 403
  API->>DB: system scope: tenants.status = suspended, audit admin.tenant.suspended (platform_admin)
  B->>SF: store, order page or custom domain
  SF->>API: resolve host or slug
  API-->>SF: not found (resolution joins the tenant status)
  SF-->>B: 404
  Note over API,DB: Tenant staff get 403 tenant_suspended with details.reason (the text the admin wrote, shown to the tenant) except GET /billing. Checkout is blocked, the AI worker skips the jobs, buyer e-mails are skipped. Stripe billing is unchanged
  A->>API: POST /v1/admin/tenants/{id}/unsuspend (reason)
```

There is **no impersonation**: admin routes never accept an `x-tenant-id`, never return a tenant's customers or orders, and a specific
tenant read is audited in that tenant's own trail (`admin.tenant.viewed`). The admin screens are planned **inside the dashboard** under
`/admin`; the api enforces the allowlist, so hiding a menu is not security. At database level the runtime role may update only the four
suspension columns, a trigger refuses to change them outside the system scope, and admin reads use narrow system-scope `SELECT` policies.

### 3.8 Carrier seam (manual first)

```mermaid
flowchart LR
  op["Operator: carrier, tracking code, estimate, notes"] --> ship["Shipment and timeline<br/>(shipment_events)"]
  cat["Carrier catalog (static): code format, tracking link template"] --> ship
  wh["POST /webhooks/carriers/{carrier}<br/>(only when a gateway is registered)"] --> rec["RecordCarrierEvents"]
  poll["CarrierTrackingSync<br/>(optional, tenant credentials in the vault)"] --> rec
  rec -->|"dedupe by shipment + externalId, status only moves forward"| ship
  ship --> mail["Buyer e-mail shipped, delivered, problem<br/>(once per shipment and event)"]
```

Today every status is typed by hand and the catalog only validates codes and derives tracking links. A real integration is a
`CarrierGateway` adapter (`parseWebhook` verifying the signature over the raw body, and/or `fetchTrackingEvents`) registered in the api;
until one is, the carrier webhook answers 404.

### 3.9 AI access (authenticated MCP)

AI clients (Claude, Cursor, VS Code) manage a company's shop through an MCP server **inside the api** at `https://api.<domain>/mcp` (Streamable HTTP, stateless: a
fresh MCP server and transport per request). The user signs in **from the AI client** with OAuth through Clerk and acts with **their own role**. Off unless the platform
sets `MCP_ENABLED=true` **and** the company's owner enabled AI access (`tenants.ai_access_enabled`, default off). 27 tools; none refunds, bills, edits members, domains or
credentials, uploads, or deletes. The public read-only `mcp` container is a different thing.

```mermaid
sequenceDiagram
  autonumber
  actor U as User (company member)
  participant C as AI client (Claude, Cursor, VS Code)
  participant E as Caddy (api host, /mcp route)
  participant A as api (McpController, McpToolService)
  participant K as Clerk (OAuth server)
  participant D as Postgres
  C->>E: POST /mcp (no token)
  E->>A: same path, original Host, no compression or buffering
  A-->>C: 401 WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp", scope="profile"
  C->>A: GET /.well-known/oauth-protected-resource/mcp
  A-->>C: resource = MCP_RESOURCE_URL, authorization_servers = [Clerk Frontend API]
  C->>K: discover, register the client, authorize (resource = MCP_RESOURCE_URL)
  U->>K: sign in and consent in the browser
  K-->>C: access token (aud = MCP_RESOURCE_URL, scope profile) and refresh token
  C->>E: POST /mcp tools/call + Authorization: Bearer token
  E->>A: unmodified
  A->>A: Host must be MCP_RESOURCE_URL's (else 421), per-IP ceiling
  A->>K: verify the OAuth token (audience = MCP_RESOURCE_URL, scope profile)
  K-->>A: valid token, user id, client id (unreachable: 503 server_error, no challenge)
  A->>D: local user, then the user's CURRENT memberships (never token claims)
  A->>A: company, rate limit, suspended?, AI access on?, role has the permission?
  A->>D: the dashboard's use case inside TenantTransactionRunner.run(tenantId) (RLS, validation, limits, audit actor_type mcp)
  D-->>A: result
  A-->>C: text + structuredContent (untrusted: true on buyer-written text), or an isError code
```

Trust boundaries specific to this flow:

| Boundary | Control |
|---|---|
| AI client and model to api | The model is **not trusted**: it is a client that can be steered by text it reads. The only credential is the bearer token (no cookies, no credentialed CORS); the token carries identity, never a company or a role |
| Token to api | Verified by `@clerk/backend` behind the `McpTokenVerifier` port with `audience = MCP_RESOURCE_URL` (Clerk's "Include Audience"), scope `profile`; a token for another API or a dashboard session token is refused; the token is never forwarded or returned; no environment switch disables authentication |
| Host | `Host` must be the one in `MCP_RESOURCE_URL` (421 otherwise, DNS-rebinding guard); Caddy preserves it; `TRUST_PROXY_HOPS` must match the real chain |
| Company and role | Resolved from the database on **every call** (several companies: `tenant_required`; foreign id: `tenant_not_found`); the dashboard's role matrix; `ai_access:manage` is owner-only and not reachable from MCP |
| Company opt-in | `ai_access_enabled` checked per call (off: only `whoami`/`list_tenants` work); suspended company: `tenant_suspended`; `MCP_ENABLED=false`: 404 everywhere |
| Data | Same use cases, `TenantTransactionRunner` scopes and RLS as the dashboard, so validation, plan limits, buyer e-mails and the audit trail apply unchanged; presenters are allow-lists (no tenant ids, credentials, tokens, payment links) |
| Buyer-written text | Returned with `untrusted: true` and a notice; control characters stripped and strings capped; tool descriptions tell the model to treat it as data; destructive tools carry `destructiveHint` so clients ask the user |
| Abuse | Per user+company limits (reads 120/min, writes 30/min, writes fail closed without Redis), per-IP ceiling (600/min), 60,000-character answer cap, request timeout (`MCP_REQUEST_TIMEOUT_MS`), 256 kB body |
| Audit and privacy | Every change audited as `actor_type = mcp` (`actor_label` = masked e-mail `via <client id>`, tool in the summary); logs and metrics carry tool, company, user, client and outcome, never arguments or buyer text. What a tool returns goes to the AI vendor the user chose ([operations 5.13](operations.md#513-ai-access-mcp-clients-cannot-connect-or-misbehave)) |

### 3.10 Buyer request path (Vercel to the api, with trusted headers)

```mermaid
sequenceDiagram
  autonumber
  actor B as Buyer (browser)
  participant DNS as Tenant DNS / Cloudflare DNS
  participant VE as Vercel edge + storefront (gru1)
  participant CD as Caddy (VPS)
  participant API as api
  B->>DNS: shop.example.org (CNAME or A to Vercel, DNS only)
  B->>VE: GET / (TLS terminated by Vercel, certificate issued by Vercel)
  VE->>VE: resolve store from Host (per serverless instance cache: 30 s found, 10 s unknown)
  VE->>CD: GET api.ponteguai.com.br/v1/public/resolve (DNS only, Let's Encrypt certificate)<br/>X-Frontend-Token (every server call) + X-Client-Ip (per-buyer dynamic calls only)
  CD->>API: X-Forwarded-For = one address (the Vercel egress, the TCP peer), TRUST_PROXY_HOPS=1
  API->>API: token matches FRONTEND_TRUST_TOKEN: with a valid X-Client-Ip the rate-limit key is the buyer, without it a generous shared bucket
  API-->>VE: store data (Cache-Control s-maxage 30 s, no shared cache in front of the api by default)
  VE-->>B: HTML
  B->>CD: browser calls (quote, checkout, tracking) with Origin: https://shop.example.org
  CD->>API: X-Forwarded-For = the buyer (the TCP peer, a forged header is dropped), CORS allows the origin because the domain is active
  API-->>B: JSON
```

Two kinds of calls reach the api, with two ways of knowing the buyer:

| Call | Where it leaves from | How the api learns the buyer's IP |
|---|---|---|
| Storefront server (SSR, resolve, public reads) | Vercel's shared egress addresses | `X-Frontend-Token` (must equal `FRONTEND_TRUST_TOKEN`, compared in constant time), honoured **only on `/v1/public/*`**. Token + a valid `X-Client-Ip` (per-buyer dynamic calls): the buyer's own bucket. Token without `X-Client-Ip` (host resolution and other calls with no buyer): one separate, generous shared bucket (`FRONTEND_RATE_LIMIT_PER_MINUTE`, default 6000). No valid token: the connection's address (the shared Vercel address, 120/min) |
| Buyer's browser (quote, checkout, payment link, order tracking) | The buyer | The TCP peer seen by Caddy, handed over as one `X-Forwarded-For` value (with the optional Cloudflare proxy: `CF-Connecting-IP`, resolved by Caddy against Cloudflare's ranges) |

The headers are server-to-server: the browser cannot send them (they are not in the CORS allow-list), and the token must never be a `NEXT_PUBLIC_` variable. Host resolution is cached **per serverless instance** only (Next's data cache is not available inside the storefront's `proxy.ts`): 30 s for a found host, 10 s for an unknown one.
The api answers `/v1/public/resolve` with `s-maxage`, but with DNS-only records there is no shared cache in front of the api, so the answer is not shared at the edge; with the optional Cloudflare proxy on, a Cache Rule can add one ([deploy](deploy.md#optional-cloudflare-cache-rule-for-resolve), and Cloudflare does not cache JSON by default). A wrong or missing token on either side is silent and falls back to the shared address,
so a misconfiguration shows up as `429`s for many buyers at once ([operations 5.17](operations.md#517-rate-limit-429-storms-from-shared-ips)). Third-party storefronts that call the api server-side from a shared host have no such token and should call from the browser (the developer docs' storefront guide says so).

## 4. Multi-tenancy and row-level security

- Tenants and memberships live in the platform database (not Clerk Organizations). Roles: `owner`, `admin`,
  `operator`, `support`; the role is read from the database on every request.
- Every tenant table has `tenant_id`, `ENABLE` + `FORCE ROW LEVEL SECURITY` and a policy `tenant_id = app_current_tenant()`,
  where `app_current_tenant()` reads `current_setting('app.tenant_id', true)` and is **null (no rows) when unset**: it fails closed.
- `TenantTransactionRunner.run(tenantId, ...)` opens a transaction and executes
  `set_config('app.tenant_id', $1, true)` (transaction-local) together with `app.user_id` and `app.system`. Code outside a
  scope cannot query: `TenantDatabase.tx` throws.
- A few flows legitimately cross tenants (listing one's own tenants, identity sync, resolving a store by host/slug,
  webhooks, order tokens). They use `runAsUser` / `runAsSystem` and **explicit narrow policies**
  (`*_system_read`, `users_select`, `memberships_own_select`, ...), never `BYPASSRLS`.
- Child tables use composite `(tenant_id, id)` foreign keys, so a row can never reference another tenant's parent.
- Two database roles: the **owner** (`platform_owner`) runs migrations and owns the tables; the **runtime**
  `platform_app` is `NOSUPERUSER NOBYPASSRLS` with DML only. Migrations revoke `anon`/`authenticated` on Supabase because
  the API is the only entry point.
- A test fails when a table with `tenant_id` lacks RLS, so a forgotten policy cannot ship.

```mermaid
flowchart LR
  req["HTTP request<br/>Bearer + x-tenant-id"] --> guard["Auth guards<br/>(JWT, membership, role from DB)"]
  guard --> uc["Use case"]
  uc --> runner["TenantTransactionRunner.run(tenantId)"]
  runner --> tx["BEGIN; set_config app.tenant_id (local)"]
  tx --> rls["Queries filtered by RLS policies"]
  rls --> commit["COMMIT (settings vanish)"]
```

## 5. Encryption model

- Tenants' gateway secret keys are encrypted with **envelope encryption**: a random 32-byte data key per secret encrypts
  the value with AES-256-GCM; a **KEK** wraps the data key. Format `v1.<kekId>.<wrappedDataKey>.<iv|tag|ciphertext>`.
- **AAD** `"<tenantId>:<purpose>"` is bound to both layers, so a ciphertext copied to another tenant or field fails to
  decrypt.
- `KeyEncryptionKey` is a port with two adapters selected by `KEK_PROVIDER`: `local` (`LocalKeyEncryptionKey` reads
  `MASTER_KEY`, 32 bytes base64, named by `MASTER_KEY_ID`) and `aws-kms` (`AWS_KMS_KEY_ID`, `AWS_REGION`; the tenant and
  purpose travel as the KMS encryption context). Several KEKs can coexist (`AWS_KMS_PREVIOUS_KEY_IDS` keeps former keys
  decrypting), and `kek:rewrap` (`node dist/cli/kek-rewrap.js` in the runtime image) re-encrypts stored secrets after a change. In production the api refuses to boot on
  `local` unless `ALLOW_LOCAL_KEK=true`. With KMS the host never holds the key and every unwrap is an auditable KMS
  call, so **KMS unavailability stops reads of payment credentials** (playbook in [operations](operations.md)).
  The KMS adapter was present in the api's code when this was written; it has not been exercised here against a live KMS.
- `MASTER_KEY` stays required with KMS: it signs design preview tokens (HMAC, 30 minutes, bound to a store) and decrypts
  secrets written before the move until they are re-wrapped.
- Never stored in clear: Pagar.me webhook passwords, Evolution per-channel secrets and order tokens are stored as
  **hashes**. The Pagar.me secret key is write-only in the dashboard.
- In transit: Visitor to Vercel (certificates issued by Vercel), visitor to Caddy on `api.`/`mcp.` (Let's Encrypt certificates; with the optional Cloudflare proxy: visitor to Cloudflare, Cloudflare to Caddy with an Origin CA certificate, SSL mode Full strict), Caddy to the api inside the Docker network; Supabase requires TLS to Postgres.

## 6. Trust boundaries and data classification

```mermaid
flowchart LR
  subgraph untrusted["Untrusted"]
    br["Browsers, buyers"]
    wh["Provider webhooks"]
    cat["Catalog text written by tenants<br/>(returned to LLMs: treated as data)"]
    url["Reference URLs for AI design (SSRF)"]
    aic["AI clients and their models<br/>(steerable by buyer text; bearer token only)"]
  end
  subgraph edge["Edge"]
    cfx["Vercel edge (frontends, tenant domains)"]
    tls["Caddy (VPS edge):<br/>TLS (Let's Encrypt), host routing, blocks /metrics,<br/>real client IP"]
  end
  subgraph app["VPS (compose network)"]
    svc["api, mcp"]
  end
  subgraph data["Data"]
    pg[("Postgres: RLS, platform_app<br/>audit_logs append-only")]
    kms["KEK: MASTER_KEY or AWS KMS"]
    st[("Supabase Storage<br/>public image bucket")]
  end
  subgraph staff["Platform staff (allowlist)"]
    adm["/v1/admin: aggregates, suspension,<br/>no impersonation"]
  end
  br --> tls
  br --> cfx
  cfx -->|"server-side + trusted headers"| tls
  wh --> tls
  aic -->|"/mcp, OAuth bearer"| tls
  tls --> svc
  svc --> pg
  svc --> kms
  svc -->|"service-role key, signed upload URLs"| st
  br -->|"signed PUT, direct to Supabase"| st
  adm --> tls
  svc -->|"https only, public IPs only, per-hop validation"| url
```

| Boundary | Control |
|---|---|
| Internet to edge | The API/MCP origin is **directly reachable** (DNS-only records; ports 80/443 open to the world, SSH restricted to your addresses) and presents a public Let's Encrypt certificate; nothing in front absorbs floods or filters requests, so per-IP limits in the api are the only throttle ([ADR 31](#adr-31-api-edge-dns-only--lets-encrypt-first-cloudflare-proxy-optional-later); the optional Cloudflare proxy adds WAF/DDoS absorption, a hidden origin IP and a firewall restricted to Cloudflare's ranges). `/metrics` not routed publicly, request body cap (8 MB for the design studio). The frontends are served by Vercel (certificates and DDoS mitigation are Vercel's) |
| Edge to api | Client IP = the TCP peer seen by Caddy, which ignores any client-supplied `X-Forwarded-For`/`X-Real-IP`/`Forwarded` and hands the api **one** `X-Forwarded-For` value (`TRUST_PROXY_HOPS=1`; with the optional proxy `CF-Connecting-IP`, trusted only when the connection comes from a Cloudflare range, `TRUST_PROXY_HOPS=2`); per-IP rate limits on `/v1/public/*` (and the 600/min ceiling on `/mcp`); `/mcp` and its metadata are routed unmodified with the original `Host` ([3.9](#39-ai-access-authenticated-mcp)) |
| Storefront (Vercel) to api | `X-Frontend-Token` = `FRONTEND_TRUST_TOKEN` (constant-time compare) lets the storefront's server name the buyer's IP in `X-Client-Ip` (per-buyer bucket) or, without an address, use a generous shared bucket (`FRONTEND_RATE_LIMIT_PER_MINUTE`); on `/v1/public/*` only; whoever holds the token chooses the IP that is counted, so it is a server secret (rotation: [operations 5.18](operations.md#518-rotating-frontend_trust_token)). Abusive traffic that reaches the shared bucket is stopped by a Vercel WAF rule ([deploy](deploy.md#abuse-protection-on-the-storefront-recommended)) |
| Api to Vercel | `VERCEL_API_TOKEN` (team-scoped) adds, verifies and removes domains of the storefront project; never logged or returned. Anyone with it can attach any hostname to the storefront project and read every project of the team: dedicated team, expiry, rotation |
| AI client to api (`/mcp`) | OAuth bearer token verified through Clerk with audience = `MCP_RESOURCE_URL`; opt-in per company plus a global kill switch; role and company read from the database per call; allow-listed tools without money movement; buyer text labelled untrusted; every change audited as `mcp` |
| Browser to api | Per-store CORS on `/v1/public/*`; no credentials ever involved; Bearer + `x-tenant-id` on tenant routes |
| Browser to storage | Signed upload URL (path fixed by the api, 2 h, no overwrite); type and size enforced by the **bucket** (MIME allowlist, size limit); dashboard CSP limits the origin; the service-role key never leaves the api |
| Provider webhooks | Clerk/Stripe: signature (svix / Stripe); Pagar.me: Basic auth per store **and** re-read of the order with the tenant's key (refund events included); Evolution: per-channel Bearer secret (hashed); carriers: per-carrier signature over the raw body (none registered by default) |
| Platform admin | `/v1/admin` answers 404 unless the Clerk user id is in `PLATFORM_ADMIN_USER_IDS`; no `x-tenant-id`, no impersonation, per-IP limit failing closed; every write audited as `platform_admin`, tenant reads audited in the tenant's trail; narrow system-scope policies, never `BYPASSRLS` |
| Audit log | Append-only for every role (grants, RLS and a trigger); written in the audited transaction; purge only by the owner-role job |
| LLM and tenant text | Tools are bound to one tenant/store/contact; model output for themes is structured data validated by a strict schema (no HTML/CSS); reference URLs go through an SSRF-hardened reader |
| App to database | Runtime role without BYPASSRLS; migrations and the audit purge use a different (owner) role |

| Data | Class | Where | Notes |
|---|---|---|---|
| Pagar.me secret keys | **Secret** | `payment_credentials`, envelope-encrypted | write-only |
| Webhook passwords/secrets, order tokens | **Secret** | hashed | shown once |
| Supabase service-role key | **Secret** (bypasses Storage policies, and RLS if the Data API is on) | api environment | server side only; never a Vercel variable |
| `VERCEL_API_TOKEN` | **Secret** (team-wide domain and project access) | api environment (VPS) | rotate on expiry and on any suspicion ([operations 5.14](operations.md#514-vercel-api-errors-429-expired-or-rejected-token)) |
| `FRONTEND_TRUST_TOKEN` | **Secret** (lets the holder pick the IP counted by rate limits) | api environment and the storefront Vercel project | server-side only; [operations 5.18](operations.md#518-rotating-frontend_trust_token) |
| Let's Encrypt account and certificate keys | **Secret** | `caddy_data` volume on the VPS | Caddy renews them; losing the volume means re-issuing (rate limits) |
| Cloudflare Origin CA private key (proxy variant only) | **Secret** | `caddy/origin/origin.key` on the VPS | only Cloudflare trusts the certificate; no expiry notification |
| Buyer name, e-mail, phone, shipping address | **Personal data (LGPD)** | `customers`, `orders` | see [operations](operations.md) |
| WhatsApp conversations | **Personal data, potentially sensitive free text** | `conversations`, `messages` | also processed by the LLM provider |
| Tenant users (Clerk id, e-mail) | Personal data | `users`, mirrored from Clerk | deleted on `user.deleted` |
| MCP OAuth access and refresh tokens | **Secret** (act as the user within role and tool limits) | The user's AI client and Clerk; the api verifies and discards them, never stores, logs or returns them | audience-bound to `MCP_RESOURCE_URL`; see the [secrets inventory](env-matrix.md#secrets-inventory) |
| Tool results (buyers' contact data, addresses, notes) | Personal data (LGPD) leaving the platform | Sent to the user's own AI client and the vendor behind it, only for companies with AI access on | not stored by Ponteguai; the vendor is the user's choice ([operations 5.13](operations.md#513-ai-access-mcp-clients-cannot-connect-or-misbehave)) |
| Audit entries (actor label, IP, user agent, request id, field-level before/after of allowlisted fields) | Personal data, security record | `audit_logs` | append-only, retention by `audit-purge` |
| Refunds, shipment timeline | Business and personal-adjacent data | `refunds`, `shipment_events` | |
| Revenue figures, fee ledger | Confidential business data | `orders`, `billing_fee_periods` | |
| Catalog, store profile, themes, uploaded images | Public once published | `products`, `store_products`, `stores`, public bucket | do not upload personal documents |
| Logs | Must not contain addresses, tokens or secrets | stdout | the e-mail sender logs failures without addresses |

## 7. Decisions (ADR style)

| # | Decision | Why | Consequences |
|---|---|---|---|
| 1 | **Bring your own Pagar.me keys**; the platform never touches sales money | Avoids acting as a payment institution, no custody or split settlement; tenants keep their existing merchant account | Every tenant must onboard credentials; refunds are issued through the api with the tenant's key (or recorded manually for boleto), and `charge.refunded`/`charge.partial_canceled` webhooks reconcile them (ADR 17); revenue for the fee is derived from live order data net of refunds (test-mode orders are excluded, ADR 32), and manually-marked-paid orders are self-reported |
| 2 | **Fee as a second line on the Stripe renewal invoice** | One charge per cycle, no second billing system | Depends on the webhook answering before Stripe finalizes the invoice; late cases roll to the next renewal; a settlement invoice at cancellation; BRL only |
| 3 | **PostgreSQL RLS** for multi-tenancy, application role without BYPASSRLS | Isolation enforced by the database, fail-closed | Every use case needs a scope; cross-tenant flows need explicit policies; connection poolers must preserve transactions (see the Supabase notes in [deploy](deploy.md)) |
| 4 | **Drizzle ORM** over Prisma | Thin SQL layer, plain SQL migrations, works with `pg` and Supabase pooling | Hand-written migrations (forward-only, applied by a small runner with an advisory lock) |
| 5 | **Hexagonal architecture** per module (domain, application with ports, infrastructure adapters) | External services (Pagar.me, Stripe, Evolution, Vercel, SMTP, LLM, KMS) are swappable and testable against fakes | More files; adapters were verified against fakes, not live accounts ([sandbox-validation](sandbox-validation.md)) |
| 6 | **Separate Next.js dashboard and storefront**, NestJS API | Different audiences, caching, security headers and scaling; the storefront serves many hosts | Two deployables plus the API; buyer calls go browser to API (CORS + per-IP limits) |
| 7 | **Separate public MCP server** with no DB and no credentials, read-only (`ponteguai-mcp`) | Small blast radius; can be hosted and scaled independently; AI tools that **build storefronts** only get the public contract | Cannot act for a user: managing a company is the separate authenticated server (ADR 23); needs `STOREFRONT_API_URL` to be the public API URL |
| 8 | **Structured, validated store themes** instead of AI-generated HTML/CSS | A model can never inject markup or scripts into a shared storefront | Limited to the token/preset vocabulary |
| 9 | ~~**Caddy on-demand TLS with an `ask` endpoint**, or Cloudflare for SaaS~~ **Superseded by ADR 30** | Was: automatic certificates for tenants' custom domains with a verification gate | Removed: no `ask` endpoint, no `INTERNAL_API_TOKEN`, no loopback hop, no `cdn.` record, no `DOMAIN_CNAME_TARGET`, no Cloudflare for SaaS |
| 10 | **Evolution API for WhatsApp** (Baileys or Cloud API) | Fast to launch, one instance per channel | Baileys is unofficial and can be banned by WhatsApp; Evolution needs its own Postgres and sessions volume |
| 11 | **Postgres-backed AI job queue** (hardening) | Durable turns without adding a broker; claim with `FOR UPDATE SKIP LOCKED` | Replaces the in-memory queue that lost turns on restart; one more table to monitor (`dead` jobs) |
| 12 | **Redis for shared rate limiting** (hardening) | Per-process limits are bypassed when scaled horizontally | One more stateful dependency; when Redis is down reads fail open and checkout, payment links and design suggestions fail closed (503) |
| 13 | **Forward-only migrations** | Simple, predictable | Rollback means roll forward; use expand/contract ([deploy](deploy.md)) |
| 14 | **Multi-provider SMTP failover** (Brevo, Mailjet, Resend, SendPulse, generic) | An outage of one provider costs one timeout | Every provider must authorize `EMAIL_FROM` (SPF/DKIM) |
| 15 | **Separate repositories, no monorepo; this repo holds infra and platform docs** | Independent release cadence | Cross-repo contracts (env vars, ports, health paths) must be kept in sync: `scripts/check-env.ps1` |
| 16 | **AWS KMS as the production KEK** (hardening) | Key material leaves the host; auditable unwraps; rotation by re-wrapping | A KMS outage blocks payment-credential reads; extra IAM setup, especially off AWS |
| 17 | **Refunds go through the gateway with the tenant's key; manual path for boleto and off-gateway orders** | The platform still never holds funds; the refund is bookkept in one transaction with the order and payment | Pix/other methods can stay `pending` until the webhook; the order is locked but the gateway call is not; a refund stuck `pending` is resolved by a platform admin (`/v1/admin/refunds/:id/resolve`, audited, no gateway check); boleto needs the buyer's bank data so it is manual |
| 18 | **No impersonation for platform admins** | A back-office that can act as a tenant is the biggest insider risk; staff need aggregates, suspension and queue repair, not tenants' customers or orders | Support cannot "see what the tenant sees": it relies on tenant-side screenshots, audited tenant reads and the doctor/audit tools |
| 19 | **Admin UI lives inside the dashboard under `/admin`** (planned), api-enforced allowlist | One deployable and one Clerk integration; no second app to secure | The dashboard image contains admin screens (the api, not the UI, enforces access); revoking staff means changing `PLATFORM_ADMIN_USER_IDS` and restarting the api |
| 20 | **Audit log written in the same transaction, append-only for every role** | The entry exists if and only if the change committed; even a compromised runtime role cannot rewrite history | Retention is an owner-role job (`audit-purge`), not automatic; not erasable per data subject (LGPD handling must be defined); the table grows until purged |
| 21 | **Carriers manual-first behind a `CarrierGateway` seam** | Operators work from day one with a static catalog (code formats, tracking links); real integrations plug in without touching use cases | No carrier is integrated by default (the webhook answers 404); several tracking links are unverified; per-tenant carrier credentials have no UI yet |
| 22 | **Uploads straight from the browser to Supabase Storage with signed URLs** | Image bytes never pass through the api or Caddy | The bucket (public, MIME allowlist, size limit) is the real enforcement; the service-role key is a high-value secret; orphans need a periodic sweep; the dashboard CSP needs the storage origin at build time |
| 23 | **Authenticated MCP inside the api** (`/mcp`), next to the unchanged separate public MCP | The tools must call the dashboard's own use cases (validation, plan limits, buyer e-mails, RLS scopes, audit) in the same transactions; a separate service would have to go through HTTP with a user credential, duplicating permissions and drifting from them. The public server stays tiny and credential-free for storefront builders. Stateless Streamable HTTP (a fresh server per request) keeps replicas interchangeable | The api's attack surface grows by one route (guarded by a global kill switch and a Host check); the route needs special edge handling (unmodified path and Host, no compression/buffering); `/mcp` and its metadata are outside `/v1` and the OpenAPI drift tests, so the api README is their documentation |
| 24 | **OAuth through Clerk instead of API keys or personal access tokens** | AI clients already speak MCP's OAuth flow (discovery, dynamic registration, consent, refresh); tokens are short-lived, bound to one audience (`MCP_RESOURCE_URL`), tied to a real signed-in user whose **current** role is applied per call, and revoked by removing the member or the session. Static keys would be long-lived bearer secrets pasted into config files with no user identity or audit | Depends on Clerk's OAuth server features and on its availability (outage: 503 `server_error`, existing tokens kept); the real consent flow and token format could not be verified without a Clerk instance ([sandbox 12](sandbox-validation.md#12-ai-access-authenticated-mcp-oauth-through-clerk)); `@clerk/mcp-tools` was not used (ESM-only, logs outside the redaction), the documented behaviour is implemented on `@clerk/backend` behind a port |
| 25 | **Per-company opt-in (`tenants.ai_access_enabled`, default off, owner-only `ai_access:manage`) plus a global switch (`MCP_ENABLED`, default false)** | Giving an AI client access to buyers' personal data and write tools is the **owner's** decision, not staff's or the platform's; the global switch is the emergency stop and keeps the feature absent until validated | Two switches to explain; admins cannot enable it; owners must understand the privacy implication (the AI vendor receives what the AI reads); the check is per call, so turning it off is immediate |
| 26 | **No money-moving or access-changing tools**: no refunds, billing, team/invitations, domains, payment or carrier credentials, uploads, audit export, platform admin, hard deletes | A hijacked or confused model must not be able to move money, change who can act, or exfiltrate secrets; its worst case is bounded to the shop's own data, audited under the user's name | Some tasks stay in the dashboard (refunds, team); refund *status* is readable in `get_order` only; adding a tool of this kind is a product decision, not a coding task |
| 27 | **Untrusted-text labelling and data-not-instructions** for tools that return buyer-written text | Prompt injection through customer names, notes, addresses and WhatsApp order requests is the realistic attack: the output carries `untrusted: true` and a notice, control characters are stripped, strings are capped, tool descriptions and server instructions tell the model to treat it as data, destructive tools carry `destructiveHint` so clients confirm | A label does not guarantee a model obeys it: the safety net is ADR 26 and the audit trail, not the label; the effect on each client/model is a validation item ([sandbox 12](sandbox-validation.md#12-ai-access-authenticated-mcp-oauth-through-clerk)) |
| 28 | **No platform subdomains for stores: path mode (`<PLATFORM_DOMAIN>/<slug>`) plus tenants' custom domains only** | Removes the wildcard DNS record and the wildcard/on-demand certificate for the platform domain, so nothing outside the explicit hostnames can be reached or certified; no store shares a registrable domain (and therefore cookie scope) with the dashboard or with other stores; host resolution has two cases instead of three; reserved slugs only protect path routes | A store's URL is `ponteguai.com.br/<slug>`; SEO and brand of a store without a custom domain live in a path of one shared domain (ranking and reputation are pooled, no per-store brand in the address bar): tenants who care about either use a custom domain, which then needs DNS records (shown in the dashboard), a verification step and a certificate per domain (issued by Vercel since ADR 30). Existing `<slug>.<PLATFORM_DOMAIN>` links stop working: the api answers "not found" for them and no certificate or DNS record exists for them |
| 29 | **Frontends on Vercel, API on a VPS** ([details](#adr-29-frontends-on-vercel-api-on-a-vps)) | The frontends are stateless Next apps that benefit from a managed CDN, previews and instant rollback, and the storefront must serve thousands of tenant hostnames with certificates; the api needs long-lived processes (AI worker, webhooks, SSE-capable MCP), a São Paulo location next to Postgres and a fixed address for the DNS records | Two operations models (Vercel and Compose); cross-vendor latency on every server-side call; Vercel cost grows with traffic; frontends and api deploy independently, so contracts must stay backward compatible (expand/contract) |
| 30 | **Custom domains via Vercel**, replacing Cloudflare for SaaS and Caddy on-demand TLS ([details](#adr-30-custom-domains-via-vercel-replaces-cloudflare-for-saas-and-caddy-on-demand-tls)) | Vercel for Platforms already terminates TLS for the storefront: attaching a hostname to the project through its API gives certificates, renewal and global routing without running that infrastructure | Vendor lock-in, plan requirement (Pro), API rate limits, a 4.5 MB request-body limit on Vercel functions and a one-time reset of every existing custom domain (migration 0023) |
| 31 | **API edge: DNS-only + Let's Encrypt first; Cloudflare proxy optional later** ([details](#adr-31-api-edge-dns-only--lets-encrypt-first-cloudflare-proxy-optional-later)) | The simplest start: `api.` and `mcp.` are grey-cloud `A` records to the VPS, Caddy issues and renews public certificates by itself, the client address is the TCP peer so per-IP limits see the real client with no trusted-proxy machinery | The origin IP is public; no free WAF or DDoS absorption in front; certificates depend on Let's Encrypt and its rate limits; turning the proxy on later is a documented switch with its own constraints (125 s timeout, WAF vs webhooks) |
| 32 | **Test mode is derived from the key and snapshotted on the order** ([details](#adr-32-test-mode-is-derived-from-the-key-and-snapshotted-on-the-order)) | Tenants only use production, so they need a safe rehearsal inside it; the key's own prefix says which Pagar.me host it routes to, so there is nothing else to configure or forget | A heuristic; history is never rewritten; manual orders are operator-asserted live; the fee base, revenue and GMV exclude test orders; one backfill after migration 0024 |

### ADR 32: Test mode is derived from the key and snapshotted on the order

- **Status:** accepted.
- **Context:** tenants use only production (the staging stack is for the platform operator: [domain-plan](domain-plan.md#environments-tenants-only-use-production)), yet they need to rehearse a purchase before announcing the store, without paying the platform fee on the rehearsal or confusing real revenue figures.
- **Decision:** saving a Pagar.me secret derives a non-secret `payment_credentials.mode`: **`test` when the trimmed key starts with the lowercase `sk_test_`** (the same rule the Pagar.me adapter uses to pick the sandbox host), **`live` otherwise**. An order copies the store's current mode into `orders.is_test` **once, at creation** (public checkout, so also the WhatsApp agent) and the flag
  is never updated. Orders created by staff (dashboard or authenticated MCP), from approved order requests, or in stores without credentials are always live. Test orders are **excluded** from the revenue-fee base, the dashboard revenue and live counts and the admin GMV, and counted apart (`orders.testOrders`, admin `testOrders` and `paymentsMode` per store). Buyers see the test mode (`testMode` on the
  public profile, `isTest` on checkout and tracking, a storefront banner, `noindex`); buyer e-mails are still sent, with `[TESTE] ` in the subject and a first line saying so, because tenants need to see them.
- **Consequences:**
  - *Heuristic:* a sandbox key that does not start with `sk_test_` (or a live key that does) is classified wrongly; the audit entry of a key save records `mode: { before, after }` and the admin tenant detail shows `paymentsMode` so staff can notice.
  - *History is not rewritten:* switching keys leaves old orders as they were; a refund follows its order; the public profile is cached up to 60 s, so a key switch shows on the storefront within a minute.
  - *Operator-asserted manual orders:* an order created by staff is live whatever the store's mode, so a test order cannot be "promoted" and a manual order cannot be hidden as a test. They count in the fee base (they are self-reported) and are audited.
  - *Fee base:* test orders never enter it; a period with only test orders is waived like any zero-revenue period.
  - *Migration:* `0024` cannot decrypt, so existing credentials start `live`; the operator runs `credentials:backfill-mode` once ([deploy](deploy.md#upgrade-store-test-mode-migration-0024)). Until then a sandbox key reads as live, and orders placed meanwhile stay live.

### ADR 31: API edge: DNS-only + Let's Encrypt first, Cloudflare proxy optional later

- **Status:** accepted; refines ADR 29 (which first placed the VPS behind the Cloudflare proxy with an Origin CA certificate).

```mermaid
flowchart LR
  subgraph dflt["Default path: DNS only, Let's Encrypt"]
    b["Buyer browser / AI client / webhook sender<br/>(may forge X-Forwarded-For)"] -->|"1. DNS: A record, grey cloud"| dns["Cloudflare DNS"]
    b -->|"2. HTTPS 443 (and HTTP 80 for ACME and redirects)"| c["VPS: Caddy<br/>Let's Encrypt certificate<br/>client IP = TCP peer"]
    c -->|"X-Forwarded-For: peer (one value)<br/>TRUST_PROXY_HOPS=1"| a["api / mcp"]
  end
  subgraph opt["Optional later: Cloudflare proxy on"]
    b2["Client"] --> cf["Cloudflare edge (WAF, DDoS)<br/>orange cloud, Full (strict)"]
    cf -->|"Origin CA certificate<br/>firewall: Cloudflare ranges only"| c2["Caddy.cloudflare<br/>TRUST_PROXY_HOPS=2"]
    c2 --> a2["api / mcp"]
  end
```
- **Context:** the proxy variant needs an Origin CA certificate (no expiry notice), a firewall pinned to Cloudflare's ranges that must be kept current, trusted-proxy handling in Caddy and a different hop count in the api, and it brings a 125 s response limit and a WAF that can challenge webhook senders. Cloudflare must stay the **authoritative DNS** anyway (Email Routing needs it) and Vercel hostnames stay DNS-only.
- **Decision:** `api.` and `mcp.` are **DNS-only (grey cloud)** `A` records to the VPS. Caddy obtains normal Let's Encrypt certificates (HTTP-01 / TLS-ALPN-01 on 80/443, `/data` on a volume) and trusts no proxy: the client address is the TCP peer, Caddy replaces `X-Forwarded-For` with that single value and drops `X-Real-IP`, `Forwarded`,
  `CF-Connecting-IP` and `True-Client-IP`, so `TRUST_PROXY_HOPS=1`. The Cloudflare proxy (orange cloud, Origin CA, Cloudflare ranges in the firewall and in Caddy, `TRUST_PROXY_HOPS=2`) is an **optional later hardening step**: `caddy/Caddyfile.cloudflare` plus the compose override `docker-compose.cloudflare.yml`, with a runbook and a rollback in [deploy](deploy.md#turn-on-the-cloudflare-proxy-optional).
- **Consequences:** (+) fewer moving parts and secrets at launch; certificates renew by themselves; per-IP limits see the real client directly; no dependency on Cloudflare's IP list; a flat 80/443 firewall rule. (-) **the origin IP is exposed** (DNS and certificate-transparency logs name the hosts), so scanning and direct floods hit the VPS;
  **no free WAF or DDoS absorption** (the provider's network protection and the api's per-IP limits are all there is); Let's Encrypt **rate limits** apply (5 certificates per exact identifier set per 7 days, so never wipe `caddy_data`; staging CA for dry runs); issuance needs DNS and ports 80/443 correct before the first start; the DNS records reveal the VPS provider.
  Triggers to flip the proxy: sustained attack or scanning, abuse notices from the provider, wanting WAF rules or edge caching ([operations 5.22](operations.md#522-origin-ip-exposed-ddos-or-scanning-turn-the-cloudflare-proxy-on)). Flipping it also constrains the AI design suggestion (a model call of up to about 2 minutes against Cloudflare's 125 s limit): the options are in the runbook.

### ADR 29: Frontends on Vercel, API on a VPS

- **Status:** accepted (supersedes the single-VPS layout, in which Caddy served every host).
- **Context:** the first layout ran all five containers and Caddy on one VPS. Tenants' custom domains needed Caddy on-demand TLS (or Cloudflare for SaaS), which meant running a certificate authority client at the edge for hostnames we do not control,
  an internal `ask` endpoint and a CNAME target. The frontends are stateless; the api is not (AI worker, webhooks, in-process limits).
- **Decision:** Vercel hosts the storefront (apex, `www.`, tenant domains, and the public documentation at the apex root) and the dashboard (`app.`); the VPS in São Paulo hosts the api and the public MCP (DNS only, [ADR 31](#adr-31-api-edge-dns-only--lets-encrypt-first-cloudflare-proxy-optional-later)); Supabase (São Paulo) holds the data; Cloudflare is the authoritative DNS (every record DNS only) and Email Routing. Redis only with a second api instance. The frontends' Docker images stay as a fallback (`selfhost-frontends`).
- **Consequences:** (+) managed CDN and certificates for the frontends, previews, instant rollback, a smaller VPS (2 vCPU / 4 GB), no TLS code of ours on tenant hostnames. (-) Vercel is a second vendor with its own limits and bill; every storefront or dashboard request that needs data crosses from Vercel
  (`gru1`) to the VPS, so region and caching matter; the browser still calls the api directly for buyer actions; server-side calls from Vercel share egress IPs (hence the trusted-frontend headers); the dashboard shrinks images client-side because Vercel functions accept at most **4.5 MB** of request body;
  during a Vercel outage the fallback serves only path-mode stores (tenant domains cannot be served from the VPS).

### ADR 30: Custom domains via Vercel (replaces Cloudflare for SaaS and Caddy on-demand TLS)

- **Status:** accepted; replaces ADR 9. The api's `VercelDomainProvisioner` (plain `fetch`, no SDK) is the only provisioner.
- **Context:** Cloudflare for SaaS needed a zone, a fallback origin and a per-hostname bill; Caddy on-demand TLS needed our edge to complete ACME for domains we do not control and an authenticated `ask` hop. Both made the VPS the thing every tenant hostname points at.
- **Decision:** the api adds, verifies and removes each tenant hostname on the **storefront's Vercel project** (`VERCEL_API_TOKEN`, `VERCEL_PROJECT_ID`, optional `VERCEL_TEAM_ID`). The domain response carries `dnsInstructions` computed from Vercel's recommended records (CNAME for a subdomain, A for an apex, TXT `_vercel` challenge when the name is
  in use by another Vercel account) and a `statusReason`; status is `pending | active | failed`; only `active` resolves a store, passes CORS and shows as `customDomain`. Removing a domain detaches it from Vercel first. Production without the Vercel variables answers `422` on adding a domain.
- **Consequences:**
  - *Lock-in:* the custom-domain model is bound to Vercel's domains API and to Vercel for Platforms. Leaving means re-pointing every tenant's DNS to a new edge (the fallback VPS cannot serve them) and writing another `DomainProvisioner`; the port keeps that to one adapter.
  - *Cost:* Pro plan required (Hobby caps a project at 50 custom domains and is for non-commercial use; *verify*), per-seat price plus usage. Vercel limits domain additions to ~100/hour, verifications to ~50/hour and removals to ~100/hour per team: bulk onboarding must be spread out.
  - *4.5 MB:* Vercel functions accept at most 4.5 MB of request body; anything that posts larger bodies through a Vercel function fails with `413`. Product and logo uploads go straight to Supabase, the AI design studio's images are downscaled in the dashboard before they are posted.
  - *Tenant DNS:* tenants must publish the records the dashboard shows (a subdomain CNAME, or an apex A record, and sometimes a TXT) and can take minutes to hours to become active. A name held by another Vercel account needs the TXT ownership challenge.
  - *Migration 0023 reset:* every custom domain that existed under the former providers goes back to `pending` (it is not attached to the Vercel project yet and the CNAME target changed), so **those stores stop resolving on their domain until the tenant updates DNS and presses Verify**. It must be announced before deploying ([operations 5.19](operations.md#519-announcing-the-domain-reset-migration-0023)).
  - *Security:* the Vercel token can attach hostnames to the storefront project: team-scoped token, expiry, rotation, never logged ([trust boundaries](#6-trust-boundaries-and-data-classification)).
