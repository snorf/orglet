---
phase: 17-archive-mode-read-only
plan: 04
subsystem: soql, engine, api
tags: [archive, frozen-fields, formulas, rollups]
requires: ["17-01", "17-02", "17-03"]
provides:
  - "SOQL treats frozen formula/roll-up fields as ordinary columns (select, WHERE, ORDER BY, GROUP BY, parent path)"
  - "FormulaRegistry and RollupRegistry skip frozen fields"
  - "frozen-audit.test.ts: allow-list gate over formula/isVirtual sites"
affects: [17-10 README]
tech-stack:
  added: []
  patterns: ["single isComputed predicate, grep-gated"]
key-files:
  created:
    - packages/soql/src/frozen.test.ts
    - packages/engine/src/frozen.test.ts
    - packages/api/src/frozen-audit.test.ts
  modified:
    - packages/soql/src/compile.ts
    - packages/engine/src/formulas.ts
    - packages/engine/src/rollups.ts
key-decisions:
  - "Audit gate counts matching lines per file against an ALLOWED map; soql has no entry"
requirements-completed: []
duration: 15min
completed: 2026-11-21
---

# Phase 17 Plan 04: Frozen formulas in SOQL and registries Summary

In a frozen schema formula and roll-up fields are stored columns: SOQL selects, filters, orders and groups them (also through a parent relationship), the formula and roll-up registries never compile or maintain them, and stored values stay put when input rows change. Live behaviour is unchanged (`UNSUPPORTED:soql-formula` still thrown and pinned).

## Commits
- 2a6cb74 feat(17-04): SOQL treats frozen formulas as stored columns (3 `isComputed` sites, 7+ tests in soql/frozen.test.ts)
- 51c22dc feat(17-04): formula and roll-up registries skip frozen fields (5 tests in engine/frozen.test.ts against archive DDL on pglite)
- 2abedf5 test(17-04): audit gate and describe calculated pin (4 tests)

## Verification
- `pnpm exec vitest run packages/soql packages/engine packages/api/src/frozen-audit.test.ts`: 24 files, 372 passed, 0 failed, 0 skipped.
- `eslint packages/soql/src packages/engine/src packages/api/src/frozen-audit.test.ts`: clean.
- Gate sanity check: appending `const x = (f: { formula?: string }) => f.formula !== undefined;` to packages/soql/src/shape.ts made the audit test fail with the classify message; reverted (git checkout), working tree clean for that file.
- NOT run: `pnpm build`, full `pnpm test` / `pnpm lint` (forbidden in this parallel run); the plan's final verification line is therefore unverified. The rest of packages/api tests were not run by me.

## Deviations from Plan
**1. [Process] First soql commit contained a failing assertion.** A shell chain committed before my test fix (`SUM(` vs the compiler's lowercase `sum(t0.`); I fixed the test and amended the (unpushed) commit before any further work. Final 2a6cb74 is green.

## Notes
- A-2 stands: describe filterable/sortable for frozen fields equal the live values (pinned in the audit test); README documentation belongs to plan 10.
- Audit counts: describe 1, engine 1, coerce 2, rollups 1, formulas 1, store 1, columns 3, schema/rollup 2.

## Requirements
ARCH-04 left open: the stored/never-recomputed read path is done, but the loader (phase 18) and the end-to-end check are outstanding.

## Known Stubs
None.

## Self-Check: PASSED
