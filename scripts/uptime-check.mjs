#!/usr/bin/env node
// Probes the public production endpoints and decides which GitHub issues to open, update or close
// (the workflow .github/workflows/uptime.yml calls both halves). Zero dependencies, Node >= 22.
//
//   UPTIME_API_URL=https://api.example.com node scripts/uptime-check.mjs [--out results.json]
//
// Every service is optional: the ones whose variable is empty are skipped. Exit code: 0 all up (or nothing configured),
// 1 at least one service down, 2 invalid configuration.
import { appendFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const TIMEOUT_MS = 10_000;
export const RETRY_DELAY_MS = 20_000;
export const ATTEMPTS = 2;
export const REMINDER_MS = 60 * 60 * 1000;
export const ISSUE_LABEL = 'uptime';
const MAX_BODY_BYTES = 64 * 1024;

const OK_JSON = { json: { status: 'ok' } };

// `defaultPath` is appended when the variable holds only an origin (no path); any explicit path is used as given.
export const SERVICES = [
  { key: 'api', name: 'API', variable: 'UPTIME_API_URL', defaultPath: '/health', expect: OK_JSON },
  { key: 'mcp', name: 'MCP server', variable: 'UPTIME_MCP_URL', defaultPath: '/health', expect: OK_JSON },
  { key: 'storefront', name: 'Storefront', variable: 'UPTIME_STOREFRONT_URL', defaultPath: '/api/health', expect: OK_JSON },
  { key: 'dashboard', name: 'Dashboard', variable: 'UPTIME_DASHBOARD_URL', defaultPath: '/api/health', expect: OK_JSON },
  { key: 'docs', name: 'Docs', variable: 'UPTIME_DOCS_URL', defaultPath: null, expect: null },
];

export function resolveUrl(raw, defaultPath) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('must start with https://');
  if (url.username || url.password) throw new Error('must not contain credentials');
  if (defaultPath && url.pathname === '/' && !url.search) url.pathname = defaultPath;
  return url.href;
}

// "{...}" = JSON fields the body must contain (subset match); anything else = a substring of the body
export function parseExpect(raw) {
  const text = raw?.trim();
  if (!text) return null;
  if (!text.startsWith('{')) return { contains: text };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('the expected body starts with "{" but is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('the expected body must be a JSON object');
  return { json: parsed };
}

export function parseServices(env, services = SERVICES) {
  const configured = [];
  const errors = [];
  for (const service of services) {
    const raw = env[service.variable]?.trim();
    if (!raw) continue;
    try {
      const override = env[service.variable.replace(/_URL$/, '_EXPECT')];
      configured.push({
        key: service.key,
        name: service.name,
        url: resolveUrl(raw, service.defaultPath),
        expect: override?.trim() ? parseExpect(override) : service.expect,
      });
    } catch (error) {
      errors.push(`${service.variable}: ${error.message}`);
    }
  }
  return { services: configured, errors };
}

export function matchesJson(actual, expected) {
  if (expected === null || typeof expected !== 'object') return actual === expected;
  if (actual === null || typeof actual !== 'object') return false;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length && expected.every((item, index) => matchesJson(actual[index], item));
  }
  return Object.entries(expected).every(([field, value]) => matchesJson(actual[field], value));
}

export function evaluateResponse({ status, body }, expect) {
  if (!Number.isInteger(status) || status < 200 || status > 299) return { ok: false, reason: `HTTP ${status}` };
  if (!expect) return { ok: true };
  if (expect.contains !== undefined) {
    return body.includes(expect.contains) ? { ok: true } : { ok: false, reason: `body does not contain "${expect.contains}"` };
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'body is not JSON' };
  }
  return matchesJson(parsed, expect.json) ? { ok: true } : { ok: false, reason: `body does not match ${JSON.stringify(expect.json)}` };
}

function describeError(error, timeoutMs) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return `timeout after ${timeoutMs} ms`;
  return String(error?.cause?.code ?? error?.code ?? error?.message ?? 'request failed').slice(0, 120);
}

