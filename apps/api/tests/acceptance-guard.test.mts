import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { policy } from '../src/ingestion/policy.mts';
import { createAcceptanceHandler } from '../src/acceptance/worker.mts';
import worker from '../src/acceptance/worker.mts';
import { liveWindowMs } from '../src/acceptance/window.mts';

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const start = Date.parse('2026-12-15T00:00:00Z');
const expiry = start + liveWindowMs;
const event = { scheduledTime: start, cron: policy.cron };
const bounds = { OPEN_METEO_LIVE: 'true', ACCEPTANCE_START_UTC: iso(start), ACCEPTANCE_EXPIRY_UTC: iso(expiry) };
const db = new Proxy({} as D1Database, { get: () => assert.fail('D1 accessed') });
const neverDelegate = async () => assert.fail('Rejected invocation delegated to ingestion');

test('acceptance handler blocks invalid configuration and schedule before accessing D1 or fetch', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('provider accessed'));
  const check = createAcceptanceHandler(() => start, neverDelegate);
  for (const vars of [
    {},
    { ...bounds, ACCEPTANCE_EXPIRY_UTC: undefined },
    { ...bounds, ACCEPTANCE_EXPIRY_UTC: bounds.ACCEPTANCE_START_UTC },
    { ...bounds, ACCEPTANCE_START_UTC: '2026-02-30T00:00:00Z' },
    { ...bounds, ACCEPTANCE_START_UTC: '2026-12-15T00:00:00+00:00' },
    { ...bounds, ACCEPTANCE_START_UTC: '2026-12-15T00:00:00' },
    { ...bounds, ACCEPTANCE_START_UTC: iso(start + 1_000), ACCEPTANCE_EXPIRY_UTC: iso(expiry + 1_000) },
    { ...bounds, ACCEPTANCE_EXPIRY_UTC: iso(expiry + policy.intervalMs) },
    { ...bounds, OPEN_METEO_LIVE: 'TRUE' },
    { ...bounds, OPEN_METEO_LIVE: 'false' },
  ]) await check(event, { DB: db, ...vars });

  for (const invalid of [
    { ...event, cron: '* * * * *' },
    { ...event, scheduledTime: start + 1 },
    { ...event, scheduledTime: Number.NaN },
    { ...event, scheduledTime: start + policy.intervalMs },
    { ...event, scheduledTime: expiry },
  ]) await check(invalid, { DB: db, ...bounds });
  await createAcceptanceHandler(() => start - 1, neverDelegate)(event, { DB: db, ...bounds });
  await createAcceptanceHandler(() => expiry, neverDelegate)(event, { DB: db, ...bounds });
  const shifted = { ...bounds, ACCEPTANCE_START_UTC: iso(start + policy.intervalMs),
    ACCEPTANCE_EXPIRY_UTC: iso(expiry + policy.intervalMs) };
  await createAcceptanceHandler(() => start + policy.intervalMs, neverDelegate)(event, { DB: db, ...shifted });
  assert.equal(fetch.mock.callCount(), 0);
});

test('acceptance handler delegates at inclusive start and tracks the exclusive expiry', async () => {
  let now = start;
  const env = { DB: db, ...bounds };
  const observations: number[] = [];
  const handler = createAcceptanceHandler(() => now, async (controller, passedEnv) => {
    assert.equal(passedEnv, env);
    observations.push(controller.scheduledTime);
    return { status: 'finished', slot: controller.scheduledTime, calls: 0, jobs: [], maintenance: [], failures: [] };
  });
  for (let index = 0; index < 16; index++) {
    now = start + policy.intervalMs * index;
    await handler({ ...event, scheduledTime: now }, env);
  }
  now = expiry - 1;
  await handler({ ...event, scheduledTime: expiry - policy.intervalMs }, env);
  now = expiry;
  await handler({ ...event, scheduledTime: expiry }, env);
  assert.deepEqual(observations, Array.from({ length: 16 }, (_, index) => start + policy.intervalMs * index));
});

test('policy v1 admits a scheduled slot until the exact exclusive 15-minute boundary', async (t) => {
  const boundary = start + 15 * 60_000;
  let now = boundary - 1;
  const delegate = t.mock.fn(async () => ({
    status: 'finished' as const, slot: start, calls: 0, jobs: [], maintenance: [], failures: [],
  }));
  const handler = createAcceptanceHandler(() => now, delegate);
  await handler(event, { DB: db, ...bounds });
  assert.equal(delegate.mock.callCount(), 1);
  now = boundary;
  await handler(event, { DB: db, ...bounds });
  assert.equal(delegate.mock.callCount(), 1);
});

test('smoke accepts exactly the full soft budget and rejects one millisecond less', async () => {
  const expiry = start + policy.startWindowMs;
  const env = { DB: db, ...bounds, OPEN_METEO_LIVE: 'false', ACCEPTANCE_EXPIRY_UTC: iso(expiry) };
  const lastStart = expiry - policy.softBudgetMs;
  let now = lastStart;
  let calls = 0;
  const handler = createAcceptanceHandler(() => now, async () => {
    calls++;
    return { status: 'finished', slot: start, calls: 0, jobs: [], maintenance: [], failures: [] };
  });
  await handler(event, env);
  assert.equal(calls, 1);
  now++;
  await handler(event, env);
  assert.equal(calls, 1);
});

test('acceptance template is inert, scheduled-only and isolated from local defaults', async () => {
  const config = JSON.parse(readFileSync(new URL('../wrangler.acceptance.template.json', import.meta.url), 'utf8'));
  assert.equal(config.main, 'src/acceptance/worker.mts');
  assert.equal(config.name, 'amber-hunter-fdf4-acceptance');
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(config.routes, []);
  assert.equal(config.assets, undefined);
  assert.deepEqual(config.triggers, { crons: [policy.cron] });
  assert.deepEqual(config.observability, {
    enabled: true, head_sampling_rate: 1, logs: { enabled: true, invocation_logs: true },
    traces: { enabled: false }, issues: { enabled: false },
  });
  assert.deepEqual(config.d1_databases, [{
    binding: 'DB', database_name: 'amber-hunter-fdf4-acceptance-db',
    database_id: '00000000-0000-0000-0000-000000000000', migrations_dir: 'migrations',
  }]);
  assert.deepEqual(config.vars, {
    OPEN_METEO_LIVE: 'false', ACCEPTANCE_START_UTC: '', ACCEPTANCE_EXPIRY_UTC: '',
  });
  assert.deepEqual(Object.keys(worker), ['scheduled']);
  await createAcceptanceHandler(() => start, neverDelegate)(event, { DB: db, ...config.vars });
});
