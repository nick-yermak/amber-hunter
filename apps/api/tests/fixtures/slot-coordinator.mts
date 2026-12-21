import { AcceptanceSlot } from '../../src/acceptance/slot-coordinator.mts';
import { createCoordinatedHandler } from '../../src/acceptance/coordinated-worker.mts';
import { configurations, runId } from '../../src/ingestion/policy.mts';
import { syntheticMarine, syntheticWeather } from '../synthetic-open-meteo-v1.mts';

const testSlot = Date.parse('2026-12-11T21:00:00Z');
const testStart = testSlot + 51_841;

type Mode = 'normal' | 'held' | 'lost-claim' | 'ambiguous' | 'cap' | 'synthetic';
interface TestEnv {
  DB: D1Database;
  MODE: Mode;
}

export class TestSlot extends AcceptanceSlot {
  private readonly boot = crypto.randomUUID();
  private held?: () => void;

  constructor(ctx: DurableObjectState, env: TestEnv) {
    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS fixture_calls(id INTEGER PRIMARY KEY, label TEXT)');
    sql.exec('CREATE TABLE IF NOT EXISTS fixture_flags(name TEXT PRIMARY KEY, value INTEGER)');
    function observe(label: string) {
      sql.exec('INSERT INTO fixture_calls(label) VALUES(?)', label);
    }
    const prepared = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    function wrap(statement: D1PreparedStatement, query: string, args: unknown[] = []): D1PreparedStatement {
      const wrapped = new Proxy(statement, {
        get(target, key, receiver) {
          if (key === 'bind') return (...bindings: unknown[]) => wrap(target.bind(...bindings), query, bindings);
          if (key === 'first') return async (...fields: []) => {
            observe('first');
            const row = await target.first(...fields);
            if (env.MODE === 'lost-claim' && row && query.includes('RETURNING expires_at_ms') &&
                args[1] === runId(configurations[1]!, testSlot) &&
                sql.exec("INSERT OR IGNORE INTO fixture_flags VALUES('lost-claim', 1) RETURNING value").toArray().length) {
              throw new Error('test lost the response to an acknowledged claim');
            }
            return row;
          };
          if (key === 'all') return () => { observe('all'); return target.all(); };
          if (key === 'run') return () => { observe('run'); return target.run(); };
          return Reflect.get(target, key, receiver);
        },
      });
      prepared.set(wrapped, statement);
      return wrapped;
    }
    const db = new Proxy(env.DB, {
      get(target, key, receiver) {
        if (key === 'prepare') return (query: string) => wrap(target.prepare(query), query);
        if (key === 'batch') return (statements: D1PreparedStatement[]) => {
          observe('batch');
          return target.batch(statements.map(statement => prepared.get(statement)!));
        };
        return Reflect.get(target, key, receiver);
      },
    });
    super(ctx, { DB: db });
    this.mode = env.MODE;
  }

  private readonly mode: Mode;

  protected override now() {
    return this.ctx.storage.sql.exec<{ value: number }>(
      "SELECT value FROM fixture_flags WHERE name = 'clock'",
    ).toArray()[0]?.value ?? testStart;
  }

  protected override databaseClock() { return () => this.now(); }

  protected override transport() {
    return this.mode === 'synthetic' ? async (url: string) => {
      const hour = Math.floor(testStart / 3_600_000) * 3_600;
      const path = new URL(url).pathname;
      if (path === '/v1/forecast') return Response.json(syntheticWeather(hour));
      if (path === '/v1/marine') return Response.json(syntheticMarine(hour));
      throw new Error('Unexpected synthetic endpoint');
    } : null;
  }

  protected override async yieldBeforeProvider(part: 0 | 1) {
    const sql = this.ctx.storage.sql;
    if (this.mode === 'held' && part === 0 &&
        sql.exec("INSERT OR IGNORE INTO fixture_flags VALUES('held', 1) RETURNING value").toArray().length) {
      await new Promise<void>(resolve => { this.held = resolve; });
    }
    if (this.mode === 'ambiguous' && part === 0) {
      sql.exec("INSERT OR IGNORE INTO fixture_flags VALUES('possible-provider-send', 1)");
      throw new Error('test interruption with an unknown provider outcome');
    }
    return this.mode === 'cap' &&
      sql.exec('INSERT OR IGNORE INTO fixture_flags VALUES(?, 1) RETURNING value', `yield-${part}`).toArray().length === 1;
  }

  setClock(now: number) {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO fixture_flags VALUES('clock', ?)", now);
  }

  release() {
    this.held?.();
  }

  async inspect() {
    const sql = this.ctx.storage.sql;
    return {
      boot: this.boot,
      held: this.held !== undefined,
      control: sql.exec<{ generation: number; halted: number }>('SELECT generation, halted FROM slot_control').one(),
      groups: sql.exec<{ state: string; permit: number; charged: number }>(
        'SELECT state, permit, charged FROM slot_groups ORDER BY part',
      ).toArray(),
      sends: sql.exec<{ count: number }>('SELECT count(*) AS count FROM fixture_calls').one().count,
      ambiguous: sql.exec("SELECT value FROM fixture_flags WHERE name = 'possible-provider-send'").toArray().length,
      alarm: await this.ctx.storage.getAlarm(),
    };
  }
}

export default { scheduled: createCoordinatedHandler(() => testStart) };