export async function probe(service, { fetch: fetchImpl = fetch, timeoutMs = TIMEOUT_MS, now = Date.now } = {}) {
  const started = now();
  try {
    const response = await fetchImpl(service.url, {
      headers: { accept: 'application/json, text/html;q=0.8', 'cache-control': 'no-cache', 'user-agent': 'ponteguai-uptime' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = service.expect ? (await response.text()).slice(0, MAX_BODY_BYTES) : '';
    if (!service.expect) await response.body?.cancel().catch(() => {});
    return { status: response.status, latencyMs: now() - started, ...evaluateResponse({ status: response.status, body }, service.expect) };
  } catch (error) {
    return { ok: false, status: null, latencyMs: now() - started, reason: describeError(error, timeoutMs) };
  }
}

// Down only when every probe of the run fails: the retry absorbs a single dropped request
export async function checkService(service, { attempts = ATTEMPTS, retryDelayMs = RETRY_DELAY_MS, sleep = delay, ...options } = {}) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    last = await probe(service, options);
    if (last.ok) return { key: service.key, name: service.name, url: service.url, attempts: attempt, ...last };
    if (attempt < attempts) await sleep(retryDelayMs);
  }
  return { key: service.key, name: service.name, url: service.url, attempts, ...last };
}

export function issueTitle(name) {
  return `Uptime: ${name} is down`;
}

const marker = (key) => `<!-- uptime:${key} -->`;

function details(result) {
  const lines = [
    `- Check: \`GET ${result.url}\``,
    `- Result: ${result.reason ?? 'ok'}${result.status ? ` (HTTP ${result.status})` : ''}`,
    `- Probes in the run: ${result.attempts}`,
  ];
  return lines.join('\n');
}

// When the issue was last written to by this workflow (its marker comments), falling back to the issue itself
export function lastNotification(issue, comments, key) {
  const times = comments.filter((comment) => comment.body?.includes(marker(key))).map((comment) => Date.parse(comment.created_at));
  return Math.max(Date.parse(issue.created_at), ...times);
}

/**
 * results: output of checkService for each configured service.
 * issues: open issues labelled `uptime`: { number, title, created_at, lastNotifiedAt (ms) }.
 * Returns the actions the workflow must run: open, comment, close.
 */
export function planIssueActions({ results, issues, now = Date.now(), reminderMs = REMINDER_MS, runUrl = '' }) {
  const actions = [];
  const run = runUrl ? `\n\nRun: ${runUrl}` : '';
  for (const result of results) {
    const title = issueTitle(result.name);
    const [current, ...duplicates] = issues.filter((issue) => issue.title === title).sort((a, b) => a.number - b.number);
    for (const duplicate of duplicates) {
      actions.push({ type: 'close', number: duplicate.number, body: `${marker(result.key)}\nDuplicate of #${current.number}.` });
    }
    if (result.ok) {
      if (current) {
        actions.push({ type: 'close', number: current.number, body: `${marker(result.key)}\n**Recovered**: the check passes again.\n\n${details(result)}${run}` });
      }
    } else if (!current) {
      actions.push({
        type: 'open',
        key: result.key,
        title,
        body: `${marker(result.key)}\nThe production check of **${result.name}** failed ${result.attempts} consecutive probes.\n\n${details(result)}${run}\n\nThis issue closes by itself when the check passes again.`,
      });
    } else if (now - current.lastNotifiedAt >= reminderMs) {
      actions.push({ type: 'comment', number: current.number, body: `${marker(result.key)}\n**Still down.**\n\n${details(result)}${run}` });
    }
  }
  return actions;
}

export function formatTable(results) {
  const rows = results.map((r) => [r.name, r.ok ? 'UP' : 'DOWN', r.status ?? '-', `${r.latencyMs} ms`, r.attempts, r.reason ?? '']);
  const header = ['Service', 'State', 'HTTP', 'Latency', 'Probes', 'Detail'];
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => String(row[column]).length)));
  const line = (cells) => cells.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd();
  return [line(header), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)].join('\n');
}

export function formatMarkdown(results) {
  const rows = results.map((r) => `| ${r.name} | ${r.ok ? 'up' : '**down**'} | ${r.status ?? '-'} | ${r.latencyMs} ms | ${r.reason ?? ''} |`);
  return ['| Service | State | HTTP | Latency | Detail |', '|---|---|---|---|---|', ...rows].join('\n');
}

function parseArgs(argv) {
  const options = { out: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--out') options.out = argv[++index];
    else throw new Error(`unknown argument ${argument}`);
  }
  if (options.out === undefined) throw new Error('--out needs a file name');
  return options;
}

const USAGE = `Usage: node scripts/uptime-check.mjs [--out <results.json>]

Variables (repository variables in the workflow; a service whose variable is empty is skipped):
  UPTIME_API_URL, UPTIME_MCP_URL, UPTIME_STOREFRONT_URL, UPTIME_DASHBOARD_URL, UPTIME_DOCS_URL
  UPTIME_<SERVICE>_EXPECT  optional: JSON the body must contain, or a text the body must include
Exit code: 0 all up, 1 a service is down, 2 invalid configuration.`;

export async function main(argv, env, io = { log: console.log, error: console.error }, options = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    io.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    io.log(USAGE);
    return 0;
  }
  const { services, errors } = parseServices(env);
  for (const message of errors) io.error(`ERROR ${message}`);
  const results = await Promise.all(services.map((service) => checkService(service, options)));
  if (results.length === 0) io.log('No UPTIME_*_URL variable is set: nothing to check.');
  else io.log(formatTable(results));
  if (args.out) writeFileSync(args.out, `${JSON.stringify({ checkedAt: new Date().toISOString(), results }, null, 2)}\n`);
  if (env.GITHUB_STEP_SUMMARY && results.length > 0) appendFileSync(env.GITHUB_STEP_SUMMARY, `${formatMarkdown(results)}\n`);
  if (results.some((result) => !result.ok)) return 1;
  return errors.length > 0 ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 2;
    },
  );
}
