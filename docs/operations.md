# Operations

How to watch Ponteguai in production and what to do when it breaks. The api's **hardening phase** (liveness/readiness,
Prometheus metrics, Sentry, structured JSON logs, Redis limits, durable AI queue) is in its code and is described as it
is; none of it has been exercised here against live services, so confirm each item in staging. Thresholds are starting
points to tune after a month of real traffic, not measured values.

## 1. Monitoring

### Health

| Service | Probe | Meaning |
|---|---|---|
| api | `GET /health/live` (alias `GET /health`) | Liveness: the process answers. Never touches dependencies, so a database outage does not restart the api. Used by the image `HEALTHCHECK` and compose |
| api | `GET /health/ready` | Readiness: database, Redis (when configured) and migrations checks, each bounded by `HEALTH_CHECK_TIMEOUT_MS`; **503** when not ready, with the per-check result in the body. For traffic routing and uptime alerts, not for restarts |
| dashboard | `GET /api/health` | Liveness (served by Vercel; the compose container under `selfhost-frontends` answers the same path) |
| storefront | `GET /api/health` | Liveness; bypasses host resolution and never calls the api, so it works for any `Host` (Vercel; the platform host `https://<domain>/api/health`) |
| docs | `GET /` | A static page (Vercel); the docs Docker fallback also has `/healthz` |
| mcp | `GET /health` | Liveness |
| caddy | admin API on `127.0.0.1:2019` (compose healthcheck) | Config loaded |
| postgres/redis | `pg_isready` / `redis-cli ping` | Compose healthchecks (local, or the `redis` profile) |

Liveness decides restarts; readiness decides whether to send traffic and whether to page. An external uptime monitor
should probe the **public** URLs (through DNS and TLS): `https://api.<domain>/health/live` and `/health/ready`,
`https://app.<domain>`, `https://<domain>/api/health`, `https://docs.<domain>`, `https://mcp.<domain>/health`, one real store
(`https://<domain>/<slug>`) and one custom domain. Probe from a network **outside Vercel** (and outside Cloudflare, if the proxy is on) (a third-party monitor), because they are dependencies of the answer. On shutdown (SIGTERM) the api drains for up to `SHUTDOWN_TIMEOUT_MS`:
keep Docker's `stop_grace_period` above it.

### Metrics

The api collects Prometheus metrics in memory but does **not** expose them: there is no `/metrics` endpoint and no token (the
public Caddy host also keeps answering 404 for that path). Watch the api through the health probes, Sentry, the logs and the
provider consoles below; exposing metrics again would be a code change.

### Errors

Sentry through `SENTRY_DSN` (`SENTRY_ENVIRONMENT`, `SENTRY_SAMPLE_RATE`, `SENTRY_TRACES_SAMPLE_RATE`; the release is the `version` of the api's `package.json`: bump
it per release). The api redacts secrets, tokens and base64 images centrally
before logging; check what reaches Sentry after enabling it.

### Logs

Containers on the VPS log to stdout (`json-file`, 3 x 10 MB rotation per service). Ship them to a searchable store (Loki, Datadog,
Better Stack, or `docker compose logs` plus `logrotate` as a minimum) and keep them 14-30 days. **The frontends' runtime logs live on Vercel** and are kept briefly (1 hour on Hobby, 1 day on Pro, per Vercel's plan comparison):
add a log drain (Pro) to the same store, or you will not have the evidence when a buyer reports an error from yesterday.

