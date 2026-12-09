import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retrievalFreshness, targetCoverage } from '../src/ingestion/coverage.mts';
import { acceptsSlot, configurations, policy, utcHour } from '../src/ingestion/policy.mts';
import { providerUrl, retrieve } from '../src/ingestion/provider.mts';
import type { Transport } from '../src/ingestion/provider.mts';
import { normalizeSnapshot } from '../src/source-data/normalize.mts';
import { syntheticContext, syntheticWeather } from './synthetic-open-meteo-v1.mts';

const slot = syntheticContext.requestHour * 1_000;
const weather = configurations[0]!;
const marine = configurations[1]!;

function runtime(transport: Transport, initial = slot) {
  let now = initial;
  const waits: number[] = [];
  return {
    waits, transport, now: () => now,
    advance(ms: number) { now += ms; },
    delay(ms: number, signal?: AbortSignal) {
      if (signal) return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      waits.push(ms);
      now += ms;
      return Promise.resolve();
    },
  };
}

test('constructs each approved versioned request and checks UTC slots', () => {
  assert.deepEqual(configurations.map(({ source }) => source.kind), [
    'weather', 'marine', 'weather', 'marine', 'weather', 'marine',
  ]);
  assert.equal(new Set(configurations.map(({ point }) => point.id)).size, 6);
  for (const config of configurations) {
    const { source, point } = config;
    const url = new URL(providerUrl(config));
    assert.equal(url.origin + url.pathname, source.endpoint);
    for (const [key, value] of Object.entries({ ...source.parameters, ...point.coordinates })) {
      assert.equal(url.searchParams.get(key), String(value));
    }
    assert.equal(url.searchParams.get('hourly'), source.variables.map(({ name }) => name).join(','));
  }
  const dst = Date.parse('2026-03-29T03:00:00Z');
  assert.equal(utcHour(dst + 1), dst / 1_000);
  assert.equal(acceptsSlot(policy.cron, dst, dst), true);
  assert.equal(acceptsSlot(policy.cron, dst, dst - 1), false);
  assert.equal(acceptsSlot(policy.cron, dst, dst + policy.startWindowMs), false);
  assert.equal(acceptsSlot(policy.cron, dst, dst + policy.startWindowMs - 1), true);
  assert.equal(acceptsSlot('invalid', dst, dst), false);
  assert.equal(acceptsSlot(policy.cron, dst + 1, dst + 1), false);
  assert.equal(acceptsSlot(policy.cron, NaN, dst), false);
});

test('rejects redirects, permanent failures, oversized streams and invalid payloads without retry', async () => {
  const cases = [
    [() => new Response(null, { status: 302 }), 'redirect'],
    [() => new Response(null, { status: 404 }), 'http'],
    [() => new Response('bad', { headers: { 'Content-Length': String(policy.maxBodyBytes + 1) } }), 'oversized'],
    [() => new Response(new Uint8Array(policy.maxBodyBytes + 1)), 'oversized'],
    [() => new Response('{'), 'invalid_json'],
    [() => new Response('{}'), 'invalid_schema'],
  ] as const;
  for (const [make, code] of cases) {
    const deps = runtime(async (_url, init) => {
      assert.equal(init.redirect, 'manual');
      return make();
    });
    const read = await retrieve(deps, weather, 'snapshot', slot + policy.softBudgetMs, new Map());
    assert.equal(read.attempts, 1);
    assert.equal(read.result.ok ? 'ok' : read.result.code, code);
  }
});

test('timeout covers a stalled response body and aborts both requests', async () => {
  let requests = 0;
  let aborts = 0;
  const deps = runtime(async (_url, init) => {
    requests++;
    return new Response(new ReadableStream({
      start(controller) {
        init.signal?.addEventListener('abort', () => {
          aborts++;
          controller.error(new Error('aborted'));
        }, { once: true });
      },
    }));
  });
  const result = await retrieve({
    ...deps,
    async delay(ms) { deps.advance(ms); },
  }, weather, 'timeout', slot + policy.softBudgetMs, new Map());
  assert.equal(result.result.ok ? 'ok' : result.result.code, 'timeout');
  assert.equal(result.attempts, 2);
  assert.equal(requests, 2);
  assert.equal(aborts, 2);
});

