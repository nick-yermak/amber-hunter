# FDF-4 acceptance runbook

[Issue #61](https://github.com/nick-yermak/amber-hunter/issues/61) supplies the approved phases, thresholds, budgets and Hard Stop Matrix. Phase A uses local fixtures and public documentation. The command blocks under Gates A, B and C are proposals. Verify each authorization and resource identity before running its commands. The owner performs the pre-deployment and final pre-merge security reviews.

## Provider-disabled coordinator candidate

[ADR-008](../../adr/ADR-008.md) describes the draft SQLite Durable Object candidate. Its inert template, `apps/api/wrangler.acceptance-coordinator.template.json`, adds a private coordinator binding and the `0003_ingestion_slot_fences.sql` local migration. The existing command blocks below apply to the previously reviewed scheduled-only revision and its two-migration evidence package. Before any hosted coordinator work, prepare and obtain approval for a separate, exact revision and Gate A package covering the coordinator, all three migrations, metered CPU and evidence capture. Gate B remains closed.

Run `node --test apps/api/tests/slot-coordinator.test.mts` from the repository root for offline verification.

## Phase A candidate and archive

Use Node 24.22.3, pnpm 10.34.9 and pinned Wrangler 4.172.1. From `apps/api` in the exact reviewed checkout, set `FDF4_ARCHIVE` to an absolute, private directory outside the repository. Create it with mode 0700. All blocks assume a single shell session in `apps/api`. Keep computed values and account-specific evidence private. Use a fresh output directory for each dry run.

```sh
umask 077
mkdir -p "$FDF4_ARCHIVE"/{preflight,smoke,runtime,d1,metadata,geography,licensing,cleanup}
cp ../../docs/forecast/fdf4/manifest.template.json "$FDF4_ARCHIVE/manifest.json"
cp ../../docs/forecast/fdf4/slots.csv "$FDF4_ARCHIVE/runtime/slots.csv"
cp ../../docs/forecast/fdf4/geography.csv "$FDF4_ARCHIVE/geography/observations.csv"

export WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false
export WRANGLER_LOG_PATH="$FDF4_ARCHIVE/preflight/wrangler-logs/"
corepack pnpm exec wrangler deploy --config wrangler.acceptance.template.json \
  --dry-run --outdir "$FDF4_ARCHIVE/preflight/acceptance-bundle"
FDF4_BUNDLE="$FDF4_ARCHIVE/preflight/acceptance-bundle/worker.js"
shasum -a 256 "$FDF4_BUNDLE" wrangler.acceptance.template.json migrations/0001_source_snapshots.sql \
  migrations/0002_operational_ingestion.sql > "$FDF4_ARCHIVE/preflight/candidate.sha256"
```

Record base, head, tree, Node/pnpm/Wrangler versions, CI run, exact Reviewer verdict and approval references in the manifest. Use an ordinary clean checkout, an explicit config for every command and the reviewed bundle by digest. Confirm no inherited Wrangler env override, local dotenv, deployment hook or unrelated account credential. The template's DB UUID and UTC bounds are placeholders. Keep materialized files alongside the template under ignored names matching `wrangler.acceptance.local-*.json` so Wrangler resolves relative paths inside `apps/api`. Never force-add these files.

## Gate A — preflight and security review

Record the owner-selected Cloudflare account ID (privately), the authenticated operator and scope, and proof the account is on Workers/D1 Free with adequate concurrent usage headroom. Scope access to this account and workflow, use existing approved credentials with no secret values in shell history or evidence, and verify no production binding or authorization is used. Inventory Workers, D1 databases, custom domains, routes, triggers and production settings read-only. Verify both candidate names are unused and preserve preflight observations for the closeout comparison. Check plan, billing status, slots for one Worker/one D1/one Cron Trigger, Workers Logs availability, logging quota/retention, D1 query/row/storage headroom and ability to obtain CPU, wall-time and D1 evidence at the needed precision. Confirm private archive and evidence export permissions. If a necessary limit, identity, security check or telemetry field is unresolved, stop and escalate.

Before D1 creation, confirm the exact reviewed head and the bundle, template and migration checksums. Inspect the scheduled-only export and the placeholder configuration. Require `workers_dev: false`, `preview_urls: false`, empty routes, no custom domains, the dedicated `DB` binding definition, existing migrations 0001 and 0002, no assets or additional products, and provider access disabled. Keep invocation logs at full sampling with traces and Issues disabled. Compare tracked local config, policy and CI against the PR base. Present the verified account, free-tier checks, unused resource names, candidate digests and **all three exact proposed commands below** to the Owner in the initial Gate A package. Record the Owner's explicit Security Review PASS for this plan and Gate A authorization to create the single named D1 database.

### Commands in the initial Gate A package

Run the creation command only after Gate A authorization and the [Phase B identity checks](#phase-b--propose-creating-isolated-resources-after-gate-a).

```sh
FDF4_WORKER=amber-hunter-fdf4-acceptance
FDF4_DATABASE=amber-hunter-fdf4-acceptance-db
FDF4_CONFIG=wrangler.acceptance.local-provision.json

corepack pnpm exec wrangler d1 create "$FDF4_DATABASE" --no-update-config \
  --config wrangler.acceptance.template.json
```

In the initial package, specify `d1_databases[0].database_id` in `$FDF4_CONFIG` as `<D1_UUID_RETURNED_BY_CREATE>`. This planning placeholder represents the UUID that Phase B must obtain and verify. The migration and deployment commands use the same materialized config path and the verified bundle path `$FDF4_BUNDLE`. Execute each command only after the Owner confirms Security Review PASS and explicitly approves the actual D1 UUID, materialized config and artifact hashes under [Phase B](#phase-b--propose-creating-isolated-resources-after-gate-a).

```sh
corepack pnpm exec wrangler d1 migrations apply "$FDF4_DATABASE" --remote --config "$FDF4_CONFIG"
```

```sh
corepack pnpm exec wrangler deploy "$FDF4_BUNDLE" --no-bundle --name "$FDF4_WORKER" \
  --config "$FDF4_CONFIG"
```

### Expected consumption and cost

| Metric | Expected or bounded consumption |
|---|---|
| Scheduled invocations | One smoke, 16 live slots, and optionally one guard-only expiry observation. Record duplicates separately. |
| Provider HTTP | Zero in smoke; nominally 96 first attempts and at most 192 attempts across the 96 logical live jobs, up to 12 per invocation. Measure weights and separate platform effects. |
| Local metadata HTTP | Nominally 192 requests, Issue cap 200, no redirects or retries. Up to six optional raw forecast requests require separate authorization. |
| D1 | 15 application calls and 33 SQL statements in a typical six-job run; 39 reserved worst-case calls within policy's 40-call cap. D1 currently documents 50 queries/Free invocation and one query per batch for that limit. Platform retries, migration, diagnostics and export need separate accounting. |
| Monthly pilot projection | Local fixture payload and log sizes imply 9.34 MiB for three beaches and 31.13 MiB for ten over 30 days, before indexes, SQLite overhead and retained evidence. The two-day live payload and logs project to about 0.62 MiB by the same method. |
| Incremental cost | Target 0 PLN on Free with verified account headroom, no activation of paid features, and eligible use of Open-Meteo's free service. |

As checked in public docs, Workers Free allows 100,000 requests/day and has a 10 ms Cron CPU limit, 50 external subrequests and 1,000 internal subrequests per invocation. D1's separate Free budgets include five million rows read/day, 100,000 rows written/day, 500 MB per database and 5 GB of account storage. Pilot acceptance keeps the stricter Issue limits. With Cloudflare's 2026-12-01 Observability terms, Workers Logs shares a 0.5 GB/day Free ingestion allowance and seven-day retention. Check actual free headroom and retention rather than treating an isolated Worker as a separate account quota. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [Observability pricing](https://developers.cloudflare.com/observability/pricing/) · [Open-Meteo terms](https://open-meteo.com/en/terms) · [Open-Meteo pricing](https://open-meteo.com/en/pricing)

Workers Logs documents whole-millisecond rounding down. Capture the finest native measurement available and its precision. Verify before Gate A that the account can expose suitable telemetry. Resolve any measured borderline values before claiming PASS for the exact 8 ms target and 10 ms ceiling. Rounded borderline values alone cannot establish compliance. Runtime exhaustion and incomplete measurement are reported separately. [Workers Logs invocation fields](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#invocation-log-fields)

## Phase B — propose creating isolated resources after Gate A

Keep `CLOUDFLARE_ACCOUNT_ID` pinned to the approved account in the authorized shell. Before each mutation, reverify account ID, target absence for creation or exact existing identity for updates, and compare the eligible config/artifact digests. Compare production resource IDs and settings to the preflight baseline. Use readback between commands. An ambiguous create requires an inventory read before any retry.

```sh
corepack pnpm exec wrangler whoami --config wrangler.acceptance.template.json
corepack pnpm exec wrangler d1 list --json --config wrangler.acceptance.template.json
```

After the identity checks, run the creation command from the [initial Gate A package](#commands-in-the-initial-gate-a-package) and record the returned UUID. Copy the template to `$FDF4_CONFIG`, replace `d1_databases[0].database_id` with that UUID, and set `triggers.crons` to `[]` for the inert deployment. The verified diff must contain exactly those two changes. Confirm `OPEN_METEO_LIVE: "false"`, empty UTC bounds, one `DB` binding and disabled public routing. Hash the materialized config and recheck the bundle and both migrations. Cross-check the account, exact UUID and name against the dashboard and the read-only commands below. Inspect all schema objects and require an empty application schema and no migration ledger. Verify that the reviewed local migrations directory contains exactly `0001_source_snapshots.sql` and `0002_operational_ingestion.sql`. Together these checks establish which migrations are pending. Stop on any unexpected schema object or existing migration ledger. Wrangler 4.172.1 initializes the ledger with `CREATE TABLE IF NOT EXISTS` when running `d1 migrations list --remote`, so use the explicit `SELECT` below for pre-approval evidence.

```sh
corepack pnpm exec wrangler d1 info "$FDF4_DATABASE" --json --config "$FDF4_CONFIG"
corepack pnpm exec wrangler d1 execute "$FDF4_DATABASE" --remote --config "$FDF4_CONFIG" --json \
  --command 'SELECT name, type FROM sqlite_schema ORDER BY type, name;'
```

Provide the Owner with the independently verified account and D1 identity, exact reviewed revision, materialized config diff and SHA-256, bundle and migration hashes, and the migration and deployment commands from the [initial Gate A package](#commands-in-the-initial-gate-a-package). Record the Owner's explicit pre-deployment Security Review PASS and authorization to migrate and deploy this exact candidate in the private manifest. Stop if evidence is missing, a digest or identity changes, or authorization is pending. Recheck the approved identity and digests before each mutation. Run the approved migration command and read the migration ledger with the first command below. Require exactly `0001_source_snapshots.sql` followed by `0002_operational_ingestion.sql`, with the local migration inventory still matching the approved hashes. Stop on any mismatch. Then run the approved deployment command and verify the resulting deployment with the second readback.

```sh
corepack pnpm exec wrangler d1 execute "$FDF4_DATABASE" --remote --config "$FDF4_CONFIG" --json \
  --command 'SELECT name FROM d1_migrations ORDER BY id;'
corepack pnpm exec wrangler deployments status --name "$FDF4_WORKER" --json --config "$FDF4_CONFIG"
```

Capture the deployment and version IDs, timestamp, config and bundle hashes. Independently verify the deployed variable values, DB binding, absence of routes/direct URLs, no active Cron Trigger and the initial D1 size. Archive readback and quota evidence privately. If the deployed identity or settings differ, stop. The same identity checks and deployment command apply to each subsequent authorized configuration, with its own archived hash and version/deployment readback.

## Phase C — provider-disabled hosted smoke

Use a distinct approved UTC slot aligned to `0 */3 * * *`. Make a private smoke config from the verified provisioning config. Keep `OPEN_METEO_LIVE: "false"`, set the start to the chosen slot and expiry to slot plus 18 minutes, and set `triggers.crons` to `["0 */3 * * *"]`. All timestamps use exact `YYYY-MM-DDTHH:mm:ssZ`. The guard permits one scheduled slot in this configuration and requires the v1 start window and the entire 180-second soft budget. Deploy with enough time for Cron propagation (Cloudflare documents up to 15 minutes). Observe one actual scheduled invocation. Verify six terminal `disabled` outcomes, zero provider attempts, zero snapshots and eligible references, zero unresolved D1 errors and recorded CPU/wall time. Separate guard-only invocations from smoke evidence. Disable the Cron using the inert configuration after smoke if live enablement has not been approved. A missing or inconclusive smoke blocks live enablement. [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

The acceptance entry point resolves the controller's millisecond timestamp to the preceding three-hour UTC boundary. The event and the actual start must both be in the first 15 minutes of the same authorized slot, with the full execution budget left. Reconcile `fdf4_acceptance_admitted` or `fdf4_acceptance_rejected` with the invocation and ingestion logs by request ID. Use the logged controller timestamp, canonical slot and offset to verify timestamp handling. An aligned hosted event verifies the zero-offset path. Evidence for the hosted offset path requires an observed nonzero offset.

## Gate B and Phase D — live approval, monitoring and metadata

Before explicit Gate B authorization, record passing smoke evidence, the reviewed version/config, exact UTC 48-hour start and exclusive expiry plus all 16 slots, warm-up boundary, exact freshness checkpoints, account quota headroom, non-commercial eligibility and ability to collect telemetry/export. Record how each of internal usage, private research archival and public portfolio use satisfies applicable Open-Meteo and actual upstream terms and attribution. Public use requires its own finding. Confirm both monitoring owner and named emergency shutdown operator with tested access and an approved exact shutdown procedure. Missing required telemetry or operator coverage suspends live execution. Record whether optional raw samples are separately authorized.

Only after approval, create the private live config with the same binding and Cron as smoke, set `OPEN_METEO_LIVE: "true"` and the authorized aligned 48-hour bounds. Verify deployment and configuration readback before start. At each slot reconcile all six configuration/version keys with ingestion reports and terminal rows. Capture start, attempts, outcomes, eligible references, coordinates, freshness and exact-window coverage separately. Account for duplicates and missing slots against all 16 planned slots. Monitor Workers Logs by script, version and scheduled event, join invocations to console reports by request ID, and archive untruncated CPU, wall time and outcomes after smoke, after first live cycle, around 24 hours and at closeout. Report count, min, mean, median, nearest-rank P95 and max for live ingestion (including duplicates and natural failures), and smoke/guard-only separately. Record D1 bytes/rows by UTC day with diagnostics and batch/platform retry accounting separate. Keep accurate row-size limits and three-/ten-beach projections. Use existing local retention boundary evidence for the 30-day rule. Apply every Hard Stop Matrix row in Issue #61, including two consecutive 429 slots on the same endpoint, CPU above 10 ms or exhaustion, quota exhaustion, observed integrity or identity violation, unexpected charges, unsafe geography, exhausted request budget and missing monitoring. Stop or suspend as specified. Avoid deliberate failure injection.

From `apps/api`, start exactly one collector using the same authorized window and canonical private archive path. The collector takes one sample per due quarter-hour, skips missed ticks, disallows redirects and retries, uses a 10-second per-attempt limit and a 256 KiB body limit, and exits on a metadata 429. Starting a replacement collector after interruption requires explicit owner review of request and time budgets. The archive's exclusive `metadata/capture` directory prevents reusing the same capture location. Preserve incomplete attempt reservations and response body bytes delivered by Fetch after HTTP content decoding. Treat incomplete reservations as possible attempts. Stop the process on emergency shutdown and record absent samples.

```sh
node tools/collect-marine-metadata.mts --collect "$FDF4_START_UTC" "$FDF4_EXPIRY_UTC" "$FDF4_ARCHIVE"
```

After authorized access, verify timestamp names, units and semantics against official documentation and raw captures. Compare metadata before and after each qualifying cycle. Require at least four increasing initialization times, three new updates with three distinct later eligible Marine cycles, qualifying retrievals at least ten minutes after reported availability, and overlapping valid times, variables and coordinates. Separate retrieval time, model initialization and availability. Warn above 12 hours of reported model age and enforce the approved 18-hour limit for E2 cycles. Repeated raw responses and HTTP modification times cannot establish a transition. Preserve E3 UNKNOWN unless precise run identity is supported. [Model Updates](https://open-meteo.com/en/docs/model-updates)

## Phase E — expiry, emergency shutdown, export

At normal expiry, collect the first guard-only log if safe, then redeploy the pre-reviewed inert config with `OPEN_METEO_LIVE: "false"`, empty UTC bounds and `triggers.crons: []`. If a hard stop calls for emergency shutdown, the authorized operator immediately stops the local collector and activates the reviewed shutdown config, with no delay for expiry evidence. Use the same verified account, script, bundle and D1 binding in both cases.

```sh
FDF4_SHUTDOWN=wrangler.acceptance.local-shutdown.json
corepack pnpm exec wrangler deploy "$FDF4_BUNDLE" --no-bundle --name "$FDF4_WORKER" \
  --config "$FDF4_SHUTDOWN"
corepack pnpm exec wrangler deployments status --name "$FDF4_WORKER" --json --config "$FDF4_SHUTDOWN"
```

Verify provider disablement, no public exposure and **explicit Cron removal** in the control plane. Allow for propagation and reconcile all started invocations and slot/run/snapshot evidence. The guard blocks new admission under its configuration. Neither deployment nor expiry can guarantee cancellation of already submitted requests or D1 writes. Read back quiescence through telemetry and D1, with no unresolved running/pending rows required for a passing closeout. Preserve discrepancies and escalate them without manually mutating experimental data. A failed shutdown is an immediate escalation.

```sh
corepack pnpm exec wrangler d1 info "$FDF4_DATABASE" --json --config "$FDF4_SHUTDOWN"
corepack pnpm exec wrangler d1 export "$FDF4_DATABASE" --remote --config "$FDF4_SHUTDOWN" \
  --output "$FDF4_ARCHIVE/d1/acceptance.sql"
```

Record migration history, actual D1 size before/after, row metrics, query/statement evidence, run ledger and outcomes, snapshot/reference/replay integrity, largest normalized SQL row and quota events. Reconcile archived tables `ingestion_runs`, `source_snapshots`, `last_eligible_snapshots` and `snapshot_replay_protections` offline. Read the export in an isolated local SQLite database. Archive logs, outcomes, provider and geographic evidence before their retention deadlines. For artifacts record path, origin, capture start/end UTC, command/tool version, byte count and limitations. Exclude credentials from the archive and check for sensitive metadata before publishing any excerpt. Finalize the manifest, generate and verify checksums. Reissue hashes after adding cleanup evidence and preserve the original pre-deletion digest separately.

```sh
(
  cd "$FDF4_ARCHIVE" &&
    find . -type f ! -path './SHA256SUMS' -print0 | xargs -0 shasum -a 256
) > "$FDF4_ARCHIVE/SHA256SUMS"
(cd "$FDF4_ARCHIVE" && shasum -a 256 -c SHA256SUMS)
```

## Gate C and Phase F — separately authorized cleanup

Present the account, exact Worker and D1 UUID/name, version, independently verified quiescence, archive completeness and checksums, and production resources/settings to preserve. Only after explicit Gate C authorization, reverify each exact deletion target immediately before executing its proposed command. Keep confirmation prompts and record results. An inconclusive post-deletion read cannot establish absence.

```sh
corepack pnpm exec wrangler delete "$FDF4_WORKER" --config "$FDF4_SHUTDOWN"
corepack pnpm exec wrangler d1 delete "$FDF4_DATABASE" --config "$FDF4_SHUTDOWN"
corepack pnpm exec wrangler d1 list --json --config "$FDF4_SHUTDOWN"
```

Verify both named resources and the exact database UUID are absent using the authenticated account inventory and verify production settings against preflight. Record all AG verdicts and unresolved evidence. Keep the PR draft while experiment evidence is pending. Before merge, verify current CI, independent review of the exact final diff and explicit Owner Security Review PASS for that reviewed head. Merge remains an Owner action.
