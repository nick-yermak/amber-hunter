import { createIngestionStore } from './ingestion-store.mts';
import type { Claim, Finalization } from './ingestion-store.mts';
import { acceptsSlot, configurations, policy, runId } from './policy.mts';
import { delay, retrieve } from './provider.mts';
import type { ProviderFailureCode, ProviderRuntime } from './provider.mts';

type Store = ReturnType<typeof createIngestionStore>;
type PreparedFinalization = ReturnType<Store['prepareFinalization']>;
type D1Failure = 'd1_quota' | 'd1_failure';
type Report = {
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
  readonly token: () => string;
  readonly databaseClock?: () => number;
}

const maxJobCalls = 6; // Claim, possible claim readback, and two write/readback pairs.

function databaseFailure(error: unknown): D1Failure {
  const message = error instanceof Error ? error.message : '';
  return /quota|daily limit|storage limit|SQLITE_FULL|too many (rows|queries|requests)/i.test(message)
    ? 'd1_quota' : 'd1_failure';
}

export async function ingestScheduled(db: D1Database, cron: string, slot: number, deps: Dependencies): Promise<Report> {
  const started = deps.now();
  const report: Report = { status: 'finished', slot, calls: 0, jobs: [], maintenance: [], failures: [] };
  if (!acceptsSlot(cron, slot, started)) return { ...report, status: 'invalid_schedule', slot: null };
  const softDeadline = started + policy.softBudgetMs;
  const store = createIngestionStore(db, deps.databaseClock);
  let quota = false;

  async function call<T>(action: () => Promise<T>): Promise<T> {
    if (report.calls >= policy.maxD1Calls) throw new Error('D1 application call budget exhausted');
    report.calls++;
    try {
      return await action();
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
    if (quota || deps.now() >= softDeadline || report.calls >= policy.maxD1Calls) return;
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
    await call(() => store.initialize(configurations, slot));
  } catch {
    return { ...report, status: quota ? 'd1_quota' : 'd1_failure' };
  }

  const suppressedUntil = new Map<string, number>();
  for (const config of configurations) {
    const now = deps.now();
    if (quota || now + policy.attemptTimeoutMs > softDeadline ||
        !acceptsSlot(cron, slot, now) || policy.maxD1Calls - report.calls < maxJobCalls) break;
    const id = runId(config, slot);
    const token = deps.token();
    let claim: Claim | null;
    try {
      claim = await call(() => store.claim(id, token));
    } catch {
      try {
        claim = await call(() => store.confirmClaim(id, token));
        if (!claim) {
          report.jobs.push({ id, state: 'uncertain_claim' });
          continue;
        }
      } catch {
        report.jobs.push({ id, state: 'uncertain_claim' });
        continue;
      }
    }
    if (!claim) {
      report.jobs.push({ id, state: 'skipped' });
      continue;
    }
    if (quota) {
      report.jobs.push({ id, state: 'uncertain_claim' });
      break;
    }
    const provider = await retrieve(deps, config, `snapshot:${id}`, Math.min(softDeadline, claim.expiresAt), suppressedUntil);
    const state = await finalize(store.prepareFinalization(claim, config, provider), claim);
    report.jobs.push({
      id, state, attempts: provider.attempts, provider: provider.result.ok ? 'normalized' : provider.result.code,
    });
  }
  await maintain('prune');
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