The api writes **JSON lines** (pino) at `LOG_LEVEL` (default `info`) with `service`, `version` (from the api's `package.json`), an ISO
timestamp, and the request id / tenant / user of the current request; everything passes through central redaction of
secrets, tokens, URLs with credentials and base64 data. The dashboard, storefront and MCP server log plain Next/Node output.
**Never** in logs, whatever the source: authorization headers, secret keys, webhook passwords, order tokens, LLM prompts with
customer text beyond what is needed, e-mail addresses or shipping addresses.

### External dashboards to watch

Stripe (Webhooks > attempts, failed invoices), Clerk (Webhooks > Message attempts), each tenant's Pagar.me delivery log
(for support cases), Supabase (Reports, Logs, backups), Evolution (instance states), provider consoles for e-mail and the
LLM (usage, quota), **Vercel** (Deployments, each project's Domains list, Usage and spend alerts, runtime logs) and **Cloudflare** (DNS and Email Routing; with the optional proxy on also Security events, SSL/TLS mode and the Origin CA certificate expiry you tracked yourself).

## 2. SLOs and alerts

Suggested SLOs (rolling 30 days):

| SLI | Target | Measured by |
|---|---|---|
| Storefront availability (public pages and checkout) | 99.5% | external probe on a store URL + `/v1/public/*` 5xx rate |
| Checkout success (orders created / valid attempts) | 99% | api metrics / logs |
| Public API latency p95 (`/v1/public/*`) | < 500 ms (excluding payment-link creation) | metrics |
| Billing webhook success (Stripe `invoice.created` answered 2xx within 10 s) | 99.9% | Stripe attempts |
| Payment webhook processing (Pagar.me events handled or deliberately ignored) | 99% | api outcomes |
| WhatsApp reply latency (inbound to reply, p95) | < 60 s after the debounce | AI queue metrics |
| Certificates | no platform hostname within 14 days of expiry without renewal (Caddy renews the Let's Encrypt certificates by itself: an alert means renewal is failing, [5.20](#520-certificate-not-issued-or-renewal-failing)); **only when the proxy is on**: the Cloudflare Origin CA certificate (no notification is sent: calendar it); tenant domains are Vercel's to renew | external TLS probe on `api.`, `mcp.` and one custom domain; your calendar |

Suggested alerts:

| Alert | Condition | Severity | First action |
|---|---|---|---|
| API down | uptime probe fails 3 min | Page | Compose status, logs, then [5.4](#54-database-connections-exhausted) |
| Readiness failing | `/health/ready` fails 3 min while `/health/live` passes | Page | Read the per-check body (database, redis, migrations) |
| Stripe webhook failing | any non-2xx on `invoice.created`, or 3 failures of any event | **Page** (fees and plans) | [5.1](#51-payment-webhooks-failing) |
| Pagar.me webhook failing | `5xx` outcomes > 2% over 15 min | Ticket, page if > 10% | [5.1](#51-payment-webhooks-failing) |
| 5xx rate | > 2% of requests for 10 min | Page | Logs, recent deploy, rollback |
| DB pool waiting | pool wait > 1 s p95 for 5 min, or `too many clients` errors | Page | [5.4](#54-database-connections-exhausted) |
| AI queue age | oldest `queued` job older than 5 min past its `run_after`, or any `dead` job | Ticket; page if > 30 min | [5.2](#52-ai-queue-backed-up-or-dead-jobs) |
| LLM errors | provider 4xx/5xx > 20% over 15 min | Ticket | Provider status, quota, key |
| Decryption failures | any failure to decrypt a stored secret for 5 min (api error logs) | Page | [5.5](#55-master_key-missing-wrong-or-lost) |
| Certificate | expiry < 14 days for `api.`/`mcp.` (Let's Encrypt renews at about 30 days left, so this means renewal is failing; with the proxy on, the Origin CA certificate: nobody warns you), or a tenant domain stuck `pending`/`failed` for days | Ticket | [5.20](#520-certificate-not-issued-or-renewal-failing), [5.3](#53-custom-domain-stuck-pending-or-failed) |
| Vercel API | `429`/`502` from domain calls, or the doctor's `vercel (custom domains)` check failing | Ticket; page if tenants cannot add domains for hours | [5.14](#514-vercel-api-errors-429-expired-or-rejected-token) |
| Rate-limit storm | many `429`s on `/v1/public/*` from a few client IPs (Vercel's) | Page if buyers are blocked | [5.17](#517-rate-limit-429-storms-from-shared-ips) |
| Disk | > 80% on the VPS | Ticket | Prune images, rotate logs |
| Backup | no successful backup in 26 h | Ticket | Fix the job; run a restore test |
| E-mail failover | one provider failing > 1 h | Ticket | Credentials, quota, provider status |
| Evolution | instance `disconnected` for a channel with traffic | Ticket to the tenant | Ask tenant to re-scan the QR |
| Refund pending | a refund `pending` for more than 24 h | Ticket | [5.6](#56-refund-stuck-pending-or-out-of-sync-with-pagarme) |
| Maintenance jobs | `storage-sweep` / `audit-purge` did not run or failed (no log line this week/month) | Ticket | [5.8](#58-orphan-uploads-sweep), [5.9](#59-audit-log-retention) |
| Platform admin activity | a suspension or unusual number of tenant reads by `platform_admin` actors | Review | [5.10](#510-platform-admin-access-control-and-rotation) |

## 3. On-call basics

- **Roles:** one primary on-call and one backup; the primary acknowledges within 15 minutes for pages.
- **Severity:** SEV1 = payments, billing or the storefront down for all tenants, or any suspected cross-tenant data exposure
  or secret leak; SEV2 = a feature down (WhatsApp, domains, AI) or one tenant fully blocked; SEV3 = degraded, workaround exists.
- **First 10 minutes:** acknowledge; check `docker compose ps` and recent deploys (`git log`, image tags); read the last 15
  minutes of `api`, `caddy` and the failing service logs (frontends: the Vercel deployment list and runtime logs); if a deploy correlates, **roll back first**
  ([deploy.md](deploy.md#rollback-and-migrations): Vercel Instant Rollback for a frontend, image tags for the api), debug later.
- **Access to have before you need it:** SSH to the VPS (key, not password), Supabase (SQL editor, owner credentials in the
  password manager), Stripe, Clerk, Cloudflare/DNS, **Vercel (team admin and the API token's owner)**, the registry, the secrets store, the Sentry/uptime tools.
- **Communication:** a status note to tenants for SEV1/SEV2 (status page or e-mail through the platform); do not paste
  secrets or customer data in chat.
- **Security incidents:** a suspected leak of `MASTER_KEY`, a Pagar.me key or database access means rotation
  ([env-matrix](env-matrix.md#secrets-inventory)) and, for personal data, the legal process in section 6.
- **After:** a short blameless write-up within 3 days: timeline, impact, cause, what detected it, fixes, follow-ups.

## 4. Backups

Policy and restore procedure: [deploy.md](deploy.md#backup-and-restore). Operationally: confirm every night that the dump
job succeeded and its size is plausible, test a restore monthly, keep the `MASTER_KEY` backup separate, and review who can access
the backups. A backup that was never restored is not a backup.

## 5. Incident playbooks

### 5.1 Payment webhooks failing

**Two different cases.**

*Stripe (platform billing)* - impact: subscription state stale, and **renewal fee lines missing**: Stripe waits for the
`invoice.created` response before finalizing; if the endpoint keeps failing the invoice finalizes without the fee.
1. Stripe > Developers > Webhooks > the endpoint > attempts: status codes and response bodies. `handled:false` with a
   `reason` is not a failure (`duplicate`, `not_a_renewal`, `unknown_customer`, `invoice_not_editable`...).
2. `401 Invalid Stripe signature` > the signing secret changed or the wrong mode: update `STRIPE_WEBHOOK_SECRET`, restart `api`.
   `404` > billing is disabled (`STRIPE_SECRET_KEY` empty) so the endpoint does not exist. `5xx`/timeouts > api or DB down, see 5.4.
3. After fixing, **resend** failed events from Stripe (the handler is idempotent, events are deduplicated by id and fees by
   invoice). Stripe retries automatically for up to three days in live mode.
4. If an invoice was finalized before recovery the api logs `invoice ... was already finalized; the fee ... carries over to
   the next renewal` and records nothing: **no action**, the window is billed next renewal. Tell finance if the delay matters.
5. Verify: `billing_fee_periods` has a row for each renewal invoice of the period; compare the count with Stripe's invoices.

*Pagar.me (tenants' sales)* - impact: orders stay `pending_payment` after the buyer paid.
1. Find the affected store/order. In the tenant's Pagar.me account check the webhook delivery log for the store's URL.
2. `401` > credentials changed (the tenant regenerated or the Pagar.me endpoint lost its Basic auth): regenerate in the dashboard
   and update Pagar.me. `5xx` > api down. No attempts at all > URL not public / `PUBLIC_API_URL` wrong / endpoint disabled on the Pagar.me side.
3. Reason `not_confirmed_by_provider`: the re-read status differs (race): it is retried by the provider. `unknown_order_code`:
   the payment was not created by a platform link.
4. Recover: ask the tenant to **resend** the events from Pagar.me; or staff mark the order paid manually after verifying it in
   Pagar.me (self-reported payments count toward the fee).
5. A paid payment for a cancelled order stays cancelled: tell the tenant to refund in Pagar.me.

### 5.2 AI queue backed up or dead jobs

The queue is the `ai_jobs` table (hardening phase, migration `0013_ai_jobs`, in the api's code when this was written;
confirm against its README after merge). A job means "answer this conversation": `queued` (also while waiting to retry with
backoff), `running` (claimed by a worker, `locked_by`/`locked_at`), `done`, `failed` (superseded by a newer job of the same
conversation) and `dead` (failed `max_attempts` times: staff were alerted, a person must act). Customers' messages are always
stored, so staff can answer or hand the conversation back while this is fixed. (The previous in-memory queue had no backlog
to inspect and lost pending turns on restart.)
1. Symptoms: customers get no reply; oldest `queued` job older than the debounce plus a few minutes; `dead` jobs; LLM errors.
2. Check the LLM provider first (status page, quota, `429`s, key valid): most backlogs are provider-side.
3. Check api health and the DB pool (5.4); long turns hold no DB transaction, but they do hold worker slots.
4. Inspect the table. `ai_jobs` has forced RLS, so run it inside a transaction with the right scope (the system scope if the
   table has a `app_is_system()` policy, otherwise one tenant at a time; check the migration):
   ```sql
   begin;
   select set_config('app.system', 'on', true);
   select status, count(*), min(run_after) as oldest, max(attempts) as max_attempts from ai_jobs group by status;
   select conversation_id, attempts, last_error from ai_jobs where status = 'dead' order by updated_at desc limit 20;
   commit;
   ```
   Poison jobs (a bad tool payload, an unsupported message) repeat the same `last_error`: fix the cause or let them die.
5. Mitigate: raise worker capacity only if the provider allows it (`AI_WORKER_CONCURRENCY`, default 2 per process); check
   `AI_JOB_MAX_ATTEMPTS`/backoff are not hiding a persistent failure; temporarily lower `DESIGN_AI_PER_HOUR` so design
   requests do not compete; for a prolonged outage tell tenants conversations are in manual mode.
6. Recover: after the cause is fixed, requeue dead jobs with the api's tooling if it provides any, otherwise a reviewed
   `update ai_jobs set status = 'queued', attempts = 0, run_after = now() where status = 'dead' and ...` for the
   affected conversations. Check that no customer receives duplicate replies (inbound messages are deduplicated by provider id).
7. If an agent loops or costs spike: disable the agent from the dashboard (tenant), lower or exhaust the key's **budget** in the Vercel AI Gateway, or remove `LLM_API_KEY` (all tenants:
   conversations are stored but not answered).
8. A tenant says the agent stopped answering and conversations land in "human" with the reason *limite mensal de respostas automáticas do plano*: its plan's `aiRepliesPerMonth` is used up
   (calendar month in Brazil). `GET /v1/admin/tenants/:id` shows `usage.aiReplies` against the limit; fix it by moving the tenant to a plan with more replies or raising the plan's limit (`PATCH /v1/admin/billing/plans/<id>`)
   (it applies at once). Nothing is queued: staff must put the conversations back to `ai` afterwards. The design studio answers `402 plan_limit_reached` the same way for `designRunsPerMonth`.

### 5.3 Custom domain stuck pending or failed

Symptom: a tenant says "my domain does not work": the dashboard shows the domain as `pending` for days or as `failed`, or the browser shows a certificate/`DNS_PROBE_FINISHED_NXDOMAIN`/"Invalid configuration" error on the tenant's own name.
Where to look: the dashboard (store > domains tab: status and reason), `GET /v1/stores/<id>/domains` (`status`, `statusReason`, `dnsInstructions`), the storefront project's **Settings > Domains** on Vercel and `dig`.

1. **Read the instructions the api returned** (they come from Vercel's recommended records for that hostname): a **subdomain** needs a `CNAME` to the value shown, an **apex** needs the `A` record(s) shown, and a name in use by another Vercel account needs a **TXT** at `_vercel.<apex>` first.
   Compare with the public DNS: `dig +short CNAME <host>`, `dig +short A <apex>`, `dig +short TXT _vercel.<apex>`. Typical mistakes: the full hostname in the record name (`www.cliente.com.br` instead of `www`, depends on the DNS panel),
   an old record still there (an `A` plus the `CNAME`, a leftover record to the **former** target `cdn.<domain>`, which no longer exists), a trailing dot dropped from the value, an `AAAA` record (Vercel does not support IPv6 for custom domains), a proxied (orange-cloud) record at the tenant's own Cloudflare account hiding the target, a CAA record that does not allow Vercel's CA.
2. **Propagation**: new records usually show within minutes, but a high TTL on the previous record keeps the old answer cached for that long (Vercel's page quotes 24-48 h for nameserver changes). The tenant presses the verify button in the dashboard; the api asks Vercel again. Pressing it every second does not help, and Vercel limits verifications (50/hour per team, [5.14](#514-vercel-api-errors-429-expired-or-rejected-token)).
3. **`pending` with a TXT instruction**: the hostname is (or was) used on another Vercel account, so Vercel wants proof of ownership: see [5.15](#515-a-tenants-domain-is-held-by-another-vercel-account).
4. **`pending` although the records are right**: open the domain in the Vercel project. *Invalid Configuration* = Vercel still sees conflicting `A`/`CNAME` records for that name (use `dig` against several resolvers); *Valid Configuration* but still `pending` in the api = press the verify button once more (the api only marks it `active` when Vercel reports it verified **and** not misconfigured);
   a domain missing from the Vercel project (removed by hand) is re-attached by verify.
5. **`failed`**: Vercel refused the name (invalid hostname, or held by another project of **our** account). `statusReason` says which, in fixed wording. Delete the domain in the dashboard (it detaches it from Vercel) and add it again after fixing the cause; for "held by another project" find that project in Vercel before anything else.
6. **Certificate error only**: Vercel issues the certificate after DNS validates. Missing CAA permission is the commonest cause (Vercel's troubleshooting page); a recently changed nameserver, too. Wait a few minutes after DNS is valid; if the project shows the certificate as failed, remove and re-add the domain.
7. **Adding fails**: `422 ... not enabled on this deployment` = the Vercel variables are missing in production ([deploy](deploy.md#vercel-api-token-and-project-id-for-the-api)); `429` / `502`: [5.14](#514-vercel-api-errors-429-expired-or-rejected-token).
8. **The store loads but is wrong or "not found"**: the domain is `active` but the storefront cannot resolve it: the api answers `404` for suspended tenants ([5.7](#57-suspended-tenant-support-flow)); check `PLATFORM_DOMAIN` is identical on the api and the storefront project, and that the storefront's `API_URL` is right.
9. Workaround while it is being fixed: the store keeps working at `https://<domain>/<slug>`.

### 5.4 Database connections exhausted

Symptoms: `too many clients`/`remaining connection slots`, `timeout exceeded when trying to connect` (the pool waits 5 s),
`query_timeout`, rising latency, readiness failing.
1. Supabase > Reports > Database: connections by role/application; `select count(*), state from pg_stat_activity group by 2;`.
   Look for `idle in transaction` (long-held transactions) and long queries (`statement_timeout` is 30 s for `platform_app`).
2. Confirm `DATABASE_URL` uses the **transaction pooler (6543)**; a direct (5432) runtime URL multiplies connections.
3. Replicas x `DATABASE_POOL_MAX` against the pooler's client limit: lower the pool or the replicas; do not raise Postgres limits blindly.
4. Check for a stuck migration (it holds an advisory lock and DDL locks): `select * from pg_locks where granted = false;`.
5. Mitigate: restart `api` (drops stale clients); terminate runaway sessions (`pg_terminate_backend`) of `platform_app`; scale
   the Supabase compute tier; rate-limit abusive clients at Caddy.
6. Afterwards: find the slow query (Supabase Query Performance), add an index through an expand migration
   ([deploy.md](deploy.md#rollback-and-migrations)).

### 5.5 `MASTER_KEY` missing, wrong or lost

`MASTER_KEY` (with `MASTER_KEY_ID`) is the only key that unwraps the data keys of the stored gateway secrets; it lives in the api's environment
(`compose/.env`). The api does not start without it. A changed or restored-from-the-wrong-place value makes every stored secret unreadable.
Impact: every operation that decrypts a secret fails: creating payment links, reading stored gateway credentials,
Pagar.me webhook confirmation (the order is re-read with the tenant's key). Checkout still creates orders (`paymentIssue =
gateway_error`) and buyers can use the tracking page; Stripe billing, WhatsApp and catalog are unaffected.
1. Confirm it is a decryption problem: the api logs show decryption failures (not a Pagar.me rejection). Check whether `MASTER_KEY` or
   `MASTER_KEY_ID` in `compose/.env` changed recently (a bad edit, a restore, a new host).
2. Put back the original `MASTER_KEY` and `MASTER_KEY_ID` from the separate backup and restart the api (`docker compose up -d api`).
   Verify that every credential reads again: `docker compose run --rm --no-deps api node dist/cli/credentials-backfill-mode.js --dry-run` exits `1` when one cannot be decrypted.
3. After recovery: replay failed Pagar.me events; check that no tenant sees `Pagar.me rejected the stored credentials` that
   is really a decryption error.
4. **No backup of the original value: the stored gateway keys and webhook secrets cannot be recovered.** Set a new `MASTER_KEY`, restart,
   and have every tenant save its Pagar.me key again in the dashboard (saving generates a new webhook password: update the Pagar.me webhook as in
   [5.24](#524-a-tenant-says-revenue-is-lower-than-expected)); rotate the keys at the provider if exposure is suspected. Do not mark orders paid manually
   without verifying in Pagar.me.
5. Prevention: keep a copy of `MASTER_KEY`/`MASTER_KEY_ID` apart from the database backups and from the VPS ([deploy](deploy.md#backup-and-restore)); restrict who can read `compose/.env`.

### 5.6 Refund stuck pending or out of sync with Pagar.me

How refunds work (api README, *Refunds*): `POST /v1/orders/:id/refunds` (owner/admin, required `Idempotency-Key`) calls Pagar.me
`DELETE /charges/{id}` with the tenant's key. **Cards** answer synchronously (`succeeded`). **Pix and other methods may answer
`pending_refund`**: the refund stays `pending` (its amount is reserved) until the `charge.refunded` or
`charge.partial_canceled` webhook arrives; the webhook never trusts its payload, it re-reads the order from Pagar.me and
brings our refunds in line with the **absolute canceled total** (money returned directly in the Pagar.me dashboard is recorded as an
`external` refund). **Boleto and orders paid outside the gateway** cannot be refunded through the api (`422 refund_not_supported`):
the operator refunds at the bank and records `"manual": true`.
1. Symptoms: a refund `pending` for hours; the order shows less `refundedCents` than the tenant says; buyer not e-mailed; `502 gateway_error`.
2. Collect: `GET /v1/orders/<id>/refunds` (status, amount, source); the audit trail
   `GET /v1/audit-logs?entityId=<order id>&action=order.refund` (`requested`, `succeeded`, `failed`); the charge in the tenant's Pagar.me
   (status, `canceled_amount`, last transaction); the store's webhook delivery log in Pagar.me; api logs for the webhook outcome.
3. **Pagar.me shows the money returned, our refund is pending:** the event never arrived or was rejected. Check that the endpoint has
   `charge.refunded` **and** `charge.partial_canceled` enabled and its Basic auth is right (401 = credentials changed:
   regenerate in the dashboard and update Pagar.me); `5xx` = api down. Ask the tenant to **resend** the event; any later event for
   the order also reconciles it. Do **not** record a `manual` refund for money Pagar.me already returned: it would count twice.
4. **Pagar.me still pending or refused, and the refund stays `pending`:** wait for the provider first (Pix refunds can take time). A refusal
   that never produces an event leaves the amount reserved and blocks further refunds. Use the platform-admin tool (admin allowlist only, every
   call audited, idempotent; a dashboard screen "Reembolsos pendentes" is coming under `/admin`):
   - `GET /v1/admin/refunds?status=pending`: each item has `resolvable`, which becomes true **15 minutes** after the refund was created.
   - `POST /v1/admin/refunds/<id>/resolve` with `{"outcome": "succeeded" | "failed", "note": "<3-300 characters>"}`. Answers: `422` when the refund is
     too young, `409` when it was already resolved with the **opposite** outcome, and the same call again with the same outcome is a no-op.
   - **It does not consult the gateway.** Verify the charge in the **tenant's Pagar.me dashboard first** (canceled amount, last transaction) and write
     what you saw in the note (ticket id, charge id). `succeeded` = the money did go back; `failed` = it did not and the reserved amount is released.
   - If the gateway later reports money for a refund you resolved as `failed`, the webhook records it as an **`external`** refund, so nothing is lost
     or counted twice; an unnoticed wrong `succeeded` is not self-correcting: re-check before choosing.
   - Afterwards confirm `GET /v1/orders/<id>/refunds` (tenant side) and the audit entry; tell the tenant what was decided.
5. `409` on retry = the same `Idempotency-Key` with another amount/reason; use a new key only for a genuinely new refund.
   `422 business_rule_violation`: unpaid order, over-refund, nothing left, or the tenant has no Pagar.me credentials.
6. Billing impact: the revenue-fee base is `total - refunded`; a refund **after** a renewal invoice is **not** clawed back (the
   ledger keeps what was invoiced). Tell finance if a tenant disputes a fee.

### 5.7 Suspended tenant: support flow

Suspension (`POST /v1/admin/tenants/:id/suspend` with a required reason) is reversible and has these effects: the dashboard
api answers `403 tenant_suspended` (except `GET /billing`) **and the response carries `details.reason`, which the tenant SEES in the dashboard**;
the tenant's storefront, order pages and **custom domains answer 404**
(resolution joins the tenant; cached answers last up to 60 s); checkout is blocked; the AI worker does not claim its jobs (they run
again after reinstating); buyer e-mails are skipped; **Stripe billing is unchanged** (the subscription keeps renewing).
1. A tenant writing in ("my store is down", "I cannot log in"): confirm the identity through the owner's account e-mail; look at the
   tenant in the admin API (`GET /v1/admin/tenants/<id>`: status, reason, recent audit entries; this read is itself audited in the
   tenant's trail as `admin.tenant.viewed`). **There is no impersonation by design**: never ask for credentials or sessions.
2. Read the recorded reason and who suspended (`GET /v1/admin/audit-logs?tenantId=<id>&action=admin.tenant`). If it was a mistake or
   the cause is resolved, `POST /v1/admin/tenants/<id>/unsuspend` with a reason (409 if it is not suspended).
3. **Write the suspension reason as a message to the customer** (3-500 characters): it is shown to the tenant verbatim, so state what happened and what
   they must do ("Pagamentos contestados: responda ao e-mail do suporte para reativar"), in the tenant's language (pt-BR), with no internal notes, other customers'
   data or accusations you cannot back. Put internal detail in the ticket, not in the reason. Buyers see a 404, so tell the tenant when it is back. Log the ticket.
4. After unsuspending: the storefront returns within about a minute, queued AI jobs resume (check `ai_jobs` for dead ones, 5.2),
   and WhatsApp conversations that waited can be answered by staff.
5. Commercial side: decide with finance whether to pause the Stripe subscription while suspended, since the system does not.
6. Abuse (fraud, illegal goods): suspend first, then handle account closure and data retention with counsel (section 6).

### 5.8 Orphan uploads sweep

Images are uploaded straight to the bucket with signed URLs; those never attached to a product or store logo, or replaced later, are
orphans. `storage-sweep` (weekly job, [deploy.md](deploy.md#operate)) lists the bucket and deletes only objects that are
**unreferenced** by any product `imageUrls` or store `logoUrl`, **older than 24 hours** (`--older-than`) and **shaped like this api's
keys**. It refuses to delete when it finds **no reference at all** (probably the wrong database) unless `--allow-empty-references`.
1. Before the first `--apply`, read several **dry-run** reports: the count of orphans should be small and plausible.
2. A run failing: `SUPABASE_URL`/service-role key rotated (update the secret), bucket renamed (`STORAGE_BUCKET`), Supabase outage;
   run `docker compose run --rm --no-deps api node dist/cli/doctor.js` to see the storage check.
3. Customers report broken images after a sweep: the object was deleted and Supabase Storage has no undelete here, so the tenant
   must re-upload. Investigate why it looked unreferenced (an image URL stored somewhere the sweep does not read, a
   very recent upload: lower risk with a larger `--older-than`), and **stop the cron** until understood.
4. Bucket growing anyway: check for non-orphans (large originals), `UPLOAD_MAX_BYTES`, and the per-store upload rate limit;
   there is no per-plan storage quota.
5. Security: the service-role key is the most sensitive Supabase secret (rotate per the [inventory](env-matrix.md#secrets-inventory));
   the bucket must stay limited to the four image MIME types and the size limit (`storage-setup` re-applies them).

### 5.9 Audit log retention

Every state change (dashboard api, provider webhooks, platform staff) is appended to `audit_logs` **in the same transaction** as the
change, so an entry exists if and only if the change committed. The runtime role can only `SELECT` and `INSERT`; a trigger refuses
`UPDATE`/`DELETE`/`TRUNCATE` for every role. The **only exit is the retention job**: `audit-purge` run with the **owner role**
(`DATABASE_MIGRATION_URL`), dry-run by default.
1. Policy: `AUDIT_RETENTION_DAYS` (default 730, range 30-3650) or `--older-than-days=N`. Choose with counsel (section 6): long enough
   for fraud/chargeback disputes and security investigations, short enough to be defensible under LGPD.
2. Monthly: `docker compose --profile maintenance run --rm -T audit-purge` (dry run: prints how many entries match), then `--apply`
   (batches of 1000). Keep the output. A failed run leaves the log intact; fix and rerun.
3. **Backups keep purged entries until they expire** and the database size can only shrink by purging: watch `audit_logs` growth
   (rows per day times retention) in the Supabase size report; the table is an expected top consumer.
4. Reading: owners/admins see their tenant's trail at `GET /v1/audit-logs` and a CSV export (the export is itself audited); platform
   staff use `GET /v1/admin/audit-logs`. Entries hold actor label (a name or masked e-mail), IP and user agent, request id and the
   **field-level before/after** of allowlisted fields (`changes`); fields that are sensitive are listed by **name only**
   (`redactedFields`), never their values: **never** secrets, message bodies or customer contact data.
5. LGPD: audit entries are personal data (staff identifiers, IPs). They are not erasable per data subject (by design: append-only);
   state the legal basis (security/accountability) and the retention period in the policy and handle a deletion request by
   explaining it and, if counsel requires, anonymising through a reviewed owner-role procedure (the trigger will block it
   unless the purge flag is set: do not improvise).
6. If a purge removed something needed for a dispute: restore from a backup/PITR into a scratch project and export from there.

### 5.10 Platform admin: access control and rotation

The admin API (`/v1/admin/*`) answers **404 unless `PLATFORM_ADMIN_USER_IDS`** lists Clerk user ids; listed users still need a valid
Clerk session, send **no `x-tenant-id`**, and are rate limited per IP (120/min). They can read cross-tenant aggregates and the
audit log, suspend/unsuspend tenants, retry AI jobs and resolve stuck pending refunds (`/v1/admin/refunds`, no gateway check); they **cannot** read a tenant's customers or orders, and cannot
impersonate. Every write is audited as `actor_type = platform_admin`; reading a specific tenant is audited in the tenant's trail.
1. **Grant:** the person signs up in Clerk (production instance) with an e-mail on your company domain and **MFA enabled** (enforce it in
   Clerk); copy their user id (Clerk dashboard > Users); add it to `PLATFORM_ADMIN_USER_IDS`; `docker compose up -d api` (the list is
   read at boot); verify `GET /v1/admin/overview` answers 200 for them and 403 for a non-listed user.
2. **Revoke** (departure, role change): remove the id, restart the api, and revoke their Clerk sessions. After the restart their
   token gets 403. Confirm with a call.
3. **Review** every quarter and on every staff change: the list against the current staff; the last 90 days of
   `GET /v1/admin/audit-logs?actorType=platform_admin` for suspensions without a reason you recognise or unusual volumes of
   tenant reads (`admin.tenant.viewed`).
4. **Suspected compromise** of an admin account: remove the id and restart (admin API effectively off if the list is empty), revoke
   sessions in Clerk, review the audit entries of that actor, treat as SEV1 if tenants were suspended or data was read.
5. **Break glass:** with an empty list the whole admin API disappears (404): use it if something looks wrong while you investigate.
6. The admin screens will live inside the dashboard under `/admin` (not present yet when this was written): when they land, keep
   `/admin` behind the same allowlist (the api enforces it; hiding the menu is not security).
7. Treat `ENABLE_ADMIN_OPENAPI` as off in production: `GET /v1/openapi.json` documents the dashboard api and is not needed publicly.

### 5.11 Carrier webhook failures

The carrier seam is **manual-first**: operators type carrier, tracking code and estimate by hand, and no carrier gateway is
registered by default. Webhooks only exist once an integration is added in the api. `POST /webhooks/carriers/<code>` answers:
`404` for an unknown carrier **or a gateway without webhook support** (so on a default deployment every call is 404), `401` when
the signature does not verify against `CARRIER_WEBHOOK_SECRETS`, `429` when rate limited.
1. A carrier reports delivery failures: check which code (`<code>`) it posts to and that the api has a gateway registered for it (api
   README, *How to add a carrier integration*); a `404` is a configuration/registration problem, not an outage.
2. `401`: the secret in `CARRIER_WEBHOOK_SECRETS` (`{"<code>":{"<name>":"<secret>"}}`, 8+ chars each, otherwise the api does not boot) differs
   from the carrier console, or the body was altered before reaching the api (the signature covers the **raw** body; Caddy does not rewrite it).
3. Events are deduplicated by `(shipment, externalId)` and only move a shipment **forward** (a late "in transit" cannot undo "delivered"),
   so redelivery after an outage is safe: ask the carrier to resend.
4. Polling (`CARRIER_SYNC_INTERVAL_MS`, `CARRIER_SYNC_BATCH_SIZE`) needs per-tenant carrier credentials that have **no HTTP endpoint or UI yet**;
   tenants without credentials are skipped silently.
5. Fallback at any time: staff edit the shipment status and add timeline notes by hand; buyers get the shipped/delivered e-mails
   (`notifyBuyersOnShipment`, once per shipment and event). Tracking links are derived from the carrier catalog; several carriers have no verified
   deep link (the buyer sees the code only).
6. The provider metrics `ponteguai_provider_calls_total` do not include carriers today; use the api logs.

### 5.12 Other quick references

| Symptom | Likely cause | Action |
|---|---|---|
| Everyone gets 401 from the dashboard | `CLERK_AUTHORIZED_PARTIES`/JWT key changed, Clerk outage | Check Clerk status and api logs; [sandbox section 1](sandbox-validation.md#1-clerk) |
| Buyers get 429 | Real client IP not seen: `X-Frontend-Token` / `FRONTEND_TRUST_TOKEN` mismatch between the storefront and the api (storefront traffic), or `TRUST_PROXY_HOPS`/Caddy `real_ip` (browser traffic), or a flood | [5.17](#517-rate-limit-429-storms-from-shared-ips) |
| Store shows "not found" for a valid store | Host/`PLATFORM_DOMAIN` mismatch between api and storefront; api down (custom domains answer 503); **tenant suspended** | Compare both env values; check api; check the tenant status in the admin API ([5.7](#57-suspended-tenant-support-flow)) |
| Dashboard answers `403 tenant_suspended` | Tenant suspended by platform staff; the reason (`details.reason`) is shown to the tenant | [5.7](#57-suspended-tenant-support-flow) |
| Refund `pending` for more than 15 min after the gateway is clear | Missing refund webhook | [5.6](#56-refund-stuck-pending-or-out-of-sync-with-pagarme): `GET /v1/admin/refunds?status=pending`, then resolve |
| Image upload blocked in the browser (CSP) | Dashboard built without `NEXT_PUBLIC_STORAGE_ORIGIN` | Set it as a variable of the dashboard's Vercel project (the Supabase URL) and redeploy |
| Upload answers 503 | `STORAGE_PROVIDER` resolves to `none` (no `SUPABASE_URL`/service key) | Configure storage, run the doctor |
| Storefront shows API errors after changing the domain | `NEXT_PUBLIC_API_URL` baked into the deployment | Fix the variable on the storefront's Vercel project and redeploy |
| A request through the dashboard fails with `413` | A body above Vercel's 4.5 MB function limit (a large image posted to the design studio) | The dashboard downscales images client-side; an old tab or a custom client may not. Use a smaller image |
| A tenant's domain does not work | DNS records, propagation, ownership challenge | [5.3](#53-custom-domain-stuck-pending-or-failed) |
| E-mails missing | Provider failing, `EMAIL_FROM` unauthorized | Logs, provider console; failover order |
| WhatsApp channel disconnected | Phone logged out, Baileys session dropped | Tenant re-scans the QR in `/channels` |
| An AI client (Claude, Cursor, VS Code) loops on sign-in, or answers 401/421/5xx | Audience, URL or host mismatch; Clerk outage | [5.13](#513-ai-access-mcp-clients-cannot-connect-or-misbehave) |
| A tool answers `ai_access_disabled` / `tenant_suspended` / `rate_limited` | The company's owner has not enabled AI access / platform suspension / limits | [5.13](#513-ai-access-mcp-clients-cannot-connect-or-misbehave) |

### 5.13 AI access: MCP clients cannot connect or misbehave

The authenticated MCP server runs inside the api at `https://api.<domain>/mcp` (setup: [deploy.md](deploy.md#enable-ai-access-optional);
design: [architecture 3.9](architecture.md#39-ai-access-authenticated-mcp)). It is stateless: a client that "lost its session" has nothing to
resume, it just sends the next request. First triage, always:

```bash
docker compose run --rm --no-deps api node dist/cli/doctor.js        # `mcp server` line: PASS / WARN with the reason, prints the Clerk Dashboard steps
curl -sS https://api.$PLATFORM_DOMAIN/.well-known/oauth-protected-resource/mcp    # 200 JSON with `resource`; 404 = MCP_ENABLED is not true; 421 = Host mismatch
curl -isS -X POST https://api.$PLATFORM_DOMAIN/mcp -H 'content-type: application/json' -d '{}'   # 401 + WWW-Authenticate: Bearer resource_metadata="...", scope="profile"
```

| Symptom (what the user or client sees) | Cause | Fix |
|---|---|---|
| Client opens the browser, signs in, comes back and asks again (**401 loop**), or "invalid_token" after login | **Audience mismatch**: the access token's `aud` is not exactly `MCP_RESOURCE_URL`. Usual reasons: "Include Audience" is off in Clerk; the URL registered in *Agents â†’ MCP servers* differs from `MCP_RESOURCE_URL` (http vs https, trailing slash, another host, a staging URL); `CLERK_PUBLISHABLE_KEY` belongs to a different Clerk instance (test vs live) than the one that signed the user in; the client does not send the `resource` parameter (old client) | Make the three strings identical (Clerk entry, `MCP_RESOURCE_URL`, what the user typed in the client); turn **Include Audience** on; match the publishable key to `CLERK_SECRET_KEY`'s instance; update the client. The response body deliberately never says which check failed. Then the user **removes the connector and connects again** (clients cache the old registration and tokens) |
| 401 right after Clerk settings changed | Cached tokens issued before the change | Disconnect and reconnect from the client |
| `403 insufficient_scope` | The token lacks the `profile` scope | Reconnect; check the OAuth application's scopes in Clerk |
| **421** `misdirected_request` on `/mcp` or the metadata | The request's `Host` is not the host of `MCP_RESOURCE_URL`: a different hostname (an alias, a custom domain, `PUBLIC_API_URL` host used by mistake), another proxy (or, with the optional Cloudflare proxy on, a Cloudflare rule) rewriting `Host`, or `API_TRUST_PROXY_HOPS` not matching the chain (1 = Caddy only; 2 only with the Cloudflare proxy on; Caddy already collapses the client address into one value) | Use only the URL in `MCP_RESOURCE_URL`; make every proxy forward the original `Host`; fix `API_TRUST_PROXY_HOPS`. Never "fix" it by loosening the check: it is the DNS-rebinding guard |
| 404 on both URLs | `MCP_ENABLED` is not `true` in the running container (compose did not pass it, `api` not recreated) | Set it in `compose/.env`, `docker compose up -d api`, check `docker compose exec api printenv MCP_ENABLED` |
| **503/429 `{"error":"server_error"}`** without `WWW-Authenticate` | The identity provider (Clerk) could not be reached or rate-limited the api, or the database failed while loading the user. The api deliberately sends **no challenge** so clients keep their valid token instead of re-authenticating | Check [Clerk status](https://status.clerk.com) and the api logs; nothing to do on the clients; it recovers by itself. If it is the database, see 5.4. The dashboard is a separate path (session JWT, may work offline with `CLERK_JWT_KEY`) |
| 429 `rate_limited` with `Retry-After` on HTTP | Per-IP ceiling in front of authentication (600 requests/minute per client IP) | Wrong `API_TRUST_PROXY_HOPS` (every client shares Caddy's address), or one looping client: find it in the access logs |
| Tool result `rate_limited` | Per user **and** company limits: reads 120/min, writes 30/min (shared limiter; **writes are refused while Redis is down**, reads are allowed) | Tell the user to slow the agent down; check Redis ([5.4](#54-database-connections-exhausted) for pooling, `docker compose ps redis`) |
| 504 on a request | It ran longer than `MCP_REQUEST_TIMEOUT_MS` (default 30 s). A write tool that was already running **may still have completed** | Check the order/product before retrying; raise the timeout only with a reason (max 120 s; the edge waits 150 s) |
| Tool result `ai_access_disabled` | The company's owner has not enabled AI access (default off) or turned it off | The **owner** enables it in the dashboard; staff must not do it for them. `whoami` and `list_tenants` always work and show the state |
| Tool result `tenant_suspended` | Platform suspension ([5.7](#57-suspended-tenant-support-flow)); the message carries the reason the dashboard shows | Unsuspend per 5.7 |
| Tool result `forbidden` | The user's role lacks the permission (`support` cannot write catalog/orders/customers; only owner/admin touch store settings and themes). Roles are read on **every** call | Change the member's role in the dashboard: it applies to the next call |
| Tool result `tenant_required` / `no_company` / `tenant_not_found` | The user belongs to several companies and did not say which / none / an id that is not theirs | The client passes `tenantId` (see `list_tenants`) |
| `response_too_large`, `invalid_input` | Over 60,000 characters / a strict schema rejected a field | The agent should narrow the query (`limit` 1-50) or fix the arguments |
| `GET /mcp` answers 405 | Normal: the server is stateless and only accepts `POST` | None; clients that probe for an event stream continue with POST |
| Streaming/timeouts only through the edge | A proxy in front of Caddy buffers or cuts long requests | Keep the MCP route free of compression/buffering ([caddy/README.md](../caddy/README.md#authenticated-mcp-ai-access-on-the-api-host)) |

**Turn AI access off**

- **One company**: the owner switches it off in the dashboard (*Acesso por IA*), or `PATCH /v1/tenants/:id/ai-access` `{"enabled": false}` with
  an owner's session. Effective on the **next call** of every connected client (no token expires or is revoked: the check is per call);
  audited as `tenant.ai_access_changed`. Every tool except `whoami` and `list_tenants` then answers `ai_access_disabled`.
- **Everyone, immediately** (suspected abuse, a Clerk incident, a vulnerability): set `MCP_ENABLED=false` in `compose/.env` and
  `docker compose up -d api` (a few seconds; `/mcp` and the metadata answer 404). Company opt-ins are kept, so turning it back on restores them.
- **One person**: remove the member (or lower the role) in the dashboard, and revoke their sessions in Clerk. Role changes apply on the next call.
- There is **no environment switch that disables authentication**; do not build one.

**Audit AI actions.** Every change made through MCP is written to the audit trail in the same transaction as the change, with
`actor_type = mcp`, `actor_id` = the Clerk user id, `actor_label` = `<masked e-mail or user id> via <OAuth client id>` and the tool in the
summary (`... [MCP tool: update_product]`). They show up in the dashboard's *Atividade* for whoever can open it; through the API:
`GET /v1/audit-logs?actorType=mcp` (add `from`/`to`, `action`, `entityType` as needed). Reads are **not** audited (they are logged, below).
Logs: one `mcp tool call` line per call with tool, company, user, client id, duration and outcome, **never the arguments or buyer text**:
`docker compose logs api | grep "mcp tool call"`. Metrics: `ponteguai_mcp_tool_calls_total{tool,outcome}` and
`ponteguai_mcp_tool_duration_seconds{tool}`; alert on a sudden rise of `outcome` other than success for one `tool`, or of write tools
from one company. A destructive tool used in error (`update_order_status`, `update_theme`, `approve_order_request`,
`reject_order_request`) is undone by hand in the dashboard (cancelled orders cannot be reopened: tell the owner honestly).

**Privacy notes for AI access** (add to the DPA and the privacy policy; counsel decides the wording)

- An AI client reads whatever the signed-in user's role can read through the tools: buyers' names, phones, e-mails, shipping addresses,
  order notes and the text of off-catalog requests. Those results are sent to the **AI vendor the user chose** (Anthropic, Cursor and its
  model providers, GitHub/Microsoft or any other client) under **that vendor's** terms, not Ponteguai's. The owner accepts this when
  enabling AI access; say so in the dashboard copy, the terms and the onboarding.
- The platform does not choose or contract that vendor, so it is **not** one of Ponteguai's subprocessors; but it must be named in the
  tenant's own records as a recipient the tenant (controller) authorised, and the DPA should say that enabling AI access is the
  tenant's instruction to transfer data to the vendor of the user's choosing. Confirm this reading with counsel.
- Ponteguai's logs and audit entries never carry buyer text or tool arguments; tokens are never logged or returned.
- Buyer-written text is **untrusted** (prompt injection): tool results carry `untrusted: true` and a notice, and there is no tool that
  moves money, changes who has access or reads credentials, so the worst case is bounded to the shop's own data, audited under the user's name.
  Encourage owners to give AI access to least-privilege roles (`support`/`operator`) and to review what the AI changed in *Atividade*.

### 5.14 Vercel API errors: 429, expired or rejected token

Applies to adding, verifying and removing tenant domains (the api calls Vercel's REST API with `VERCEL_API_TOKEN` on the storefront project `VERCEL_PROJECT_ID`, `VERCEL_TEAM_ID` when it is a team project). Listing domains never contacts Vercel.

| Symptom (dashboard / api) | Cause | Action |
|---|---|---|
| `429 rate_limited` with `Retry-After` when adding or verifying | Vercel's per-team limits: about **100 additions, 50 verifications and 100 removals per hour** (Vercel's multi-tenant limits page) | Wait for `Retry-After`; if a bulk import or a script causes it, spread it out. Tenants pressing verify repeatedly consume the verification allowance for everybody |
| `502 gateway_error` ("contact support") on every domain call, doctor `vercel (custom domains)` FAIL | The token is **expired, revoked or lacks access** to the team/project (the api never prints Vercel's raw reply) | Create a new token (Vercel > Account Settings > Tokens, scope = the production team, with an expiry), put it in `compose/.env` as `VERCEL_API_TOKEN`, `docker compose up -d api`, run the doctor. Delete the old token in Vercel |
| `502` for a few minutes, then fine | Vercel API outage or timeout (10 s) | Wait; check Vercel's status page. Removal keeps the row listed, so it can simply be repeated |
| `422 ... not enabled on this deployment` | `VERCEL_API_TOKEN`/`VERCEL_PROJECT_ID` missing in production | [deploy](deploy.md#vercel-api-token-and-project-id-for-the-api) |
| doctor warns *Hobby plan* | The team is on Hobby (50 domains per project, non-commercial use) | Upgrade to Pro before onboarding tenants |
| Domain list on Vercel and in the database disagree | A hostname was removed on Vercel by hand, or the database was restored to an earlier point | Press verify on the tenant's domain: the api re-attaches a hostname Vercel lost. Do **not** delete entries from the Vercel project by hand |

Token rotation is planned work: put the expiry date in the calendar, create the new token before the old one expires, swap it on the VPS, check the doctor, then delete the old one. A leaked token (it can attach hostnames to the storefront project and read every project of the team) is rotated immediately and the project's domain list reviewed for names no tenant owns.

### 5.15 A tenant's domain is held by another Vercel account

Symptom: the domain stays `pending` and `dnsInstructions` starts with a **TXT** record (`_vercel.<apex>`), or the domain is `failed` with a "held by another project" reason.

1. **TXT challenge** (the name, or its apex, is in use on another Vercel account or team: often the tenant's own previous Vercel project, an agency or a former provider). Ask the tenant to publish the TXT value shown at `_vercel.<apex>` (each domain on the same apex has its own value, and several TXT records can coexist at `_vercel`), then press verify. This does **not** move the domain to our account; it only proves control so our project may serve it.
   If the tenant removes and re-adds the domain, Vercel generates a new value: tell them to update the record.
2. If the other account is the tenant's own, the cleaner fix is to remove the domain from that project first; the challenge then usually disappears.
3. **`failed` because it is held by another project of OUR account** (for example somebody added it by hand to the dashboard or docs project): find it in Vercel (team > Domains, or each project's Domains list), remove it there **only if you are sure it is not ours**, then delete and re-add it in the dashboard.
4. If the tenant does not control the name (a competitor's or a deceased registrant's), do not try to force it: the TXT proof is the control, and the support answer is "prove control of the domain". Never use Vercel's force-reassign on a name you did not verify.

### 5.16 Vercel outage: fall back to the VPS

Symptoms: `app.` and the storefront (which also serves the documentation) fail or error while `api.` is healthy (check Vercel's status page and a monitor that probes outside Vercel).

1. Decide: most Vercel incidents are short and partial. Fall back only when the outage is long (an hour or more) or Vercel suspended the account; the fallback is a DNS change and Caddy has to obtain Let's Encrypt certificates for the new names (rate limits apply), so it has its own risk.
2. What the fallback covers: `ponteguai.com.br/<slug>` and the documentation at the apex (the fallback storefront image includes it), `www.` and `app.`. What it does **not**: tenants' custom domains (their DNS points to Vercel, and the VPS has no certificate for them), new domains. Tell tenants with a custom domain that their stores are reachable at `ponteguai.com.br/<slug>` meanwhile.
3. Procedure: [deploy: Fallback](deploy.md#fallback-the-frontends-on-the-vps) (images built for the production domain, `COMPOSE_PROFILES=selfhost-frontends`, `CADDYFILE=../caddy/Caddyfile.selfhost`, Cloudflare records for the apex, `www` and `app` changed to the VPS IP, **DNS only**).
4. Rolling back: put the records back (DNS only, the Vercel values) and remove the profile. Keep a note of the original values before you edit them.
5. If the trigger was an account suspension, the domains API will not work either: adding domains answers `502` until the account is restored.

### 5.17 Rate-limit 429 storms from shared IPs

Symptom: many buyers get `429` on store pages or on public reads at the same time, the api's access log shows `429`s concentrated on a handful of client IPs that belong to Vercel (or to Cloudflare/your own Caddy), or a store goes down when a campaign starts.
Cause: the api cannot tell visitors apart, so they share one per-IP allowance. Two separate paths, two separate settings:

| Traffic | How the api identifies the buyer | What breaks it |
|---|---|---|
| Storefront **server** (SSR, host resolution, catalog reads; leaves from Vercel's shared egress addresses) | `X-Frontend-Token` = `FRONTEND_TRUST_TOKEN`; with `X-Client-Ip` the call counts in a **per-buyer** bucket; with the token but **no** `X-Client-Ip` it uses a separate, generous **shared** bucket of `FRONTEND_RATE_LIMIT_PER_MINUTE` (default 6000/min); without a valid token it is the per-IP limit (120/min) of the shared Vercel address | `FRONTEND_TRUST_TOKEN` different on the api and on the storefront project, missing on one of them, set in a `NEXT_PUBLIC_` variable by mistake (then not secret and not sent), set on the wrong Vercel environment (Preview vs Production), or the storefront not redeployed after changing it |
| Buyer's **browser** (quote, checkout, payment link, tracking) | The TCP peer: Caddy sends one `X-Forwarded-For` value (the peer's address) and ignores what the client sent; `TRUST_PROXY_HOPS=1`. **Only when the Cloudflare proxy is on:** `CF-Connecting-IP`, resolved by Caddy against Cloudflare's ranges; `TRUST_PROXY_HOPS=2` | `API_TRUST_PROXY_HOPS=0` (every buyer appears as Caddy's address); Docker hiding the client behind the bridge gateway (check with the [XFF test](sandbox-validation.md#edge-checks)); **only with the proxy on:** a stale Cloudflare ranges list in `Caddyfile.cloudflare` (every buyer appears as a Cloudflare address), or a record that is still DNS-only while the Caddyfile is the proxy variant |

Checks, in order:
1. The api logs at the time: which IPs are being limited? Vercel egress, Caddy's/Docker's gateway address, Cloudflare ranges (proxy on) or one abusive address?
2. `FRONTEND_TRUST_TOKEN` is **identical** on the api (`compose/.env`, applied with `docker compose up -d api`) and on the storefront Vercel project (Production), same length, no stray whitespace/newline; the storefront was **redeployed** after a change. The doctor does not see the storefront's value: compare lengths and the first characters out of band.
3. The storefront actually **sends** the header (its README names the variable and the call sites): inspect one server-side request from a Vercel runtime log, or a temporary log line in a preview deployment. `X-Frontend-Token` is sent on every server-side call; `X-Client-Ip` only on per-buyer dynamic calls (catalog search, design preview).
4. The generous shared bucket: `FRONTEND_RATE_LIMIT_PER_MINUTE` (default 6000). If a legitimate campaign exceeds it, raise it (api `.env`, `docker compose up -d api`); it is a ceiling for **all** storefront server calls without a buyer address together, so size it by peak page views per minute, not per buyer.
5. The `X-Forwarded-For` test passes ([sandbox-validation](sandbox-validation.md#edge-checks)): a forged value is ignored and the log shows your real address. Only with the proxy on: Caddy trusts the current Cloudflare ranges ([caddy/README](../caddy/README.md#real-client-ip)).
6. Unknown-product lookups from catalog pages use the shared egress address and are the usual source of abuse: add the **Vercel WAF rate-limit rule** recommended in [deploy](deploy.md#abuse-protection-on-the-storefront-recommended). A flood from one real address is limited per IP by the api as designed.

Do not "fix" a storm by disabling rate limiting or by loosening the trust check: the token and the address are what keeps one visitor from using everyone's allowance.

### 5.18 Rotating FRONTEND_TRUST_TOKEN

The token is a shared secret: whoever holds it chooses the IP the api counts. Rotate on suspicion of a leak, when someone with access to the Vercel project or the VPS leaves, and at a regular cadence you decide.

1. Generate a new value: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` (the api requires 32 characters or more).
2. The api accepts **one** value, so the two sides cannot be switched atomically: during the gap the storefront's token does not match and the api ignores its headers (calls fall to the per-IP limit of the shared Vercel address; with the generous bucket that is the worst case until the storefront catches up, and a campaign peak is the risky moment). Do it in a quiet period:
   a. set the new value on the storefront Vercel project (Production) **without** redeploying yet;
   b. update `compose/.env` on the VPS and `docker compose up -d api` (the api restarts; the old token no longer works);
   c. immediately redeploy the storefront (or promote a new deployment) so it sends the new value.
   Gap: the time between b and c, in practice a couple of minutes.
3. Verify: a request through the storefront no longer produces `429`s from shared addresses; the api logs show different client IPs for different buyers.
4. Update the secrets inventory / password manager and delete the old value everywhere (Vercel's variable history, shell history, chat).

### 5.19 Announcing a custom-domain reset

**Not needed for a first deploy: no custom domain exists yet.** This is the plan for the day a change forces existing custom domains back to **`pending`** (for example moving them to another hosting provider, as happened during development when they moved to Vercel): the hostnames are not attached to the new provider yet and the CNAME target is new, so **their stores stop resolving on the custom domain from the moment the change runs, until the tenant updates DNS and presses verify**. The store keeps working at `https://<domain>/<slug>`.

Before deploying such a change:
1. List the affected tenants (platform admin domains list, or `select tenant_id, store_id, hostname from store_domains where status = 'active'` as the owner role before the change; keep the result).
2. Send the announcement a few days ahead and again on the day (template below), by e-mail through the platform's own providers or the tenant's contact; mention the support channel you actually have.
3. Lower the TTL of the tenant's records if they ask how: the sooner the old record expires from caches, the sooner the new one is seen. They need not delete the old `cdn.` CNAME first, but must **replace** it (a name cannot hold both the old and new CNAME).
4. Right after the deploy, add Vercel's quota to your mental budget: every tenant that presses verify consumes one of the **50 verifications per hour** of the team (Vercel's limits page): expect a queue if you have many domains, and answer `429`s with patience ([5.14](#514-vercel-api-errors-429-expired-or-rejected-token)).
5. Track the migration of each domain until `active` and chase the stragglers.

Template (adapt):

> **Action needed to keep your own domain on your store.** We are moving the hosting of custom domains. On *date* your domain *<hostname>* will show as "pending" in the dashboard (Store > Domains) and your store will be reachable at *ponteguai.com.br/<your slug>* until you update the DNS records. Open that screen, create the records it shows (a CNAME for a subdomain such as `www`, or an A record for the bare domain, and sometimes a TXT) replacing the old CNAME, and press the verify button. It usually takes minutes, but DNS can take hours to propagate.

### 5.20 Certificate not issued or renewal failing

Applies to the default edge (DNS-only records, Let's Encrypt through Caddy). Symptoms: browsers or AI clients report a certificate error on `api.`/`mcp.`, `curl -vI` shows an expired or self-signed ("Caddy Local Authority") certificate, the external TLS probe alerts, or `docker compose logs caddy` repeats `could not get certificate` / `obtaining certificate` errors.

1. Read the reason: `docker compose logs --since 24h caddy | grep -i 'acme\|certificate\|error'`. The ACME error names the failed challenge (`connection refused`, `timeout`, `NXDOMAIN`, `unauthorized`, `rateLimited`).
2. **DNS**: `dig +short api.ponteguai.com.br @1.1.1.1` must return the VPS IP, and the Cloudflare records must be **DNS only (grey)**. A proxied (orange) record makes validation go through Cloudflare, which this edge does not support (see 5.22).
3. **Ports**: 80/tcp and 443 (tcp and udp) reachable from the internet (the provider's firewall, not only `ufw`: Docker bypasses it); from an outside machine `curl -sI http://api.ponteguai.com.br/` must reach Caddy (a redirect to HTTPS). If the firewall was narrowed to Cloudflare's ranges for the proxy variant, either the records must be orange and Caddy on `Caddyfile.cloudflare`, or the ranges rule must go ([rollback](deploy.md#back-to-dns-only-rollback)).
4. **CAA** records must allow `letsencrypt.org`; the `ACME_EMAIL` must be set; `ACME_CA` must be empty (or the production directory), not the staging one: a staging certificate looks "untrusted" to every client.
5. Another process on 80/443 on the host, or `caddy_data` not mounted (check `docker compose config | grep -A2 caddy_data`): Caddy then starts from scratch on every container recreation and re-issues, which feeds 5.21.
6. After fixing the cause, `docker compose restart caddy` and watch the logs; Caddy retries by itself with backoff and renews about 30 days before expiry, so a failure that began a few weeks ago is the time you have left. The existing certificate keeps serving until it expires.
7. Last resort when the certificate is already expired and the rate limit blocks a new one: put the records in the proxy variant ([deploy](deploy.md#turn-on-the-cloudflare-proxy-optional): the Origin CA certificate does not depend on Let's Encrypt), which also buys time.

### 5.21 Let's Encrypt rate limit hit

Symptom: Caddy logs `rateLimited` / `too many certificates (5) already issued for this exact set of identifiers in the last 168h0m0s` (or the registered-domain / failed-validation equivalents), after a rebuild, a wiped `caddy_data`, a restart loop or repeated failed validations.

1. **Do not** keep restarting Caddy or deleting its volume: each attempt can consume more allowance (failed validations are limited to 5 per identifier per account per hour; 5 certificates per exact set of identifiers per 7 days; 50 per registered domain per 7 days). The limits and refill rates are on <https://letsencrypt.org/docs/rate-limits/> (checked 2026-12-09; re-read the page, they change). Nothing resets them on request for the exact-set limit.
2. If a valid certificate is still in `caddy_data`, nothing is broken: Caddy keeps serving it. Fix the cause (usually 5.20), and wait for the refill (the log line says when you can retry).
3. If there is no usable certificate and you cannot wait: temporarily change the set of identifiers (the workaround Let's Encrypt describes: add a name to the certificate, for example an extra site name; new orders still count against the per-domain and per-account limits), or use the proxy variant ([deploy](deploy.md#turn-on-the-cloudflare-proxy-optional)), whose Origin CA certificate does not touch Let's Encrypt.
4. Prevent it: use the **staging CA** (`ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory`) for every dry run and rehearsal, back up `caddy_data` ([deploy](deploy.md#operate)), never `docker compose down -v`.

### 5.22 Origin IP exposed, DDoS or scanning: turn the Cloudflare proxy on

Symptoms: floods or scans against the VPS address (provider abuse notice, CPU/bandwidth spikes, many requests from many addresses that the api's per-IP limits do not absorb), or the origin IP is being used to bypass your rules. With DNS-only records nothing absorbs the traffic before Caddy; the origin IP is public by design.

1. Confirm it is hostile traffic, not a campaign: the Caddy/api access logs, the provider's traffic graphs, the per-IP `429` counts ([5.17](#517-rate-limit-429-storms-from-shared-ips)).
2. Quick mitigations first (minutes): block the offending addresses or ranges at the provider's firewall; ask the provider about their DDoS protection; keep the api's per-IP limits as they are.
3. To put Cloudflare in front, follow the runbook [Turn on the Cloudflare proxy](deploy.md#turn-on-the-cloudflare-proxy-optional) (records orange, Full (strict), Origin CA certificate, `Caddyfile.cloudflare`, firewall to Cloudflare's ranges, `TRUST_PROXY_HOPS=2`, WAF skip rules for the webhook senders). Read its timeout notes first: the 125 s limit affects the AI design suggestion.
4. After the flip the **old origin IP stays known** to the attacker: if the attack continues against the IP directly, the firewall restriction (step 6 of the runbook) is what stops it; if it still does, ask the provider for a new address (and change the `A` records).
5. Everything in these runbooks that mentions Cloudflare Security events, `cf-ray` or Cloudflare's IP ranges applies **only once the proxy is on**.

### 5.23 Orders counted and not counted in the fee base

Rule (api README, "Store test mode" and "Billing"): the platform fee base of a period is the sum of `total - refunded` of **live** orders (`orders.is_test = false`) whose `paid_at` falls in the period, excluding cancelled orders and orders with a fully refunded payment. **Test orders never count**; a period with only test orders is waived like any zero-revenue period. The same exclusion applies to the dashboard revenue and the admin GMV.
`is_test` is decided once, when the order is created, from the store's mode at that moment (`sk_test_` key = `test`), and never changes: switching keys does not reclassify history.

Check a tenant (platform admin session token, **no** `x-tenant-id`; the read is audited as `admin.tenant.viewed`):

```bash
curl -s -H "Authorization: Bearer $ADMIN_SESSION_TOKEN" https://api.ponteguai.com.br/v1/admin/tenants/$TENANT_ID
```

- `stores[].paymentsMode`: `test` (the saved key is a sandbox key, new orders are test orders), `live`, or `none` (no credentials: orders are live and have no online payment).
- `stores[].testOrders` and the top-level `testOrders`: how many test orders exist (all statuses). The live GMV by month (last 6) is what counts toward the fee; test orders are not in it.
- `GET /v1/admin/billing/fee-periods` shows what was invoiced for a period (`revenueCents`, status `waived` for no revenue); `GET /v1/admin/overview` has `orders.testLast7d` for a platform-wide sense of rehearsal traffic.
- Individual orders are **not** readable by platform staff (by design: no tenant orders in the admin API). To compare a figure line by line, ask the tenant (owner or admin) to use **Pedidos** with the filter *só reais* / *só de teste* (API: `GET /v1/orders?test=exclude|only`) and to read **Início**.
- `GET /v1/admin/audit-logs?tenantId=<id>` shows the key switches: `gateway_credentials.saved` entries carry `mode: { before, after }` and when/who.

**Manual orders are operator-asserted.** Orders created by staff (dashboard or authenticated MCP), from approved order requests, or in stores without credentials are always live: a manual order is a statement by the tenant that a real sale happened, so it counts in the fee base exactly like before (marking one paid is self-reported, see the billing notes). This cannot be used to bypass the fee (it is the opposite: a manual order can never be hidden as a test, and a test order cannot be "promoted"), and every creation and status change is audited under the member's name or the MCP actor. If a tenant has a long-lived store in test mode (`paymentsMode: test`) and many manually paid orders, ask what is going on: real sales settled outside the gateway are the tenant's own bookkeeping, and they do count.

### 5.24 A tenant says revenue is lower than expected

Typical cause: the store is in **test mode**, or its orders were placed in test mode. Walk through, in this order:

1. `GET /v1/admin/tenants/<id>` ([5.23](#523-orders-counted-and-not-counted-in-the-fee-base)): is the store `paymentsMode: test`? Then every order placed through the storefront (and the WhatsApp agent) is a test order, with no real payment and no revenue; the tenant must save the production key (any key that does not start with `sk_test_`) in the dashboard **Pagamentos** tab and update the Pagar.me webhook (saving generates a new webhook password).
2. The store is `live` now but the missing orders are older: orders placed while it was in test mode keep `isTest` forever and never count. The tenant sees them with the **Teste** badge and the filter *só de teste*. There is no supported way to reclassify them; do not edit `orders.is_test` by hand as a routine (the flag is a snapshot that the fee, revenue and GMV rely on). A rehearsal that must not count but was placed live (the key was already switched) is refunded and cancelled by the tenant instead.
3. The opposite surprise: a store that **should** be in test mode reads `live`. A credential's mode is set from the key when it is saved; one saved with a key that is not `sk_test_`-shaped (other letter cases and unknown prefixes are live by design) reads `live`. If a credential was ever written without a mode (restored data), `docker compose run --rm --no-deps api node dist/cli/credentials-backfill-mode.js --dry-run` reports it and the real run fixes it.
4. Other usual reasons, independent of test mode: cancelled orders and fully refunded ones do not count and partial refunds are subtracted (revenue is net of refunds); only paid orders count and by the **payment date** (`paid_at`), not the creation date; the figures of the dashboard follow the same rules (live only); orders still in `pending_payment` have no revenue yet (check the Pagar.me webhook: [5.1](#51-payment-webhooks-failing)).
5. Tell the tenant what was decided and where to look (**Início** shows how many test orders are left out; **Pedidos** filters by test).

### 5.25 Stale test banner after a key switch (60 s cache)

A tenant saved the production key and the storefront still shows the test-mode banner (or the reverse after saving a sandbox key). The public store profile (`testMode`) is **cached up to 60 seconds**, so a switch shows within about a minute. The order flag has no cache: an order placed right after the switch already uses the new mode, even while the banner lags.

1. Wait 60 seconds and reload. If it is still wrong, read the source of truth: `curl -s https://api.ponteguai.com.br/v1/public/stores/<slug>` and look at `testMode`, and `GET /v1/admin/tenants/<id>` for `paymentsMode`.
2. The api says `testMode: false` but the page still shows the banner: a cache in front of it (the storefront's data cache, a browser or an edge cache the tenant added in front of a custom domain). Reload hard and try another network; if the storefront keeps it for much longer than a minute, treat it as a storefront bug and record the page and time (the storefront's own revalidation time is **unverified** here).
3. The api still says `testMode: true`: the key that was saved is `sk_test_`-shaped (the tenant pasted the sandbox key again), the save failed (the dashboard shows the error, the tenant detail shows the previous `paymentsMode`), or the tenant switched keys in another store of the company (modes are per store). The audit entry `gateway_credentials.saved` shows `mode: { before, after }` for each save.
4. A store showing `live` that should be in test mode: see the backfill note in [5.24](#524-a-tenant-says-revenue-is-lower-than-expected) step 3.
5. Search engines: a test-mode store is served with `noindex`; the pages leave the index only when the engines re-crawl, so a store that was announced and indexed while in test mode may take days to clear. That is not an incident.

## 6. Data retention and LGPD notes

> **Not legal advice.** This is an engineering inventory to help you prepare for LGPD (Lei 13.709/2018) work with a lawyer.
> Decide with counsel who is controller and who is processor: typically the **tenant** is the controller of its buyers'
> data and Ponteguai is a processor for it, while Ponteguai is controller of its tenants' staff accounts, billing and
> operational logs. Contracts (terms, DPA), legal bases, retention periods, incident notification to the ANPD and data
> subject rights handling must come from that analysis.

### Personal data inventory

| Data | Subjects | Where | Why | Processed by (subprocessors) |
|---|---|---|---|---|
| Name, e-mail, phone, Clerk user id | Tenant staff | Clerk, `users`, `memberships`, `invitations` | Authentication, roles | Clerk, Supabase, e-mail providers |
| Name, e-mail, phone | Buyers (customers) | `customers`, `orders` | Order fulfilment, communication | Supabase, e-mail providers, Pagar.me (tenant's account) |
| Shipping address, recipient, notes | Buyers | `orders` (shipping address), `shipments` | Delivery | Supabase |
| WhatsApp number, display name, message text | Buyers/contacts | `conversations`, `messages`; Evolution's own database | Support and sales through agents | Evolution (self-hosted), WhatsApp/Meta, the LLM provider (message text is sent to the model), Supabase |
| Payment data | Buyers | **Not stored** by Ponteguai: card/Pix data stays at Pagar.me; the platform stores order totals, status and provider ids | | Pagar.me |
| Tenant billing identity | Tenant owners | Stripe customer, `subscriptions` | Subscription billing | Stripe |
| Pagar.me secret keys | Tenants | `payment_credentials`, encrypted | Create payment links | Supabase |
| IP addresses, request metadata | Everyone | Caddy/api logs, rate-limit memory; Vercel logs (and Cloudflare's, only with the proxy on) | Security, abuse control | VPS host, log store, Sentry (optional), Vercel (and Cloudflare with the proxy) |
| Audit trail: actor label (name or masked e-mail), IP, user agent, request id, field-level before/after of allowlisted fields (`redactedFields` names only) | Tenant staff, platform staff, and whoever the changed fields describe | `audit_logs` (append-only) | Security, accountability, disputes | Supabase |
| Refund records (amount, reason, note) | Buyers (indirectly) | `refunds`, `orders.refunded_cents` | Refund bookkeeping | Supabase, Pagar.me |
| Shipment timeline (status, description, location) and carrier tracking codes | Buyers | `shipment_events`, `shipments` | Delivery tracking | Supabase, carriers (if integrated) |
| Notification ledger (which e-mail was sent once) | Buyers | `notification_ledger` | Avoid duplicate e-mails | Supabase |
| AI design runs (tenant, store, time; no content) | Tenant staff | `design_runs` | Count the plan's monthly design allowance | Supabase |
| Product and logo images | Tenants (may include people) | Storage bucket (public) | Catalog | Supabase Storage |
| Whatever a signed-in user's role can read through the AI tools (buyers' names, phones, e-mails, addresses, order notes, off-catalog requests), only for companies that enabled AI access | Buyers | Returned in tool results to the user's **own AI client**; not stored by Ponteguai (logs record tool, company, user, client id and outcome only) | The tenant's staff manage the shop with an AI assistant of their choice | **The AI vendor the user chose** (not contracted by Ponteguai; see [5.13](#513-ai-access-mcp-clients-cannot-connect-or-misbehave)) |

### Subprocessors (current and planned)

Supabase (database, storage), Clerk (authentication), Stripe (billing), Pagar.me (tenant payments; contracted by the tenant),
the VPS/cloud host, **Vercel** (frontends, tenant domains and their certificates; sees every storefront, dashboard and docs request and the visitor addresses), **Cloudflare** (authoritative DNS and inbound e-mail routing; only if you turn the optional proxy on, also the proxy in front of the api and the public MCP, which then sees their traffic in clear text at its edge), the LLM path (**Vercel AI Gateway**, which routes every prompt, including customers' messages, to the model provider you pick, such as OpenAI or Google),
e-mail providers (Brevo, Mailjet, Resend, SendPulse, any generic SMTP), Evolution API (self-hosted) and Meta/WhatsApp,
Sentry (optional), the object storage that holds backups, the container registry. Keep this list in the
privacy policy and DPA and update it when a provider is added. **AI access (authenticated MCP) adds a recipient that is not on
this list on purpose**: the AI vendor behind the client each user connects (Claude, Cursor, VS Code with its model, ...) is chosen
by the user and governed by the user's own terms with that vendor; Ponteguai only sends it what a tool returns to that user.
Describe that transfer in the DPA as the tenant's instruction, and let counsel decide whether it makes the vendor a sub-processor
of the tenant ([5.13](#513-ai-access-mcp-clients-cannot-connect-or-misbehave)).

### Rights requests: what the system supports today

- **Access/export** of a buyer's data: **no endpoint exists** (the api has read/update for customers and orders, and no export).
  Process today: a database query under the tenant's scope by an operator, delivered by the tenant. Plan an export tool.
- **Deletion/anonymisation:** the api exposes **no delete** for customers, products or stores (only create, read, update).
  Orders reference customers, so deletion means anonymisation (blank name/e-mail/phone/address) by a vetted script run
  with the owner role inside the tenant scope. Plan an audited admin tool; until then keep a runbook and log each request.
  Also: WhatsApp messages (`messages`) and Evolution's database, and e-mail provider logs.
- **Staff accounts:** deleting the user in Clerk sends `user.deleted`; the api unlinks the user from every tenant (the
  tenant remains).
- **Tenant offboarding:** no automated procedure; cancelling the subscription falls back to the default plan and **deletes
  nothing**. Define a retention period after cancellation and a purge script (including Evolution instances, Stripe
  customer, Clerk users, backups aging out).
- **Retention:** orders, conversations and logs have no automatic expiry. The **audit log** has a retention job
  (`audit-purge`, `AUDIT_RETENTION_DAYS`, [5.9](#59-audit-log-retention)) and uploaded orphan images a sweep ([5.8](#58-orphan-uploads-sweep)).
  Decide periods with counsel (tax rules may require keeping orders for years; chat transcripts should be shorter) and
  implement purge jobs for the rest. Backups keep deleted data until they expire: state that in the policy. Public bucket
  images are publicly reachable by URL: do not store personal documents there.
- **Platform staff access:** the admin API reads aggregates and cross-tenant audit data, never customers or orders, and every access
  to a tenant is recorded in that tenant's trail; keep the allowlist minimal ([5.10](#510-platform-admin-access-control-and-rotation)).

### Security measures to cite

Row-level security per tenant, application role without `BYPASSRLS`, envelope encryption of gateway secrets with AAD,
hashed webhook secrets and order tokens, TLS everywhere, per-IP rate limits, SSRF-hardened URL reader, role-based access
with the role read from the database on every request, an append-only audit trail written in the same transaction as each change,
a platform admin allowlist without impersonation, AI access that is opt-in per company, owner-only, audited and limited to tools that cannot move money or change access, and secrets inventory and rotation
([env-matrix](env-matrix.md#secrets-inventory)).

### Incident handling for personal data

A suspected exposure is SEV1 ([on-call](#3-on-call-basics)): contain, preserve logs, rotate secrets, assess which tenants and
which data, and run the notification process agreed with counsel (controller notification duties and the ANPD's deadlines
are for the lawyer to define).
