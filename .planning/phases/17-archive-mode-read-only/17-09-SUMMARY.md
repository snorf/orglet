---
phase: 17-archive-mode-read-only
plan: 09
subsystem: cli
tags: [archive, up, startup, row-count, integration]
requires: ["17-04", "17-05", "17-06", "17-07", "17-08"]
provides:
  - "prepareUp: exported, in-process testable start-up of orglet up; mode read first, archive branch"
  - "archive-up.test.ts: load, up, up row-count guard and start-up invariants"
  - "archive-api.test.ts: end-to-end archive app incl. VersionData from FsBlobStore"
affects: [17-10 conformance, 18 loader]
tech-stack:
  added: []
  patterns: ["connect first, mode decides admission vs freeze; unreachable DB falls back to the old output order (A-11)"]
key-files:
  created: [packages/cli/src/archive-up.test.ts, packages/cli/src/archive-api.test.ts]
  modified: [packages/cli/src/main.ts]
key-decisions:
  - "A-11: when the database is unreachable, up prints admission warnings, validates --key-prefixes, then the two connection lines, exactly as before"
  - "Archive banner mode line is `archive (as of <asOf>[, not loaded])` / `archive (no as-of date[, not loaded])`"
  - "App type is ReturnType<typeof createApiServer> and logger type ApiOptions[\"logger\"]: fastify is not a cli dependency"
requirements-completed: [ARCH-03, ARCH-04]
duration: 40min
completed: 2026-11-21
---

# Phase 17 Plan 09: Archive-aware `orglet up` Summary

`orglet up` now reads the persisted org mode before any mode-dependent step and starts an archive org without writing any data: no bootstrap, no `__mdt` sync, no backfill, no admission, additive-only migration, a read-only filesystem blob store and the mode passed to the API.

## Commits
- 219d086 feat(17-09): orglet up reads the org mode first and starts archive orgs read-only
- 25a2bce test(17-09): load, up, up row-count guard and archive start-up invariants
- 8bf4d77 test(17-09): end-to-end archive app through prepareUp

## What was built
- `prepareUp(c, opts)` in `packages/cli/src/main.ts` (exports `Common`, `UpOptions`, `PreparedOrg`); `up` calls it, then listens and prints the banner (live output unchanged, plus a `mode` line only for archive). `readKeyPrefixFile` extracted with the same two error lines.
- Order inside prepareUp: load build, connect, `readOrgMode` (line 219), refuse `--import` on archive (exit 1, nothing written), `freezeSchema` or `admitFormulaRollups`, key prefixes, `migrate` (`archive: true` for archive), then the live or archive branch.
- Acceptance check: `bootstrapOrg(`, `seedCustomMetadata(` and `backfillFormulaRollups(` (main.ts lines 259, 263, 273) all lie inside the `if (mode.mode === "live")` block (starts line 258). The `admitFormulaRollups(build)` on the success path (line 228) is after `readOrgMode` (219); the one at line 208 is the unreachable-database fallback only.
- Archive branch uses `readArchiveIdentity`, `planCustomMetadataSeed` plus `customMetadataDrift`/`cmdtDriftWarning` (one counted warning, no write), `prepareBulk` (bookkeeping only), `DmlEngine({ mode: "archive", asOf, blobs: new FsBlobStore(...) })`, `createApiServer({ ..., orgMode: mode })`.

## Verification (actual numbers)
- `pnpm build` clean, `pnpm lint` clean.
- Full `pnpm test` (pglite, ORGLET_DATABASE_URL unset): 85 files passed, 1206 tests passed, 4 skipped, 0 failed (previous 1192 passed / 4 skipped; +8 archive-up, +6 archive-api).
- archive-up.test.ts (8): first and second up leave every org table and org-scoped `_orglet` table count unchanged; second run reports `0 change(s) applied`; no schema-drop/narrow/notnull/fk/rollup-formula warning; no admin user; `force` keeps `weighted_amount__c` and `total_budget__c`; `--import` returns 1 with the exact error and unchanged counts; an added Account text field becomes an empty column with no warning; removing a seeded cmdt record gives exactly one `archive-cmdt-drift` warning and unchanged `__mdt` counts; live up bootstraps the admin and logs the change count and custom metadata line; unreachable DB prints the same two error lines.
- archive-api.test.ts (6): synthetic reader login and `/id`, only the backup user in `SELECT Id FROM User`; filter/order on frozen formula and roll-up fields, parent formula traversal, `calculated: true`; Account POST gives 403 `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE`; Bulk ingest creation 403 and no job listed; Bulk query completes; VersionData for every ContentVersion (fixture blobs, a shared checksum, one row without ContentDocumentId, the binary png) is 200 with Content-Length equal to the body size, MD5 equal to Checksum and byte-exact; absent blob gives 404 plus `blob-missing` log; tampered blob gives 200 plus `blob-checksum` log.

## Deviations from Plan
- Tasks 2 and 3 tests were written after Task 1 in separate commits (the plan lists them as separate tasks); no tests were attached to the Task 1 commit beyond the existing CLI suites (75 tests green at that point).
- The drift test removes a `Support_Tier.*` record: the first file alphabetically, `Retired_Type.Old`, belongs to a type absent from the retrieve and is never seeded, so removing it produced no drift (test bug found and fixed, not a product bug).
- `fastify` is not a CLI dependency, so the plan's stated fallback types were used.

## Requirements
- Ticked ARCH-03: archive `up` writes no data (row-count test over two ups, `force`, `--import` refusal), no bootstrap/`__mdt` sync/backfill/admission, login works with a synthetic session (archive-api test).
- Ticked ARCH-04: frozen formula and roll-up columns are selectable, filterable, orderable and traversable through the running archive app, describe says `calculated: true`, and the next `up` (also with `--force`) reports no schema-drop or schema-narrow.
- Left open ARCH-01: the requirement says the mode is persisted by `archive load` (Phase 18 loader); only `up`/`check`/status reading is proven here. ARCH-02: plan 17-10 (SDK-level conformance) still follows.

## Not verified
- No real `orglet up` process was started and nothing was run against the local Docker Postgres; proof is in-process on pglite via `prepareUp`. The `listen`, banner and signal handling lines in `up` are exercised only by existing code paths, not by a new test.
- The archive banner `mode`/`user` lines are not asserted by a test.

## Known Stubs
None.

## Self-Check: PASSED
