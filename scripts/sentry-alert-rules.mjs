#!/usr/bin/env node
// Creates or updates the Sentry issue alerts of the four Ponteguai projects, idempotently (names start with "ponteguai:").
// Zero dependencies, Node >= 22. Uses the Alerts ("workflows") REST API of the current Sentry docs:
//   https://docs.sentry.io/api/monitors/create-an-alert-for-an-organization/
//
//   $env:SENTRY_AUTH_TOKEN = "..."            # scopes alerts:write + alerts:read (or org:write); member:read with --notify-email
//   node scripts/sentry-alert-rules.mjs                       # dry run: prints what would change
//   node scripts/sentry-alert-rules.mjs --apply               # writes
//   node scripts/sentry-alert-rules.mjs --help
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_ORG = 'ponteguai';
export const DEFAULT_PROJECTS = ['api', 'mcp', 'dashboard', 'storefront'];
export const DEFAULT_ENVIRONMENT = 'production';
export const DEFAULT_BASE_URL = 'https://sentry.io';
export const RULE_PREFIX = 'ponteguai:';
// A project has one monitor per source of issues; the alert is connected to the ones that produce error issues
export const DETECTOR_TYPES = ['error', 'issue_stream'];
// config.frequency accepts only these values (minutes between two notifications of the same issue)
export const FREQUENCIES = [0, 5, 10, 30, 60, 180, 720, 1440];

const when = (type) => ({ type, comparison: true });

export const RULES = [
  { id: 'new-issue', title: 'New issue', frequency: 30, triggers: [when('first_seen_event')], filters: [] },
  { id: 'regression', title: 'Issue regression', frequency: 30, triggers: [when('regression_event')], filters: [] },
  {
    id: 'spike',
    title: 'Spike',
    frequency: 60,
    // Every event of an issue is evaluated against the filter: 20 or more events in 5 minutes
    triggers: [when('every_event')],
    filters: [{ type: 'event_frequency_count', comparison: { value: 20, interval: '5m' } }],
  },
];

const SLUG = /^[a-z0-9][a-z0-9_-]*$/i;

export class SentryApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'SentryApiError';
    this.status = status;
  }
}

export const ruleName = (project, rule) => `${RULE_PREFIX} ${project}: ${rule.title}`;

const toId = (id) => (/^\d+$/.test(String(id)) && Number.isSafeInteger(Number(id)) ? Number(id) : String(id));

export function buildAction({ userId = null } = {}) {
  if (userId !== null && userId !== undefined) {
    return { type: 'email', integrationId: null, data: {}, config: { targetType: 'user', targetDisplay: null, targetIdentifier: String(userId) }, status: 'active' };
  }
  // Suggested assignees (issue owners); with no owner configured, the active members of the project
  return {
    type: 'email',
    integrationId: null,
    data: { fallthroughType: 'ActiveMembers' },
    config: { targetType: 'issue_owners', targetDisplay: null, targetIdentifier: null },
    status: 'active',
  };
}

export function buildWorkflowPayload({ project, rule, environment = DEFAULT_ENVIRONMENT, detectorIds, action }) {
  if (!FREQUENCIES.includes(rule.frequency)) throw new Error(`frequency ${rule.frequency} is not one of ${FREQUENCIES.join(', ')}`);
  return {
    name: ruleName(project, rule),
    enabled: true,
    environment,
    config: { frequency: rule.frequency },
    detectorIds: detectorIds.map(toId),
    triggers: {
      logicType: 'any-short',
      conditions: rule.triggers.map((trigger) => ({ ...trigger, conditionResult: true })),
    },
    actionFilters: [
      {
        logicType: 'all',
        conditions: rule.filters.map((filter) => ({ ...filter, conditionResult: true })),
        actions: [action],
      },
    ],
  };
}

const sortKeys = (value) => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  return value;
};
const stable = (value) => JSON.stringify(sortKeys(value));
const blank = (value) => (value === null || value === undefined ? '' : String(value));

const normalizeCondition = (condition) => ({ type: condition.type, comparison: condition.comparison ?? null });
const normalizeAction = (action) => ({
  type: action.type,
  data: action.data ?? {},
  config: { targetType: action.config?.targetType ?? '', targetIdentifier: blank(action.config?.targetIdentifier) },
});

