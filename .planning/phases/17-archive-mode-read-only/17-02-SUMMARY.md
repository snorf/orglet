---
phase: 17-archive-mode-read-only
plan: 02
subsystem: engine
tags: [archive, read-only, dml, errors]
requires: []
provides:
  - READ_ONLY_STATUS_CODE and readOnlyArchive() (one constant, one factory, HTTP 403)
  - DmlEngine mode/asOf options with a fail-closed guard on every DML entry point
affects: [17-05 api hook, 17-06+ cli wiring]
tech-stack:
  added: []
  patterns: [refuse-first guard, default-off mode option]
key-files:
  created: [packages/engine/src/readonly.test.ts]
  modified: [packages/engine/src/errors.ts, packages/engine/src/engine.ts, packages/engine/src/index.ts]
key-decisions:
  - "Read-only refusal is DmlError INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE, httpStatus 403, no UNSUPPORTED marker"
  - "Archive + importMode throws at construction; importMode can never bypass the refusal"
requirements-completed: []
duration: 15min
completed: 2026-11-21
---

# Phase 17 Plan 02: Engine read-only guard Summary

An archive-mode `DmlEngine` throws one 403 `DmlError` from insert, update, upsert, delete, undelete and `backfillFormulaRollups` before the pool, hooks or validation are touched.

## Commits
- 64eb8e7 feat(17-02): refuse every DML call in an archive engine with one 403 status code

## Verification
- `pnpm exec vitest run packages/engine` (pglite): 19 files, 248 tests passed (includes 4 new in readonly.test.ts).
- `pnpm exec eslint packages/engine/src`: clean.
- `pnpm build` was NOT run (parallel executor shares dist/), so the full tsc -b build is unverified; vitest and type-aware eslint passed.

## Status-code provenance (flag for Johan)
The code is a real Salesforce StatusCode per restforce's public list; its HTTP status is not publicly documented. 403 is the discuss-phase choice. Change in one line (`READ_ONLY_STATUS_CODE` / the `403` in `readOnlyArchive`).

## Requirements
ARCH-02 left open: this plan is only the engine layer; the API-level refusal (route/composite/bulk/SOAP) comes in later plans.

## Deviations from Plan
None - plan executed as written.

## Known Stubs
None.

## Self-Check: PASSED
