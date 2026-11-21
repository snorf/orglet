---
phase: 17-archive-mode-read-only
verified: 2026-11-21T17:10:00Z
status: human_needed
score: 4/4 success criteria verified (automated); 3 human checks open
human_verification:
  - test: "Open the built-in UI (packages/api/ui/index.html) against a running archive org"
    expected: "Header shows mode archive and the as-of date; a live org shows live"
    why_human: "UI indicator was never run in a browser (status endpoint itself is tested)"
  - test: "Start a real `orglet up` process on an archive org (twice), then Ctrl-C"
    expected: "Listen line, banner and clean signal shutdown; no row-count change"
    why_human: "Row-count proof runs in-process via prepareUp; listen/banner/signal lines of up have no new test"
  - test: "Re-run conformance/archive-readonly (jsforce and simple-salesforce legs)"
    expected: "5/5 each, exactly one request per refused call"
    why_human: "Executor-reported (17-10-SUMMARY), not independently re-run"
---

# Phase 17: Archive Mode & Read-Only Verification Report

**Phase Goal:** An org can be marked archive, refuses every write, and starts without writing a single row
**Re-verification:** No, initial
**Independent evidence:** 13 targeted test files, 132 tests passed on Node 22/pglite (readonly, soap-readonly, status, frozen-audit, all of packages/cli, soql frozen, archive-ddl, engine frozen). Orchestrator's full run: build and lint clean, 1206 passed, 4 skipped. Conformance 14/14 is executor-reported only.

## Observable Truths

| # | Truth (ROADMAP SC) | Status | Evidence |
|---|---|---|---|
| 1 | Mode persisted in `_orglet`; `up` reads it; no flag starts archive writable; check, status endpoint, UI show mode and as-of | VERIFIED (UI human) | `writeOrgMode` in packages/archive/src/org.ts:41 (createArchiveOrg); `readOrgMode` at packages/cli/src/main.ts:219; `--import` refused on archive (main.ts:221, test "--import is refused"); no flag re-enables writes; `mode:` line in check (main.ts:118); `/orglet/status` in status.test.ts; README:166 |
| 2 | All writes 403 with one real code; reads keep working; SDKs surface without retry; table-driven test covers every non-GET route | VERIFIED (SDK legs executor-reported) | readonly.ts ROUTE_CLASSES (22 entries, 14 write) + fail-closed hook (unclassified falls through to refusal). readonly.test.ts: registered routes must equal table (both directions, stale and unclassified fail); every write route answers 403 + `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE`, row counts unchanged, executor spy 0 calls; Bulk ingest create/batches/patch/delete are in the write set; composite and composite/batch subrequests give 403 per subrequest; retrieve, Bulk query, query, queryAll, describe, limits stay 200; 401 precedes refusal. soap-readonly.test.ts covers create/update/upsert/delete/undelete/emptyRecycleBin/merge (emptyRecycleBin exists only as SOAP, no REST route). Conformance jsforce.mjs and sf_readonly.py assert `requests === 1` through a counting proxy (no retry) |
| 3 | `up` on archive writes no data; second `up` leaves every table's row count unchanged; synthetic admin login | VERIFIED (real process human) | archive-up.test.ts "first and second up change no table's row count": tableCounts (test/archive.ts) counts every base table of the org schema plus every `_orglet` table with `org_schema`; compares counts0, counts1, counts2; asserts `0 change(s) applied` and no drop/narrow/notnull/fk/rollup-formula warnings; also bootstrap, `__mdt`, backfill skipped (main.ts:285-292). Login via ARCHIVE_READER (archive-session.test.ts) |
| 4 | Frozen formula/roll-up: selectable, filterable, orderable, never recomputed, describe `calculated: true`, no schema-drop/narrow | VERIFIED | soql/engine/metadata frozen.test.ts, frozen-audit.test.ts (formula-site gate), archive-api.test.ts:147-158 (filter, sort, parent traversal, `calculated: true`), archive-up.test.ts "force never drops frozen columns" |

**Score:** 4/4

## Requirements Coverage