// Only the fields this script sets: ids and server-side fields (dates, createdBy, ...) never count as a difference
export function normalizeWorkflow(workflow) {
  return {
    name: workflow.name,
    enabled: workflow.enabled !== false,
    environment: workflow.environment ?? null,
    frequency: workflow.config?.frequency ?? null,
    detectorIds: (workflow.detectorIds ?? []).map(String).sort(),
    triggers: {
      logicType: workflow.triggers?.logicType ?? null,
      conditions: (workflow.triggers?.conditions ?? []).map(normalizeCondition).sort((a, b) => stable(a).localeCompare(stable(b))),
    },
    actionFilters: (workflow.actionFilters ?? []).map((filter) => ({
      logicType: filter.logicType ?? null,
      conditions: (filter.conditions ?? []).map(normalizeCondition).sort((a, b) => stable(a).localeCompare(stable(b))),
      actions: (filter.actions ?? []).map(normalizeAction).sort((a, b) => stable(a).localeCompare(stable(b))),
    })),
  };
}

// Names of the fields that differ between an existing alert and the wanted one
export function diffWorkflow(existing, desired) {
  const current = normalizeWorkflow(existing);
  const wanted = normalizeWorkflow(desired);
  return Object.keys(wanted).filter((field) => stable(current[field]) !== stable(wanted[field]));
}

// Keeps the ids of the trigger group and the filter groups so an update edits them instead of stacking new ones
export function buildUpdateBody(payload, existing) {
  const body = { ...payload, triggers: { ...payload.triggers }, actionFilters: payload.actionFilters.map((filter) => ({ ...filter })) };
  if (existing.triggers?.id !== undefined) body.triggers.id = existing.triggers.id;
  body.actionFilters.forEach((filter, index) => {
    const id = existing.actionFilters?.[index]?.id;
    if (id !== undefined) filter.id = id;
  });
  return body;
}

/**
 * desired: [{ project, rule, payload }]; existing: the alerts of the organization whose name starts with the prefix.
 * Returns one entry per desired rule ({ type: create | update | unchanged, ... }) and the prefixed alerts nobody asks for.
 */
export function planChanges({ desired, existing }) {
  const byName = new Map();
  for (const workflow of [...existing].sort((a, b) => Number(a.id) - Number(b.id))) {
    if (!byName.has(workflow.name)) byName.set(workflow.name, workflow);
  }
  const wanted = new Set(desired.map((item) => item.payload.name));
  const items = desired.map(({ project, rule, payload }) => {
    const current = byName.get(payload.name);
    if (!current) return { type: 'create', project, rule, name: payload.name, payload, changes: [] };
    const changes = diffWorkflow(current, payload);
    if (changes.length === 0) return { type: 'unchanged', project, rule, name: payload.name, payload, existing: current, changes };
    return { type: 'update', project, rule, name: payload.name, payload, existing: current, changes };
  });
  const unmanaged = [...byName.values()].filter((workflow) => !wanted.has(workflow.name)).map((workflow) => workflow.name);
  return { items, unmanaged };
}

function nextCursor(link) {
  for (const part of (link ?? '').split(',')) {
    if (/rel="next"/.test(part) && /results="true"/.test(part)) return /cursor="([^"]+)"/.exec(part)?.[1] ?? null;
  }
  return null;
}

