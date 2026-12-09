import type { SourceSnapshot } from '../source-data/contracts.mts';
import { hourSeconds } from './policy.mts';

export interface TargetWindow {
  readonly historyStart: number;
  readonly requestHour: number;
  readonly forecastEndExclusive: number;
}

type Coverage = 'complete' | 'partial' | 'unavailable';

export function targetCoverage(snapshot: SourceSnapshot, target: TargetWindow): Coverage {
  const { historyStart, requestHour, forecastEndExclusive } = target;
  if (![historyStart, requestHour, forecastEndExclusive].every((ts) => Number.isSafeInteger(ts) && ts % hourSeconds === 0) ||
      historyStart > requestHour || requestHour > forecastEndExclusive || historyStart === forecastEndExclusive) {
    throw new RangeError('Expected a non-empty, hour-aligned UTC window with a valid history boundary');
  }
  let complete = 0;
  let nonNull = 0;
  const names = new Set(snapshot.request.hourly);
  const series = snapshot.hourly.series.filter(({ variable }) => names.has(variable));
  for (const [index, time] of snapshot.hourly.validAt.entries()) {
    if (time < historyStart || time >= forecastEndExclusive ||
        (time < requestHour) !== (time < snapshot.window.requestHour)) continue;
    let present = 0;
    for (const { values } of series) if (values[index] != null) present++;
    nonNull += present;
    if (present === names.size) complete++;
  }
  if (complete === (forecastEndExclusive - historyStart) / hourSeconds) return 'complete';
  return nonNull > 0 ? 'partial' : 'unavailable';
}

export function retrievalFreshness(fetchedAt: number | null, at: number) {
  if (fetchedAt === null) return 'absent';
  const age = at - fetchedAt;
  if (age < 0) return 'future';
  if (age < 6 * hourSeconds) return 'recent';
  if (age < 12 * hourSeconds) return 'stale';
  return 'expired';
}
