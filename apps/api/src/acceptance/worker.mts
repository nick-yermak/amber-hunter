import { acceptsSlot, policy } from '../ingestion/policy.mts';
import { createScheduledHandler } from '../ingestion/scheduled.mts';
import { liveWindowMs, parseUtc } from './window.mts';

interface AcceptanceEnvironment {
  readonly DB: D1Database;
  readonly OPEN_METEO_LIVE?: string;
  readonly ACCEPTANCE_START_UTC?: string;
  readonly ACCEPTANCE_EXPIRY_UTC?: string;
}

type Schedule = Pick<ScheduledController, 'cron' | 'scheduledTime'>;

function rejection(controller: Schedule, env: AcceptanceEnvironment, now: number) {
  const start = parseUtc(env.ACCEPTANCE_START_UTC);
  const expiry = parseUtc(env.ACCEPTANCE_EXPIRY_UTC);
  const live = env.OPEN_METEO_LIVE;
  if ((live !== 'true' && live !== 'false') || start === undefined || expiry === undefined ||
      start < 0 || start % policy.intervalMs !== 0) return 'invalid_configuration';
  const duration = expiry - start;
  // Smoke authorizes one slot, with up to the v1 admission window plus its execution budget.
  if (live === 'true' ? duration !== liveWindowMs :
      duration < policy.softBudgetMs || duration > policy.startWindowMs + policy.softBudgetMs) {
    return 'invalid_configuration';
  }
  if (now < start) return 'before_start';
  if (now >= expiry) return 'expired';
  const slot = controller.scheduledTime;
  if (slot < start || slot >= expiry || !acceptsSlot(controller.cron, slot, now)) return 'invalid_slot';
  if (expiry - now < policy.softBudgetMs) return 'insufficient_budget';
}

export function createAcceptanceHandler(now = Date.now, ingest = createScheduledHandler()) {
  return async (controller: Schedule, env: AcceptanceEnvironment) => {
    const reason = rejection(controller, env, now());
    if (reason) {
      console.info('fdf4_acceptance_rejected', reason);
      return;
    }
    await ingest(controller, env);
  };
}

export default { scheduled: createAcceptanceHandler() } satisfies ExportedHandler<AcceptanceEnvironment>;