export function createSentryClient({ baseUrl = DEFAULT_BASE_URL, token, fetch: fetchImpl = globalThis.fetch, sleep = delay, timeoutMs = 30_000, maxRetries = 3 }) {
  const root = baseUrl.replace(/\/+$/, '');
  const redact = (text) => (token ? String(text).split(token).join('***') : String(text));

  async function request(method, path, { query, body } = {}) {
    const url = new URL(`${root}/api/0${path}`);
    for (const [key, value] of query ?? []) url.searchParams.append(key, value);
    for (let attempt = 0; ; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(url, {
          method,
          headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new SentryApiError(0, redact(`${method} ${path}: ${error?.cause?.code ?? error?.message ?? 'request failed'}`));
      }
      if (response.status === 429 && attempt < maxRetries) {
        const wait = Math.min(Number(response.headers.get('retry-after')) || 2, 30);
        await response.text().catch(() => '');
        await sleep(wait * 1000);
        continue;
      }
      const text = await response.text();
      if (!response.ok) {
        let detail = text.slice(0, 500);
        try {
          const parsed = JSON.parse(text);
          detail = typeof parsed.detail === 'string' ? parsed.detail : JSON.stringify(parsed).slice(0, 500);
        } catch {
          // not JSON: keep the raw text
        }
        throw new SentryApiError(response.status, redact(`${method} ${path}: HTTP ${response.status} ${detail}`));
      }
      return { data: text ? JSON.parse(text) : null, next: nextCursor(response.headers.get('link')) };
    }
  }

  async function paginate(path, query = []) {
    const items = [];
    let cursor = null;
    do {
      const { data, next } = await request('GET', path, { query: cursor ? [...query, ['cursor', cursor]] : query });
      items.push(...data);
      cursor = next;
    } while (cursor);
    return items;
  }

  const org = (slug) => `/organizations/${encodeURIComponent(slug)}`;
  return {
    listWorkflows: (slug) => paginate(`${org(slug)}/workflows/`, [['per_page', '100']]),
    async listDetectors(slug, project) {
      const query = [['project', project], ['per_page', '100'], ...DETECTOR_TYPES.map((type) => ['type', type])];
      const detectors = await paginate(`${org(slug)}/detectors/`, query);
      return detectors.filter((detector) => DETECTOR_TYPES.includes(detector.type) && detector.enabled !== false);
    },
    async findUserIdByEmail(slug, email) {
      const members = await paginate(`${org(slug)}/members/`, [['query', `email:${email}`]]);
      const member = members.find((candidate) => candidate.email?.toLowerCase() === email.toLowerCase() || candidate.user?.email?.toLowerCase() === email.toLowerCase());
      return member?.user?.id ?? null;
    },
    createWorkflow: async (slug, body) => (await request('POST', `${org(slug)}/workflows/`, { body })).data,
    updateWorkflow: async (slug, id, body) => (await request('PUT', `${org(slug)}/workflows/${encodeURIComponent(id)}/`, { body })).data,
  };
}

/**
 * Compares the wanted alerts with the organization's and, with apply, writes the differences. A failure on one alert does
 * not stop the others. client === null (dry run without a token) lists the alerts without comparing them.
 */
export async function syncAlerts({ client, org, projects, rules = RULES, environment = DEFAULT_ENVIRONMENT, notifyEmail = null, apply = false }) {
  if (!client) {
    return {
      items: projects.flatMap((project) => rules.map((rule) => ({ type: 'unknown', project, rule, name: ruleName(project, rule), changes: [] }))),
      unmanaged: [],
    };
  }
  let userId = null;
  if (notifyEmail) {
    userId = await client.findUserIdByEmail(org, notifyEmail);
    if (userId === null) throw new Error(`no active member of ${org} has the e-mail ${notifyEmail}`);
  }
  const action = buildAction({ userId });
  const existing = (await client.listWorkflows(org)).filter((workflow) => workflow.name?.startsWith(RULE_PREFIX));

  const desired = [];
  const failures = [];
  for (const project of projects) {
    const detectors = await client.listDetectors(org, project);
    if (detectors.length === 0) {
      for (const rule of rules) failures.push({ type: 'error', project, rule, name: ruleName(project, rule), changes: [], error: `no error monitor found for project ${project}` });
      continue;
    }
    for (const rule of rules) {
      desired.push({ project, rule, payload: buildWorkflowPayload({ project, rule, environment, detectorIds: detectors.map((detector) => detector.id), action }) });
    }
  }

  const { items, unmanaged } = planChanges({ desired, existing });
  for (const item of items) {
    if (item.type === 'unchanged') continue;
    item.applied = false;
    if (!apply) continue;
    try {
      if (item.type === 'create') await client.createWorkflow(org, item.payload);
      else await client.updateWorkflow(org, item.existing.id, buildUpdateBody(item.payload, item.existing));
      item.applied = true;
    } catch (error) {
      item.error = error.message;
    }
  }
  return { items: [...failures, ...items], unmanaged };
}

const USAGE = `Usage: node scripts/sentry-alert-rules.mjs [--apply] [options]

Creates or updates the alerts "${RULE_PREFIX} <project>: <rule>" (New issue, Issue regression, Spike) of each project.
Without --apply (or with --dry-run) nothing is written. Alerts whose name does not start with "${RULE_PREFIX}" are never touched.

  --apply                 write the changes
  --dry-run               print the changes only (default)
  --org <slug>            Sentry organization (default ${DEFAULT_ORG}, or SENTRY_ORG)
  --projects <a,b,...>    project slugs (default ${DEFAULT_PROJECTS.join(',')})
  --rules <a,b,...>       subset of ${RULES.map((rule) => rule.id).join(', ')} (default all)
  --notify-email <addr>   notify this organization member; default: the issue owners, falling back to the active members
  --environment <name>    environment the alerts evaluate (default ${DEFAULT_ENVIRONMENT})
  --base-url <url>        API host (default ${DEFAULT_BASE_URL}, or SENTRY_URL; e.g. https://de.sentry.io for the EU region)

Environment: SENTRY_AUTH_TOKEN (required with --apply). Exit code: 0 ok, 1 an alert failed, 2 usage or access error.`;

export function parseArgs(argv, env = {}) {
  const options = {
    apply: false,
    help: false,
    org: env.SENTRY_ORG || DEFAULT_ORG,
    projects: DEFAULT_PROJECTS,
    rules: RULES.map((rule) => rule.id),
    notifyEmail: null,
    environment: DEFAULT_ENVIRONMENT,
    baseUrl: env.SENTRY_URL || DEFAULT_BASE_URL,
  };
  const valued = { '--org': 'org', '--projects': 'projects', '--rules': 'rules', '--notify-email': 'notifyEmail', '--environment': 'environment', '--base-url': 'baseUrl' };
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inline] = argv[index].split(/=(.*)/s, 2);
    if (flag === '--apply') options.apply = true;
    else if (flag === '--dry-run') dryRun = true;
    else if (flag === '--help' || flag === '-h') options.help = true;
    else if (valued[flag]) {
      const value = inline ?? argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      options[valued[flag]] = value;
    } else throw new Error(`unknown argument ${argv[index]}`);
  }
  if (options.apply && dryRun) throw new Error('--apply and --dry-run exclude each other');
  const list = (value) => (Array.isArray(value) ? value : value.split(',').map((item) => item.trim()).filter(Boolean));
  options.projects = list(options.projects);
  options.rules = list(options.rules);
  if (!SLUG.test(options.org)) throw new Error(`invalid organization slug "${options.org}"`);
  if (options.projects.length === 0) throw new Error('--projects is empty');
  for (const project of options.projects) if (!SLUG.test(project)) throw new Error(`invalid project slug "${project}"`);
  for (const id of options.rules) if (!RULES.some((rule) => rule.id === id)) throw new Error(`unknown rule "${id}" (${RULES.map((rule) => rule.id).join(', ')})`);
  if (options.notifyEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(options.notifyEmail)) throw new Error(`invalid e-mail "${options.notifyEmail}"`);
  let url;
  try {
    url = new URL(options.baseUrl);
  } catch {
    throw new Error(`invalid --base-url "${options.baseUrl}"`);
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('--base-url must be https (the token is sent to it)');
  options.baseUrl = url.origin;
  return options;
}

