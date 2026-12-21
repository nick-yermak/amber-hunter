CREATE TABLE ingestion_slot_fences (
  slot INTEGER PRIMARY KEY CHECK (slot >= 0 AND slot % 10800000 = 0),
  generation INTEGER NOT NULL CHECK (generation > 0)
) STRICT;
