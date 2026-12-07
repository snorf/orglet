---
phase: 19-erasure
verified: 2026-12-07T00:00:00Z
status: passed
score: 4/4 success criteria verified
re_verification: false
gaps: []
---

# Phase 19: Erasure Verification Report

**Phase Goal:** A data subject's records can be permanently removed from an archive org, and stay removed after a reload
**Status:** passed (no gaps, no human-verification blockers)
**Re-verification:** No, initial verification

## Observable Truths (ROADMAP success criteria)

| # | Truth | Status | Evidence |
|---|-------|--------|----------|
| 1 | `archive erase --id/--ids-file` (+ `--cascade`, `--dry-run`) hard-deletes; invisible to query and queryAll | VERIFIED | `packages/archive/src/erase.ts` runs `DELETE FROM <org>.<table>` on one transaction client, outside DmlEngine. Dry run ends in ROLLBACK. Test `an_erased_record_is_gone_from_query_and_queryall_and_no_other_row_changes` (erase.test.ts) runs real `runQuery` with and without `includeDeleted`, asserts the Id is absent, and asserts md5 hashes of all other rows and tables are unchanged. It fails if the delete became a soft delete or touched other rows. Also covered: recycle-bin rows, cascade, refusal without cascade, dry-run writes nothing, rollback on failure. |
| 2 | No HTTP path erases; `emptyRecycleBin` and Bulk `hardDelete` refused | VERIFIED | `readonly.test.ts`: Bulk ingest `hardDelete` gives 403 with the read-only code, no job row and the record is intact. SOAP `emptyRecycleBin` gives 403 and the soft-deleted row is still present and visible to queryAll. No REST emptyRecycleBin route is registered (route-list test). No imports of `eraseArchive` in `packages/api`; it is only called from `packages/cli/src/main.ts`. |
| 3 | Ledger in `_orglet` (object, Id, timestamp, reason, operator), no erased values, survives `reset` | VERIFIED | `packages/schema/src/erasures.ts`: `_orglet.erasure_ledger` with source_org_id, record_id, object_name, erased_at, reason, operator, org_schema, PK (source_org_id, record_id); no value column; append-only (ON CONFLICT DO NOTHING, no UPDATE/DELETE anywhere). `reset` only drops the org schema and named `_orglet` rows. The CLI test `the_ledger_survives_reset_and_a_cli_reload_skips_the_erased_record` runs `reset --drop-prefixes --confirm-archive-reset` and asserts the ledger count is still 1. Tests also assert the ledger column set (`the_ledger_has_no_column_for_record_values`, `the_ledger_row_holds_ids_and_bookkeeping_only`). |
| 4 | Reload from unchanged backup skips ledgered Ids | VERIFIED | `load.ts` `withoutErased` filters the winner stream before any CSV is read (15-char key match). `a_reload_after_reset_does_not_bring_erased_records_back_in_any_org_schema` (erase-residue.test.ts) does cascade erase, reset, reload into the same and a different org schema, and asserts rows are absent in every base table, exact per-object skip counts, and the ledger count. Load-side tests cover 15/18-char spelling and other-org isolation. Would fail if the skip were removed. |

**Score:** 4/4

## Requirements Coverage

| Requirement | Plans | Status | Evidence |
|---|---|---|---|
| ERASE-01 | 19-01, 19-05, 19-06, 19-07, 19-08 | SATISFIED | Criteria 1 and 2 |
| ERASE-02 | 19-02, 19-03, 19-04, 19-05, 19-06, 19-07, 19-08 | SATISFIED | Criteria 3 and 4 |

Both IDs appear in PLAN frontmatter and in REQUIREMENTS.md (lines 98 and 102; traceability rows 229-230 still Pending, which the orchestrator will reconcile). No orphaned requirements for Phase 19.

## CONTEXT decisions D-01..D-19

All honoured. Spot-checked in code: D-01 and D-02 (cascade closure via `childRelationships(...).cascadeDelete`, refusal with per-object counts without `--cascade`), D-03 (reference counts, rows untouched), D-04 (Content* never expanded, notice printed), D-05 and D-06 (delete only, notice), D-07 (`dropBulkJobs` on the transaction client, all jobs of the org), D-08 (no VACUUM, notice), D-09 and D-16 (reason and operator mandatory, patterns), D-10 (real run needs `--confirm-erase`), D-11 (not-present Ids ledgered; unknown prefix aborts before any write), D-12 (idempotent), D-13 (see below), D-14 (keyed by 15-char source org Id, org_schema informational, `--org-id` once for older archives and written back to the mode row), D-15 (no removal path), D-17 (no value column), D-18 (load reports per-object ledger skips, in `--summary` and `--json` and as info; `check` and `/orglet/status` show a count). The Claude's-discretion items (refuse live and not-loaded orgs, one transaction) are implemented. The D-19 number given in the task was not separately enumerated in the CONTEXT excerpt read; no deviation was found.

## Output and error-path review for Ids and values (D-13)

- Input errors name `--id argument N` / `line N of --ids-file`, never the value.
- `eraseArchive` never throws; abort reasons go through `sanitizeError`, which reduces pg errors to SQLSTATE plus table, column and constraint names.
- `archiveErase` in the CLI prints only the report (counts and object and field names), a fixed message for an unreadable file (error code only), and a generic `archive erase failed (<ErrorName>)` for anything unexpected. It does not echo `--reason`, `--operator` or the file path.
- `appendErasures` rejects a non-canonical Id without echoing it.
- Test `no_output_contains_an_erased_id_or_value` runs 7 flows (dry-run, summary, json, refused, real, repeat) and asserts that neither the 15- or 18-character Id, nor a marker value, nor the reason appears. No leak path found.
- `/orglet/status` returns a count only; the read is wrapped in try/catch and falls back to null.

## Erase reachability over HTTP

`eraseArchive` and the ledger writers (`ensureErasureLedger`, `appendErasures`) are not referenced from `packages/api` (the API only calls `countErasures`, which is read-only, and `dropBulkJobs`, which is reachable only through the CLI erase and reset). No new route. Bulk `hardDelete` and SOAP `emptyRecycleBin` are refused by the existing read-only gate, with new regression tests.

## Behavioral spot-check

Scoped run on pglite: erase, erase-residue, CLI archive-erase, erase-report, schema erasures, api readonly, soap-readonly, status, archive load. Result: 9 files, 83 passed, 1 skipped (a Postgres-only copy-sink comparison, pre-existing). The full suite was already run per 19-VALIDATION.md and was not repeated.

## Anti-patterns

None blocking. No TODO or stub paths found in the new files.

## Observations (not gaps)

- Residual-risk items are documented in output notices and README by design: frozen derived values on other rows, Postgres dead tuples and WAL, blobs in the backup store, and the advice to stop `orglet up` during an erase (a Bulk query job running concurrently could store a result after the purge). These are accepted decisions (D-06, D-08, D-04), not defects.
- `ctx.orgMode` in the server is a startup snapshot, but the erased count is read per request, so it is not stale.

## Human Verification Required

None required for the goal. Optional: a manual run of `orglet archive erase` against a real Postgres and S3-backed backup (already covered by the Postgres 16 runs recorded in 19-VALIDATION.md).

---

_Verified: 2026-12-07_
_Verifier: Claude (gsd-verifier)_
