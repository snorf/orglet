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

| Task ID | Plan | Wave | Requirement | Test Type | Automated Command | File Exists | Status |
|---------|------|------|-------------|-----------|-------------------|-------------|--------|
| 18-01-T1 | 18-01 | 1 | LOAD-07 (deps compile, COPY spike on pglite in use) | build + spike | `pnpm build` | n/a (spike file deleted) | ⬜ pending |
| 18-01-T2 | 18-01 | 1 | D-06..D-08 (load state in mode row, old table still reads) | integration | `pnpm vitest run packages/schema/src/modes.test.ts packages/archive/src/org.test.ts` | ✅ extend | ⬜ pending |
| 18-01-T3 | 18-01 | 1 | D-07 (`up` refuses `loading`/`failed`; check and status report it) | integration | `pnpm vitest run packages/cli/src/archive-up.test.ts packages/cli/src/archive-cli.test.ts packages/api/src/status.test.ts` | ✅ extend | ⬜ pending |
| 18-02-T1 | 18-02 | 1 | LOAD-05 (Bulk CSV coercion golden strings, calendar validity) | unit | `pnpm vitest run packages/archive/src/coerce.test.ts` | ❌ W0 | ⬜ pending |
| 18-02-T2 | 18-02 | 1 | LOAD-05 / D-13 (columns the retrieve lacks, derived Name) | unit | `pnpm vitest run packages/archive/src/plan.test.ts` | ❌ W0 | ⬜ pending |
| 18-03-T1 | 18-03 | 1 | LOAD-01 / LOAD-02 / LOAD-03 (winner cursor, tie order, as-of bound, org id) | unit (index in second pglite) | `pnpm vitest run packages/archive/src/select.test.ts` | ❌ W0 | ⬜ pending |
| 18-03-T2 | 18-03 | 1 | LOAD-04 (prefix pre-flight before any write) | unit | `pnpm vitest run packages/archive/src/preflight.test.ts` | ❌ W0 | ⬜ pending |
| 18-04-T1 | 18-04 | 1 | LOAD-06 (dangling references counted, never nulled) | integration | `pnpm vitest run packages/archive/src/census.test.ts` | ❌ W0 | ⬜ pending |
| 18-04-T2 | 18-04 | 1 | D-04 / LOAD-08 (blob check resolved/missing) | integration | `pnpm vitest run packages/archive/src/blobcheck.test.ts` | ❌ W0 | ⬜ pending |
| 18-05-T1/T2 | 18-05 | 2 | LOAD-07 / D-16 (streaming, back-pressure, flat heap, parser equivalence) | unit + differential | `pnpm vitest run packages/archive/src/csvstream.test.ts` | ❌ W0 | ⬜ pending |
| 18-06-T1 | 18-06 | 2 | D-02 (fs store, key confinement, store option) | unit | `pnpm vitest run packages/archive/src/objectstore.test.ts` | ❌ W0 | ⬜ pending |
| 18-06-T2 | 18-06 | 2 | D-02 / D-03 (S3 store and blob store against in-process stub) | unit | `pnpm vitest run packages/archive/src/s3store.test.ts` | ❌ W0 | ⬜ pending |
| 18-07-T2 | 18-07 | 2 | LOAD-07 (`COPY` and `INSERT` sinks give identical tables) | integration, Postgres only | `ORGLET_DATABASE_URL=... pnpm vitest run packages/archive/src/sink.test.ts` | ❌ W0 | ⬜ pending |
| 18-08-T2 | 18-08 | 3 | LOAD-01..04, LOAD-07 (fixture load, reset-reload hashes, as-of, queryAll, both sinks) | integration | `pnpm vitest run packages/archive/src/load.test.ts` | ❌ W0 | ⬜ pending |
| 18-08-T3 | 18-08 | 3 | D-01, D-09, D-10, D-20, D-21, D-22, LOAD-05 (refusals, aborts incl. NULL csv_id and repeated rows without SystemModstamp, rejected Ids, adversarial values, no echo) | integration | `pnpm vitest run packages/archive/src/load.test.ts` | ❌ W0 | ⬜ pending |
| 18-09-T1 | 18-09 | 4 | LOAD-08 (report, summary without names) | unit | `pnpm vitest run packages/cli/src/load-report.test.ts` | ❌ W0 | ⬜ pending |
| 18-09-T2 | 18-09 | 4 | LOAD-08 / D-15 (CLI modes, exit codes, no value or Id in any output, up after load) | CLI in-process | `pnpm vitest run packages/cli/src/archive-load.test.ts` | ❌ W0 | ⬜ pending |

Prefix every command with `PATH="$HOME/.nvm/versions/node/v22.23.3/bin:$PATH"`. The key-prefix pre-flight test is `preflight.test.ts` (co-located with `preflight.ts`), not `prefixes-preflight.test.ts`.

*Status: ⬜ pending · ✅ green · ❌ red · ⚠️ flaky*

---

## Wave 0 Requirements

- [ ] `packages/archive/src/{select,coerce,plan,csvstream,sink,blobcheck,census,objectstore,s3store,load,preflight}.test.ts` — none exist; each is created by the plan task that owns its source file
- [ ] `packages/cli/src/archive-load.test.ts`, `packages/cli/src/load-report.test.ts` — do not exist (plan 18-09)
- [ ] Test helper `test/heimdall.ts` (plan 18-03): second pglite instance for the Heimdall index, loaded from `examples/acme-archive/index.sql` (never a second schema of the org database: pglite-socket is single-session and deadlocks)
- [ ] Helper `indexFromRows(rows)` for hand-built tie, negative-period and 15-vs-18 cases the fixture does not contain
- [ ] Hand-written adversarial CSV set (BOM, CRLF, truncated, stray quote, NUL cell, `2026-02-31`, bad Id checksum, sentinel strings), independent of the fixture generator
- [ ] In-process S3 stub helper `test/s3stub.ts` on `node:http` (plan 18-06)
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
