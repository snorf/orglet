---
phase: 17-archive-mode-read-only
plan: 08
subsystem: archive
tags: [archive, org-creation, blob-store, test-helper]
requires: ["17-01", "17-02", "17-03"]
provides:
  - "createArchiveOrg, readArchiveIdentity, customMetadataDrift, cmdtDriftWarning, ArchiveOrgError (@orglet/archive)"
  - "FsBlobStore: read-only filesystem BlobStore (@orglet/archive)"
  - "CustomMetadataSeedOptions.dryRun (@orglet/engine)"
  - "test/archive.ts: createTestArchiveOrg, insertRows, tableCounts, dropTestArchiveOrg, FIXTURE_STORE"
affects: [17-09 up wiring, 18 loader]
tech-stack:
  added: []
  patterns: ["mode row first, loaded_at last", "invalid blob key takes the 404 path"]
key-files:
  created:
    - packages/archive/src/org.ts
    - packages/archive/src/org.test.ts
    - packages/archive/src/fsblobs.ts
    - packages/archive/src/fsblobs.test.ts
    - test/archive.ts
  modified:
    - packages/archive/package.json
    - packages/archive/tsconfig.json
    - packages/archive/src/index.ts
    - packages/cli/package.json
    - packages/cli/tsconfig.json
    - packages/engine/src/seed.ts
    - pnpm-lock.yaml
key-decisions:
  - "createArchiveOrg refuses a non-empty schema or an existing archive mode row (A-7)"
  - "__mdt seed in an archive is stamped with ARCHIVE_READER.userId (A-10); drift diagnostic area archive-cmdt-drift, counts only (A-6d)"
  - "FsBlobStore.open answers undefined for invalid/null/missing keys (A-12)"
requirements-completed: []
duration: 20min
completed: 2026-11-21
---

# Phase 17 Plan 08: Archive org creation and filesystem blob store Summary

`createArchiveOrg` writes the archive mode row first, then reconciles key prefixes, creates the constraint-free archive DDL and seeds `__mdt` rows once (no bootstrap rows); `FsBlobStore` serves blobs read-only from a local mirror of the backup store.

## Commits
- 40c253d chore(17-08): package wiring and seed dry-run
- ea488f2 feat(17-08): createArchiveOrg, identity reader, cmdt drift, test helper
- 188c0d1 feat(17-08): read-only filesystem blob store

## Verification
- `pnpm exec vitest run packages/archive packages/engine` (pglite, ORGLET_DATABASE_URL unset): 31 files, 327 tests passed, 0 failed. New: org.test.ts 6 tests, fsblobs.test.ts 4 tests; seed.test.ts (19) green after the dry-run change.
- `pnpm exec eslint packages/archive/src packages/engine/src test`: clean.
- NOT run: `pnpm build` (forbidden in this parallel run; the orchestrator builds once after the wave) and full-repo `pnpm lint`. Project-reference wiring and type-correctness under `tsc -b` are therefore unverified (vitest and type-aware eslint passed).
- `pnpm install --offline` changed only the `packages/archive` and `packages/cli` importer entries in `pnpm-lock.yaml`.

## Deviations from Plan
- The plan's Task 1 verify line includes `pnpm build`; skipped per the parallel-execution rules (see above).
- The "mode row precedes the DDL" behaviour is covered by statement order in org.ts (writeOrgMode line 41, migrate line 43) plus a test that a schema with only the mode row reads as archive and not loaded; there is no fault-injection test of a crash between the two steps.
- Fixture project for the ACME cases is `examples/acme` (frozen Weighted_Amount__c); the cmdt cases use `conformance/cmdt-check/project`.

## Requirements
ARCH-01, ARCH-03, ARCH-04 left open: the creation function exists but `up` wiring (plan 09) and the loader (Phase 18) are what make them fully true.

## Known Stubs
None.

## Self-Check: PASSED
