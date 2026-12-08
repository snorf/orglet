---
phase: 18-archive-loader
plan: 01
subsystem: archive
tags: [archive, load-state, pg-copy-streams, csv-parse, s3]
requires: []
provides:
  - loader dependencies installed in @orglet/archive
  - OrgMode.loadState, setArchiveLoadState, createArchiveOrg({ loadState })
  - up refusal of loading/failed archive orgs, load state in check and /orglet/status
affects: [18-05, 18-06, 18-07, 18-08, 18-09]
tech-stack:
  added: [csv-parse 7, "@aws-sdk/client-s3 3.x", pg-copy-streams 7, "@types/pg-copy-streams", "@types/pg (archive dev)"]
  patterns: ["to_jsonb(m) ->> 'col' for reading a column an old table may lack"]
key-files:
  modified:
    - packages/archive/package.json
    - pnpm-lock.yaml
    - packages/schema/src/modes.ts
    - packages/schema/src/index.ts
    - packages/archive/src/org.ts
    - packages/cli/src/main.ts
    - packages/api/src/routes/misc.ts
decisions:
  - "Load state is a nullable load_state column; NULL = created and never loaded"
  - "ADD COLUMN IF NOT EXISTS runs in ensureOrgModeTable and writeOrgMode so Phase 17 tables upgrade; readOrgMode never alters"
metrics:
  tasks: 3
  completed: 2026-11-27
---

# Phase 18 Plan 01: Load state and loader dependencies Summary

Dependencies for the loader installed, COPY spike run on pglite 0.5.8, and the archive mode row now carries a load state (NULL / loading / failed / loaded) that `up` enforces.

## Commits
- 3bc9b6f chore(18-01): add csv-parse, aws-sdk s3 and pg-copy-streams
- fbe213b feat(18-01): load state on the archive mode row
- dc26d1c feat(18-01): refuse loading/failed archive orgs in up, report load state

## COPY spike (pglite 0.5.8, via pglite-socket)
- pglite version in the lockfile: `@electric-sql/pglite@0.5.8`.
- Single-row `COPY t (a, b) FROM STDIN WITH (FORMAT csv)` through pg-copy-streams 7.0.0: FAILED. The server sends FATAL `08P01` (postgres.c, PostgresMainLongJmp), the connection drops (`08006`, then EPIPE on write). Matches the research expectation, so both sinks stay (COPY on real Postgres, batched INSERT on pglite).
- Import form that type-checks under NodeNext + verbatimModuleSyntax: `import { from as copyFrom } from "pg-copy-streams";` (plan 07 can use it; the default-import fallback was not needed).
- The spike file was deleted and never committed.

## Licences
@aws-sdk/client-s3 Apache-2.0, csv-parse MIT, pg-copy-streams MIT, @types/pg-copy-streams MIT (`pnpm licenses list`).

## Verification run
- `pnpm vitest run packages/schema/src/modes.test.ts packages/archive/src/org.test.ts`: 19 passed.
- `pnpm vitest run packages/cli/src/archive-up.test.ts packages/cli/src/archive-cli.test.ts packages/api/src/status.test.ts packages/cli/src/main.test.ts`: 54 passed.
- eslint on all touched files: clean. `tsc -p tsconfig.test.json --noEmit`: no errors in my files.
- Not run: `pnpm build` (forbidden in the parallel wave) and the full-repo lint/test. `tsc -p packages/archive/tsconfig.json --noEmit` showed errors in `packages/archive/src/census.ts` (untracked, another executor's in-progress file, and it reads against a stale schema dist); not mine.

## Deviations from Plan
- The plan's verify step `pnpm build` was replaced by per-package tsc/eslint because of the shared-dist rule for the parallel wave.
- Existing `toEqual` assertions in archive-cli.test.ts and status.test.ts were updated for the new `loadState` key (as the plan implied for snapshots); no snapshot files existed to update.
- `@types/pg@^8.23.1` was added to archive devDependencies (the plan allowed it).

## Known Stubs
None.

## Self-Check: PASSED
Commits 3bc9b6f, fbe213b, dc26d1c exist; modified files verified by test runs.
