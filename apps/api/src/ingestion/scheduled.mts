import { createIngestionStore } from './ingestion-store.mts';
import type { Claim, Finalization, IngestionFence } from './ingestion-store.mts';
import { acceptsSlot, configurations, policy, runId } from './policy.mts';
import type { IngestionConfiguration } from './policy.mts';
import { delay, retrieve } from './provider.mts';
import type { ProviderFailureCode, ProviderRuntime } from './provider.mts';

type Store = ReturnType<typeof createIngestionStore>;
type PreparedFinalization = ReturnType<Store['prepareFinalization']>;
type D1Failure = 'd1_quota' | 'd1_failure';
export type IngestionReport = {
  checkpoint?: 'quiescent';
  status: 'invalid_schedule' | 'finished' | D1Failure;
  slot: number | null;
  calls: number;
  jobs: {
    id: string;
    state: 'skipped' | Finalization | 'uncertain_claim';
    attempts?: number;
    provider?: ProviderFailureCode | 'normalized';
  }[];
  maintenance: ('expire' | 'prune')[];
  failures: D1Failure[];
};

interface Dependencies extends ProviderRuntime {
  readonly token: (id: string) => string;
  readonly databaseClock?: () => number;
}

export interface IngestionGroup {
  readonly configurations: readonly IngestionConfiguration[];
  readonly logicalStarted: number;
  readonly fence: IngestionFence;
  readonly remainingCalls: () => number;
  readonly call: <T>(action: () => Promise<T>) => Promise<T>;
  readonly recovered: ReadonlyMap<string, Claim | 'terminal'>;
  readonly yieldBeforeProvider: () => boolean | Promise<boolean>;
}

export const maxJobCalls = 6; // Claim, possible claim readback, and two write/readback pairs.

export function databaseFailure(error: unknown): D1Failure {
  const message = error instanceof Error ? error.message : '';
  return /quota|daily limit|storage limit|SQLITE_FULL|too many (rows|queries|requests)/i.test(message)
    ? 'd1_quota' : 'd1_failure';
}

