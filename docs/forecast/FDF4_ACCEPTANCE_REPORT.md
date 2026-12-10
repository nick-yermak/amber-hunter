# FDF-4 — Pilot Source & Runtime Acceptance

[Issue #61](https://github.com/nick-yermak/amber-hunter/issues/61) governs ED-01–ED-16, AG-01–AG-12 and the Hard Stop Matrix. The owner authorized Phase A only from base `4ad971e094aafb4669130d9a4032248218bc52f5`. The [operating runbook](fdf4/RUNBOOK.md), [geographic procedure](fdf4/GEOGRAPHIC_ASSESSMENT.md), [archive manifest](fdf4/manifest.template.json) and [slot ledger](fdf4/slots.csv) prepare the evidence workflow.

| Work | Evidence status |
|---|---|
| Phase A | Offline guard, acceptance configuration template, fixture-based collector tests and controls prepared. The PR records candidate identity, offline checks and review status. |
| Gate A | Pending exact-diff Reviewer verdict, account preflight, Owner Security Review PASS for the provisioning plan and Owner authorization for D1 creation. Migration and deployment require verified D1 identity, reconfirmed Owner Security Review PASS and explicit approval of the materialized candidate. |
| AG-01–AG-12 | Hosted evidence pending. Offline tests cover the guard and existing source and persistence behavior. |
| Experiment completion | Pending. |
| Technical acceptance | Pending. |
| Forecast Engine design readiness | Pending separate decision. |
| Production release | Pending separate gates. |

FDF-2 ([PR #58](https://github.com/nick-yermak/amber-hunter/pull/58#issuecomment-7564173728)) and FDF-3 ([PR #60](https://github.com/nick-yermak/amber-hunter/pull/60#issuecomment-7592693203)) both missed required pre-merge Owner Security Review. Each subsequently received a post-merge PASS. Neither fulfilled its pre-merge gate. FDF-4 requires its own Owner Security Review before deployment and again before merge on the exact final reviewed head.

Retain the original denominators and approved thresholds after any interruption. Aggregate FAIL before INCONCLUSIVE. Leave exact model run identity UNKNOWN unless authoritative evidence supports E3. Record missing native mask evidence as G4 INCONCLUSIVE. Keep [AE3-D5](../harness/AE3_INVESTIGATION_REPORT.md#ae3-d5--defer-model-backed-evaluation-execution) in effect.
