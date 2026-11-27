---
phase: 18-archive-loader
plan: 09
subsystem: cli
tags: [archive, cli, report, readme]
requires: [18-08]
provides:
  - "orglet archive load" subcommand (--index/ORGLET_ARCHIVE_INDEX_URL, --store, --s3-endpoint, --as-of, --org-id, --sink, --strict, --summary, --json)
  - pure load report formatter (formatLoadReport, formatLoadSummary, summariseLoadReport)
  - README "Archive mode (read-only)" documents loading, versions/ties, report areas, aborts, memory
affects: []
tech-stack:
  added: []
  patterns: ["output modes mirror check; stderr carries warning: lines and abort errors; index URL never printed"]
key-files:
  created:
    - packages/cli/src/load-report.ts
    - packages/cli/src/load-report.test.ts
    - packages/cli/src/archive-load.test.ts
  modified:
    - packages/cli/src/main.ts
    - README.md
key-decisions:
  - "Verdict line uses a plain ASCII hyphen (report.ts output is ASCII)"
  - "Index and target connection failures print fixed text plus the pg error code only, never the URL or err.message"
requirements-completed: [LOAD-01, LOAD-02, LOAD-05, LOAD-08]
duration: 35min
completed: 2026-11-27
---

# Phase 18 Plan 09: archive load CLI Summary

`orglet archive load` loads a Heimdall backup from the command line with check-like output (default, `--summary`, `--json`, `--strict`), exits 1 on a refused or failed load with the reset hint, and a no-leak test proves no cell value, record Id or URL reaches stdout or stderr in any mode.

## Commits
- 524098a feat(18-09): pure formatter for the archive load report
- a08697a feat(18-09): orglet archive load subcommand with check-like report modes
- d8874c8 docs(18-09): document orglet archive load, tie order and reset-then-reload
- 1a5b65b test(18-09): load the fixture through the S3 stub via the CLI

## Verification (real runs, pglite)
- `pnpm build`: exit 0. `pnpm lint`: exit 0.
- `pnpm test`: 98 files passed; 1339 passed, 6 skipped (baseline 1324 / 6 / 96 files).
- `tsc -p tsconfig.test.json`: no errors in files I created or changed. One pre-existing error remains in `packages/cli/src/archive-api.test.ts(126,58)` (untouched).

## Skipped locally (all Postgres-only, no Postgres container running, none started)
1. `copy_and_insert_sinks_load_identical_tables_from_the_fixture` (load.test.ts): COPY sink vs INSERT sink on real Postgres.
2. `insert_sink_and_copy_sink_produce_identical_tables` (sink.test.ts): same, 6,000 rows.
3. `reconcileKeyPrefixes > concurrent ...`: pglite-socket serialises connections.
4. `large upload > 36 MiB ...`: pglite WASM memory dominates RSS.
5. `backend compatibility > two open transactions ...`: pglite single queue.
6. `bulk job storage > concurrent_ensure_does_not_fail`: pglite serialises connections.
Phase-gate legs NOT run: the Postgres leg (`pnpm db:up` + `ORGLET_DATABASE_URL=...`), `pnpm archive-fixture:check`, `pnpm typecheck:scripts`, conformance suites (jsforce/python harnesses).

## Requirements (proof, ticked?)
- LOAD-01 (index + store, latest version, 15->18 Ids): load.test.ts `latest_version_of_every_record_is_loaded_with_ids_normalised_to_18`; archive-load.test.ts `archive_load_loads_the_fixture_and_reports_per_object` and `the_fixture_loads_from_an_s3_compatible_endpoint` (directory and S3 stub). Ticked. Real S3 never exercised (stub only).
- LOAD-02 (--as-of, persisted): load.test.ts as-of test (nothing later than the bound, counts match index); CLI passes `--as-of` through (no CLI-level as-of test). Ticked.
- LOAD-05 (lenient coercion, uncoercible/column diagnostics value-free): coerce.test.ts, load.test.ts `values_the_schema_cannot_hold_are_counted_and_never_echoed`, CLI `no_cell_value_or_record_id_appears_in_any_output_mode`. Ticked.
- LOAD-08 (report, --summary/--json, exit non-zero, no values): load-report.test.ts (3), archive-load.test.ts summary/json/strict/failed/no-leak cases. Ticked.
- LOAD-03, LOAD-04, LOAD-06: covered by plan 08 tests (deleted winner visible only via queryAll, prefix pre-flight, dangling census) but not in this plan's requirements list; not ticked by me.
- LOAD-07: NOT ticked. The COPY sink and the identical-tables tests have never run (Postgres-only). Only the pglite INSERT path and the streaming reader are proven.
- ARCH-01: not ticked here (Phase 17 requirement; left to the orchestrator/verifier).

## Deviations from Plan
- Added one test not in the plan: `the_fixture_loads_from_an_s3_compatible_endpoint` (CLI load through `test/s3stub.ts`) and `an_unknown_archive_subcommand_is_refused`.
- README Files bullet gained "(or an S3 bucket, see Loading)" so it no longer contradicts the Loading bullet.
- The abort error/hint is printed in every output mode on stderr, after the JSON document with --json (as the plan specified).

## Notes
- A pg `DeprecationWarning` ("client.query() when the client is already executing a query") appears in pglite-backed runs; its stack is pg-pool connect against pglite-socket, not code from this plan.
- Memory bound is not measured on a large backup.

## Known Stubs
None.

## Self-Check: PASSED
Files exist (load-report.ts, load-report.test.ts, archive-load.test.ts); commits 524098a, a08697a, d8874c8, 1a5b65b exist.
