---
phase: 17
slug: archive-mode-read-only
status: draft
nyquist_compliant: false
wave_0_complete: false
created: 2026-11-21
---

# Phase 17 — Validation Strategy

> Per-phase validation contract for feedback sampling during execution.

---

## Test Infrastructure

| Property | Value |
|----------|-------|
| **Framework** | vitest 3.2.7 (root `vitest.config.ts`, aliases `@orglet/*` to `src/index.ts`) |
| **Config file** | `vitest.config.ts` |
| **Quick run command** | `pnpm vitest run <the test file the task touches>` |
| **Full suite command** | `pnpm build && pnpm test && pnpm lint` |
| **Database** | per-file pglite via `test/db.ts`; `ORGLET_DATABASE_URL` switches to real Postgres |
| **Estimated runtime** | quick: ~10 seconds per file; full: ~120 seconds |

---

## Sampling Rate

- **After every task commit:** Run the task's own test file plus `pnpm lint` on touched packages
- **After every plan wave:** Run `pnpm build && pnpm test`, plus the conformance legs that exist locally
- **Before `/gsd:verify-work`:** Full suite green, live conformance legs unchanged, `pnpm lint` clean
- **Max feedback latency:** 120 seconds

---

## Per-Task Verification Map

Task IDs are assigned by the planner; rows are keyed by requirement until plans exist.

| Task ID | Plan | Wave | Requirement | Test Type | Automated Command | File Exists | Status |
|---------|------|------|-------------|-----------|-------------------|-------------|--------|
| TBD | TBD | TBD | ARCH-01 (mode row round-trips; absent row is live; `up` reads it; no flag makes it writable) | integration | `pnpm vitest run packages/schema/src/modes.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-01 (`/orglet/status` shows mode, as-of, source, loadedAt and no path; `check` prints mode and as-of in text, `--summary`, `--json`; unreachable DB prints unknown) | integration | `pnpm vitest run packages/api/src/status.test.ts packages/cli/src/main.test.ts` | ❌ W0 / update | ⬜ pending |
| TBD | TBD | TBD | ARCH-02 (every registered non-GET route is classified) | unit | `pnpm vitest run packages/api/src/readonly.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-02 (each write route answers 403 with the constant code and changes no row, creates no ingest job, invokes no hook or rule) | integration | `pnpm vitest run packages/api/src/readonly.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-02 (composite wrappers answer 200 with per-subrequest 403; composite retrieve, Bulk query, query, queryAll, describe, limits unchanged) | integration | `pnpm vitest run packages/api/src/readonly.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-02 (SOAP write operations give the fault; login and read operations unchanged; live org unchanged) | integration | `pnpm vitest run packages/api/src/soap-readonly.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-02 (engine guard: `importMode` plus archive throws at construction; engine insert throws 403 before any rule) | unit | `pnpm vitest run packages/engine/src/readonly.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-02 (jsforce and simple-salesforce surface the code without retrying) | e2e | `conformance/archive-readonly` (new conformance leg) | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-03 (create archive org, load via SQL, `up` twice: every table row count unchanged; no bootstrap, `__mdt` sync, backfill or admission) | integration | `pnpm vitest run packages/cli/src/archive-up.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-03 (login yields the synthetic admin; no User row appears; `/id` answers it) | integration | `pnpm vitest run packages/api/src/archive-session.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-03 (`reset` refuses without the flag; with it removes data and the mode row) | integration | `pnpm vitest run packages/cli/src/main.test.ts` | update | ⬜ pending |
| TBD | TBD | TBD | ARCH-04 (frozen formula and roll-up columns selectable, filterable, orderable, groupable; parent traversal works; describe `calculated: true`; value stays when an underlying row changes through SQL) | integration | `pnpm vitest run packages/soql/src/frozen.test.ts packages/engine/src/frozen.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-04 (next `up` reports no `schema-drop` or `schema-narrow`; `up --force` keeps the columns) | integration | `pnpm vitest run packages/cli/src/archive-up.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | ARCH-04 (live mode unchanged: `UNSUPPORTED:soql-formula` still raised) | unit | `pnpm vitest run packages/soql/src/compile.test.ts` | ✅ extend | ⬜ pending |
| TBD | TBD | TBD | D-21 (read-only filesystem blob store: download matches checksum; missing blob gives 404 plus diagnostic; MD5 mismatch reported; `put` refused; traversal key rejected) | integration | `pnpm vitest run packages/archive/src/fsblobs.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | Audit guard (no unclassified `formula !== undefined` or `isVirtual(` site in engine, soql, schema, api sources) | unit | `pnpm vitest run packages/api/src/frozen-audit.test.ts` | ❌ W0 | ⬜ pending |

*Status: ⬜ pending · ✅ green · ❌ red · ⚠️ flaky*

---

## Wave 0 Requirements

- [ ] Shared archive-org test helper in `test/` next to `db.ts` — create an archive org on a pglite schema, load rows through SQL, snapshot all table counts
- [ ] `createApiServer` option plus route-table exposure for the route-classification test
- [ ] `packages/archive` gains dependencies and tsconfig `references` on `@orglet/metadata`, `@orglet/schema`, `@orglet/engine`; confirm `cli` references `archive`
- [ ] Node 22 active on the machine that runs the tests (`.nvmrc`); the default shell Node here is v18

---

## Manual-Only Verifications

All phase behaviors have automated verification.

---

## Validation Sign-Off

- [ ] All tasks have `<automated>` verify or Wave 0 dependencies
- [ ] Sampling continuity: no 3 consecutive tasks without automated verify
- [ ] Wave 0 covers all MISSING references
- [ ] No watch-mode flags
- [ ] Feedback latency < 120s
- [ ] `nyquist_compliant: true` set in frontmatter

**Approval:** pending
