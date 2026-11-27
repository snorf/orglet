---
phase: 18-archive-loader
plan: 07
subsystem: archive
tags: [archive, sink, copy, unnest, pglite]
requires: [18-01]
provides:
  - RowSink, insertSink, copySink, chooseSink, LOAD_BATCH_ROWS in packages/archive/src/sink.ts
affects: [18-08]
key-files:
  created:
    - packages/archive/src/sink.ts
    - packages/archive/src/sink.test.ts
decisions:
  - "chooseSink('auto') probes SELECT version() for PGlite; product code never references the test engine switch"
  - "COPY CSV always quotes non-NULL values, NULL is an empty unquoted field"
metrics:
  tasks: 2
  completed: 2026-11-27
---

# Phase 18 Plan 07: Row sinks Summary

Two interchangeable row sinks behind one interface: COPY FROM STDIN (csv) for real Postgres and a batched `INSERT ... SELECT * FROM unnest(...)` (one typed array per column) for pglite, chosen by a `version()` probe.

## Commits
- b2e7e39 feat(18-07): COPY and INSERT row sinks with sink probe and identity test (both tasks in one commit: the implementation and its tests are committed together so the commit is green)

## Verification actually run
- `pnpm exec vitest run packages/archive/src/sink.test.ts` on pglite: 3 passed, 1 skipped.
- eslint on both files: clean. `tsc -p tsconfig.test.json --noEmit`: no errors in sink files.
- `pnpm build` not run (forbidden in the parallel wave).

## NOT run locally
- `insert_sink_and_copy_sink_produce_identical_tables` was SKIPPED (Postgres-only, skip reason printed). No local Postgres container was running and none was started, so the COPY sink path (and the 6,000-row md5 equality of both sinks) has NOT been verified locally. It runs in the CI test-postgres job. The COPY path must not be considered verified until that job is green.
- Time type not covered: acme has no Time field (noted in the test).

## Tests
- insert_sink_round_trips_every_archive_type_and_null (Project__c; text with quotes, commas, newline, backslash, ÅÄÖ, emoji; numeric 4999.123456789012345678 and 1.0E3 -> 1000; boolean, date, timestamptz, all-NULL row)
- insert_sink_refuses_bytea_without_echoing_values (extra, not in plan)
- chooseSink_picks_insert_on_pglite_and_copy_on_postgres
- insert_sink_and_copy_sink_produce_identical_tables (skipped on pglite)

## Deviations from Plan
- Added one extra test (bytea refusal, no value echo). Tasks 1 and 2 share one commit. `pnpm build` verify replaced by tsc/eslint/vitest per wave rules.

## Known Stubs
None.

## Self-Check: PASSED
sink.ts, sink.test.ts and commit b2e7e39 exist.
