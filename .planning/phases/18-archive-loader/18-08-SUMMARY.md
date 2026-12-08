---
phase: 18-archive-loader
plan: 08
subsystem: archive
tags: [archive, loader, report, integration-tests]
requires: [18-01, 18-02, 18-03, 18-04, 18-05, 18-06, 18-07]
provides:
  - loadArchive, parseAsOf, ArchiveLoadError and the value-free LoadReport (packages/archive/src/load.ts)
  - barrel exports the CLI needs (openIndexPool, ArchiveIndexError, BlobCheckResult, SinkChoice, load types)
affects: [18-09]
tech-stack:
  added: []
  patterns: ["per-object transaction on one target client", "abort reasons rebuilt from names and counts only"]
key-files:
  created:
    - packages/archive/src/load.ts
    - packages/archive/src/load.test.ts
  modified:
    - packages/archive/src/index.ts
key-decisions:
  - "Any failure after the first createArchiveOrg write is state failed, before it refused (created flag is set just before the call)"
  - "IsDeleted for an active winner falls back to false when the cell is empty, so a damaged cell cannot hide a live row from SOQL"
requirements-completed: []
duration: 25min
completed: 2026-11-27
---

# Phase 18 Plan 08: loadArchive orchestration Summary

`loadArchive` runs the whole load: pre-flight without writes, org created in `loading`, winners streamed from the index and grouped per object and CSV, each CSV read once, coerced and written through the sink in one transaction per object, then census, blob check and `loaded` last. Failures return a `LoadReport` with state `refused` (nothing written) or `failed` (mode row `failed`); the report holds names and counts only.

## Commits
- 8c52520 feat(18-08): loadArchive orchestration with value-free LoadReport
- eb8d368 test(18-08): fixture load integration tests
- 18be0bc test(18-08): abort, refusal and adversarial-value load tests

## Verification
- `pnpm vitest run packages/archive/src/load.test.ts` on pglite: 16 passed, 1 skipped.
- Fixture numbers held without adjustment: 68 loaded, 3 deleted, 20 skipped versions, 0 ties, 0 rejected, blobs resolved = references.
- `pnpm build`, `pnpm lint` clean. Full `pnpm test`: 1323 passed, 1 failed, 6 skipped (the failure is the pre-existing flaky heap test, see Issues).
- Skipped locally: `copy_and_insert_sinks_load_identical_tables_from_the_fixture` (Postgres-only; no Postgres container running, none started). The COPY sink has therefore still never run on real Postgres; LOAD-07 stays unticked.
- Postgres leg of load.test.ts and sink.test.ts: NOT run.

## Deviations from Plan
- Test `an_index_with_two_org_ids_is_refused_without_org_id` builds the second org by inserting one `objects` row into a fresh `openFixtureIndex()` instead of `openIndexFromRows` (same effect, less hand-built data).
- `values_the_schema_cannot_hold...` picks a Picklist field that has a value set; the first picklist in the Contact header (no value set) cannot produce the picklist info.
- Requirement IDs not ticked (see below).

## Issues
- `csvstream.test.ts > heap_does_not_grow_with_row_count` (plan 05) fails in the full parallel run and passes alone (3 of 3) and in `pnpm vitest run packages/archive`. It also fails with `load.test.ts` excluded, so it is not caused by this plan; it measures heap peaks and is sensitive to load. Left unfixed (out of scope); worth loosening or isolating.
- Memory bound is as specified (largest single CSV's winner count plus one batch); not measured on a large backup.

## Requirements
LOAD-01..LOAD-08 are exercised on the fixture but none was ticked here: LOAD-07 needs the COPY sink on real Postgres, and the CLI surface (plan 09) is the user-facing half of the others.

## Known Stubs
None.

## Self-Check: PASSED
load.ts, load.test.ts, commits 8c52520, eb8d368, 18be0bc exist.
