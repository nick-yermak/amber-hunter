import { policy } from '../ingestion/policy.mts';

export const liveWindowMs = 16 * policy.intervalMs;

export function parseUtc(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value.replace('Z', '.000Z')) return;
  return time;
}
