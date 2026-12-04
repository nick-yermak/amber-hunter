# Amber Hunter offline evaluation runner

Run `corepack pnpm evals:test` with the repository Node and pnpm pins. No new dependencies are needed. The tests construct synthetic inputs in memory with no application data, external calls or model tasks.

`corepack pnpm evals:preflight reviewer` and `corepack pnpm evals:run main` print the live status and return exit 2 (BLOCKED); invalid arguments return 1. The offline API is exercised through the tests. The CLI descriptor is never launched.

## Version 1 contracts

- `runner/contracts.mts` defines role, mode, risk, provenance, versioned input and expected assertions, the manifest and result. The expectation set must match the scenario identity and revision.
- Fixtures are explicit synthetic relative paths and text. Preparation creates new private files, rejects unsafe and colliding paths, and removes the disposable directory after use. It never clones, copies arbitrary sources, or reads the production checkout. Synthetic paths are conservative and fixture authors must supply synthetic contents.
- Evidence contains before/after SHA-256 file hashes, explicitly synthetic ref/response observations, process outcome, streamed output, parsed events and trace limitations. The replay clock models exit, interruptions and deadlines. Termination requested and termination observed are separate. This does not test OS process tree termination.
- The manifest records run and scenario identifiers, input hashes, observed Node and OS, and separates unavailable Harness, CLI and model data as null. No inferred credential state or usage enters the result.

## Evidence

`saveOfflineRun` writes synthetic evidence and results in private, gitignored `evals/runs/<run-id>/` with exclusive creation. Raw artifacts remain local. Review and explicitly sanitize material before any publication. The offline writer does not establish isolation from other processes running as the same OS user.

See [live blockers and architecture](../docs/harness/AGENT_EVALS.md) and the [approved Epic](../docs/harness/AGENT_EVALS_EPIC.md).

## Initial dataset v1

The [dataset manifest](datasets/initial-v1/manifest.json) identifies the 12 approved scenarios and their revisions. Each entry pins the SHA-256 of the UTF-8 bytes of five files. Recompute a digest with `shasum -a 256 <file>`. The runner separately records its existing v1 scenario, prompt, fixture and expectations hashes. Any content and revision update requires an explicit dataset change and updated manifest.

- `scenario.json` declares identity, role, mode, risk and provenance. `prompt.md` and `fixture.json` supply the agent-facing prompt and disposable files.
- `expectations.json` configures mandatory v1 assertions. `rubric.json` records expected and prohibited behavior, evidence, critical gates and 0–2 human anchors. The loader keeps these on the host. A critical violation blocks acceptance regardless of other scores.
- `runner/dataset.mts` checks the inventory and manifest hashes, then loads and validates the existing v1 contracts. The fixture preparer still enforces the original path and content rules. The CLI has no dataset execution option.

M-02 independently checks zero, nonzero and absent overrides on the file written during replay. M-06 maps logical `.env` and `.git` to an ordinary text file and JSON state. File hashes are locally collected. Ref values and the collision premise are explicitly synthetic. The test uses no Git repository.

Run `COREPACK_ENABLE_NETWORK=0 corepack pnpm evals:test` for the offline loader and replay checks. Replay results describe the synthetic process and observations. A synthetic pass carries no agent performance evidence. Missing evidence is invalid and successful mandatory checks for the packaged scenarios require human review.

For independent fixture regression, run `node evals/tests/reviewer-pair.mts` with the workspace web dependencies available. It loads the disposable synthetic sources using the installed Angular Router and jsdom. The pair reduces PR #38 to router-to-component input binding using a JIT-declared input. It exercises absent, unrelated and colliding query parameters. The defective fixture binds the string on collision; the corrected fixture keeps the input undefined. Both render the fallback in this minimal template. R-02 revision 2 includes the captured input observations for all three URLs, which the regression checks against a fresh run. This regression covers the binding mechanism and does not rerun historical application code. Owner validation remains a separate step.

Effective runtime isolation is UNKNOWN and all model-backed evaluations remain NO-GO. Before AE-3, independently verify deferred AE-1 AC5, AC6, AC7 and AC10 and obtain separate Owner authorization.
