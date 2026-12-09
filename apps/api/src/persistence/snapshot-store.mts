import type { SourceSnapshot } from '../source-data/contracts.mts';
import { validateSnapshotPayload } from './snapshot-payload.mts';

export interface SnapshotRow {
  id: string;
  source_kind: string;
  configuration_id: string;
  configuration_version: number;
  schema_version: number;
  fetched_at: number;
  request_hour: number;
  payload: string;
}

export interface LatestSnapshotsQuery {
  readonly kind: SourceSnapshot['kind'];
  readonly configurationId: string;
  readonly configurationVersion: number;
  readonly fetchedAtOrBefore: number;
  readonly limit: number;
}

export interface RetentionCandidate {
  readonly id: string;
  readonly fetchedAt: number;
}

export const snapshotColumns = 'id, source_kind, configuration_id, configuration_version, schema_version, fetched_at, request_hour, payload';
const columns = snapshotColumns;

export const latestSnapshotsSql = `
  SELECT ${columns} FROM source_snapshots
  WHERE source_kind = ? AND configuration_id = ? AND configuration_version = ? AND fetched_at <= ?
  ORDER BY fetched_at DESC, id ASC
  LIMIT ?
`;

export const retentionCandidatesSql = `
  SELECT id, fetched_at AS fetchedAt FROM source_snapshots AS snapshot
  WHERE fetched_at < ? AND NOT EXISTS (
    SELECT 1 FROM snapshot_replay_protections WHERE snapshot_id = snapshot.id
  )
  ORDER BY fetched_at ASC, id ASC
  LIMIT ?
`;

function validateBounds(cutoff: number, limit: number): void {
  if (!Number.isSafeInteger(cutoff)) throw new RangeError('Cutoff must be UTC Unix seconds');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('Snapshot query limit must be an integer from 1 to 100');
  }
}

function parseSnapshotPayload(json: string): SourceSnapshot {
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    throw new Error('Invalid snapshot JSON');
  }
  validateSnapshotPayload(payload);
  return payload;
}

function preserveSnapshotNumber(_key: string, value: unknown): unknown {
  if (typeof value !== 'number') return value;
  if (!Number.isFinite(value)) throw new Error('Invalid snapshot payload: non-finite number');
  if (!Object.is(value, -0)) return value;
  // Standard stringify emits 0 for -0. Preserve the signed zero as a JSON number.
  if (!('rawJSON' in JSON) || typeof JSON.rawJSON !== 'function') {
    throw new Error('Snapshot serialization requires JSON.rawJSON for negative zero');
  }
  return JSON.rawJSON('-0');
}

export function encodeSnapshot(snapshot: SourceSnapshot) {
  const json = JSON.stringify(snapshot, preserveSnapshotNumber);
  const payload = parseSnapshotPayload(json);
  return { payload, values: [
    payload.id, payload.kind, payload.configuration.id, payload.configuration.version,
    payload.schemaVersion, payload.fetchedAt, payload.window.requestHour, json,
  ] as const };
}

export function readSnapshot(row: SnapshotRow): SourceSnapshot {
  if (row.schema_version !== 1) throw new Error('Unsupported snapshot schema version');
  const payload = parseSnapshotPayload(row.payload);
  if (row.id !== payload.id || row.source_kind !== payload.kind ||
      row.configuration_id !== payload.configuration.id ||
      row.configuration_version !== payload.configuration.version ||
      row.schema_version !== payload.schemaVersion || row.fetched_at !== payload.fetchedAt ||
      row.request_hour !== payload.window.requestHour) {
    throw new Error('Snapshot payload does not match stored metadata');
  }
  return payload;
}

export function createSnapshotStore(db: D1Database) {
  return {
    async insert(snapshot: SourceSnapshot): Promise<void> {
      await db.prepare(`INSERT INTO source_snapshots (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(...encodeSnapshot(snapshot).values)
        .run();
    },

    async getById(id: string): Promise<SourceSnapshot | null> {
      const row = await db.prepare(`SELECT ${columns} FROM source_snapshots WHERE id = ?`)
        .bind(id).first<SnapshotRow>();
      return row === null ? null : readSnapshot(row);
    },

    async findLatest(query: LatestSnapshotsQuery): Promise<readonly SourceSnapshot[]> {
      validateBounds(query.fetchedAtOrBefore, query.limit);
      const { results } = await db.prepare(latestSnapshotsSql)
        .bind(query.kind, query.configurationId, query.configurationVersion, query.fetchedAtOrBefore, query.limit)
        .all<SnapshotRow>();
      return results.map(readSnapshot);
    },

    async findRetentionCandidates(fetchedAtBefore: number, limit: number): Promise<readonly RetentionCandidate[]> {
      validateBounds(fetchedAtBefore, limit);
      const { results } = await db.prepare(retentionCandidatesSql)
        .bind(fetchedAtBefore, limit).all<RetentionCandidate>();
      return results;
    },

    async protectForReplay(id: string): Promise<void> {
      await db.prepare('INSERT INTO snapshot_replay_protections (snapshot_id) VALUES (?)').bind(id).run();
    },
  };
}
