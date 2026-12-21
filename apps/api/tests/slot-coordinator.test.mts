import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createIngestionStore } from '../src/ingestion/ingestion-store.mts';
import { configurations, policy, runId } from '../src/ingestion/policy.mts';

const require = createRequire(import.meta.url);
const wrangler = require.resolve('wrangler');
const requireWrangler = createRequire(wrangler);
const { Miniflare, convertV4MiniflareOptions } = requireWrangler('miniflare');
const { build } = requireWrangler('esbuild');
const { unstable_splitSqlQuery: splitSql } = requireWrangler(wrangler);
const root = fileURLToPath(new URL('../', import.meta.url));
const slot = Date.parse('2026-12-11T21:00:00Z');
const started = slot + 51_841;
const workerName = 'acceptance-coordinator-test';
const date = new Date(slot + 51_000);
const iso = (time: number) => new Date(time).toISOString().replace('.000Z', 'Z');

async function eventually<T>(read: () => Promise<T>, matches: (value: T) => boolean) {
  const expiry = Date.now() + 8_000;
  do {
    const observed = await read();
    if (matches(observed)) return observed;
    await wait(35);
  } while (Date.now() < expiry);
  assert.fail('Timed out waiting for Alarm: ' + JSON.stringify(await read()));
}

async function setup(dir: string, mode: string, live = 'false') {
  const options = convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, name: workerName, rootPath: dir, scriptPath: 'fixture.mjs',
    modules: true, cf: false, compatibilityDate: '2026-12-07',
    resourcePersistencePath: join(dir, 'database'),
    bindings: {
      MODE: mode, OPEN_METEO_LIVE: live, ACCEPTANCE_START_UTC: iso(slot),
      ACCEPTANCE_EXPIRY_UTC: iso(slot + (live === 'true' ? 48 * 60 : 18) * 60_000),
    },
    durableObjects: { SLOT_COORDINATOR: { className: 'TestSlot', useSQLite: true } },
    d1Databases: { DB: '00000000-0000-0000-0000-000000000000' },
  });
  async function start() {
    const mf = new Miniflare(options);
    try {
      await mf.ready;
      const namespace = await mf.getDurableObjectNamespace('SLOT_COORDINATOR', workerName);
      const db: D1Database = await mf.getD1Database('DB', workerName);
      const worker = await mf.getWorker(workerName);
      return { mf, stub: namespace.getByName(String(slot)), db, worker };
    } catch (error) {
      await mf.dispose();
      throw error;
    }
  }
  let runtime = await start();
  try {
    const directory = join(root, 'migrations');
    for (const name of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
      const sql: string[] = splitSql(await readFile(join(directory, name), 'utf8'));
      await runtime.db.batch(sql.map(statement => runtime.db.prepare(statement)));
    }
  } catch (error) {
    await runtime.mf.dispose();
    throw error;
  }
  return {
    get db() { return runtime.db; },
    get stub() { return runtime.stub; },
    get worker() { return runtime.worker; },
    async restart() {
      await runtime.mf.dispose();
      runtime = await start();
    },
    async stop() { await runtime.mf.dispose(); },
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

async function rows(db: D1Database) {
  return (await db.prepare(`SELECT id, state, owner_token, claimed_at_ms, expires_at_ms, finished_at_ms
    FROM ingestion_runs WHERE scheduled_at_ms = ? ORDER BY id`).bind(slot).all<{
      id: string; state: string; owner_token: string; claimed_at_ms: number; expires_at_ms: number; finished_at_ms: number;
    }>()).results;
}

async function assertSix(db: D1Database, synthetic = false) {
  const row = await db.prepare(`SELECT count(*) AS jobs, count(DISTINCT r.configuration_id) AS configs,
    sum(r.state = 'FAILED' AND r.outcome = 'disabled' AND r.attempts = 0) AS disabled,
    sum(r.state = 'COMPLETED' AND r.outcome = 'eligible' AND r.attempts = 1) AS eligible,
    count(s.id) AS snapshots, count(e.snapshot_id) AS refs
    FROM ingestion_runs r LEFT JOIN source_snapshots s ON s.id = r.snapshot_id
    LEFT JOIN last_eligible_snapshots e ON e.snapshot_id = s.id WHERE r.scheduled_at_ms = ?`).bind(slot).first();
  assert.deepEqual(row, synthetic
    ? { jobs: 6, configs: 6, disabled: 0, eligible: 6, snapshots: 6, refs: 6 }
    : { jobs: 6, configs: 6, disabled: 6, eligible: 0, snapshots: 0, refs: 0 });
  assert.deepEqual((await rows(db)).map(row => row.id), configurations.map(config => runId(config, slot)).sort());
}

function assertBudget(info: { sends: number; groups: { charged: number }[]; control: { generation: number } }, sent: number) {
  assert.equal(info.sends, sent);
  assert.equal(info.groups.reduce((sum, group) => sum + group.charged, info.control.generation), sent);
  assert.ok(sent <= 40);
}

const intent = { slot, started };

test('SQLite DO acceptance coordinator uses a real local Alarm and local D1', async t => {
  const buildDir = await mkdtemp(join(tmpdir(), 'fdf4-coordinator-bundle-'));
  try {
    const outfile = join(buildDir, 'fixture.mjs');
    await build({
      entryPoints: [join(root, 'tests/fixtures/slot-coordinator.mts')], bundle: true, format: 'esm',
      target: 'es2022', platform: 'browser', external: ['cloudflare:workers'], outfile,
    });
    async function run(name: string, mode: string, check: (fixture: Fixture) => Promise<void>, live = 'false') {
      await t.test(name, async () => {
        const dir = await mkdtemp(join(tmpdir(), 'fdf4-coordinator-db-'));
        let fixture: Fixture | undefined;
        try {
          await copyFile(outfile, join(dir, 'fixture.mjs'));
          fixture = await setup(dir, mode, live);
          await check(fixture);
        } finally {
          try { await fixture?.stop(); }
          finally { await rm(dir, { recursive: true, force: true }); }
        }
      });
    }

    await run('scheduled entry dispatches exactly two groups and deduplicates six disabled jobs', 'normal', async ({ worker, db, stub }) => {
      assert.equal((await worker.scheduled({ cron: policy.cron, scheduledTime: date })).outcome, 'ok');
      await assertSix(db);
      assertBudget(await stub.inspect(), 19);
      assert.equal((await worker.scheduled({ cron: policy.cron, scheduledTime: date })).outcome, 'ok');
      assertBudget(await stub.inspect(), 19);
    });

    await run('live configuration is refused before DO admission or D1', 'normal', async ({ worker, db, stub }) => {
      assert.equal((await worker.scheduled({ cron: policy.cron, scheduledTime: date })).outcome, 'ok');
      assert.deepEqual(await rows(db), []);
      const observed = await stub.inspect();
      assert.equal(observed.alarm, null);
      assertBudget(observed, 0);
    }, 'true');

    await run('same-instance duplicate and Alarm add no calls while the original invocation is held', 'held', async ({ stub, db }) => {
      assert.equal(await stub.admit(intent), true);
      assert.equal(await stub.deliver(1), 'complete');
      const delivery = stub.deliver(0);
      const caught = delivery.catch(() => 'rejected');
      try {
        const initial = await eventually(() => stub.inspect(), info => info.held);
        assert.equal(await stub.deliver(0), 'duplicate');
        const alarm = await eventually(() => stub.inspect(), info => info.alarm === null);
        assertBudget(alarm, initial.sends);
        assert.equal(alarm.boot, initial.boot);
      } finally {
        await stub.release();
        assert.equal(await caught, 'complete');
      }
      await assertSix(db);
      assertBudget(await stub.inspect(), 19);
    });

    for (const restart of [false, true]) {
      await run(`confirmed lost claim response is recovered ${restart ? 'after restart' : 'in the same instance'}`, 'lost-claim',
        async f => {
          assert.equal(await f.stub.admit(intent), true);
          assert.equal(await f.stub.deliver(1), 'complete');
          assert.equal(await f.stub.deliver(0), 'recoverable');
          const partial = (await rows(f.db)).map(row => ({ ...row }));
          const before = await f.stub.inspect();
          assertBudget(before, 16);
          assert.equal(before.groups[0].permit, 1);
          const boot = before.boot;
          if (restart) await f.restart();
          const done = await eventually(() => f.stub.inspect(), info => info.groups[0].state === 'done');
          assert.equal(done.boot === boot, !restart);
          assertBudget(done, restart ? 24 : 23);
          await assertSix(f.db);
          const after = await rows(f.db);
          for (const old of partial) {
            const updated = after.find(row => row.id === old.id)!;
            if (old.state === 'FAILED') assert.deepEqual(updated, old);
            if (old.state === 'RUNNING') {
              assert.equal(updated.owner_token, old.owner_token);
              assert.equal(updated.claimed_at_ms, old.claimed_at_ms);
              assert.equal(updated.expires_at_ms, old.expires_at_ms);
            }
          }
        });
    }

    await run('reconciliation refuses a running claim with a mismatched persisted token', 'lost-claim', async f => {
      assert.equal(await f.stub.admit(intent), true);
      assert.equal(await f.stub.deliver(1), 'complete');
      assert.equal(await f.stub.deliver(0), 'recoverable');
      await f.db.prepare("UPDATE ingestion_runs SET owner_token = 'unmatched' WHERE state = 'RUNNING'").run();
      const after = await eventually(() => f.stub.inspect(), info => info.alarm === null && info.sends === 17);
      assert.equal(after.groups[0].state, 'active');
      assert.equal(after.groups[0].permit, 0);
      assert.equal(await f.stub.deliver(0), 'ambiguous');
      assertBudget(await f.stub.inspect(), 17);
    });

    const recoveryDamage = {
      deleted: 'DELETE FROM ingestion_runs WHERE id = ?',
      'reset to PENDING': `
        UPDATE ingestion_runs SET state = 'PENDING', owner_token = NULL, claimed_at_ms = NULL,
          expires_at_ms = NULL, finished_at_ms = NULL, attempts = NULL, outcome = NULL, finalization_token = NULL
        WHERE id = ?
      `,
      'reset to RUNNING with its original lease': `
        UPDATE ingestion_runs SET state = 'RUNNING', finished_at_ms = NULL,
          attempts = NULL, outcome = NULL, finalization_token = NULL
        WHERE id = ?
      `,
    };
    for (const [damage, damageSql] of Object.entries(recoveryDamage)) {
      await run(`reconciliation stops after restart if a completed job was ${damage}`, 'lost-claim', async f => {
        assert.equal(await f.stub.admit(intent), true);
        assert.equal(await f.stub.deliver(1), 'complete');
        assert.equal(await f.stub.deliver(0), 'recoverable');
        const id = runId(configurations[0]!, slot);
        assert.equal((await rows(f.db)).find(row => row.id === id)?.state, 'FAILED');
        const before = await f.stub.inspect();
        assertBudget(before, 16);
        assert.equal(before.groups[0].permit, 1);
        const boot = before.boot;

        assert.equal((await f.db.prepare(damageSql).bind(id).run()).meta.changes, 1);
        const jobRows = async () => (await f.db.prepare(
          'SELECT * FROM ingestion_runs WHERE scheduled_at_ms = ? ORDER BY id',
        ).bind(slot).all()).results.map(row => ({ ...row }));
        const damagedRows = await jobRows();

        await f.restart();
        const outcome = await eventually(async () => {
          const info = await f.stub.inspect();
          if (info.alarm !== null || info.sends < 18) return;
          if (info.groups[0].state === 'done') return 'complete';
          return f.stub.deliver(0);
        }, status => status === 'ambiguous' || status === 'complete');
        assert.equal(outcome, 'ambiguous');
        const after = await f.stub.inspect();
        assert.notEqual(after.boot, boot);
        assert.equal(after.control.generation, 2);
        assert.deepEqual(after.groups[0], { state: 'active', permit: 0, charged: 7 });
        assertBudget(after, 18); // Only the new fence and one reconciliation read followed restart.
        assert.deepEqual(await jobRows(), damagedRows);
        const retries = await Promise.all(Array.from({ length: 16 }, () => f.stub.deliver(0)));
        assert.ok(retries.every(status => status === 'ambiguous'));
        assertBudget(await f.stub.inspect(), 18);
        assert.deepEqual(await jobRows(), damagedRows);
      });
    }

    await run('missing group recovers after restart', 'normal', async f => {
      assert.equal(await f.stub.admit(intent), true);
      assert.equal(await f.stub.deliver(1), 'complete');
      await f.restart();
      const done = await eventually(() => f.stub.inspect(), info => info.groups[0].state === 'done');
      assertBudget(done, 20);
      await assertSix(f.db);
    });

    await run('ambiguity survives a restart and an Alarm with no replay', 'ambiguous', async f => {
      assert.equal(await f.stub.admit(intent), true);
      assert.equal(await f.stub.deliver(1), 'complete');
      assert.equal(await f.stub.deliver(0), 'incomplete');
      const before = await f.stub.inspect();
      assertBudget(before, 13);
      await f.restart();
      const after = await eventually(() => f.stub.inspect(), info => info.alarm === null);
      assert.equal(after.ambiguous, 1);
      assert.equal(after.groups[0].permit, 0);
      assert.equal(after.groups[0].state, 'active');
      assert.equal(await f.stub.deliver(0), 'ambiguous');
      assertBudget(await f.stub.inspect(), 13);
    });

    for (const late of [false, true]) {
      await run(`Alarm at original cutoff ${late ? '+ 1 ms refuses before D1' : 'recovers'}`, 'lost-claim', async f => {
        assert.equal(await f.stub.admit(intent), true);
        assert.equal(await f.stub.deliver(1), 'complete');
        assert.equal(await f.stub.deliver(0), 'recoverable');
        const before = await f.stub.inspect();
        const cutoff = started + policy.softBudgetMs - policy.attemptTimeoutMs;
        await f.stub.setClock(cutoff + Number(late));
        assert.equal(await f.stub.admit({ slot, started: cutoff }), true);
        const after = await eventually(() => f.stub.inspect(), info => info.alarm === null &&
          (late || info.groups[0].state === 'done'));
        assertBudget(after, late ? before.sends : 23);
        if (late) {
          assert.equal(await f.stub.deliver(0), 'too_late');
          assertBudget(await f.stub.inspect(), before.sends);
        } else await assertSix(f.db);
      });
    }

    await run('fenced stale finalization changes zero rows with a still-valid token', 'ambiguous', async f => {
      assert.equal(await f.stub.admit(intent), true);
      assert.equal(await f.stub.deliver(0), 'incomplete');
      const [config] = configurations;
      assert.ok(config);
      const claimRow = { ...(await rows(f.db)).find(row => row.state === 'RUNNING')! };
      assert.ok(claimRow.expires_at_ms > started);
      const claim = { id: claimRow.id, token: claimRow.owner_token, expiresAt: claimRow.expires_at_ms };
      const outcome = { attempts: 0, result: { ok: false, status: null, code: 'disabled' } } as const;
      const fence = { slot, generation: 1 };
      const first = createIngestionStore(f.db, () => started, fence);
      assert.equal(await first.prepareFinalization(claim, config, outcome).read(), 'still_owned');
      await f.restart();
      const after = await eventually(() => f.stub.inspect(), info => info.groups[1].state === 'done');
      assert.equal(after.control.generation, 2);
      const stale = createIngestionStore(f.db, () => started, fence);
      const write = stale.prepareFinalization(claim, config, outcome);
      assert.equal(await write.write(0), 'rejected');
      assert.deepEqual((await rows(f.db)).find(row => row.id === claimRow.id), claimRow);
    });

    await run('both partitions consume 19 calls and further deliveries send zero at 40', 'cap', async f => {
      const last = [configurations[2]!, configurations[5]!].map(config => runId(config, slot));
      await f.db.prepare(`CREATE TRIGGER reject_test_finalization BEFORE UPDATE ON ingestion_runs
        WHEN NEW.finalization_token LIKE '%:0' OR
          (NEW.finalization_token LIKE '%:1' AND OLD.id IN ('${last[0]}', '${last[1]}'))
        BEGIN SELECT RAISE(ABORT, 'fixture finalization failure'); END`).run();
      assert.equal(await f.stub.admit(intent), true);
      assert.equal(await f.stub.deliver(0), 'recoverable');
      assert.equal(await f.stub.deliver(1), 'recoverable');
      await f.restart();
      const after = await eventually(() => f.stub.inspect(), info => info.sends === 40);
      assert.deepEqual(after.groups.map((group: { charged: number }) => group.charged), [19, 19]);
      assertBudget(after, 40);
      assert.ok((await rows(f.db)).some(row => row.state === 'RUNNING'));
      assert.ok((await Promise.all(Array.from({ length: 16 }, (_, index) => f.stub.deliver(index % 2))))
        .every(result => result === 'exhausted'));
      assertBudget(await f.stub.inspect(), 40);
    });

    await run('synthetic weather and marine finalizations keep six unique snapshots and references', 'synthetic',
      async ({ worker, db, stub }) => {
        assert.equal((await worker.scheduled({ cron: policy.cron, scheduledTime: date })).outcome, 'ok');
        await assertSix(db, true);
        assertBudget(await stub.inspect(), 19);
      });

    await t.test('candidate template is inert and uses SQLite DO with the dedicated DB', async () => {
      const config = JSON.parse(await readFile(join(root, 'wrangler.acceptance-coordinator.template.json'), 'utf8'));
      assert.deepEqual(config.triggers.crons, []);
      assert.deepEqual(config.routes, []);
      assert.equal(config.workers_dev, false);
      assert.equal(config.preview_urls, false);
      assert.equal(config.vars.OPEN_METEO_LIVE, 'false');
      assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['AcceptanceSlot'] }]);
      assert.deepEqual(config.durable_objects.bindings, [{ name: 'SLOT_COORDINATOR', class_name: 'AcceptanceSlot' }]);
    });
  } finally {
    await rm(buildDir, { recursive: true, force: true });
  }
});
