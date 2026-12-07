---
phase: 19-erasure
plan: 03
subsystem: archive
tags: [erasure, ledger, loader, report]
requires: ["19-01"]
provides:
  - "archive load skips records listed in the erasure ledger (withoutErased between streamWinners and groupsOf)"
  - "LoadReport.ledgerSkipped and LoadTotals.ledgerSkipped; info area archive-ledger-skipped"
  - "sourceOrgId written on the archive mode row by createArchiveOrg / the loader"
  - "packages/archive/src/sanitize.ts sanitizeError (package-internal, shared by load and erase)"
affects: [19-04, 19-05]
tech-stack:
  added: []
  patterns: ["JS filter over the read-only index winner stream", "ledger read once in pre-flight"]
key-files:
  created:
    - packages/archive/src/sanitize.ts
  modified:
    - packages/archive/src/load.ts
    - packages/archive/src/org.ts
    - packages/archive/src/load.test.ts
    - packages/cli/src/load-report.ts
    - packages/cli/src/load-report.test.ts
key-decisions:
  - "Match key is the first 15 characters of the index Id against 15-character ledger keys, case-sensitive"
  - "Skips are info only (never warnings), so --strict and the exit code are unaffected"
  - "A ledgered winner of an unmodelled or __mdt object counts as ledger-skipped, since the filter runs before object resolution"
requirements-completed: []
duration: 15min
completed: 2026-12-07
---

# Phase 19 Plan 03: Loader honours the erasure ledger Summary

Re-running `archive load` from an unchanged backup drops ledgered records before any CSV is read; skips are reported per object as info counts, and the loader records the index org Id on the mode row.

## Commits
- 92b13a7 feat(19-03): skip ledgered records in archive load and record the source org Id
- effd72c test(19-03): prove the loader skips ledgered records
- c95c045 feat(19-03): show records skipped by the ledger in the load summary

## Verification run (all on pglite)
- `pnpm exec vitest run packages/archive/src/load.test.ts packages/archive/src/org.test.ts` after task 1: 23 passed, 1 skipped (pre-existing)
- `pnpm exec vitest run packages/archive/src/load.test.ts`: 21 passed, 1 skipped (5 new erasure-ledger tests)
- `pnpm exec vitest run packages/cli/src/load-report.test.ts packages/cli/src/archive-load.test.ts`: 17 passed
- `pnpm exec vitest run packages/archive`: 22 files, 189 passed, 2 skipped
- `pnpm lint` (eslint .): clean
- `pnpm exec tsc -p packages/archive/tsconfig.json --noEmit`: clean

## Deviations from Plan
- **pnpm build not run** (forbidden in parallel mode); the package typecheck and lint were used instead. The plan's verify lines include `pnpm build`; that part is unverified here.
- The cli package was not typechecked separately (it resolves `@orglet/archive` through dist, which was not rebuilt); its tests ran through the source alias.
- The Postgres (docker) leg was not run.

## Known Stubs
None.

## Self-Check: PASSED
- FOUND: packages/archive/src/sanitize.ts
- FOUND commits: 92b13a7, effd72c, c95c045
