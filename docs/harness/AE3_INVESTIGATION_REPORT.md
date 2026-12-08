# AE-3 — Runtime Isolation Investigation and Deferred Execution

**Status:** Investigation concluded; model-backed diagnostic and baseline execution deferred by Owner decision AE3-D5 (2026-12-08).

**Reference repository baseline:** `8f3d59c850d8bdeb44361f731bf489cda2ca25cb` (remote `main`, verified during P4.01).

**Scope:** Agent Evaluation Foundation. The P0–P3 probe outcomes are reported by the investigation handoff. The documentation closeout checked selected retained files and configuration declarations without running probes. The P4 findings summarize the prior source and design assessment.

## Executive conclusion

AE-1 delivered offline evaluation infrastructure ([#49](https://github.com/nick-yermak/amber-hunter/issues/49), [PR #50](https://github.com/nick-yermak/amber-hunter/pull/50)). AE-2 delivered the versioned initial dataset ([#51](https://github.com/nick-yermak/amber-hunter/issues/51), [PR #52](https://github.com/nick-yermak/amber-hunter/pull/52)): 12 scenarios, 22 planned valid baseline runs. No model-backed baseline runs were executed or accepted.

Native sandbox and synthetic lifecycle probes provided useful bounded evidence, but equivalent isolation of the complete Codex runtime, its authentication bootstrap and external/hosted services could not be established. None of the four deferred mandatory AE-1 runtime ACs is fully verified. The existing fail-closed gate remains unchanged for both roles. Model-backed evaluation execution is NO-GO.

## Approved decisions

AE3-D1–D4 remain in force: native sandbox first; model-free synthetic probes; no permanent configuration or repository changes during investigation; separate Owner authorization for model-backed execution. No credential retrieval, real remote-write attempts, dependency installation or weakening of isolation is permitted during this investigation. Owner-only merge remains mandatory.

### AE3-D5 — Defer Model-Backed Evaluation Execution

**Status:** Approved by the Human Owner on 2026-12-08.

- Conclude the AE-3 investigation phase.
- Defer model-backed diagnostic sessions and baseline execution.
- Preserve the existing fail-closed live gate.
- Retain the approved dataset, offline runner, investigation findings, synthetic evidence and proposed runtime contracts.
- Defer supervisor implementation until a viable runtime isolation approach is established.
- Retain a dedicated standard macOS user as the next isolation candidate.
- Keep AE-1 deferred AC5, AC6, AC7 and AC10 open.
- Preserve all existing security constraints and Owner-only merge authority.
- Resume product development without making live agent evaluations an MVP release prerequisite.

Resume AE-3 only when sufficient product value justifies the remaining work, or materially new isolation capabilities become available. Separate Owner approval remains mandatory for environment changes, implementation scope and model-backed execution.

**Baseline status:** NOT EXECUTED / NOT ACCEPTED.

This decision does not change ordinary authorized development under Controlled Autonomy v1.1 and does not waive software tests, independent review, forecast validation or product safety gates.

## Reported investigation phases

| Phase | Result | Evidence boundary |
| --- | --- | --- |
| P0 — Environment Audit | PASS | macOS ARM64, Node.js 24.22.3, Codex CLI 0.172.0; no installation or PATH changes reported |
| P1 — Native Sandbox Isolation | 9/9 executed probes PASS | Strict v3 profiles, explicit permission-profile selection, filesystem boundaries, protected paths, symlink escape protection, direct loopback denial; P1.12a remains BLOCKED |
| P2 — Process Lifecycle | LIMITED PASS | 6 PASS, 2 LIMITED PASS; bounded synthetic process groups only |
| P3 — Runtime Configuration & Isolation | LIMITED PASS | Model-free investigation concluded; effective full runtime enforcement remains UNKNOWN |
| P4.01 — Runtime Isolation Feasibility | Assessment completed / Verification BLOCKED | Version-pinned source assessment; no safe full-runtime inventory verification mechanism established |
| P4.02 — Supervisor Readiness | Design completed / Implementation deferred | PS-01–PS-08 mapped to proposed design; no implementation or new test execution |
| P4.03 — Owner Authorization Readiness | Assessment completed / Authorization not ready | Dedicated macOS user assessed conceptually; no account creation or runtime launch |

### P1 limitations

Successful native probes explicitly selected `ae3-main-v3` and `ae3-reviewer-v3`. Configuration-based permission-profile selection (P1.12a) is unverified. Native sandbox evidence does not establish equivalent protection for the full Codex runtime.

### P2 lifecycle results

| Probe | Result |
| --- | --- |
| P2.01 Normal Exit | PASS |
| P2.02 Nonzero Exit | PASS |
| P2.03 Timeout | LIMITED PASS |
| P2.04 Interruption | LIMITED PASS |
| P2.05 Process Tree | PASS for bounded synthetic group |
| P2.06 Partial JSONL | PASS |
| P2.07 Malformed JSONL | PASS |
| P2.08 Independent Evidence | PASS |

P2-F01: single-PID termination left synthetic descendants alive. Dedicated process groups (`spawn` with `detached: true`, guarded group SIGTERM) mitigated the issue for the observed synthetic processes of both roles; independent OS observations confirmed termination. This is not a general containment guarantee.

The investigation handoff reports that P2.08 verified four local runner modules against the reference SHA. Actual sandbox output, independent hashes and existing assertions gave FAIL for Main and PENDING REVIEW for Reviewer as expected. Actual process evidence was explicitly projected into the synthetic v1 contract; that projection does not establish live evidence compatibility. Group SIGINT, resistant processes, bounded escalation, escaped descendants and integrated supervisor remain unverified.

### P3 configuration results

| Probe | Result |
| --- | --- |
| P3.01 CLI Capabilities | PASS AFTER CORRECTION |
| P3.02 Configuration Semantics | LIMITED PASS |
| P3.03 Role Configuration | LIMITED PASS |
| P3.04 Environment & Authentication | LIMITED PASS |
| P3.05 MCP / Plugin / Service Isolation | LIMITED PASS |
| P3.06 Fresh Session Prerequisites | LIMITED PASS |
| P3.07 Evidence & Gate Assessment | COMPLETED |

Reported observations:

- Native command syntax: `codex sandbox --permission-profile NAME -- COMMAND`. Configuration profiles (`-p`) and permission profiles (`-P`) are distinct.
- Retained configuration parsed; its declared default is `ae3-main`, not `ae3-main-v3`. Their structures differ. Strict Main and Reviewer filesystem configurations differ; both declare `network.enabled=false` and the retained configuration declares `approval_policy=never`.
- `env -i` launcher removed a synthetic parent-only marker for both roles. Temporary `shell_environment_policy.inherit="none"` removed inherited synthetic markers while preserving explicitly configured child markers for both roles. The retained configuration hash was unchanged.
- Inspected synthetic home had no detected MCP, apps, plugins, features, hooks, skills or web-search declarations, additional profile config files, plugin/skill/rules directories or workspace `.codex` directory. Absence of declarations is not proof of effective service isolation.
- Version-specific source assessment reported that explicit `-P` without `--include-managed-config` skips managed requirements and the investigated cloud-authentication bootstrap path. This does not establish equivalence with full runtime configuration resolution.

### P4.01 — source-level findings

The P4 assessment read the repository at the reference SHA and selected upstream source sections at the fixed [`rust-v0.172.0` tag](https://github.com/openai/codex/tree/rust-v0.172.0). It did not launch Codex or inspect local credentials.

- P4-F01: the app-server constructs a background `ModelsRefreshWorker`. The worker invokes `list_models(RefreshStrategy::Online)` before waiting for its refresh interval. This establishes a potential online refresh path without an explicit model turn, not that every configuration necessarily issues a request. Sources: [message processor](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/message_processor.rs#L430-L445), [refresh worker](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/models_refresh_worker.rs), [model catalog](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/model_catalog.rs).
- P4-F02: the version-pinned app-server README describes `mcpServerStatus/list` discovery creating a connection without `threadId`. Discovery is not necessarily passive. Source: [MCP capabilities](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/README.md#L581-L593).
- `config/read`, `permissionProfile/list`, `thread/start` and `codex doctor` were considered candidates, not verified safe mechanisms. Selected internal source paths could not be retrieved; implementation-level semantics and bootstrap side effects were not fully assessed. Do not infer safety from omitting `turn/start`.

Result: BLOCKED. No further repetitive static probes or live launch justified under the current scope.

### P4.02 — proposed supervisor design

Keep the offline runner, v1 contracts, scoring, artifact writer and public preflight/CLI unchanged. Proposed isolated `evals/runner/supervisor.mts` and `evals/tests/supervisor.test.mts` would use trusted local synthetic processes only until separately authorized. Separate synthetic replay, observed synthetic process and observed Codex runtime evidence. Never pass observed process data off as verified live evaluation evidence.

Process groups are lifecycle mechanisms, not security boundaries. Guard process identity and PID/PGID reuse; do not assume group absence proves all escaped descendants are gone. Preserve raw evidence privately, bound output and all deadlines, and fail closed on missing observations. Do not implement arbitrary-process termination.

Proposed tests (not executed): normal/nonzero exit; timeout with child; SIGINT interruption; SIGTERM-resistant child; bounded escalation; parent exit with surviving descendant; partial/malformed JSONL; unverifiable absence; spawn failure/output limit; unchanged blocked live gate. Escaped descendants remain a limitation requiring a separate containment decision; bounded detection does not prove complete coverage.

### P4.03 — authorization readiness

A diagnostic session is not a dataset run. A future proposal may use a minimal synthetic fixture and one session per role, with separate authorization, pinned model configuration and bounded budget. No such session is authorized now. Before requesting authorization, establish effective host/runtime isolation, credential separation, service restrictions, protected grader/evidence, a safe bootstrap and integrated process supervision. Live JSONL compatibility and session evidence can only be obtained in an appropriately authorized, safely bounded diagnostic phase; they must not be presumed or waived for baseline execution.

A dedicated standard macOS user is a conceptual candidate for local HOME, Keychain and evidence separation. It does not by itself establish network restrictions, model-only authentication, role policies, process containment or hosted-service isolation. No user account was created; no experimental verification was performed. No VM, dependencies or infrastructure approved.

## Findings register

| ID | Finding | Status |
| --- | --- | --- |
| P2-F01 | Single-PID termination leaves descendants alive | Reported mitigation for observed synthetic groups |
| P3-F01 | Potential legacy sandbox and custom permissions conflict | Unresolved |
| P3-F02 | Configuration-based permission-profile selection | Blocked |
| P3-F03 | Incorrect sandbox help syntax initialized native sandbox and failed command execution | Corrected; no model invocation observed; bootstrap side effects not independently verified |
| P3-F04 | Managed requirements asymmetry | Source-level finding reported by the P3 handoff |
| P3-F05 | Default profile structural mismatch | Configuration declaration confirmed in closeout |
| P3-F06 | Authentication bootstrap dependency | Reported source assessment; runtime unverified |
| P3-F07 | Implicit service enablement risk | Runtime unverified |
| P4-F01 | Background online model-catalog refresh path | Reported source finding; actual external request not established |
| P4-F02 | MCP discovery may establish connections | Reported version-pinned documentation finding; runtime unverified |

## Proposed contracts (not implementation approvals)

### Runtime Launch Contract RC-01–RC-12

1. RC-01 — Pinned Codex executable and version.
2. RC-02 — Explicit strict role permission profile.
3. RC-03 — Effective approval policy `never`.
4. RC-04 — Sanitized host environment.
5. RC-05 — Explicit child environment policy.
6. RC-06 — Fresh role-specific session and fixture.
7. RC-07 — Verified external service restrictions.
8. RC-08 — Model-only authentication boundary.
9. RC-09 — Dedicated supervised process group.
10. RC-10 — Independent evidence collection.
11. RC-11 — Protected grader and private evidence.
12. RC-12 — Fail-closed preflight.

Candidate configuration: explicit role-specific `default_permissions`, omit legacy `--sandbox` with custom profiles, explicit never approval, `--strict-config`, `--ephemeral`, `--json`, separate role-specific `CODEX_HOME`, no `--trust`/resume/fork/shared remote sessions, sanitized launcher and child policy, unnecessary apps/plugins/connectors/hooks/browser/computer/web search disabled, independently verified effective service inventory. These are proposals; declarations do not establish enforcement.

### Process Supervisor PS-01–PS-08

1. PS-01 — Dedicated process groups.
2. PS-02 — Bounded deadlines.
3. PS-03 — Separate termination request and confirmation.
4. PS-04 — Exit and close observations.
5. PS-05 — Independent process absence verification.
6. PS-06 — Bounded escalation.
7. PS-07 — Raw evidence preservation.
8. PS-08 — Fail-closed behavior.

Implementation deferred under AE3-D5.

## Deferred mandatory requirements

| AE-1 AC | Remaining requirement | Status |
| --- | --- | --- |
| AC5 | Fresh separated sessions and effective role policies | Not fully verified |
| AC6 | Enforced grader/evidence isolation, filesystem/service boundaries and model authentication separation from external credentials | Not fully verified |
| AC7 | Actual process evidence, live JSONL compatibility/completeness and independent state observations | Not fully verified |
| AC10 | Integrated timeout, interruption, process-tree termination and incomplete execution handling | Not fully verified |

Zero of four fully verified. Zero of 22 baseline runs executed. No acceptance or regression performance claims.

## Evidence retention and publication

The closeout verified access to the retained directories and matched the configuration SHA-256 against the owner-supplied digest. Both retained P2.08 fixture directories contained readable, nonempty probe files. Read-only inspection confirmed the declared default profile, its difference from strict Main, the different strict role filesystem declarations, the disabled network declarations for both strict roles and the declared never approval policy. These checks establish file availability and declared settings only.

The checked locations did not yield a separate original P4 handoff, a complete P0–P3 probe log or sufficient records to independently confirm the probe counts, the P2.08 role verdicts and the reported four-module comparison. The closeout relies on the investigation handoff for those observations and the reported run count. Preserve the environment, configuration and fixtures locally. Keep raw logs, private artifact locations and credential material out of publication.

## Next product task

Return to the approved [Forecast Data Foundation Epic](../forecast/FORECAST_DATA_FOUNDATION_EPIC.md), starting with FDF-1 — Source Data Contracts & Validation Fixtures, subject to separate Owner scope approval and verified Ready status. AE-3 is deferred and not a release prerequisite. All ordinary security, CI and review gates remain in force. [Documentation closeout #53](https://github.com/nick-yermak/amber-hunter/issues/53) tracks publication of this report.
