CREATE TABLE ingestion_runs (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('weather', 'marine')),
  configuration_id TEXT NOT NULL CHECK (length(configuration_id) > 0),
  configuration_version INTEGER NOT NULL CHECK (configuration_version > 0),
  scheduled_at_ms INTEGER NOT NULL CHECK (scheduled_at_ms >= 0 AND scheduled_at_ms % 10800000 = 0),
  start_before_ms INTEGER NOT NULL CHECK (start_before_ms > scheduled_at_ms),
  state TEXT NOT NULL CHECK (state IN ('PENDING','RUNNING','COMPLETED','FAILED','ABANDONED')),
  owner_token TEXT,
  claimed_at_ms INTEGER,
  expires_at_ms INTEGER,
  finished_at_ms INTEGER,
  attempts INTEGER CHECK (attempts BETWEEN 0 AND 2),
  http_status INTEGER CHECK (http_status BETWEEN 0 AND 599),
  outcome TEXT CHECK (outcome IN (
    'eligible', 'coverage_partial', 'coverage_unavailable', 'coordinate_changed', 'model_changed',
    'disabled', 'timeout', 'network', 'http', 'redirect', 'rate_limited', 'oversized',
    'invalid_json', 'invalid_schema', 'ambiguous_hour', 'execution_budget', 'start_expired', 'owner_expired'
  )),
  eligibility_version INTEGER CHECK (eligibility_version = 1),
  snapshot_id TEXT UNIQUE REFERENCES source_snapshots(id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  finalization_token TEXT,
  UNIQUE (configuration_id, configuration_version, scheduled_at_ms),
  UNIQUE (configuration_id, configuration_version, snapshot_id),
  CHECK ((owner_token IS NULL AND claimed_at_ms IS NULL AND expires_at_ms IS NULL)
    OR (owner_token IS NOT NULL AND length(owner_token) > 0
      AND claimed_at_ms IS NOT NULL AND expires_at_ms IS NOT NULL AND claimed_at_ms >= scheduled_at_ms
      AND claimed_at_ms < start_before_ms AND expires_at_ms > claimed_at_ms)),
  CHECK (state <> 'PENDING' OR owner_token IS NULL),
  CHECK (state NOT IN ('RUNNING','COMPLETED','FAILED') OR owner_token IS NOT NULL),
  CHECK (
    (state IN ('PENDING','RUNNING') AND finished_at_ms IS NULL AND attempts IS NULL AND outcome IS NULL)
    OR (state = 'ABANDONED' AND finished_at_ms IS NOT NULL AND outcome IS NOT NULL AND outcome IN ('start_expired','owner_expired') AND attempts IS NULL)
    OR (state IN ('COMPLETED','FAILED') AND finished_at_ms IS NOT NULL AND attempts IS NOT NULL AND outcome IS NOT NULL)
  ),
  CHECK (state <> 'COMPLETED' OR outcome IN ('eligible','coverage_partial','coverage_unavailable','coordinate_changed','model_changed')),
  CHECK (state <> 'FAILED' OR outcome IN ('disabled','timeout','network','http','redirect','rate_limited',
    'oversized','invalid_json','invalid_schema','ambiguous_hour','execution_budget')),
  CHECK ((state = 'COMPLETED' AND snapshot_id IS NOT NULL AND eligibility_version IS NOT NULL)
    OR (state <> 'COMPLETED' AND snapshot_id IS NULL AND eligibility_version IS NULL)),
  CHECK ((state IN ('COMPLETED','FAILED') AND finalization_token IS NOT NULL)
    OR (state NOT IN ('COMPLETED','FAILED') AND finalization_token IS NULL))
) STRICT;

CREATE INDEX ingestion_runs_pending ON ingestion_runs(start_before_ms, id) WHERE state = 'PENDING';
CREATE INDEX ingestion_runs_running ON ingestion_runs(expires_at_ms, id) WHERE state = 'RUNNING';
CREATE INDEX ingestion_runs_retention ON ingestion_runs(finished_at_ms, id) WHERE finished_at_ms IS NOT NULL;

CREATE TABLE last_eligible_snapshots (
  configuration_id TEXT NOT NULL,
  configuration_version INTEGER NOT NULL,
  snapshot_id TEXT NOT NULL UNIQUE REFERENCES source_snapshots(id) ON DELETE RESTRICT,
  scheduled_at_ms INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  model TEXT,
  model_origin TEXT,
  PRIMARY KEY (configuration_id, configuration_version),
  FOREIGN KEY (configuration_id, configuration_version, snapshot_id)
    REFERENCES ingestion_runs(configuration_id, configuration_version, snapshot_id) ON DELETE RESTRICT,
  CHECK ((model IS NULL) = (model_origin IS NULL))
) STRICT;
