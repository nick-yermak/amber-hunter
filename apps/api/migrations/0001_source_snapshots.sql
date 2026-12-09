CREATE TABLE source_snapshots (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('weather', 'marine')),
  configuration_id TEXT NOT NULL CHECK (length(trim(configuration_id)) > 0),
  configuration_version INTEGER NOT NULL CHECK (configuration_version > 0),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  fetched_at INTEGER NOT NULL,
  request_hour INTEGER NOT NULL CHECK (request_hour % 3600 = 0),
  payload TEXT NOT NULL CHECK (
    json_valid(payload) AND json_type(payload) IS 'object'
    AND json_type(payload, '$.id') IS 'text'
    AND json_extract(payload, '$.id') IS id
    AND json_type(payload, '$.kind') IS 'text'
    AND json_extract(payload, '$.kind') IS source_kind
    AND json_type(payload, '$.configuration.id') IS 'text'
    AND json_extract(payload, '$.configuration.id') IS configuration_id
    AND json_type(payload, '$.configuration.version') IS 'integer'
    AND json_extract(payload, '$.configuration.version') IS configuration_version
    AND json_type(payload, '$.schemaVersion') IS 'integer'
    AND json_extract(payload, '$.schemaVersion') IS schema_version
    AND json_type(payload, '$.fetchedAt') IS 'integer'
    AND json_extract(payload, '$.fetchedAt') IS fetched_at
    AND json_type(payload, '$.window.requestHour') IS 'integer'
    AND json_extract(payload, '$.window.requestHour') IS request_hour
  )
) STRICT;

CREATE INDEX source_snapshots_configuration_time
  ON source_snapshots (source_kind, configuration_id, configuration_version, fetched_at DESC, id ASC);

CREATE INDEX source_snapshots_retention_time
  ON source_snapshots (fetched_at ASC, id ASC);

CREATE TRIGGER source_snapshots_reject_duplicate
  BEFORE INSERT ON source_snapshots
  WHEN EXISTS (SELECT 1 FROM source_snapshots WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'Source snapshot ID already exists');
END;

CREATE TRIGGER source_snapshots_reject_update
  BEFORE UPDATE ON source_snapshots
BEGIN
  SELECT RAISE(ABORT, 'Source snapshots are immutable');
END;

CREATE TABLE snapshot_replay_protections (
  snapshot_id TEXT PRIMARY KEY NOT NULL
    REFERENCES source_snapshots (id) ON DELETE RESTRICT
) STRICT;
