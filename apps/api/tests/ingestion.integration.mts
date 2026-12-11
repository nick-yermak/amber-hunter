import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { createAcceptanceHandler } from '../src/acceptance/worker.mts';
import { createIngestionStore, expiredRunsSql, retainedSnapshotCandidatesSql } from '../src/ingestion/ingestion-store.mts';
import { configurations, policy, runId, utcHour } from '../src/ingestion/policy.mts';
import { createScheduledHandler, ingestScheduled } from '../src/ingestion/scheduled.mts';
import { createSnapshotStore } from '../src/persistence/snapshot-store.mts';
import type { SourceEvidence } from '../src/source-data/contracts.mts';
import { normalizeSnapshot } from '../src/source-data/normalize.mts';
import { syntheticContext, syntheticMarine, syntheticWeather } from './synthetic-open-meteo-v1.mts';

process.env.WRANGLER_SEND_METRICS = 'false';
process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false';

const root = fileURLToPath(new URL('../', import.meta.url));
const slot = syntheticContext.requestHour * 1_000;
const weather = configurations[0]!;
const marine = configurations[1]!;
const event = { cron: policy.cron, scheduledTime: slot };

function normalized(config: typeof weather, at: number, options: {
  latitude?: number; model?: SourceEvidence<string>; id?: string;
} = {}) {
  const requestHour = utcHour(at);
  const input = config.source.kind === 'weather' ? syntheticWeather(requestHour) : syntheticMarine(requestHour);
  input.latitude = options.latitude ?? input.latitude;
  const context = {
    ...syntheticContext, requestHour, fetchedAt: Math.floor(at / 1_000),
    id: options.id ?? `snapshot:${runId(config, at)}`,
    ...(options.model ? { evidence: { actualModel: options.model } } : {}),
  };
  const result = normalizeSnapshot(config.source.kind, config.point.beaches[0]!.id, input, context);
  assert.ok(result.ok);
  return result.snapshot;
}

function measuredDb(db: D1Database, onBatch?: (results: D1Result[], number: number) => void) {
  let batches = 0;
  let statements = 0;
  const metered = { reads: 0, writes: 0 };
  return {
    metered,
    get statements() { return statements; },
    db: {
      prepare: db.prepare.bind(db),
      async batch(input: D1PreparedStatement[]) {
        const results = await db.batch(input);
        statements += input.length;
        for (const { meta } of results) {
          metered.reads += meta.rows_read;
          metered.writes += meta.rows_written;
        }
        onBatch?.(results, ++batches);
        return results;
      },
    } as D1Database,
  };
}