| Req | Plans | Status | Note |
|---|---|---|---|
| ARCH-01 | 01, 06, 07, 08, 09, 10 | Phase-17 part SATISFIED; checkbox left open | see recommendation |
| ARCH-02 | 02, 05, 09, 10 | SATISFIED | ticked |
| ARCH-03 | 03, 06, 07, 08, 09 | SATISFIED | ticked |
| ARCH-04 | 01, 03, 04, 08, 09, 10 | SATISFIED | ticked |

No orphaned IDs: REQUIREMENTS.md maps only ARCH-01..04 to Phase 17 and all appear in plan frontmatter.

## Verdicts on the requested points

1. **ARCH-01.** Text: mode "persisted in `_orglet` by `archive load` and read by `up`". Everything Phase 17 can own is delivered: persisted table and `writeOrgMode` (via createArchiveOrg, the D-16 seam with no user CLI), `up` reads it first, import refused and no override, check/status/UI show mode and as-of. The only undelivered clause is that the *user-facing `archive load` command* writes it, which is Phase 18 (D-16 says no CLI creates an archive org in this phase). Recommendation: **keep the box open as a Phase 18 dependency, but record a note**: "Phase 17 delivered persistence, read-by-up, no-override, check/status/UI; `archive load` (LOAD-*) is the remaining writer." This is a correct deferral, not a Phase 17 gap. Ticking now would overclaim; if you prefer clean ticking, split into ARCH-01a/01b. The traceability row "Pending" is consistent with this.
2. **Status endpoint.** D-20 in 17-CONTEXT.md decides `/orglet/status` outside `/services`, leaving `/limits` untouched; SC1's "limits/org-info endpoint" and ARCH-01's "(or org info)" are satisfied under that reading. Unauthenticated and `source` returned: recorded as A-5 in 17-07-SUMMARY and in README:166 with a warning about secrets (blob-store config never shown). Note D-20 itself lists `source` but does not state "unauthenticated"; that part is only in 17-07 (A-5) and the README, which is acceptable.
3. **SC2 test.** Real and fail-closed (see truth 2). One nuance: the 14-route "write" count is pinned in the test, so adding a route forces a classification. SDK legs assert exactly one request per refused call (jsforce create/update/delete, simple-salesforce same).
4. **SC3.** Test exists and counts every table. No real `orglet up` process was started; the proof goes through `prepareUp`. Listen, banner and signal handling are unchanged live-path code but the archive branch around them (main.ts:285-298) has no process-level test: listed as a human check, low risk.
5. **SC4.** Verified as listed. Note ARCH-04 "text formulas use text, numeric unconstrained numeric" is covered by archive-ddl.test.ts.
6. **Named assumptions.** 403 status: 17-02, 17-05, 17-09 SUMMARY and README. `text` Id/reference columns: README:165 (and 17-03 SUMMARY). `archive-schema-kept`: 17-03 SUMMARY and README:165. `UnexpectedErrorFault` detail element: 17-05 SUMMARY only (no README mention; it is a SOAP fault detail, minor, optional README note). Describe filterable/sortable unchanged: 17-04 SUMMARY (A-2) and README:164. UI indicator never browser-tested: human item.
7. **Constraints.** Status code is a real Salesforce StatusCode, no `UNSUPPORTED:` marker by design (a state, not a missing feature; recorded in errors.ts); 17-02 SUMMARY states the HTTP 403 is a choice, not a documented real-org behaviour, consistent with "no real-org diffing". Live-org behaviour pinned unchanged ("live org registers no guard", live up test, live SOAP writes answer as before). No "-force" naming found. Additive-drift and cmdt drift use `archive-*` areas.

## Anti-Patterns

None blocking found in the verified files (targeted scan not exhaustive).

## Gaps Summary

No gaps. Open items are human checks (UI in browser, real `up` process, conformance re-run) and the ARCH-01 checkbox, which is a deliberate Phase 18 dependency.

---
_Verified: 2026-11-21T17:10:00Z_
_Verifier: Claude (gsd-verifier)_
