---
phase: 18-archive-loader
plan: 05
subsystem: archive
tags: [archive, csv, streaming, csv-parse]
requires: [18-01]
provides:
  - readBulkCsv (async generator, header first, strict and value-free errors)
  - ArchiveCsvReason extended with malformed and too-large
affects: [18-loader (CSV read path)]
tech-stack:
  added: []
  patterns: [csv-parse behind a byte-guard Transform; csv-parse messages never surfaced]
key-files:
  created:
    - packages/archive/src/csvstream.ts
    - packages/archive/src/csvstream.test.ts
  modified:
    - packages/archive/src/csv.ts
key-decisions:
  - "Stray quote mid-field is strict (malformed), unlike parseBulkCsv"
  - "Lone CR in an unquoted non-last cell is kept (csv-parse), only a trailing CR on the last cell of a record is carriage-return"
requirements-completed: [LOAD-07]
duration: 15min
completed: 2026-11-27
---

# Phase 18 Plan 05: Guarded streaming CSV reader Summary

`readBulkCsv` streams a Bulk 2.0 CSV through csv-parse with back-pressure and the guards that make it as strict as `parseBulkCsv` (empty, missing final newline, CR, ragged, unterminated quote, record cap), with errors that carry a line and a fixed reason only.

## Tests run
- `vitest run csvstream.test.ts csv.test.ts`: 11 passed, none skipped (heap test ran with gc available).
- Differential test covers every fixture CSV and 12 edge cases, each as one chunk and as 1-byte chunks.
- eslint on the three files clean; tsc (tsconfig.test.json) shows no errors in them. `pnpm build` was not run (shared dist, per instructions).

## Pinned divergences from parseBulkCsv
1. BOM stripped by readBulkCsv (kept in first header cell by parseBulkCsv).
2. Stray quote mid-field: `malformed` vs literal.
3. Lone CR in unquoted non-last cell: kept vs `carriage-return`.

Known limitation (not pinned by a test): a quoted last cell ending in CR is flagged carriage-return, because array mode cannot tell it from a CRLF file. parseBulkCsv accepts it. Strict side, unlikely in Salesforce output.

## Deviations from Plan
- [Rule 1] First commit included a lint error in the test (no-base-to-string); fixed in a follow-up commit.
- The plan's `pnpm build` verify was replaced by vitest, eslint and tsc per the parallel-execution rules.

## Commits
- c1e4940 feat(18-05): guarded streaming Bulk CSV reader with differential tests
- 1391678 test(18-05): satisfy no-base-to-string lint in csvstream test

## Known Stubs
None.

## Self-Check: PASSED
