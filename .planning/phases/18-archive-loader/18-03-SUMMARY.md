---
phase: 18-archive-loader
plan: 03
subsystem: archive
tags: [heimdall, postgres, pglite, key-prefixes, cursor]
requires:
  - phase: 16-archive-fixture
    provides: examples/acme-archive index.sql and renderIndexSql
provides:
  - streamWinners cursor with the documented total tie order (one REPEATABLE READ snapshot)
  - resolveOrgId, readCsvPaths, observedKeyPrefixes, failedBackupRuns, openIndexPool
  - deriveKeyPrefixMapping, readPersistedKeyPrefixes, preflightKeyPrefixes (pure, no writes)
  - test/heimdall.ts (index in its own pglite instance)
affects: [18-08 loader]
tech-stack:
  added: []
  patterns: ["index read through DECLARE CURSOR with validated inlined literals", "second pglite instance for the index"]
key-files:
  created:
    - packages/archive/src/select.ts
    - packages/archive/src/select.test.ts
    - packages/archive/src/preflight.ts
    - packages/archive/src/preflight.test.ts
    - test/heimdall.ts
  modified: []
key-decisions:
  - "Cursor query inlines the org Id (regex-validated) and as-of bound (safe integer) because DECLARE takes no bind parameters"
  - "Ambiguous org Ids are refused with a count only; org Ids are never printed"
patterns-established:
  - "Pre-flight mirrors reconcileKeyPrefixes input construction without touching packages/schema"
requirements-completed: []
duration: 25min
completed: 2026-11-27
---

# Phase 18 Plan 03: Index reading and key-prefix pre-flight Summary

**Winner selection done in one windowed SQL query streamed through a read-only REPEATABLE READ cursor, plus a pure key-prefix pre-flight that aborts on conflicts before any write.**

## Accomplishments
- Fixture index yields 68 winners, 3 deleted, 20 skipped versions, no ties; order is (objectName, csvId, id).
- Tie order verified on hand-built rows: deleted first, live over Archive- period, later period, higher csv_id, Id; 15 and 18 character spellings collapse to one winner.
- As-of bound, null csv_id, early-break connection release, batching, and org-Id refusal are covered.
- Pre-flight derives prefixes from index Ids, rejects two prefixes per object and disagreement with persisted rows, and reads persisted rows without creating `_orglet`.

## Task Commits
1. Task 1: index helper and winner cursor - 2e06c75
2. Task 2: key-prefix pre-flight - c9d9bad

## Deviations from Plan
- Tie case (d) uses an 18-character and a 15-character spelling of one Id, because the index primary key (org_id, period, id, version) forbids two rows with identical Id, period and version.
- `requirements-completed` left empty and LOAD-01..04 not ticked: this plan delivers only the index-reading half; the loader (plan 08) completes them.

## Verification
- `pnpm exec vitest run packages/archive/src/select.test.ts packages/archive/src/preflight.test.ts`: 15 passed.
- eslint on the five files: clean. `tsc -p tsconfig.test.json --noEmit` showed no errors in these files (full `pnpm lint` and `pnpm build` not run, per parallel-execution rules).
- `packages/schema/src/prefixes.ts` unchanged.

## Known Stubs
None.

## Self-Check: PASSED
