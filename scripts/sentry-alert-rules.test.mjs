import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RULES,
  buildAction,
  buildUpdateBody,
  buildWorkflowPayload,
  createSentryClient,
  diffWorkflow,
  main,
  parseArgs,
  planChanges,
  ruleName,
  syncAlerts,
} from './sentry-alert-rules.mjs';

const TOKEN = 'sntrys_secret_token_value';
const byId = (id) => RULES.find((rule) => rule.id === id);
const payloadFor = (project, id, extra = {}) =>
  buildWorkflowPayload({ project, rule: byId(id), detectorIds: [11, 12], action: buildAction(), ...extra });

// What Sentry returns for a stored alert: the payload plus ids and server-side fields
const stored = (payload, id) => ({
  ...structuredClone(payload),
  id: String(id),
  type: 'alert',
  detectorIds: payload.detectorIds.map(String),
  dateCreated: '2026-01-01T00:00:00Z',
  triggers: { id: '900', ...structuredClone(payload.triggers), conditions: payload.triggers.conditions.map((c, i) => ({ id: `c${i}`, ...c })) },
  actionFilters: payload.actionFilters.map((filter, i) => ({
    ...structuredClone(filter),
    id: `f${i}`,
    actions: filter.actions.map((a) => ({ id: 'a1', ...a, config: { ...a.config, targetIdentifier: a.config.targetIdentifier ?? null } })),
  })),
});

function fakeSentry({ workflows = [], detectors = { api: [11, 12], mcp: [21], dashboard: [31], storefront: [41] }, members = [] } = {}) {
  const calls = [];
  let nextId = 1000;
  const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
  const fetch = async (url, init = {}) => {
    const target = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: target.pathname, search: target.search, body, authorization: init.headers.authorization });
    const org = target.pathname.replace(/^\/api\/0\/organizations\/[^/]+/, '');
    if (method === 'GET' && org === '/workflows/') {
      const cursor = target.searchParams.get('cursor');
      const pages = [workflows.slice(0, 1), workflows.slice(1)];
      const page = cursor ? pages[1] : pages[0];
      const link = cursor ? '' : `<x>; rel="next"; results="${pages[1].length > 0}"; cursor="0:1:0"`;
      return json(page, 200, link ? { link } : {});
    }
    if (method === 'GET' && org === '/detectors/') {
      const project = target.searchParams.get('project');
      return json([...(detectors[project] ?? []).map((id) => ({ id: String(id), type: 'error', enabled: true })), { id: '999', type: 'metric_issue', enabled: true }]);
    }
    if (method === 'GET' && org === '/members/') return json(members);
    if (method === 'POST' && org === '/workflows/') return json({ ...body, id: String(nextId++) }, 201);
    if (method === 'PUT' && /^\/workflows\/\d+\/$/.test(org)) return json(body);
    return json({ detail: 'unexpected request' }, 500);
  };
  return { fetch, calls };
}

test('the three rules use the documented trigger and filter types, 30-60 min apart', () => {
  assert.deepEqual(RULES.map((rule) => rule.id), ['new-issue', 'regression', 'spike']);
  const [newIssue, regression, spike] = RULES.map((rule) => buildWorkflowPayload({ project: 'api', rule, detectorIds: ['5'], action: buildAction() }));
  assert.equal(newIssue.name, 'ponteguai: api: New issue');
  assert.equal(newIssue.environment, 'production');
  assert.equal(newIssue.triggers.conditions[0].type, 'first_seen_event');
  assert.equal(regression.triggers.conditions[0].type, 'regression_event');
  assert.deepEqual(spike.actionFilters[0].conditions[0], { type: 'event_frequency_count', comparison: { value: 20, interval: '5m' }, conditionResult: true });
  for (const payload of [newIssue, regression, spike]) {
    assert.ok(payload.config.frequency >= 30 && payload.config.frequency <= 60);
    assert.deepEqual(payload.detectorIds, [5]);
    assert.equal(payload.actionFilters[0].actions.length, 1);
  }
});

test('buildAction notifies the issue owners with active members as fallback, or one user', () => {
  assert.deepEqual(buildAction().config, { targetType: 'issue_owners', targetDisplay: null, targetIdentifier: null });
  assert.equal(buildAction().data.fallthroughType, 'ActiveMembers');
  assert.deepEqual(buildAction({ userId: 77 }).config, { targetType: 'user', targetDisplay: null, targetIdentifier: '77' });
});

test('buildWorkflowPayload rejects a frequency Sentry does not accept', () => {
  assert.throws(() => payloadFor('api', 'spike', { rule: { ...byId('spike'), frequency: 45 } }), /frequency 45/);
});

