---
phase: 19-erasure
plan: 05
subsystem: archive
tags: [erasure, hard-delete, cascade, ledger, transaction]
requires: ["19-01", "19-02", "19-03"]
provides:
  - "eraseArchive(pool, build, options): EraseReport, the single-transaction irreversible erase"
  - "parseEraseIds, ArchiveEraseError, ERASE_NOTICES, ERASE_REASON_PATTERN, ERASE_OPERATOR_PATTERN"
affects: [19-06, 19-07, 19-08]
tech-stack:
  added: []
  patterns: ["TEMP TABLE ON COMMIT DROP plan inside one transaction", "never-throws report with sanitised abort reason", "injected purgeBulkJobs"]
key-files:
  created:
    - packages/archive/src/erase.ts
    - packages/archive/src/erase.test.ts
  modified:
    - packages/archive/src/index.ts
key-decisions:
  - "Source org Id comes from the mode row; --org-id only for archives loaded before Phase 19 and is written back by a real run; a mismatch is refused"
  - "Dry run and real run share one transaction path; dry run ends in ROLLBACK"
  - "Refusals carry a hint (cascade | org-id | none) for the CLI"
  - "Content objects are never cascade parents; ContentDocumentLink can still be a cascade child"
requirements-completed: []
duration: 25min
completed: 2026-12-07
---

# Phase 19 Plan 05: Erase engine Summary

`eraseArchive` plans, refuses or executes an irreversible hard delete in one Postgres transaction outside DmlEngine: rows, value-free ledger, source org Id write-back and Bulk purge commit together or not at all.

## Commits
- 6fa359d feat(19-05): add the archive erase engine and Id-list parser
- 3e3e67c test(19-05): prove archive erase on the loaded fixture

## Exported API (packages/archive/src/erase.ts, re-exported from index.ts)
- `parseEraseIds(args: readonly string[], fileText?: string): ParsedEraseIds` (`{ ids: EraseInputId[]; duplicates }`, throws ArchiveEraseError, messages name positions only)
- `eraseArchive(pool: Pool, build: BuildResult, options: EraseOptions): Promise<EraseReport>`; never throws
- `EraseOptions { orgSchema; ids: readonly EraseInputId[]; duplicates?; cascade; dryRun; reason?; operator?; orgId?; purgeBulkJobs(db: Queryable, orgSchema): Promise<number> }`
- `EraseReport { version: 1; state: "planned"|"erased"|"refused"|"failed"; cascade; objects: EraseObjectReport[]; blockingChildren; references; bulkJobsPurged: number|null; duplicates; notices; totals; abort: { reason; hint: "cascade"|"org-id"|"none" } | null }`
- `EraseObjectReport { object; named; cascaded; erased; notPresent; ledgered; alreadyLedgered }`
- `ArchiveEraseError`, `ERASE_NOTICES`, `ERASE_REASON_PATTERN`, `ERASE_OPERATOR_PATTERN`, types `EraseInputId`, `ParsedEraseIds`
- CLI exit: planned and erased succeed; refused and failed fail.

## Verification run (pglite, no Docker)
- `pnpm vitest run packages/archive/src/erase.test.ts`: 16 passed (5 parser, 11 integration)
- `pnpm build`: clean; `pnpm lint`: clean (both after the final edit)
- `pnpm vitest run packages/archive` (run before the last two small fixes, a type-only change and a BOM escape in a test): 23 files, 205 passed, 2 skipped; erase.test.ts re-run afterwards: 16 passed
- Postgres (docker) leg not run. Temp table with ON COMMIT DROP works on pglite-socket.

## Deviations from Plan
- **Two commits instead of three.** Parser, engine and index live in one file; the parser tests were written together with the integration tests, so commit 1 is erase.ts + index.ts and commit 2 is erase.test.ts (no red-only commit).
- **[Rule 1] Type fix** (`PoolClient` instead of `Awaited<ReturnType<Pool["connect"]>>`, which resolved to `void | PoolClient`) before the first commit; lint error for a literal BOM in the test source fixed with a `U+FEFF escape` escape.
- **`__mdt` refusal test** uses a second archive org built from `conformance/cmdt-check/project` (examples/acme has no custom metadata type), calling `eraseArchive` directly with that project's build.
- No changes to REQUIREMENTS.md (orchestrator reconciles ERASE-01/02).

## Known Stubs
None.

## Self-Check: PASSED
- FOUND: packages/archive/src/erase.ts, packages/archive/src/erase.test.ts
- FOUND commits: 6fa359d, 3e3e67c
