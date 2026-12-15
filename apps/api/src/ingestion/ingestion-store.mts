import { encodeSnapshot, readSnapshot, snapshotColumns } from '../persistence/snapshot-store.mts';
import type { SnapshotRow } from '../persistence/snapshot-store.mts';
import { retrievalFreshness, targetCoverage } from './coverage.mts';
import type { TargetWindow } from './coverage.mts';
import { policy, runId } from './policy.mts';
import type { IngestionConfiguration } from './policy.mts';
import type { ProviderOutcome } from './provider.mts';

// Tests may bind their injected clock. Production evaluates the clock at the guarded write.
const databaseTime = "COALESCE(?1, CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER))";

export const expiredRunsSql = `
  SELECT id FROM (
    SELECT * FROM (SELECT id, start_before_ms AS deadline FROM ingestion_runs
      WHERE state = 'PENDING' AND start_before_ms <= ${databaseTime}
      ORDER BY start_before_ms, id LIMIT ?2)
    UNION ALL
    SELECT * FROM (SELECT id, expires_at_ms AS deadline FROM ingestion_runs
      WHERE state = 'RUNNING' AND expires_at_ms <= ${databaseTime}
      ORDER BY expires_at_ms, id LIMIT ?2)
  ) ORDER BY deadline, id LIMIT ?2
`;

const unprotected = `
  NOT EXISTS (SELECT 1 FROM snapshot_replay_protections WHERE snapshot_id = s.id)
  AND NOT EXISTS (SELECT 1 FROM last_eligible_snapshots WHERE snapshot_id = s.id)
`;

export const retainedSnapshotCandidatesSql = `
  SELECT s.id FROM source_snapshots AS s WHERE s.fetched_at < ?1 AND ${unprotected}
    AND NOT EXISTS (SELECT 1 FROM ingestion_runs AS r WHERE r.snapshot_id = s.id
      AND (r.finished_at_ms IS NULL OR r.finished_at_ms >= ?2))
  ORDER BY s.fetched_at, s.id LIMIT ?3
`;

export const pruneRunsSql = `
  DELETE FROM ingestion_runs WHERE id IN (
    SELECT id FROM ingestion_runs WHERE finished_at_ms < ?2
      AND (snapshot_id IS NULL OR snapshot_id IN (${retainedSnapshotCandidatesSql}))
    ORDER BY finished_at_ms, id LIMIT ?3
  )
`;

export const pruneSnapshotsSql = `
  DELETE FROM source_snapshots WHERE id IN (
    SELECT s.id FROM source_snapshots AS s WHERE s.fetched_at < ?1 AND ${unprotected}
      AND NOT EXISTS (SELECT 1 FROM ingestion_runs WHERE snapshot_id = s.id)
    ORDER BY s.fetched_at, s.id LIMIT ?3
  )
`;

const eligibleReferenceSql = (predicate: string) => `
  INSERT INTO last_eligible_snapshots
    (configuration_id, configuration_version, snapshot_id, scheduled_at_ms, fetched_at, latitude, longitude, model, model_origin)
  SELECT configuration_id, configuration_version, snapshot_id, scheduled_at_ms, ?1, ?2, ?3, ?4, ?5
  FROM ingestion_runs WHERE id = ?6 AND finalization_token = ?7 AND outcome = 'eligible' ${predicate}
  ON CONFLICT(configuration_id, configuration_version) DO UPDATE SET
    snapshot_id = excluded.snapshot_id, scheduled_at_ms = excluded.scheduled_at_ms, fetched_at = excluded.fetched_at,
    model = COALESCE(last_eligible_snapshots.model, excluded.model),
    model_origin = COALESCE(last_eligible_snapshots.model_origin, excluded.model_origin)
  WHERE (excluded.scheduled_at_ms, excluded.fetched_at) >
        (last_eligible_snapshots.scheduled_at_ms, last_eligible_snapshots.fetched_at)
    OR ((excluded.scheduled_at_ms, excluded.fetched_at) =
        (last_eligible_snapshots.scheduled_at_ms, last_eligible_snapshots.fetched_at)
      AND excluded.snapshot_id < last_eligible_snapshots.snapshot_id)
`;

export interface Claim {
  readonly id: string;
  readonly token: string;
  readonly expiresAt: number;
}

export type Finalization = 'committed' | 'rejected' | 'uncertain';
type AttemptedWrite = 'committed' | 'rejected';

interface SavedResult {
  state: string;
  owner_token: string | null;
  expires_at_ms: number | null;
  attempts: number | null;
  http_status: number | null;
  outcome: string | null;
  snapshot_id: string | null;
  payload: string | null;
}

export interface IngestionFence {
  readonly slot: number;
  readonly generation: number;
}

export interface IngestionProgress {
  readonly id: string;
  readonly state: string;
  readonly owner_token: string | null;
  readonly expires_at_ms: number | null;
}

