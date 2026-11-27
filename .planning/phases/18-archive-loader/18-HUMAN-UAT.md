---
status: partial
phase: 18-archive-loader
source: [18-VERIFICATION.md]
started: 2026-11-27T17:21:03Z
updated: 2026-11-27T22:34:08Z
---

## Current Test

[awaiting human testing]

## Tests

### 1. COPY and INSERT sinks produce identical tables on real Postgres 16
expected: With Postgres running (`pnpm db:up`) and `ORGLET_DATABASE_URL` set as in `.env.example`, `pnpm exec vitest run packages/archive/src/sink.test.ts packages/archive/src/load.test.ts` runs (does not skip) and passes both `insert_sink_and_copy_sink_produce_identical_tables` and `copy_and_insert_sinks_load_identical_tables_from_the_fixture`. LOAD-07 is ticked only after this.
result: passed (2026-11-27, local Postgres 16: both identity tests ran and passed; full suite on Postgres 1344 passed, 1 skipped)

### 2. Loader memory stays bounded on a large backup
expected: Loading a large archive keeps memory near the documented bound (largest CSV's winner count plus one batch); the blob check's single grouped ContentVersion query does not dominate.
result: [pending]

## Summary

total: 2
passed: 1
issues: 0
pending: 1
skipped: 0
blocked: 0

## Gaps
