import { acceptsSlot, policy } from '../ingestion/policy.mts';
import { createScheduledHandler } from '../ingestion/scheduled.mts';
import { liveWindowMs, parseUtc } from './window.mts';

interface AcceptanceWindow {
  readonly OPEN_METEO_LIVE?: string;
  readonly ACCEPTANCE_START_UTC?: string;
  readonly ACCEPTANCE_EXPIRY_UTC?: string;
}

interface AcceptanceEnvironment extends AcceptanceWindow {
  readonly DB: D1Database;
}

type Schedule = Pick<ScheduledController, 'cron' | 'scheduledTime'>;

type Admission = { slot: number; reason?: never } | { reason: string; slot?: number };

function decideAdmission({ cron, scheduledTime }: Schedule, env: AcceptanceWindow, now: number): Admission {
  const start = parseUtc(env.ACCEPTANCE_START_UTC);
  const expiry = parseUtc(env.ACCEPTANCE_EXPIRY_UTC);
  const live = env.OPEN_METEO_LIVE;
  if ((live !== 'true' && live !== 'false') || start === undefined || expiry === undefined ||
      start < 0 || start % policy.intervalMs !== 0) return { reason: 'invalid_configuration' };
  const duration = expiry - start;
  // Smoke authorizes one slot, with up to the v1 admission window plus its execution budget.
  if (live === 'true' ? duration !== liveWindowMs :
      duration < policy.softBudgetMs || duration > policy.startWindowMs + policy.softBudgetMs) {
    return { reason: 'invalid_configuration' };
  }
  if (now < start) return { reason: 'before_start' };
  if (now >= expiry) return { reason: 'expired' };
  if (cron !== policy.cron) return { reason: 'invalid_cron' };
  if (!Number.isSafeInteger(scheduledTime) || scheduledTime < 0) return { reason: 'invalid_scheduled_time' };

  const slot = scheduledTime - scheduledTime % policy.intervalMs;
  if (slot < start || slot >= expiry) return { reason: 'slot_outside_window', slot };
  if (scheduledTime > now) return { reason: 'scheduled_time_in_future', slot };
  if (scheduledTime - slot >= policy.startWindowMs) return { reason: 'event_outside_admission_window', slot };
  if (!acceptsSlot(cron, slot, now)) return { reason: 'slot_admission_expired', slot };
  if (expiry - now < policy.softBudgetMs) return { reason: 'insufficient_budget', slot };
  return { slot };
}

export function admitAcceptanceSlot(controller: Schedule, env: AcceptanceWindow, observedAt: number) {
  const { cron, scheduledTime } = controller;
  const { reason, slot } = decideAdmission(controller, env, observedAt);
  const timing = { cron, scheduledTime, observedAt, slot, offsetMs: slot === undefined ? undefined : scheduledTime - slot };
  if (reason !== undefined) {
    console.info('fdf4_acceptance_rejected', { ...timing, reason });
    return;
  }
  console.info('fdf4_acceptance_admitted', timing);
  return slot;
}

export function createAcceptanceHandler(now = Date.now, ingest = createScheduledHandler()) {
  return async (controller: Schedule, env: AcceptanceEnvironment) => {
    const slot = admitAcceptanceSlot(controller, env, now());
    if (slot !== undefined) await ingest({ cron: controller.cron, scheduledTime: slot }, env);
  };
}

export default { scheduled: createAcceptanceHandler() } satisfies ExportedHandler<AcceptanceEnvironment>;
