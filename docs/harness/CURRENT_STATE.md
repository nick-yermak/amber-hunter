# Amber Hunter — Current Operational State

## Baseline through AH-019

At the start of [Issue #45](https://github.com/nick-yermak/amber-hunter/issues/45) on 2026-11-24, GitHub reported remote `main` at `8cfa7ebad92b3023c341e3c3748a3b788c701040`. See [Project State](../baseline/PROJECT_STATE.md#verified-remote-baseline) for closed Issues, merged PRs, and the separately observed local checkout. Treat owner-reported local state as handoff context and verify the target checkout before synchronization or cleanup.

## Controlled Autonomy v1.1

Apply the [Issue workflow](OPERATING_MODEL.md#issue-workflow) and [Permission Matrix](PERMISSIONS.md). Owner scope approval and verified Project membership, `Ready` status, Priority, Area, and milestone precede implementation. Main runs the required checks and prepares a linked PR. The Human Owner launches the separate read-only Reviewer and returns the verdict for the exact PR base and head. Main may address in-scope findings within the two fix-and-review cycles. Further review cycles require the [Owner Exception Protocol](OPERATING_MODEL.md#owner-exception-protocol).

Only the Human Owner merges. Record post-merge [synchronization](OPERATING_MODEL.md#post-merge-synchronization) and remote head verification separately. Optional [housekeeping](OPERATING_MODEL.md#post-merge-cleanup) can be deferred. Reviewer remote-write isolation and Codex Desktop activation of Angular CLI MCP remain unverified.

## AE-3 closeout baseline

The documentation closeout verified local and remote `main` at `8f3d59c850d8bdeb44361f731bf489cda2ca25cb` before implementation. This commit includes the AE-2 dataset.

## Next work

- **Product:** The AH-020 documentation closeout [#47](https://github.com/nick-yermak/amber-hunter/issues/47) recorded a Conditional GO for the [Forecast Data Foundation Epic](../forecast/FORECAST_DATA_FOUNDATION_EPIC.md). [FDF-1 (#55)](https://github.com/nick-yermak/amber-hunter/issues/55) is complete through [PR #56](https://github.com/nick-yermak/amber-hunter/pull/56). [FDF-2 (#57)](https://github.com/nick-yermak/amber-hunter/issues/57) is complete through [PR #58](https://github.com/nick-yermak/amber-hunter/pull/58). The current objective is [FDF-3 (#59)](https://github.com/nick-yermak/amber-hunter/issues/59) from verified baseline `37380e602cc6b811c819e75c8ae0dcd380886862`. See the [local Worker and D1 guide](../../apps/api/README.md).
- **FDF-2 Owner Security Review:** The Owner reported PASS on 2026-12-09 after merging PR #58. The reviewed head was `4272de5c00c103ef93b2ebada7b4494635ed924e`. The [closeout comment](https://github.com/nick-yermak/amber-hunter/pull/58#issuecomment-7564173728) records all seven checks and the post-merge timing. FDF-3 requires its own Owner Security Review before merge.
- **Harness:** [AE-1](https://github.com/nick-yermak/amber-hunter/issues/49) delivered the offline runner in PR #50. [AE-2](https://github.com/nick-yermak/amber-hunter/issues/51) adds the [initial offline dataset](../../evals/README.md#initial-dataset-v1). Both offline deliveries are complete. The [AE-3 investigation](AE3_INVESTIGATION_REPORT.md) concluded and AE3-D5 deferred model-backed diagnostics and baseline execution. Effective evaluation isolation remains UNKNOWN and model-backed runs remain NO-GO. Deferred AE-1 AC5, AC6, AC7 and AC10 remain open. Live evaluations are outside MVP release prerequisites.

Start the next task in a fresh, focused conversation with the verified remote `main` SHA, relevant approved decisions, remaining risks, and the next objective.
