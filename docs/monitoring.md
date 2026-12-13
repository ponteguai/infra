# Monitoring and alerts

Who tells you that something is wrong, and where each signal comes from. The probes and alerts below sit on top of the
health routes and Sentry setup described in [operations.md](operations.md#1-monitoring); the playbooks that say what to do
when one fires are in [operations.md](operations.md#5-incident-playbooks).

| Layer | Catches | Runs on | Tells you through |
|---|---|---|---|
| [External monitor](#external-monitor-recommended) | The public endpoints do not answer (the only layer that also sees a dead VPS, DNS or certificate problem from outside) | A third party (UptimeRobot, Better Stack) | E-mail / push of the service |
| [GitHub uptime workflow](#uptime-checks-github-actions) | The same endpoints, every 5 minutes, best effort | GitHub Actions | A GitHub issue per service that is down |
| [Sentry alert rules](#sentry-alert-rules) | Code errors: a new kind of error, an old one back, an error storm | Sentry | E-mail from Sentry |
| [In-app alerts](#in-app-alerts-from-the-api) | The AI queue, AI jobs, integrations, the MCP server, a store's WhatsApp channel | The api itself | E-mail |

No layer replaces the others. The in-app alerts and Sentry run **inside** the platform, so they say nothing when the api
itself is down: that is the job of the two uptime layers.

## Uptime checks (GitHub Actions)

`.github/workflows/uptime.yml` runs every 5 minutes (and on demand: *Actions > uptime > Run workflow*) and probes the
public production endpoints with `scripts/uptime-check.mjs` (Node 22, no dependencies, 10 s timeout per request). It needs no secret.

A service is **down** when two probes in the same run (20 s apart, to ignore a dropped request) both fail. A probe passes when the
answer is HTTP 2xx and, where an expected body is configured, the body matches. Then, with one GitHub issue per service
(title `Uptime: <name> is down`, label `uptime`):

- it **opens** the issue when the service is down and no open issue exists;
- it **comments** "Still down" on later failing runs, at most once an hour;
- it **closes** the issue with a "Recovered" comment when the check passes again.

Watch the repository (*Watch > Custom > Issues*) so GitHub e-mails you when an issue is opened.

### Configure

The endpoints are **repository variables**, not secrets (*Settings > Secrets and variables > Actions > Variables*). A service whose variable is
unset or empty is skipped, so the workflow is safe to merge before you set any of them.

| Variable | Probed when only the origin is given | Expected |
|---|---|---|
| `UPTIME_API_URL` e.g. `https://api.<domain>` | `GET /health` (liveness: the process answers; a database outage does not fail it) | 2xx and `{"status":"ok"}` |
| `UPTIME_MCP_URL` e.g. `https://mcp.<domain>` | `GET /health` | 2xx and `{"status":"ok"}` |
| `UPTIME_STOREFRONT_URL` e.g. `https://<domain>` | `GET /api/health` (answers for any `Host`, never calls the api) | 2xx and `{"status":"ok"}` |
| `UPTIME_DASHBOARD_URL` e.g. `https://app.<domain>` | `GET /api/health` | 2xx and `{"status":"ok"}` |
| `UPTIME_DOCS_URL` (optional) e.g. `https://<domain>/docs` | the URL as given | 2xx |

A value with a path other than `/` is probed as written. Optional `UPTIME_<API|MCP|STOREFRONT|DASHBOARD|DOCS>_EXPECT` overrides what the
body must hold: JSON (`{"status":"ready"}`, a subset match) or plain text the body must contain. To watch the api's readiness instead
of liveness: `UPTIME_API_URL=https://api.<domain>/health/ready` and `UPTIME_API_EXPECT={"status":"ready"}`.

```powershell
gh variable set UPTIME_API_URL        --body "https://api.<domain>"
gh variable set UPTIME_MCP_URL        --body "https://mcp.<domain>"
gh variable set UPTIME_STOREFRONT_URL --body "https://<domain>"
gh variable set UPTIME_DASHBOARD_URL  --body "https://app.<domain>"
```

Scheduled workflows only run from the **default branch** (`main`): the check starts after the release that contains it is merged.
Try it by hand first: *Actions > uptime > Run workflow*, then open the run summary (a table of the services) or run it locally:

```powershell
$env:UPTIME_API_URL = "https://api.<domain>"; node scripts/uptime-check.mjs      # exit code 1 when a service is down
```

### Limits (read before relying on it)

- **Schedules are best effort.** GitHub may delay a scheduled run by minutes under load, and drops some of them; 5 minutes is the shortest interval it accepts. An outage can therefore be noticed later than 5 minutes, or a short one not at all.
- **Scheduled workflows of a public repository are disabled after 60 days without repository activity.** Commits, a manual run and re-enabling in the *Actions* tab restore it; GitHub e-mails a warning first. Do not count on a private repository being exempt.
- **Cost on a private repository:** about 8,600 runs a month, each billed at least one minute, is more than the 2,000 minutes of the free plan. Use a public repository (where Actions minutes on standard runners are free), change the cron to `*/15`, or rely on the external monitor.
- It runs from GitHub's network, so it measures what a visitor from there sees; it cannot tell a regional problem from a global one, and it is a dependency of itself: if GitHub Actions is down there are no alerts.
- Anything that can edit the repository's variables or workflows can silence it.

Pair it with an external monitor.

## External monitor (recommended)

A free third-party monitor probes from outside GitHub and the platform, on its own schedule. These are the steps for **UptimeRobot** (the
free plan offers 50 monitors, 5-minute checks and keyword monitors, including commercial use, per [its pricing page](https://uptimerobot.com/pricing/) at the time of writing; menu names can change slightly). **Better Stack** works the same way: *Monitors > Create monitor*, check the free plan's limits first.

1. Create an account at <https://uptimerobot.com> and confirm the e-mail address.
2. **Alert contact:** *My settings > Alert contacts > Add alert contact*, type *E-mail*, the on-call address (a shared mailbox, not one person's); confirm the link it sends. Optionally add the mobile app's push notification.
3. **Keyword monitor for the api** (the one that checks the body): *+ New monitor*, type **Keyword**, then
   - Friendly name `Ponteguai API`, URL `https://api.<domain>/health`;
   - Keyword `"status":"ok"` (with the quotes), alert when the keyword **does not exist**;
   - Monitoring interval **5 minutes**; alert contact from step 2 selected; save.
4. Same type for the MCP server: `https://mcp.<domain>/health`, keyword `"status":"ok"`.
5. **HTTP(s) monitors** (status code only) for `https://app.<domain>/api/health`, `https://<domain>/api/health` and, if you serve it, `https://<domain>/docs`. For one real store, `https://<domain>/<slug>` as well.
6. Optional: a monitor on the api's readiness, `https://api.<domain>/health/ready` (it answers **503** when the database, Redis or the migrations are not ready) with the same keyword type and the keyword `"status":"ready"`; this one tells "up but cannot serve".
7. Optional: *Status pages > Create status page*, select the monitors and publish the address (a custom domain is a paid feature); link it from the support page if you want customers to check it themselves.
8. Test it: pause one monitor's target (or point a throwaway monitor at `https://api.<domain>/nope`, which answers 404) and confirm the e-mail arrives and a recovery e-mail follows.

The monitors probe the same URLs as the workflow: if only one layer reports an outage, suspect that layer first.

## Sentry alert rules

Each product project reports to its own Sentry project (organization `ponteguai`; projects `api`, `mcp`, `dashboard`, `storefront`: see [env-matrix.md](env-matrix.md#api)). `scripts/sentry-alert-rules.mjs` creates the same three
alerts in each, named `ponteguai: <project>: <rule>`:

| Alert | Fires when | Is for | Min. time between two e-mails for the same issue |
|---|---|---|---|
| `New issue` | the first event of an issue arrives (environment `production`) | A new kind of failure, usually right after a deploy: look at the release and decide on a rollback | 30 min |
| `Issue regression` | a resolved issue happens again | A fix that did not hold, or a rollback that brought an old bug back | 30 min |
| `Spike` | one issue gets 20 or more events in 5 minutes | An error storm (a provider down, a bad deploy, a retry loop) even when the issue is old and was already seen | 60 min |

Everything goes to the **issue owners**, falling back to the **active members** of the project; `--notify-email` sends it to one member instead.
Alerts that do not start with `ponteguai:` are never read or changed, so the script can be re-run at any time: it creates what is
missing, updates what drifted (frequency, environment, trigger, notified person, a disabled alert) and leaves the rest.

### Create the alerts

The user (not the repository) holds the credentials. In Sentry, *Settings > Auth Tokens*, create a token with the scopes `alerts:read`,
`alerts:write`, `project:read` and, for `--notify-email`, `member:read`. Keep it in Doppler (for example in `infra/prd` as `SENTRY_AUTH_TOKEN`: compose only passes the variables it lists, so it never reaches the containers) and run:

```powershell
# 1. Dry run (the default): reads the organization and prints what would change; writes nothing
doppler run --project infra --config prd -- node scripts/sentry-alert-rules.mjs

# 2. Apply
doppler run --project infra --config prd -- node scripts/sentry-alert-rules.mjs --apply

# Options: one project, one rule, a specific recipient, the EU region
doppler run --project infra --config prd -- node scripts/sentry-alert-rules.mjs --apply --projects api,mcp --rules spike --notify-email ops@<domain> --base-url https://de.sentry.io
```

Without Doppler: `$env:SENTRY_AUTH_TOKEN = Read-Host "token"` in the same PowerShell session, then the `node` command. The script never prints the
token and sends it only to the `--base-url` host (https). Exit code `0` = done, `1` = at least one alert failed (the others were written),
`2` = bad arguments, no token or the token was rejected. Delete the token when you are done, or keep it for the next run.

Sentry's API for alerts changed: the script uses the **current** documented one ([Alerts](https://docs.sentry.io/api/monitors/create-an-alert-for-an-organization/): `GET/POST/PUT /api/0/organizations/{org}/workflows/`
with the project's monitors from `/detectors/`), not the older per-project `/rules/` endpoint with `sentry.rules...` condition ids. It was
written against the documentation and unit-tested with a fake server; **it has not been run against a live Sentry organization**. If Sentry rejects
an alert, the script prints Sentry's reason for that alert and goes on; the `Spike` rule is the likeliest, because it needs a
trigger that fires on every event (`every_event`) that the public examples do not list. You can create any of the three by hand
(*Monitors > Alerts > Create Alert*, issue alert, same names) and the script will then leave or fix them.

### Optional: Sentry's own uptime and cron monitors

Sentry can also probe a URL (*Monitors > Uptime*) and watch scheduled jobs (*Cron Monitors*, which need a check-in call in the job). They are optional
here: uptime probing is already covered by the two layers above, and the one-shot jobs of the `maintenance` profile (`storage-sweep`, `audit-purge`) send no check-ins today. Check the current plan limits before turning either on.

## In-app alerts from the api

The api watches itself every `HEALTH_MONITOR_INTERVAL_SECONDS` and e-mails the addresses in `PLATFORM_ALERT_EMAILS` (comma separated) when one of these stays wrong:

| Alert | Meaning | Start with |
|---|---|---|
| AI job queue backed up | A due AI job has waited longer than `ALERT_QUEUE_BACKLOG_SECONDS` | [operations 5.2](operations.md#52-ai-queue-backed-up-or-dead-jobs) |
| AI jobs `dead` | Jobs failed `max_attempts` times: a person must act | [operations 5.2](operations.md#52-ai-queue-backed-up-or-dead-jobs) |
| An integration keeps failing | An integration's last calls failed several times in a row (named in the e-mail, with the last error) | The admin health page, then the provider's status page |
| MCP server unreachable | The api cannot reach `MCP_HEALTH_URL` | [operations 5.13](operations.md#513-ai-access-mcp-clients-cannot-connect-or-misbehave), compose status of `mcp` |

The monitor mails every problem the platform health report lists, so the e-mail can also name the database, Redis or pending migrations (read from the api's code, not exercised here).

A problem is announced once it shows in two consecutive checks (no blip alerts), repeated every `ALERT_REMINDER_HOURS` while it lasts, and a "Recuperado" e-mail follows when it
ends. The messages are written in Portuguese. Separately, when a store's **WhatsApp channel disconnects** the api e-mails that store's owners and admins (they must scan the QR code again); `PLATFORM_ALERT_EMAILS` plays no part in that one.

| Variable | Default | Notes |
|---|---|---|
| `PLATFORM_ALERT_EMAILS` | empty | Comma separated. Empty = no platform alerts. Set it in production (`scripts/check-env.ps1 -EnvFile <file>` warns when it is empty). Needs a working [e-mail provider](env-matrix.md#e-mail) |
| `HEALTH_MONITOR_INTERVAL_SECONDS` | `300` | 30-3600 |
| `ALERT_QUEUE_BACKLOG_SECONDS` | `300` | 60-3600 |
| `ALERT_REMINDER_HOURS` | `6` | 1-168 |

All four are listed in [env-matrix.md](env-matrix.md#platform-alerts-health-monitor), `compose/.env.example` and passed to the `api` service by compose; set them in Doppler (or `compose/.env`) and restart the api: `bash scripts/compose.sh up -d api`. The alert e-mail goes through
the platform's own e-mail providers: if they are the thing that is down, this alert does not arrive either (another reason for the external monitor).
