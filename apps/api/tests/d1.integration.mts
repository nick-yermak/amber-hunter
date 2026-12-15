import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { createSnapshotStore, latestSnapshotsSql, retentionCandidatesSql } from '../src/persistence/snapshot-store.mts';
import { normalizeSnapshot } from '../src/source-data/normalize.mts';
import { syntheticContext, syntheticMarine, syntheticWeather } from './synthetic-open-meteo-v1.mts';

process.env.WRANGLER_SEND_METRICS = 'false';
process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false';

const root = fileURLToPath(new URL('../', import.meta.url));
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
const configPath = join(root, 'wrangler.jsonc');
const fetchedAt = syntheticContext.fetchedAt;

function fixtures() {
  const weather = syntheticWeather();
  const marine = syntheticMarine();
  weather.hourly.wind_speed_10m[0] = 0;
  weather.hourly.wind_gusts_10m[72] = null;
  marine.hourly.wave_height[0] = 0;
  marine.hourly.wave_period[72] = null;
  const normalizedWeather = normalizeSnapshot('weather', 'sobieszewo', weather, {
    ...syntheticContext,
    id: 'weather-v1',
    evidence: { actualModel: { value: 'synthetic', origin: 'fixture v1', verification: 'reported' } },
  });
  const normalizedMarine = normalizeSnapshot('marine', 'sobieszewo', marine, {
    ...syntheticContext, id: 'marine-v1',
  });
  assert.equal(normalizedWeather.ok, true);
  assert.equal(normalizedMarine.ok, true);
  return { weather: normalizedWeather.snapshot, marine: normalizedMarine.snapshot };
}

function migrate(path: string) {
  return execFileSync(process.execPath, [
    wrangler, 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', path,
  ], { cwd: root, encoding: 'utf8', timeout: 30_000 });
}