export async function ingestScheduled(
  db: D1Database,
  cron: string,
  slot: number,
  deps: Dependencies,
  group?: IngestionGroup,
): Promise<IngestionReport> {
  const started = deps.now();
  const report: IngestionReport = { status: 'finished', slot, calls: 0, jobs: [], maintenance: [], failures: [] };
  if (!acceptsSlot(cron, slot, started)) return { ...report, status: 'invalid_schedule', slot: null };
  const softDeadline = (group?.logicalStarted ?? started) + policy.softBudgetMs;
  const selected = group?.configurations ?? configurations;
  const store = createIngestionStore(db, deps.databaseClock, group?.fence);
  const remaining = () => group?.remainingCalls() ?? policy.maxD1Calls - report.calls;
  let quota = false;

  async function call<T>(action: () => Promise<T>): Promise<T> {
    if (remaining() <= 0) throw new Error('D1 application call budget exhausted');
    report.calls++;
    try {
      return await (group ? group.call(action) : action());
    } catch (error) {
      const code = databaseFailure(error);
      report.failures.push(code);
      if (code === 'd1_quota') quota = true;
      throw error;
    }
  }

  async function finalize(prepared: PreparedFinalization, claim: Claim): Promise<Finalization> {
    let submission: 0 | 1 = 0;
    for (;;) {
      try {
        const validation = await call(() => prepared.write(submission));
        if (validation === 'committed') return validation;
      } catch {
        // Read authoritative state before deciding whether the same prepared payload can be retried.
      }
      try {
        const saved = await call(prepared.read);
        if (saved !== 'still_owned') return saved;
        if (submission === 1 || quota || deps.now() >= Math.min(softDeadline, claim.expiresAt)) return 'uncertain';
      } catch {
        return 'uncertain';
      }
      submission = 1;
    }
  }

  async function maintain(name: 'expire' | 'prune') {
    if (quota || deps.now() >= softDeadline || remaining() <= 0) return;
    try {
      await call(async () => {
        if (name === 'expire') await store.expire();
        else await store.prune(deps.now());
      });
    } catch {
      report.maintenance.push(name);
    }
  }

  await maintain('expire');
  if (quota) return { ...report, status: 'd1_quota' };
  const afterExpiry = deps.now();
  if (afterExpiry >= softDeadline || !acceptsSlot(cron, slot, afterExpiry)) {
    if (report.maintenance.length) report.status = 'd1_failure';
    return report;
  }
  try {
    await call(() => store.initialize(selected, slot));
  } catch {
    return { ...report, status: quota ? 'd1_quota' : 'd1_failure' };
  }

  const suppressedUntil = new Map<string, number>();
  for (const config of selected) {
    const now = deps.now();
    if (quota || now + policy.attemptTimeoutMs > softDeadline ||
        !acceptsSlot(cron, slot, now) || remaining() < maxJobCalls) break;
    const id = runId(config, slot);
    const previous = group?.recovered.get(id);
    if (previous === 'terminal') {
      report.jobs.push({ id, state: 'committed' });
      continue;
    }
    const token = previous?.token ?? deps.token(id);
    let claim: Claim | null;
    let claimConfirmedByReadback = false;
    try {
      claim = previous ?? await call(() => store.claim(id, token));
    } catch {
      try {
        if (group && quota) break;
        claim = await call(() => store.confirmClaim(id, token));
        claimConfirmedByReadback = claim !== null;
        if (!claim) {
          report.jobs.push({ id, state: 'uncertain_claim' });
          if (group) break;
          continue;
        }
      } catch {
        report.jobs.push({ id, state: 'uncertain_claim' });
        if (group) break;
        continue;
      }
    }
    if (!claim) {
      report.jobs.push({ id, state: 'skipped' });
      if (group) break;
      continue;
    }
    if (quota) {
      report.jobs.push({ id, state: 'uncertain_claim' });
      break;
    }
    // After a lost claim response, an authoritative readback can prove that the
    // claim exists. Yield that claim before starting any provider work.
    if (group && (claimConfirmedByReadback || deps.now() + policy.attemptTimeoutMs > softDeadline ||
        await group.yieldBeforeProvider())) {
      if (!report.maintenance.length && report.jobs.every(job => job.state === 'committed')) {
        report.checkpoint = 'quiescent';
      }
      break;
    }
    const provider = await retrieve(deps, config, `snapshot:${id}`, Math.min(softDeadline, claim.expiresAt), suppressedUntil);
    const state = await finalize(store.prepareFinalization(claim, config, provider), claim);
    report.jobs.push({
      id, state, attempts: provider.attempts, provider: provider.result.ok ? 'normalized' : provider.result.code,
    });
    if (group && state !== 'committed') break;
  }
  if (!report.checkpoint) await maintain('prune');
  if (quota) report.status = 'd1_quota';
  else if (report.maintenance.length || report.jobs.some(({ state }) => state === 'uncertain' || state === 'uncertain_claim')) {
    report.status = 'd1_failure';
  }
  return report;
}

interface IngestionEnvironment {
  readonly DB: D1Database;
  readonly OPEN_METEO_LIVE?: string;
}

export function createScheduledHandler(dependencies?: Dependencies) {
  return async (controller: Pick<ScheduledController, 'cron' | 'scheduledTime'>, env: IngestionEnvironment) => {
    const runtime = dependencies ?? {
      now: Date.now,
      delay,
      transport: env.OPEN_METEO_LIVE === 'true' ? (url: string, init: RequestInit) => fetch(url, init) : null,
      token: () => crypto.randomUUID(),
    };
    const report = await ingestScheduled(env.DB, controller.cron, controller.scheduledTime, runtime);
    console.info('open_meteo_ingestion', report);
    if (report.status === 'd1_quota' || report.status === 'd1_failure') throw new Error(report.status);
    return report;
  };
}
