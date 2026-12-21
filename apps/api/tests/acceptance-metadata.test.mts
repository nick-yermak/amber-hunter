import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { collectMetadata, endpoint } from '../tools/collect-marine-metadata.mts';
import { policy } from '../src/ingestion/policy.mts';
import type { Transport } from '../src/ingestion/provider.mts';

const startText = '2026-12-15T00:00:00Z';
const expiryText = '2026-12-17T00:00:00Z';
const start = Date.parse(startText);
const cadence = 15 * 60_000;

async function harness(t: TestContext, fetch: Transport) {
  const archive = await mkdtemp(join(tmpdir(), 'fdf4-metadata-'));
  t.after(() => rm(archive, { recursive: true, force: true }));
  await mkdir(join(archive, 'metadata'));
  let now = start;
  const runtime = {
    now: () => now,
    wait: async (ms: number) => { now += ms; },
    fetch,
  };
  const path = join(archive, 'metadata', 'capture');
  return {
    archive, path, runtime, advance: (ms: number) => { now += ms; },
    run: () => collectMetadata(archive, startText, expiryText, runtime),
    ledger: async () => (await readFile(join(path, 'attempts.ndjson'), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line)),
  };
}

test('metadata collector makes 192 bounded calls, checks the exact endpoint and preserves raw bytes', async (t) => {
  const times: number[] = [];
  const fixture = '{ "synthetic": true }\n';
  const env = await harness(t, async (url, init) => {
    assert.equal(url, endpoint);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.method, 'GET');
    assert.ok(init.signal instanceof AbortSignal);
    times.push(env.runtime.now());
    return new Response(fixture, { headers: { etag: '"fixture"', 'set-cookie': 'ignore-me' } });
  });
  assert.deepEqual(await env.run(), { attempts: 192, stop: 'window_complete' });
  assert.deepEqual(times, Array.from({ length: 192 }, (_, index) => start + index * cadence));
  const records = await env.ledger();
  assert.equal(records[0].maxAttempts, 200);
  assert.deepEqual(records[2].headers, { etag: '"fixture"', 'content-type': 'text/plain;charset=UTF-8' });
  assert.equal(await readFile(join(env.path, records[2].bodyFile), 'utf8'), fixture);
  assert.equal((await readdir(env.path)).length, 193);
});

test('missing ticks, redirects, failures and oversized bodies produce no retries; 429 ends the process', async (t) => {
  let calls = 0;
  const env = await harness(t, async () => {
    calls++;
    switch (calls) {
      case 1:
        env.advance(cadence * 2);
        return new Response(null, { status: 302, headers: { location: 'https://example.invalid/' } });
      case 2: throw new Error('synthetic network failure');
      case 3: return new Response(new Uint8Array(policy.maxBodyBytes + 1));
      default: return new Response('rate limited', { status: 429 });
    }
  });
  const result = await env.run();
  assert.deepEqual(result, { attempts: 4, stop: 'rate_limited' });
  assert.equal(calls, 4);
  const records = await env.ledger();
  assert.deepEqual(records.filter((row) => row.event === 'result').map((row) => row.outcome),
    ['redirect', 'network_error', 'oversized', 'http_error']);
  assert.equal(records.filter((row) => row.event === 'missed').length, 1);
  env.advance(start - env.runtime.now());
  await assert.rejects(env.run(), { code: 'EEXIST' });
  assert.equal(calls, 4);
});

test('collector rejects invalid windows before creating evidence or using transport', async (t) => {
  const env = await harness(t, async () => assert.fail('transport used'));
  await assert.rejects(collectMetadata(env.archive, startText, '2026-12-17T03:00:00Z', env.runtime), /48-hour/);
  env.advance(cadence);
  await assert.rejects(env.run(), /within 15 minutes/);
  await assert.rejects(readdir(env.path), { code: 'ENOENT' });
});
