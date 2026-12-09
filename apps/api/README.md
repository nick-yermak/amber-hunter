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

`wrangler.jsonc` declares a local `DB` binding with an all-zero placeholder ID and explicit `remote: false`. Migration and development commands explicitly select local storage, which defaults to `.wrangler/state`. The compatibility date is fixed at 2026-12-07. The repository has no preview or production configuration for this Worker. There are no provider calls.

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

The approved operational retention window is 30 days. A future caller computing the cutoff as evaluation time minus 30 days gets candidates strictly older than the cutoff. The snapshot exactly at the cutoff remains outside that result. Replay protection excludes snapshots regardless of age. FDF-2 implements selection and protection only. Operational scheduling, eligibility, retention enforcement and any archive strategy remain separate work. Hosted D1 behavior, provider acceptance and deployed CPU/quota validation are FDF-4 evidence.

## Verification

Run the following inside `apps/api` with telemetry and Cloudflare metadata fetching disabled as above:

```sh
corepack pnpm exec wrangler --version
corepack pnpm exec tsc --version
corepack pnpm types:generate  # after changing Wrangler configuration
corepack pnpm types:check
corepack pnpm typecheck
corepack pnpm build           # dry-run, local bundle only
corepack pnpm test            # local D1 migrations, integration and query-plan evidence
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
