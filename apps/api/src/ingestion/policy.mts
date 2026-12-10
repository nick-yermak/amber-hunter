import { marineSource, weatherSource } from '../source-data/config.mts';
import type { SamplingPoint, Source } from '../source-data/config.mts';

export const hourSeconds = 3_600;
export const policy = {
  version: 1,
  cron: '0 */3 * * *',
  intervalMs: 3 * hourSeconds * 1_000,
  startWindowMs: 15 * 60_000,
  claimLifetimeMs: 5 * 60_000,
  softBudgetMs: 180_000,
  attemptTimeoutMs: 10_000,
  maxBodyBytes: 256 * 1_024,
  maxAttempts: 2,
  retryDelayMs: 1_000,
  maxRetryDelayMs: 5_000,
  maxD1Calls: 40,
  retentionSeconds: 30 * 24 * hourSeconds,
  maintenanceLimit: 100,
} as const;

export interface IngestionConfiguration {
  readonly source: Source;
  readonly point: SamplingPoint;
}

export const configurations: readonly IngestionConfiguration[] = weatherSource.samplingPoints.flatMap((point, index) => {
  const marine = marineSource.samplingPoints[index];
  if (!marine) throw new Error('Missing matching Marine configuration');
  return [{ source: weatherSource, point }, { source: marineSource, point: marine }];
});

export function runId({ point }: IngestionConfiguration, slot: number): string {
  return `ingestion:${point.id}:${point.version}:${slot}`;
}

export function acceptsSlot(cron: string, slot: number, now: number): boolean {
  return cron === policy.cron && Number.isSafeInteger(slot) && slot >= 0 &&
    slot % policy.intervalMs === 0 && slot <= now && now < slot + policy.startWindowMs;
}

export function utcHour(ms: number): number {
  return Math.floor(ms / (hourSeconds * 1_000)) * hourSeconds;
}
