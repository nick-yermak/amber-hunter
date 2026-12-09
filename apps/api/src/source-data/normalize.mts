import { marineSource, weatherSource } from './config.mts';
import type { SamplingPoint, Source, Variable } from './config.mts';
import { snapshotSchemaVersion } from './contracts.mts';
import type {
  HourlySeries, MarineSnapshot, PeriodCoverage, SnapshotContext, SourceEvidence, SourceSnapshot, ValidationResult,
  WeatherSnapshot,
} from './contracts.mts';

const hour = 3600;
const unknownEvidence = { value: null, origin: null, verification: 'unknown' } as const;

class InvalidSourceData extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidSourceData(path, 'Expected an object');
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new InvalidSourceData(path, 'Expected an array');
  }
  return value;
}

function numberInRange(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new InvalidSourceData(path, 'Expected a finite number within the supported range');
  }
  return value;
}

function readEvidence<Value extends number | string>(
  evidence: SourceEvidence<Value> | undefined,
  path: string,
  validValue: (value: Value) => boolean,
  requireVerified = false,
): SourceEvidence<Value> {
  if (evidence === undefined) return unknownEvidence;
  if (evidence.verification === 'unknown') {
    if (evidence.value === null && evidence.origin === null) return unknownEvidence;
  } else if (typeof evidence.origin === 'string' && evidence.origin.trim() !== '' &&
      validValue(evidence.value) &&
      (evidence.verification === 'verified' || (!requireVerified && evidence.verification === 'reported'))) {
    return { value: evidence.value, origin: evidence.origin, verification: evidence.verification };
  }
  throw new InvalidSourceData(path, 'Invalid source evidence');
}

function coverage(expected: number, values: readonly (number | null)[]): PeriodCoverage {
  const nonNull = values.filter((value) => value !== null).length;
  return {
    expected,
    present: values.length,
    nonNull,
    status: nonNull === 0 ? 'unavailable' : nonNull === expected ? 'complete' : 'partial',
  };
}

function readSeries<V extends Variable>(
  variable: V,
  hourly: Record<string, unknown>,
  units: Record<string, unknown>,
  count: number,
  historyCount: number,
  historyHours: number,
  forecastHours: number,
): HourlySeries<V> {
  const { name, unit, domain } = variable;
  if (units[name] !== unit) {
    throw new InvalidSourceData(`hourly_units.${name}`, `Expected ${unit}`);
  }
  const path = `hourly.${name}`;
  const raw = array(hourly[name], path);
  if (raw.length !== count) {
    throw new InvalidSourceData(path, 'Expected one value per timestamp');
  }
  const values = Array.from(raw, (value, index) => {
    if (value === null) return null;
    const valuePath = `${path}[${index}]`;
    const numeric = numberInRange(value, valuePath, 0, domain === 'direction' ? 360 : Infinity);
    if (domain === 'positive' && numeric === 0) {
      throw new InvalidSourceData(valuePath, 'Expected a positive value or null');
    }
    return domain === 'direction' && numeric === 360 ? 0 : numeric;
  });
  return {
    variable: name,
    unit,
    values,
    coverage: {
      history: coverage(historyHours, values.slice(0, historyCount)),
      forecast: coverage(forecastHours, values.slice(historyCount)),
    },
  };
}

function normalize<
  Kind extends Source['kind'],
  Parameters extends Source['parameters'],
  Endpoint extends Source['endpoint'],
  V extends Variable,
