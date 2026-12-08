---
phase: 19-erasure
plan: 08
subsystem: docs
tags: [erasure, readme, phase-gate, postgres]
requires: ["19-06", "19-07"]
provides:
  - "README documentation of orglet archive erase and its limits"
  - "Phase 19 gate results on pglite and Postgres 16 (twice)"
affects: []
key-files:
  created: []
  modified:
    - README.md
    - .planning/phases/19-erasure/19-VALIDATION.md
key-decisions:
  - "README erasure documentation lives as a bullet with sub-bullets in the Archive mode section, matching its style"
requirements-completed: []
duration: 25min
completed: 2026-12-07
---

# Phase 19 Plan 08: README and phase gate Summary

README now documents `orglet archive erase` (dry run default, `--confirm-erase`, reason/operator rules, Id input, cascade, what remains, the append-only ledger with manual correction SQL, `--org-id` for older archives); the full suite is green on pglite and twice on Postgres 16 with no ledger leftovers.

## Commits

- 09e0162 docs(19-08): document orglet archive erase and its limits
- e150cae docs(19-08): record phase gate results and mark validation complete

## Phase gate

| Leg | Command | Result | Duration |
|-----|---------|--------|----------|
| build | `pnpm build` | exit 0 | seconds |
| lint | `pnpm lint` | exit 0 | ~8 s |
| pglite | `pnpm test` | exit 0; 103 files; 1398 passed, 6 skipped, 0 failed | 160 s |
| Postgres 16 run 1 | `ORGLET_DATABASE_URL=postgres://orglet:orglet@localhost:5433/orglet pnpm test` | exit 0; 103 files; 1403 passed, 1 skipped, 0 failed | 202 s |
| Postgres 16 run 2 | same | exit 0; 103 files; 1403 passed, 1 skipped, 0 failed | 191 s |

Ledger rows (`"_orglet"."erasure_ledger"`, read with node/pg): before run 1 the table was absent (0 rows); after run 1: 0; after run 2: 0. Counts equal, no leftover rows. No existing database objects were dropped.

Skips (all conditional, pre-existing): pglite 6 = Postgres-only cases (prefixes concurrent reconcile, load copy/insert sink comparison, sink comparison in sink.test, 36 MiB file upload memory, bulk concurrent ensure, backend-compat two open transactions); Postgres 1 = `bulk job storage > drop_before_the_tables_exist_returns_zero`. No `.skip` was added.

## Deviations from Plan

None - plan executed exactly as written. No fix commits, no retries, no flakes.

## Unverified / notes

- The README flag list was checked against `packages/cli/src/main.ts`, `ERASE_*_PATTERN` in `packages/archive/src/erase.ts`, the ledger DDL, and the `/orglet/status` `erased` field; the manual-correction SQL was not executed.
- `tsc -p tsconfig.test.json` was not run (not a gate).
- REQUIREMENTS.md not touched (orchestrator reconciles ERASE-01, ERASE-02).

## Known Stubs

None.

## Self-Check: PASSED

README.md contains the required strings (counts 1, 1, 2 for the verify greps); commits 09e0162 and e150cae exist; 19-VALIDATION.md has `nyquist_compliant: true`.
