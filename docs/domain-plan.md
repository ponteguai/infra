# Domain plan for `ponteguai.com.br`

The platform domain is **`ponteguai.com.br`**. Everything the platform publishes lives under it; tenants add their own domains on top.
`PLATFORM_DOMAIN=ponteguai.com.br` in the api and the storefront drives the path mode (`ponteguai.com.br/<slug>`) and tells the api which
hostnames belong to the platform. **Stores have no subdomain of the platform domain**: a store is reachable at
`https://ponteguai.com.br/<slug>` (also under `www.`) and, optionally, on the tenant's own verified custom domain.

Hosting layout (decision: [architecture ADRs 29 and 30](architecture.md#7-decisions-adr-style)): **Vercel** hosts the frontends, a **VPS in São Paulo** hosts only the api and the public MCP, **Supabase** (São Paulo) the data, **Cloudflare** is the authoritative DNS (and inbound
e-mail routing). Every record is **DNS only (grey cloud)**: the Cloudflare proxy is not in the path. Cloudflare for SaaS, `cdn.` and the CNAME target are gone.
Turning the proxy on for `api.`/`mcp.` later is an optional hardening step ([below](#optional-turn-the-cloudflare-proxy-on-later), [ADR 31](architecture.md#7-decisions-adr-style)).

## Hostnames

| Hostname | Serves | Runs on | DNS record | Notes |
|---|---|---|---|---|
| `ponteguai.com.br` | Storefront, path mode (`ponteguai.com.br/<slug>`) **and the public documentation** (landing page `/`, `/docs`, `/manual`, `/reference/public`) | **Vercel**: storefront project | `A` to Vercel, **DNS only** | The bare root is the documentation, not a catalog. Reserved slugs (in the api, `RESERVED_SLUGS`) protect these paths: `docs`, `manual`, `reference`, `openapi` and the other platform names. A tenant's custom domain never serves the documentation. |
| `www.ponteguai.com.br` | Same project: redirect to the apex (recommended) or path mode | **Vercel**: storefront project | `CNAME` to Vercel, **DNS only** | Added to the same project; the redirect is a Vercel domain setting. |
| `app.ponteguai.com.br` | Dashboard (store owners, team, `/admin` for you) | **Vercel**: dashboard project | `CNAME` to Vercel, **DNS only** | Must be in the api's `CLERK_AUTHORIZED_PARTIES` and the storefront's `DASHBOARD_ORIGINS`. |
| `api.ponteguai.com.br` | API, webhooks, public API, authenticated MCP at `/mcp` | **VPS**, straight to Caddy | `A` to the VPS IPv4, **DNS only (grey), no proxy** | Certificate: Let's Encrypt, issued by Caddy (needs ports 80/443 open to the world). |
| `mcp.ponteguai.com.br` | Public read-only MCP (`ponteguai-mcp`) | **VPS**, straight to Caddy | `A` to the VPS IPv4, **DNS only (grey), no proxy** | Optional. Same certificate mechanism. |
| `clerk.`, `accounts.`, `clkmail.` | Clerk production (frontend API, hosted sign-in, e-mail) | Clerk | `CNAME`s from the Clerk Dashboard, **DNS only** | Reserved slugs. |
| every **tenant's own domain** | The tenant's store | **Vercel**: storefront project (added by the api) | the tenant's DNS, to Vercel | Not our zone. The records come from the dashboard (`dnsInstructions`). |

Any other name under `ponteguai.com.br` (for example `loja.ponteguai.com.br`) has no DNS record, no certificate and is not a store: the api
answers "not found" for it and refuses it as a tenant custom domain. There is **no wildcard record** and no `cdn.` record.

## Environments: tenants only use production

There is **one** environment for tenants: production (`ponteguai.com.br`, `app.`, `api.` and their own domains). Tenants have no staging store or staging dashboard; to rehearse a purchase they save a Pagar.me **sandbox key** in their production store, which puts it in
[test mode](architecture.md#7-decisions-adr-style) (orders flagged as test, outside revenue and the platform fee, a banner for buyers, `noindex`; see [sandbox-validation](sandbox-validation.md#4-pagarme)).

The **staging** stack described in [release-process](release-process.md) and [sandbox-validation](sandbox-validation.md) is for the **platform operator only**: releases, migrations and integration checks against sandbox accounts and a separate Supabase project. Nothing in this plan publishes it to tenants.

- A staging stack needs its own hostnames, `PLATFORM_DOMAIN` and Clerk **development** instance. The hostnames are yours to choose (for example `api.stg.` and `app.stg.` under a domain you control; *an example, not a requirement*).
- **The staging dashboard hostname `app.stg.` is optional.** An alternative is a **Vercel preview deployment** of the dashboard pointed at the staging API (`API_URL` of the preview). Then the preview's origin must be listed in the **staging** api's `CLERK_AUTHORIZED_PARTIES` and be allowed by the Clerk **development** instance,
  and the staging storefront's `DASHBOARD_ORIGINS` (the origins allowed to embed `?preview=` iframes) must include it for the design preview to render. Preview hostnames change per deployment (a branch alias is stable), so this needs updating or a stable alias. **Unverified:** whether Clerk's development instance accepts a preview hostname without extra setup, and whether `CLERK_AUTHORIZED_PARTIES` accepts patterns (list exact origins, comma-separated).
- Never point a staging frontend at the production api, or the other way round: a preview deployment of the dashboard that carries the production `API_URL` acts on real tenants.

## Environment values

| Where | Variable | Value |
|---|---|---|
| api (VPS) | `PLATFORM_DOMAIN` | `ponteguai.com.br` |
| api (VPS) | `PUBLIC_API_URL` | `https://api.ponteguai.com.br` |
| api (VPS) | `APP_URL` | `https://app.ponteguai.com.br` |
| api (VPS) | `CLERK_AUTHORIZED_PARTIES` | `https://app.ponteguai.com.br` |
| api (VPS) | `VERCEL_API_TOKEN`, `VERCEL_PROJECT_ID`, `VERCEL_TEAM_ID` | token of the Vercel team, the **storefront** project's id, the team id ([deploy](deploy.md#vercel-api-token-and-project-id-for-the-api)) |
| api (VPS) | `FRONTEND_TRUST_TOKEN` | 32+ characters, **the same value as the storefront's** |
| api (VPS) | `MCP_RESOURCE_URL` | `https://api.ponteguai.com.br/mcp` (exactly the URL registered in Clerk) |
| api (VPS) | `EMAIL_FROM` | `no-reply@ponteguai.com.br` (authorized at every e-mail provider you enable) |
| api (VPS) | removed | `DOMAIN_CNAME_TARGET`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID`, `INTERNAL_API_TOKEN` |
| storefront (Vercel) | `PLATFORM_DOMAIN` | `ponteguai.com.br` |
| storefront (Vercel) | `API_URL`, `NEXT_PUBLIC_API_URL` | `https://api.ponteguai.com.br` (the second is build-time) |
| storefront (Vercel) | `DASHBOARD_ORIGINS` | `https://app.ponteguai.com.br` |
| storefront (Vercel) | `FRONTEND_TRUST_TOKEN` | the same value as the api's (server-only) |
| dashboard (Vercel) | `NEXT_PUBLIC_APP_URL` | `https://app.ponteguai.com.br` |
| dashboard (Vercel) | `NEXT_PUBLIC_STOREFRONT_URL` | `https://ponteguai.com.br` (a store's address is `<this URL>/<slug>` or its custom domain) |
| dashboard (Vercel) | `API_URL` | `https://api.ponteguai.com.br` |
| storefront (Vercel) | `NEXT_PUBLIC_MCP_BASE_URL`, `NEXT_PUBLIC_SITE_URL` (documentation, build-time) | `https://mcp.ponteguai.com.br`, `https://ponteguai.com.br` |

The complete per-service tables, with defaults and which values are secrets: [env-matrix](env-matrix.md).

## DNS and registrar

1. `.com.br` is registered through **Registro.br**. To use Cloudflare for DNS, change the domain's nameservers at Registro.br to the two
   Cloudflare gives you. If you enable DNSSEC in Cloudflare, also publish its DS record at Registro.br, or leave DNSSEC off until you do. Lower the TTLs beforehand: a nameserver change takes up to 24-48 hours to settle.
2. In Cloudflare create the records. **The Vercel values are not in this document on purpose: copy them from each project's Settings > Domains page** (Vercel tailors them to the project).

   | Record | Type | Points to | Proxy |
   |---|---|---|---|
   | `ponteguai.com.br` | A | the address Vercel shows for the storefront project's apex | **DNS only (grey)** |
   | `www`, `app`, `docs` | CNAME | the value Vercel shows for that project | **DNS only (grey)** |
   | `api` | A | VPS IPv4 | **DNS only (grey)** |
   | `mcp` | A | VPS IPv4 | **DNS only (grey)** |
   | `clerk`, `accounts`, `clkmail`, `clk._domainkey`, `clk2._domainkey` | CNAME | the values the Clerk Dashboard shows | DNS only |
   | e-mail provider records (SPF, DKIM) and DMARC | TXT / CNAME | provider-specific | DNS only |
   | Email Routing (inbound) | MX, TXT | added by Cloudflare when you enable it | DNS only |

   Do **not** create a wildcard (`*`) record or a `cdn` record, and do **not** create `AAAA` records for the Vercel hosts (Vercel's troubleshooting page says IPv6 is not supported for custom domains yet). For `api`/`mcp` create the `A` record only: add an `AAAA` for the VPS only after checking that Docker passes the client's real IPv6 address to Caddy (the XFF test in [sandbox-validation](sandbox-validation.md)); a published IPv6 port that hides the client behind the bridge gateway would put every IPv6 client in one rate-limit bucket (unverified for your Docker version).

3. **Which Vercel values are current?** Vercel's current documentation says every **project** has its own unique CNAME target (its example: `d1d4fc829fe7bc7c.vercel-dns-017.com`) and that apex domains use an **A** record whose value the Domains page shows. The older generic
   values, **`76.76.21.21`** for the apex and **`cname.vercel-dns.com`** for subdomains, are the long-standing defaults (they are also what the platform's api shows tenants when Vercel recommends nothing). Whether they still work for projects created today is **unverified**: use what the
   Domains page and the `dnsInstructions` of a domain show, and re-check if you ever re-create a project (the value is per project).
4. Records that point to Vercel are **DNS only** because Vercel terminates TLS and issues the certificate itself; a Cloudflare proxy in front of a Vercel hostname is not part of this plan. Records for the VPS are **DNS only too**: Caddy obtains normal **Let's Encrypt** certificates (HTTP-01 / TLS-ALPN-01),
   so **the `A` records must resolve to the VPS before Caddy starts for the first time**, and ports 80 and 443 must be open to the whole internet ([deploy](deploy.md#3-vps-compose-caddy-lets-encrypt)). Caddy sees the client's real address directly: `TRUST_PROXY_HOPS=1`.
5. The VPS firewall (the provider's, not only `ufw`: Docker bypasses it) allows 80/443 from anywhere and SSH only from your addresses. The origin IP is public (DNS shows it): that is the price of the simple start, see the next section.
6. **CAA** (optional): allow the CAs of both sides, `letsencrypt.org` (Vercel's certificates and Caddy's on `api.`/`mcp.`), or publish none. A CAA record that omits `letsencrypt.org` makes Caddy's issuance fail.

## Optional: turn the Cloudflare proxy on later

Not needed to launch. Do it when the VPS address is attacked or scanned, or when you want Cloudflare's WAF and caching in front of the API. The switch is documented step by step in
[deploy, "Turn on the Cloudflare proxy"](deploy.md#turn-on-the-cloudflare-proxy-optional) (and "Back to DNS-only" for the rollback). In short: the `api`/`mcp` records become **proxied (orange)**, SSL/TLS mode **Full (strict)**,
Caddy switches to `Caddyfile.cloudflare` with a Cloudflare **Origin CA** certificate, the firewall narrows to Cloudflare's ranges, and `TRUST_PROXY_HOPS` becomes `2`. Things to know before flipping:

- Cloudflare's proxy read timeout is **125 s** (error 524): the AI design suggestion (a model call of up to 2 minutes) is then too close to the limit, see the runbook.
- Webhook senders (Stripe, Pagar.me, Clerk/svix, Evolution) can be challenged by the WAF: add skip rules.
- The Cache Rule for `GET /v1/public/resolve` ([deploy](deploy.md#optional-cloudflare-cache-rule-for-resolve)) only exists once the proxy is on.

## Tenants' own domains

Added by the tenant in the dashboard; the api attaches them to the storefront's Vercel project and returns what to publish (the dashboard shows it):

| Tenant domain | Record the tenant publishes |
|---|---|
| a subdomain (`www.cliente.com.br`, `loja.cliente.com.br`) | `CNAME` to the target Vercel returns for it |
| an apex (`cliente.com.br`) | `A` record(s) Vercel returns (works at any DNS provider; no CNAME flattening needed) |
| a name already in use on another Vercel account | first a `TXT` at `_vercel.<apex>`, then the record above |

Then the tenant presses verify; propagation can take minutes to hours; Vercel issues the certificate. Hobby plans cap a Vercel project at 50 custom domains: the platform needs **Pro** ([deploy](deploy.md#plan-pro)).
Existing custom domains were reset to `pending` by migration 0023: tenants must update DNS and verify ([announcement](operations.md#519-announcing-the-domain-reset-migration-0023)).

## E-mail

- Sending: one platform sender, `no-reply@ponteguai.com.br`, with SPF, DKIM and DMARC published once at your provider. The visible
  sender name is the store's name and Reply-To is the store's contact e-mail. Tenants configure nothing.
- Receiving: Cloudflare Email Routing can forward `suporte@`, `contato@` and DMARC report addresses on `ponteguai.com.br` to a
  mailbox you already use. It only receives and forwards; it cannot send. Its MX records and your sending provider's SPF/DKIM records
  can coexist, so include both in SPF.

## One decision to keep in mind

Stores no longer sit on subdomains of `ponteguai.com.br`, so the shared-registrable-domain concern (a store and `app.` being the same
site for browsers) does not apply to stores: tenants' custom domains are separate registrable domains, and path-mode stores are
served from the apex, which carries no session cookie of the dashboard. What remains is Clerk and `app.`: keep session cookies
`HttpOnly`, `Secure` and without a `Domain` attribute, and test sign-in across `app.`, `accounts.` and `clerk.` before launch.

The trade-off: a store without a custom domain lives in a path of one domain (`ponteguai.com.br/<slug>`), so its brand and search
ranking are shared with the platform. Tenants who care about either should use a custom domain.

## What is not verified

Nothing here has run against real Registro.br, Cloudflare, Vercel or Clerk accounts. Specifically **unverified**: the exact Vercel apex and CNAME values for the projects you will create (see above), whether Vercel's apex `A` value and generic `cname.vercel-dns.com` still apply to new projects, the
Let's Encrypt issuance for `api.`/`mcp.` from this VPS (not run against a real domain), the optional Cloudflare proxy variant (Origin CA with Caddy behind a real proxy), the Vercel plan's current limits and terms (the 50-domain Hobby cap and the 100/50/100 per hour API limits were read from Vercel's public documentation in December 2026; the Hobby **non-commercial use** restriction was **not** confirmed in Vercel's Terms: check it), and the optional Cache Rule. The Clerk record names are examples: use the values the Clerk Dashboard shows.
