import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkService,
  evaluateResponse,
  formatTable,
  issueTitle,
  lastNotification,
  main,
  matchesJson,
  parseExpect,
  parseServices,
  planIssueActions,
  probe,
  resolveUrl,
} from './uptime-check.mjs';

const respond = (status, body = '') => async () => new Response(body, { status });
const noSleep = async () => {};

test('resolveUrl appends the default path only to a bare origin', () => {
  assert.equal(resolveUrl('https://api.example.com', '/health'), 'https://api.example.com/health');
  assert.equal(resolveUrl(' https://api.example.com/ ', '/health'), 'https://api.example.com/health');
  assert.equal(resolveUrl('https://api.example.com/health/ready', '/health'), 'https://api.example.com/health/ready');
  assert.equal(resolveUrl('https://example.com/docs', null), 'https://example.com/docs');
  assert.equal(resolveUrl('https://example.com', null), 'https://example.com/');
  assert.throws(() => resolveUrl('api.example.com', '/health'), /valid URL/);
  assert.throws(() => resolveUrl('ftp://example.com', '/health'), /https/);
  assert.throws(() => resolveUrl('https://user:pass@example.com', '/health'), /credentials/);
});

test('parseExpect reads JSON objects and plain substrings', () => {
  assert.equal(parseExpect(''), null);
  assert.deepEqual(parseExpect('{"status":"ok"}'), { json: { status: 'ok' } });
  assert.deepEqual(parseExpect('"status":"ok"'), { contains: '"status":"ok"' });
  assert.throws(() => parseExpect('{nope'), /not valid JSON/);
});

test('parseServices skips unset variables and reports invalid ones', () => {
  const { services, errors } = parseServices({
    UPTIME_API_URL: 'https://api.example.com',
    UPTIME_MCP_URL: '  ',
    UPTIME_DASHBOARD_URL: 'not a url',
    UPTIME_DOCS_URL: 'https://docs.example.com/',
    UPTIME_STOREFRONT_URL: 'https://example.com',
    UPTIME_STOREFRONT_EXPECT: 'ok',
  });
  assert.deepEqual(
    services.map((service) => [service.key, service.url]),
    [
      ['api', 'https://api.example.com/health'],
      ['storefront', 'https://example.com/api/health'],
      ['docs', 'https://docs.example.com/'],
    ],
  );
  assert.deepEqual(services[0].expect, { json: { status: 'ok' } });
  assert.deepEqual(services[1].expect, { contains: 'ok' });
  assert.equal(services[2].expect, null);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^UPTIME_DASHBOARD_URL: /);
});

test('parseServices with nothing configured is empty, not an error', () => {
  assert.deepEqual(parseServices({}), { services: [], errors: [] });
});

test('matchesJson is a subset match', () => {
  assert.ok(matchesJson({ status: 'ok', version: '1.2.3' }, { status: 'ok' }));
  assert.ok(!matchesJson({ status: 'degraded' }, { status: 'ok' }));
  assert.ok(!matchesJson(null, { status: 'ok' }));
  assert.ok(!matchesJson({}, { status: 'ok' }));
  assert.ok(matchesJson({ a: { b: 1, c: 2 } }, { a: { b: 1 } }));
});

test('evaluateResponse needs 2xx and the expected body', () => {
  const expectOk = { json: { status: 'ok' } };
  assert.deepEqual(evaluateResponse({ status: 200, body: '{"status":"ok"}' }, expectOk), { ok: true });
  assert.deepEqual(evaluateResponse({ status: 204, body: '' }, null), { ok: true });
  assert.equal(evaluateResponse({ status: 503, body: '{"status":"ok"}' }, expectOk).reason, 'HTTP 503');
  assert.equal(evaluateResponse({ status: 301, body: '' }, null).ok, false);
  assert.equal(evaluateResponse({ status: 200, body: '<html>' }, expectOk).reason, 'body is not JSON');
  assert.equal(evaluateResponse({ status: 200, body: '{"status":"down"}' }, expectOk).ok, false);
  assert.equal(evaluateResponse({ status: 200, body: 'all good' }, { contains: 'good' }).ok, true);
  assert.equal(evaluateResponse({ status: 200, body: 'maintenance' }, { contains: 'good' }).ok, false);
});

test('probe reports network failures and timeouts without throwing', async () => {
  const service = { url: 'https://api.example.com/health', expect: null };
  const refused = await probe(service, { fetch: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'ECONNREFUSED');
  const slow = await probe(service, { timeoutMs: 5, fetch: (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))) });
  assert.equal(slow.ok, false);
  assert.match(slow.reason, /timeout after 5 ms/);
});

