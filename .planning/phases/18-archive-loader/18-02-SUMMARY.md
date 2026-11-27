---
phase: 18-archive-loader
plan: 02
subsystem: archive
tags: [archive, coerce, csv, loader]
requires: []
provides:
  - archiveCoerce / isCalendarDate (lenient Bulk CSV cell coercion)
  - planCsvColumns / CsvColumnPlan (per-header column classification)
affects: [18-08]
tech-stack:
  added: []
  patterns: ["values are strings or null, sinks cast by column SQL type", "issue tags carry no cell content"]
key-files:
  created:
    - packages/archive/src/coerce.ts
    - packages/archive/src/coerce.test.ts
    - packages/archive/src/plan.ts
    - packages/archive/src/plan.test.ts
  modified: []
key-decisions:
  - "Only normalizeDatetime and normalizeId are shared with the engine; coerceValue untouched (D-18)"
  - "Not exported from the barrel; plan 08 owns that edit"
requirements-completed: [LOAD-01, LOAD-05]
duration: 12min
completed: 2026-11-27
---

# Phase 18 Plan 02: Lenient coercer and CSV column plan Summary

Lenient Bulk 2.0 cell coercion (NULL plus value-free issue tag, no calendar roll-over, numerics kept as strings) and per-CSV header classification into matched, derived, lacking and duplicate columns.

## Tasks

1. archiveCoerce: commit e4da53f (40 tests)
2. planCsvColumns: commit c287bc7 (7 tests, incl. every fixture CSV header under examples/acme-archive/store)

## Deviations from Plan

None in behaviour. Test detail: the fixture walk skips `Period=0/files/` because it holds blob body files (`item,price`), not object exports; object map lookups use lower-cased keys (OrgSchemaImpl convention).

## Verification

- `pnpm vitest run` on both test files: 47 passed.
- eslint on the four files: clean.
- `git diff --stat packages/engine`: empty.
- Full `pnpm lint` and tsc were not run (shared working tree with parallel executors).

## Known Stubs

None.

## Self-Check: PASSED
