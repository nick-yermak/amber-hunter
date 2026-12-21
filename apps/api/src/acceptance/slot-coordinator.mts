import { DurableObject } from 'cloudflare:workers';
import { createIngestionStore } from '../ingestion/ingestion-store.mts';
import type { Claim, IngestionFence } from '../ingestion/ingestion-store.mts';
import { configurations, acceptsSlot, policy, runId } from '../ingestion/policy.mts';
import type { ProviderRuntime } from '../ingestion/provider.mts';
import { delay } from '../ingestion/provider.mts';
import { databaseFailure, ingestScheduled, maxJobCalls } from '../ingestion/scheduled.mts';

const parts = [0, 1] as const;
const groups = [configurations.slice(0, 3), configurations.slice(3)] as const;
const groupLimit = 19;
const fenceLimit = 2;
const alarmDelayMs = 1_500;

type Part = typeof parts[number];
type Intent = { slot: number; started: number };
type Group = { state: 'waiting' | 'active' | 'done'; permit: 0 | 1; charged: number };
type Control = { generation: number; halted: 0 | 1 };
type Outcome = 'complete' | 'duplicate' | 'ambiguous' | 'too_late' | 'exhausted' |
  'halted' | 'incomplete' | 'recoverable' | 'authority_unavailable';

interface CoordinatorEnv {
  readonly DB: D1Database;
}

export class AcceptanceSlot extends DurableObject<CoordinatorEnv> {
  readonly #owners = new Set<Part>();
  #authority?: Promise<IngestionFence | null>;

