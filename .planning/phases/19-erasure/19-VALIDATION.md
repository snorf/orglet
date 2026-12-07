---
phase: 19
slug: erasure
status: complete
nyquist_compliant: true
wave_0_complete: true
created: 2026-12-07
---

# Phase 19 — Validation Strategy

> Per-phase validation contract for feedback sampling during execution.

---

## Test Infrastructure

| Property | Value |
|----------|-------|
| **Framework** | vitest ^3.2 (root `vitest.config.ts`, `@orglet/*` aliased to `src/index.ts`) |
| **Config file** | `vitest.config.ts` |
| **Quick run command** | `pnpm vitest run packages/archive/src/erase.test.ts` (pglite, no Docker) |
| **Full suite command** | `pnpm build && pnpm lint && pnpm test` (pglite); phase gate also `ORGLET_DATABASE_URL=postgres://orglet:orglet@localhost:5433/orglet pnpm test` after `pnpm db:up` |
| **Estimated runtime** | ~30 seconds quick, several minutes full |

---

## Sampling Rate

- **After every task commit:** Run `pnpm vitest run packages/archive/src/erase.test.ts` plus the touched package's test file, and `pnpm lint`
- **After every plan wave:** Run `pnpm build && pnpm lint && pnpm test` on pglite
- **Before `/gsd:verify-work`:** Full suite must be green on pglite and on Postgres 16; run the Postgres suite twice in a row to catch leftover ledger rows (the ledger is cross-schema)
- **Max feedback latency:** 60 seconds

---

## Per-Task Verification Map

Task IDs `19-PP-Tn` = plan PP, task n. Wave 0 test files are created by the task that implements the behaviour (TDD inside the plan); the isolation helper (`openFixtureIndex({ orgId })`, plan 01 wave 1) precedes every test that writes ledger rows.

| Task ID | Plan | Wave | Requirement | Test Type | Automated Command | File Exists | Status |
|---------|------|------|-------------|-----------|-------------------|-------------|--------|
| 19-01-T1 | 19-01 | 1 | ERASE-02 | unit | `pnpm vitest run packages/schema/src/modes.test.ts` — `source_org_id` round trip, Phase 18 table still reads, `setSourceOrgId` fills once | ✅ file exists; new cases | ✅ green |
| 19-01-T2 | 19-01 | 1 | ERASE-02 | unit | `pnpm vitest run packages/schema/src/erasures.test.ts` — ledger DDL, idempotent append, 15-char org key, reader guard, no value column, `countErasures` | ❌ W0 (created by task) | ✅ green |
| 19-01-T3 | 19-01 | 1 | ERASE-02 | integration | `pnpm vitest run packages/archive/src/select.test.ts` — `openFixtureIndex({ orgId })` isolation helper (Pitfall 1) | ✅ file exists; new case | ✅ green |
| 19-02-T1 | 19-02 | 1 | ERASE-01 | build | `pnpm build && pnpm lint` — `dropBulkJobs(db: Queryable)` | ✅ | ✅ green |
| 19-02-T2 | 19-02 | 1 | ERASE-01 | integration | `pnpm vitest run packages/api/src/readonly.test.ts packages/api/src/soap-readonly.test.ts` — Bulk `hardDelete` and SOAP `emptyRecycleBin` refused, data unchanged | ⚠️ files exist; hardDelete case new | ✅ green |
| 19-03-T1 | 19-03 | 2 | ERASE-02 | build + regression | `pnpm build && pnpm vitest run packages/archive/src/load.test.ts packages/archive/src/org.test.ts` | ✅ | ✅ green |
| 19-03-T2 | 19-03 | 2 | ERASE-02 | integration | `pnpm vitest run packages/archive/src/load.test.ts` — reload skips ledgered Ids (exact, 15 vs 18 chars, fully ledgered object, foreign org ignored), `ledgerSkipped` reported, sourceOrgId recorded | ⚠️ file exists; new cases | ✅ green |
| 19-03-T3 | 19-03 | 2 | ERASE-02 | unit | `pnpm vitest run packages/cli/src/load-report.test.ts packages/cli/src/archive-load.test.ts` — `erased-skipped` in summary, no names | ✅ | ✅ green |
| 19-04-T1 | 19-04 | 2 | ERASE-02 | integration | `pnpm vitest run packages/api/src/status.test.ts` — `erased` count on `/orglet/status`, never Ids | ⚠️ file exists; new case | ✅ green |
| 19-04-T2 | 19-04 | 2 | ERASE-02 | CLI integration | `pnpm vitest run packages/cli/src/archive-cli.test.ts` — `check --json` `orgMode.erased`, text line | ⚠️ file exists; new case | ✅ green |
| 19-05-T1 | 19-05 | 3 | ERASE-01 | unit | `pnpm vitest run packages/archive/src/erase.test.ts -t parseEraseIds` — `--id`/`--ids-file` parsing, position-only errors, reason/operator patterns | ❌ W0 (created by task) | ✅ green |
| 19-05-T2 | 19-05 | 3 | ERASE-01, ERASE-02 | build | `pnpm build && pnpm lint` — eraseArchive pipeline compiles | ❌ W0 | ✅ green |
| 19-05-T3 | 19-05 | 3 | ERASE-01, ERASE-02 | integration | `pnpm vitest run packages/archive/src/erase.test.ts` — hard delete invisible to query/queryAll, refusal without cascade, recursive cascade, dry run, one transaction (forced failure), absent Id ledgered, idempotent re-run, refusals, `--org-id` fallback; also the pglite TEMP-table smoke check | ❌ W0 | ✅ green |
| 19-06-T1 | 19-06 | 4 | ERASE-01, ERASE-02 | integration | `pnpm vitest run packages/archive/src/erase-residue.test.ts` — reload after reset into same and other schema, Bulk purge (D-07), Content rows (D-04), cascade cycle, frozen roll-up unchanged | ❌ W0 | ✅ green |
| 19-06-T2 | 19-06 | 4 | ERASE-01, ERASE-02 | integration | `pnpm vitest run packages/archive/src/erase-residue.test.ts` — generic leftover scan: erased Id and marker absent outside the ledger and counted lookups | ❌ W0 | ✅ green |
| 19-07-T1 | 19-07 | 4 | ERASE-01 | unit | `pnpm vitest run packages/cli/src/erase-report.test.ts` — counts-only formatting, summary without names | ❌ W0 | ✅ green |
| 19-07-T2 | 19-07 | 4 | ERASE-01 | build + regression | `pnpm build && pnpm lint && pnpm vitest run packages/cli/src/main.test.ts packages/cli/src/archive-cli.test.ts` | ✅ | ✅ green |
| 19-07-T3 | 19-07 | 4 | ERASE-01, ERASE-02 | CLI integration | `pnpm vitest run packages/cli/src/archive-erase.test.ts` — dry run default, reason/operator required, ids-file line numbers, refusals, ledger survives reset, CLI reload skips, output hygiene | ❌ W0 | ✅ green |
| 19-08-T1 | 19-08 | 5 | ERASE-01, ERASE-02 | docs | `grep -c "orglet archive erase" README.md` | ✅ | ✅ green |
| 19-08-T2 | 19-08 | 5 | ERASE-01, ERASE-02 | phase gate | `pnpm build && pnpm lint && pnpm test`; Postgres suite twice, ledger row count unchanged | ✅ | ✅ green |

