---
phase: 19
slug: erasure
status: draft
nyquist_compliant: false
wave_0_complete: false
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

Task IDs are filled in by the planner; the requirement-to-test rows below are the contract.

| Task ID | Plan | Wave | Requirement | Test Type | Automated Command | File Exists | Status |
|---------|------|------|-------------|-----------|-------------------|-------------|--------|
| TBD | TBD | TBD | ERASE-01 | integration | `pnpm vitest run packages/archive/src/erase.test.ts` — hard delete, invisible to query and queryAll, unrelated tables unchanged | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ERASE-01 | integration | `pnpm vitest run packages/archive/src/erase.test.ts` — cascade (recursive, cycle terminates), refusal without `--cascade` changes nothing | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ERASE-01 | integration | `pnpm vitest run packages/archive/src/erase.test.ts` — dry-run writes nothing; one transaction (forced failure leaves rows, ledger, bulk rows unchanged) | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ERASE-01 | integration | `pnpm vitest run packages/archive/src/erase.test.ts` — surviving lookups counted per object.field; Content* rows erase exactly the named row; bulk query job rows purged for this org only | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ERASE-01 | unit + CLI | `pnpm vitest run packages/cli/src/archive-erase.test.ts` — `--id`/`--ids-file` parsing, refusals, output hygiene (no erased Id or value in any output) | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ERASE-01 | integration | `pnpm vitest run packages/api/src/readonly.test.ts packages/api/src/soap-readonly.test.ts` — Bulk `hardDelete` and SOAP `emptyRecycleBin` refused | ⚠️ partly (hardDelete case W0) | ⬜ pending |
| TBD | TBD | TBD | ERASE-02 | unit | `pnpm vitest run packages/schema/src/erasures.test.ts packages/schema/src/modes.test.ts` — ledger DDL, idempotent append, reader guard, `source_org_id` round trip | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ERASE-02 | integration | `pnpm vitest run packages/archive/src/erase.test.ts` — ledger row shape holds no erased values; re-run adds no row; absent Id is ledgered | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ERASE-02 | CLI integration | `pnpm vitest run packages/cli/src/archive-erase.test.ts` — ledger survives `reset` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ERASE-02 | integration | `pnpm vitest run packages/archive/src/load.test.ts packages/archive/src/erase.test.ts` — reload skips ledgered Ids (15 vs 18 chars, fully ledgered object, other `--org-schema`), `ledgerSkipped` reported | ⚠️ load.test.ts exists; new cases | ⬜ pending |
| TBD | TBD | TBD | ERASE-02 | integration | `pnpm vitest run packages/cli/src/archive-cli.test.ts packages/api/src/status.test.ts` — erased count in `check --json` and `/orglet/status`, never Ids | ⚠️ files exist; new cases | ⬜ pending |
| TBD | TBD | TBD | ERASE-01, ERASE-02 | integration | `pnpm vitest run packages/archive/src/erase.test.ts` — generic leftover scan: erased Id and marker string absent from every text/jsonb column outside the ledger and the counted lookup columns | ❌ W0 | ⬜ pending |

*Status: ⬜ pending · ✅ green · ❌ red · ⚠️ flaky*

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

**Approval:** pending
