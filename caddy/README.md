# Edge: Caddy

Caddy is the only public entry point of the **VPS** (ports 80/443). In the Vercel-based layout the VPS serves **only the api and the
public MCP server**; the frontends (storefront, dashboard, docs) and every tenant's custom domain are on Vercel. Caddy therefore has
**fixed hostnames only**: no on-demand TLS, no `ask` endpoint, no internal token, no wildcard. A request for any other `Host` gets no
certificate and no site.

All traffic reaches Caddy **directly**: `api.` and `mcp.` are **DNS-only (grey cloud)** records pointing at the VPS, and Caddy obtains normal **Let's Encrypt** certificates by itself (HTTP-01 / TLS-ALPN-01 on 80/443). Putting the Cloudflare proxy (orange cloud) in front is an
**optional, later** hardening step with its own Caddyfile ([`Caddyfile.cloudflare`](Caddyfile.cloudflare)) and compose override, documented step by step in [deploy](../docs/deploy.md#turn-on-the-cloudflare-proxy-optional).

| File | Used for |
|---|---|
| [`Caddyfile`](Caddyfile) | **Production (default)**: `api.<PLATFORM_DOMAIN>` and `mcp.<PLATFORM_DOMAIN>`, DNS-only records, Let's Encrypt certificates, the client address is the TCP peer. |
| [`Caddyfile.cloudflare`](Caddyfile.cloudflare) | **Optional variant** with the Cloudflare proxy on: the same routing, Cloudflare Origin CA certificate, Cloudflare ranges trusted. Selected with the compose override [`docker-compose.cloudflare.yml`](../compose/docker-compose.cloudflare.yml). |
| [`Caddyfile.selfhost`](Caddyfile.selfhost) | Fallback when Vercel is unavailable (or a single-server install): the same as the default plus the apex, `www.` and `app.` (all DNS-only, Let's Encrypt) served from the `selfhost-frontends` compose profile. Tenants' custom domains are **not** served by it. |
| [`Caddyfile.local`](Caddyfile.local) | Local compose runs with `PLATFORM_DOMAIN=localhost`: Caddy's internal CA, no ACME, no Cloudflare. |
| [`origin/`](origin) | **Proxy variant only.** Where you put `origin.pem` and `origin.key` (git-ignored, mounted read-only at `/etc/caddy/origin` by the override). |

Select one with `CADDYFILE` in `compose/.env` (`../caddy/Caddyfile` for production). The proxy variant is selected with the override instead (`COMPOSE_FILE=docker-compose.yml:docker-compose.cloudflare.yml`, or `-f` twice): it replaces the Caddyfile mount and adds the Origin CA mount. The default compose file
**publishes 80, 443 and 443/udp (HTTP/3)** and keeps `/data` and `/config` on volumes: `/data` holds the Let's Encrypt account and certificates, so never delete it casually (rate limits: [deploy](../docs/deploy.md#lets-encrypt-prerequisites)).

## Routing

| Hostname | Upstream | Notes |
|---|---|---|
| `api.<PLATFORM_DOMAIN>` | `api:3001` | `/metrics` answers 404 from outside; body cap 8 MB; **`/mcp` and `/.well-known/oauth-protected-resource/mcp` get their own unmodified, uncompressed, flushed route** (below) |
| `mcp.<PLATFORM_DOMAIN>` | `mcp:3100` | The **public read-only** MCP server: `/mcp`, `/stores/<slug>/mcp`, `/health`; response flushing enabled |
| `<PLATFORM_DOMAIN>`, `www.`, `app.` | `storefront:3000`, `dashboard:3000` | **Only in `Caddyfile.selfhost` / `Caddyfile.local`** (profile `selfhost-frontends`). On Vercel in production. |

The unversioned `/internal/*` routes no longer exist in the api (the Caddy `ask` hop was their only user), so the Caddyfile has nothing to hide
there; `/metrics` stays hidden because the api protects it with a token and it must never be public.

### Authenticated MCP (AI access) on the api host

The api hosts the authenticated MCP server (OAuth through Clerk) at `https://api.<PLATFORM_DOMAIN>/mcp`, plus its OAuth
discovery document at `/.well-known/oauth-protected-resource/mcp`. No extra DNS record or certificate is needed (it is
the `api.` host); it is **not** the `mcp.` host above. The `api.` site is a set of mutually exclusive `handle` blocks, evaluated in this order:

1. `/metrics` answers 404 (`handle` runs before `respond`, so this must be a `handle` too: a bare `respond` after a catch-all
   `handle` would never run);
2. `/mcp` and `/.well-known/oauth-protected-resource/mcp`: `reverse_proxy api:3001` with **no path rewrite**, the original
   `Host` kept (Caddy's default; the api answers `421` to any `Host` other than the one in `MCP_RESOURCE_URL`, and
   tokens are bound to that URL as audience), **no `encode`** (compression layers buffer event streams), `flush_interval -1`
   (each chunk is written to the client as it arrives), `response_header_timeout`/`read_timeout` of 150 s (above the api's
   longest `MCP_REQUEST_TIMEOUT_MS` of 120 s), a 1 MB body cap (the api's own limit is 256 kB) and **no auth directive**:
   the bearer token is verified by the api;
3. everything else: compression, 8 MB body cap (design studio uploads), `reverse_proxy api:3001`.

CORS is answered by the api on those two routes (any origin, no credentials): do not add `header` CORS rules in Caddy.

With the **optional Cloudflare proxy on**, its **proxy read timeout is 125 s by default** (error 524, adjustable only on Enterprise; <https://developers.cloudflare.com/fundamentals/reference/connection-limits/>, read 2026-12-09): keep `MCP_REQUEST_TIMEOUT_MS` at 120000 or less, as
the api already limits it. Caddy's 150 s timeouts are only a ceiling above that. On the default DNS-only path nothing but Caddy's own timeouts applies.

This routing was exercised with the Caddy 2.11.9 binary against a fake upstream (path and `Host` preserved,
`Authorization` and `WWW-Authenticate` untouched, no compression on the MCP routes, chunks of an event stream delivered
as produced, `/metrics` 404, oversized body 413). It was **not** run with a real AI client.

## Real client IP

Rate limits in the api and the MCP server count per client IP, so they need the client's address and not Caddy's. The api and the MCP server read it from **one** `X-Forwarded-For` value that Caddy computes (`TRUST_PROXY_HOPS=1`: Caddy is the only proxy).

```mermaid
flowchart LR
  v["Client 203.0.113.9<br/>may send a forged X-Forwarded-For"] -->|"TCP peer = 203.0.113.9"| c["Caddy<br/>no trusted proxies"]
  c -->|"X-Forwarded-For: 203.0.113.9 (one value)<br/>X-Real-IP, Forwarded, CF-Connecting-IP dropped"| u["api / mcp<br/>TRUST_PROXY_HOPS=1"]
```

How the default `Caddyfile` does it:

1. **No `servers > trusted_proxies`.** Caddy trusts no proxy, so it ignores the `X-Forwarded-For`, `-Proto` and `-Host` headers a client sends (Caddy's `reverse_proxy` documentation: "by default, the proxy will ignore their values from incoming requests, to prevent spoofing") and `{client_ip}` is the TCP peer's address.
2. Every `reverse_proxy` to the api or the MCP server imports `real_ip`: `header_up X-Forwarded-For {client_ip}` **replaces** the header with that single address (so a forged value can never be the leftmost one), and `header_up -X-Real-IP`, `-Forwarded`, `-CF-Connecting-IP`, `-True-Client-IP` drop the other headers some stacks read for the client address.

Consequences: with `TRUST_PROXY_HOPS=1` Express takes the only value; a forged header never reaches the api. A hop count **larger** than the real chain would let a caller forge the address as soon as a client-supplied chain gets through, so keep it at the number of proxies you really have. Exercised with the Caddy 2.11.9 binary (Windows) against fake upstreams (all three production Caddyfiles;
`X-Forwarded-For: 1.2.3.4` (also as a multi-value and as two header lines), `X-Real-IP`, `Forwarded`, `CF-Connecting-IP` and `True-Client-IP` sent by the client): the upstream always received `X-Forwarded-For: <the peer>` as its only value and none of the other headers, on the api catch-all, `/mcp`, the OAuth discovery route, the `mcp.` host, and on the apex/`app.` hosts of the self-host file.
Not exercised on a real server: **Docker's port publishing must preserve the client's source address** (it does for IPv4 with the default iptables NAT; IPv6 through Docker's userland proxy may show the bridge gateway instead: *unverified*), which is why the deploy runbook and the sandbox validation include the XFF check from outside.

### With the Cloudflare proxy on (variant)

`Caddyfile.cloudflare` adds to the global `servers` block: `trusted_proxies static <Cloudflare IPv4 and IPv6 ranges>` (only a connection **from Cloudflare** may say who the visitor is), `client_ip_headers CF-Connecting-IP X-Forwarded-For` (read the visitor from `CF-Connecting-IP` first, then `X-Forwarded-For` right to left) and `trusted_proxies_strict`.
`real_ip` is the same, so the api still receives one value. Hops: the runbook sets `TRUST_PROXY_HOPS=2` (Cloudflare + Caddy); because this Caddyfile sends a single value, `1` yields the same address and `2` also stays right if the replacement is ever removed (with one value Express returns it for either).

```mermaid
flowchart LR
  v["Visitor 203.0.113.9"] --> cf["Cloudflare edge<br/>CF-Connecting-IP: 203.0.113.9"]
  cf --> c["Caddy<br/>trusted_proxies = Cloudflare ranges"]
  c -->|"X-Forwarded-For: 203.0.113.9 (one value)"| u["api / mcp<br/>TRUST_PROXY_HOPS=2"]
```

Exercised with the same binary: with the peer trusted (loopback added to the list to simulate Cloudflare), `CF-Connecting-IP: 203.0.113.9` plus a forged `X-Forwarded-For: 6.6.6.6, 203.0.113.9`, `X-Real-IP` and `Forwarded` reached the upstream as `X-Forwarded-For: 203.0.113.9` only; with the peer not trusted (a direct connection to the origin), the forged values were ignored and the upstream saw the peer's address.
Not exercised behind the real Cloudflare network.

Cloudflare's ranges change rarely. They are listed in `Caddyfile.cloudflare` (copied from <https://www.cloudflare.com/ips/> on 2026-12-08); compare them with that page every few months and whenever the firewall rule needs the same update ([deploy](../docs/deploy.md#turn-on-the-cloudflare-proxy-optional)).

## Origin certificates (proxy variant only)

Only for the optional Cloudflare proxy. Between Cloudflare and Caddy the connection is HTTPS (Cloudflare SSL/TLS mode **Full (strict)**). Caddy needs a certificate Cloudflare accepts for `api.` and `mcp.`:

| Option | How | Notes |
|---|---|---|
| **Cloudflare Origin CA** (default in `Caddyfile.cloudflare`) | Cloudflare dashboard > SSL/TLS > Origin Server > Create Certificate (RSA or ECC, hostnames `ponteguai.com.br` and `*.ponteguai.com.br`, up to 15 years of validity: choose the period). Save the two files as `caddy/origin/origin.pem` and `caddy/origin/origin.key` on the server (`chmod 600`). Each site does `tls {$ORIGIN_CERT} {$ORIGIN_KEY}` | Trusted **only by Cloudflare**: a browser or an AI client that reaches the origin directly (bypassing the proxy) gets a certificate error, which is the intent. Cloudflare sends **no expiry notification** for Origin CA certificates: put the date in your calendar or monitoring. Requires the records to stay proxied. |
| **Public certificate by DNS-01** | A Caddy build with the DNS provider module for Cloudflare (`xcaddy build --with github.com/caddy-dns/cloudflare`), a Cloudflare API token limited to `Zone:DNS:Edit` on this zone, and `tls { dns cloudflare {env.CF_API_TOKEN} }` in each site instead of `import origin_tls` | Works for proxied and DNS-only records and for a direct connection; renews itself; needs a custom image and a token on the server. |
| **Public certificate by HTTP-01 / TLS-ALPN-01** | Remove `import origin_tls` (this is the default `Caddyfile`) | Behind the proxy it depends on Cloudflare passing the challenge through: **not recommended and not verified here**. It is what the default DNS-only path uses. |

The Caddyfiles were validated with the real binary using a throwaway certificate (see below). The proxy variant has **not** been run against Cloudflare.
*Optional hardening* (not configured): Cloudflare Authenticated Origin Pulls (mTLS), so only Cloudflare can complete the TLS handshake even if someone knows the origin IP.

## Local use

```powershell
cd compose
Copy-Item .env.example .env      # PLATFORM_DOMAIN=localhost, CADDYFILE=../caddy/Caddyfile.local, COMPOSE_PROFILES=localdb,selfhost-frontends
docker compose up -d --build
```

Certificates come from Caddy's internal CA, so browsers warn until you trust its root:

```powershell
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .\caddy-local-root.crt
# import into "Trusted Root Certification Authorities" (certmgr.msc), delete the file afterwards
```

`https://app.localhost`, `https://api.localhost`, `https://mcp.localhost` and `https://localhost/<slug>` (path mode: there is
no `<slug>.localhost`). Browsers resolve `*.localhost` to loopback; `curl` needs `--resolve` or `-k` on some systems. Custom domains are not reachable locally
(they are Vercel's); the api's development adapter turns a domain `active` on "verify" so the dashboard flow can still be exercised.

## Validate the Caddyfiles without Docker

```bash
export PLATFORM_DOMAIN=ponteguai.com.br ACME_EMAIL=ops@example.com
docker run --rm -e PLATFORM_DOMAIN -e ACME_EMAIL -v "$PWD/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" \
  caddy:2.11-alpine caddy validate --config /etc/caddy/Caddyfile
# Caddyfile.cloudflare loads the Origin CA files, so give it a throwaway pair:
mkdir -p /tmp/origin && openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=test" -keyout /tmp/origin/origin.key -out /tmp/origin/origin.pem
docker run --rm -e PLATFORM_DOMAIN -e ACME_EMAIL -v "$PWD/caddy/Caddyfile.cloudflare:/etc/caddy/Caddyfile:ro" -v /tmp/origin:/etc/caddy/origin:ro \
  caddy:2.11-alpine caddy validate --config /etc/caddy/Caddyfile
```

Only the proxy variant loads certificate files, which is why it needs the throwaway pair. CI validates all four files (`.github/workflows/ci.yml`). The four files were
also validated with the Caddy 2.11.9 binary (Windows); for `Caddyfile.cloudflare` `ORIGIN_CERT` / `ORIGIN_KEY` point at a throwaway pair (a path without spaces: the directive takes plain arguments).

## Notes

- `app`, `api`, `www`, `mcp`, `metrics`, `internal` and `docs` stay **reserved slugs** in the api and the storefront: they protect the **path routes**
  (`<PLATFORM_DOMAIN>/app` would otherwise be a store). They no longer guard hostnames, because stores have none under the platform domain.
- Docker publishes ports by editing iptables itself, which **bypasses `ufw`**: put the firewall rules in the provider's firewall (or in the `DOCKER-USER` chain), not only in `ufw`.
  Default path: 80/tcp, 443/tcp and 443/udp open to the world, SSH from your address only. Proxy variant: 80/443 from Cloudflare's ranges only ([deploy](../docs/deploy.md#3-vps-compose-caddy-lets-encrypt)).
- Let's Encrypt staging: `ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory` in `compose/.env` for dry runs (rate limits and the full list: [deploy](../docs/deploy.md#lets-encrypt-prerequisites)).