test('operational ingestion on migrated local D1', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'amber-hunter-ingestion-'));
  let proxy;
  try {
    const migrate = () => execFileSync(process.execPath, [
      join(root, 'node_modules/wrangler/bin/wrangler.js'), 'd1', 'migrations', 'apply', 'DB', '--local',
      '--persist-to', path,
    ], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    assert.match(migrate(), /0002_operational_ingestion\.sql/);
    assert.match(migrate(), /No migrations to apply/i);
    proxy = await getPlatformProxy<Env>({
      configPath: join(root, 'wrangler.jsonc'), remoteBindings: false, persist: { path: join(path, 'v3') },
    });
    const db = proxy.env.DB;
    let now = slot;
    let requests = 0;
    let serial = 0;
    const runtime = {
      now: () => now,
      databaseClock: () => now,
      token: () => `owner-${++serial}`,
      transport: async (url: string) => {
        requests++;
        return Response.json(url.includes('/forecast') ? syntheticWeather(utcHour(now)) : syntheticMarine(utcHour(now)));
      },
      delay: async (ms: number, signal?: AbortSignal) => {
        if (signal && !signal.aborted) {
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        } else if (!signal) now += ms;
      },
    };
    const store = createIngestionStore(db, () => now);
    const snapshots = createSnapshotStore(db);
    const queryRun = (id: string) => db.prepare('SELECT * FROM ingestion_runs WHERE id = ?').bind(id).first();
    const count = (table: 'ingestion_runs' | 'source_snapshots') => db.prepare(`SELECT count(*) AS count FROM ${table}`).first('count');

    async function reset(at = slot) {
      await db.batch([
        db.prepare('DELETE FROM last_eligible_snapshots'), db.prepare('DELETE FROM snapshot_replay_protections'),
        db.prepare('DELETE FROM ingestion_runs'), db.prepare('DELETE FROM source_snapshots'),
      ]);
      now = at;
      requests = 0;
    }

    async function complete(config: typeof weather, when: number, options: Parameters<typeof normalized>[2] = {}) {
      now = when;
      const snapshot = normalized(config, when, options);
      await store.initialize([config], when);
      const claim = await store.claim(runId(config, when), runtime.token());
      assert.ok(claim);
      const final = store.prepareFinalization(claim, config, { result: { ok: true, status: 200, snapshot }, attempts: 1 });
      assert.equal(await final.write(0), 'committed');
      assert.equal(await final.read(), 'committed');
      return snapshot;
    }

    await t.test('scheduled handler, concurrent duplicate events and local disabled transport', async () => {
      const meter = measuredDb(db);
      const handler = createScheduledHandler(runtime);
      const first = await handler(event, { DB: meter.db });
      assert.equal(first.calls, 15);
      assert.equal(meter.statements, 26);
      assert.equal(requests, 6);
      assert.equal(await count('ingestion_runs'), 6);
      assert.equal(await count('source_snapshots'), 6);
      const sizes = await db.prepare(`SELECT source_kind, min(length(CAST(payload AS BLOB))) as bytes
        FROM source_snapshots GROUP BY source_kind ORDER BY source_kind`).all();
      const logBytes = await db.prepare(`SELECT min(length(CAST(json_array(id, source_kind, configuration_id,
        configuration_version, scheduled_at_ms, start_before_ms, state, owner_token, claimed_at_ms, expires_at_ms,
        finished_at_ms, attempts, http_status, outcome, eligibility_version, snapshot_id, finalization_token)
        AS BLOB))) AS bytes FROM ingestion_runs`).first('bytes');
      const sqliteMetrics = (await db.prepare('SELECT id FROM ingestion_runs LIMIT 1').all()).meta.size_after;
      const snapshotPlan = await db.prepare(`EXPLAIN QUERY PLAN ${retainedSnapshotCandidatesSql}`).bind(slot, slot, 100).all();
      const expirePlan = await db.prepare(`EXPLAIN QUERY PLAN ${expiredRunsSql}`).bind(now, 100).all();
      assert.match(JSON.stringify(snapshotPlan.results), /source_snapshots_retention_time/);
      assert.match(JSON.stringify(expirePlan.results), /ingestion_runs_pending/);
      assert.match(JSON.stringify(expirePlan.results), /ingestion_runs_running/);
      t.diagnostic(JSON.stringify({ snapshotBytes: sizes.results, syntheticLogJsonBytes: logBytes,
        sqliteMetrics, calls: first.calls, batchStatements: meter.statements, batchRows: meter.metered,
        snapshotPlan: snapshotPlan.results, expirePlan: expirePlan.results }));

      await reset();
      const duplicate = await Promise.all([handler(event, { DB: db }), handler(event, { DB: db })]);
      assert.equal(duplicate.flatMap(({ jobs }) => jobs).filter(({ state }) => state === 'committed').length, 6);
      assert.equal(requests, 6);
      assert.equal(await count('source_snapshots'), 6);

      await reset();
      const disabled = await createScheduledHandler({ ...runtime, transport: null })(event, { DB: db });
      assert.ok(disabled.jobs.every(({ attempts }) => attempts === 0));
      assert.equal(await count('source_snapshots'), 0);
      assert.equal((await queryRun(runId(weather, slot)))?.outcome, 'disabled');
      assert.equal((await createScheduledHandler(runtime)({ ...event, scheduledTime: slot + 1 }, { DB: db })).calls, 0);
    });

    await t.test('acceptance smoke with a 40-second Cron offset persists one canonical set of disabled runs', async () => {
      const smokeSlot = 1_797_001_200_000;
      const scheduledTime = 1_797_001_240_000;
      await reset(1_797_001_240_926);
      const handler = createAcceptanceHandler(runtime.now, createScheduledHandler({ ...runtime, transport: null }));
      const env = {
        DB: db, OPEN_METEO_LIVE: 'false',
        ACCEPTANCE_START_UTC: '2026-12-11T15:00:00Z', ACCEPTANCE_EXPIRY_UTC: '2026-12-11T15:18:00Z',
      };
      const shifted = { cron: policy.cron, scheduledTime };
      const readRuns = () => db.prepare(`SELECT id, scheduled_at_ms, state, outcome, attempts, http_status, snapshot_id
        FROM ingestion_runs ORDER BY id`).all();

      await handler(shifted, env);
      const { results } = await readRuns();
      assert.deepEqual(results, configurations.map((configuration) => ({
        id: runId(configuration, smokeSlot), scheduled_at_ms: smokeSlot,
        state: 'FAILED', outcome: 'disabled', attempts: 0, http_status: null, snapshot_id: null,
      })).sort((a, b) => a.id.localeCompare(b.id)));
      await handler({ ...shifted, scheduledTime: scheduledTime + 1 }, env);
      assert.deepEqual((await readRuns()).results, results);
      assert.equal(requests, 0);
      assert.equal(await count('source_snapshots'), 0);
      assert.equal(await db.prepare('SELECT count(*) AS count FROM last_eligible_snapshots').first('count'), 0);
    });

    await t.test('expiry can consume the whole soft budget without a new initialization write', async () => {
      for (const elapsed of [policy.softBudgetMs, policy.softBudgetMs + 1_000]) {
        await reset();
        const report = await ingestScheduled(db, policy.cron, slot, {
          ...runtime,
          databaseClock: () => {
            const at = now;
            now = slot + elapsed;
            return at;
          },
        });
        assert.equal(report.calls, 1);
        assert.deepEqual(report.jobs, []);
        assert.equal(requests, 0);
        assert.equal(await count('ingestion_runs'), 0);
      }
    });

    await t.test('single atomic claim, resumption and exclusive expiry', async () => {
      await reset();
      await store.initialize(configurations, slot);
      const attempts = await Promise.all([store.claim(runId(weather, slot), 'first'), store.claim(runId(weather, slot), 'second')]);
      const claim = attempts.find((candidate) => candidate !== null);
      assert.ok(claim);
      assert.equal(attempts.filter(Boolean).length, 1);
      const resumed = await ingestScheduled(db, policy.cron, slot, runtime);
      assert.equal(resumed.jobs.filter(({ state }) => state === 'committed').length, 5);
      assert.equal(requests, 5);
      now = slot + policy.claimLifetimeMs;
      const stale = store.prepareFinalization(claim, weather, {
        result: { ok: true, status: 200, snapshot: normalized(weather, slot) }, attempts: 1,
      });
      assert.equal(await stale.write(0), 'rejected');
      assert.equal(await snapshots.getById(`snapshot:${claim.id}`), null);
      await store.expire();
      assert.equal((await queryRun(claim.id))?.outcome, 'owner_expired');
      assert.equal((await queryRun(claim.id))?.attempts, null);
      assert.equal(await stale.write(1), 'rejected');
      assert.equal(await stale.read(), 'rejected');
      assert.equal(await count('source_snapshots'), 5);

      await reset();
      await store.initialize(configurations, slot);
      now = slot + policy.startWindowMs;
      assert.equal(await store.claim(runId(weather, slot), 'late'), null);
      // The production clock also rejects this historical slot, independent of the test clock.
      assert.equal(await createIngestionStore(db).claim(runId(weather, slot), 'wall-clock'), null);
      await store.expire();
      assert.equal((await queryRun(runId(weather, slot)))?.outcome, 'start_expired');
      now = slot + policy.intervalMs;
      assert.equal((await ingestScheduled(db, policy.cron, now, runtime)).jobs.length, 6);
    });

    await t.test('guarded finalization, rollback, stale ownership and incompatible write', async () => {
      await reset();
      await store.initialize(configurations, slot);
      const claim = await store.claim(runId(weather, slot), 'active');
      assert.ok(claim);
      const snapshot = normalized(weather, slot);
      const success = { result: { ok: true as const, status: 200, snapshot }, attempts: 1 };
      const wrongOwner = store.prepareFinalization({ ...claim, token: 'wrong' }, weather, success);
      assert.equal(await wrongOwner.write(0), 'rejected');
      assert.equal(await count('source_snapshots'), 0);
      await db.prepare(`CREATE TRIGGER reject_reference BEFORE INSERT ON last_eligible_snapshots
        BEGIN SELECT RAISE(ABORT, 'fixture reference failure'); END`).run();
      const final = store.prepareFinalization(claim, weather, success);
      try {
        await assert.rejects(final.write(0), /fixture reference failure/);
        assert.equal(await final.read(), 'still_owned');
        assert.equal(await count('source_snapshots'), 0);
      } finally {
        await db.prepare('DROP TRIGGER reject_reference').run();
      }
      assert.equal(await final.write(1), 'committed');
      assert.equal(await final.read(), 'committed');
      const incompatible = store.prepareFinalization(claim, weather, {
        ...success, result: { ...success.result, snapshot: { ...snapshot, fetchedAt: snapshot.fetchedAt + 1 } },
      });
      assert.equal(await incompatible.write(0), 'rejected');
      assert.equal(await incompatible.read(), 'uncertain');
      assert.deepEqual(await snapshots.getById(snapshot.id), snapshot);
    });

    await t.test('lost finalization response reconciles without refetch or a second committed write', async () => {
      await reset();
      const wrapped = measuredDb(db, (_results, number) => {
        if (number === 2) throw new Error('test response lost after commit');
      });
      const report = await ingestScheduled(wrapped.db, policy.cron, slot, runtime);
      assert.equal(report.status, 'finished');
      assert.deepEqual(report.failures, ['d1_failure']);
      assert.equal(report.calls, 16);
      assert.equal(requests, 6);
      assert.equal(await count('source_snapshots'), 6);
      assert.ok(report.jobs.every(({ state }) => state === 'committed'));
    });

    await t.test('one prepared retry after rollback, explicit uncertainty and quota stop', async () => {
      await reset();
      let writeSubmissions = 0;
      const wrapped = {
        prepare: db.prepare.bind(db),
        async batch(input: D1PreparedStatement[]) {
          if (input.length === 3 && ++writeSubmissions === 1) throw new Error('test write lost before submission');
          return db.batch(input);
        },
      } as D1Database;
      const recovered = await ingestScheduled(wrapped, policy.cron, slot, runtime);
      assert.equal(recovered.calls, 17);
      assert.equal(writeSubmissions, 7);
      assert.equal(requests, 6);
      assert.equal(await count('source_snapshots'), 6);
      assert.ok(recovered.jobs.every(({ state }) => state === 'committed'));

      await reset();
      const uncertain = {
        prepare: db.prepare.bind(db),
        async batch(input: D1PreparedStatement[]) {
          if (input.length === 3) throw new Error('test unavailable database write');
          return db.batch(input);
        },
      } as D1Database;
      const failed = await ingestScheduled(uncertain, policy.cron, slot, runtime);
      assert.equal(failed.status, 'd1_failure');
      assert.equal(failed.calls, 33);
      assert.equal(requests, 6);
      assert.ok(failed.jobs.every(({ state }) => state === 'uncertain'));
      assert.equal(await count('source_snapshots'), 0);

      await reset();
      const quota = measuredDb(db, (_results, number) => {
        if (number === 2) throw new Error('D1_ERROR: daily quota exceeded');
      });
      const stopped = await ingestScheduled(quota.db, policy.cron, slot, runtime);
      assert.equal(stopped.status, 'd1_quota');
      assert.deepEqual(stopped.failures, ['d1_quota']);
      assert.equal(stopped.calls, 5);
      assert.equal(requests, 1);
      assert.equal(await count('source_snapshots'), 1);
    });

    await t.test('failed, malformed, partial and unavailable input preserve source independence and last references', async () => {
      await reset();
      const baseline = await complete(weather, slot);
      const later = slot + policy.intervalMs;
      for (const failingSide of ['weather', 'marine']) {
        now = failingSide === 'weather' ? later : later + policy.intervalMs;
        const outcome = await ingestScheduled(db, policy.cron, now, {
          ...runtime,
          transport: async (url) => {
            const isWeather = url.includes('/forecast');
            if (isWeather === (failingSide === 'weather')) return new Response('{');
            if (isWeather) {
              const input = syntheticWeather(utcHour(now));
              input.hourly.wind_speed_10m[72] = null;
              return Response.json(input);
            }
            const input = syntheticMarine(utcHour(now));
            input.hourly.wave_period.fill(null);
            input.hourly.wave_direction.fill(null);
            input.hourly.wave_height.fill(null);
            return Response.json(input);
          },
        });
        assert.ok(outcome.jobs.every(({ state }) => state === 'committed'));
        assert.equal((await queryRun(runId(weather, now)))?.outcome,
          failingSide === 'weather' ? 'invalid_json' : 'coverage_partial');
        assert.equal((await queryRun(runId(marine, now)))?.outcome,
          failingSide === 'marine' ? 'invalid_json' : 'coverage_unavailable');
      }
      assert.deepEqual((await store.lastEligible(weather, now / 1_000, baseline.window)).snapshot, baseline);
      assert.equal((await store.lastEligible(marine, now / 1_000, baseline.window)).freshness, 'absent');
    });

    await t.test('out-of-order completion, coordinate changes and model evidence preserve deterministic references', async () => {
      await reset();
      const earlier = slot;
      const later = slot + policy.intervalMs;
      const model = { value: 'test-model', origin: 'fixture-metadata', verification: 'reported' } as const;
      const newer = await complete(weather, later, { model });
      const older = await complete(weather, earlier);
      const changed = await complete(weather, later + policy.intervalMs, { latitude: 56 });
      const unknown = await complete(weather, later + 2 * policy.intervalMs);
      const changedModel = await complete(weather, later + 3 * policy.intervalMs, { model: { ...model, value: 'other' } });
      assert.equal((await queryRun(runId(weather, earlier)))?.outcome, 'eligible');
      assert.equal((await queryRun(runId(weather, changed.window.requestHour * 1_000)))?.outcome, 'coordinate_changed');
      assert.equal((await queryRun(runId(weather, changedModel.window.requestHour * 1_000)))?.outcome, 'model_changed');
      assert.deepEqual(await snapshots.getById(older.id), older);
      assert.deepEqual(await snapshots.getById(changed.id), changed);
      const selected = await store.lastEligible(weather, unknown.fetchedAt + 12 * 3600, newer.window);
      assert.equal(selected.snapshot?.id, unknown.id);
      assert.equal(selected.freshness, 'expired');
      assert.equal(selected.coverage, 'partial');
      assert.equal((await db.prepare('SELECT model FROM last_eligible_snapshots').first())?.model, model.value);
      await reset();
      const latestUnknown = await complete(weather, later);
      await complete(weather, earlier, { model });
      const laterChanged = await complete(weather, later + policy.intervalMs, { model: { ...model, value: 'other' } });
      assert.equal((await store.lastEligible(weather, laterChanged.fetchedAt, latestUnknown.window)).snapshot?.id, latestUnknown.id);
    });

    await t.test('retention has an exclusive cutoff, bounded backlog and protection ordering', async () => {
      await reset();
      const eligible = await complete(weather, slot);
      const protectedId = `snapshot:${runId(weather, slot + policy.intervalMs)}`;
      await complete(weather, slot + policy.intervalMs, { latitude: 56 });
      await snapshots.protectForReplay(protectedId);
      const beyond = slot + policy.retentionSeconds * 1_000 + 2 * policy.intervalMs;
      const old = normalized(marine, slot, { id: 'old-fixture' });
      const edge = { ...old, id: 'edge', fetchedAt: beyond / 1_000 - policy.retentionSeconds };
      await snapshots.insert(edge);
      for (let n = 0; n < 107; n++) await snapshots.insert({ ...old, id: `old-fixture-${n}` });
      const first = await store.prune(beyond);
      assert.equal(first[1]?.meta.changes, 100);
      assert.ok(await snapshots.getById(edge.id));
      for (const id of [eligible.id, protectedId]) assert.ok(await snapshots.getById(id));
      assert.ok(await queryRun(runId(weather, slot)));
      assert.ok(await queryRun(runId(weather, slot + policy.intervalMs)));
      assert.equal((await store.prune(beyond))[1]?.meta.changes, 7);
      await assert.rejects(snapshots.protectForReplay('old-fixture-106'), /FOREIGN KEY/i);

      await reset();
      const before = normalized(marine, slot, { id: 'race' });
      await snapshots.insert(before);
      const protectFirst = await Promise.allSettled([snapshots.protectForReplay(before.id), store.prune(beyond)]);
      assert.equal(protectFirst[1]?.status, 'fulfilled');
      const saved = await snapshots.getById(before.id);
      assert.equal(saved !== null, protectFirst[0]?.status === 'fulfilled');
    });

    await t.test('maintenance failure leaves committed ingestion intact; expiry batch is bounded', async () => {
      await reset();
      for (let n = 0; n < 18; n++) {
        now = slot + n * policy.intervalMs;
        await store.initialize(configurations, now);
      }
      now += policy.intervalMs;
      assert.equal((await store.expire()).meta.changes, 100);
      assert.equal((await store.expire()).meta.changes, 8);
      const afterRetention = now + policy.retentionSeconds * 1_000 + 1;
      assert.equal((await store.prune(afterRetention))[0]?.meta.changes, 100);
      assert.equal((await store.prune(afterRetention))[0]?.meta.changes, 8);
      const old = normalized(marine, slot, { id: 'cleanup-failure' });
      await snapshots.insert(old);
      now = slot + 31 * 24 * 3600_000;
      await db.prepare(`CREATE TRIGGER reject_prune BEFORE DELETE ON source_snapshots
        BEGIN SELECT RAISE(ABORT, 'fixture retention failure'); END`).run();
      try {
        const result = await ingestScheduled(db, policy.cron, now, runtime);
        assert.deepEqual(result.maintenance, ['prune']);
        assert.equal(result.status, 'd1_failure');
        assert.equal(result.jobs.filter(({ state }) => state === 'committed').length, 6);
        assert.equal(await count('source_snapshots'), 7);
      } finally {
        await db.prepare('DROP TRIGGER reject_prune').run();
      }
    });

    const directories = await readdir(join(path, 'v3', 'd1'), { recursive: true });
    const sqlite = directories.find((name) => name.endsWith('.sqlite'));
    if (sqlite) t.diagnostic(`SQLite file bytes: ${(await stat(join(path, 'v3', 'd1', sqlite))).size}`);
  } finally {
    try {
      await proxy?.dispose();
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  }
});