function insertRow(db: D1Database, snapshot: ReturnType<typeof fixtures>['weather'], payload: string) {
  return db.prepare(`
    INSERT INTO source_snapshots
    (id, source_kind, configuration_id, configuration_version, schema_version, fetched_at, request_hour, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(snapshot.id, snapshot.kind, snapshot.configuration.id, snapshot.configuration.version,
    snapshot.schemaVersion, snapshot.fetchedAt, snapshot.window.requestHour, payload).run();
}

test('migrated local D1 snapshot store', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'amber-hunter-d1-'));
  let proxy;
  try {
    assert.match(migrate(path), /0001_source_snapshots\.sql/);
    proxy = await getPlatformProxy<Env>({
      configPath, remoteBindings: false, persist: { path: join(path, 'v3') },
    });
    const persistedDb = proxy.env.DB;
    const persisted = createSnapshotStore(persistedDb);
    const { weather, marine } = fixtures();
    const weatherQuery = {
      kind: weather.kind,
      configurationId: weather.configuration.id,
      configurationVersion: weather.configuration.version,
      fetchedAtOrBefore: fetchedAt,
      limit: 10,
    };

    await t.test('both sources round-trip, including nulls, zeros, coordinates, coverage and provenance', async () => {
      await persisted.insert(weather);
      await persisted.insert(marine);
      assert.deepEqual(await persisted.getById(weather.id), weather);
      assert.deepEqual(await persisted.getById(marine.id), marine);
      assert.deepEqual(weather.returnedCoordinates, marine.returnedCoordinates);
      assert.equal(await persisted.getById('missing'), null);
      assert.deepEqual(await persisted.findLatest({ ...weatherQuery, configurationId: 'missing' }), []);
      assert.deepEqual(await persisted.findLatest({ ...weatherQuery, kind: 'marine',
        configurationId: marine.configuration.id }), [marine]);
    });

    await t.test('duplicate and invalid source writes fail independently; SQL rejects updates', async () => {
      await assert.rejects(persisted.insert({ ...marine, id: weather.id }), /already exists/i);
      await assert.rejects(persisted.insert({ ...weather, id: marine.id }), /already exists/i);
      await assert.rejects(persisted.insert({ ...marine, id: 'invalid-marine', returnedCoordinates: {
        latitude: 91, longitude: 0,
      } }), /Invalid snapshot payload/);
      await assert.rejects(persistedDb.prepare('UPDATE source_snapshots SET fetched_at = ? WHERE id = ?')
        .bind(fetchedAt + 1, weather.id).run(), /immutable/i);
      assert.deepEqual(await persisted.getById(weather.id), weather);
      assert.deepEqual(await persisted.getById(marine.id), marine);
      assert.equal(await persisted.getById('invalid-marine'), null);
    });

    await t.test('invalid serialized snapshots are rejected before reaching D1', async () => {
      const { count: before } = await persistedDb.prepare('SELECT count(*) AS count FROM source_snapshots').first();
      const candidate = { ...weather, id: 'invalid-serialized-weather' };
      let serialized = 0;
      const damaged = {
        ...candidate,
        toJSON() {
          serialized++;
          return { ...candidate, hourly: {} };
        },
      };
      await assert.rejects(persisted.insert(damaged), /Invalid snapshot payload: hourly\.validAt/);
      assert.equal(serialized, 1);
      const { count: after } = await persistedDb.prepare('SELECT count(*) AS count FROM source_snapshots').first();
      assert.equal(after, before);
      assert.equal(await persisted.getById(candidate.id), null);
    });

    await t.test('historical request stays intact and latest query isolates source, version and cutoff', async () => {
      const current = { ...weather, id: 'weather-v2', configuration: { ...weather.configuration, version: 2 },
        request: { ...weather.request, coordinates: { latitude: 53.5, longitude: 18.5 } } };
      const historical = {
        ...weather,
        id: 'weather-a-tie',
        request: { ...weather.request, hourly: [...weather.request.hourly].reverse() },
        hourly: { ...weather.hourly, series: [...weather.hourly.series].reverse() },
      };
      const newer = { ...weather, id: 'weather-newer', fetchedAt: fetchedAt + 1 };
      await persisted.insert(historical);
      await persisted.insert(current);
      await persisted.insert(newer);
      assert.deepEqual(await persisted.findLatest({ ...weatherQuery, limit: 1 }), [historical]);
      assert.deepEqual(await persisted.findLatest(weatherQuery), [historical, weather]);
      assert.deepEqual(await persisted.findLatest({ ...weatherQuery, fetchedAtOrBefore: fetchedAt + 1 }), [
        newer, historical, weather,
      ]);
      assert.deepEqual(await persisted.findLatest({ ...weatherQuery, configurationVersion: 2 }), [current]);
      assert.deepEqual(await persisted.getById(historical.id), historical);
      assert.deepEqual(await persisted.getById(weather.id), weather);
      await assert.rejects(persisted.findLatest({ ...weatherQuery, limit: -1 }), RangeError);
      await assert.rejects(persisted.findLatest({ ...weatherQuery, fetchedAtOrBefore: NaN }), RangeError);
    });

    await t.test('schema rejects malformed JSON, unsupported versions and mismatched metadata', async () => {
      const candidate = { ...weather, id: 'invalid-row' };
      for (const payload of ['{', JSON.stringify({ ...candidate, schemaVersion: 2 }),
        JSON.stringify({ ...candidate, fetchedAt: fetchedAt + 1 }), JSON.stringify({ ...candidate, window: {} })]) {
        await assert.rejects(insertRow(persistedDb, candidate, payload), /malformed JSON|CHECK constraint/i);
      }
      assert.equal(await persisted.getById(candidate.id), null);
    });

    await t.test('retention has an exclusive cutoff, stable bounded results and restrictive replay FK', async () => {
      const older = { ...marine, id: 'marine-old', fetchedAt: fetchedAt - 1 };
      const protectedOlder = { ...older, id: 'marine-old-protected' };
      await persisted.insert(older);
      await persisted.insert(protectedOlder);
      await persisted.protectForReplay(protectedOlder.id);
      await assert.rejects(persisted.protectForReplay('missing'), /FOREIGN KEY/i);
      await assert.rejects(persistedDb.prepare('DELETE FROM source_snapshots WHERE id = ?')
        .bind(protectedOlder.id).run(), /FOREIGN KEY/i);
      assert.deepEqual(await persisted.findRetentionCandidates(fetchedAt, 100), [
        { id: older.id, fetchedAt: fetchedAt - 1 },
      ]);
      assert.deepEqual(await persisted.findRetentionCandidates(fetchedAt - 1, 100), []);
      assert.deepEqual(await persisted.findRetentionCandidates(fetchedAt + 1, 2), [
        { id: older.id, fetchedAt: fetchedAt - 1 }, { id: marine.id, fetchedAt },
      ]);
      await assert.rejects(persisted.findRetentionCandidates(fetchedAt, 101), RangeError);
      assert.deepEqual(await persisted.getById(protectedOlder.id), protectedOlder);
    });

    await t.test('latest and retention use bounded index searches and report local metrics', async (t) => {
      const latest = persistedDb.prepare(latestSnapshotsSql)
        .bind(weather.kind, weather.configuration.id, weather.configuration.version, fetchedAt, 2);
      const retention = persistedDb.prepare(retentionCandidatesSql).bind(fetchedAt + 1, 2);
      const latestPlan = await persistedDb.prepare('EXPLAIN QUERY PLAN ' + latestSnapshotsSql)
        .bind(weather.kind, weather.configuration.id, weather.configuration.version, fetchedAt, 2).all();
      const retentionPlan = await persistedDb.prepare('EXPLAIN QUERY PLAN ' + retentionCandidatesSql)
        .bind(fetchedAt + 1, 2).all();
      const plans = [latestPlan.results, retentionPlan.results].map((rows) =>
        rows.map(({ detail }) => String(detail)).join(' | '));
      assert.match(plans[0], /SEARCH .*source_snapshots_configuration_time/i);
      assert.match(plans[1], /SEARCH .*source_snapshots_retention_time/i);
      assert.match(plans[1], /SEARCH .*snapshot_replay_protections/i);
      for (const plan of plans) assert.doesNotMatch(plan, /SCAN |TEMP B-TREE/i);

      const write = await insertRow(persistedDb, { ...weather, id: 'weather-metrics' },
        JSON.stringify({ ...weather, id: 'weather-metrics' }));
      const { meta: latestMeta } = await latest.all();
      const { meta: retentionMeta } = await retention.all();
      t.diagnostic(JSON.stringify({
        weatherPayloadBytes: Buffer.byteLength(JSON.stringify(weather)),
        marinePayloadBytes: Buffer.byteLength(JSON.stringify(marine)),
        databaseBytes: retentionMeta.size_after,
        operations: { insert: write.meta, latest: latestMeta, retention: retentionMeta },
        plans,
      }));
    });

    await t.test('a normalized negative zero round-trips as a JSON number', async () => {
      const input = syntheticWeather();
      input.hourly.wind_speed_10m[0] = -0;
      const result = normalizeSnapshot('weather', 'sobieszewo', input, {
        ...syntheticContext, id: 'weather-negative-zero',
      });
      assert.equal(result.ok, true);
      assert.ok(Object.is(result.snapshot.hourly.series[0]?.values[0], -0));
      await persisted.insert(result.snapshot);
      assert.deepEqual(await persisted.getById(result.snapshot.id), result.snapshot);
    });

    await proxy.dispose();
    proxy = undefined;
    await t.test('migration reapplication preserves existing rows and the schema ledger', async () => {
      assert.match(migrate(path), /No migrations to apply/i);
      proxy = await getPlatformProxy<Env>({
        configPath, remoteBindings: false, persist: { path: join(path, 'v3') },
      });
      const reapplied = createSnapshotStore(proxy.env.DB);
      assert.deepEqual(await reapplied.getById(weather.id), weather);
      assert.deepEqual(await reapplied.getById(marine.id), marine);
      const { results } = await proxy.env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
      assert.deepEqual(results.map(({ name }) => name), ['0001_source_snapshots.sql', '0002_operational_ingestion.sql', '0003_ingestion_slot_fences.sql']);
    });
  } finally {
    try {
      await proxy?.dispose();
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  }
});

test('read validation rejects damaged and incompatible legacy rows from a local D1 binding', async () => {
  const { weather } = fixtures();
  const proxy = await getPlatformProxy<Env>({ configPath, remoteBindings: false, persist: false });
  try {
    // Model a legacy database without the current CHECK constraints, leaving the migrated schema intact.
    const db = proxy.env.DB;
    await db.prepare(`CREATE TABLE source_snapshots (
      id TEXT PRIMARY KEY, source_kind TEXT, configuration_id TEXT, configuration_version INTEGER,
      schema_version INTEGER, fetched_at INTEGER, request_hour INTEGER, payload TEXT
    )`).run();
    const store = createSnapshotStore(db);
    const cases = [
      ['bad-json', '{', /Invalid snapshot JSON/],
      ['bad-schema', JSON.stringify({ ...weather, id: 'bad-schema', schemaVersion: 2 }), /Unsupported snapshot schema/],
      ['bad-shape', JSON.stringify({ ...weather, id: 'bad-shape', hourly: {} }), /Invalid snapshot payload/],
      ['bad-index', JSON.stringify({ ...weather, id: 'bad-index', fetchedAt: fetchedAt + 1 }), /stored metadata/],
    ] as const;
    for (const [id, payload, expected] of cases) {
      await insertRow(db, { ...weather, id }, payload);
      await assert.rejects(store.getById(id), expected);
    }
    await assert.rejects(store.findLatest({
      kind: weather.kind, configurationId: weather.configuration.id, configurationVersion: 1,
      fetchedAtOrBefore: fetchedAt, limit: 10,
    }), /stored metadata/);
  } finally {
    await proxy.dispose();
  }
});
