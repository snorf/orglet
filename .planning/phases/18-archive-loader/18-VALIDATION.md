---
phase: 18
slug: archive-loader
status: draft
nyquist_compliant: false
wave_0_complete: false
created: 2026-11-26
---

# Phase 18 — Validation Strategy

> Per-phase validation contract for feedback sampling during execution.
> Source: `18-RESEARCH.md` section "Validation Architecture".

---

## Test Infrastructure

| Property | Value |
|----------|-------|
| **Framework** | vitest 3.2.7 |
| **Config file** | `vitest.config.ts` (root, single config; aliases `@orglet/*` to `src/index.ts`) |
| **Engine switch** | `ORGLET_DATABASE_URL` unset: per-file pglite behind pglite-socket; set: Postgres 16 |
| **Quick run command** | `pnpm vitest run packages/archive` |
| **Full suite command** | `pnpm build && pnpm lint && pnpm test` |
| **Postgres leg** | `ORGLET_DATABASE_URL=postgres://orglet:orglet@localhost:5433/orglet pnpm test` (after `pnpm db:up`) |
| **Estimated runtime** | ~30 seconds quick, a few minutes full |

Node 22 is required; the interactive shell default may be older, so prefix PATH with the Node 22 bin directory.

---

## Sampling Rate

- **After every task commit:** Run `pnpm vitest run packages/archive` plus the touched package's test file
- **After every plan wave:** Run `pnpm build && pnpm lint && pnpm test` on pglite
- **At least once before the phase gate:** the Postgres leg, because the `COPY` sink and the identical-tables test only run there
- **Before `/gsd:verify-work`:** Full suite green on pglite and Postgres, conformance suites unchanged, `pnpm archive-fixture:check` exit 0
- **Max feedback latency:** 60 seconds

---

## Per-Task Verification Map

Task IDs are assigned by the planner; rows are keyed by requirement until then.

| Task ID | Plan | Wave | Requirement | Test Type | Automated Command | File Exists | Status |
|---------|------|------|-------------|-----------|-------------------|-------------|--------|
| TBD | TBD | TBD | LOAD-01 (latest version, Ids normalised to 18, reload gives identical hashes) | integration | `pnpm vitest run packages/archive/src/load.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-01 (documented tie order) | unit | `pnpm vitest run packages/archive/src/select.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-02 (`--as-of` cut-off, persisted) | integration | `pnpm vitest run packages/archive/src/load.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-03 (deleted rows only via `queryAll`) | integration | `pnpm vitest run packages/archive/src/load.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-04 (prefix reconciliation before any write, conflict aborts) | unit + integration | `pnpm vitest run packages/archive/src/prefixes-preflight.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-05 (Bulk CSV coercion golden strings) | unit | `pnpm vitest run packages/archive/src/coerce.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-05 (columns the retrieve lacks counted per field) | unit | `pnpm vitest run packages/archive/src/plan.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-05 / D-15 (no cell value or record Id in any output mode) | integration (CLI in-process) | `pnpm vitest run packages/cli/src/archive-load.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-06 (dangling references counted, never nulled) | integration | `pnpm vitest run packages/archive/src/census.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-07 (`COPY` and `INSERT` sinks give identical tables) | integration, Postgres only | `ORGLET_DATABASE_URL=... pnpm vitest run packages/archive/src/sink.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-07 (back-pressure, flat memory, parser equivalence) | unit | `pnpm vitest run packages/archive/src/csvstream.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | LOAD-08 (report, `--summary`, `--json`, exit codes) | CLI in-process | `pnpm vitest run packages/cli/src/archive-load.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | D-04 (blob check resolved/missing, fs and S3) | unit + integration | `pnpm vitest run packages/archive/src/blobcheck.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | D-02/D-03 (S3 store against in-process stub) | unit | `pnpm vitest run packages/archive/src/s3store.test.ts` | ❌ W0 | ⬜ pending |
| TBD | TBD | TBD | D-06..D-09 (load state machine, `up` refuses `loading`/`failed`) | integration | `pnpm vitest run packages/schema/src/modes.test.ts packages/cli/src/archive-up.test.ts` | ✅ extend | ⬜ pending |
| TBD | TBD | TBD | D-01 (non-empty target refused) | integration | `pnpm vitest run packages/archive/src/org.test.ts` | ✅ extend | ⬜ pending |

*Status: ⬜ pending · ✅ green · ❌ red · ⚠️ flaky*

---

## Wave 0 Requirements

- [ ] `packages/archive/src/{select,coerce,plan,csvstream,sink,blobcheck,census,s3store,load,prefixes-preflight}.test.ts` — none exist
- [ ] `packages/cli/src/archive-load.test.ts` — does not exist
- [ ] Test helper: second pglite instance for the Heimdall index, loaded from `examples/acme-archive/index.sql` (never a second schema of the org database: pglite-socket is single-session and deadlocks)
- [ ] Helper `indexFromRows(rows)` for hand-built tie, negative-period and 15-vs-18 cases the fixture does not contain
- [ ] Hand-written adversarial CSV set (BOM, CRLF, truncated, stray quote, NUL cell, `2026-02-31`, bad Id checksum, sentinel strings), independent of the fixture generator
- [ ] In-process S3 stub helper on `node:http`
- [ ] Framework install: none (vitest present); new runtime dependencies are listed in `18-RESEARCH.md`

---

## Manual-Only Verifications

| Behavior | Requirement | Why Manual | Test Instructions |
|----------|-------------|------------|-------------------|
| Identical-tables test and `COPY` sink on real Postgres | LOAD-07 | Needs a running Postgres 16; skipped with a printed reason on pglite. Runs automatically in the Postgres CI job, manual only on a machine without Docker | `pnpm db:up`, then run the Postgres leg command above |

---

## Validation Sign-Off

- [ ] All tasks have `<automated>` verify or Wave 0 dependencies
- [ ] Sampling continuity: no 3 consecutive tasks without automated verify
- [ ] Wave 0 covers all MISSING references
- [ ] No watch-mode flags
- [ ] Feedback latency < 60s
- [ ] `nyquist_compliant: true` set in frontmatter

**Approval:** pending
