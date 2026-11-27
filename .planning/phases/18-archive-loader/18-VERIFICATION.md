---
phase: 18-archive-loader
verified: 2026-11-27T00:00:00Z
status: human_needed
score: 4/5 success criteria verified; criterion 4 (COPY vs INSERT identical tables) unverified on Postgres
human_verification:
  - test: "Run the two Postgres-only sink-equivalence tests against a real Postgres 16 (the user starts it: pnpm db:up)"
    expected: "insert_sink_and_copy_sink_produce_identical_tables (packages/archive/src/sink.test.ts) and copy_and_insert_sinks_load_identical_tables_from_the_fixture (packages/archive/src/load.test.ts) run (not skipped) and pass"
    why_human: "Both are skipped on pglite; the pg-copy-streams COPY sink has never executed. Needs the repo's Postgres env var (see .env.example) set, then: pnpm exec vitest run packages/archive/src/sink.test.ts packages/archive/src/load.test.ts"
  - test: "Memory bound on a large backup"
    expected: "RSS/heap flat while loading a multi-GB CSV; blobcheck's grouped ContentVersion key query does not blow up"
    why_human: "Only a synthetic heap test (csvstream.test.ts heap_does_not_grow_with_row_count, passes on pglite) exists; no large-backup measurement"
---

# Phase 18: Archive Loader Verification Report

**Goal:** `orglet archive load` turns a Heimdall index plus object store into a populated archive org without losing or inventing data
**Status:** human_needed (no code gaps found; the Postgres COPY leg is unexecuted)
**Re-verification:** No

## Verification actually run
Read-only: `pnpm exec vitest run packages/archive packages/cli/src/archive-load.test.ts packages/cli/src/load-report.test.ts packages/schema/src/modes.test.ts` gave 25 files, 211 passed, 2 skipped. The 2 skipped are exactly the two Postgres-only sink tests. No Postgres was touched. Build, lint and the full suite were run by the orchestrator and not repeated here.

## Success criteria

| # | Truth | Status | Evidence |
|---|-------|--------|----------|
| 1 | Fixture load gives latest version of each record, Ids 15 to 18, documented tie order, reload identical | VERIFIED | load.test.ts `latest_version_of_every_record_is_loaded_with_ids_normalised_to_18`, `load_reset_load_gives_identical_table_hashes`; select.ts ORDER BY (version, deleted, live period, csv_id, id); select.test.ts `tie_order_is_version_then_deleted_then_live_period_then_csv_id_then_id` |
| 2 | `--as-of` persisted; `_deleted` only via queryAll; prefixes reconciled before any write, conflict aborts | VERIFIED | `as_of_loads_latest_version_not_after_date_and_persists_it`, `deleted_winner_row_is_invisible_to_query_and_visible_to_queryall`, `a_key_prefix_conflict_aborts_before_any_table_or_row_exists`; load.ts:262 calls preflightKeyPrefixes before writing; preflight.test.ts |
| 3 | Coerce Bulk CSV; unrepresentable rows, lacking columns, dangling refs counted as UNSUPPORTED:archive-*, never echo values | VERIFIED (dangling only at unit level) | coerce.test.ts, plan.test.ts, `values_the_schema_cannot_hold_are_counted_and_never_echoed`, census.test.ts `dangling_references_are_counted_per_object_and_field_and_never_nulled`; census wired at load.ts:379. No end-to-end load test asserts an archive-dangling-reference warning (minor) |
| 4 | Memory flat; COPY and INSERT sinks give identical tables, proved by test | PARTIAL / UNVERIFIED | Streaming: csv-parse reader with back-pressure tests and a heap-growth test pass. The identical-tables proof exists as tests, but both are skipped on pglite and have never run |
| 5 | Report per object (loaded, deleted, skipped, dangling, blobs); --summary/--json; non-zero abort; no values | VERIFIED | load-report.test.ts, cli archive-load.test.ts (`summary_mode_...`, `json_mode_prints_one_parseable_document`, `strict_turns_warnings_into_exit_1`, `no_cell_value_or_record_id_appears_in_any_output_mode`), load.test.ts `the_abort_report_carries_no_cell_value` |

## Requirements

| ID | Verdict | Proving tests | Tick |
|----|---------|---------------|------|
| LOAD-01 | Satisfied. The ordering is (version, deleted, live period, csv_id, id) rather than the literal "(period, version, csv_id, row)" in the text; it is documented in README and the plan, so the text should be updated to match | load.test.ts latest_version..., load_reset_load..., select.test.ts; cli `the_fixture_loads_from_an_s3_compatible_endpoint` for the S3 store | already ticked |
| LOAD-02 | Satisfied | `as_of_loads_latest_version_not_after_date_and_persists_it`; modes.test.ts | already ticked |
| LOAD-03 | Satisfied | `deleted_winner_row_is_invisible_to_query_and_visible_to_queryall` | can be ticked |
| LOAD-04 | Satisfied | `a_key_prefix_conflict_aborts_before_any_table_or_row_exists`, preflight.test.ts | can be ticked |
| LOAD-05 | Satisfied | coerce.test.ts, plan.test.ts, `values_the_schema_cannot_hold_are_counted_and_never_echoed` | already ticked |
| LOAD-06 | Satisfied. Census anti-join counts per object and field, soft-deleted parents are not dangling, and rows are kept as written. Covered at unit level; the end-to-end warning is not asserted | census.test.ts (5 tests), load-report.test.ts | can be ticked |
| LOAD-07 | NOT yet provable. Single-pass streaming, batched sink and the INSERT sink are verified on pglite. The "both sinks produce identical tables" part has never executed; the memory part rests on a synthetic heap test only | sink.test.ts and load.test.ts (skipped) | leave unticked until the Postgres run passes |
| LOAD-08 | Satisfied | load-report.test.ts, archive-load.test.ts | already ticked |

All eight IDs appear in the 18-0N PLAN frontmatter and in REQUIREMENTS.md; none are orphaned.

## Project constraints
- UNSUPPORTED:<area> convention: used throughout load.ts and the census. OK.
- Value-free output: asserted by the no-leak and abort-report tests. OK.
- Tele2 names: none found in README, packages/archive, packages/cli/src, test or examples. OK.
- README non-affiliation notice: present (README.md:12). OK.
- New dependencies: csv-parse (MIT), pg-copy-streams (MIT), @aws-sdk/client-s3 (Apache-2.0). OSI-licensed. OK.
- Conformance suites (jsforce, python) were not re-run. Residual risk, since packages/api/src/routes/misc.ts and the modes code changed.

## Gaps
None blocking in code. Open items:
1. The COPY sink and the sink-equivalence tests have never run on real Postgres (LOAD-07 and criterion 4).
2. Memory is unmeasured on a large backup, and blobcheck fetches grouped ContentVersion keys in one query.
3. There is no end-to-end test of the archive-dangling-reference warning through `loadArchive` (info only).
4. The LOAD-01 tie-order text in REQUIREMENTS.md does not match the implemented order.

_Verifier: Claude (gsd-verifier)_