export function createIngestionStore(
  db: D1Database,
  timeOverride: (() => number) | null = null,
  fence?: IngestionFence,
) {
  const predicate = fence ?
    'AND EXISTS (SELECT 1 FROM ingestion_slot_fences WHERE slot = ? AND generation = ?)' : '';
  const authority = fence ? [fence.slot, fence.generation] : [];

  function timestamp() {
    return timeOverride?.() ?? null;
  }

  return {
    initialize(configs: readonly IngestionConfiguration[], slot: number) {
      return db.batch(configs.map((config) => db.prepare(`
        INSERT INTO ingestion_runs
          (id, source_kind, configuration_id, configuration_version, scheduled_at_ms, start_before_ms, state)
        SELECT ?2, ?3, ?4, ?5, ?6, ?7, 'PENDING'
        WHERE ${databaseTime} >= ?6 AND ${databaseTime} < ?7 ${predicate}
        ON CONFLICT(configuration_id, configuration_version, scheduled_at_ms) DO NOTHING
      `).bind(timestamp(), runId(config, slot), config.source.kind, config.point.id, config.point.version,
        slot, slot + policy.startWindowMs, ...authority)));
    },

    async claim(id: string, token: string): Promise<Claim | null> {
      const row = await db.prepare(`
        UPDATE ingestion_runs SET state = 'RUNNING', owner_token = ?3,
          claimed_at_ms = ${databaseTime}, expires_at_ms = ${databaseTime} + ?4
        WHERE id = ?2 AND state = 'PENDING' AND scheduled_at_ms <= ${databaseTime}
          AND ${databaseTime} < start_before_ms ${predicate}
        RETURNING expires_at_ms
      `).bind(timestamp(), id, token, policy.claimLifetimeMs, ...authority).first<{ expires_at_ms: number }>();
      return row === null ? null : { id, token, expiresAt: row.expires_at_ms };
    },

    async confirmClaim(id: string, token: string): Promise<Claim | null> {
      const row = await db.prepare(`
        SELECT expires_at_ms FROM ingestion_runs WHERE id = ?2 AND state = 'RUNNING'
          AND owner_token = ?3 AND expires_at_ms > ${databaseTime} ${predicate}
      `).bind(timestamp(), id, token, ...authority).first<{ expires_at_ms: number }>();
      return row === null ? null : { id, token, expiresAt: row.expires_at_ms };
    },

    async progress(configs: readonly IngestionConfiguration[], slot: number) {
      const ids = configs.map(config => runId(config, slot));
      const rows = await db.prepare(`
        SELECT id, state, owner_token, expires_at_ms
        FROM ingestion_runs WHERE scheduled_at_ms = ? AND id IN (${ids.map(() => '?').join(', ')}) ${predicate}
      `).bind(slot, ...ids, ...authority).all<IngestionProgress>();
      if (!rows.success) throw new Error('D1 did not confirm reconciliation');
      return rows.results;
    },

    expire() {
      return db.prepare(`
        UPDATE ingestion_runs SET state = 'ABANDONED', finished_at_ms = ${databaseTime},
          outcome = CASE WHEN state = 'PENDING' THEN 'start_expired' ELSE 'owner_expired' END
        WHERE id IN (${expiredRunsSql}) ${predicate}
      `).bind(timestamp(), policy.maintenanceLimit, ...authority).run();
    },

    prepareFinalization(claim: Claim, config: IngestionConfiguration, outcome: ProviderOutcome) {
      const { result, attempts } = outcome;
      const snapshot = result.ok ? encodeSnapshot(result.snapshot) : null;
      const snapshotId = snapshot?.payload.id ?? null;
      if (snapshot && (snapshotId !== `snapshot:${claim.id}` || snapshot.payload.kind !== config.source.kind ||
          snapshot.payload.configuration.id !== config.point.id || snapshot.payload.configuration.version !== config.point.version)) {
        throw new Error('Finalization snapshot identity does not match the claim');
      }
      const coordinates = snapshot?.payload.returnedCoordinates;
      const latitude = coordinates?.latitude ?? null;
      const longitude = coordinates?.longitude ?? null;
      const model = snapshot?.payload.provenance.actualModel;
      const coverage = snapshot ? targetCoverage(snapshot.payload, snapshot.payload.window) : null;
      const reason = !result.ok ? result.code : coverage === 'complete' ? 'eligible' : `coverage_${coverage}`;
      const expectedState = snapshot ? 'COMPLETED' : 'FAILED';
      return {
        async write(submission: 0 | 1): Promise<AttemptedWrite> {
          const marker = `${claim.token}:${submission}`;
          const transition = db.prepare(`
            UPDATE ingestion_runs SET state = ?5, finished_at_ms = ${databaseTime}, attempts = ?6,
              http_status = ?7, eligibility_version = ?8, snapshot_id = ?9, finalization_token = ?4,
              outcome = CASE WHEN ?10 = 'eligible' THEN COALESCE((
                SELECT CASE
                  WHEN latitude <> ?11 OR longitude <> ?12 THEN 'coordinate_changed'
                  WHEN model_origin = ?14 AND model <> ?13 THEN 'model_changed'
                  ELSE 'eligible'
                END FROM last_eligible_snapshots WHERE configuration_id = ingestion_runs.configuration_id
                  AND configuration_version = ingestion_runs.configuration_version
              ), 'eligible') ELSE ?10 END
            WHERE id = ?2 AND state = 'RUNNING' AND owner_token = ?3 AND expires_at_ms > ${databaseTime}
              AND source_kind = ?15 AND configuration_id = ?16 AND configuration_version = ?17 ${predicate}
          `).bind(timestamp(), claim.id, claim.token, marker, expectedState, attempts,
            result.status, snapshot ? policy.version : null, snapshotId, reason, latitude, longitude,
            model?.value ?? null, model?.origin ?? null, config.source.kind, config.point.id, config.point.version, ...authority);
          const statements = [transition];
          if (snapshot) {
            statements.push(db.prepare(`
              INSERT INTO source_snapshots (${snapshotColumns})
              SELECT ?, ?, ?, ?, ?, ?, ?, ? FROM ingestion_runs WHERE id = ? AND finalization_token = ? ${predicate}
            `).bind(...snapshot.values, claim.id, marker, ...authority));
            statements.push(db.prepare(eligibleReferenceSql(predicate)).bind(snapshot.payload.fetchedAt, latitude, longitude,
              model?.value ?? null, model?.origin ?? null, claim.id, marker, ...authority));
            // An eligible older slot can establish model evidence without advancing the selected snapshot.
            if (model?.value != null) {
              statements.push(db.prepare(`
                UPDATE last_eligible_snapshots SET model = ?, model_origin = ?
                WHERE configuration_id = ? AND configuration_version = ? AND model IS NULL
                  AND EXISTS (SELECT 1 FROM ingestion_runs WHERE id = ? AND finalization_token = ?
                    AND outcome = 'eligible') ${predicate}
              `).bind(model.value, model.origin, config.point.id, config.point.version, claim.id, marker, ...authority));
            }
          }
          const [changed] = await db.batch(statements);
          if (!changed?.success) throw new Error('D1 did not confirm finalization');
          return changed.meta.changes === 1 ? 'committed' : 'rejected';
        },

        async read(): Promise<Finalization | 'still_owned'> {
          const row = await db.prepare(`
            SELECT state, owner_token, expires_at_ms, attempts, http_status, outcome, snapshot_id, payload
            FROM ingestion_runs LEFT JOIN source_snapshots ON source_snapshots.id = ingestion_runs.snapshot_id
            WHERE ingestion_runs.id = ? ${predicate}
          `).bind(claim.id, ...authority).first<SavedResult>();
          if (!row || row.owner_token !== claim.token || row.state === 'ABANDONED') return 'rejected';
          if (row.state === 'RUNNING') return 'still_owned';
          const compatibleReason = row.outcome === reason ||
            (reason === 'eligible' && ['coordinate_changed', 'model_changed'].includes(row.outcome ?? ''));
          return row.state === expectedState && row.attempts === attempts && row.http_status === result.status &&
            row.snapshot_id === snapshotId && row.payload === (snapshot?.values[7] ?? null) && compatibleReason
            ? 'committed' : 'uncertain';
        },
      };
    },

    async lastEligible(config: IngestionConfiguration, at: number, target: TargetWindow) {
      const reference = await db.prepare(`
        SELECT s.*, e.snapshot_id AS reference_id, e.fetched_at AS reference_fetched_at,
          r.scheduled_at_ms = e.scheduled_at_ms AND r.outcome = 'eligible' AS valid_run
        FROM last_eligible_snapshots AS e
        LEFT JOIN ingestion_runs AS r ON r.snapshot_id = e.snapshot_id
        LEFT JOIN source_snapshots AS s ON s.id = e.snapshot_id
        WHERE e.configuration_id = ? AND e.configuration_version = ?
      `).bind(config.point.id, config.point.version)
        .first<SnapshotRow & { reference_id: string; reference_fetched_at: number; valid_run: 0 | 1 | null }>();
      if (!reference) return { snapshot: null, freshness: retrievalFreshness(null, at), coverage: null };
      if (reference.valid_run !== 1 || reference.id !== reference.reference_id ||
          reference.source_kind !== config.source.kind || reference.configuration_id !== config.point.id ||
          reference.configuration_version !== config.point.version || reference.fetched_at !== reference.reference_fetched_at) {
        throw new Error('Inconsistent eligible snapshot reference');
      }
      const snapshot = readSnapshot(reference);
      return { snapshot, freshness: retrievalFreshness(snapshot.fetchedAt, at), coverage: targetCoverage(snapshot, target) };
    },

    prune(now: number) {
      const cutoffMs = now - policy.retentionSeconds * 1_000;
      const cutoffSeconds = Math.ceil(cutoffMs / 1_000);
      return db.batch([
        db.prepare(`${pruneRunsSql} ${predicate}`).bind(cutoffSeconds, cutoffMs, policy.maintenanceLimit, ...authority),
        db.prepare(`${pruneSnapshotsSql} ${predicate}`).bind(cutoffSeconds, cutoffMs, policy.maintenanceLimit, ...authority),
      ]);
    },
  };
}
