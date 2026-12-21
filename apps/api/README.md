# Local Worker and snapshot storage

FDF-2 ([Issue #57](https://github.com/nick-yermak/amber-hunter/issues/57)) adds a private Worker workspace and a local D1 snapshot store. The existing [FDF-1 contracts](../../docs/forecast/SOURCE_DATA_CONTRACTS.md) remain independently typechecked and tested.

## Development

Use Node.js 24.22.3 and pnpm 10.34.9. The API's direct development dependencies are Wrangler 4.172.1 and TypeScript 6.0.3. Wrangler provides the local runtime and bindings. The tests use Node's test runner.

From the repository root:

```sh
corepack pnpm install --frozen-lockfile
cd apps/api
export WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false
corepack pnpm db:migrate
corepack pnpm dev
```

The development server binds to `127.0.0.1:8787`. `GET /health` returns `{"status":"ok"}`, and `HEAD /health` returns the headers with no body. Other methods on that route receive 405, and unknown routes receive 404. The endpoint reports Worker availability independently of the database.

`wrangler.jsonc` declares a local `DB` binding with an all-zero placeholder ID and explicit `remote: false`. Migration and development commands explicitly select local storage, which defaults to `.wrangler/state`. The compatibility date is fixed at 2026-12-07. The repository has no preview or production configuration for this Worker. The committed `OPEN_METEO_LIVE` setting disables provider calls. Scheduled tests inject a fake transport and clock.

Place subsequent migration files in `migrations/` with increasing numbers. Wrangler records each applied migration. Keep applied migrations intact and add another migration for schema changes. The integration suite applies the migration to an isolated temporary database, writes fixtures, and verifies that a second application preserves the fixtures.

## Persistence contract

`createSnapshotStore(db)` accepts the D1 binding. Its operations are:

| Operation | Contract |
| --- | --- |
| `insert(snapshot)` | Validates and inserts one complete normalized v1 Weather or Marine snapshot. A duplicate ID raises an error and preserves the existing row. |
| `getById(id)` | Returns the stored snapshot or `null`. |
| `findLatest(query)` | Matches source kind, configuration ID and version with `fetched_at <= fetchedAtOrBefore`. Returns newest first with ties ordered by ID ascending. |
| `findRetentionCandidates(fetchedAtBefore, limit)` | Returns only ID and retrieval time for unprotected rows with `fetched_at < fetchedAtBefore`. Returns oldest first with ties ordered by ID ascending. |
| `protectForReplay(id)` | Adds a protection for an existing snapshot. The restrictive foreign key prevents its deletion while the protection exists. |

Both list operations accept 1–100 results and return an empty array when there is no match. Cutoffs are integer UTC Unix seconds. Latest stored data carries no freshness, eligibility or publication decision. The retention result limit bounds the number of candidates returned. The index may visit more rows when skipping protected records.

A row contains the snapshot ID, source kind, configuration ID and version, schema version, retrieval time, request-hour anchor and full JSON. The store serializes once, validates the parsed JSON and takes the indexed metadata from that same validated payload. Signed zero is preserved as the JSON number `-0`. SQLite checks valid JSON and indexed metadata consistency. Reads validate the v1 envelope, original request, coordinates, units, series, timestamps, coverage and provenance, and compare the payload with the row metadata. The persisted v1 variable definitions are independent of the active sampling configuration. Historical reads preserve the stored configuration, request and variable order. Weather and Marine writes are separate operations, including when coordinates match. An UPDATE trigger enforces immutability and an INSERT trigger rejects reuse of an existing ID.

The approved operational retention window is 30 days. A future caller computing the cutoff as evaluation time minus 30 days gets candidates strictly older than the cutoff. The snapshot exactly at the cutoff remains outside that result. Replay protection excludes snapshots regardless of age. FDF-2 supplied the read-only selection and protection API. FDF-3 adds separate scheduled enforcement. Archival remains out of scope. Hosted D1 behavior, provider acceptance and deployed CPU/quota validation are FDF-4 evidence.

## Verification

Run the following inside `apps/api` with telemetry and Cloudflare metadata fetching disabled as above:

```sh
corepack pnpm exec wrangler --version
corepack pnpm exec tsc --version
corepack pnpm types:generate  # after changing Wrangler configuration
corepack pnpm types:check
corepack pnpm typecheck
corepack pnpm build           # dry-run, local bundle only
corepack pnpm test            # offline ingestion, local D1, and query-plan evidence
corepack pnpm test:smoke      # separate local Worker process and HTTP checks
```

`worker-configuration.d.ts` is the unmodified Wrangler output. Its Git whitespace attribute accounts for trailing spaces emitted by the generator. The strict Worker typecheck uses bundler module resolution, and the standalone FDF-1 typecheck keeps its original configuration.

From the root, run `corepack pnpm source-data:typecheck`, `corepack pnpm source-data:test`, `corepack pnpm web:build`, `corepack pnpm web:test`, and `git diff --check`. The required **Workspace install** job runs the existing checks along with the Worker and local D1 checks.

### Local fixture measurement

On Node.js 24.22.3 with Wrangler 4.172.1, the integration suite observed **6,419 UTF-8 bytes** for Weather JSON, **6,594 bytes** for Marine JSON and **106,496 database bytes** (`size_after`) with eight snapshots, one replay protection and the migration ledger. These are synthetic data and local emulation measurements.

| Representative operation | D1 rows read | D1 rows written |
| --- | ---: | ---: |
| Insert one snapshot | 0 | 4 |
| Latest lookup, two results | 2 | 0 |
| Retention lookup, two results | 4 | 0 |

`EXPLAIN QUERY PLAN` used an indexed range search on `source_snapshots_configuration_time` for latest retrieval and a covering indexed range search on `source_snapshots_retention_time` for retention. Retention checked protection through the replay table's primary-key index. Neither plan used a full-table scan or a temporary sort.

At eight cycles per day, with one snapshot per source and beach per cycle, a 30-day payload-only projection is:

| Beaches | Snapshots | JSON bytes | MiB |
| --- | ---: | ---: | ---: |
| 3 | 1,440 | 9,369,360 | 8.94 |
| 10 | 4,800 | 31,231,200 | 29.78 |

The projection excludes metadata, page allocation, indexes, logs and retained replay evidence. Actual provider values can change payload sizes. Local database result metadata does not establish hosted quota consumption or Free-tier viability.

## Scheduled ingestion

[FDF-3 (#59)](https://github.com/nick-yermak/amber-hunter/issues/59) runs `0 */3 * * *` in UTC. The six versioned configurations run sequentially, alternating Weather Best Match (land) with provisional Marine ECMWF WAM (sea). No public HTTP route starts ingestion. Local scheduled events with the committed provider-disabled setting record a bounded failure and create no successful snapshots. Routine local and CI tests use a fake transport, injected time and isolated D1.

| Operational policy v1 | Value |
| --- | --- |
| Interval and configurations | 3 hours, 6 configurations |
| Latest claim / running expiry | Slot + 15 min exclusive / claim + 5 min exclusive |
| Provider attempt / body / attempts | 10 s including body / 256 KiB / at most 2 |
| Default / maximum retry delay | 1 s / 5 s |
| Invocation / application D1 budget | 180 s soft deadline / 40 calls |
| Retention / maintenance | 30 days / at most 100 abandoned runs, 100 logs and 100 snapshots per invocation |

Each configuration ID, version and slot identifies one run and one possible immutable snapshot. The database atomically moves a valid `PENDING` run to `RUNNING` and issues ownership to the claimant. Duplicate delivery can pick up pending work during the start window. Expiry produces `ABANDONED` with unknown attempts. Later slots proceed independently. There is no takeover or backfill.

Provider failures use bounded codes for disabled access, timeout, network, HTTP/redirect, rate limiting, oversized body, invalid JSON/schema, ambiguous UTC request hour and execution budget. Retry-After controls retry timing. A rate-limited endpoint is suppressed for its remaining wait when the invocation cannot retry in budget. Weather and Marine have separate endpoints and outcomes. Scheduled slot and claim times use millisecond UTC epochs, while snapshots carry request-hour and retrieval epochs in seconds. Model provenance remains unknown when the response lacks comparable evidence.

The finalization batch checks the owner and database clock before recording a terminal run. The same transaction inserts the validated snapshot and conditionally updates its eligible reference. The deferred foreign key requires the snapshot to exist at commit. A rejected guard gates later statements through a submission token. After a lost response, the handler reads the terminal row and exact serialized payload and may retry the same prepared outcome once. An unresolved write is reported as uncertain. An application soft deadline cannot cancel an already submitted D1 write. [D1 transaction behavior](https://developers.cloudflare.com/d1/worker-api/d1-database/) · [D1 write reconciliation guidance](https://developers.cloudflare.com/d1/best-practices/retry-queries/)

Eligibility v1 requires all three variables across the original 72-hour history and 168-hour forecast. Valid partial or unavailable snapshots remain immutable and are kept for diagnostics. A provisional baseline records the first accepted returned coordinates per configuration/version. A coordinate change or a conflicting comparable model identity (same evidence origin) prevents promotion. Unknown model evidence leaves any existing baseline intact. A selected reference ranks by scheduled slot descending, retrieval time descending and snapshot ID ascending. Reads report absence, retrieval freshness (recent under 6 h, stale 6 to under 12 h, expired at 12 h, or future) and exact-window coverage separately. Coverage respects the original history/forecast boundary and checks required timestamps and non-null values without stitching or interpolation. These diagnostics do not establish actionability.

Migration `0002_operational_ingestion.sql` leaves migration 0001 intact. At the exclusive cutoff, cleanup can remove terminal logs and unprotected snapshots in bounded batches. Replay markers and eligible references preserve the snapshot and associated log. Cleanup rechecks both protections in the transaction. A later protection request fails explicitly if deletion committed first. Cleanup errors leave previously committed ingestion outcomes intact. Protected rows can increase index visits.

### Local ingestion capacity evidence

Run `corepack pnpm test` from `apps/api` to repeat the offline evidence. In the six-job synthetic run, the smallest per-source fixtures were 6,433 bytes for Weather and 6,626 bytes for Marine. The smallest measured log row encoded as JSON was 271 bytes. Local D1 reported 147,456 database bytes after the six snapshots, logs and references were stored. The 26 batched statements reported 72 rows read and 102 rows written. This row sample excludes six claim statements and the expiry statement. The scheduled path makes 15 application D1 calls on a normal six-job invocation, including expiry and pruning. It submits 33 SQL statements in that case, 26 through batch calls. One lost write response adds one read. One retry after a confirmed incomplete write adds two calls. The worst application bound reserves six calls per job (claim plus readback, two finalization writes plus two reads) and three for initialization and maintenance, for 39 of 40 allowed. Platform retries, hosted CPU, query/row quotas and wall time are separate from application call accounting.

The 30-day projection uses one run and one snapshot per source and beach every three hours, using the representative fixture sizes above. The bytes are an encoded-data estimate. SQLite indexes, page overhead, reference rows, and retained replay evidence are extra.

| Beaches | Snapshots / logs | Snapshot bytes | Log bytes | Combined MiB |
| --- | ---: | ---: | ---: | ---: |
| 3 | 1,440 / 1,440 | 9,402,480 | 390,240 | 9.34 |
| 10 | 4,800 / 4,800 | 31,341,600 | 1,300,800 | 31.13 |

The expiry query used range searches on `ingestion_runs_pending` and `ingestion_runs_running`, then sorted the bounded results. Snapshot retention used `source_snapshots_retention_time` with indexed lookups for replay protection, eligible references, and associated logs. Local tests removed a backlog in batches of 100 then 7 snapshots, and closed or removed expired-run backlogs in batches of 100 then 8.

FDF-4 must verify returned-coordinate geography and marine mask suitability, multiple distinct model updates, real coverage and provider failure behavior, applicable terms and attribution, hosted CPU, D1 quotas and storage. Three-beach figures use the pilot configurations and ten-beach figures extrapolate the same per-beach pattern. Neither substitutes for deployed acceptance.


## FDF-4 isolated acceptance

[Phase A of Issue #61](https://github.com/nick-yermak/amber-hunter/issues/61) provides a separate [acceptance configuration template](wrangler.acceptance.template.json) and scheduled-only entry point. Its unmaterialized UTC bounds disable ingestion, and the template disables provider access and public routing. The local Worker and workflow above continue to use `wrangler.jsonc`.

From the repository root, run `node --test apps/api/tests/acceptance-*.test.mts` for the acceptance guard and metadata tooling tests. The existing `corepack pnpm source-data:test` glob also runs them in the required CI job. The [acceptance runbook](../../docs/forecast/fdf4/RUNBOOK.md) records the offline dry run, materialization, evidence capture and owner authorization gates. Hosted acceptance remains pending.