test('uses bounded retries and obeys Retry-After with endpoint-specific suppression', async () => {
  let requests = 0;
  const recovered = runtime(async () => {
    requests++;
    if (requests === 1) throw new Error('test network error');
    return Response.json(syntheticWeather());
  });
  const first = await retrieve(recovered, weather, 'retry', slot + policy.softBudgetMs, new Map());
  assert.equal(first.result.ok, true);
  assert.equal(first.attempts, 2);
  assert.deepEqual(recovered.waits, [policy.retryDelayMs]);

  for (const retryAfter of [
    '7', new Date(slot + 7_000).toUTCString(), 'Thursday, 01-Jan-26 00:00:07 GMT', 'Thu Jan  1 00:00:07 2026',
  ]) {
    let weatherRequests = 0;
    const throttled = runtime(async (url) => new URL(url).pathname === '/v1/forecast' && weatherRequests++ === 0
      ? new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } })
      : new Response(null, { status: 403 }));
    const suppression = new Map<string, number>();
    const deadline = slot + policy.softBudgetMs;
    assert.equal((await retrieve(throttled, weather, '429', deadline, suppression)).attempts, 1);
    assert.equal(suppression.get(weather.source.endpoint), slot + 7_000);
    assert.equal((await retrieve(throttled, weather, 'suppressed', deadline, suppression)).attempts, 0);
    assert.equal((await retrieve(throttled, marine, 'marine', deadline, suppression)).attempts, 1);
    assert.deepEqual(throttled.waits, []);
    throttled.advance(6_999);
    assert.equal((await retrieve(throttled, weather, 'still-suppressed', deadline, suppression)).attempts, 0);
    throttled.advance(1);
    assert.equal((await retrieve(throttled, weather, 'suppression-ended', deadline, suppression)).attempts, 1);
    assert.equal(weatherRequests, 2);
  }

  let calls = 0;
  const transient = runtime(async () => {
    calls++;
    return new Response(null, { status: calls === 1 ? 429 : 503, headers: { 'Retry-After': '3' } });
  });
  assert.equal((await retrieve(transient, weather, 'transient', slot + policy.softBudgetMs, new Map())).attempts, 2);
  assert.deepEqual(transient.waits, [3_000]);
});

test('interprets an RFC 850 two-digit year within the HTTP-date window', async () => {
  const initial = Date.UTC(2050, 0, 1);
  const deps = runtime(async () =>
    new Response(null, { status: 429, headers: { 'Retry-After': 'Saturday, 01-Jan-50 00:00:07 GMT' } }), initial);
  const suppression = new Map<string, number>();
  assert.equal((await retrieve(deps, weather, 'rfc850-year', initial + policy.softBudgetMs, suppression)).attempts, 1);
  assert.equal(suppression.get(weather.source.endpoint), initial + 7_000);

  const nearCutoff = Date.UTC(2026, 0, 1);
  let attempts = 0;
  const past = runtime(async () => ++attempts === 1
    ? new Response(null, { status: 429, headers: { 'Retry-After': 'Thursday, 01-Jan-76 00:00:01 GMT' } })
    : new Response(null, { status: 404 }), nearCutoff);
  assert.equal((await retrieve(past, weather, 'rfc850-past', nearCutoff + policy.softBudgetMs, new Map())).attempts, 2);
  assert.deepEqual(past.waits, []);
});

test('retries an ambiguous UTC request hour without reinterpreting the returned window', async () => {
  let calls = 0;
  const deps = runtime(async () => {
    const at = deps.now();
    if (calls++ === 0) deps.advance(1_000);
    return Response.json(syntheticWeather(utcHour(at)));
  }, slot + 3_599_900);
  const outcome = await retrieve(deps, weather, 'boundary', slot + 3_630_000, new Map());
  assert.equal(outcome.attempts, 2);
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.result.ok && outcome.result.snapshot.window.requestHour, (slot + 3_600_000) / 1_000);
});

test('evaluates exact target windows, missingness and retrieval freshness independently', () => {
  const input = syntheticWeather();
  const normalized = normalizeSnapshot('weather', 'sobieszewo', input, syntheticContext);
  assert.ok(normalized.ok);
  const snapshot = normalized.snapshot;
  assert.equal(targetCoverage(snapshot, snapshot.window), 'complete');
  assert.equal(targetCoverage(snapshot, { ...snapshot.window, requestHour: snapshot.window.requestHour + 3600 }), 'partial');
  assert.equal(targetCoverage(snapshot, { ...snapshot.window, historyStart: snapshot.window.historyStart - 3600 }), 'partial');
  input.hourly.wind_direction_10m[72] = null;
  const partial = normalizeSnapshot('weather', 'sobieszewo', input, syntheticContext);
  assert.ok(partial.ok);
  assert.equal(targetCoverage(partial.snapshot, partial.snapshot.window), 'partial');
  assert.equal(targetCoverage(snapshot, {
    historyStart: snapshot.window.forecastEndExclusive,
    requestHour: snapshot.window.forecastEndExclusive,
    forecastEndExclusive: snapshot.window.forecastEndExclusive + 3600,
  }), 'unavailable');
  assert.deepEqual([null, -1, 0, 6 * 3600 - 1, 6 * 3600, 12 * 3600 - 1, 12 * 3600].map((age) =>
    retrievalFreshness(age === null ? null : 100_000, age === null ? 0 : 100_000 + age)),
  ['absent', 'future', 'recent', 'recent', 'stale', 'stale', 'expired']);
});