test('diffWorkflow ignores server-side fields and finds real differences', () => {
  const payload = payloadFor('api', 'spike');
  assert.deepEqual(diffWorkflow(stored(payload, 1), payload), []);
  const edited = stored(payload, 1);
  edited.config.frequency = 5;
  edited.enabled = false;
  edited.actionFilters[0].conditions[0].comparison.value = 50;
  edited.detectorIds = ['11'];
  assert.deepEqual(diffWorkflow(edited, payload), ['enabled', 'frequency', 'detectorIds', 'actionFilters']);
});

test('planChanges creates, updates, leaves alone and reports unmanaged alerts', () => {
  const unchanged = payloadFor('api', 'new-issue');
  const outdated = payloadFor('api', 'regression');
  const drifted = stored(outdated, 2);
  drifted.config.frequency = 1440;
  const { items, unmanaged } = planChanges({
    desired: [
      { project: 'api', rule: byId('new-issue'), payload: unchanged },
      { project: 'api', rule: byId('regression'), payload: outdated },
      { project: 'api', rule: byId('spike'), payload: payloadFor('api', 'spike') },
    ],
    existing: [stored(unchanged, 1), drifted, { ...stored(payloadFor('mcp', 'spike'), 3) }],
  });
  assert.deepEqual(items.map((item) => item.type), ['unchanged', 'update', 'create']);
  assert.deepEqual(items[1].changes, ['frequency']);
  assert.deepEqual(unmanaged, ['ponteguai: mcp: Spike']);
});

test('buildUpdateBody keeps the ids of the trigger and filter groups', () => {
  const payload = payloadFor('api', 'spike');
  const body = buildUpdateBody(payload, stored(payload, 1));
  assert.equal(body.triggers.id, '900');
  assert.equal(body.actionFilters[0].id, 'f0');
  assert.equal(payload.triggers.id, undefined);
});

test('syncAlerts dry run reads but never writes', async () => {
  const sentry = fakeSentry();
  const client = createSentryClient({ token: TOKEN, fetch: sentry.fetch });
  const { items } = await syncAlerts({ client, org: 'ponteguai', projects: ['api', 'mcp'], apply: false });
  assert.equal(items.length, 6);
  assert.ok(items.every((item) => item.type === 'create' && item.applied === false));
  assert.ok(sentry.calls.every((call) => call.method === 'GET'));
});

test('syncAlerts --apply creates the missing alerts, connected to the error monitors only, and a second run changes nothing', async () => {
  const sentry = fakeSentry();
  const client = createSentryClient({ token: TOKEN, fetch: sentry.fetch });
  const result = await syncAlerts({ client, org: 'ponteguai', projects: ['api', 'mcp'], apply: true });
  const posts = sentry.calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 6);
  assert.deepEqual(posts[0].body.detectorIds, [11, 12]);
  assert.deepEqual(posts[3].body.detectorIds, [21]);
  assert.ok(result.items.every((item) => item.applied));
  assert.ok(sentry.calls.every((call) => call.authorization === `Bearer ${TOKEN}`));

  const second = fakeSentry({ workflows: posts.map((post, index) => stored(post.body, index + 1)) });
  const again = await syncAlerts({ client: createSentryClient({ token: TOKEN, fetch: second.fetch }), org: 'ponteguai', projects: ['api', 'mcp'], apply: true });
  assert.ok(again.items.every((item) => item.type === 'unchanged'));
  assert.ok(second.calls.every((call) => call.method === 'GET'));
  // the workflow list is paginated: both pages were read
  assert.equal(second.calls.filter((call) => call.path.endsWith('/workflows/')).length, 2);
});

test('syncAlerts --apply updates a drifted alert with PUT and leaves other people\'s alerts alone', async () => {
  const payload = payloadFor('api', 'spike', { detectorIds: [11, 12] });
  const drifted = stored(payload, 5);
  drifted.enabled = false;
  const foreign = { ...stored(payload, 6), name: 'Notify the team about everything' };
  const sentry = fakeSentry({ workflows: [foreign, drifted] });
  const { items } = await syncAlerts({ client: createSentryClient({ token: TOKEN, fetch: sentry.fetch }), org: 'ponteguai', projects: ['api'], rules: [byId('spike')], apply: true });
  assert.equal(items[0].type, 'update');
  const writes = sentry.calls.filter((call) => call.method !== 'GET');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'PUT');
  assert.equal(writes[0].path, '/api/0/organizations/ponteguai/workflows/5/');
  assert.equal(writes[0].body.enabled, true);
});