>(
  input: unknown,
  context: SnapshotContext,
  source: {
    readonly kind: Kind;
    readonly endpoint: Endpoint;
    readonly provider: Source['provider'];
    readonly parameters: Parameters;
    readonly variables: readonly V[];
    readonly samplingPoints: readonly SamplingPoint[];
  },
  beachId: SamplingPoint['beaches'][number]['id'],
) {
  const point = source.samplingPoints.find(({ beaches }) => beaches.some(({ id }) => id === beachId));
  if (!point) throw new InvalidSourceData('beachId', 'Unknown pilot beach');
  if (context.schemaVersion !== snapshotSchemaVersion) {
    throw new InvalidSourceData('schemaVersion', 'Unsupported snapshot schema version');
  }
  if (!Number.isSafeInteger(context.fetchedAt)) {
    throw new InvalidSourceData('fetchedAt', 'Expected UTC Unix seconds');
  }
  if (typeof context.id !== 'string' || context.id.trim() === '') {
    throw new InvalidSourceData('id', 'Expected a caller-supplied snapshot ID');
  }
  const { requestHour } = context;
  const { past_hours, forecast_hours } = source.parameters;
  const historyStart = requestHour - past_hours * hour;
  const forecastEndExclusive = requestHour + forecast_hours * hour;
  if (!Number.isSafeInteger(requestHour) || requestHour % hour !== 0 ||
      !Number.isSafeInteger(historyStart) || !Number.isSafeInteger(forecastEndExclusive)) {
    throw new InvalidSourceData('requestHour', 'Expected an hour-aligned UTC Unix timestamp');
  }

  const response = object(input, 'response');
  const returnedCoordinates = {
    latitude: numberInRange(response.latitude, 'latitude', -90, 90),
    longitude: numberInRange(response.longitude, 'longitude', -180, 180),
  };
  if (response.utc_offset_seconds !== 0) {
    throw new InvalidSourceData('utc_offset_seconds', 'Expected a zero UTC offset');
  }
  const hourly = object(response.hourly, 'hourly');
  const units = object(response.hourly_units, 'hourly_units');
  if (units.time !== source.parameters.timeformat) {
    throw new InvalidSourceData('hourly_units.time', 'Expected unixtime');
  }
  let previous = -Infinity;
  let historyCount = 0;
  const validAt = Array.from(array(hourly.time, 'hourly.time'), (value, index) => {
    const path = `hourly.time[${index}]`;
    const timestamp = numberInRange(value, path, historyStart, forecastEndExclusive - hour);
    if (!Number.isSafeInteger(timestamp) || timestamp % hour !== 0 || timestamp <= previous) {
      throw new InvalidSourceData(path, 'Expected strictly increasing, hour-aligned UTC Unix seconds');
    }
    previous = timestamp;
    if (timestamp < requestHour) historyCount++;
    return timestamp;
  });
  const series = source.variables.map((variable) =>
    readSeries(variable, hourly, units, validAt.length, historyCount, past_hours, forecast_hours));

  const evidence = context.evidence;
  return {
    kind: source.kind,
    id: context.id,
    schemaVersion: snapshotSchemaVersion,
    configuration: { id: point.id, version: point.version },
    beaches: point.beaches.map((beach) => ({ id: beach.id, coordinates: { ...beach.coordinates } })),
    provider: source.provider,
    endpoint: source.endpoint,
    request: {
      ...source.parameters,
      coordinates: { ...point.coordinates },
      hourly: source.variables.map(({ name }): V['name'] => name),
    },
    returnedCoordinates,
    fetchedAt: context.fetchedAt,
    window: { historyStart, requestHour, forecastEndExclusive },
    provenance: {
      actualModel: readEvidence(evidence?.actualModel, 'evidence.actualModel',
        (value) => typeof value === 'string' && value.trim() !== ''),
      sourceRunAt: readEvidence(evidence?.sourceRunAt, 'evidence.sourceRunAt', Number.isSafeInteger, true),
      reportedModelInitializationAt: readEvidence(evidence?.reportedModelInitializationAt,
        'evidence.reportedModelInitializationAt', Number.isSafeInteger),
      publishedAt: readEvidence(evidence?.publishedAt, 'evidence.publishedAt', Number.isSafeInteger),
      availableAt: readEvidence(evidence?.availableAt, 'evidence.availableAt', Number.isSafeInteger),
      historySemantics: 'recent-model-derived',
    },
    hourly: { validAt, series },
  } as const;
}

export function normalizeSnapshot(
  kind: 'weather', beachId: SamplingPoint['beaches'][number]['id'], input: unknown, context: SnapshotContext,
): ValidationResult<WeatherSnapshot>;
export function normalizeSnapshot(
  kind: 'marine', beachId: SamplingPoint['beaches'][number]['id'], input: unknown, context: SnapshotContext,
): ValidationResult<MarineSnapshot>;
export function normalizeSnapshot(
  kind: Source['kind'], beachId: SamplingPoint['beaches'][number]['id'], input: unknown, context: SnapshotContext,
): ValidationResult<SourceSnapshot> {
  try {
    const snapshot = kind === 'weather'
      ? normalize(input, context, weatherSource, beachId)
      : normalize(input, context, marineSource, beachId);
    return { ok: true, snapshot };
  } catch (error) {
    if (!(error instanceof InvalidSourceData)) throw error;
    return { ok: false, error: { path: error.path, message: error.message } };
  }
}
