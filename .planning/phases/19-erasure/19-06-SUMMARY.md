---
phase: 19-erasure
plan: 06
subsystem: archive
tags: [erasure, residue, reload, ledger, bulk-purge]
requires: ["19-05"]
provides:
  - "erase-residue.test.ts: proofs that an erase leaves nothing behind and nothing comes back"
affects: [19-08]
tech-stack:
  added: []
  patterns: ["generic leftover scan over information_schema columns", "marker only in rows that the erase removes"]
key-files:
  created:
    - packages/archive/src/erase-residue.test.ts
  modified: []
key-decisions:
  - "Leftover scan marks rows with marker || '_' || md5(id) so unique indexes cannot reject the marker; a guard assertion proves the marker is present before the erase"
  - "Tasks 1 and 2 share one test file and were committed together"
requirements-completed: []
duration: 20min
completed: 2026-12-07
---

# Phase 19 Plan 06: Residue proofs Summary

Seven tests prove that an erased record is gone from every text/jsonb column (except the counted lookups), that Bulk jobs are purged for the org only, and that a reload into the same or another org schema skips every erased record as ledger-skipped. No residue was found; erase.ts is unchanged.

## Commits
- d0f783f test(19-06): prove an erase leaves nothing behind and nothing comes back

## Tests (packages/archive/src/erase-residue.test.ts)
- a_reload_after_reset_does_not_bring_erased_records_back_in_any_org_schema (same schema after reset, and a second schema, D-14)
- an_erase_purges_every_bulk_query_job_of_the_org_and_no_other (dry run purges nothing, D-07)
- a_content_document_id_erases_exactly_that_row, a_content_version_id_erases_only_that_version (D-04, file notice)
- a_cascade_through_a_self_referencing_cascade_lookup_cycle_terminates (temp Node__c project; refused without cascade, 2 erased with)
- frozen_rollups_on_a_surviving_parent_are_not_recomputed (D-19)
- no_text_column_holds_an_erased_id_or_value_except_counted_lookups (P13)

## Verification run (pglite, no Docker)
- `pnpm vitest run packages/archive/src/erase-residue.test.ts`: 7 passed
- `pnpm vitest run packages/archive`: 24 files, 212 passed, 2 skipped (skips pre-existing)
- `pnpm lint`: clean; `pnpm exec tsc -p packages/archive/tsconfig.json --noEmit`: clean
- `pnpm build` not run (parallel executor shares dist). Postgres (docker) leg not run.

## Residues found
None. erase.ts was not changed.

## Deviations from Plan
- One commit for both tasks (single file, the scan test was written together with the rest).
- Added a guard assertion in the scan test that the marker is present in the Account row before the erase, so the scan cannot pass vacuously.
- The Node__c minimal project loaded without extra elements, and the metadata parser carries `deleteConstraint` from a custom Lookup, so the cycle test was kept.

## Known Stubs
None.

## Self-Check: PASSED
- FOUND: packages/archive/src/erase-residue.test.ts
- FOUND commit: d0f783f
