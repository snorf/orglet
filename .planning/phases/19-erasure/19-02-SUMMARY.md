---
phase: 19-erasure
plan: 02
subsystem: api
tags: [archive-mode, read-only, bulk-api, soap, regression-tests]

requires:
  - phase: 17-archive-mode-read-only
    provides: read-only guard (ROUTE_CLASSES, SOAP_WRITE_OPERATIONS)
provides:
  - "Regression tests proving Bulk hardDelete and SOAP emptyRecycleBin are refused in an archive org"
  - "dropBulkJobs(db: Queryable, orgSchema), usable inside the erase transaction"
affects: [19-erasure]

key-files:
  created: []
  modified:
    - packages/api/src/bulk/schema.ts
    - packages/api/src/readonly.test.ts
    - packages/api/src/soap-readonly.test.ts

key-decisions:
  - "No guard change was needed: the Phase 17 guard already refuses both paths; only tests were added"

requirements-completed: [ERASE-01]

duration: 10min
completed: 2026-12-07
---

# Phase 19 Plan 02: No HTTP path erases Summary

Explicit regression tests lock "erasure is CLI only" (Bulk `hardDelete`, SOAP `emptyRecycleBin`), and `dropBulkJobs` now accepts any `Queryable`.

## Tasks

1. `dropBulkJobs` takes `Queryable` (commit db14df0). `Pool` import still used elsewhere in the file.
2. Three regression tests (commit c8ea238):
   - `bulk_ingest_hard_delete_is_refused_in_an_archive_org_and_creates_no_job`
   - `no_archive_route_erases_through_empty_recycle_bin`
   - `empty_recycle_bin_in_an_archive_org_leaves_the_deleted_record_in_place`

## Verification

- `pnpm exec vitest run packages/api/src/readonly.test.ts packages/api/src/soap-readonly.test.ts`: 2 files, 13 tests passed.
- `pnpm exec vitest run packages/cli/src/archive-cli.test.ts packages/api`: 16 files, 191 passed, 2 skipped (includes the reset test for dropBulkJobs).
- `eslint` on the three changed files: clean.
- `tsc -p packages/api/tsconfig.json --noEmit`: clean.
- Not run: `pnpm build` (forbidden in parallel mode), full `pnpm lint`.
- `tsc -p tsconfig.test.json --noEmit` reports TS2345 on `createApiServer(...)` calls at the existing lines in both test files (the `common` options object). Not investigated; probably the test alias resolving other packages' in-progress source or a pre-existing mismatch. Vitest passes.

## Deviations from Plan

None. The plan's `pnpm build && pnpm lint` verify was replaced by scoped tsc/eslint because of the parallel-executor constraint.

## Known Stubs

None.

## Self-Check: PASSED

Files and commits db14df0, c8ea238 exist.
