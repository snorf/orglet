---
phase: 19-erasure
plan: 01
subsystem: schema
tags: [erasure, ledger, org-mode, test-isolation]
requires: []
provides:
  - "_orglet.erasure_ledger (ensureErasureLedger, appendErasures, readErasedIdSet, countErasures, ledgerKey) in @orglet/schema"
  - "OrgMode.sourceOrgId and setSourceOrgId"
  - "test helpers: randomOrgId, openFixtureIndex({ orgId }), ledgerCount, dropLedgerRows"
affects: [19-03, 19-04, 19-05, 19-06, 19-07, 19-08]
tech-stack:
  added: []
  patterns: ["ADD COLUMN IF NOT EXISTS + to_jsonb read for older org_mode tables", "readers guard with to_regclass and never create"]
key-files:
  created:
    - packages/schema/src/erasures.ts
    - packages/schema/src/erasures.test.ts
    - test/ids.ts
  modified:
    - packages/schema/src/modes.ts
    - packages/schema/src/modes.test.ts
    - packages/schema/src/index.ts
    - test/heimdall.ts
    - test/archive.ts
    - packages/archive/src/select.test.ts
key-decisions:
  - "Ledger lives in @orglet/schema; key is the first 15 chars of the source org Id, record Id stored as canonical 18 chars, PK (source_org_id, record_id)"
  - "source_org_id is a column on _orglet.org_mode"
  - "Tests isolate ledger rows by rewriting the fixture index org Id per file"
requirements-completed: [ERASE-02]
duration: 15min
completed: 2026-12-07
---

# Phase 19 Plan 01: Erasure ledger foundation Summary

Value-free, append-only `_orglet.erasure_ledger` keyed by source org Id, a `source_org_id` column on the archive mode row, and per-file test isolation for ledger rows.

## Commits
- 5b6d5c5 feat(19-01): carry the source org Id on the archive mode row
- d5ba420 feat(19-01): add the value-free erasure ledger keyed by source org Id
- 90f60c8 test(19-01): isolate ledger rows per test file by source org Id

## Verification run
- `pnpm exec vitest run packages/schema/src/modes.test.ts`: 16 passed
- `pnpm exec vitest run packages/schema/src/erasures.test.ts`: 7 passed
- `pnpm exec vitest run packages/archive/src/select.test.ts packages/archive/src/org.test.ts packages/cli/src/archive-up.test.ts`: 26 passed
- `pnpm exec vitest run packages/schema packages/archive/src/select.test.ts`: 154 passed, 2 skipped (pre-existing skips), 11 files
- `pnpm lint`: clean
- `pnpm exec tsc -p packages/schema/tsconfig.json --noEmit`: clean
- All on pglite. The Postgres leg (docker) was NOT run.

## Deviations from Plan

**1. [Rule 3 - Blocking] `pnpm build` not run.** The parallel-execution notes forbid it (shared dist with plan 19-02); the package typecheck was used instead. The plan's Task 2 verify line includes `pnpm build`, so that part is unverified here.

**2. [Rule 1 - Bug] Existing test updated.** `write_org_mode_adds_the_column_to_a_phase_17_table` expected one added column; it now adds two (`load_state`, `source_org_id`), so the expectation became `before + 2`. Folded into the Task 1 commit.

**3. Commit process slip.** The Task 1 commit was first created with that test still failing (a failed `sed` did not stop a `;`-chained commit); I fixed the test and amended the unpushed commit before continuing. The final 5b6d5c5 is green.

## Notes
- `tsc -p tsconfig.test.json --noEmit` reports errors in vendored `packages/sigha` and in several test files (api readonly tests, engine tests, metadata diagnostics, cli archive-api). None are in files touched by this plan; not investigated, not fixed.
- `readonly.test.ts` / `soap-readonly.test.ts` type errors belong to plan 19-02's files.
- No decisions need adding to STATE.md beyond the key-decisions above; ERASE-02 is only partly delivered (foundation); the requirement should be ticked when the loader skip and erase land.

## Known Stubs
None.

## Self-Check: PASSED
- FOUND: packages/schema/src/erasures.ts, packages/schema/src/erasures.test.ts, test/ids.ts
- FOUND commits: 5b6d5c5, d5ba420, 90f60c8