*Status: ⬜ pending · ✅ green · ❌ red · ⚠️ flaky*

---

## Phase Gate Results (plan 19-08, 2026-12-07)

| Leg | Command | Result |
|-----|---------|--------|
| build | `pnpm build` | exit 0 |
| lint | `pnpm lint` | exit 0 |
| pglite | `pnpm test` | exit 0; 103 files passed; 1398 tests passed, 6 skipped (Postgres-only or needs-fresh-DB cases), 0 failed; 160 s |
| Postgres 16, run 1 | `ORGLET_DATABASE_URL=postgres://orglet:orglet@localhost:5433/orglet pnpm test` | exit 0; 103 files passed; 1403 passed, 1 skipped, 0 failed; 202 s |
| Postgres 16, run 2 | same | exit 0; 103 files passed; 1403 passed, 1 skipped, 0 failed; 191 s |
| ledger leftovers | `SELECT count(*) FROM "_orglet"."erasure_ledger"` via node/pg | before run 1: table absent (0 rows); after run 1: 0; after run 2: 0 |

No retries, no flakes. The 1 Postgres skip is `bulk job storage > drop_before_the_tables_exist_returns_zero` (needs a database where the bulk tables were never created; pre-existing).

---

## Wave 0 Requirements

- [ ] `packages/archive/src/erase.test.ts` — ERASE-01/02 behaviours
- [ ] `packages/cli/src/archive-erase.test.ts` — CLI contract, refusals, reset survival, output hygiene
- [ ] `packages/schema/src/erasures.test.ts` — ledger DDL, append idempotence, reader guard when the table is absent
- [ ] `test/heimdall.ts` — `openFixtureIndex({ orgId })` variant giving each test file a unique source org Id (the ledger is keyed by source org Id; shared fixture Id would make parallel load tests skip records)
- [ ] `test/archive.ts` — confirm `dropTestArchiveOrg` clears ledger rows by `org_schema`; helper asserting no ledger rows remain for the test's source org Id
- [ ] hardDelete refusal case in `packages/api/src/readonly.test.ts`
- [ ] Update `load-report.test.ts` and `totals:` expectations when `ledgerSkipped` is added
- [ ] Smoke check that `CREATE TEMP TABLE ... ON COMMIT DROP` works over pglite-socket (first erase test)

---

## Manual-Only Verifications

All phase behaviors have automated verification.

---

## Validation Sign-Off

- [ ] All tasks have `<automated>` verify or Wave 0 dependencies
- [ ] Sampling continuity: no 3 consecutive tasks without automated verify
- [ ] Wave 0 covers all MISSING references
- [ ] No watch-mode flags
- [ ] Feedback latency < 60s
- [ ] `nyquist_compliant: true` set in frontmatter

**Approval:** phase gate green on pglite and twice on Postgres 16 (see Phase Gate Results); verify-work sign-off pending