test('checkService retries once and is up when the second probe passes', async () => {
  const answers = [503, 200];
  let calls = 0;
  const sleeps = [];
  const result = await checkService(
    { key: 'api', name: 'API', url: 'https://api.example.com/health', expect: null },
    { fetch: async () => new Response('', { status: answers[calls++] }), sleep: async (ms) => sleeps.push(ms) },
  );
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.deepEqual(sleeps, [20_000]);
});

test('checkService is down only after both probes fail', async () => {
  let calls = 0;
  const result = await checkService(
    { key: 'api', name: 'API', url: 'https://api.example.com/health', expect: { json: { status: 'ok' } } },
    { fetch: async () => { calls += 1; return new Response('{"status":"ok"}', { status: 500 }); }, sleep: noSleep },
  );
  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'HTTP 500');
  assert.equal(result.attempts, 2);
});

const down = { key: 'api', name: 'API', url: 'https://api.example.com/health', ok: false, status: 503, reason: 'HTTP 503', attempts: 2, latencyMs: 40 };
const up = { ...down, ok: true, status: 200, reason: undefined, attempts: 1 };
const now = Date.parse('2026-01-01T12:00:00Z');
const openIssue = (overrides = {}) => ({ number: 7, title: issueTitle('API'), created_at: '2026-01-01T10:00:00Z', lastNotifiedAt: Date.parse('2026-01-01T10:00:00Z'), ...overrides });

test('planIssueActions opens one issue for a service that is down', () => {
  const actions = planIssueActions({ results: [down], issues: [], now, runUrl: 'https://github.com/o/r/actions/runs/1' });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'open');
  assert.equal(actions[0].title, 'Uptime: API is down');
  assert.match(actions[0].body, /HTTP 503/);
  assert.match(actions[0].body, /actions\/runs\/1/);
});

test('planIssueActions comments at most once per hour on an open issue', () => {
  const recent = openIssue({ lastNotifiedAt: now - 59 * 60 * 1000 });
  assert.deepEqual(planIssueActions({ results: [down], issues: [recent], now }), []);
  const stale = openIssue({ lastNotifiedAt: now - 60 * 60 * 1000 });
  const [action] = planIssueActions({ results: [down], issues: [stale], now });
  assert.equal(action.type, 'comment');
  assert.equal(action.number, 7);
});

test('planIssueActions closes the issue with a recovered comment', () => {
  const [action] = planIssueActions({ results: [up], issues: [openIssue()], now });
  assert.equal(action.type, 'close');
  assert.equal(action.number, 7);
  assert.match(action.body, /Recovered/);
});

test('planIssueActions does nothing for a healthy service without an issue or for other services', () => {
  assert.deepEqual(planIssueActions({ results: [up], issues: [], now }), []);
  assert.deepEqual(planIssueActions({ results: [up], issues: [openIssue({ title: 'Uptime: Docs is down' })], now }), []);
});

test('planIssueActions keeps the oldest duplicate and closes the rest', () => {
  const actions = planIssueActions({ results: [down], issues: [openIssue({ number: 9 }), openIssue({ number: 7, lastNotifiedAt: now })], now });
  assert.deepEqual(actions.map((action) => [action.type, action.number]), [['close', 9]]);
  assert.match(actions[0].body, /Duplicate of #7/);
});

test('lastNotification uses the latest marker comment, else the issue creation', () => {
  const issue = { created_at: '2026-01-01T10:00:00Z' };
  const comments = [
    { body: 'a human comment', created_at: '2026-01-01T11:30:00Z' },
    { body: '<!-- uptime:api -->\nStill down', created_at: '2026-01-01T11:00:00Z' },
    { body: '<!-- uptime:docs -->\nStill down', created_at: '2026-01-01T11:45:00Z' },
  ];
  assert.equal(lastNotification(issue, comments, 'api'), Date.parse('2026-01-01T11:00:00Z'));
  assert.equal(lastNotification(issue, [], 'api'), Date.parse('2026-01-01T10:00:00Z'));
});

test('formatTable aligns the columns', () => {
  const table = formatTable([up, down]).split('\n');
  assert.equal(table.length, 4);
  assert.match(table[0], /^Service\s+State\s+HTTP/);
  assert.match(table[3], /DOWN\s+503/);
});

test('main exits 0 with nothing configured, 1 when a service is down, 2 on bad configuration', async () => {
  const lines = [];
  const io = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
  assert.equal(await main([], {}, io), 0);
  assert.match(lines[0], /nothing to check/);

  const healthy = { fetch: respond(200, '{"status":"ok"}'), sleep: noSleep };
  assert.equal(await main([], { UPTIME_API_URL: 'https://api.example.com' }, io, healthy), 0);

  const broken = { fetch: respond(502), sleep: noSleep };
  assert.equal(await main([], { UPTIME_API_URL: 'https://api.example.com' }, io, broken), 1);

  assert.equal(await main([], { UPTIME_API_URL: 'nope' }, io, healthy), 2);
  assert.equal(await main(['--wat'], {}, io), 2);
});