  constructor(ctx: DurableObjectState, env: CoordinatorEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS slot_control(
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      generation INTEGER NOT NULL CHECK(generation BETWEEN 0 AND 2),
      halted INTEGER NOT NULL CHECK(halted IN (0, 1))
    ) STRICT`);
    sql.exec('INSERT OR IGNORE INTO slot_control VALUES(1, 0, 0)');
    sql.exec(`CREATE TABLE IF NOT EXISTS slot_groups(
      part INTEGER PRIMARY KEY CHECK(part IN (0, 1)),
      state TEXT NOT NULL CHECK(state IN ('waiting', 'active', 'done')),
      permit INTEGER NOT NULL CHECK(permit IN (0, 1) AND (permit = 0 OR state = 'active')),
      charged INTEGER NOT NULL CHECK(charged BETWEEN 0 AND 19)
    ) STRICT`);
    sql.exec("INSERT OR IGNORE INTO slot_groups VALUES(0, 'waiting', 0, 0), (1, 'waiting', 0, 0)");
    sql.exec('CREATE TABLE IF NOT EXISTS slot_tokens(id TEXT PRIMARY KEY, token TEXT NOT NULL) STRICT');
  }

  protected now() { return Date.now(); }
  protected databaseClock(): (() => number) | null { return null; }
  protected transport(): ProviderRuntime['transport'] { return null; }
  protected yieldBeforeProvider(_part: Part): boolean | Promise<boolean> { return false; }

  #readGroup(part: Part) {
    return this.ctx.storage.sql.exec<Group>('SELECT state, permit, charged FROM slot_groups WHERE part = ?', part).one();
  }

  #control() {
    return this.ctx.storage.sql.exec<Control>('SELECT generation, halted FROM slot_control').one();
  }

  #canStart(intent: Intent) {
    const now = this.now();
    return acceptsSlot(policy.cron, intent.slot, now) &&
      now + policy.attemptTimeoutMs <= intent.started + policy.softBudgetMs;
  }

  async admit(intent: Intent) {
    if (this.ctx.id.name !== String(intent.slot) || !acceptsSlot(policy.cron, intent.slot, intent.started) ||
        intent.started > this.now() || !this.#canStart(intent)) return false;
    return this.ctx.storage.transaction(async txn => {
      const previous = await txn.get<Intent>('intent');
      if (previous) return previous.slot === intent.slot;
      await txn.put('intent', intent);
      await txn.setAlarm(Date.now() + alarmDelayMs);
      return true;
    });
  }

  #refusal(part: Part, group: Group): Outcome | null {
    if (this.#owners.has(part) || group.state === 'done') return 'duplicate';
    if (this.#control().halted) return 'halted';
    if (groupLimit - group.charged < maxJobCalls) return 'exhausted';
    return group.state === 'active' && !group.permit ? 'ambiguous' : null;
  }

  async #chargedCall<T>(action: () => Promise<T>) {
    // The generation increment or group debit has already been booked in DO SQLite.
    await this.ctx.storage.sync();
    if (this.#control().halted) throw new Error('D1 quota halt');
    try {
      return await action();
    } catch (error) {
      if (databaseFailure(error) === 'd1_quota') {
        this.ctx.storage.sql.exec('UPDATE slot_control SET halted = 1');
        await this.ctx.storage.sync();
      }
      throw error;
    }
  }

  async #installFence(intent: Intent): Promise<IngestionFence | null> {
    const [lease] = this.ctx.storage.sql.exec<{ generation: number }>(`
      UPDATE slot_control SET generation = generation + 1
      WHERE generation < ? AND halted = 0 RETURNING generation
    `, fenceLimit).toArray();
    if (!lease) return null;
    const row = await this.#chargedCall(() => this.env.DB.prepare(`
      INSERT INTO ingestion_slot_fences(slot, generation) VALUES(?, ?)
      ON CONFLICT(slot) DO UPDATE SET generation = excluded.generation
      WHERE generation < excluded.generation RETURNING generation
    `).bind(intent.slot, lease.generation).first<{ generation: number }>());
    return row?.generation === lease.generation ? { slot: intent.slot, generation: lease.generation } : null;
  }

  #groupCall<T>(part: Part, fence: IngestionFence, action: () => Promise<T>) {
    const [charged] = this.ctx.storage.sql.exec<{ charged: number }>(`
      UPDATE slot_groups SET charged = charged + 1
      WHERE part = ? AND state = 'active' AND charged < ?
        AND EXISTS(SELECT 1 FROM slot_control WHERE generation = ? AND halted = 0)
      RETURNING charged
    `, part, groupLimit, fence.generation).toArray();
    if (!charged) throw new Error('Slot D1 debit refused');
    return this.#chargedCall(action);
  }

  #journalToken(id: string) {
    const sql = this.ctx.storage.sql;
    const saved = this.#savedToken(id);
    if (saved) return saved;
    const token = crypto.randomUUID();
    sql.exec('INSERT INTO slot_tokens VALUES(?, ?)', id, token);
    return token;
  }

  #savedToken(id: string) {
    return this.ctx.storage.sql.exec<{ token: string }>('SELECT token FROM slot_tokens WHERE id = ?', id).toArray()[0]?.token;
  }

  async #reconcile(part: Part, fence: IngestionFence) {
    const store = createIngestionStore(this.env.DB, this.databaseClock(), fence);
    const rows = await this.#groupCall(part, fence, () => store.progress(groups[part], fence.slot));
    if (rows.length !== groups[part].length) return null;
    const byId = new Map(rows.map(row => [row.id, row]));
    const recovered = new Map<string, Claim | 'terminal'>();
    // A permit records one yielded claim between a terminal prefix and a pending suffix.
    let hasRunning = false;
    for (const config of groups[part]) {
      const id = runId(config, fence.slot);
      const row = byId.get(id);
      if (!row) return null;
      const token = this.#savedToken(id);
      if (row.state === 'PENDING') {
        if (!hasRunning || token !== undefined || row.owner_token !== null || row.expires_at_ms !== null) return null;
        continue;
      }
      if (!token || row.owner_token !== token) return null;
      if (hasRunning) return null;
      if (row.state === 'COMPLETED' || row.state === 'FAILED') {
        recovered.set(id, 'terminal');
      } else if (row.state === 'RUNNING' && row.expires_at_ms !== null && row.expires_at_ms > this.now()) {
        hasRunning = true;
        recovered.set(id, { id, token, expiresAt: row.expires_at_ms });
      } else {
        return null;
      }
    }
    return hasRunning ? recovered : null;
  }

  async #publishRecovery(intent: Intent, part: Part): Promise<Outcome> {
    return this.ctx.storage.transaction(async txn => {
      const due = await txn.getAlarm();
      if (!this.#canStart(intent)) return 'too_late';
      if (groupLimit - this.#readGroup(part).charged < maxJobCalls) return 'exhausted';
      this.ctx.storage.sql.exec('UPDATE slot_groups SET permit = 1 WHERE part = ?', part);
      const now = Date.now();
      await txn.setAlarm(Math.max(now + 1, due ?? now + alarmDelayMs));
      return 'recoverable';
    });
  }

  async #run(intent: Intent, part: Part): Promise<Outcome> {
    if (!this.#canStart(intent)) return 'too_late';
    const group = this.#readGroup(part);
    const refused = this.#refusal(part, group);
    if (refused) return refused;

    this.#owners.add(part);
    try {
      const fence = await (this.#authority ??= this.#installFence(intent));
      if (!fence) return 'authority_unavailable';
      if (!this.#canStart(intent)) return 'too_late';
      this.ctx.storage.sql.exec("UPDATE slot_groups SET state = 'active', permit = 0 WHERE part = ?", part);
      const recovered = group.state === 'active' ? await this.#reconcile(part, fence) : new Map<string, Claim | 'terminal'>();
      if (!recovered) return 'ambiguous';
      const databaseClock = this.databaseClock();
      const report = await ingestScheduled(this.env.DB, policy.cron, intent.slot, {
        now: () => this.now(),
        ...(databaseClock ? { databaseClock } : {}),
        token: id => this.#journalToken(id),
        transport: this.transport(),
        delay,
      }, {
        configurations: groups[part],
        logicalStarted: intent.started,
        fence,
        remainingCalls: () => groupLimit - this.#readGroup(part).charged,
        call: action => this.#groupCall(part, fence, action),
        recovered,
        yieldBeforeProvider: () => this.yieldBeforeProvider(part),
      });
      console.info('fdf4_slot_ingestion', { part, generation: fence.generation, ...report });
      if (report.status === 'finished' && report.jobs.length === groups[part].length &&
          report.jobs.every(job => job.state === 'committed')) {
        this.ctx.storage.sql.exec("UPDATE slot_groups SET state = 'done' WHERE part = ?", part);
        return 'complete';
      }
      if (report.checkpoint === 'quiescent') return await this.#publishRecovery(intent, part);
      return report.status === 'd1_quota' ? 'halted' : 'incomplete';
    } catch (error) {
      const reason = databaseFailure(error);
      console.warn('fdf4_slot_error', { slot: intent.slot, part, reason });
      return reason === 'd1_quota' ? 'halted' : 'incomplete';
    } finally {
      this.#owners.delete(part);
    }
  }

  #trace(event: 'fdf4_slot_delivery' | 'fdf4_slot_alarm', part: Part, outcome: Outcome, slot?: number) {
    console.info(event, { slot, part, outcome, charged: this.#readGroup(part).charged, ...this.#control() });
  }

  async deliver(part: Part): Promise<Outcome> {
    if (part !== 0 && part !== 1) throw new Error('Invalid slot group');
    const intent = await this.ctx.storage.get<Intent>('intent');
    const outcome = intent ? await this.#run(intent, part) : 'too_late';
    this.#trace('fdf4_slot_delivery', part, outcome, intent?.slot);
    return outcome;
  }

  async alarm() {
    const intent = await this.ctx.storage.get<Intent>('intent');
    if (!intent) return;
    const ready: Part[] = [];
    for (const part of parts) {
      const group = this.#readGroup(part);
      if (group.state === 'done') continue;
      const refused = this.#canStart(intent) ? this.#refusal(part, group) : 'too_late';
      if (refused) this.#trace('fdf4_slot_alarm', part, refused, intent.slot);
      else ready.push(part);
    }
    const [part, next] = ready;
    if (part === undefined) return;
    if (next !== undefined) await this.ctx.storage.setAlarm(Date.now() + alarmDelayMs);
    const outcome = await this.#run(intent, part);
    this.#trace('fdf4_slot_alarm', part, outcome, intent.slot);
  }
}