test('syncAlerts --notify-email resolves the member and fails clearly when there is none', async () => {
  const members = [{ id: '1', email: 'Ops@Example.com', user: { id: '4242', email: 'ops@example.com' } }, { id: '2', email: 'x@example.com', user: null }];
  const sentry = fakeSentry({ members });
  await syncAlerts({ client: createSentryClient({ token: TOKEN, fetch: sentry.fetch }), org: 'ponteguai', projects: ['api'], notifyEmail: 'ops@example.com', apply: true });
  const post = sentry.calls.find((call) => call.method === 'POST');
  assert.deepEqual(post.body.actionFilters[0].actions[0].config, { targetType: 'user', targetDisplay: null, targetIdentifier: '4242' });
  assert.match(sentry.calls[0].search, /query=email%3Aops%40example\.com/);

  await assert.rejects(
    syncAlerts({ client: createSentryClient({ token: TOKEN, fetch: fakeSentry().fetch }), org: 'ponteguai', projects: ['api'], notifyEmail: 'nobody@example.com' }),
    /no active member/,
  );
});

test('a project without monitors is reported and the others still sync', async () => {
  const sentry = fakeSentry({ detectors: { api: [11], mcp: [] } });
  const { items } = await syncAlerts({ client: createSentryClient({ token: TOKEN, fetch: sentry.fetch }), org: 'ponteguai', projects: ['mcp', 'api'], apply: true });
  assert.equal(items.filter((item) => item.type === 'error').length, 3);
  assert.equal(items.filter((item) => item.applied).length, 3);
});

test('the client retries a 429 and never puts the token in an error', async () => {
  let calls = 0;
  const sleeps = [];
  const rateLimited = async () => (++calls === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '3' } }) : new Response('[]', { status: 200 }));
  const client = createSentryClient({ token: TOKEN, fetch: rateLimited, sleep: async (ms) => sleeps.push(ms) });
  assert.deepEqual(await client.listWorkflows('ponteguai'), []);
  assert.deepEqual(sleeps, [3000]);

  const leaking = createSentryClient({ token: TOKEN, fetch: async () => new Response(JSON.stringify({ detail: `bad token ${TOKEN}` }), { status: 401 }) });
  await assert.rejects(leaking.listWorkflows('ponteguai'), (error) => error.status === 401 && !error.message.includes(TOKEN) && error.message.includes('***'));
});

test('parseArgs applies the defaults and validates the input', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.org, 'ponteguai');
  assert.deepEqual(defaults.projects, ['api', 'mcp', 'dashboard', 'storefront']);
  assert.equal(defaults.apply, false);
  const custom = parseArgs(['--apply', '--org=acme', '--projects', 'api, mcp', '--rules', 'spike', '--notify-email', 'a@b.co'], {});
  assert.deepEqual([custom.apply, custom.org, custom.projects, custom.rules, custom.notifyEmail], [true, 'acme', ['api', 'mcp'], ['spike'], 'a@b.co']);
  assert.equal(parseArgs([], { SENTRY_URL: 'https://de.sentry.io/' }).baseUrl, 'https://de.sentry.io');
  assert.throws(() => parseArgs(['--apply', '--dry-run']), /exclude each other/);
  assert.throws(() => parseArgs(['--projects', 'a/b']), /invalid project/);
  assert.throws(() => parseArgs(['--rules', 'nope']), /unknown rule/);
  assert.throws(() => parseArgs(['--notify-email', 'nope']), /invalid e-mail/);
  assert.throws(() => parseArgs(['--base-url', 'http://sentry.example.com']), /https/);
  assert.throws(() => parseArgs(['--org']), /needs a value/);
  assert.throws(() => parseArgs(['--wat']), /unknown argument/);
});

test('main: --apply needs the token, a dry run without it lists the alerts, and no output carries the token', async () => {
  const out = [];
  const io = { log: (line) => out.push(line), error: (line) => out.push(line) };
  assert.equal(await main(['--apply'], {}, io), 2);
  assert.match(out.join('\n'), /SENTRY_AUTH_TOKEN is not set/);

  out.length = 0;
  assert.equal(await main([], {}, io), 0);
  assert.match(out.join('\n'), /ponteguai: storefront: Spike/);

  out.length = 0;
  const sentry = fakeSentry();
  assert.equal(await main(['--apply', '--projects', 'api'], { SENTRY_AUTH_TOKEN: TOKEN }, io, { fetch: sentry.fetch }), 0);
  assert.match(out.join('\n'), /created\s+ponteguai: api: New issue/);
  assert.ok(!out.join('\n').includes(TOKEN));

  out.length = 0;
  const denied = async () => new Response('{"detail":"You do not have permission"}', { status: 403 });
  assert.equal(await main([], { SENTRY_AUTH_TOKEN: TOKEN }, io, { fetch: denied }), 2);
  assert.match(out.join('\n'), /alerts:write/);
  assert.ok(!out.join('\n').includes(TOKEN));
});

test('ruleName always starts with the prefix the script owns', () => {
  for (const rule of RULES) assert.ok(ruleName('api', rule).startsWith('ponteguai:'));
});
