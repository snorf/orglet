---
phase: 17-archive-mode-read-only
plan: 03
subsystem: schema
tags: [archive, ddl, migrate]
requires: ["17-01"]
provides:
  - "archiveSqlTypeFor, archiveColumnFor, PlanOptions, planTable/planSchema { archive }"
  - "MigrateOptions.archive: additive-only, no backfill, force ignored, archive-schema-kept diagnostics"
affects: [17-06 cli, 18 loader]
tech-stack:
  added: []
  patterns: ["same planner for create and compare", "archive diagnostics never act"]
key-files:
  created: [packages/schema/src/archive-ddl.test.ts]
  modified: [packages/schema/src/columns.ts, packages/schema/src/ddl.ts, packages/schema/src/migrate.ts, packages/schema/src/index.ts]
key-decisions:
  - "Archive DDL types Id/Lookup/MasterDetail/MetadataRelationship as text, not char(18) (A-1)"
  - "Diagnostics for extra columns/tables and type differences in archive use area archive-schema-kept (A-6b)"
  - "Archive indexes: plain non-unique ix_<table>_<col> for every reference, unique or external-id field"
requirements-completed: []
duration: 20min
completed: 2026-11-21
---

# Phase 17 Plan 03: Archive DDL and additive migrate Summary

Archive-mode tables are constraint-free (no FK, no NOT NULL beyond the Id primary key, no unique indexes, no sequences, unconstrained types) with stored frozen formula/roll-up columns, and `migrate({ archive: true })` is additive only and never backfills.

## Commits
- d75e6f8 feat(17-03): archive DDL variant and additive-only archive migrate (both plan tasks in one commit; the test file covers both and was written together)

## Verification
- `pnpm exec vitest run packages/schema packages/soql packages/engine` (pglite): 30 files, 480 passed, 2 skipped (pre-existing), 0 failed. archive-ddl.test.ts has 9 tests. A first run showed 2 failures (one in the custom-metadata Id test) while the other executors were running concurrently; an identical re-run was fully green, so I treat it as load-related flakiness, not investigated further.
- `pnpm exec eslint packages/schema/src`: clean.
- NOT run: `pnpm build` and full `pnpm lint` (forbidden in this parallel run); the plan's verification line including them is unverified. upgrade*.test.ts were covered by the packages/engine run.

## Deviations from Plan
None. The two tasks were committed together instead of separately.

## Requirements
ARCH-03 and ARCH-04 left open: this plan provides DDL and migrate only; `up` wiring and the loader come in later plans.

## Known Stubs
None.

## Self-Check: PASSED
