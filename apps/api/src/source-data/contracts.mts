import type { BeachReference, Coordinates, Source, Variable } from './config.mts';

export const snapshotSchemaVersion = 1;

export type SourceEvidence<Value> =
  | { readonly value: null; readonly origin: null; readonly verification: 'unknown' }
  | { readonly value: Value; readonly origin: string; readonly verification: 'reported' | 'verified' };

export interface SourceEvidenceFields {
  readonly actualModel: SourceEvidence<string>;
  readonly sourceRunAt: SourceEvidence<number>;
  readonly reportedModelInitializationAt: SourceEvidence<number>;
  readonly publishedAt: SourceEvidence<number>;
  readonly availableAt: SourceEvidence<number>;
}

export interface SourceProvenance extends SourceEvidenceFields {
  readonly historySemantics: 'recent-model-derived';
}

export interface SnapshotContext {
  readonly id: string;
  readonly schemaVersion: number;
  readonly fetchedAt: number;
  readonly requestHour: number;
  readonly evidence?: Partial<SourceEvidenceFields>;
}

export interface PeriodCoverage {
  readonly expected: number;
  readonly present: number;
  readonly nonNull: number;
  readonly status: 'complete' | 'partial' | 'unavailable';
}

export interface HourlySeries<V extends Variable> {
  readonly variable: V['name'];
  readonly unit: V['unit'];
  readonly values: readonly (number | null)[];
  readonly coverage: {
    readonly history: PeriodCoverage;
    readonly forecast: PeriodCoverage;
  };
}

interface Snapshot<S extends Source> {
  readonly kind: S['kind'];
  readonly id: string;
  readonly schemaVersion: typeof snapshotSchemaVersion;
  readonly configuration: { readonly id: string; readonly version: number };
  readonly beaches: readonly BeachReference[];
  readonly provider: S['provider'];
  readonly endpoint: S['endpoint'];
  readonly request: S['parameters'] & {
    readonly coordinates: Coordinates;
    readonly hourly: readonly S['variables'][number]['name'][];
  };
  readonly returnedCoordinates: Coordinates;
  readonly fetchedAt: number;
  readonly window: {
    readonly historyStart: number;
    readonly requestHour: number;
    readonly forecastEndExclusive: number;
  };
  readonly provenance: SourceProvenance;
  readonly hourly: {
    readonly validAt: readonly number[];
    readonly series: readonly HourlySeries<S['variables'][number]>[];
  };
}

export type WeatherSnapshot = Snapshot<Extract<Source, { kind: 'weather' }>>;
export type MarineSnapshot = Snapshot<Extract<Source, { kind: 'marine' }>>;
export type SourceSnapshot = WeatherSnapshot | MarineSnapshot;

export type ValidationResult<T> =
  | { readonly ok: true; readonly snapshot: T }
  | { readonly ok: false; readonly error: { readonly path: string; readonly message: string } };
