import type { SourceSnapshot } from '../source-data/contracts.mts';
import { marineVariables, weatherVariables } from '../source-data/config.mts';

type JsonObject = Record<string, unknown>;

const hour = 3600;

function requireValid(condition: unknown, field: string): asserts condition {
  if (!condition) throw new Error(`Invalid snapshot payload: ${field}`);
}

function object(value: unknown, field: string): JsonObject {
  requireValid(typeof value === 'object' && value !== null && !Array.isArray(value), field);
  return value as JsonObject;
}

function array(value: unknown, field: string): readonly unknown[] {
  requireValid(Array.isArray(value), field);
  return value;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function coordinates(value: unknown, field: string): void {
  const { latitude, longitude } = object(value, field);
  requireValid(typeof latitude === 'number' && Math.abs(latitude) <= 90, field);
  requireValid(typeof longitude === 'number' && Math.abs(longitude) <= 180, field);
}

function coverage(value: unknown, expected: number, values: readonly unknown[], field: string): void {
  const period = object(value, field);
  const nonNull = values.filter((entry) => entry !== null).length;
  const status = nonNull === 0 ? 'unavailable' : nonNull === expected ? 'complete' : 'partial';
  requireValid(period.expected === expected && period.present === values.length &&
    period.nonNull === nonNull && period.status === status, field);
}

function evidence(value: unknown, field: string): void {
  const entry = object(value, field);
  if (entry.verification === 'unknown') {
    requireValid(entry.value === null && entry.origin === null, field);
    return;
  }
  requireValid(entry.verification === 'verified' ||
    (entry.verification === 'reported' && field !== 'sourceRunAt'), field);
  requireValid(nonEmpty(entry.origin) &&
    (field === 'actualModel' ? nonEmpty(entry.value) : integer(entry.value)), field);
}

/** Validate the persisted v1 contract without looking up today's sampling configuration. */
export function validateSnapshotPayload(value: unknown): asserts value is SourceSnapshot {
  const snapshot = object(value, 'snapshot');
  if (snapshot.schemaVersion !== 1) throw new Error('Unsupported snapshot schema version');
  const { kind } = snapshot;
  requireValid(kind === 'weather' || kind === 'marine', 'kind');
  requireValid(nonEmpty(snapshot.id), 'id');
  requireValid(integer(snapshot.fetchedAt), 'fetchedAt');
  const configuration = object(snapshot.configuration, 'configuration');
  requireValid(nonEmpty(configuration.id) && integer(configuration.version) &&
    configuration.version > 0, 'configuration');

  const beaches = array(snapshot.beaches, 'beaches');
  requireValid(beaches.length > 0, 'beaches');
  for (const value of beaches) {
    const beach = object(value, 'beach');
    requireValid(beach.id === 'sobieszewo' || beach.id === 'orle' || beach.id === 'mikoszewo', 'beach.id');
    coordinates(beach.coordinates, 'beach.coordinates');
  }
  coordinates(snapshot.returnedCoordinates, 'returnedCoordinates');

  const request = object(snapshot.request, 'request');
  const weather = kind === 'weather';
  const variables = weather ? weatherVariables : marineVariables;
  requireValid(snapshot.provider === 'open-meteo' && snapshot.endpoint === (weather
    ? 'https://api.open-meteo.com/v1/forecast'
    : 'https://marine-api.open-meteo.com/v1/marine'), 'provider/endpoint');
  requireValid(request.past_hours === 72 && request.forecast_hours === 168 &&
    request.timezone === 'GMT' && request.timeformat === 'unixtime', 'request time parameters');
  requireValid(weather
    ? request.models === 'best_match' && request.cell_selection === 'land' && request.wind_speed_unit === 'ms'
    : request.models === 'ecmwf_wam' && request.cell_selection === 'sea', 'request model parameters');
  coordinates(request.coordinates, 'request.coordinates');
  const requestedVariables = array(request.hourly, 'request.hourly');
  requireValid(requestedVariables.length === variables.length, 'request.hourly');

  const provenance = object(snapshot.provenance, 'provenance');
  requireValid(provenance.historySemantics === 'recent-model-derived', 'historySemantics');
  for (const field of ['actualModel', 'sourceRunAt', 'reportedModelInitializationAt', 'publishedAt', 'availableAt']) {
    evidence(provenance[field], field);
  }

  const { historyStart, requestHour, forecastEndExclusive } = object(snapshot.window, 'window');
  requireValid(integer(requestHour) && requestHour % hour === 0 && integer(historyStart) &&
    integer(forecastEndExclusive) && historyStart === requestHour - request.past_hours * hour &&
    forecastEndExclusive === requestHour + request.forecast_hours * hour, 'window');

  const hourly = object(snapshot.hourly, 'hourly');
  const validAt = array(hourly.validAt, 'hourly.validAt');
  let previous = -Infinity;
  let historyCount = 0;
  for (const timestamp of validAt) {
    requireValid(integer(timestamp) && timestamp % hour === 0 && timestamp >= historyStart &&
      timestamp < forecastEndExclusive && timestamp > previous, 'hourly.validAt');
    if (timestamp < requestHour) historyCount++;
    previous = timestamp;
  }

  const series = array(hourly.series, 'hourly.series');
  requireValid(series.length === variables.length, 'hourly.series');
  for (const [index, variable] of variables.entries()) {
    const entry = object(series[index], 'hourly.series entry');
    requireValid(requestedVariables[index] === variable.name &&
      entry.variable === variable.name && entry.unit === variable.unit, 'series variable/unit');
    const values = array(entry.values, 'series.values');
    requireValid(values.length === validAt.length, 'series.values length');
    for (const value of values) {
      requireValid(value === null || (typeof value === 'number' && Number.isFinite(value) &&
        value >= 0 && (variable.domain !== 'positive' || value > 0) &&
        (variable.domain !== 'direction' || value < 360)), 'series value');
    }
    const periods = object(entry.coverage, 'series.coverage');
    coverage(periods.history, request.past_hours, values.slice(0, historyCount), 'history coverage');
    coverage(periods.forecast, request.forecast_hours, values.slice(historyCount), 'forecast coverage');
  }
}