const PLANNED = { create: 'create', update: 'update', unchanged: 'ok', unknown: '?' };
const DONE = { create: 'created', update: 'updated' };

export function formatReport(items, unmanaged, { apply }) {
  const lines = items.map((item) => {
    const state = item.type === 'error' || item.error ? 'ERROR' : item.applied ? DONE[item.type] : PLANNED[item.type];
    const detail = item.error ?? (item.changes.length > 0 ? `(${item.changes.join(', ')})` : '');
    return `${state.padEnd(8)} ${item.name} ${detail}`.trimEnd();
  });
  if (unmanaged.length > 0) lines.push('', `Not in the desired set, left as they are: ${unmanaged.join('; ')}`);
  const pending = items.filter((item) => item.type === 'create' || item.type === 'update');
  if (!apply && pending.length > 0) lines.push('', `Dry run: ${pending.length} change(s) not written. Run again with --apply.`);
  return lines.join('\n');
}

export async function main(argv, env, io = { log: console.log, error: console.error }, deps = {}) {
  let options;
  try {
    options = parseArgs(argv, env);
  } catch (error) {
    io.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    io.log(USAGE);
    return 0;
  }
  const token = env.SENTRY_AUTH_TOKEN?.trim();
  if (!token && options.apply) {
    io.error('SENTRY_AUTH_TOKEN is not set (a Sentry auth token with alerts:write; see docs/monitoring.md).');
    return 2;
  }
  const rules = RULES.filter((rule) => options.rules.includes(rule.id));
  const client = token ? createSentryClient({ baseUrl: options.baseUrl, token, ...deps }) : null;
  if (!client) io.log('SENTRY_AUTH_TOKEN is not set: listing the alerts without comparing them with Sentry.');
  try {
    const { items, unmanaged } = await syncAlerts({
      client,
      org: options.org,
      projects: options.projects,
      rules,
      environment: options.environment,
      notifyEmail: options.notifyEmail,
      apply: options.apply,
    });
    io.log(formatReport(items, unmanaged, options));
    return items.some((item) => item.type === 'error' || item.error) ? 1 : 0;
  } catch (error) {
    const message = token ? String(error.message).split(token).join('***') : String(error.message);
    io.error(`ERROR ${message}`);
    if (error instanceof SentryApiError && (error.status === 401 || error.status === 403)) {
      io.error('The token is rejected or lacks a scope: it needs alerts:read and alerts:write (or org:write), plus member:read with --notify-email.');
    }
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
